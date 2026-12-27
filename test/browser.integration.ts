import { afterAll, expect, test } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

// Run against cf dev. Every game request is intercepted: never touches port 8111.
const origin = process.env.TEST_ORIGIN ?? "http://127.0.0.1:5178";
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmq0AAAAASUVORK5CYII=", "base64");
let browser: Browser | undefined;
afterAll(async () => { await browser?.close(); });
const waitText = (page: Page, selector: string, text: string) => page.waitForFunction(([s, t]) => document.querySelector(s)?.textContent?.includes(t), [selector, text], { timeout: 9000 });
const waitVisible = (page: Page, selector: string, visible: boolean) => page.waitForFunction(([s, v]) => (document.querySelector(s) as HTMLElement)?.hidden === !v, [selector, visible] as const, { timeout: 9000 });
const openSquad = async (page: Page) => {
  if (!await page.locator("#squad-popover").evaluate(el => el.matches(":popover-open"))) await page.locator("#open-squad").click();
};
const referenceFixtures = (context: BrowserContext) => context.route("**/api/climb-speed?**", route => route.fulfill({ json: { normalKph: null, wepKph: null } }));

test('storage quota failure keeps a failed opt-out private across tabs and reloads', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const context = await browser.newContext()

  try {
    const pilot = await context.newPage()
    const other = await context.newPage()
    const chat: { id: number; msg: string; enemy: boolean }[] = []
    const requests: string[] = []

    await context.route('**/api/{player-stats,diagnostics,health-metrics}', route => {
      requests.push(route.request().url())

      return route.fulfill({ status: 503 })
    })
    await context.route('http://127.0.0.1:8111/**', route => {
      const json = new URL(route.request().url()).pathname === '/gamechat' ? chat : { valid: false }

      return route.fulfill({ json, headers: { 'Access-Control-Allow-Origin': '*' } })
    })
    await pilot.goto(origin)
    await pilot.locator('#open-settings').click()
    expect(await pilot.locator('[name=playerStats]').isChecked()).toBe(true)
    await pilot.locator('[name=health]').check()
    await pilot.locator('[name=player]').fill('Pilot')
    await pilot.locator('#settings-form button[type=submit]').click()
    await pilot.locator('#settings-dialog').waitFor({ state: 'hidden' })
    await other.goto(origin)
    await other.locator('#open-settings').click()

    // Exhaust Chromium's real localStorage quota with a previous opt-in still on disk.
    const full = await pilot.evaluate(() => {
      let count = 0

      for (let size = 1 << 20; size >= 1; size /= 2) {
        const value = 'x'.repeat(size)

        while (count < 100) {
          try {
            localStorage.setItem('filler-' + count, value)
            count++
          } catch (error) {
            if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) throw error
            break
          }
        }
      }

      return count > 0 && count < 100
    })

    expect(full).toBe(true)
    await pilot.locator('#open-settings').click()
    await pilot.locator('[name=playerStats]').uncheck()
    await pilot.locator('[name=player]').fill('Session-only pilot')
    await pilot.locator('#settings-form button[type=submit]').click()
    await pilot.locator('#settings-dialog').waitFor({ state: 'hidden' })
    expect(await pilot.locator('#storage-warning').isVisible()).toBe(true)
    expect(await pilot.locator('#squad-rows').textContent()).toContain('Session-only pilot')
    await other.locator('#settings-dialog .storage-warning').waitFor({ state: 'visible', timeout: 3000 })
    expect(await other.locator('[name=playerStats]').isChecked()).toBe(false)
    expect(await other.locator('[name=health]').isChecked()).toBe(false)
    await pilot.reload()
    await waitText(pilot, '#sighting-empty', 'Waiting for a new English')
    chat.push({ id: 1, msg: 'Attack Private(Plane)!', enemy: false })
    await waitText(pilot, '#selected-stats', 'lookup is off')
    expect(await pilot.locator('#storage-warning').isVisible()).toBe(true)
    expect(requests).toEqual([])

    // Restoring space must not restore the stale opt-in on the next reload.
    await pilot.evaluate(() => localStorage.removeItem('filler-0'))
    await pilot.reload()
    await pilot.locator('#open-settings').click()
    expect(await pilot.locator('[name=playerStats]').isChecked()).toBe(false)
    expect(await pilot.locator('[name=health]').isChecked()).toBe(false)
    await pilot.locator('[name=playerStats]').check()
    await pilot.locator('#settings-form button[type=submit]').click()
    await pilot.locator('#settings-dialog').waitFor({ state: 'hidden' })
    expect(await pilot.locator('#storage-warning').isVisible()).toBe(false)
    await pilot.reload()
    await pilot.locator('#open-settings').click()
    expect(await pilot.locator('[name=playerStats]').isChecked()).toBe(true)
  } finally { await context.close() }
}, 40000)

test('saving after both stores recover cannot bring back a failed opt-out', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const page = await browser.newPage()

  try {
    await page.route('http://127.0.0.1:8111/**', route => route.fulfill({
      json: { valid: false }, headers: { 'Access-Control-Allow-Origin': '*' },
    }))
    await page.goto(origin)
    await page.locator('#open-settings').click()
    await page.locator('[name=playerStats]').uncheck()
    await page.evaluate(() => {
      for (const store of [localStorage, sessionStorage]) {
        Object.defineProperty(store, 'setItem', {
          configurable: true,
          value: () => { throw new DOMException('Storage denied', 'SecurityError') },
        })
      }
    })
    await page.locator('#settings-form button[type=submit]').click()
    await page.locator('#settings-dialog').waitFor({ state: 'hidden' })
    expect(await page.locator('#storage-warning').isVisible()).toBe(true)
    await page.evaluate(() => {
      for (const store of [localStorage, sessionStorage]) Reflect.deleteProperty(store, 'setItem')
    })
    await page.locator('#open-settings').click()
    await page.locator('#settings-skin label').filter({ hasText: 'USA' }).click()
    await page.locator('#storage-warning').waitFor({ state: 'hidden' })
    await page.reload()
    await page.locator('#open-settings').click()
    expect(await page.locator('[name=playerStats]').isChecked()).toBe(false)
  } finally { await page.close() }
}, 20000)

test('storage denial and damaged records start with sharing off and a visible warning', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })

  for (const value of [null, '{broken', '[]', '{"playerStats":"false","diagnostics":true}']) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })

    try {
      await page.route('http://127.0.0.1:8111/**', route => route.fulfill({
        json: { valid: false }, headers: { 'Access-Control-Allow-Origin': '*' },
      }))
      await page.route('**/api/{player-stats,diagnostics}', route => route.fulfill({ status: 503 }))
      await page.addInitScript(record => {
        if (record === null) {
          Object.defineProperty(window, 'localStorage', {
            get() { throw new DOMException('Storage denied', 'SecurityError') },
          })
        } else localStorage.setItem('wolfpack-v2-preferences', record)
      }, value)
      await page.goto(origin)
      await page.locator('#open-settings').click()
      expect(await page.locator('[name=playerStats]').isChecked()).toBe(false)
      expect(await page.locator('[name=diagnostics]').isChecked()).toBe(false)
      expect(await page.locator('#settings-dialog .storage-warning').isVisible()).toBe(true)
      await page.locator('#cancel-settings').click()
      await openSquad(page)
      expect(await page.locator('[name=shareInstruments]').isChecked()).toBe(false)
      await page.keyboard.press('Escape')
      const warning = page.locator('#storage-warning')

      expect(await warning.getAttribute('role')).toBe('alert')
      expect(await warning.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth)).toBe(true)
      await page.locator('#open-settings').click()
      await page.locator('#settings-form button[type=submit]').click()
      await page.locator('#settings-dialog').waitFor({ state: 'hidden' })
      expect(await warning.isVisible()).toBe(value === null)
    } finally { await page.close() }
  }
}, 40000)

test('cross-tab instrument opt-out clears the viewer and survives an open squad form', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const context = await browser.newContext()

  try {
    const pilot = await context.newPage()
    const viewer = await context.newPage()
    let speed = 211

    await referenceFixtures(context)
    await context.route('http://127.0.0.1:8111/**', route => {
      const path = new URL(route.request().url()).pathname
      const valid = route.request().frame().page() === pilot
      const json = path === '/gamechat' ? [] : path === '/state' ? { valid, 'IAS, km/h': speed } : { valid: false }

      return route.fulfill({ json, headers: { 'Access-Control-Allow-Origin': '*' } })
    })
    await pilot.goto(origin)
    await openSquad(pilot)
    await pilot.locator('#enter').click()
    await waitText(pilot, '#squad-status', 'Connected.')
    await viewer.goto((await pilot.locator('#invite').getAttribute('href'))!)
    await openSquad(viewer)
    await viewer.locator('#enter').click()
    await waitText(viewer, '#squad-rows', '211 km/h')

    await openSquad(pilot)
    await pilot.locator('[name=squad]').fill('Draft')
    await openSquad(viewer)
    await viewer.locator('[name=shareInstruments]').uncheck()
    await viewer.locator('#squad-form button[type=submit]').click()
    await waitText(pilot, '#publish-status', 'Instrument sharing is off.')
    expect(await pilot.locator('[name=shareInstruments]').isChecked()).toBe(false)
    // The viewer must receive a clear before normal sample expiry.
    await viewer.waitForFunction(() => !document.querySelector('#squad-rows')!.textContent.includes('211 km/h'),
      undefined, { timeout: 3000 })
    await pilot.locator('#squad-form button[type=submit]').click()
    await pilot.locator('#squad-popover').waitFor({ state: 'hidden' })
    speed = 325
    await waitText(pilot, '[data-value=ias]', '325')
    expect(await viewer.locator('#squad-rows').textContent()).not.toContain('325 km/h')
    expect(await pilot.evaluate(() => JSON.parse(localStorage.getItem('wolfpack-v2-preferences')!)))
      .toMatchObject({ squad: 'Draft', shareInstruments: false })

    await openSquad(pilot)
    await pilot.locator('[name=shareInstruments]').check()
    await pilot.locator('#squad-form button[type=submit]').click()
    await waitText(viewer, '#squad-rows', '325 km/h')
    await waitText(viewer, '#publish-status', 'Instrument sharing is off.')
  } finally { await context.close() }
}, 30000)

test('cross-tab privacy changes cancel pending requests and survive settings and skin saves', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const context = await browser.newContext()
  const held = Promise.withResolvers<void>()

  try {
    const pilot = await context.newPage()
    const editor = await context.newPage()
    const chat: { id: number; msg: string; enemy: boolean }[] = []
    const lookups: string[] = []
    const batches: Page[] = []

    await context.route('http://127.0.0.1:8111/**', route => {
      const path = new URL(route.request().url()).pathname
      const json = path === '/gamechat' ? (route.request().frame().page() === pilot ? chat : []) : { valid: false }

      return route.fulfill({ json, headers: { 'Access-Control-Allow-Origin': '*' } })
    })
    await context.route('**/api/player-stats', async route => {
      lookups.push(route.request().postDataJSON().nickname)
      await held.promise
      await route.fulfill({ json: { updated: null, modes: [] } })
    })
    await context.route('**/api/diagnostics', async route => {
      batches.push(route.request().frame().page())
      await held.promise
      await route.fulfill({ status: 204 })
    })
    await pilot.goto(origin)
    await editor.goto(origin)
    await waitText(pilot, '#sighting-empty', 'Waiting for a new English')
    await editor.locator('#open-settings').click()
    await editor.locator('[name=diagnostics]').check()
    await editor.locator('#settings-form button[type=submit]').click()
    await pilot.waitForFunction(() => JSON.parse(localStorage.getItem('wolfpack-v2-preferences') ?? '{}').diagnostics)
    await pilot.locator('#open-settings').click()
    expect(await pilot.locator('[name=diagnostics]').isChecked()).toBe(false)
    await pilot.locator('[name=diagnostics]').check()
    await pilot.locator('#settings-form button[type=submit]').click()

    const pending = pilot.waitForRequest('**/api/diagnostics', { timeout: 10000 })

    chat.push({ id: 1, msg: 'Attack Pending(Plane)!', enemy: false }, { id: 2, msg: 'Attack Queued(Plane)!', enemy: false })
    await waitText(pilot, '#selected-stats', 'Looking up')
    await pending
    await pilot.locator('#open-settings').click()
    await pilot.locator('[name=player]').fill('Unsaved pilot')
    await editor.locator('#open-settings').click()
    await editor.locator('[name=playerStats]').uncheck()
    await editor.locator('[name=diagnostics]').uncheck()
    await editor.locator('[name=player]').fill('Other pilot')
    // Neither pending request should have to reach its eight-second timeout.
    const lookupAbort = pilot.waitForEvent('requestfailed', {
      predicate: req => req.url().endsWith('/api/player-stats'), timeout: 3000,
    })
    const diagnosticsAbort = pilot.waitForEvent('requestfailed', {
      predicate: req => req.url().endsWith('/api/diagnostics'), timeout: 3000,
    })

    await editor.locator('#settings-form button[type=submit]').click()
    await waitText(pilot, '#selected-stats', 'lookup is off')
    await Promise.all([lookupAbort, diagnosticsAbort])
    held.resolve()
    expect(await pilot.locator('[name=playerStats]').isChecked()).toBe(false)
    expect(await pilot.locator('[name=diagnostics]').isChecked()).toBe(false)
    await pilot.locator('#settings-skin label').filter({ hasText: 'USA' }).click()
    await pilot.waitForFunction(() => JSON.parse(localStorage.getItem('wolfpack-v2-preferences')!).skin === 'usa')
    expect(await pilot.evaluate(() => JSON.parse(localStorage.getItem('wolfpack-v2-preferences')!)))
      .toMatchObject({ player: 'Other pilot', playerStats: false, diagnostics: false })
    await pilot.locator('#settings-form button[type=submit]').click()
    chat.push({ id: 3, msg: 'Attack After(Plane)!', enemy: false })
    await waitText(pilot, '#sighting-rows', 'After')
    await pilot.waitForTimeout(5100)
    expect(await pilot.evaluate(() => JSON.parse(localStorage.getItem('wolfpack-v2-preferences')!)))
      .toMatchObject({ player: 'Unsaved pilot', playerStats: false, diagnostics: false, skin: 'usa' })
    expect(lookups).toEqual(['Pending'])
    expect(batches).toHaveLength(1)
    expect(batches[0]).toBe(pilot)
  } finally {
    held.resolve()
    await context.close()
  }
}, 30000)

test('cross-tab opt-out survives a concurrent skin change and immediate reload after save', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const context = await browser.newContext()

  try {
    const pilot = await context.newPage()
    const editor = await context.newPage()

    await context.route('http://127.0.0.1:8111/**', route => route.fulfill({
      json: { valid: false }, headers: { 'Access-Control-Allow-Origin': '*' },
    }))

    for (const page of [pilot, editor]) {
      await page.goto(origin)
      await page.locator('#open-settings').click()
    }
    await pilot.locator('[name=playerStats]').uncheck()
    await Promise.all([
      pilot.locator('#settings-form button[type=submit]').click(),
      editor.locator('#settings-skin label').filter({ hasText: 'USA' }).click(),
    ])
    await pilot.locator('#settings-dialog').waitFor({ state: 'hidden' })
    await pilot.reload()
    await pilot.locator('#open-settings').click()
    expect(await pilot.locator('[name=playerStats]').isChecked()).toBe(false)
    await editor.locator('#cancel-settings').click()
    await editor.waitForFunction(() => JSON.parse(localStorage.getItem('wolfpack-v2-preferences')!).skin === 'usa')
    expect(await editor.evaluate(() => JSON.parse(localStorage.getItem('wolfpack-v2-preferences')!)))
      .toMatchObject({ skin: 'usa', playerStats: false })
  } finally { await context.close() }
}, 15000)

test("squad sidebar popover is bounded, dismissible, and saves only its own preferences", async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  try {
    const page = await instance.newPage();
    await referenceFixtures(page.context());
    await page.route("http://127.0.0.1:8111/**", route => route.fulfill({ json: { valid: false }, headers: { "Access-Control-Allow-Origin": "*" } }));
    await page.goto(origin);
    expect(await page.locator(".squad > *").evaluateAll(els => els.map(el => el.className))).toEqual(["section-head", "table-wrap"]);
    expect(await page.locator(".squad .section-head").innerText()).toContain("Squad");
    expect(await page.locator(".sidebar #squad-popover #enter, .sidebar #squad-popover #leave, .sidebar #squad-popover #forget, .sidebar #squad-popover #invite, .sidebar #squad-popover #copy-invite, .sidebar #squad-popover #squad-status, .sidebar #squad-popover #publish-status, .sidebar #squad-popover .awards, .sidebar #squad-form").count()).toBe(9);
    expect(await page.locator("#squad-popover").getAttribute("role")).toBe("region");
    expect(await page.locator("#publish-status").textContent()).toBe("Sharing starts when the game and squad are connected.");
    expect(await page.locator("#settings-form [name=squad], #settings-form [name=shareInstruments]").count()).toBe(0);
    expect(await page.locator("#settings-form [name=player], #settings-form [name=playerStats], #settings-form [name=speed]").count()).toBe(3);

    for (const [width, height] of [[1440, 900], [1080, 1920], [768, 1024], [320, 640], [640, 320]]) {
      await page.setViewportSize({ width, height });
      await openSquad(page);
      expect(await page.locator(".sidebar").getByRole("region", { name: "Squad" }).count()).toBe(1);
      const bounds = await page.locator("#squad-popover").boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(height);
      expect(await page.locator("#squad-popover").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      if (width === 1080 || width === 768) {
        const rail = await page.locator('.sidebar').boundingBox()
        const trigger = await page.locator('#open-squad').boundingBox()

        expect(bounds!.y).toBeGreaterThanOrEqual(rail!.height)
        expect(bounds!.x + bounds!.width).toBeCloseTo(trigger!.x + trigger!.width, 0)
      }
      if (width === 320) {
        const fit = await page.evaluate(() => {
          const popover = document.querySelector("#squad-popover")!.getBoundingClientRect();
          const sharing = document.querySelector("#squad-form .sharing-preference")!.getBoundingClientRect();
          const save = document.querySelector("#squad-form button")!.getBoundingClientRect();
          const help = document.querySelector("#sharing-help")!.getBoundingClientRect();
          return { popoverBottom: popover.bottom, sharingBottom: sharing.bottom, saveBottom: save.bottom, helpWidth: help.width, sharingWidth: sharing.width };
        });
        expect(fit.sharingBottom).toBeLessThanOrEqual(fit.popoverBottom);
        expect(fit.saveBottom).toBeLessThanOrEqual(fit.popoverBottom);
        expect(fit.helpWidth).toBe(fit.sharingWidth);
      }
      if (process.env.SQUAD_SCREENSHOTS && width !== 640) await page.screenshot({ path: `${process.env.SQUAD_SCREENSHOTS}/squad-${width}.png` });
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => document.querySelector("#squad-popover")!.contains(document.activeElement))).toBe(true);
      await page.keyboard.press("Escape");
      expect(await page.locator("#squad-popover").evaluate(el => el.matches(":popover-open"))).toBe(false);
      expect(await page.locator("#open-squad").evaluate(el => document.activeElement === el)).toBe(true);
      if (process.env.SQUAD_SCREENSHOTS && width !== 640) await page.screenshot({ path: `${process.env.SQUAD_SCREENSHOTS}/squad-closed-${width}.png` });
      if (width === 320) {
        await openSquad(page);
        await page.getByRole("button", { name: "Close squad" }).focus();
        await page.keyboard.press("Enter");
        expect(await page.locator("#squad-popover").evaluate(el => el.matches(":popover-open"))).toBe(false);
        expect(await page.locator("#open-squad").evaluate(el => document.activeElement === el)).toBe(true);
        await openSquad(page);
        await page.getByRole("button", { name: "Save squad preferences" }).focus();
        await page.keyboard.press("Enter");
        await page.locator('#squad-popover').waitFor({ state: 'hidden' })
        expect(await page.locator("#squad-popover").evaluate(el => el.matches(":popover-open"))).toBe(false);
        expect(await page.locator("#open-squad").evaluate(el => document.activeElement === el)).toBe(true);
      }
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator("#open-settings").click();
    await page.locator('[name=player]').fill("Pilot");
    await page.locator('[name=playerStats]').uncheck();
    await page.locator('#settings-form button[type=submit]').click();
    await openSquad(page);
    await page.locator('#squad-form [name=squad]').fill("Discarded");
    await page.locator('#squad-form [name=shareInstruments]').uncheck();
    await page.keyboard.press("Escape");
    await openSquad(page);
    expect(await page.locator('#squad-form [name=squad]').inputValue()).toBe("Wolf Pack");
    expect(await page.locator('#squad-form [name=shareInstruments]').isChecked()).toBe(true);
    await page.locator('#squad-form [name=shareInstruments]').uncheck();
    await page.locator('#squad-form [name=squad]').fill("   ");
    await page.locator('#squad-form button[type=submit]').click();
    expect(await page.locator('#squad-form [name=squad]').evaluate((el: HTMLInputElement) => el.validity.valid)).toBe(false);
    await page.locator('#squad-form [name=squad]').fill("Wing");
    await page.locator('#squad-form button[type=submit]').click();
    await page.locator('#squad-popover').waitFor({ state: 'hidden' })
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("wolfpack-v2-preferences")!))).toMatchObject({ player: "Pilot", playerStats: false, squad: "Wing", shareInstruments: false });
    expect(await page.locator("#publish-status").textContent()).toBe("Instrument sharing is off.");
    await page.locator("#open-settings").click();
    await page.locator('[name=player]').fill("Pilot two");
    await page.locator('#settings-form button[type=submit]').click();
    await page.locator('#settings-dialog').waitFor({ state: 'hidden' })
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("wolfpack-v2-preferences")!))).toMatchObject({ player: "Pilot two", playerStats: false, squad: "Wing", shareInstruments: false });
    await openSquad(page);
    await page.locator('#squad-form [name=squad]').fill("Dismissed");
    await page.locator("#main").click({ position: { x: 5, y: 5 } });
    expect(await page.locator("#squad-popover").evaluate(el => el.matches(":popover-open"))).toBe(false);
    await openSquad(page);
    expect(await page.locator('#squad-form [name=squad]').inputValue()).toBe("Wing");
  } finally { await instance.close(); }
}, 30000);

test('offline aircraft prints rotate, respect pause and yield to the live map', async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium' })

  try {
    const page = await instance.newPage({ reducedMotion: 'reduce' })
    const caption = page.locator('#aircraft-name')
    let live = false

    await page.clock.install()
    await page.route('http://127.0.0.1:8111/**', route => {
      const path = new URL(route.request().url()).pathname

      if (path === '/map.img') return route.fulfill({ contentType: 'image/png', body: image })

      return route.fulfill({
        headers: { 'Access-Control-Allow-Origin': '*' },
        json: live && path === '/map_info.json' ? { map_generation: 1 } : { valid: false },
      })
    })
    await page.goto(origin)
    await waitText(page, '#aircraft-name', 'P-51D-30 Mustang')
    await page.clock.fastForward(13_000)
    expect(await caption.textContent()).toBe('P-51D-30 Mustang')
    await page.getByRole('button', { name: 'Previous aircraft' }).press('Enter')
    await waitText(page, '#aircraft-name', 'F4U-1A Corsair')
    await page.getByRole('button', { name: 'Next aircraft' }).click()
    await waitText(page, '#aircraft-name', 'P-51D-30 Mustang')
    await page.getByRole('button', { name: 'Resume rotation' }).click()
    await page.clock.fastForward(12_000)
    await waitText(page, '#aircraft-name', 'Spitfire F Mk IX')
    await page.getByRole('button', { name: 'Pause rotation' }).click()
    await page.clock.fastForward(13_000)
    expect(await caption.textContent()).toBe('Spitfire F Mk IX')
    await page.getByRole('button', { name: 'Resume rotation' }).click()
    live = true
    await waitVisible(page, '#live-map', true)
    expect(await page.locator('#aircraft-prints').isVisible()).toBe(false)
    expect(await page.locator('#map-status').isVisible()).toBe(false)
    live = false
    await waitVisible(page, '#live-map', false)
    expect(await caption.isVisible()).toBe(true)
    expect(await caption.textContent()).toBe('Spitfire F Mk IX')
  } finally {
    await instance.close()
  }
}, 30_000)

test('settings skin applies immediately and keeps its aircraft cycle after reload', async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium' })
  try {
    const page = await instance.newPage({ reducedMotion: 'reduce' })
    const catalog = {
      usa: ['p-51d-30', 'p-38j', 'f4u-1a'],
      'great-britain': ['spitfire-f-mk-ix', 'hurricane-mk-i', 'mosquito-fb-mk-vi'],
      germany: ['bf-109-f-4', 'fw-190-a-5', 'me-262-a-1a'],
      japan: ['a6m2-zero', 'ki-43-ii', 'n1k2-j'],
    }
    const next = page.getByRole('button', { name: 'Next aircraft' })
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    const openSettings = () => page.getByRole('button', { name: 'Settings', exact: true }).click()
    const skins = settings.getByRole('group', { name: 'Skin' })

    // Click the badge to verify that the whole tile selects its radio.
    const chooseSkin = async (skin: string) => {
      const badge = skins.locator(`input[value="${skin}"] + img`)
      const favicon = page.locator('link[rel=icon]')
      const png = skin === 'default' || skin === 'japan'
      const emblem = skin === 'default' ? '/wolf.png' : `/emblems/${skin}.${png ? 'png' : 'svg'}`

      await badge.click()
      expect(await badge.getAttribute('src')).toBe(emblem)
      expect(await page.locator('.brand img').getAttribute('src')).toBe(emblem)
      expect(await favicon.getAttribute('href')).toBe(emblem)
      expect(await favicon.getAttribute('type')).toBe(png ? 'image/png' : 'image/svg+xml')
      expect(await badge.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
      expect(await skins.getByRole('radio', { checked: true }).inputValue()).toBe(skin)
      expect(await settings.isVisible()).toBe(true)
      expect(await page.locator('html').getAttribute('data-skin')).toBe(skin === 'default' ? null : skin)
      await page.waitForFunction(expected =>
        JSON.parse(localStorage.getItem('wolfpack-v2-preferences') ?? '{}').skin === expected, skin)
    }
    const closeSettings = () => page.getByRole('button', { name: 'Close settings' }).click()
    const print = async (previous?: string) => page.waitForFunction(old => {
      const item = document.querySelector<HTMLImageElement>('#aircraft-print img')
      if (!item?.naturalWidth || item.naturalWidth !== item.naturalHeight) return false
      const file = item.src.split('/').at(-1)!.replace(/\.webp$/, '')
      return file !== old && file
    }, previous, { timeout: 9000 }).then(handle => handle.jsonValue())

    await page.route('http://127.0.0.1:8111/**', route => route.fulfill({
      json: { valid: false }, headers: { 'Access-Control-Allow-Origin': '*' },
    }))
    await page.goto(origin)
    expect(await print()).toBe('p-51d-30')
    // Delay a previously unseen opening print and verify that the old one clears
    // immediately when the new skin is selected, not just after it decodes.
    let allowImage!: () => void
    const hold = new Promise<void>(resolve => { allowImage = resolve })
    await page.route('**/aircraft/a6m2-zero.webp', async route => { await hold; await route.continue() }, { times: 1 })
    try {
      await openSettings()
      await page.locator('#settings-form [name=player]').fill('')
      await page.locator('#settings-form [name=diagnostics]').check()
      await chooseSkin('japan')
      expect(await page.locator('#aircraft-print img').count()).toBe(0)
      expect(await page.locator('#settings-form [name=player]').inputValue()).toBe('')
      expect(await page.locator('#settings-form [name=diagnostics]').isChecked()).toBe(true)
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('wolfpack-v2-preferences')!))).toMatchObject({ player: 'You', diagnostics: false })
    } finally {
      allowImage()
    }
    expect(await print()).toBe('a6m2-zero')
    await chooseSkin('default')
    await settings.getByRole('button', { name: 'Cancel', exact: true }).click()
    const defaultFirst = await print()
    let previous = defaultFirst
    const all = [defaultFirst]
    for (let i = 1; i <= 12; i++) {
      await next.click()
      previous = await print(previous)
      all.push(previous)
    }
    expect(all.pop()).toBe(defaultFirst)
    expect(all.sort()).toEqual(Object.values(catalog).flat().sort())

    for (const [skin, expected] of Object.entries(catalog)) {
      await openSettings()
      expect(await page.locator('#settings-form [name=player]').inputValue()).toBe('You')
      expect(await page.locator('#settings-form [name=diagnostics]').isChecked()).toBe(false)
      await chooseSkin(skin)
      await closeSettings()
      await page.waitForFunction(skin => {
        const emblem = document.querySelector<HTMLImageElement>('h1 .skin-wings')
        return emblem?.naturalWidth && !emblem.hidden && emblem.src.endsWith(`/emblems/${skin}-wings.svg`)
      }, skin, { timeout: 9000 })
      const first = await print()
      expect(first).toBe(expected[0]!)
      previous = first
      const country = [first]
      for (let i = 1; i <= 3; i++) {
        await next.click()
        previous = await print(previous)
        country.push(previous)
      }
      expect(country.pop()).toBe(first)
      expect(country.sort()).toEqual([...expected].sort())
    }

    await page.reload()
    expect(await print()).toBe('a6m2-zero')
    expect(await page.locator('html').getAttribute('data-skin')).toBe('japan')
    await openSettings()
    expect(await skins.getByRole('radio', { name: 'Japan' }).isChecked()).toBe(true)
    await skins.getByRole('radio', { name: 'Japan' }).press('ArrowLeft')
    expect(await skins.getByRole('radio', { name: 'Germany' }).isChecked()).toBe(true)
    expect(await page.locator('html').getAttribute('data-skin')).toBe('germany')
    await closeSettings()
    await page.evaluate(() => localStorage.setItem('wolfpack-v2-preferences', JSON.stringify({ skin: 'unsupported' })))
    await page.reload()
    expect(await print()).toBe('p-51d-30')
    expect(await page.locator('html').getAttribute('data-skin')).toBeNull()
    expect(await page.locator('h1 .skin-wings').isVisible()).toBe(false)

    await page.setViewportSize({ width: 320, height: 640 })
    await openSettings()
    expect(await skins.getByRole('radio', { name: 'Default' }).isChecked()).toBe(true)
    expect(await settings.locator('.dialog-body').evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true)
    await chooseSkin('germany')
    expect(await print()).toBe('bf-109-f-4')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await closeSettings()
  } finally {
    await instance.close()
  }
}, 60_000)

test('portrait panel order supports dragging, keyboard and tap without changing the landscape layout', async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium' })

  try {
    const viewport = { width: 1080, height: 1920 }
    const page = await instance.newPage({ viewport, hasTouch: true, reducedMotion: 'reduce' })
    const map = page.getByRole('button', { name: 'Move Map', exact: true })
    const storageKey = 'wolfpack-v2-portrait-order'
    const defaults = ['squad', 'instruments', 'map', 'sightings']
    const mapFirst = ['map', 'squad', 'instruments', 'sightings']

    // A portrait move must update both the visual order and the keyboard reading order.
    async function checkOrder(expected: string[]) {
      await page.waitForFunction(ids => {
        const panels = [...document.querySelectorAll<HTMLElement>('main > [data-panel]')]

        return panels.length === ids.length && panels.every((panel, i) => {
          const previous = panels[i - 1]?.getBoundingClientRect()

          return panel.dataset.panel === ids[i] && (!previous || previous.bottom <= panel.getBoundingClientRect().top)
        })
      }, expected)
    }

    await page.route('http://127.0.0.1:8111/**', route => route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' }, json: { valid: false },
    }))
    await page.goto(origin)
    await checkOrder(defaults)
    const grip = await map.boundingBox()
    const squad = await page.locator('.squad').boundingBox()

    for (const cancel of [true, false]) {
      await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2)
      await page.mouse.down()
      await page.mouse.move(grip!.x, squad!.y + 8, { steps: 6 })
      expect(await page.locator('.squad.drop-before').count()).toBe(1)
      if (cancel) await page.keyboard.press('Escape')
      await page.mouse.up()
      await checkOrder(cancel ? defaults : mapFirst)
      expect(await page.locator('.moving, .drop-before, .drop-after').count()).toBe(0)
    }
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), storageKey)).toEqual(mapFirst)
    await page.reload()
    await checkOrder(mapFirst)
    await page.setViewportSize({ width: 1440, height: 900 })
    expect(await page.locator('.panel-grip:visible').count()).toBe(0)
    expect(await page.locator('.squad').evaluate(panel =>
      panel.getBoundingClientRect().bottom <= document.querySelector('#map')!.getBoundingClientRect().top,
    )).toBe(true)
    await page.setViewportSize(viewport)
    await checkOrder(mapFirst)
    await map.press('ArrowDown')
    await checkOrder(['squad', 'map', 'instruments', 'sightings'])
    expect(await map.evaluate(button => document.activeElement === button)).toBe(true)
    await map.tap()
    await page.getByRole('button', { name: 'Move down', exact: true }).tap()
    await checkOrder(defaults)
    await page.evaluate(key => localStorage.setItem(key, '["map","map","instruments","sightings"]'), storageKey)
    await page.reload()
    await checkOrder(defaults)
  } finally {
    await instance.close()
  }
}, 30_000)

test("responsive live layout, accessible icon controls and native map aspect", async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  try {
    const page = await instance.newPage();
    await referenceFixtures(page.context());
    await page.route("http://127.0.0.1:8111/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/map.img") return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="1024"/>' });
      return route.fulfill({ contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(path === "/map_info.json" ? { map_generation: 1 } : { valid: false }) });
    });
    await page.goto(origin);
    await waitVisible(page, "#live-map", true);
    expect(await page.locator(".squad thead th").allTextContents()).toEqual(["Player", "Aircraft", "Vy 100%", "Vy WEP", "IAS", "Altitude", "Bearing", "Climb rate", "Throttle"]);
    expect(await page.locator(".instrument-readings > div").count()).toBe(8);
    expect(await page.locator(".trace").count()).toBe(7);
    expect(await page.locator("#show-own, #mode-toggle, #share, .connection-bar, .sample-marker").count()).toBe(0);
    expect(await page.getByRole("button", { name: "Settings", exact: true }).count()).toBe(1);
    expect(await page.getByRole("button", { name: "Reconnect game and squad" }).count()).toBe(0);
    expect(await page.locator(".connection-dot").count()).toBe(2);
    expect(await page.getByRole('button', { name: /^Game connection/ }).count()).toBe(1)

    expect(await page.locator('.map-contacts-summary, .live-legend, .live-key').count()).toBe(0)
    const viewports = [
      [1440, 900], [1024, 768], [901, 768], [800, 600], [390, 844],
      [768, 1024], [1080, 1920], [1440, 2560], [1440, 1500],
    ]

    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      const layout = await page.evaluate(() => {
        const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        return { map: rect("#map").toJSON(), instruments: rect(".instruments").toJSON(), sightings: rect(".sightings").toJSON(), squad: rect(".squad").toJSON(), sidebar: rect(".sidebar").toJSON(), mark: rect(".brand img").toJSON(), ias: getComputedStyle(document.querySelector('[data-value="ias"]')!).fontSize };
      });
      const vertical = width >= 701 && width / height <= 0.8

      expect(layout.sidebar.width).toBe(vertical ? width : width <= 700 ? 72 : width <= 1100 ? 94 : 120)
      expect(layout.mark.width).toBe(width <= 700 ? 45 : 52.5);
      expect(layout.squad.bottom).toBeLessThanOrEqual(layout.map.top);
      expect(await page.locator(".chat, #chat-list").count()).toBe(0);
      if (vertical) {
        expect(layout.sidebar.bottom).toBeLessThanOrEqual(layout.squad.top)
        expect(layout.squad.bottom).toBeLessThanOrEqual(layout.instruments.top)
        expect(layout.instruments.width).toBeCloseTo(layout.squad.width, 0)
        expect(layout.instruments.bottom).toBeLessThanOrEqual(layout.map.top)
        expect(layout.map.left - layout.squad.left).toBeCloseTo(layout.squad.right - layout.map.right, 0)
        expect(layout.map.width).toBeCloseTo(height / 2, 0)
        expect(layout.map.bottom).toBeLessThanOrEqual(layout.sightings.top)
        expect(await page.locator('.instrument-readings > div').evaluateAll(cells =>
          new Set(cells.map(cell => cell.getBoundingClientRect().left)).size,
        )).toBe(4)

        for (const kind of ['game', 'squad']) {
          await page.locator(`[data-connection="${kind}"]`).focus()
          const tooltip = await page.locator(`#${kind}-tooltip`).boundingBox()

          expect(tooltip!.y).toBeGreaterThanOrEqual(layout.sidebar.bottom)
          expect(tooltip!.x).toBeGreaterThanOrEqual(0)
          expect(tooltip!.x + tooltip!.width).toBeLessThanOrEqual(width)
        }
        await page.locator('#open-settings').focus()
      } else if (width >= 701) {
        expect(layout.sightings.left).toBeGreaterThanOrEqual(layout.map.right - 1);
        expect(layout.sightings.left).toBeCloseTo(layout.instruments.left, 0);
        expect(layout.sightings.width).toBeCloseTo(layout.instruments.width, 0);
        expect(layout.sightings.bottom + 12).toBeCloseTo(layout.instruments.top, 0)
        expect(layout.map.bottom).toBeCloseTo(layout.instruments.bottom, 0)
        expect(layout.map.width / (layout.map.width + layout.sightings.width)).toBeCloseTo(0.432, 3)
      } else {
        expect(layout.map.width / layout.squad.width).toBeCloseTo(0.8, 3)
        expect(layout.map.left - layout.squad.left).toBeCloseTo(layout.squad.right - layout.map.right, 0)
        expect(layout.sightings.top).toBeGreaterThanOrEqual(layout.map.bottom);
        expect(layout.instruments.top).toBeGreaterThanOrEqual(layout.sightings.bottom);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      expect(layout.ias).toBe(width <= 700 ? "28px" : "35px");
      if (width === 1440) expect(await page.locator(".squad table").evaluate(el => getComputedStyle(el).display)).toBe("table");
      if (width === 1024 || width === 390) expect(await page.locator(".squad table").evaluate(el => getComputedStyle(el).display)).toBe("block");
      await page.evaluate(() => { document.documentElement.style.fontSize = "24px"; });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      const squadBounds = await page.evaluate(() => {
        const panel = document.querySelector(".squad")!.getBoundingClientRect();
        const table = document.querySelector(".squad table")!.getBoundingClientRect();
        return { panelLeft: panel.left, panelRight: panel.right, tableLeft: table.left, tableRight: table.right };
      });
      expect(squadBounds.tableLeft).toBeGreaterThanOrEqual(squadBounds.panelLeft - 1);
      expect(squadBounds.tableRight).toBeLessThanOrEqual(squadBounds.panelRight + 1);
      await page.evaluate(() => { document.documentElement.style.fontSize = ""; });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    const ratio = await page.locator("#live-map").evaluate(el => { const r = el.getBoundingClientRect(); return r.width / r.height; });
    expect(ratio).toBeCloseTo(2, 2);
  } finally { await instance.close(); }
}, 30000);

test('map recognition is local, generation-bound and optional when pixel access fails', async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium' })

  try {
    const page = await instance.newPage()
    const cells = [8, 5, 3, 7, 31, 31, 15, 143].flatMap((row, y) =>
      Array.from({ length: 8 }, (_, x) => row & (128 >> x) ? `<rect x="${x}" y="${y}" width="1" height="1"/>` : '')
    )
    const body = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 8 8">
      <rect width="8" height="8"/><g fill="white">${cells.join('')}</g></svg>`
    const images: string[] = []
    let generation = 1
    let name: string | undefined

    await referenceFixtures(page.context())
    await page.route('http://127.0.0.1:8111/**', async route => {
      const url = new URL(route.request().url())

      if (url.pathname === '/map.img') {
        images.push(url.search)
        await route.fulfill({
          body,
          contentType: 'image/svg+xml',
          headers: { 'Access-Control-Allow-Origin': generation === 1 ? '*' : 'https://other.invalid' },
        })

        return
      }

      const json = url.pathname === '/map_info.json'
        ? { map_generation: generation, map_name: name, map_min: [0, 0], map_max: [2000, 3000] }
        : { valid: false }

      await route.fulfill({ json, headers: { 'Access-Control-Allow-Origin': '*' } })
    })
    await page.goto(origin)
    await waitText(page, '#map-metadata', 'Ruhr · 6 km²')
    name = 'Game name'
    await waitText(page, '#map-name', 'Game name')
    name = undefined
    await waitText(page, '#map-name', 'Ruhr')
    expect(images).toEqual(['?gen=1'])
    generation = 2
    await page.waitForFunction(() => {
      const map = document.querySelector<HTMLImageElement>('#live-map')!

      return map.src.endsWith('?gen=2') && !map.hidden && map.complete && map.naturalWidth > 0
    })
    expect(await page.locator('#map-metadata').innerText()).toBe('6 km²')
    expect(images).toEqual(['?gen=1', '?gen=2', '?gen=2'])
  } finally {
    await instance.close()
  }
}, 30000)

test("local map aircraft contacts are anonymous, current, generation-bound and independent of radio reports", async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await instance.newContext();
  try {
    await referenceFixtures(context);
    const pilot = await context.newPage(), viewer = await context.newPage();
    const calls: Array<{ page: Page; path: string }> = [];
    let generation: number | null = null;
    let secondMetadata: Record<string, unknown> = {};
    let failObjects = false;
    let holdObjects = false;
    let releaseObjects: (() => void) | undefined;
    let notifyHeld: (() => void) | undefined;
    let held = new Promise<void>(resolve => { notifyHeld = resolve; });
    const chat: Array<{ id: number; msg: string; sender: string; enemy: boolean; mode: string }> = [];
    const initialObjects = [
      { type: "aircraft", icon: "Player", color: "#24D921", x: .25, y: .75 },
      { type: "aircraft", icon: "Fighter", "color[]": [24, 90, 255], x: .75, y: .25 },
      { type: "aircraft", icon: "Fighter", color: "#fa3200", x: .5, y: .6 },
      { type: "ground_model", color: "#fa3200", x: .5, y: .5 },
    ];
    let objects: unknown = initialObjects;
    await context.addInitScript(() => localStorage.setItem("wolfpack-v2-preferences", JSON.stringify({ playerStats: false })));
    await context.route("http://127.0.0.1:8111/**", async route => {
      const req = route.request(), path = new URL(req.url()).pathname, page = req.frame().page();
      calls.push({ page, path });
      if (path === "/map.img") return void await route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"/>' });
      if (path === "/map_obj.json" && holdObjects) {
        const snapshot = objects;
        notifyHeld?.();
        await new Promise<void>(resolve => { releaseObjects = resolve; });
        try { await route.fulfill({ json: snapshot, headers: { "Access-Control-Allow-Origin": "*" } }); } catch { /* aborted on reconnect */ }
        return;
      }
      if (path === "/map_obj.json" && failObjects) return void await route.fulfill({ status: 503, headers: { "Access-Control-Allow-Origin": "*" } });
      const body = path === "/map_info.json" ? page === viewer || generation === null ? { valid: false } : generation === 1
        ? { map_generation: generation, map_name: "<Valley>", map_min: [-1000, "500"], map_max: [3000, "2500"] }
        : { map_generation: generation, ...secondMetadata }
        : path === "/map_obj.json" ? objects : path === "/gamechat" ? chat : { valid: false };
      await route.fulfill({ json: body, headers: { "Access-Control-Allow-Origin": "*" } });
    });
    await pilot.goto(origin); await viewer.goto(origin);
    await waitText(pilot, "#map-status", "waiting for a valid map");
    expect(calls.some(call => call.path === "/map_obj.json")).toBe(false);
    holdObjects = true; generation = 1;
    await held;
    await waitVisible(pilot, "#live-map", true);
    expect(await pilot.locator("#map-metadata").textContent()).toBe("<Valley> · 8 km²");
    expect(await pilot.locator("#map-name").locator("*").count()).toBe(0);
    expect(await pilot.locator(".live-contact").count()).toBe(0);
    holdObjects = false; releaseObjects!();
    await waitText(pilot, "#contacts-status", "1 ownship · 1 friendly · 1 enemy");
    expect(await pilot.locator('#contacts-status.visually-hidden').count()).toBe(1)
    expect(await pilot.locator(".live-contact").count()).toBe(3);
    expect(await pilot.locator("#sighting-rows tr").count()).toBe(0);
    expect(calls.some(call => call.page === viewer && call.path === "/map_obj.json")).toBe(false);
    await waitText(pilot, "#sighting-empty", "Waiting for a new English");
    chat.push({ id: 1, msg: "Attack RadioTarget(Plane)! [D4, alt. 4 200 m]", sender: "Scout", enemy: false, mode: "Team" });
    await waitText(pilot, "#sighting-rows", "RadioTarget");
    expect(await pilot.locator("#selected-player").textContent()).toBe("RadioTarget");
    expect(await pilot.locator("#selected-grid").textContent()).toBe("D4");
    expect(await pilot.locator(".sightings #selected-report").count()).toBe(1);
    expect(await pilot.locator(".map-panel.panel").count()).toBe(0);
    expect(await pilot.locator(".map-head").count()).toBe(0);
    for (const [width, height] of [[1440, 900], [800, 600], [390, 844]]) {
      await pilot.setViewportSize({ width, height });
      const position = await pilot.evaluate(() => {
        const image = document.querySelector("#live-map")!.getBoundingClientRect();
        const marker = document.querySelector(".live-contact.friendly")!.getBoundingClientRect();
        const map = document.querySelector('#map')!.getBoundingClientRect()
        const plot = document.querySelector('.map-image-viewport')!.getBoundingClientRect()
        const ownEl = document.querySelector(".live-contact.own")!;
        const own = ownEl.getBoundingClientRect();
        const label = document.querySelector("#map-metadata")!.getBoundingClientRect();
        const north = document.querySelector("#live-map-frame .map-overlay .map-scale")!.getBoundingClientRect();
        const instruments = document.querySelector('.instruments')!.getBoundingClientRect()
        return { x: (marker.left + marker.width / 2 - image.left) / image.width, y: (marker.top + marker.height / 2 - image.top) / image.height, spanX: (marker.left + marker.width / 2 - own.left - own.width / 2) / plot.width, spanY: (own.top + own.height / 2 - marker.top - marker.height / 2) / plot.height, plotTop: plot.top, ratio: image.width / image.height, width: image.width / map.width, markerWidth: marker.width, markerHeight: marker.height, label: label.toJSON(), map: map.toJSON(), north: north.toJSON(), instrumentsBottom: instruments.bottom, inMap: !!document.querySelector("#map #map-metadata"), inFrame: !!document.querySelector("#live-map-frame .map-overlay .map-scale"), ownWidth: own.width, ownHeight: own.height, ownBackground: getComputedStyle(ownEl).backgroundColor, ownRadius: getComputedStyle(ownEl).borderRadius, friendlyBackground: getComputedStyle(document.querySelector(".live-contact.friendly")!).backgroundColor, ownZIndex: parseInt(getComputedStyle(ownEl).zIndex), friendlyZIndex: parseInt(getComputedStyle(document.querySelector(".live-contact.friendly")!).zIndex) || 0 };
      });
      expect(position.ratio).toBeCloseTo(2, 2);
      expect(position.width).toBeCloseTo(1.6, 2);
      expect(position.x).toBeCloseTo(.75, 2); expect(position.y).toBeCloseTo(.25, 2);
      expect(position.spanX).toBeCloseTo(.8, 2); expect(position.spanY).toBeCloseTo(.8, 2);
      expect(position.markerWidth).toBe(12); expect(position.markerHeight).toBe(12);
      expect(position.inMap).toBe(true);
      expect(position.inFrame).toBe(true);
      expect(Math.max(position.label.bottom, position.north.bottom)).toBeLessThanOrEqual(position.plotTop)
      expect(position.label.top).toBeGreaterThanOrEqual(position.map.top);
      expect(position.label.right).toBeLessThanOrEqual(position.map.right + 1);
      expect(position.north.left).toBeGreaterThanOrEqual(position.map.left - 1);
      expect(position.north.right).toBeLessThanOrEqual(position.map.right + 1);
      expect(position.north.top).toBeGreaterThanOrEqual(position.map.top - 1);
      expect(position.north.bottom).toBeLessThanOrEqual(position.map.bottom + 1);
      expect(position.north.left).toBeGreaterThanOrEqual(position.label.right - 1);
      if (width >= 701 && width > height) expect(position.map.bottom).toBeCloseTo(position.instrumentsBottom, 0)
      expect(position.ownWidth).toBe(12); expect(position.ownHeight).toBe(12);
      expect(position.ownRadius).toBe("50%");
      expect(position.ownBackground).toBe("rgb(63, 191, 95)");
      expect(position.ownBackground).not.toBe(position.friendlyBackground);
      expect(position.ownZIndex).toBeGreaterThan(position.friendlyZIndex);
    }
    objects = [{ type: "aircraft", icon: "Fighter", color: "#fa3200", x: .6, y: .4 }];
    await pilot.waitForFunction(() => document.querySelectorAll(".live-contact").length === 1 && Math.abs(parseFloat((document.querySelector(".live-contact.enemy") as HTMLElement).style.left) - 50) < .01);
    expect(await pilot.locator(".live-contact").count()).toBe(1);
    expect(await pilot.locator("#live-map").evaluate(el => el.getBoundingClientRect().width / document.querySelector("#map")!.getBoundingClientRect().width)).toBeCloseTo(4, 2);
    failObjects = true;
    await waitText(pilot, "#contacts-status", "feed unavailable");
    expect(await pilot.locator('#contacts-status:not(.visually-hidden)').isVisible()).toBe(true)
    expect(await pilot.locator("#live-map").evaluate(el => el.getBoundingClientRect().width / document.querySelector("#map")!.getBoundingClientRect().width)).toBeCloseTo(1, 2);
    failObjects = false; objects = [{ type: "aircraft", icon: "Player", x: 0, y: 1 }];
    await waitText(pilot, "#contacts-status", "1 ownship");
    expect(await pilot.locator('#contacts-status.visually-hidden').count()).toBe(1)
    const edge = await pilot.evaluate(() => {
      const marker = document.querySelector(".live-contact")!.getBoundingClientRect();
      const map = document.querySelector("#map")!.getBoundingClientRect();
      return { left: marker.left - map.left, bottom: marker.bottom - map.bottom, overflow: getComputedStyle(document.querySelector("#map")!).overflow };
    });
    expect(edge.left).toBeLessThan(0); expect(edge.bottom).toBeGreaterThan(0); expect(edge.overflow).toBe("visible");
    objects = [];
    await waitText(pilot, "#contacts-status", "No recognized aircraft");
    expect(await pilot.locator(".live-contact").count()).toBe(0);
    expect(await pilot.locator("#live-map").evaluate(el => el.getBoundingClientRect().width / document.querySelector("#map")!.getBoundingClientRect().width)).toBeCloseTo(1, 2);
    failObjects = true;
    await waitText(pilot, "#contacts-status", "feed unavailable");
    expect(await pilot.locator("#live-map").isVisible()).toBe(true);
    expect(await pilot.locator("#live-map").evaluate(el => el.getBoundingClientRect().width / document.querySelector("#map")!.getBoundingClientRect().width)).toBeCloseTo(1, 2);
    expect(await pilot.locator("#selected-player").textContent()).toBe("RadioTarget");
    expect(await pilot.locator("#sighting-rows tr").count()).toBe(1);
    failObjects = false; objects = initialObjects;
    await waitText(pilot, "#contacts-status", "1 ownship · 1 friendly · 1 enemy");
    // A response started on one map must never populate another generation.
    holdObjects = true; releaseObjects = undefined;
    held = new Promise<void>(resolve => { notifyHeld = resolve; });
    await held;
    generation = 2; objects = [];
    holdObjects = false; releaseObjects!();
    await pilot.waitForFunction(() => (document.querySelector("#live-map") as HTMLImageElement).src.endsWith("?gen=2"));
    await waitVisible(pilot, "#map-metadata", true);
    expect(await pilot.locator('#map-metadata').innerText()).toBe('Area unavailable')
    expect(await pilot.locator(".live-contact").count()).toBe(0);
    expect(await pilot.locator("#sighting-rows tr").count()).toBe(0);
    await waitText(pilot, "#contacts-status", "No recognized aircraft");
    secondMetadata = { map_name: "Second map" };
    await waitText(pilot, "#map-metadata", "Second map · Area unavailable");
    secondMetadata = { map_min: [0, 0], map_max: [2000, 3000] };
    await waitText(pilot, '#map-area', '6 km²')
    expect(await pilot.locator('#map-metadata').innerText()).toBe('6 km²')
    expect(await pilot.locator('#map-name').isVisible()).toBe(false)
    secondMetadata = { map_name: "Fixture Basin with a very long battlefield name", map_min: [0, 0], map_max: [60000, 40000] };
    await waitText(pilot, "#map-metadata", "Fixture Basin with a very long battlefield name · 2,400 km²");
    await pilot.setViewportSize({ width: 320, height: 640 });
    const narrowLabel = await pilot.evaluate(() => {
      const label = document.querySelector("#map-metadata")!, area = document.querySelector("#map-area")!, name = document.querySelector("#map-name")!;
      const labelRect = label.getBoundingClientRect(), areaRect = area.getBoundingClientRect(), mapRect = document.querySelector("#map")!.getBoundingClientRect(), northRect = document.querySelector(".map-scale")!.getBoundingClientRect();
      return { name: name.textContent, nameClipped: name.scrollWidth > name.clientWidth, area: area.textContent, areaClipped: area.scrollWidth > area.clientWidth || areaRect.right > labelRect.right, labelRight: labelRect.right, northLeft: northRect.left, mapRight: mapRect.right, pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
    });
    expect(narrowLabel.name).toBe("Fixture Basin with a very long battlefield name");
    expect(narrowLabel.nameClipped).toBe(true);
    expect(narrowLabel.area).toBe("2,400 km²");
    expect(narrowLabel.areaClipped).toBe(false);
    expect(narrowLabel.labelRight).toBeLessThanOrEqual(narrowLabel.mapRight + 1);
    expect(narrowLabel.labelRight).toBeLessThanOrEqual(narrowLabel.northLeft);
    expect(narrowLabel.pageOverflow).toBe(false);
    await pilot.evaluate(() => { document.documentElement.style.fontSize = "24px"; });
    const largeRootLabel = await pilot.evaluate(() => {
      const label = document.querySelector("#map-metadata")!, area = document.querySelector("#map-area")!, name = document.querySelector("#map-name")!;
      const labelRect = label.getBoundingClientRect(), areaRect = area.getBoundingClientRect(), northRect = document.querySelector(".map-scale")!.getBoundingClientRect();
      return { nameClipped: name.scrollWidth > name.clientWidth, areaClipped: area.scrollWidth > area.clientWidth || areaRect.right > labelRect.right, labelRight: labelRect.right, northLeft: northRect.left, pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
    });
    await pilot.evaluate(() => { document.documentElement.style.fontSize = ""; });
    expect(largeRootLabel.nameClipped).toBe(true);
    expect(largeRootLabel.areaClipped).toBe(false);
    expect(largeRootLabel.labelRight).toBeLessThanOrEqual(largeRootLabel.northLeft);
    expect(largeRootLabel.pageOverflow).toBe(false);
    objects = initialObjects;
    await waitText(pilot, "#contacts-status", "1 ownship · 1 friendly · 1 enemy");
    await openSquad(pilot);
    await pilot.locator("#enter").click();
    await waitText(pilot, "#squad-status", "Connected.");
    await pilot.keyboard.press("Escape");
    // Cancellation cannot publish a held old response after reconnect.
    holdObjects = true; releaseObjects = undefined;
    held = new Promise<void>(resolve => { notifyHeld = resolve; });
    await held;
    generation = null;
    await pilot.locator("#reconnect").click();
    expect(await pilot.locator(".live-contact").count()).toBe(0);
    holdObjects = false; releaseObjects!();
    await waitText(pilot, "#map-status", "waiting for a valid map");
    expect(await pilot.locator(".live-contact").count()).toBe(0);
    expect(await pilot.locator("#map-metadata").isVisible()).toBe(false);
    expect(await pilot.locator("#map-name").textContent()).toBe("");
    expect(await pilot.locator("#map-area").textContent()).toBe("");
  } finally { await context.close(); await instance.close(); }
}, 90000);

test("automatic game polling, reconnect and squad publishing remain independent", async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await browser.newContext();
  await referenceFixtures(context);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await context.addInitScript(() => {
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = descriptor => descriptor.name === ("loopback-network" as PermissionName)
      ? Promise.resolve({ state: "prompt" } as PermissionStatus) : query(descriptor);
  });
  const pilot = await context.newPage();
  const viewer = await context.newPage();
  const requests: Array<{ page: Page; path: string }> = [];
  let generation: number | null = null;
  let instrumentValid = true;
  let aircraft: string | undefined = "p-51_mk1a_usaaf";
  let imageError = false;
  let stalled = false;
  const chat: Array<{ id: number; msg: string; sender: string; enemy: boolean }> = [];
  const stalledPaths = new Set<string>();
  const releaseStalls: Array<() => void> = [];
  await context.route("http://127.0.0.1:8111/**", async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    requests.push({ page: req.frame().page(), path });
    if (stalled && req.frame().page() === pilot && path !== "/map.img") {
      stalledPaths.add(path);
      await new Promise<void>(resolve => releaseStalls.push(resolve));
      try { await route.abort(); } catch { /* The browser may already have timed out. */ }
      return;
    }
    if (path === "/map.img") {
      if (imageError) await route.fulfill({ status: 503, body: "unavailable" });
      // Playwright may supply a matching origin if omitted. Explicitly deny pixel access.
      else await route.fulfill({
        contentType: 'image/png',
        body: image,
        headers: { 'Access-Control-Allow-Origin': 'https://other.invalid' },
      })
      return;
    }
    const body = path === "/map_info.json" ? generation === null ? { valid: false } : { map_generation: String(generation) }
      : path === "/map_obj.json" ? req.frame().page() === pilot ? [{ type: "aircraft", icon: "Fighter", color: "#fa3200", x: .5, y: .5 }] : []
      : path === "/state" ? { valid: instrumentValid && req.frame().page() === pilot, "IAS, km/h": 321, "H, m": 1000 }
      : path === "/indicators" ? { valid: instrumentValid && req.frame().page() === pilot, army: "air", type: aircraft, compass: 90 }
      : path === "/gamechat" ? req.frame().page() === pilot ? chat : []
      : null;
    await route.fulfill({ status: body ? 200 : 404, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(body) });
  });
  await pilot.goto(origin);
  await viewer.goto(origin);
  await waitText(pilot, "#feed-status", "Connected to local game instruments");
  expect(await pilot.locator("#feed-status").isVisible()).toBe(false);
  expect(await pilot.locator("#squad-rows tr").count()).toBe(1);
  expect(await pilot.locator('#squad-rows td').first().textContent()).toBe('You')
  expect(await pilot.locator("#feed-status").textContent()).toContain("p-51_mk1a_usaaf · recent history");
  expect(await pilot.locator("#instrument-subtitle").count()).toBe(0);
  const unchangedAnnouncements = await pilot.evaluate(() => new Promise<number>(resolve => {
    let changes = 0;
    const observer = new MutationObserver(records => { changes += records.length; });
    for (const selector of ["#feed-status", "#publish-status"]) observer.observe(document.querySelector(selector)!, { childList: true, characterData: true, subtree: true });
    setTimeout(() => { observer.disconnect(); resolve(changes); }, 2300);
  }));
  expect(unchangedAnnouncements).toBe(0);
  await waitText(viewer, "#feed-status", "aircraft instruments are unavailable");
  expect(requests.some(r => r.page === viewer && r.path === "/state")).toBe(true);
  await openSquad(pilot);
  expect(await pilot.locator('[name="shareInstruments"]').isChecked()).toBe(true);
  await pilot.locator('[name="shareInstruments"]').uncheck();
  await pilot.keyboard.press("Escape");
  await openSquad(pilot);
  expect(await pilot.locator('[name="shareInstruments"]').isChecked()).toBe(true);
  await pilot.keyboard.press("Escape");

  // Game works without a room, and no map image is requested for invalid metadata.
  await waitText(pilot, "#feed-status", "Connected to local game instruments");
  await waitText(pilot, "#map-status", "waiting for a valid map");
  expect(await pilot.locator('[data-value="ias"]').textContent()).toBe("321");
  expect(requests.some(r => r.path === "/map.img")).toBe(false);
  expect(requests.some(r => r.path === "/map_obj.json")).toBe(false);

  generation = 7;
  await waitVisible(pilot, "#live-map", true);
  await waitText(pilot, "#contacts-status", "1 enemy");
  expect(await pilot.locator("#live-map").getAttribute("src")).toBe("http://127.0.0.1:8111/map.img?gen=7");
  expect(await pilot.locator("#live-map").getAttribute("crossorigin")).toBeNull();
  expect(await pilot.locator("#live-map").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  generation = 8;
  await pilot.waitForFunction(() => (document.querySelector("#live-map") as HTMLImageElement).src.endsWith("?gen=8"));
  await waitVisible(pilot, "#live-map", true);

  // A viewer must explicitly join, even when the invite is open.
  await openSquad(pilot); await pilot.locator("#enter").click();
  await waitText(pilot, "#squad-status", "Connected.");
  await waitText(pilot, "#publish-status", "Sharing your flight instruments with the squad.");
  const invite = await pilot.locator("#invite").getAttribute("href");
  expect(invite).toContain("#room=");
  await openSquad(pilot); await pilot.locator("#copy-invite").click();
  expect(await pilot.evaluate(() => navigator.clipboard.readText())).toBe(invite);
  await waitText(pilot, "#squad-status", "Invite copied");
  await viewer.goto(invite!);
  expect(await viewer.locator("#squad-status").textContent()).toContain("Not connected");
  expect(await viewer.locator("#open-squad").innerText()).toBe("Join squad");
  expect(await viewer.locator("#reconnect").isHidden()).toBe(true);
  await openSquad(viewer); await viewer.locator("#enter").click();
  await waitText(viewer, "#squad-status", "Connected.");
  await waitText(viewer, "#squad-rows", "321 km/h");
  expect(await viewer.locator(".live-contact").count()).toBe(0);
  const remoteAircraft = viewer.locator("#squad-rows tr").filter({ hasNotText: "(you)" }).locator('td[data-label="Aircraft"]');
  const viewerAircraft = viewer.locator("#squad-rows tr").filter({ hasText: "(you)" }).locator('td[data-label="Aircraft"]');
  const ownAircraft = pilot.locator("#squad-rows tr").filter({ hasText: "(you)" }).locator('td[data-label="Aircraft"]');
  expect(await remoteAircraft.textContent()).toBe("p-51_mk1a_usaaf");
  expect(await viewerAircraft.textContent()).toBe("—");
  expect(await ownAircraft.textContent()).toBe("p-51_mk1a_usaaf");
  expect(await pilot.locator("#show-own").count()).toBe(0);

  // A missing model is independent of the other readings, and updates propagate.
  aircraft = undefined;
  await remoteAircraft.getByText("—", { exact: true }).waitFor();
  expect(await viewer.locator("#squad-rows").textContent()).toContain("321 km/h");
  aircraft = "long_aircraft_model_".repeat(5);
  await remoteAircraft.getByText(aircraft, { exact: true }).waitFor();
  for (const [width, height] of [[1440, 900], [1024, 768], [901, 768], [390, 844]]) {
    await viewer.setViewportSize({ width, height });
    if (width === 1440) {
      expect(await viewer.locator(".squad table").evaluate(el => getComputedStyle(el).display)).toBe("table");
      expect(await viewer.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      expect(await remoteAircraft.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    await viewer.evaluate(() => { document.documentElement.style.fontSize = "24px"; });
    expect(await viewer.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await remoteAircraft.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (width === 390) {
      expect(await remoteAircraft.evaluate(el => getComputedStyle(el).display)).toBe("flex");
      expect(await remoteAircraft.evaluate(el => getComputedStyle(el, "::before").content)).toBe('"Aircraft"');
    }
    await viewer.evaluate(() => { document.documentElement.style.fontSize = ""; });
  }
  await viewer.setViewportSize({ width: 1280, height: 720 });
  aircraft = "p-51_mk1a_usaaf";
  await remoteAircraft.getByText("p-51_mk1a_usaaf", { exact: true }).waitFor();

  // Save off sends a clear, while local instruments and map remain.
  await openSquad(pilot);
  await pilot.locator('[name="shareInstruments"]').uncheck();
  await pilot.locator('#squad-form button[type="submit"]').click();
  await pilot.waitForFunction(() => JSON.parse(localStorage.getItem('wolfpack-v2-preferences') ?? '{}').shareInstruments === false)
  await viewer.waitForFunction(() => !document.querySelector("#squad-rows")?.textContent?.includes("321 km/h"));
  expect(await remoteAircraft.textContent()).toBe("—");
  expect(await ownAircraft.textContent()).toBe("p-51_mk1a_usaaf");
  expect(await ownAircraft.textContent()).toBe("p-51_mk1a_usaaf");
  expect(await pilot.locator('[data-value="ias"]').textContent()).toBe("321");
  expect(await pilot.locator("#live-map").isVisible()).toBe(true);
  await openSquad(pilot);
  await pilot.locator('[name="shareInstruments"]').check();
  await pilot.locator('#squad-form button[type="submit"]').click();
  await waitText(viewer, "#squad-rows", "321 km/h");

  // Invalid data clears, image error has no stale map, and generation recovers.
  instrumentValid = false; generation = null;
  await waitText(pilot, "#map-status", "waiting for a valid map");
  await viewer.waitForFunction(() => !document.querySelector("#squad-rows")?.textContent?.includes("321 km/h"));
  expect(await pilot.locator("#live-map").isVisible()).toBe(false);
  expect(await pilot.locator("#map-metadata").isVisible()).toBe(false);
  expect(await pilot.locator("#map-name").textContent()).toBe("");
  expect(await pilot.locator("#map-area").textContent()).toBe("");
  expect(await pilot.locator(".live-contact").count()).toBe(0);
  imageError = true; generation = 9;
  await waitText(pilot, "#map-status", "Could not load");
  expect(await pilot.locator("#live-map").isVisible()).toBe(false);
  expect(await pilot.locator("#map-metadata").isVisible()).toBe(false);
  expect(await pilot.locator("#map-name").textContent()).toBe("");
  expect(await pilot.locator("#map-area").textContent()).toBe("");
  imageError = false; generation = 10; instrumentValid = true;
  await waitVisible(pilot, "#live-map", true);
  await waitText(viewer, "#squad-rows", "321 km/h");
  await waitText(pilot, "#contacts-status", "1 enemy");

  // Freeze fixture responses and advance the page's monotonic clock to exercise expiry.
  chat.push({ id: 1, msg: "Attack StaleMapTarget(Plane)!", sender: "Scout", enemy: false });
  await waitText(pilot, "#sighting-rows", "StaleMapTarget");
  stalled = true;
  while (!stalledPaths.has("/map_info.json") || !stalledPaths.has("/state")) await pilot.waitForTimeout(50);
  await pilot.evaluate(() => {
    const now = performance.now.bind(performance);
    Object.defineProperty(performance, "now", { configurable: true, value: () => now() + 20_000 });
  });
  await waitText(pilot, "#feed-status", "Readings are stale");
  await waitText(pilot, "#map-status", "Game map is stale");
  expect(await pilot.locator("#live-map").isVisible()).toBe(false);
  expect(await pilot.locator("#map-metadata").isVisible()).toBe(false);
  expect(await pilot.locator("#map-name").textContent()).toBe("");
  expect(await pilot.locator("#map-area").textContent()).toBe("");
  expect(await pilot.locator(".live-contact").count()).toBe(0);
  expect(await pilot.locator('[data-value="ias"]').textContent()).toBe("—");
  expect(await pilot.locator("#sighting-rows").textContent()).toContain("StaleMapTarget");
  await viewer.waitForFunction(() => !document.querySelector("#squad-rows")?.textContent?.includes("321 km/h"));
  generation = 11;
  stalled = false;
  releaseStalls.splice(0).forEach(release => release());
  await pilot.evaluate(() => { delete (performance as Performance & { now?: () => number }).now; });
  await pilot.waitForFunction(() => (document.querySelector("#live-map") as HTMLImageElement).src.endsWith("?gen=11"));
  expect(await pilot.locator("#sighting-rows tr").count()).toBe(0);
  await pilot.locator("#reconnect").click();
  await waitVisible(pilot, "#live-map", true);
  await waitText(viewer, "#squad-rows", "321 km/h");
  await waitText(pilot, "#contacts-status", "1 enemy");

  // Reconnect clears current readings, history and map before new requests finish.
  stalledPaths.clear(); stalled = true;
  while (!stalledPaths.has("/state") || !stalledPaths.has("/map_info.json")) await pilot.waitForTimeout(50);
  await pilot.locator("#reconnect").click();
  expect(await pilot.locator('[data-value="ias"]').textContent()).toBe("—");
  expect(await pilot.locator('[data-trace="ias"] svg').count()).toBe(0);
  expect(await pilot.locator("#live-map").isVisible()).toBe(false);
  expect(await pilot.locator(".live-contact").count()).toBe(0);
  stalled = false;
  releaseStalls.splice(0).forEach(release => release());
  await pilot.locator("#reconnect").click();
  await waitText(pilot, "#feed-status", "Connected to local game instruments");
  await waitText(pilot, "#squad-status", "Connected.");
  await waitText(viewer, "#squad-rows", "321 km/h");

  await openSquad(pilot); await pilot.locator("#leave").click();
  expect(await pilot.locator('[data-value="ias"]').textContent()).toBe("321");
  expect(await pilot.locator("#live-map").isVisible()).toBe(true);
  await openSquad(pilot); await pilot.locator("#enter").click();
  await waitText(viewer, "#squad-rows", "321 km/h");
  // Reconnect restarts both while preserving the same private room.
  const count = requests.filter(r => r.page === pilot && r.path === "/state").length;
  await pilot.locator("#reconnect").click();
  await waitText(pilot, "#squad-status", "Connected.");
  expect(await pilot.locator("#invite").getAttribute("href")).toBe(invite);
  expect(requests.filter(r => r.page === pilot && r.path === "/state").length).toBeGreaterThan(count);
  await waitText(viewer, "#squad-rows", "321 km/h");
  await openSquad(pilot); await pilot.locator("#leave").click();
  expect(await pilot.locator("#reconnect").isHidden()).toBe(true);
  await waitText(pilot, "#feed-status", "Connected to local game instruments");
  expect(await pilot.locator("#squad-status").textContent()).toContain("Disconnected");
  await viewer.waitForFunction(() => !document.querySelector("#squad-rows")?.textContent?.includes("321 km/h"));
  expect(requests.every(r => ["/state", "/indicators", "/map_info.json", "/map_obj.json", "/map.img", "/gamechat", "/hudmsg"].includes(r.path))).toBe(true);
}, 90000);

test('busy lists leave flight readings reachable and reveal the selected report', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const page = await browser.newPage()
  const chat: { id: number; msg: string; sender: string; enemy: boolean }[] = []

  try {
    await installFakeSquad(page)
    await page.route('**/api/player-stats', route => route.fulfill({ json: {
      updated: '2026-10-17',
      modes: ['a', 'r', 's'].map(mode => ({ mode, battles: 118, killsPerBattle: 1, airKd: 1 })),
    } }))
    await page.route('http://127.0.0.1:8111/**', route => {
      const path = new URL(route.request().url()).pathname
      const headers = { 'Access-Control-Allow-Origin': '*' }
      const json = path === '/gamechat' ? chat
        : path === '/state' ? { valid: true, 'IAS, km/h': 280 }
        : path === '/map_info.json' ? { map_generation: 1, map_name: 'Mountain pass' }
        : path === '/map_obj.json' ? [[.05, .025], [.95, .025], [.5, .95]].map(([x, y], i) => ({
          type: 'aircraft', x, y, icon: i ? 'Fighter' : 'Player', color: '#fa3200',
        })) : { valid: false }

      if (path === '/map.img') return route.fulfill({ contentType: 'image/png', body: image, headers })

      return route.fulfill({ json, headers })
    })
    await page.goto(origin)
    await waitText(page, '#sighting-empty', 'Waiting for a new English')
    await openSquad(page)
    await page.locator('#enter').click()
    await page.keyboard.press('Escape')
    await page.evaluate(() => {
      const socket = (window as any).sockets[0]
      const members = Array.from({ length: 16 }, (_, i) => ({ id: String(i), name: 'Pilot ' + i, sample: null }))

      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
        type: 'welcome', selfId: '0', members, kills: null, serverNow: Date.now(),
      }) }))
    })
    await waitText(page, '#sighting-empty', 'Waiting for local or squad sightings')

    for (let id = 1; id <= 13; id++) {
      chat.push({ id, msg: `Attack Bandit${id}(Plane)! [D4, alt. 4200 m]`, sender: 'Pilot', enemy: false })
    }
    await page.waitForFunction(() => document.querySelectorAll('#sighting-rows tr').length === 13)
    expect(await page.locator('#squad-rows tr').count()).toBe(16)
    expect(await page.locator('.live-contact').count()).toBe(3)
    // Isolate poll-driven movement from the browser's animated selection scroll.
    await page.evaluate(() => { document.documentElement.style.scrollBehavior = 'auto' })
    await page.getByRole('button', { name: 'Bandit1', exact: true }).click()
    await waitText(page, '#selected-stats', 'Simulator')

    for (const [width, height] of [[980, 720], [979, 720], [390, 844]]) {
      await page.setViewportSize({ width, height })
      await page.evaluate(() => scrollTo(0, 0))
      const layout = await page.evaluate(() => {
        const labels = document.querySelector('.map-overlay')!.getBoundingClientRect()
        const markers = [...document.querySelectorAll('.live-contact')]
        const lists = [...document.querySelectorAll('.table-wrap')]

        return {
          clear: markers.every(el => el.getBoundingClientRect().top >= labels.bottom),
          bounded: lists.every(el => el.clientHeight < el.scrollHeight && getComputedStyle(el).overflowY === 'auto'),
          ias: document.querySelector('[data-value=ias]')!.getBoundingClientRect().bottom,
          overflow: document.documentElement.scrollWidth > innerWidth,
        }
      })

      expect(layout.bounded).toBe(true)
      expect(layout.clear).toBe(true)
      expect(layout.overflow).toBe(false)
      expect(layout.ias).toBeLessThan(height * (width === 390 ? 1.65 : 1))
      if (width === 979) {
        await page.locator('#sighting-rows button').last().focus()
        await page.keyboard.press('Tab')
        expect(await page.locator('#selected-stats').evaluate(el => document.activeElement === el)).toBe(true)
      }
    }
    const target = page.locator('#sighting-rows button').nth(1)

    await target.focus()
    await target.press('Enter')
    expect(await target.evaluate(el => document.activeElement === el)).toBe(true)
    expect(await page.locator('#selected-player').textContent()).toBe(await target.textContent())
    await page.waitForFunction(() => {
      const stats = document.querySelector('#selected-stats')!.getBoundingClientRect()

      return stats.top >= 0 && stats.bottom <= innerHeight
    }, null, { timeout: 2000 })
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }))
    chat.push({ id: 14, msg: 'Attack Another(Plane)!', sender: 'Pilot', enemy: false })
    await waitText(page, '#sighting-rows', 'Another')
    expect(await page.evaluate(() => scrollY)).toBe(0)
  } finally { await page.close() }
}, 25000)

test("populated sightings reflow within a narrow landscape pane", async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const page = await instance.newPage({ viewport: { width: 860, height: 768 } })
  try {
    await referenceFixtures(page.context());
    let messages = [{ id: 1, msg: "baseline", sender: "Scout", enemy: false }];
    await page.route("http://127.0.0.1:8111/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/gamechat" ? messages : { valid: false }, headers: { "Access-Control-Allow-Origin": "*" } });
    });
    await page.goto(origin);
    await waitText(page, "#sighting-empty", "Waiting for a new English");
    const list = page.locator('.sightings .table-wrap')

    expect(await list.evaluate(el => getComputedStyle(el).maskImage)).toBe('none')
    const player = "LongPilot".repeat(12), aircraft = "LongAircraft".repeat(10);
    messages = [...messages, { id: 2, msg: `Attack ${player}(${aircraft})! [D4, alt. 4200 m]`, sender: "Scout", enemy: false }];
    await waitText(page, "#sighting-rows", player);
    await page.waitForFunction(() => {
      const list = document.querySelector('.sightings .table-wrap')!

      return list.scrollHeight > list.clientHeight && getComputedStyle(list).maskImage.includes('linear-gradient')
    })
    await list.evaluate(el => { el.scrollTop = el.scrollHeight })
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.sightings .table-wrap')!).maskImage === 'none')
    const map = await page.locator('#map').boundingBox()
    const instruments = await page.locator('.instruments').boundingBox()

    expect(map!.y + map!.height).toBeCloseTo(instruments!.y + instruments!.height, 0)

    for (const fontSize of ["", "24px"]) {
      await page.evaluate(size => { document.documentElement.style.fontSize = size; }, fontSize);
      const bounds = await page.evaluate(() => {
        const panel = document.querySelector(".sightings")!.getBoundingClientRect();
        const table = document.querySelector(".sightings-table")!.getBoundingClientRect();
        const cells = [...document.querySelectorAll(".sightings-table td")].map(el => el.getBoundingClientRect());
        return { panel: panel.toJSON(), table: table.toJSON(), cells: cells.map(r => r.toJSON()), overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth, display: getComputedStyle(document.querySelector(".sightings-table")!).display };
      });
      expect(bounds.display).toBe("block");
      expect(bounds.overflow).toBe(false);
      expect(bounds.table.right).toBeLessThanOrEqual(bounds.panel.right + 1);
      for (const cell of bounds.cells) {
        expect(cell.left).toBeGreaterThanOrEqual(bounds.panel.left - 1);
        expect(cell.right).toBeLessThanOrEqual(bounds.panel.right + 1);
      }
    }
  } finally { await instance.close(); }
}, 30000);

test("chat is local, incremental and recovers without inventing sightings", async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await browser.newContext();
  await referenceFixtures(context);
  const pilot = await context.newPage(), viewer = await context.newPage();
  let generation: number | null = 1, failChat = false, failMap = false, stallChat = false, chatStalled = false;
  let buffer = [{ id: 10, msg: "Attack Old(P-40)!", sender: "Old scout", enemy: false, mode: "Team" }];
  const requests: Array<{ page: Page; path: string; cursor: string | null }> = [];
  const sent: string[] = [];
  const profileRequests: unknown[] = [];
  await context.route("**/api/player-stats", async route => {
    profileRequests.push(route.request().postDataJSON());
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ updated: "2026-11-20", modes: [{ mode: "r", battles: 300, killsPerBattle: 1.2, airKd: 2 }, { mode: "a", battles: 5, killsPerBattle: 3, airKd: null }, { mode: "s", battles: 1500, killsPerBattle: 2, airKd: 3 }] }) });
  });
  pilot.on("websocket", ws => ws.on("framesent", frame => sent.push(String(frame.payload))));
  await context.route("http://127.0.0.1:8111/**", async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    requests.push({ page: req.frame().page(), path, cursor: url.searchParams.get("lastId") });
    if (path === "/map.img") return void await route.fulfill({ status: 200, contentType: "image/png", body: image });
    if ((path === "/gamechat" && failChat) || (path === "/map_info.json" && failMap)) return void await route.fulfill({ status: 503, headers: { "Access-Control-Allow-Origin": "*" }, body: "unavailable" });
    if (path === "/gamechat" && stallChat && req.frame().page() === pilot) {
      chatStalled = true;
      await new Promise(resolve => setTimeout(resolve, 2500));
      try { await route.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify([{ id: 999, msg: "Attack Stale(Plane)!", sender: "Scout", enemy: false }]) }); } catch { /* stopped request */ }
      return;
    }
    const body = path === "/gamechat" ? req.frame().page() === viewer ? [] : [...buffer.filter(m => m.id > Number(url.searchParams.get("lastId"))), ...buffer.filter(m => m.id === Number(url.searchParams.get("lastId")))]
      : path === "/map_info.json" ? generation === null ? { valid: false } : { valid: true, map_generation: generation }
      : path === "/state" ? { valid: true, "IAS, km/h": 100 }
      : path === "/indicators" ? { valid: true, army: "air", type: "plane" } : null;
    await route.fulfill({ status: body ? 200 : 404, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(body) });
  });
  await pilot.goto(origin); await viewer.goto(origin);
  await openSquad(pilot); await pilot.locator("#enter").click(); await waitText(pilot, "#squad-status", "Connected.");
  await viewer.goto((await pilot.locator("#invite").getAttribute("href"))!); await openSquad(viewer); await viewer.locator("#enter").click(); await waitText(viewer, "#squad-status", "Connected.");
  await pilot.keyboard.press("Escape");
  await viewer.keyboard.press("Escape");
  await waitText(pilot, "#sighting-empty", "Waiting for local or squad sightings");
  expect(await pilot.locator("#sighting-rows tr").count()).toBe(0);
  await waitText(pilot, "#sighting-empty", "Waiting for local or squad sightings");
  expect(requests.find(r => r.path === "/gamechat")?.cursor).toBe("0");
  buffer.push({ id: 11, msg: "<img src=x onerror=alert(1)> hello", sender: "<Scout>", enemy: false, mode: "Team" },
    { id: 12, msg: "Engaging with Canniballistic(P-40F)! <color=@red>[D4, alt. 4 200 m]</color>", sender: "Scout", enemy: false, mode: "Team" },
    { id: 13, msg: "Destroy =V3PER= *BlazingTiger552(F4U)!", sender: "Wing", enemy: false, mode: "Team" },
    { id: 14, msg: "Attention to the designated grid square! [F7]", sender: "Wing", enemy: false, mode: "Team" },
    { id: 15, msg: "Attack Enemy(Plane)!", sender: "Enemy", enemy: true, mode: "All" });
  await waitText(pilot, "#sighting-rows", "BlazingTiger552");
  expect(await pilot.locator("#sighting-rows tr").count()).toBe(2);
  expect(await pilot.locator(".chat, #chat-list").count()).toBe(0);
  expect(requests.some(r => r.path === "/gamechat" && r.cursor === "10")).toBe(true);
  await pilot.getByRole("button", { name: "Canniballistic" }).click();
  expect(await pilot.locator("#selected-grid").textContent()).toBe("D4");
  await waitText(pilot, "#selected-stats", "updated 2026-11-20");
  expect(profileRequests).toEqual([{ nickname: "Canniballistic" }]);
  expect(await pilot.locator("#selected-stats").textContent()).toContain("low sample");
  const battleColour = (row: number) => pilot.locator("#selected-stats tbody tr").nth(row).locator("td").nth(3).locator("span").first().evaluate(el => getComputedStyle(el).color);
  expect(await battleColour(0)).toBe("rgb(35, 100, 58)");
  expect(await battleColour(1)).toBe("rgb(155, 38, 36)");
  expect(await battleColour(2)).toBe("rgb(103, 43, 139)");
  expect(await pilot.locator("#selected-stats tbody tr").nth(0).locator("td").nth(3).locator(".visually-hidden").textContent()).toContain("typical experience");
  await pilot.setViewportSize({ width: 390, height: 844 });
  await pilot.evaluate(() => { document.documentElement.style.fontSize = "24px"; });
  expect(await pilot.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await pilot.locator("#selected-stats").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await pilot.evaluate(() => { document.documentElement.style.fontSize = ""; });
  await pilot.setViewportSize({ width: 1280, height: 720 });
  await pilot.locator("#open-settings").click();
  expect(await pilot.locator('[name="playerStats"]').isChecked()).toBe(true);
  expect(await pilot.locator('#configuration label').filter({ has: pilot.locator('[name="playerStats"]') }).textContent()).toContain("ThunderSkill");
  await pilot.locator('[name="playerStats"]').uncheck();
  await pilot.locator('#settings-form button[type="submit"]').click();
  expect(await pilot.locator("#selected-stats").textContent()).toContain("lookup is off");
  expect(await pilot.locator("#selected-reporter").textContent()).toContain("Scout");
  await pilot.locator('#settings-dialog').waitFor({ state: 'hidden' })
  await pilot.getByRole("button", { name: "Canniballistic" }).focus();
  await pilot.waitForTimeout(1200);
  expect(await pilot.evaluate(() => (document.activeElement as HTMLElement)?.textContent)).toBe("Canniballistic");
  buffer.push({ id: 16, msg: "Attack Canniballistic(P-51)! <color=red>[B4, alt. 2,100 ft]</color>", sender: "Wing", enemy: false, mode: "Team" });
  await waitText(pilot, "#selected-aircraft", "P-51");
  expect(await pilot.locator("#selected-grid").textContent()).toBe("B4");
  expect(await pilot.locator("#selected-reporter").textContent()).toContain("Wing");
  expect(await pilot.locator("#sighting-rows tr").count()).toBe(2);
  await waitText(viewer, "#sighting-rows", "Canniballistic");
  expect(sent.join(" ")).not.toContain("Engaging with Canniballistic");
  expect(sent.join(" ")).not.toContain("onerror=alert");
  expect(requests.some(r => r.page === viewer)).toBe(true);
  // The rest exercises local resets independently of retained room reports.
  await openSquad(pilot); await pilot.locator("#leave").click();
  failMap = true; failChat = true;
  await waitText(pilot, "#sighting-empty", "retrying");
  await waitText(pilot, "#map-status", "Retrying");
  expect(await pilot.locator("#sighting-rows tr").count()).toBe(2);
  failMap = false; failChat = false;
  await pilot.waitForFunction(() => (document.querySelector("#sighting-empty") as HTMLElement).hidden);
  expect(requests.filter(r => r.path === "/gamechat" && r.cursor === "0").length).toBeGreaterThanOrEqual(2);
  expect(await pilot.locator("#sighting-rows tr").count()).toBe(2);
  failChat = true; await waitText(pilot, "#sighting-empty", "retrying");
  buffer = [{ id: 1, msg: "Attack Previous(Plane)!", sender: "Scout", enemy: false, mode: "Team" }];
  failChat = false;
  await waitText(pilot, "#sighting-empty", "Waiting for a new English");
  expect(await pilot.locator("#sighting-rows tr").count()).toBe(0);
  buffer.push({ id: 2, msg: "Attack Fresh(Plane)!", sender: "Scout", enemy: false, mode: "Team" });
  await waitText(pilot, "#sighting-rows", "Fresh");
  expect(profileRequests).toEqual([{ nickname: "Canniballistic" }]);
  generation = null;
  await waitText(pilot, "#map-status", "waiting for a valid map");
  expect(await pilot.locator("#sighting-rows tr").count()).toBe(0);
  buffer.push({ id: 3, msg: "Attack NoMap(Plane)!", sender: "Scout", enemy: false, mode: "Team" });
  await waitText(pilot, "#sighting-rows", "NoMap");
  generation = 2;
  await pilot.waitForFunction(() => (document.querySelector("#live-map") as HTMLImageElement).src.endsWith("?gen=2"));
  buffer.push({ id: 4, msg: "Attack Next(Plane)!", sender: "Scout", enemy: false, mode: "Team" });
  await waitText(pilot, "#sighting-rows", "Next");
  generation = 3;
  await pilot.waitForFunction(() => (document.querySelector("#live-map") as HTMLImageElement).src.endsWith("?gen=3"));
  expect(await pilot.locator("#sighting-rows tr").count()).toBe(0);
  buffer.push({ id: 5, msg: "Attack BeforeRefresh(Plane)!", sender: "Scout", enemy: false, mode: "Team" });
  await waitText(pilot, "#sighting-rows", "BeforeRefresh");
  // Use a fresh squad so reconnect cannot restore the previous room’s reports.
  await openSquad(pilot);
  await pilot.locator("#forget").click();
  await pilot.locator("#enter").click();
  await waitText(pilot, "#squad-status", "Connected.");
  await pilot.keyboard.press("Escape");
  stallChat = true;
  while (!chatStalled) await pilot.waitForTimeout(50);
  stallChat = false;
  await pilot.locator("#reconnect").click();
  expect(await pilot.locator("#sighting-rows tr").count()).toBe(0);
  await pilot.waitForTimeout(2700);
  expect(await pilot.locator("#sighting-rows tr").count()).toBe(0);
  expect(await pilot.locator("#sighting-rows").textContent()).not.toContain("Stale");
  expect(requests.every(r => ["/state", "/indicators", "/map_info.json", "/map_obj.json", "/map.img", "/gamechat", "/hudmsg"].includes(r.path))).toBe(true);
  await context.close();
}, 90000);

test('instrument traces restart on a direct aircraft change, unknown identity and new map', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const page = await browser.newPage()
  let aircraft: string | null = 'bf-109f-4'
  let generation = 1
  let ias = 359
  let oil: number | null = 90

  try {
    await page.clock.install()
    await referenceFixtures(page.context())
    await page.route('http://127.0.0.1:8111/**', route => {
      const path = new URL(route.request().url()).pathname
      const headers = { 'Access-Control-Allow-Origin': '*' }
      const json = path === '/state' ? {
        valid: true, 'IAS, km/h': ias, 'TAS, km/h': 390, 'H, m': 2500, 'Vy, m/s': 4,
        'throttle 1, %': 95, 'water temp 1, C': 87, 'oil temp 1, C': oil,
      } : path === '/indicators' ? { valid: true, type: aircraft }
        : path === '/map_info.json' ? { map_generation: generation }
        : path === '/hudmsg' ? { events: [], damage: [] } : []

      if (path === '/map.img') return route.fulfill({ contentType: 'image/png', body: image, headers })

      return route.fulfill({ json, headers })
    })
    await page.goto(origin)
    await waitVisible(page, '#live-map', true)
    await waitText(page, '[data-value=ias]', '359')
    // Verify each update before advancing the next poll so a skipped first point cannot hide a failure.
    const read = async (value: number, traces: number) => {
      ias = value
      await page.clock.fastForward(2100)
      await waitText(page, '[data-value=ias]', String(ias))
      expect(await page.locator('[data-trace] polyline').count()).toBe(traces)
    }

    await read(360, 7)
    aircraft = 'p-40e'
    await read(185, 0)
    await read(186, 7)
    oil = null
    await read(187, 6)
    oil = 88
    await read(188, 6)
    await read(189, 7)
    aircraft = null
    await read(190, 0)
    await read(191, 7)
    aircraft = 'p-40e'
    await read(192, 0)
    await read(193, 7)
    generation++
    await page.clock.fastForward(2100)
    await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#live-map')?.src.endsWith('?gen=2'))
    await waitText(page, '[data-value=ias]', '193')
    expect(await page.locator('[data-trace] polyline').count()).toBe(0)
    await read(194, 7)
  } finally { await page.close() }
}, 20000)

for (const interruption of ['sleep', 'map change']) {
  test(`late first telemetry after ${interruption} never reaches instruments or the squad`, async () => {
    browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
    const page = await browser.newPage()
    const held = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const published: number[] = []
    let generation = 1
    let fresh = false

    try {
      await referenceFixtures(page.context())
      page.on('websocket', socket => {
        if (new URL(socket.url()).pathname !== '/api/squad') return
        socket.on('framesent', frame => {
          const packet = JSON.parse(String(frame.payload))

          if (packet.type === 'telemetry' && packet.sample) published.push(packet.sample.iasKph)
        })
      })
      await page.route('http://127.0.0.1:8111/**', async route => {
        const path = new URL(route.request().url()).pathname
        const headers = { 'Access-Control-Allow-Origin': '*' }

        if (path === '/map.img') return route.fulfill({ contentType: 'image/png', body: image, headers })
        if (path === '/state' && !fresh) {
          held.resolve()
          await release.promise
          await route.fulfill({ json: { valid: true, 'IAS, km/h': 360 }, headers }).catch(() => {})

          return
        }
        const json = path === '/state' ? { valid: true, 'IAS, km/h': 180 }
          : path === '/indicators' ? { valid: true, type: fresh ? 'p-40e' : 'bf-109f-4' }
          : path === '/map_info.json' ? { map_generation: generation }
          : path === '/hudmsg' ? { events: [], damage: [] } : []

        await route.fulfill({ json, headers })
      })
      await page.goto(origin)
      await held.promise
      await waitVisible(page, '#live-map', true)
      if (interruption === 'sleep') {
        await page.evaluate(() => {
          const now = Date.now.bind(Date)

          Date.now = () => now() + 15_000
        })
      }
      await openSquad(page)
      await page.locator('#enter').click()
      await waitText(page, '#squad-status', 'Connected.')
      fresh = true
      if (interruption === 'map change') {
        generation++
        await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#live-map')?.src.endsWith('?gen=2'))
      }
      release.resolve()
      await waitText(page, '[data-value=ias]', '180')
      expect(await page.locator('#squad-rows').textContent()).toContain('p-40e')
      expect(await page.locator('[data-trace=ias] svg').count()).toBe(0)
      expect(published).toContain(180)
      expect(published).not.toContain(360)
    } finally {
      release.resolve()
      await page.close()
    }
  }, 20000)
}

test("game retries transient errors and recovers from permission denial on reload", async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await browser.newContext();
  await referenceFixtures(context);
  const page = await context.newPage();
  let failing = true, stateRequests = 0;
  await page.addInitScript(() => {
    Object.defineProperty(navigator.permissions, "query", { value: async () => ({ state: (window as any).denied ? "denied" : "prompt" }) });
  });
  await page.route("http://127.0.0.1:8111/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/state") stateRequests++;
    if (failing) return void await route.fulfill({ status: 503, headers: { "Access-Control-Allow-Origin": "*" } });
    const body = path === "/state" ? { valid: true, "IAS, km/h": 123 }
      : path === "/indicators" ? { valid: false } : path === "/gamechat" ? [] : { valid: false };
    await route.fulfill({ contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(body) });
  });
  await page.goto(origin);
  await waitText(page, "#feed-status", "retrying");
  failing = false;
  await waitText(page, "#feed-status", "Connected to local game instruments");
  expect(stateRequests).toBeGreaterThanOrEqual(2);
  await page.evaluate(() => { (window as any).denied = true; });
  failing = true;
  await waitText(page, "#feed-status", "Loopback access denied");
  expect(await page.locator("#map-status").textContent()).toContain("loopback access denied");
  expect(await page.locator("#feed-status").textContent()).toContain("site settings");
  expect(await page.locator("#feed-status").textContent()).toContain("reload");
  expect(await page.locator("#reconnect").isHidden()).toBe(true);
  const deniedCount = stateRequests;
  await page.waitForTimeout(2200);
  expect(stateRequests).toBe(deniedCount);
  failing = false;
  await page.reload();
  await waitText(page, "#feed-status", "Connected to local game instruments");
  expect(await page.locator('[data-value="ias"]').textContent()).toBe("123");
  await context.close();
}, 30000);

// Control welcome and close timing without relying on a real network failure.
async function installFakeSquad(page: Page) {
  await page.addInitScript(() => {
    class FakeSocket extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      bufferedAmount = 0;
      constructor(public url: string, public protocols: string[]) {
        super();
        if (String(url).includes("/api/squad")) ((window as any).sockets ??= []).push(this);
      }
      // Capture the join frame so reconnects can be compared without exposing secrets to peers.
      send(raw: string) {
        const message = JSON.parse(raw)

        if (message.type === 'join') (this as any).join = message
      }
      close() { this.readyState = 3; }
    }
    (window as any).WebSocket = FakeSocket;
  });
}

test('matching room details survive expiry in either arrival order but stay in the current squad', async () => {
  browser ??= await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true,
  })
  const context = await browser.newContext()

  try {
    const page = await context.newPage()
    const chat: { id: number; msg: string; sender: string }[] = []

    await installFakeSquad(page)
    await page.addInitScript(() =>
      localStorage.setItem('wolfpack-v2-preferences', JSON.stringify({ playerStats: false })))
    await page.route('http://127.0.0.1:8111/**', route => route.fulfill({
      json: new URL(route.request().url()).pathname === '/gamechat' ? chat : { valid: false },
      headers: { 'Access-Control-Allow-Origin': '*' },
    }))
    await page.goto(origin)
    await waitText(page, '#sighting-empty', 'Waiting for a new English')
    await openSquad(page)
    await page.locator('#enter').click()
    await page.evaluate(() => {
      const socket = (window as any).sockets[0]

      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
        type: 'welcome', selfId: 'me', members: [], kills: null, serverNow: Date.now(),
      }) }))
    })

    // Inject a rich squad copy or a later bare echo of the same radio call.
    const receive = (player: string, bare = false) => page.evaluate(({ player, bare }) => {
      const sighting = {
        player, aircraft: 'Plane', reporter: 'Pilot', grid: bare ? null : 'D4', altitudeM: bare ? null : 4000,
      }

      ;(window as any).sockets[0].dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'sighting', sighting, observedAt: Date.now() }),
      }))
    }, { player, bare })

    await receive('RoomFirst')
    chat.push({ id: 1, msg: 'Attack RoomFirst(Plane)!', sender: 'Pilot' },
      { id: 2, msg: 'Attack LocalFirst(Plane)!', sender: 'Pilot' })
    await waitText(page, '#sighting-rows', 'LocalFirst')
    await receive('LocalFirst')
    await receive('LocalFirst', true)
    await receive('RoomFirst', true)
    await receive('RemoteOnly')
    const richRows = page.locator('#sighting-rows tr').filter({ hasText: 'D4 · 4,000' })

    expect(await richRows.count()).toBe(3)
    await page.evaluate(() => {
      const now = Date.now.bind(Date)

      Date.now = () => now() + 121_000
    })
    await page.waitForFunction(() => !document.querySelector('#sighting-rows')?.textContent?.includes('RemoteOnly'))
    expect(await richRows.count()).toBe(2)
    await openSquad(page)
    await page.locator('#leave').click()
    expect(await page.locator('#sighting-rows tr').filter({ hasText: 'Unknown · Unknown' }).count()).toBe(2)
  } finally {
    await context.close()
  }
}, 30000)

test('a changed invite waits for consent and malformed links never join the saved squad', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const a = await browser.newPage()
  const b = await browser.newPage()
  const c = await browser.newPage()

  try {
    for (const [page, player, skew] of [[a, 'Alpha', 0], [b, 'Bravo', -21_600_000], [c, 'Charlie', 21_600_000]] as const) {
      await referenceFixtures(page.context())
      await page.addInitScript(({ player, skew }) => {
        const now = Date.now.bind(Date)

        Date.now = () => now() + skew
        localStorage.setItem('wolfpack-v2-preferences', JSON.stringify({ player, playerStats: false }))
      }, { player, skew })
      await page.route('http://127.0.0.1:8111/**', route => {
        const path = new URL(route.request().url()).pathname
        const json = path === '/gamechat' ? []
          : path === '/state' && page === b ? { valid: true, 'IAS, km/h': 280, 'H, m': 1200 }
          : { valid: false }

        return route.fulfill({ json, headers: { 'Access-Control-Allow-Origin': '*' } })
      })
    }
    // Use the invite actually generated by each room, without comparing secrets in assertion logs.
    const join = async (page: Page, url: string) => {
      await page.goto(url)
      await openSquad(page)
      await page.locator('#enter').click()
      await waitText(page, '#squad-status', 'Connected.')

      return (await page.locator('#invite').getAttribute('href'))!
    }
    const first = await join(a, origin)
    const second = await join(c, origin)

    await join(b, first)
    await waitText(a, '#squad-rows', '280 km/h')
    await b.goto(second)
    await waitText(b, '#squad-status', 'Still connected')
    expect(await b.locator('#reconnect').isHidden()).toBe(true)
    expect(await b.locator('#copy-invite').isHidden()).toBe(true)
    expect(await c.locator('#squad-rows tr').count()).toBe(1)
    await openSquad(b)
    await b.locator('#leave').click()
    await a.waitForFunction(() => document.querySelectorAll('#squad-rows tr').length === 1)
    expect(await c.locator('#squad-rows tr').count()).toBe(1)
    await b.locator('#enter').click()
    await waitText(c, '#squad-rows', '280 km/h')
    expect(await a.locator('#squad-rows tr').count()).toBe(1)
    await b.locator('#leave').click()
    await b.goto(first.slice(0, -1))
    await b.reload()
    await openSquad(b)
    await waitText(b, '#squad-status', 'Invalid squad invite')
    expect(await b.locator('#enter').isDisabled()).toBe(true)
    await b.goto(first + '&room=bad')
    await waitText(b, '#squad-status', 'Invalid squad invite')
    expect(await b.locator('#enter').isDisabled()).toBe(true)
    await b.goto(origin + '/#')
    await waitText(b, '#squad-status', 'Saved squad ready')
    await openSquad(b)
    await b.locator('#enter').click()
    await waitText(c, '#squad-rows', '280 km/h')
    expect(await a.locator('#squad-rows tr').count()).toBe(1)

    // A long sleep can advance the wall clock without advancing the monotonic clock.
    await b.evaluate(() => {
      const now = Date.now.bind(Date)

      Date.now = () => now() + 30_000
    })
    await waitText(b, '#squad-status', 'Retrying')
    await waitText(b, '#squad-status', 'Connected.')
    await waitText(c, '#squad-rows', '280 km/h')
    expect(await c.locator('#squad-rows tr').count()).toBe(2)
    expect(await a.locator('#squad-rows tr').count()).toBe(1)
  } finally {
    await Promise.all([a.close(), b.close(), c.close()])
  }
}, 45000)

test('anonymous diagnostics batch only consented counts and stop across tabs', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const context = await browser.newContext()
  const held = Promise.withResolvers<void>()

  try {
    const pilot = await context.newPage()
    const editor = await context.newPage()
    const posts: string[] = []
    const chat: { id: number; msg: string; enemy: boolean }[] = []
    let offline = false

    await pilot.clock.install()
    await installFakeSquad(pilot)
    await context.route('http://127.0.0.1:8111/**', route => {
      const path = new URL(route.request().url()).pathname

      if (offline && path === '/state') return route.abort()

      return route.fulfill({
        json: path === '/gamechat' ? chat : { valid: false },
        headers: { 'Access-Control-Allow-Origin': '*' },
      })
    })
    await context.route('**/api/health-metrics', async route => {
      posts.push(route.request().postData() ?? '')
      await held.promise
      await route.fulfill({ status: 204 })
    })
    await pilot.goto(origin + '/#room=' + 'f'.repeat(32))
    await waitText(pilot, '#sighting-empty', 'Waiting for a new English')
    await pilot.clock.fastForward(31_000)
    await pilot.locator('#open-settings').click()
    const consent = pilot.getByRole('checkbox', { name: 'Share anonymous diagnostics' })

    expect(await consent.isChecked()).toBe(false)
    expect(posts).toEqual([])
    await pilot.locator('[name=playerStats]').uncheck()
    await consent.check()
    await pilot.locator('#settings-form button[type=submit]').click()
    await pilot.locator('#settings-dialog').waitFor({ state: 'hidden' })
    await openSquad(pilot)
    await pilot.locator('#enter').click()
    await pilot.evaluate(() => {
      const socket = (window as any).sockets.at(-1)
      const welcome = { type: 'welcome', selfId: 'secret', members: [], serverNow: Date.now() }

      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(welcome) }))
      socket.dispatchEvent(new CloseEvent('close', { code: 1006 }))
    })
    await waitText(pilot, '#squad-status', 'Retrying')
    offline = true
    await waitText(pilot, '#feed-status', 'retrying')
    await pilot.waitForFunction(() => (window as any).sockets.length === 2)
    await pilot.evaluate(() => (window as any).sockets.at(-1).dispatchEvent(new CloseEvent('close', { code: 1006 })))
    offline = false
    chat.push({ id: 1, msg: 'Attack Private(Plane)!', enemy: false })
    await waitText(pilot, '#sighting-rows', 'Private')
    await waitText(pilot, '#feed-status', 'instruments are unavailable')
    const pending = pilot.waitForRequest('**/api/health-metrics')

    await pilot.clock.fastForward(31_000)
    const request = await pending
    const counts = request.postDataJSON()

    expect(request.headers().referer).toBeUndefined()
    expect(counts).toMatchObject({
      stats_disabled: 1, game_unreachable: 1, game_recovered_lt_10s: 1,
      squad_join: 1, squad_joined: 1, squad_disconnected: 1, squad_auto_retry: 1, squad_join_failed: 1,
    })
    expect(Object.keys(counts).every(key => /^(game|stats|squad)_[a-z0-9_]+$/.test(key))).toBe(true)
    expect(Object.values(counts).every(value => Number.isSafeInteger(value))).toBe(true)
    expect(request.postData()).not.toMatch(/Private|secret|ffffffff|Plane/)
    // The clock advances all tabs together. Open the other tab after the pilot's first flush.
    await editor.goto(origin)
    await editor.locator('#open-settings').click()
    expect(await editor.locator('[name=health]').isChecked()).toBe(true)
    expect(await editor.locator('[name=diagnostics]').isChecked()).toBe(false)
    await editor.locator('[name=health]').uncheck()
    const aborted = pilot.waitForEvent('requestfailed', {
      predicate: req => req.url().endsWith('/api/health-metrics'), timeout: 3000,
    })

    await editor.locator('#settings-form button[type=submit]').click()
    await aborted
    held.resolve()
    await pilot.locator('#open-settings').click()
    expect(await consent.isChecked()).toBe(false)
    await pilot.clock.fastForward(31_000)
    expect(posts).toHaveLength(1)
  } finally {
    held.resolve()
    await context.close()
  }
}, 35000)

test('replacing or invalidating an invite cancels a pending squad retry', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const page = await browser.newPage()

  try {
    await installFakeSquad(page)
    await page.clock.install()
    await page.route('http://127.0.0.1:8111/**', route => route.fulfill({
      json: new URL(route.request().url()).pathname === '/gamechat' ? [] : { valid: false },
      headers: { 'Access-Control-Allow-Origin': '*' },
    }))
    await page.goto(origin)
    await openSquad(page)

    for (const [index, key] of ['a'.repeat(32), 'broken'].entries()) {
      await page.locator('#enter').click()
      await page.evaluate(() => {
        const socket = (window as any).sockets.at(-1)
        const welcome = { type: 'welcome', selfId: 'me', members: [], serverNow: Date.now() }

        socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(welcome) }))
        socket.dispatchEvent(new CloseEvent('close', { code: 1006 }))
      })
      await waitText(page, '#squad-status', 'Retrying')
      await page.evaluate(key => { location.hash = 'room=' + key }, key)
      await waitText(page, '#squad-status', index === 0 ? 'Disconnected' : 'Invalid squad invite')
      await page.clock.fastForward(1500)
      expect(await page.evaluate(() => (window as any).sockets.length)).toBe(index + 1)
      expect(await page.locator('#reconnect').isHidden()).toBe(true)
      expect(await page.locator('#enter').isDisabled()).toBe(index === 1)
    }
  } finally {
    await page.close()
  }
}, 20000)

test('the first delayed frame cannot revive instruments or reports and transit consumes their lifetime', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const page = await browser.newPage()

  try {
    await installFakeSquad(page)
    await page.clock.install()
    await page.route('http://127.0.0.1:8111/**', route => route.fulfill({
      json: new URL(route.request().url()).pathname === '/gamechat' ? [] : { valid: false },
      headers: { 'Access-Control-Allow-Origin': '*' },
    }))
    await page.goto(origin)
    await openSquad(page)
    await page.locator('#enter').click()
    const serverNow = await page.evaluate(() => {
      const socket = (window as any).sockets[0]
      const serverNow = Date.now() - 86_400_000
      const members = [{ id: 'wing', name: 'Wing', sample: { iasKph: 999 } }]

      socket.dispatchEvent(new Event('open'))
      socket.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'welcome', serverNow, selfId: 'me', members, kills: null }),
      }))

      return serverNow
    })
    // Model delivery of both frames from one send, with a room clock one day behind this viewer.
    const deliver = (player: string, iasKph: number, observedAt?: number) =>
      page.evaluate(({ player, iasKph, observedAt }) => {
        const socket = (window as any).sockets[0]
        const member = { id: 'wing', name: 'Wing', sample: { iasKph } }
        const sighting = { player, aircraft: 'Plane', grid: 'D5', altitudeM: 4000, reporter: 'Wing' }

        for (const data of [{ type: 'member', member, observedAt }, { type: 'sighting', sighting, observedAt }]) {
          socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }))
        }
      }, { player, iasKph, observedAt })
    const ias = page.locator('#squad-rows tr').filter({ hasText: 'Wing' }).locator('[data-label="IAS"]')

    expect(await ias.innerText()).toContain('—')
    await page.clock.fastForward(13_500)
    await deliver('Delayed', 432, serverNow)
    await deliver('Untimed', 333)
    expect(await ias.innerText()).toContain('—')
    expect(await page.locator('#sighting-rows tr').count()).toBe(0)
    await deliver('Recent', 122, serverNow + 3500)
    expect(await ias.innerText()).toContain('122 km/h')
    expect(await page.locator('#sighting-rows').innerText()).toContain('10 sec ago')
    await page.clock.fastForward(3000)
    expect(await ias.innerText()).toContain('—')
    await deliver('Fresh', 211, serverNow + 16_500)
    expect(await ias.innerText()).toContain('211 km/h')
    expect(await page.locator('#sighting-rows tr').count()).toBe(2)
    // A second pilot's earlier observation arrives after the fresh report but inside the 12 s budget.
    await page.evaluate(observedAt => {
      const socket = (window as any).sockets[0]
      const sighting = { player: 'Fresh', aircraft: 'Plane', grid: 'E6', altitudeM: 900, reporter: 'Other' }

      socket.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'sighting', sighting, observedAt }),
      }))
    }, serverNow + 9500)
    expect(await page.locator('#sighting-rows tr').filter({ hasText: 'Fresh' }).innerText()).toContain('D5 · 4,000')
  } finally {
    await page.close()
  }
}, 20000)

test("reconnect requires a successful join, survives connection loss and ignores old sockets", async () => {
  browser ??= await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true,
  })
  const context = await browser.newContext()

  await referenceFixtures(context)
  const page = await context.newPage()

  await installFakeSquad(page)
  await page.route("http://127.0.0.1:8111/**", async route => {
    const path = new URL(route.request().url()).pathname;
    await route.fulfill({ contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(path === "/gamechat" ? [] : { valid: false }) });
  });
  await page.goto(`${origin}/#room=0123456789abcdef0123456789abcdef`);
  await waitText(page, "#enter", "Join squad");
  expect(await page.locator("#open-squad").innerText()).toBe("Join squad");
  await page.evaluate(() => { location.hash = ""; });
  await waitText(page, "#enter", "Create squad");
  expect(await page.locator("#open-squad").innerText()).toBe("Squad");
  expect(await page.locator("#reconnect").isHidden()).toBe(true);
  expect(await page.evaluate(() => ((window as any).sockets ?? []).length)).toBe(0);
  await openSquad(page); await page.locator("#enter").click();
  expect(await page.locator("#squad-status").textContent()).toContain("Connecting");
  expect(await page.locator("#reconnect").isHidden()).toBe(true);
  await page.evaluate(() => (window as any).sockets[0].dispatchEvent(new CloseEvent('close', { code: 1006 })))
  await waitText(page, "#squad-status", "Rejoin squad");
  expect(await page.locator("#reconnect").isHidden()).toBe(true);
  await page.locator("#enter").click();
  expect(await page.evaluate(() => (window as any).sockets.length)).toBe(2);
  expect(await page.evaluate(() => (window as any).sockets[0].protocols[1] === (window as any).sockets[1].protocols[1])).toBe(true);
  await page.evaluate(() => {
    const sockets = (window as any).sockets;
    const welcome = JSON.stringify({ type: "welcome", selfId: "old", members: [{ id: "old", name: "Stale member", sample: null }] });
    sockets[0].dispatchEvent(new MessageEvent("message", { data: welcome }));
    sockets[0].dispatchEvent(new Event("close"));
  });
  expect(await page.locator("#squad-status").textContent()).toContain("Connecting");
  expect(await page.locator("#squad-rows").textContent()).not.toContain("Stale member");
  expect(await page.locator("#reconnect").isHidden()).toBe(true);
  await page.evaluate(() => {
    const welcome = { type: "welcome", selfId: "me", members: [{ id: "me", name: "Pilot", sample: null }] };

    (window as any).sockets[1].dispatchEvent(new MessageEvent("message", { data: JSON.stringify(welcome) }));
  });
  expect(await page.getByRole("button", { name: "Reconnect game and squad" }).isVisible()).toBe(true);
  await page.evaluate(() => (window as any).sockets[1].dispatchEvent(new Event("close")));
  expect(await page.locator("#squad-status").textContent()).toContain("disconnected");
  await page.locator("#reconnect").click();
  expect(await page.evaluate(() => (window as any).sockets.length)).toBe(3);
  expect(await page.evaluate(() => (window as any).sockets[1].protocols[1] === (window as any).sockets[2].protocols[1])).toBe(true);
  await page.evaluate(() => {
    const socket = (window as any).sockets[2];
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "welcome", selfId: "new", members: [{ id: "new", name: "Pilot", sample: null }] }) }));
  });
  await waitText(page, "#squad-status", "Connected.");
  await openSquad(page); await page.locator("#leave").click();
  expect(await page.locator("#reconnect").isHidden()).toBe(true);
  expect(await page.evaluate(() => (window as any).sockets.length)).toBe(3);
  await openSquad(page); await page.locator("#enter").click();
  expect(await page.evaluate(() => (window as any).sockets[3].protocols[1] === (window as any).sockets[2].protocols[1])).toBe(true);

  // Only an established connection gets a single retry. Rejoining must reuse the room and leave game polling alone.
  const loseConnection = (code: number) => page.evaluate(code => {
    const socket = (window as any).sockets.at(-1)
    const welcome = { type: 'welcome', selfId: 'me', members: [], kills: null }

    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(welcome) }))
    socket.dispatchEvent(new CloseEvent('close', { code }))
  }, code)

  // Dispatch open explicitly because the fake sockets do not connect on their own.
  const joinToken = () => page.evaluate(() => {
    const socket = (window as any).sockets.at(-1)

    socket.dispatchEvent(new Event('open'))

    return socket.join.reconnectToken
  })
  const originalToken = await joinToken()

  expect(originalToken).toMatch(/^[a-f0-9]{32}$/)
  await loseConnection(1006)
  await waitText(page, '#squad-status', 'Retrying')
  await page.waitForFunction(() => (window as any).sockets.length === 5)
  expect(await page.evaluate(() =>
    (window as any).sockets[4].protocols[1] === (window as any).sockets[3].protocols[1])).toBe(true)
  expect(await joinToken()).toBe(originalToken)
  await loseConnection(1011)
  await waitText(page, '#squad-status', 'Rejoin squad')
  await page.locator('#enter').click()
  expect(await joinToken()).toBe(originalToken)
  await loseConnection(1008)
  await waitText(page, '#squad-status', 'Rejoin squad')
  await page.locator('#enter').click()
  await loseConnection(1012)
  await waitText(page, '#squad-status', 'Retrying')
  await page.locator('#leave').click()
  await page.waitForTimeout(1200)
  expect(await page.evaluate(() => (window as any).sockets.length)).toBe(7)
  await context.close();
}, 30000);

test("joined squad is remembered for explicit rejoin and can be forgotten", async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await instance.newContext();
  try {
    await referenceFixtures(context);
    await context.addInitScript(() => localStorage.setItem("wolfpack-v2-preferences", JSON.stringify({ player: "Pilot", playerStats: false })));
    await context.route("http://127.0.0.1:8111/**", async route => {
      const path = new URL(route.request().url()).pathname;
      await route.fulfill({ json: path === "/gamechat" ? [] : { valid: false }, headers: { "Access-Control-Allow-Origin": "*" } });
    });
    const setHash = (page: Page, hash: string) => page.evaluate(async (value: string) => {
      await new Promise<void>(resolve => { addEventListener("hashchange", () => resolve(), { once: true }); location.hash = value; });
    }, hash);
    const savedRoom = (page: Page) => page.evaluate(() => localStorage.getItem("wolfpack-v2-squad"));

    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem("wolfpack-v2-squad", "not-a-room-key"));
    await page.goto(origin);
    await waitText(page, "#publish-status", "Sharing starts when the game and squad are connected.");
    expect(await page.locator("#enter").textContent()).toBe("Create squad");
    expect(await page.locator("#squad-status").textContent()).toContain("Not connected");
    await openSquad(page);
    expect(await page.locator("#forget").isHidden()).toBe(true);
    await page.locator("#enter").click(); await waitText(page, "#squad-status", "Connected.");
    const invite = (await page.locator("#invite").getAttribute("href"))!;
    const key = invite.split("#room=")[1]!;
    expect(await savedRoom(page)).toBe(key);
    expect(await page.locator("#forget").isHidden()).toBe(true);
    await page.locator("#leave").click();
    expect(await savedRoom(page)).toBe(key);
    expect(await page.locator("#forget").isVisible()).toBe(true);

    // A new page without a hash offers the saved squad but never auto-joins.
    const returned = await context.newPage();
    await returned.goto(origin);
    await waitText(returned, "#squad-status", "Saved squad ready. Select Join squad to reconnect.");
    expect(await returned.locator("#enter").textContent()).toBe("Join squad");
    expect(await returned.locator("#invite").isHidden()).toBe(true);
    expect(await returned.locator("#reconnect").isHidden()).toBe(true);
    await openSquad(returned);
    expect(await returned.locator("#forget").isVisible()).toBe(true);
    await returned.locator("#enter").click(); await waitText(returned, "#squad-status", "Connected.");
    expect(await returned.locator("#invite").getAttribute("href")).toBe(invite);
    await returned.locator("#leave").click();
    expect(await savedRoom(returned)).toBe(key);

    // An invite for a different room overrides the saved squad on load.
    const otherKey = "0123456789abcdef0123456789abcdef";
    expect(otherKey).not.toBe(key);
    const invited = await context.newPage();
    await invited.goto(`${origin}/#room=${otherKey}`);
    await waitText(invited, "#enter", "Join squad");
    expect(await invited.locator("#squad-status").textContent()).toContain("Not connected");
    await openSquad(invited);
    expect(await invited.locator("#forget").isVisible()).toBe(true);
    await invited.locator("#enter").click(); await waitText(invited, "#squad-status", "Connected.");
    expect(await invited.locator("#invite").getAttribute("href")).toContain(`#room=${otherKey}`);
    expect(await savedRoom(invited)).toBe(otherKey);
    await invited.locator("#leave").click();

    // Hash changes follow the same precedence, falling back to the saved squad.
    await setHash(invited, `room=${key}`);
    await invited.locator("#enter").click(); await waitText(invited, "#squad-status", "Connected.");
    expect(await invited.locator("#invite").getAttribute("href")).toBe(invite);
    expect(await savedRoom(invited)).toBe(key);
    await invited.locator("#leave").click();
    await setHash(invited, `room=${otherKey}`);
    await setHash(invited, "");
    await waitText(invited, "#squad-status", "Saved squad ready");
    await openSquad(invited); await invited.locator("#enter").click(); await waitText(invited, "#squad-status", "Connected.");
    expect(await invited.locator("#invite").getAttribute("href")).toBe(invite);
    await invited.locator("#leave").click();
    expect(await savedRoom(invited)).toBe(key);

    // Forgetting the saved squad also drops a matching invite from the URL.
    await setHash(invited, `room=${key}`);
    await openSquad(invited);
    expect(await invited.locator("#forget").isVisible()).toBe(true);
    await invited.locator("#forget").click();
    expect(await savedRoom(invited)).toBeNull();
    expect(await invited.locator("#squad-status").textContent()).toBe("Saved squad forgotten.");
    expect(await invited.locator("#enter").textContent()).toBe("Create squad");
    expect(await invited.locator("#forget").isHidden()).toBe(true);
    expect(new URL(invited.url()).hash).toBe("");
    await invited.locator("#enter").click(); await waitText(invited, "#squad-status", "Connected.");
    const created = (await invited.locator("#invite").getAttribute("href"))!;
    expect(created).not.toBe(invite);
    expect(created).not.toContain(otherKey);
    expect(await savedRoom(invited)).toBe(created.split("#room=")[1]);
  } finally { await context.close(); await instance.close(); }
}, 60000);

test('IAS comparisons use the selected speed unit and local targets for every pilot', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const page = await browser.newPage()

  try {
    await installFakeSquad(page)
    await page.route('**/api/climb-speed?**', route => {
      const local = new URL(route.request().url()).searchParams.get('aircraft') === 'bf-109f-4'

      return route.fulfill({ json: local ? { normalKph: 245, wepKph: 265 } : { normalKph: 315, wepKph: 330 } })
    })
    await page.route('http://127.0.0.1:8111/**', route => {
      const path = new URL(route.request().url()).pathname
      const json = path === '/state' ? { valid: true, 'IAS, km/h': 360, 'throttle 1, %': 110 }
        : path === '/indicators' ? { valid: true, type: 'bf-109f-4' }
        : path === '/gamechat' ? [] : { valid: false }

      return route.fulfill({ json, headers: { 'Access-Control-Allow-Origin': '*' } })
    })
    await page.goto(origin)
    await waitText(page, '#squad-rows', '265 km/h')
    await openSquad(page)
    await page.locator('#enter').click()
    await page.keyboard.press('Escape')
    await page.evaluate(() => {
      const socket = (window as any).sockets[0]
      const serverNow = Date.now()
      const sample = { aircraft: 'p-40e', iasKph: 243, throttlePct: 85 }
      const member = { id: 'wing', name: 'Wing', sample }

      socket.dispatchEvent(new Event('open'))

      for (const data of [
        { type: 'welcome', serverNow, selfId: 'me', members: [], kills: null },
        { type: 'member', member, observedAt: serverNow },
      ]) socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }))
    })
    await waitText(page, '#squad-rows', '315 km/h')
    const instrument = page.locator('[data-value=ias]')
    const rows = page.locator('#squad-rows [data-label=IAS] > span')

    for (const [setting, unit, reading, deviation, wep, tolerance, normal] of [
      ['kn', 'kn', 194, '51.3', 143, '1.1', 132],
      ['mph', 'mph', 224, '59.0', 165, '1.2', 152],
      ['kmh', 'km/h', 360, '95.0', 265, '2', 245],
    ] as const) {
      const local = `${deviation} ${unit} above your aircraft’s WEP Vy (${wep} ${unit}).`
      const wing = `within ${tolerance} ${unit} of your aircraft’s 100% Vy (${normal} ${unit}).`

      await page.locator('#open-settings').click()
      await page.locator('[data-section=display]').click()
      await page.locator('[name=speed]').selectOption(setting)
      await page.locator('#settings-form button[type=submit]').click()
      await page.locator('#settings-dialog').waitFor({ state: 'hidden' })
      expect(await instrument.getAttribute('title')).toBe(local)
      expect(await instrument.getAttribute('aria-label')).toBe(`${reading} ${unit}; ${local}`)
      expect(await rows.evaluateAll(els => els.map(el => el.getAttribute('title')))).toEqual([local, wing])
      expect(await rows.locator('.visually-hidden').allTextContents()).toEqual(['. ' + local, '. ' + wing])
    }
  } finally { await page.close() }
}, 20000)

test("Vy references follow only the local aircraft, expire safely, and display with units and heading", async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await browser.newContext(); await referenceFixtures(context); const page = await context.newPage();
  let aircraft: string | null = "first", throttle = 110, heading: number | undefined = 0;
  const calls: string[] = []; let release: (() => void) | undefined;
  await page.route("**/api/climb-speed?**", async route => {
    const id = new URL(route.request().url()).searchParams.get("aircraft")!; calls.push(id);
    if (id === "first") { await new Promise<void>(resolve => { release = resolve; }); try { await route.fulfill({ json: { normalKph: 100, wepKph: 110 } }); } catch {} return; }
    await route.fulfill({ json: id === "third" ? { normalKph: 280, wepKph: 290 } : { normalKph: 230, wepKph: 240 } });
  });
  await page.route("http://127.0.0.1:8111/**", route => {
    const path = new URL(route.request().url()).pathname;
    const data = path === "/state" ? { valid: true, "IAS, km/h": 245, "throttle 1, %": throttle } : path === "/indicators" ? { valid: true, type: aircraft, compass1: heading } : path === "/gamechat" ? [] : { valid: false };
    return route.fulfill({ json: data, headers: { "Access-Control-Allow-Origin": "*" } });
  });
  await page.goto(origin); await page.waitForFunction(() => document.querySelector('#bearing')?.textContent === '000');
  expect(await page.locator('#bearing-direction').textContent()).toBe('° N');
  expect(await page.locator('#own-bearing-arrow svg').getAttribute('style')).toContain('0deg');
  expect(calls).toEqual(["first"]);
  aircraft = "second"; await page.waitForFunction(() => document.querySelector('#squad-rows')?.textContent?.includes('240 km/h'));
  expect(await page.locator('[data-value="ias"]').getAttribute('aria-label')).toContain('WEP');
  release?.(); await page.waitForTimeout(100);
  expect(await page.locator('#squad-rows').textContent()).toContain('230 km/h');
  expect(await page.locator('#squad-rows').textContent()).not.toContain('100 km/h');
  throttle = 80; heading = undefined;
  await page.waitForFunction(() => document.querySelector('[data-value="ias"]')?.getAttribute('aria-label')?.includes('100%'));
  await page.waitForFunction(() => !document.querySelector('#own-bearing-arrow svg'));
  aircraft = "third";
  await page.waitForFunction(() => document.querySelector('[data-value="ias"]')?.getAttribute('aria-label')?.includes('280 km/h'));
  aircraft = "second";
  await page.waitForFunction(() => document.querySelector('#squad-rows')?.textContent?.includes('230 km/h'));
  // The cached own reference must be active in the same render, not next poll.
  expect(await page.locator('[data-value="ias"]').getAttribute('aria-label')).toContain('230 km/h');
  await page.locator('#open-settings').click(); await page.locator('[data-section="display"]').click();
  await page.locator('[name="speed"]').selectOption('mph'); await page.locator('#settings-form button[type="submit"]').click();
  expect(await page.locator('#squad-rows').textContent()).toContain('143 mph');
  expect(calls).toEqual(["first", "second", "third"]);
  aircraft = null; await page.waitForFunction(() => document.querySelector('[data-value="ias"]')?.getAttribute('aria-label') === null);
  await context.close();
}, 30000);

test("D.521 estimated Vy uses the local Worker and remains neutral across settings", async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    let aircraft = "d_521", throttle = 100, estimateRequests = 0;
    await page.route("**/api/climb-speed?**", route => {
      const id = new URL(route.request().url()).searchParams.get("aircraft");
      if (id === "d_521") { estimateRequests++; return route.fallback(); }
      return route.fulfill({ json: { normalKph: null, wepKph: null } });
    });
    await page.route("http://127.0.0.1:8111/**", route => {
      const path = new URL(route.request().url()).pathname;
      const data = path === "/state" ? { valid: true, "IAS, km/h": 220, "throttle 1, %": throttle } : path === "/indicators" ? { valid: true, type: aircraft } : path === "/gamechat" ? [] : { valid: false };
      return route.fulfill({ json: data, headers: { "Access-Control-Allow-Origin": "*" } });
    });
    await page.goto(origin);
    await waitText(page, "#squad-rows", "217 km/h (est.)");
    const cell = page.locator('#squad-rows td[data-label="Vy estimate"]');
    expect(await cell.getAttribute("colspan")).toBe("2");
    expect(await cell.getAttribute("title")).toContain("throttle setting unspecified");
    expect(await page.locator('#squad-rows td[data-label="Aircraft"]').innerText()).toBe("d_521");
    expect(await page.locator('#squad-rows td[data-label="Vy 100%"], #squad-rows td[data-label="Vy WEP"]').count()).toBe(0);
    for (const setting of [100, 110]) {
      throttle = setting;
      await waitText(page, '#squad-rows td[data-label="Throttle"]', `${setting}%`);
      const description = await page.locator('[data-value="ias"]').getAttribute("aria-label");
      expect(description).toContain("estimated sea-level Vy");
      expect(description).not.toMatch(/100%|WEP/);
    }
    await page.setViewportSize({ width: 320, height: 640 });
    expect(await cell.evaluate(el => getComputedStyle(el, "::before").content)).toBe('"Vy estimate"');
    expect(await cell.evaluate(el => el.getBoundingClientRect().right <= document.documentElement.clientWidth)).toBe(true);
    await page.locator('#open-settings').click(); await page.locator('[data-section="display"]').click();
    await page.locator('[name="speed"]').selectOption('mph'); await page.locator('#settings-form button[type="submit"]').click();
    expect(await cell.innerText()).toBe("135 mph (est.)");
    expect(await page.locator('[data-value=ias]').getAttribute('title'))
      .toBe('1.9 mph above your aircraft’s estimated sea-level Vy (135 mph).')
    // More than the negative-cache TTL, but within the positive-cache TTL.
    await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 301_000; });
    aircraft = "other"; await waitText(page, '#squad-rows td[data-label="Aircraft"]', "other");
    aircraft = "d_521"; await waitText(page, "#squad-rows", "135 mph (est.)");
    expect(estimateRequests).toBe(1);
    await page.locator('#open-settings').click(); await page.locator('[data-section="display"]').click();
    await page.locator('[name="speed"]').selectOption('km/h'); await page.locator('#settings-form button[type="submit"]').click();
    expect(await cell.innerText()).toBe("217 km/h (est.)");
  } finally { await context.close(); }
}, 30000);

test('explicit profile selection moves the last eligible local call ahead of the backlog', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const page = await browser.newPage()
  const requests: string[] = []
  const chat: { id: number; msg: string; sender: string; enemy: boolean }[] = []

  try {
    await page.route('http://127.0.0.1:8111/**', route => route.fulfill({
      json: new URL(route.request().url()).pathname === '/gamechat' ? chat : { valid: false },
      headers: { 'Access-Control-Allow-Origin': '*' },
    }))
    await page.route('**/api/player-stats', route => {
      requests.push(route.request().postDataJSON().nickname)

      return route.fulfill({
        json: { updated: null, modes: [{ mode: 'r', battles: 1743, killsPerBattle: 1, airKd: null }] },
      })
    })
    await page.goto(origin)
    await waitText(page, '#sighting-empty', 'Waiting for a new English')

    for (let id = 1; id <= 22; id++) {
      chat.push({ id, msg: 'Attack TestPilot' + id + '(Plane)! [D4]', sender: 'Scout', enemy: false })
    }
    await page.getByRole('button', { name: 'TestPilot22', exact: true }).click()
    await waitText(page, '#selected-stats', '1743')
    expect(requests).toEqual(['TestPilot1', 'TestPilot22'])
    expect(await page.locator('#selected-stats').innerText()).toContain('update date unavailable')
  } finally {
    await page.close()
  }
}, 20000)

test("public profile opt-out aborts pending results and does not backfill", async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await browser.newContext(); await referenceFixtures(context); const page = await context.newPage();
  let messages: Array<{id: number; msg: string; sender: string; enemy: boolean}> = [{ id: 1, msg: 'hello', sender: 'Scout', enemy: false }];
  const requests: unknown[] = []; let release: (() => void) | undefined;
  await page.route('**/api/player-stats', async route => {
    requests.push(route.request().postDataJSON());
    await new Promise<void>(resolve => { release = resolve; });
    try { await route.fulfill({ json: { updated: '2026-11-20', modes: [{ mode: 'r', battles: 99, killsPerBattle: 2, airKd: 3 }] } }); } catch {}
  });
  await page.route('http://127.0.0.1:8111/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path === '/gamechat' ? messages : { valid: false }, headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await page.goto(origin); await waitText(page, '#sighting-empty', 'Waiting for a new English');
  messages.push({ id: 2, msg: 'Attack =TAG= Ace_1(Plane)! [D4]', sender: 'Scout', enemy: false });
  await waitText(page, '#selected-stats', 'Looking up');
  expect(requests).toEqual([{ nickname: 'Ace_1' }]);
  await page.locator('#open-settings').click(); await page.locator('[name="playerStats"]').uncheck(); await page.locator('#settings-form button[type="submit"]').click();
  expect(await page.locator('#selected-stats').textContent()).toContain('lookup is off');
  release?.(); await page.waitForTimeout(200);
  expect(await page.locator('#selected-stats').textContent()).not.toContain('2026-11-20');
  messages.push({ id: 3, msg: 'Attack Another(Plane)!', sender: 'Scout', enemy: false });
  await waitText(page, '#sighting-rows', 'Another'); expect(requests).toHaveLength(1);
  await page.locator('#open-settings').click(); await page.locator('[name="playerStats"]').check(); await page.locator('#settings-form button[type="submit"]').click();
  await page.getByRole('button', { name: 'Another', exact: true }).click()
  await waitText(page, '#selected-stats', 'No public stats lookup')
  expect(requests).toHaveLength(1)
  await context.close();
}, 30000);

test("squad HUD observations relay own counts, deduplicate and reset with map lifecycle", async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await instance.newContext();
  try {
    await referenceFixtures(context);
    const pilot = await context.newPage(), wing = await context.newPage();
    await pilot.addInitScript(() => localStorage.setItem("wolfpack-v2-preferences", JSON.stringify({ player: "Pilot@live", playerStats: false })));
    await wing.addInitScript(() => localStorage.setItem("wolfpack-v2-preferences", JSON.stringify({ player: "Wing", playerStats: false })));
    let generation: number | null = 1, failHud = false;
    let damage: Array<{ id: number; msg: string; enemy: boolean; sender?: string }> = [{ id: 10, msg: "Pilot@live (Plane) destroyed Old", enemy: false }];
    const queries: string[] = [], sent: string[] = [];
    pilot.on("websocket", ws => ws.on("framesent", frame => sent.push(String(frame.payload))));
    await context.route("http://127.0.0.1:8111/**", async route => {
      const request = route.request(), url = new URL(request.url()), path = url.pathname;
      const viewer = request.frame().page() === wing;
      if (path === "/map.img") return void await route.fulfill({ contentType: "image/png", body: image });
      if (path === "/hudmsg") {
        queries.push(url.search);
        if (failHud) return void await route.fulfill({ status: 503, headers: { "Access-Control-Allow-Origin": "*" } });
        const cursor = Number(url.searchParams.get("lastDmg"));
        return void await route.fulfill({ json: { events: [], damage: damage.filter(d => d.id >= cursor) }, headers: { "Access-Control-Allow-Origin": "*" } });
      }
      const body = path === "/map_info.json" ? viewer || generation === null ? { valid: false } : { map_generation: generation }
        : path === "/map_obj.json" ? [] : path === "/gamechat" ? [{ id: 1, msg: "Pilot@live (Plane) destroyed Spoof", enemy: false }] : { valid: false };
      await route.fulfill({ json: body, headers: { "Access-Control-Allow-Origin": "*" } });
    });
    await pilot.goto(origin); await wing.goto(origin);
    await waitText(pilot, "#kill-count", "0 KILLS");
    expect(await wing.locator("#kill-count").innerText()).toBe("— KILLS");
    expect(await wing.locator("#kill-count").getAttribute("aria-label")).toContain("unavailable");
    expect(await pilot.locator("#kill-count").getAttribute("role")).toBe("status");
    expect(await pilot.locator("main section h2").allTextContents()).toEqual(["Squad", "Sightings", "Map", "Instruments"]);
    expect(await pilot.locator("#map-title").getAttribute("class")).toBe("visually-hidden");
    expect(await pilot.locator("main .section-head p, #settings-dialog .dialog-head p").count()).toBe(0);
    expect(await pilot.locator("#feed-status").isVisible()).toBe(true);
    const styles = await pilot.evaluate(() => ["#kill-count", "#report-count"].map(s => { const e = document.querySelector(s)!; const c = getComputedStyle(e); const r = e.getBoundingClientRect(), parent = e.parentElement!.getBoundingClientRect(); return [c.fontSize, c.fontWeight, c.letterSpacing, c.color, Math.round(parent.right - r.right)]; }));
    expect(styles[0]).toEqual(styles[1]);
    const wrapped = await pilot.evaluate(() => {
      const head = document.querySelector<HTMLElement>(".squad .section-head")!;
      head.style.width = "125px";
      const title = head.querySelector("h2")!.getBoundingClientRect();
      const badge = head.querySelector("#kill-count")!.getBoundingClientRect();
      const right = head.getBoundingClientRect().right - parseFloat(getComputedStyle(head).paddingRight);
      head.style.width = "";
      return { wrapped: badge.top > title.top, rightGap: Math.abs(right - badge.right) };
    });
    expect(wrapped.wrapped).toBe(true);
    expect(wrapped.rightGap).toBeLessThan(1);
    await openSquad(pilot); await pilot.locator("#enter").click(); await waitText(pilot, "#squad-status", "Connected.");
    await wing.goto((await pilot.locator("#invite").getAttribute("href"))!);
    await openSquad(wing); await wing.locator("#enter").click(); await waitText(pilot, "#squad-rows", "Wing");
    damage.push({ id: 13, msg: "Other (Plane) destroyed Target", enemy: false }, { id: 11, msg: "=TAG= Pilot@live (Plane) shot down Enemy (Plane)", enemy: false }, { id: 12, msg: "Victim (Plane) shot down by Wing (Plane)", enemy: false }, { id: 12, msg: "Wing (Plane) destroyed Duplicate", enemy: false }, { id: 14, msg: "Pilot@liveFake (Plane) destroyed Enemy", enemy: false }, { id: 15, msg: "Wing (Plane) destroyed Enemy", enemy: true }, { id: 16, msg: "Pilot@live (Plane) destroyed SenderSpoof", enemy: false, sender: "Impostor" });
    await waitText(pilot, "#kill-count", "1 KILL");
    expect(queries.some(q => q.includes("lastDmg=10") && q.includes("lastEvt=0"))).toBe(true);
    await waitText(wing, "#kill-count", "1 KILL");
    expect(sent.join(" ")).not.toContain("shot down");
    await openSquad(wing); await wing.locator("#leave").click();
    await waitText(pilot, "#kill-count", "1 KILL");
    failHud = true; await waitText(pilot, "#kill-count", "— KILLS");
    failHud = false; await waitText(pilot, "#kill-count", "1 KILL");
    generation = 2; await waitText(pilot, "#kill-count", "0 KILLS");
    damage.push({ id: 17, msg: "Victim (Plane) has been destroyed by Pilot@live (Plane)", enemy: false });
    await waitText(pilot, "#kill-count", "1 KILL");
    generation = null; await waitText(pilot, "#kill-count", "— KILLS");
    generation = 3; await waitText(pilot, "#kill-count", "0 KILLS");
    await pilot.locator("#reconnect").click(); await waitText(pilot, "#kill-count", "0 KILLS");
    damage.push({ id: 18, msg: "Pilot@live (Plane) destroyed Next", enemy: false });
    await waitText(pilot, "#kill-count", "1 KILL");
    failHud = true; await waitText(pilot, "#kill-count", "— KILLS");
    damage = [{ id: 1, msg: "Pilot@live (Plane) destroyed Buffered", enemy: false }];
    failHud = false; await waitText(pilot, "#kill-count", "0 KILLS");
    damage.push({ id: 2, msg: "Pilot@live (Plane) destroyed Fresh", enemy: false });
    await waitText(pilot, "#kill-count", "1 KILL");
  } finally { await context.close(); await instance.close(); }
}, 60000);

test("room relays enriched sightings, own HUD counts, live climb and aircraft references to a game-free viewer", async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await instance.newContext();
  try {
    const pilot = await context.newPage(), wing = await context.newPage(), viewer = await context.newPage(), late = await context.newPage();
    for (const [page, name] of [[pilot, "Pilot"], [wing, "Wing"], [viewer, "Viewer"], [late, "Late"]] as const) {
      await page.addInitScript(([player]) => localStorage.setItem("wolfpack-v2-preferences", JSON.stringify({ player, playerStats: player === "Viewer", climb: "ftmin" })), [name]);
    }
    const profileRequests: string[] = [];
    await context.route("**/api/player-stats", route => { profileRequests.push(route.request().postData() ?? ""); return route.fulfill({ status: 500 }); });
    const calls: string[] = [];
    let releaseC!: () => void, notifyHeld!: () => void, notifyFinished!: () => void;
    const heldC = new Promise<void>(resolve => { notifyHeld = resolve; });
    const resumeC = new Promise<void>(resolve => { releaseC = resolve; });
    const finishedC = new Promise<void>(resolve => { notifyFinished = resolve; });
    await context.route("**/api/climb-speed?**", async route => {
      const id = new URL(route.request().url()).searchParams.get("aircraft")!; calls.push(id);
      if (id === "plane_c" && route.request().frame().page() === viewer) {
        notifyHeld(); await resumeC;
        try { await route.fulfill({ json: { normalKph: 400, wepKph: 410 } }); } catch { /* cancelled after aircraft switch */ }
        finally { notifyFinished(); }
        return;
      }
      if (id === "d_521") return route.fallback();
      return route.fulfill({ json: id === "plane_a" ? { normalKph: 200, wepKph: 210, estimatedKph: 999 } : { normalKph: 300, wepKph: 310 } });
    });
    let pilotAircraft = "plane_a", wingClimb = -2;
    const chats = new Map<Page, Array<{ id: number; msg: string; sender: string; enemy: boolean }>>([[pilot, []], [wing, []], [viewer, []], [late, []]]);
    chats.get(pilot)!.push({ id: 1, msg: "Attack OldTarget(Plane)!", sender: "Pilot", enemy: false });
    const pilotDamage = [{ id: 1, msg: "Pilot (Plane) destroyed Buffered", enemy: false }];
    const wingDamage = [{ id: 10, msg: "Wing (Plane) destroyed Buffered", enemy: false }];
    const sent: string[] = [];
    for (const page of [pilot, wing, viewer]) page.on("websocket", ws => ws.on("framesent", frame => sent.push(String(frame.payload))));
    let notifyIncomplete: (() => void) | undefined;
    viewer.on("websocket", ws => ws.on("framereceived", frame => {
      const message = JSON.parse(String(frame.payload));
      if (message.type === "sighting" && message.sighting.player === "Target" && message.sighting.altitudeM === null) notifyIncomplete?.();
    }));
    await context.route("http://127.0.0.1:8111/**", async route => {
      const req = route.request(), page = req.frame().page(), path = new URL(req.url()).pathname, offline = page === viewer || page === late;
      if (path === "/map.img") return void await route.fulfill({ contentType: "image/png", body: image });
      const body = path === "/gamechat" ? chats.get(page) : path === "/map_info.json" ? offline ? { valid: false } : { map_generation: 1 }
        : path === "/map_obj.json" ? [] : path === "/hudmsg" ? { events: [], damage: page === pilot ? pilotDamage : wingDamage }
        : path === "/state" ? { valid: !offline, "IAS, km/h": 250, "Vy, m/s": page === pilot ? 3 : wingClimb }
        : path === "/indicators" ? { valid: !offline, type: page === pilot ? pilotAircraft : "plane_b" } : { valid: false };
      await route.fulfill({ json: body, headers: { "Access-Control-Allow-Origin": "*" } });
    });
    for (const page of [pilot, wing, viewer]) await page.goto(origin);
    await waitText(pilot, "#kill-count", "0 KILLS"); await waitText(wing, "#kill-count", "0 KILLS");
    await waitText(pilot, "#sighting-empty", "Waiting for a new English");
    await openSquad(pilot); await pilot.locator("#enter").click(); await waitText(pilot, "#squad-status", "Connected.");
    const invite = (await pilot.locator("#invite").getAttribute("href"))!;
    for (const page of [wing, viewer]) { await page.goto(invite); await openSquad(page); await page.locator("#enter").click(); await waitText(page, "#squad-status", "Connected."); }
    expect(await viewer.locator("#sighting-rows tr").count()).toBe(0);
    await waitText(viewer, "#squad-rows", "plane_a"); await waitText(viewer, "#squad-rows", "plane_b");
    const pilotRow = viewer.locator("#squad-rows tr").filter({ hasText: "Pilot" });
    const wingRow = viewer.locator("#squad-rows tr").filter({ hasText: "Wing" });
    await pilotRow.getByText("200 km/h", { exact: true }).waitFor(); await wingRow.getByText("300 km/h", { exact: true }).waitFor();
    expect(await pilotRow.locator('td[data-label="Vy estimate"]').count()).toBe(0);
    expect(await pilotRow.locator('[data-label="Climb rate"]').textContent()).toContain("+591 ft/min");
    expect(await wingRow.locator('[data-label="Climb rate"]').textContent()).toContain("-394 ft/min");
    wingClimb = 4; await wingRow.getByText("+787 ft/min", { exact: true }).waitFor();
    pilotAircraft = "plane_c"; await pilotRow.getByText("plane_c", { exact: true }).waitFor();
    await heldC;
    expect(await pilotRow.textContent()).not.toContain("200 km/h");
    pilotAircraft = "plane_d"; await pilotRow.getByText("300 km/h", { exact: true }).waitFor();
    releaseC(); await finishedC;
    expect(await pilotRow.textContent()).not.toContain("200 km/h");
    expect(await pilotRow.textContent()).not.toContain("400 km/h");
    pilotAircraft = "d_521";
    const remoteEstimate = pilotRow.locator('td[data-label="Vy estimate"]');
    await remoteEstimate.getByText("217 km/h (est.)", { exact: true }).waitFor();
    expect(await remoteEstimate.getAttribute("colspan")).toBe("2");
    expect(await remoteEstimate.getAttribute("title")).toContain("throttle setting unspecified");
    expect(await pilotRow.locator('td[data-label="Vy 100%"], td[data-label="Vy WEP"]').count()).toBe(0);
    pilotAircraft = "plane_d";
    await pilotRow.getByText("300 km/h", { exact: true }).waitFor();
    await pilotRow.getByText("310 km/h", { exact: true }).waitFor();
    chats.get(pilot)!.push({ id: 2, msg: "Attack Target(Plane)! [D4]", sender: "Pilot", enemy: false });
    await waitText(viewer, "#sighting-rows", "Target");
    chats.get(wing)!.push({ id: 1, msg: "Attack Target(Plane)! [D4, alt. 4000 m]", sender: "Pilot", enemy: false });
    for (const page of [pilot, wing, viewer]) await waitText(page, "#sighting-rows", "4,000");
    const incompleteEcho = new Promise<void>(resolve => { notifyIncomplete = resolve; });
    chats.get(pilot)!.push({ id: 3, msg: "Attack Target(Plane)! [D4]", sender: "Pilot", enemy: false });
    await incompleteEcho; notifyIncomplete = undefined;
    for (const page of [pilot, wing, viewer]) { expect(await page.locator("#sighting-rows tr").count()).toBe(1); expect(await page.locator("#sighting-rows").textContent()).toContain("4,000"); }
    pilotDamage.push({ id: 2, msg: "Pilot (Plane) destroyed VictimOne", enemy: false }, { id: 3, msg: "Wing (Plane) destroyed VictimTwo", enemy: false });
    wingDamage.push({ id: 11, msg: "Wing (Plane) destroyed VictimTwo", enemy: false }, { id: 12, msg: "Pilot (Plane) destroyed VictimOne", enemy: false });
    for (const page of [pilot, wing, viewer]) await waitText(page, "#kill-count", "2 KILLS");
    await late.goto(invite); await openSquad(late); await late.locator("#enter").click();
    await waitText(late, "#kill-count", "2 KILLS");
    expect(await late.locator("#sighting-rows tr").count()).toBe(0);
    expect(profileRequests).toEqual([]);
    expect(sent.join(" ")).not.toContain("VictimOne"); expect(sent.join(" ")).not.toContain("Attack Target");
    expect(calls).toContain("plane_a"); expect(calls).toContain("plane_b"); expect(calls).toContain("plane_c"); expect(calls).toContain("plane_d"); expect(calls).toContain("d_521");
    await openSquad(pilot); await pilot.locator('[name="shareInstruments"]').uncheck(); await pilot.locator('#squad-form button[type="submit"]').click();
    await pilotRow.locator('[data-label="Aircraft"]').getByText("—", { exact: true }).waitFor();
    expect(await pilotRow.textContent()).not.toContain("300 km/h");
    expect(await pilotRow.locator('[data-label="Climb rate"]').textContent()).toContain("—");
    // Leaving removes an unexpired room-only sighting; rejoining does not replay it.
    expect(await viewer.locator("#sighting-rows tr").count()).toBe(1);
    await openSquad(viewer); await viewer.locator("#leave").click();
    expect(await viewer.locator("#sighting-rows tr").count()).toBe(0);
    await openSquad(viewer); await viewer.locator("#enter").click(); await waitText(viewer, "#squad-status", "Connected.");
    expect(await viewer.locator("#sighting-rows tr").count()).toBe(0);
    chats.get(pilot)!.push({ id: 4, msg: "Attack Target(Plane)! [D4]", sender: "Pilot", enemy: false });
    await waitText(viewer, "#sighting-rows", "Target");
    await viewer.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 121_000; });
    await viewer.waitForFunction(() => document.querySelectorAll("#sighting-rows tr").length === 0);
    await openSquad(wing); await wing.locator("#leave").click(); await waitText(viewer, "#kill-count", "1 KILL");
  } finally { await context.close(); await instance.close(); }
}, 60000);

test('only calls observed entirely within one joined chat session can reach the room', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const context = await browser.newContext()
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()

  try {
    const pilot = await context.newPage()
    const sent: string[] = []
    const calls = [{ id: 1, msg: 'baseline' }]

    pilot.on('websocket', ws => {
      if (new URL(ws.url()).pathname !== '/api/squad') return
      ws.on('framesent', frame => {
        const packet = JSON.parse(String(frame.payload))

        if (packet.type === 'sighting') sent.push(packet.sighting.player)
      })
    })
    await pilot.addInitScript(() =>
      localStorage.setItem('wolfpack-v2-preferences', JSON.stringify({ player: 'Pilot', playerStats: false })))
    await pilot.route('http://127.0.0.1:8111/**', async route => {
      const url = new URL(route.request().url())
      const json = url.pathname === '/gamechat' ? calls.slice() : { valid: false }

      if (url.searchParams.get('lastId') === '2') {
        held.resolve()
        await release.promise
      }
      await route.fulfill({ json, headers: { 'Access-Control-Allow-Origin': '*' } })
    })
    await pilot.goto(origin)
    await waitText(pilot, '#sighting-empty', 'Waiting for a new English')
    calls.push({ id: 2, msg: 'Attack PreJoin(Plane)!' })
    await openSquad(pilot)
    await pilot.locator('#enter').click()
    await waitText(pilot, '#squad-status', 'Connected.')
    await waitText(pilot, '#sighting-rows', 'PreJoin')
    const firstInvite = await pilot.locator('#invite').getAttribute('href')

    calls.push({ id: 3, msg: 'Attack InFlight(Plane)!' })
    await held.promise
    calls.push({ id: 4, msg: 'Attack BetweenPolls(Plane)!' })
    await pilot.locator('#leave').click()
    await pilot.locator('#forget').click()
    await pilot.locator('#enter').click()
    await waitText(pilot, '#squad-status', 'Connected.')
    expect(await pilot.locator('#invite').getAttribute('href') !== firstInvite).toBe(true)
    release.resolve()
    await waitText(pilot, '#sighting-rows', 'BetweenPolls')
    expect(await pilot.locator('#sighting-rows').textContent()).toContain('InFlight')
    calls.push({ id: 5, msg: 'Attack Current(Plane)!' })
    await waitText(pilot, '#sighting-rows', 'Current')
    expect(sent).toEqual(['Current'])
  } finally {
    release.resolve()
    await context.close()
  }
}, 20000)

test('a new map cancels pending chat and baselines reused IDs before lookup', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const context = await browser.newContext()
  const release = Promise.withResolvers<void>()

  try {
    const page = await context.newPage()
    const profiles: string[] = []
    let generation = 1
    const next = [{ id: 1, msg: 'Attack Buffered(Plane)!' }]

    await page.route('**/api/player-stats', route => {
      profiles.push(route.request().postDataJSON().nickname)

      return route.fulfill({ json: { modes: [] } })
    })
    await page.route('http://127.0.0.1:8111/**', async route => {
      const url = new URL(route.request().url())
      const headers = { 'Access-Control-Allow-Origin': '*' }

      if (url.pathname === '/map.img') return route.fulfill({ contentType: 'image/png', body: image, headers })
      if (url.pathname === '/gamechat') {
        const cursor = Number(url.searchParams.get('lastId'))

        if (generation === 1 && cursor === 50) {
          generation = 2
          await release.promise
          await route.fulfill({ json: [{ id: 51, msg: 'Attack PriorMap(Plane)!' }], headers }).catch(() => {})

          return
        }

        return route.fulfill({ json: generation === 1 ? [{ id: 50, msg: 'baseline' }] : next.filter(m => m.id > cursor), headers })
      }
      const json = url.pathname === '/map_info.json' ? { map_generation: generation }
        : url.pathname === '/map_obj.json' ? [] : { valid: false }

      await route.fulfill({ json, headers })
    })
    await page.goto(origin)
    await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#live-map')?.src.endsWith('?gen=2'))
    release.resolve()
    await waitText(page, '#sighting-empty', 'Waiting for a new English')
    next.push({ id: 2, msg: 'Attack NewFlight(Plane)!' })
    await waitText(page, '#sighting-rows', 'NewFlight')
    await waitText(page, '#selected-stats', 'No reported battles')
    expect(await page.locator('#sighting-rows tr').count()).toBe(1)
    expect(profiles).toEqual(['NewFlight'])
  } finally {
    release.resolve()
    await context.close()
  }
}, 20000)

test('a long pause during or between chat reads skips undated calls before resuming lookups', async () => {
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true })
  const context = await browser.newContext()

  try {
    const pilot = await context.newPage()
    const profiles: string[] = []
    const calls = [{ id: 1, msg: 'baseline' }]

    // Shift wall time without advancing browser timers, as on platforms that pause the monotonic clock during sleep.
    const sleep = () => pilot.evaluate(() => {
      const now = Date.now.bind(Date)

      Date.now = () => now() + 128_000
    })

    await pilot.route('**/api/player-stats', route => {
      profiles.push(route.request().postDataJSON().nickname)

      return route.fulfill({ json: { modes: [] } })
    })
    await pilot.route('http://127.0.0.1:8111/**', async route => {
      const url = new URL(route.request().url())
      const headers = { 'Access-Control-Allow-Origin': '*' }

      if (url.pathname !== '/gamechat') return route.fulfill({ json: { valid: false }, headers })
      const json = calls.filter(m => m.id > Number(url.searchParams.get('lastId')))

      if (calls.length === 1) {
        await sleep()
        calls.push({ id: 2, msg: 'Attack DuringRead(Plane)!' })
      }

      return route.fulfill({ json, headers })
    })
    await pilot.goto(origin)
    await pilot.waitForRequest('**/gamechat?lastId=2', { timeout: 9000 })
    await sleep()
    calls.push({ id: 3, msg: 'Attack BetweenReads(Plane)!' })
    await pilot.waitForRequest('**/gamechat?lastId=3', { timeout: 9000 })
    calls.push({ id: 4, msg: 'Attack Resumed(Plane)!' })
    await waitText(pilot, '#sighting-rows', 'Resumed')
    await waitText(pilot, '#selected-stats', 'No reported battles')
    expect(await pilot.locator('#sighting-rows tr').count()).toBe(1)
    expect(profiles).toEqual(['Resumed'])
  } finally {
    await context.close()
  }
}, 25000)

test('prejoin sightings stay local, recovery skips old calls and fresh calls relay', async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await instance.newContext();
  try {
    const pilot = await context.newPage(), viewer = await context.newPage();
    const profiles: string[] = []

    await context.route('**/api/player-stats', route => {
      profiles.push(route.request().postDataJSON().nickname)

      return route.fulfill({ json: { modes: [] } })
    })
    for (const [page, player] of [[pilot, 'Pilot'], [viewer, 'Viewer']] as const) {
      await page.addInitScript(name => localStorage.setItem('wolfpack-v2-preferences', JSON.stringify({ player: name })), player)
    }
    await referenceFixtures(context);
    let fail = false;
    const messages = [{ id: 1, msg: "baseline", sender: "Scout", enemy: false }];
    const sent: string[] = [];
    pilot.on("websocket", ws => ws.on("framesent", frame => sent.push(String(frame.payload))));
    await context.route("http://127.0.0.1:8111/**", async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.pathname === "/gamechat" && req.frame().page() === pilot) {
        if (fail) return void await route.fulfill({ status: 503, headers: { "Access-Control-Allow-Origin": "*" } });
        return void await route.fulfill({ json: messages.filter(m => m.id >= Number(url.searchParams.get("lastId"))), headers: { "Access-Control-Allow-Origin": "*" } });
      }
      await route.fulfill({ json: url.pathname === "/gamechat" ? [] : { valid: false }, headers: { "Access-Control-Allow-Origin": "*" } });
    });
    await pilot.goto(origin); await viewer.goto(origin); await waitText(pilot, "#sighting-empty", "Waiting for a new English");
    messages.push({ id: 2, msg: "Attack PreJoin(Plane)! [D4]", sender: "Scout", enemy: false });
    await waitText(pilot, "#sighting-rows", "PreJoin");
    await openSquad(pilot); await pilot.locator("#enter").click(); await waitText(pilot, "#squad-status", "Connected.");
    await viewer.goto((await pilot.locator("#invite").getAttribute("href"))!);
    await openSquad(viewer); await viewer.locator("#enter").click(); await waitText(viewer, "#squad-status", "Connected.");
    fail = true; await waitText(pilot, "#sighting-empty", "retrying");
    messages.push({ id: 3, msg: "Attack Backfill(Plane)! [D4, alt. 3000 m]", sender: "Scout", enemy: false });
    fail = false
    await pilot.waitForFunction(() => document.querySelector<HTMLElement>('#sighting-empty')?.hidden)
    expect(await pilot.locator('#sighting-rows').textContent()).not.toContain('Backfill')
    // A sleeping tab can resume without a failed HTTP request. The game supplies no call timestamps.
    await pilot.evaluate(() => document.dispatchEvent(new Event('freeze')))
    messages.push({ id: 4, msg: 'Attack Sleeping(Plane)! [D4]', sender: 'Scout', enemy: false })
    await pilot.waitForRequest('**/gamechat?lastId=4', { timeout: 9000 })
    expect(await pilot.locator('#sighting-rows').textContent()).not.toContain('Sleeping')
    messages.push({ id: 5, msg: 'Attack Live(Plane)! [D4]', sender: 'Scout', enemy: false })
    await waitText(viewer, "#sighting-rows", "Live");
    expect(profiles).toEqual(['PreJoin', 'Live'])
    expect(sent.join(' ')).not.toContain('Sleeping')
    expect(await viewer.locator("#sighting-rows").textContent()).not.toContain("PreJoin");
    expect(await viewer.locator("#sighting-rows").textContent()).not.toContain("Backfill");
    expect(sent.join(" ")).not.toContain("Backfill");
    expect(sent.join(" ")).not.toContain("PreJoin");
  } finally { await context.close(); await instance.close(); }
}, 30000);

test("sighting diagnostics are opt-in, omit non-callouts and never send the room key", async () => {
  const instance = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true });
  const context = await instance.newContext();
  try {
    await referenceFixtures(context);
    const pilot = await context.newPage(), viewer = await context.newPage();
    await pilot.addInitScript(() => localStorage.setItem("wolfpack-v2-preferences", JSON.stringify({ player: "Pilot", playerStats: false, diagnostics: false })));
    await viewer.addInitScript(() => localStorage.setItem("wolfpack-v2-preferences", JSON.stringify({ player: "Viewer", playerStats: false, diagnostics: true })));
    const pilotChat = [{ id: 1, msg: "baseline", sender: "Scout", enemy: false, mode: "Team" }];
    await context.route("http://127.0.0.1:8111/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/map.img") return route.fulfill({ contentType: "image/png", body: image });
      const body = path === "/gamechat" ? route.request().frame().page() === pilot ? pilotChat : [] : { valid: false };
      return route.fulfill({ json: body, headers: { "Access-Control-Allow-Origin": "*" } });
    });
    await pilot.goto(origin);
    await waitText(pilot, "#sighting-empty", "Waiting for a new English");
    // The real dev endpoint accepts a valid batch and rejects an invalid session.
    const statuses = await pilot.evaluate(async () => {
      const batch = (badSession: boolean) => JSON.stringify({
        session: badSession ? "bad" : "123e4567-e89b-42d3-a456-426614174000", room: "0123456789abcdef", player: "Pilot",
        events: [
          { type: "callout", at: 1700000000000, msg: "Attack Target(Plane)! [D4, alt. 4000 m]", sender: "Scout", channel: "Team", enemy: false, parsed: { player: "Target", aircraft: "Plane", grid: "D4", altitudeM: 4000, reporter: "Scout" }, relayed: true },
          { type: "status", at: 1700000000001, chat: "live" },
        ],
      });
      const post = async (body: string) => (await fetch("/api/diagnostics", { method: "POST", headers: { "Content-Type": "application/json" }, body })).status;
      return [await post(batch(false)), await post(batch(true))];
    });
    expect(statuses).toEqual([204, 400]);
    const posts: Array<{ page: Page; body: string; json: any }> = [];
    await context.route("**/api/diagnostics", async route => {
      const body = route.request().postData() ?? "";
      let json: any = null;
      try { json = JSON.parse(body); } catch { /* assertions below surface malformed batches */ }
      posts.push({ page: route.request().frame().page(), body, json });
      await route.fulfill({ status: 204 });
    });
    await viewer.goto(origin);
    await waitText(viewer, "#sighting-empty", "Waiting for a new English");
    // With diagnostics off, a callout and a non-callout line produce no pilot POST.
    pilotChat.push(
      { id: 2, msg: "Attack OffTarget(Plane)! [D4, alt. 4000 m]", sender: "Scout", enemy: false, mode: "Team" },
      { id: 3, msg: "hello-off-marker", sender: "Scout", enemy: false, mode: "Team" },
    );
    await waitText(pilot, "#sighting-rows", "OffTarget");
    await pilot.waitForTimeout(7000);
    expect(posts.filter(post => post.page === pilot)).toEqual([]);
    await openSquad(pilot); await pilot.locator("#enter").click(); await waitText(pilot, "#squad-status", "Connected.");
    const invite = (await pilot.locator("#invite").getAttribute("href"))!;
    const roomKey = /room=([a-f0-9]{32})/.exec(invite)?.[1];
    expect(roomKey).toMatch(/^[a-f0-9]{32}$/);
    await viewer.goto(invite);
    await openSquad(viewer); await viewer.locator("#enter").click(); await waitText(viewer, "#squad-status", "Connected.");
    await pilot.keyboard.press("Escape"); await viewer.keyboard.press("Escape");
    await pilot.locator("#open-settings").click();
    expect(await pilot.locator('[name="diagnostics"]').isChecked()).toBe(false);
    await pilot.locator('[name="diagnostics"]').check();
    await pilot.locator('#settings-form button[type="submit"]').click();
    await pilot.locator('#settings-dialog').waitFor({ state: 'hidden' })
    expect(await pilot.evaluate(() => JSON.parse(localStorage.getItem("wolfpack-v2-preferences")!).diagnostics)).toBe(true);
    pilotChat.push(
      { id: 4, msg: "hello-diagnostic-marker", sender: "Scout", enemy: false, mode: "Team" },
      { id: 5, msg: "Attack DiagTarget(Plane)! [E5, alt. 3000 m]", sender: "Scout", enemy: false, mode: "Team" },
    );
    await waitText(pilot, "#sighting-rows", "DiagTarget");
    await waitText(viewer, "#sighting-rows", "DiagTarget");
    const eventsFor = (page: Page) => posts.filter(post => post.page === page).flatMap(post => (post.json.events as any[]).map(event => ({ ...event, room: post.json.room, session: post.json.session })));
    let pilotEvents: any[] = [], viewerEvents: any[] = [];
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      pilotEvents = eventsFor(pilot); viewerEvents = eventsFor(viewer);
      if (pilotEvents.some(event => event.type === "callout" && String(event.msg).includes("DiagTarget")) &&
          viewerEvents.some(event => event.type === "room-sighting" && event.player === "DiagTarget")) break;
      await pilot.waitForTimeout(250);
    }
    const callout = pilotEvents.find(event => event.type === "callout" && String(event.msg).includes("DiagTarget"));
    const roomSighting = viewerEvents.find(event => event.type === "room-sighting" && event.player === "DiagTarget");
    expect(callout).toMatchObject({
      msg: "Attack DiagTarget(Plane)! [E5, alt. 3000 m]", sender: "Scout", channel: "Team", enemy: false,
      parsed: { player: "DiagTarget", aircraft: "Plane", grid: "E5", altitudeM: 3000, reporter: "Scout" }, relayed: true,
    });
    expect(callout.reason).toBeUndefined();
    expect(callout.session).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(roomSighting).toMatchObject({ player: "DiagTarget", aircraft: "Plane", grid: "E5", altitudeM: 3000, reporter: "Scout" });
    expect(callout.room).toMatch(/^[0-9a-f]{16}$/);
    expect(roomSighting.room).toBe(callout.room);
    expect(posts.every(post => !post.body.includes(roomKey!))).toBe(true);
    expect(posts.map(post => post.body).join("\n")).not.toContain("hello-diagnostic-marker");
    expect(posts.map(post => post.body).join("\n")).not.toContain("hello-off-marker");
    expect(pilotEvents.some(event => event.type === "callout" && String(event.msg).includes("OffTarget"))).toBe(false);
  } finally { await context.close(); await instance.close(); }
}, 90000);
