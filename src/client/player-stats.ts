import type { PublicStats } from '../shared/player-stats.ts'
import { nickname } from '../shared/player-stats.ts'
import { spectrum } from './colour.ts'

export type StatsState = 'pending' | 'unavailable' | PublicStats
type Lookup = { name: string; state: StatsState; readyAt: number; attempts: number }

// Leave headroom under the Worker's 20 requests per minute. Other tabs and pilots may share its IP limit.
const intervalMs = 3250
const cooldownMs = 60_000

// Keep the same identity comparison as the provider check, preserving the exact first spelling for the request.
export function statsLookup(onChange: () => void) {
  const entries = new Map<string, Lookup>()
  let selected: Lookup | undefined
  let active: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let nextStart = 0

  // Run one request at a time. A late completion after an opt-out or map change must have no effect.
  async function load(entry: Lookup) {
    const controller = new AbortController()
    let result: PublicStats | undefined
    let retryable = true

    active = controller
    nextStart = performance.now() + intervalMs
    entry.attempts++
    entry.readyAt = Infinity
    if (entry.state === 'unavailable') {
      entry.state = 'pending'
      onChange()
    }
    try {
      const response = await fetch('/api/player-stats', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ nickname: entry.name }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      })

      if (active !== controller) return
      if (response.status === 429) nextStart = performance.now() + cooldownMs
      else if (response.ok) {
        const profile = await response.json() as PublicStats

        if (Array.isArray(profile?.modes)) result = profile
        retryable = false
      } else if (response.status >= 500) retryable = (await response.json().catch(() => null))?.retryable !== false
      else retryable = response.status === 408
    } catch { /* A network failure or timeout can recover. */ }
    if (active !== controller) return
    active = undefined
    entry.state = result ?? 'unavailable'
    entry.readyAt = result || !retryable ? Infinity : performance.now() + cooldownMs
    onChange()
    pump()
  }

  // Reconsider priority when the timer fires, including selections made during a cooldown.
  function pump() {
    if (active) return
    clearTimeout(timer)
    const now = performance.now()
    let earliest = Infinity
    let next: Lookup | undefined

    for (const entry of entries.values()) {
      if (entry.attempts >= 2) continue
      const due = Math.max(entry.readyAt, nextStart)

      earliest = Math.min(earliest, due)
      if (due <= now && (!next || entry === selected)) next = entry
    }
    if (next) void load(next)
    else if (earliest < Infinity) timer = setTimeout(pump, Math.ceil(earliest - now))
  }

  // After the single automatic retry, only a new observation or explicit selection can retry again.
  function request(entry: Lookup) {
    if (entry.attempts >= 2 && performance.now() >= entry.readyAt) entry.attempts = 1
    pump()
  }

  return {
    // Track the most recent local observations. Evicted entries cannot be reinserted by a late response.
    add(player: string) {
      const name = nickname(player)

      if (!name) return
      const key = name.toLowerCase()
      const entry = entries.get(key) ?? { name, state: 'pending', readyAt: 0, attempts: 0 }

      entries.delete(key)
      entries.set(key, entry)
      if (entries.size > 100) entries.delete(entries.keys().next().value!)
      request(entry)
    },
    // A selection can promote an eligible local call, never enqueue a squad-only or pre-opt-in name.
    select(player: string) {
      selected = entries.get(nickname(player)?.toLowerCase() ?? '')
      if (selected) request(selected)
    },
    // Reading the current state must not initiate a request.
    get(player: string) {
      return entries.get(nickname(player)?.toLowerCase() ?? '')?.state
    },
    // Forget names and cancel queued work without resetting the request budget.
    clear() {
      active?.abort()
      active = undefined
      selected = undefined
      clearTimeout(timer)
      entries.clear()
    },
  }
}

// Descriptive thresholds, not percentiles: typical 1 kill/battle or 1.5 K/D.
export function statColour(value: number | null, metric: "kills" | "kd", battles: number): { color: string; label: string } | null {
  if (value === null || !Number.isFinite(value) || value < 0 || battles < 20) return null;
  const mid = metric === "kills" ? 1 : 1.5, high = metric === "kills" ? 2 : 3;
  const amount = value < mid ? Math.max(0, 1 - value / mid) : Math.min(1, (value - mid) / (high - mid));
  return { color: spectrum(value < mid ? -amount : amount), label: value < mid * .75 ? "low" : value > mid * 1.25 ? "high" : "typical" };
}

// Logarithmic, illustrative experience bands rather than population percentiles.
export function experienceColour(battles: number): { color: string; label: string } | null {
  if (!Number.isFinite(battles) || battles <= 0) return null;
  const log = Math.log(battles), middle = Math.log(300);
  const position = log < middle ? Math.max(-1, (log - middle) / (middle - Math.log(20)))
    : Math.min(1, (log - middle) / (Math.log(1500) - middle));
  return { color: spectrum(position), label: battles < 150 ? "low" : battles > 600 ? "high" : "typical" };
}
