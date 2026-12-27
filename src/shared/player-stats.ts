import { record } from "./protocol.ts";

export type PublicMode = { mode: "a" | "r" | "s"; battles: number; killsPerBattle: number | null; airKd: number | null };
export type PublicStats = { updated: string | null; modes: PublicMode[] };

// Do not guess platform identities. Only strip the known clan prefix.
export function nickname(value: string): string | null {
  const name = value.replace(/^=[\p{L}\p{N}_-]{1,12}=\s+/u, "").trim();
  // A platform suffix and/or disambiguator are explicit identities, not guesses.
  const match = name.match(/^([\p{L}\p{M}\p{N}_. -]{2,32}?)(?:(@(?:live|psn))(#\d{1,8})?|(#\d{1,8})(@(?:live|psn))?)?$/iu);
  const base = match?.[1];
  if (!base || base === "." || base === ".." || !/\p{L}/u.test(base) ||
      base !== base.trim() || /^player[\s_.-]*\d+$/iu.test(base)) return null;
  return name;
}
// Preserve the provider's date without converting its time zone. Reject dates normalized into another month.
function snapshotDate(value: unknown): string | null {
  const date = typeof value === 'string' ? /^(\d{4}-\d{2}-\d{2})(?:$|[ T])/.exec(value)?.[1] : undefined

  if (!date) return null
  const parsed = new Date(date + 'T00:00:00Z')

  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : null
}

// Keep usable mode rows, but a claim of no battles needs an explicit zero in every mode.
export function publicStats(value: unknown, name: string): PublicStats | null {
  const stats = record(record(value)?.stats)

  if (!stats || typeof stats.nick !== 'string' || stats.nick.toLowerCase() !== name.toLowerCase()) return null
  const modes: PublicMode[] = []
  let allZero = true

  for (const mode of ['a', 'r', 's'] as const) {
    const source = record(stats[mode])
    const battles = source?.mission

    if (battles === 0) continue
    allZero = false
    if (typeof battles !== 'number' || !Number.isSafeInteger(battles) || battles < 0) continue
    // An absent ratio must stay distinct from a verified zero.
    const metric = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null

    modes.push({ mode, battles, killsPerBattle: metric(source?.kb_pvp_air), airKd: metric(source?.kd_pvp_air) })
  }
  if (!modes.length && !allZero) return null

  return { updated: snapshotDate(stats.last_stat), modes }
}
