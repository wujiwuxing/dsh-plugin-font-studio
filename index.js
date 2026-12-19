/**
 * dsh-plugin-font-studio — host side (v2).
 *
 * Routes (all `kind: 'exact'`, all bound to the local Harness web server):
 *
 *   GET  /font-studio/fonts              → { ok: true, count, fonts: string[] }
 *   GET  /font-studio/state              → { ok: true, state }
 *   PUT  /font-studio/state              → { ok: true, state }   (body: state JSON)
 *   GET  /font-studio/wallpaper          → { ok: true, ...wallpaper info }  (no paths)
 *   GET  /font-studio/wallpaper/image    → raw image bytes of the current wallpaper
 *
 * The fonts route enumerates the system font families (GDI+ family table,
 * falling back to the Windows font registry) and caches the result for a
 * minute. Nothing is sent anywhere: every route only answers requests that
 * arrive on the local Harness web server.
 *
 * The state route reads/writes `~/.dsh-font-studio/state.json` (text-colour
 * settings shared with the wallpaper UI). The wallpaper routes only read the
 * wallpaper engine's own config/inventory and the selected wallpaper image —
 * they never modify the wallpaper engine's files.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

export const name = 'dsh-plugin-font-studio'

/** The web server service owns the HTTP listener we hang the route on. */
export const inject = ['webServer']

/** Route contract shared with the client bundle. */
export const FONTS_ROUTE = '/font-studio/fonts'

/** Text-colour state (GET reads, PUT replaces). */
export const STATE_ROUTE = '/font-studio/state'

/** Metadata about the wallpaper the legacy colour picker should sample. */
export const WALLPAPER_ROUTE = '/font-studio/wallpaper'

/** Raw bytes of that wallpaper (only raster image formats are exposed). */
export const WALLPAPER_IMAGE_ROUTE = '/font-studio/wallpaper/image'

/** Every route this plugin registers, in registration order. */
export const ALL_ROUTES = Object.freeze([
  FONTS_ROUTE,
  STATE_ROUTE,
  WALLPAPER_ROUTE,
  WALLPAPER_IMAGE_ROUTE,
])

/** Alias of {@link ALL_ROUTES} — convenient for registration checks. */
export const ROUTE_PATHS = ALL_ROUTES

/** How long a successful enumeration is reused (ms). */
const CACHE_TTL_MS = 60 * 1000

/** Upper bound for the child process output (registry dump is ~40 KiB). */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

/** Child process hard timeout (ms). */
const CHILD_TIMEOUT_MS = 20 * 1000

// ---------------------------------------------------------------- http helpers

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} res
 * @param {number} code
 * @param {unknown} payload
 */
export function sendJson(res, code, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

/**
 * Reject requests that did not come from a local page.
 *
 * Mirrors the check used by other installed Harness plugins: prefer the
 * connection service's own verdict (it knows the real remote address), and
 * fall back to comparing the `Host` header against loopback / the bound host.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {any} ctx cordis context (may provide `connection` / `webServer`)
 * @returns {boolean}
 */
export function isTrustedHost(req, ctx) {
  let connection
  try {
    connection = ctx?.get?.('connection')
  } catch {
    connection = undefined
  }
  if (connection !== undefined && connection !== null && typeof connection.requestRejection === 'function') {
    try {
      return connection.requestRejection(req) !== 403
    } catch {
      return false
    }
  }

  const host = req?.headers?.host
  if (typeof host !== 'string' || host === '' || /[\s/\\?#@]/.test(host)) return false

  let hostname
  try {
    hostname = new URL('http://' + host).hostname
  } catch {
    return false
  }

  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(hostname)) return true

  let bind
  try {
    bind = ctx?.get?.('webServer')?.host
  } catch {
    bind = undefined
  }
  if (typeof bind === 'string' && bind !== '') {
    // Loopback names a bound socket reports are covered above; anything else
    // (a LAN address, a container bridge) must match the configured host.
    if (bind === '0.0.0.0' || bind === '::') return hostname === 'localhost' || /^127(?:\.\d{1,3}){3}$/.test(hostname)
    if (hostname === bind || hostname === '[' + bind + ']') return true
  }
  return false
}

/**
 * True when a request is a cross-site embed attempt (CSRF-ish write shape).
 * @param {import('node:http').IncomingMessage} req
 * @param {any} ctx
 * @returns {boolean}
 */
export function isCrossSiteRequest(req, ctx) {
  const site = req?.headers?.['sec-fetch-site']
  if (site === 'cross-site') return true
  if (!isTrustedHost(req, ctx)) return true
  const origin = req?.headers?.origin
  if (origin === undefined) return false
  try {
    const url = new URL(origin)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return true
    const host = req.headers.host
    return url.host !== new URL(url.protocol + '//' + host).host
  } catch {
    return true
  }
}

// ------------------------------------------------------------ name sanitation

/** Registry entries that carry no scalable-outline marker are legacy bitmaps. */
const LEGACY_BITMAP_FAMILY = /^(?:modern|roman|script|small fonts|ms serif|ms sans serif|courier|terminal|fixedsys|system|ms dialog)\b/i

/** Registry value names that are not font families at all. */
const NOT_A_FAMILY = /^(?:ps[a-z_]*|\(default\)|default)$/i

const OUTLINE_MARKER = /\b(?:true\s*type|open\s*type)\b/i

/** Trailing "(TrueType)", "(OpenType)", "(TrueType Collection)", "(120)" … */
const TRAILING_PAREN = /\s*[\(\[][^()\[\]]*[\)\]]\s*;?\s*$/

/**
 * Turn one raw registry value name into zero or more family names.
 * @param {string} raw
 * @returns {string[]}
 */
export function splitFontEntry(raw) {
  if (typeof raw !== 'string') return []
  let entry = raw.replace(/\uFEFF/g, '').trim()
  if (entry === '' || NOT_A_FAMILY.test(entry)) return []

  // A family is only usable for CSS if Windows marks it as outline-scalable.
  if (!OUTLINE_MARKER.test(entry)) return []

  const out = []
  for (const rawPart of entry.split(/\s*&\s*/)) {
    let part = rawPart.trim().replace(/^@+/, '')
    // Peel off trailing parentheticals and stray separators.
    for (let guard = 0; guard < 4; guard += 1) {
      const next = part.replace(TRAILING_PAREN, '')
      if (next === part) break
      part = next.trim()
    }
    part = part.replace(/^[;,\s]+/, '').replace(/[;,\s]+$/, '').trim()
    part = part.replace(/^["'`]+/, '').replace(/["'`]+$/, '').trim()

    if (part === '' || part.length > 160) continue
    if (NOT_A_FAMILY.test(part) || LEGACY_BITMAP_FAMILY.test(part)) continue
    if (part.includes('\uFFFD')) continue
    // Font family names are printable; control characters mean a bad decode.
    if (/[\u0000-\u001F\u007F]/.test(part)) continue
    if (!/[A-Za-z0-9\u00A0-\uFFFF]/.test(part)) continue
    out.push(part)
  }
  return out
}

const collator = (() => {
  try {
    return new Intl.Collator(['zh-Hans', 'zh', 'en'], { sensitivity: 'base', numeric: true })
  } catch {
    return undefined
  }
})()

/**
 * Clean a raw list of registry value names into a sorted, deduped family list.
 *
 * Kept as the fallback path: registry value names mix real families with
 * per-face variants ("Arial Bold", "Consolas Italic"), which are not legal CSS
 * family names, so the GDI+ enumerator below is preferred.
 *
 * @param {Iterable<string>} rawNames
 * @returns {string[]}
 */
export function cleanFontNames(rawNames) {
  const seen = new Set()
  const names = []
  for (const raw of rawNames) {
    for (const candidate of splitFontEntry(raw)) {
      const key = candidate.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      names.push(candidate)
    }
  }
  names.sort((a, b) => (collator !== undefined ? collator.compare(a, b) : a.localeCompare(b)))
  return names
}

/**
 * Normalize the family names reported by GDI+ (`FontFamily.Families`).
 *
 * These are already real families — "Arial Rounded MT Bold" and
 * "Bahnschrift Light" are families, not faces — so only whitespace, empty
 * entries and duplicates are handled here; no suffix stripping.
 *
 * @param {Iterable<string>} rawNames
 * @returns {string[]}
 */
export function cleanFamilyNames(rawNames) {
  const seen = new Set()
  const names = []
  for (const raw of rawNames) {
    if (typeof raw !== 'string') continue
    let family = raw.replace(/\uFEFF/g, '').trim().replace(/^@+/, '').trim()
    if (family === '' || family.length > 160) continue
    if (NOT_A_FAMILY.test(family)) continue
    if (family.includes('\uFFFD')) continue
    if (/[\u0000-\u001F\u007F]/.test(family)) continue
    if (!/[A-Za-z0-9\u00A0-\uFFFF]/.test(family)) continue
    const key = family.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    names.push(family)
  }
  names.sort((a, b) => (collator !== undefined ? collator.compare(a, b) : a.localeCompare(b)))
  return names
}

// --------------------------------------------------------------- enumeration

/**
 * Primary enumeration: the GDI+ family table.
 *
 * `FontFamily.Families` reports real typographic families instead of the
 * per-face registry value names ("Arial Bold" / "Consolas Italic" are faces,
 * not families, and are not valid CSS `font-family` names). Costs ~1s, which is
 * acceptable behind the 60s cache.
 */
const PS_FAMILIES_SCRIPT = [
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  'Add-Type -AssemblyName System.Drawing',
  '[System.Drawing.FontFamily]::Families | ForEach-Object { $_.Name }',
].join('; ')

/** Fallback A: registry value names (mixes families and per-face variants). */
const PS_ENUM_SCRIPT = [
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  "$key = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'",
  '(Get-ItemProperty -LiteralPath $key).PSObject.Properties | Where-Object { $_.Name -notlike \'PS*\' } | ForEach-Object { $_.Name }',
].join('; ')

/**
 * Run a program and resolve with its stdout as a Buffer.
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<Buffer>}
 */
function runBuffered(file, args) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: 'buffer', windowsHide: true, timeout: CHILD_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr !== undefined && stderr !== null && stderr.length > 0
            ? Buffer.from(stderr).toString('utf8').trim().slice(0, 400)
            : ''
          const message = error instanceof Error ? error.message : String(error)
          reject(new Error(detail === '' ? message : message + ' :: ' + detail))
          return
        }
        resolve(stdout === undefined || stdout === null ? Buffer.alloc(0) : Buffer.from(stdout))
      },
    )
  })
}

/**
 * Decode child process bytes, preferring UTF-8 and falling back to the
 * console code page (GBK) when the bytes clearly are not UTF-8.
 * @param {Buffer} buffer
 * @returns {string}
 */
function decodeConsoleOutput(buffer) {
  const utf8 = buffer.toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  for (const label of ['gbk', 'gb18030', 'cp936']) {
    try {
      const decoded = new TextDecoder(label).decode(buffer)
      if (!decoded.includes('\uFFFD')) return decoded
    } catch {
      // Encoder unknown in this ICU build — try the next one.
    }
  }
  return utf8
}

/**
 * Enumerate the GDI+ family table through Windows PowerShell.
 * @returns {Promise<string[]>}
 */
async function readFamiliesViaGdiPlus() {
  const stdout = await runBuffered('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    PS_FAMILIES_SCRIPT,
  ])
  const text = decodeConsoleOutput(stdout)
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
}

/**
 * Enumerate raw font registry value names through Windows PowerShell.
 * @returns {Promise<string[]>}
 */
async function readRegistryViaPowerShell() {
  const stdout = await runBuffered('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    PS_ENUM_SCRIPT,
  ])
  const text = decodeConsoleOutput(stdout)
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
}

/**
 * Last-resort enumeration through `reg.exe query`. Its console output is in the
 * OEM code page, hence the decode fallback above.
 * @returns {Promise<string[]>}
 */
async function readRegistryViaRegExe() {
  const stdout = await runBuffered('reg.exe', [
    'query',
    'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
  ])
  const text = decodeConsoleOutput(stdout)
  const names = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s{2,}(.+?)\s{2,}REG_\w+\s{2,}/.exec(line)
    if (match !== null) names.push(match[1].trim())
  }
  return names
}

/**
 * Resolve the local family list with graceful degradation:
 *
 *   1. GDI+ family table (clean CSS-usable family names);
 *   2. registry value names, cleaned (covers hosts where System.Drawing is
 *      unavailable — PowerShell 7 on a Server Core image, locked-down GPO, …);
 *   3. `reg.exe query` parsing, cleaned (no PowerShell at all).
 *
 * An empty result from a step is treated as a failure of that step, because a
 * browser dropdown with nothing in it is worse than a coarser list.
 *
 * @returns {Promise<string[]>}
 */
async function enumerateFamilies() {
  const attempt = async (fn, clean) => {
    const raw = await fn()
    return clean(raw)
  }

  let firstError
  try {
    const families = await attempt(readFamiliesViaGdiPlus, cleanFamilyNames)
    if (families.length > 0) return families
  } catch (error) {
    firstError = error
  }

  try {
    const families = await attempt(readRegistryViaPowerShell, cleanFontNames)
    if (families.length > 0) return families
  } catch (error) {
    firstError = firstError ?? error
  }

  try {
    const families = await attempt(readRegistryViaRegExe, cleanFontNames)
    if (families.length > 0) return families
  } catch (error) {
    firstError = firstError ?? error
  }

  if (firstError !== undefined) {
    throw firstError instanceof Error ? firstError : new Error(String(firstError))
  }
  return []
}

/** @type {{ at: number, fonts: string[] } | undefined} */
let cache
/** @type {Promise<string[]> | undefined} */
let inflight

/**
 * Enumerate the local font families (cached for CACHE_TTL_MS).
 * @param {{ fresh?: boolean }} [options]
 * @returns {Promise<string[]>}
 */
export async function listLocalFonts(options = {}) {
  const now = Date.now()
  if (options.fresh !== true && cache !== undefined && now - cache.at < CACHE_TTL_MS) {
    return cache.fonts
  }
  if (inflight !== undefined) return inflight

  inflight = (async () => {
    if (process.platform !== 'win32') return []
    const fonts = await enumerateFamilies()
    cache = { at: Date.now(), fonts }
    return fonts
  })()

  try {
    return await inflight
  } finally {
    inflight = undefined
  }
}

/** Drop the memoized font list (used by tests). */
export function resetFontCache() {
  cache = undefined
  inflight = undefined
}

/**
 * Build the route handler bound to one cordis context.
 * @param {any} ctx
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createFontsHandler(ctx) {
  return async function fontStudioFontsHandler(req, res) {
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : ''
    if (method !== 'GET') {
      res.setHeader?.('Allow', 'GET')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (isCrossSiteRequest(req, ctx)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' })
      return
    }
    try {
      const fonts = await listLocalFonts()
      sendJson(res, 200, { ok: true, count: fonts.length, fonts })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }
}

// ----------------------------------------------------------- state persistence

/**
 * Resolve the directories used by the plugin on every call (never cached) so
 * that tests (and roaming profiles) can point `USERPROFILE` / `HOME` elsewhere.
 * @returns {{ stateDir: string, stateFile: string, wallpaperDir: string, wallpaperConfig: string, inventoryIndex: string, fontsetsDir: string }}
 */
function fontStudioHome() {
  const home = os.homedir()
  const stateDir = path.join(home, '.dsh-font-studio')
  const wallpaperDir = path.join(home, '.dsh-wallpaper-engine')
  return {
    stateDir,
    stateFile: path.join(stateDir, 'state.json'),
    wallpaperDir,
    wallpaperConfig: path.join(wallpaperDir, 'config.json'),
    inventoryIndex: path.join(wallpaperDir, 'cache', 'inventory-index.json'),
    fontsetsDir: path.join(wallpaperDir, 'fontsets'),
  }
}

/** Roles accepted in `state.themeColors`, in canonical order. */
export const THEME_COLOR_ROLES = Object.freeze(['primary', 'secondary', 'tertiary', 'caption', 'dimmed'])

/** Monet palette variants accepted in `state.monetVariant`. */
export const MONET_VARIANTS = Object.freeze(['tonal_spot', 'vibrant', 'expressive', 'fidelity', 'neutral', 'monochrome'])

/** Request-body cap for `PUT /font-studio/state` (bytes). */
export const STATE_BODY_LIMIT_BYTES = 64 * 1024

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/

/** @param {unknown} value */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** @param {unknown} value @returns {string | null} lowercase `#rrggbb`, or null when invalid */
function normalizeHexColor(value) {
  if (typeof value !== 'string' || !HEX_COLOR_PATTERN.test(value)) return null
  return value.toLowerCase()
}

/**
 * Fresh default state (a new object on every call).
 * @returns {{ version: 1, themeColors: Record<string, { light: string, dark: string }>, themeDarkSeparate: boolean, textColorFromWallpaper: boolean, monetVariant: string }}
 */
export function createDefaultState() {
  return {
    version: 1,
    themeColors: {},
    themeDarkSeparate: true,
    textColorFromWallpaper: false,
    monetVariant: 'tonal_spot',
  }
}

/**
 * Coerce arbitrary input to the v1 state schema. Unknown roles, invalid hex
 * colours, non-boolean flags and unknown monet variants are dropped/replaced
 * by their defaults; unknown fields are never passed through.
 *
 * A role with only one valid mode keeps that colour for both modes.
 *
 * @param {unknown} raw
 */
export function normalizeState(raw) {
  const source = isPlainObject(raw) ? raw : {}
  const state = createDefaultState()

  const colors = isPlainObject(source.themeColors) ? source.themeColors : {}
  for (const role of THEME_COLOR_ROLES) {
    const entry = colors[role]
    if (!isPlainObject(entry)) continue
    const light = normalizeHexColor(entry.light)
    const dark = normalizeHexColor(entry.dark)
    if (light === null && dark === null) continue
    state.themeColors[role] = {
      light: light !== null ? light : dark,
      dark: dark !== null ? dark : light,
    }
  }

  if (typeof source.themeDarkSeparate === 'boolean') state.themeDarkSeparate = source.themeDarkSeparate
  if (typeof source.textColorFromWallpaper === 'boolean') state.textColorFromWallpaper = source.textColorFromWallpaper
  if (typeof source.monetVariant === 'string' && MONET_VARIANTS.includes(source.monetVariant)) {
    state.monetVariant = source.monetVariant
  }

  return state
}

/**
 * Serialize state writes through one promise chain so concurrent PUTs cannot
 * race on the temp-file/rename pair.
 * @type {Promise<unknown>}
 */
let stateWriteChain = Promise.resolve()

/** @type {number} */
let stateTmpCounter = 0

/**
 * Normalize, then atomically replace `~/.dsh-font-studio/state.json`
 * (write temp file in the same directory → rename). Writes are queued.
 *
 * @param {unknown} next
 * @returns {Promise<ReturnType<typeof createDefaultState>>} the written state
 */
export function writeState(next) {
  const state = normalizeState(next)
  const task = stateWriteChain.then(async () => {
    const paths = fontStudioHome()
    await fs.promises.mkdir(paths.stateDir, { recursive: true })
    stateTmpCounter += 1
    const tmpFile = path.join(
      paths.stateDir,
      '.state.json.' + process.pid + '.' + Date.now().toString(36) + '.' + stateTmpCounter + '.tmp',
    )
    try {
      await fs.promises.writeFile(tmpFile, JSON.stringify(state, null, 2) + '\n', 'utf8')
      await fs.promises.rename(tmpFile, paths.stateFile)
    } catch (error) {
      try {
        await fs.promises.unlink(tmpFile)
      } catch {
        // The temp file was never created (or was already renamed) — nothing to clean.
      }
      throw error
    }
    return state
  })
  // Keep the chain alive after failures so later writes still run.
  stateWriteChain = task.then(() => undefined, () => undefined)
  return task
}

/**
 * Read and parse a JSON file. Returns `undefined` when it is missing or not
 * valid JSON — callers decide what that means.
 * @param {string} file
 * @returns {Promise<unknown>}
 */
async function readJsonFile(file) {
  try {
    const text = await fs.promises.readFile(file, 'utf8')
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
}

/** Same as {@link readJsonFile} but synchronous (wallpaper discovery). */
function readJsonFileSync(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
}

/** Wallpaper-engine font-set ids are file names: keep them to one safe path segment. */
const LEGACY_FONT_SET_ID_PATTERN = /^[A-Za-z0-9._-]+$/

/**
 * Build the initial state from the legacy wallpaper-engine files. Never
 * throws: missing/corrupt files simply contribute nothing.
 * @param {ReturnType<typeof fontStudioHome>} paths
 */
async function readLegacyState(paths) {
  const config = await readJsonFile(paths.wallpaperConfig)
  if (!isPlainObject(config)) return createDefaultState()
  const settings = isPlainObject(config.settings) ? config.settings : {}

  const rawFontSetId = typeof config.fontSetId === 'string'
    ? config.fontSetId
    : (typeof settings.fontSetId === 'string' ? settings.fontSetId : '')
  const fontSetId = LEGACY_FONT_SET_ID_PATTERN.test(rawFontSetId) && rawFontSetId !== '.' && rawFontSetId !== '..'
    ? rawFontSetId
    : 'preset-font'

  const fontSet = await readJsonFile(path.join(paths.fontsetsDir, fontSetId + '.json'))
  const values = isPlainObject(fontSet) && isPlainObject(fontSet.values) ? fontSet.values : {}

  return normalizeState({
    themeColors: values.themeColors,
    themeDarkSeparate: values.themeDarkSeparate,
    textColorFromWallpaper: settings.textColorFromWallpaper,
    monetVariant: settings.monetVariant,
  })
}

/**
 * One-time migration: derive the state from the wallpaper engine's config and
 * font-set files, then persist it best-effort. Even when persisting fails the
 * in-memory value is returned.
 * @param {ReturnType<typeof fontStudioHome>} paths
 */
async function migrateLegacyState(paths) {
  const migrated = await readLegacyState(paths)
  try {
    await writeState(migrated)
  } catch {
    // Read-only profile or an obstructed path: still serve the migrated value.
  }
  return migrated
}

/**
 * Read `~/.dsh-font-studio/state.json`.
 *
 * - missing file → one-time migration from the wallpaper-engine files, then
 *   `state.json` is the single source of truth;
 * - existing but corrupt/unreadable file → fresh default state, the file on
 *   disk is left untouched.
 *
 * @returns {Promise<ReturnType<typeof createDefaultState>>}
 */
export async function readState() {
  const paths = fontStudioHome()
  let text
  try {
    text = await fs.promises.readFile(paths.stateFile, 'utf8')
  } catch (error) {
    const code = error !== null && typeof error === 'object' ? error.code : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') return migrateLegacyState(paths)
    return createDefaultState()
  }
  try {
    return normalizeState(JSON.parse(text.replace(/^\uFEFF/, '')))
  } catch {
    return createDefaultState()
  }
}

// --------------------------------------------------------------- request body

/** @param {string} code */
function bodyError(code) {
  const error = new Error(code)
  error.code = code
  return error
}

/**
 * Collect a request body as bytes with a hard size limit. Works with Node's
 * IncomingMessage (`on('data')`) and with async-iterable request mocks.
 *
 * @param {any} req
 * @param {number} limit
 * @returns {Promise<Buffer>}
 */
function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (req === null || typeof req !== 'object') {
      resolve(Buffer.alloc(0))
      return
    }

    let settled = false
    const chunks = []
    let total = 0

    const onData = (chunk) => {
      if (settled) return
      let buf
      if (Buffer.isBuffer(chunk)) buf = chunk
      else if (chunk instanceof Uint8Array) buf = Buffer.from(chunk)
      else if (typeof chunk === 'string') buf = Buffer.from(chunk, 'utf8')
      else buf = Buffer.from(String(chunk), 'utf8')
      total += buf.length
      if (total > limit) {
        settle(reject, bodyError('PAYLOAD_TOO_LARGE'))
        return
      }
      chunks.push(buf)
    }
    const onEnd = () => settle(resolve, Buffer.concat(chunks))
    const onError = (error) => settle(reject, error instanceof Error ? error : new Error(String(error)))
    const onAborted = () => onError(new Error('request aborted'))

    const cleanup = () => {
      const remove = typeof req.off === 'function' ? req.off.bind(req) : (typeof req.removeListener === 'function' ? req.removeListener.bind(req) : undefined)
      if (remove === undefined) return
      remove('data', onData)
      remove('end', onEnd)
      remove('error', onError)
      remove('aborted', onAborted)
    }
    function settle(fn, value) {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }

    if (typeof req.on === 'function') {
      req.on('data', onData)
      req.on('end', onEnd)
      req.on('error', onError)
      req.on('aborted', onAborted)
      return
    }

    if (typeof req[Symbol.asyncIterator] === 'function') {
      ;(async () => {
        try {
          for await (const chunk of req) {
            if (settled) break
            onData(chunk)
          }
          if (!settled) onEnd()
        } catch (error) {
          onError(error)
        }
      })()
      return
    }

    settle(resolve, Buffer.alloc(0))
  })
}

/**
 * Extract the state payload of a PUT. Accepts, in order:
 *   - an already-parsed `req.body` (object, array, null, string or Buffer);
 *   - a Node request stream / async iterable of UTF-8 JSON.
 *
 * @param {any} req
 * @param {number} limit
 * @returns {Promise<unknown>}
 */
async function readStatePutPayload(req, limit) {
  let rawBody
  const hasParsedBody = req !== null && typeof req === 'object'
    && Object.prototype.hasOwnProperty.call(req, 'body')
    && req.body !== undefined

  if (hasParsedBody) {
    rawBody = req.body
  } else {
    rawBody = await readRequestBody(req, limit)
  }

  if (typeof rawBody === 'string' || rawBody instanceof Uint8Array) {
    const buf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody)
    if (buf.length > limit) throw bodyError('PAYLOAD_TOO_LARGE')
    const text = buf.toString('utf8').replace(/^\uFEFF/, '')
    try {
      return JSON.parse(text)
    } catch {
      throw bodyError('INVALID_JSON')
    }
  }

  // Already-parsed value handed over by an upstream body parser.
  let serialized
  try {
    serialized = JSON.stringify(rawBody)
  } catch {
    serialized = undefined
  }
  if (typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf8') > limit) {
    throw bodyError('PAYLOAD_TOO_LARGE')
  }
  return rawBody
}

/**
 * Build the `/font-studio/state` handler.
 * GET → current state; PUT → replace state with a normalized body.
 * @param {any} ctx
 */
export function createStateHandler(ctx) {
  return async function fontStudioStateHandler(req, res) {
    if (isCrossSiteRequest(req, ctx)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' })
      return
    }
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : ''
    if (method !== 'GET' && method !== 'PUT') {
      res.setHeader?.('Allow', 'GET, PUT')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }

    if (method === 'GET') {
      try {
        const state = await readState()
        sendJson(res, 200, { ok: true, state })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: errorMessage(error) })
      }
      return
    }

    let payload
    try {
      payload = await readStatePutPayload(req, STATE_BODY_LIMIT_BYTES)
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? error.code : undefined
      if (code === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { ok: false, error: 'payload too large' })
        return
      }
      if (code === 'INVALID_JSON') {
        sendJson(res, 400, { ok: false, error: 'invalid json' })
        return
      }
      sendJson(res, 500, { ok: false, error: errorMessage(error) })
      return
    }

    try {
      const state = await writeState(payload)
      sendJson(res, 200, { ok: true, state })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: errorMessage(error) })
    }
  }
}

// ------------------------------------------------------------ wallpaper source

/** Accepted wallpaper image extensions → response Content-Type. */
const WALLPAPER_CONTENT_TYPES = Object.freeze({
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
})

/** @param {string} filePath */
function wallpaperContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase()
  return Object.prototype.hasOwnProperty.call(WALLPAPER_CONTENT_TYPES, ext) ? WALLPAPER_CONTENT_TYPES[ext] : undefined
}

/**
 * Resolve the wallpaper the colour picker should sample, using only the
 * wallpaper engine's own config, inventory index and the image on disk.
 *
 * Always returns an object; `available:false` carries one of the reasons
 * `no-selection` | `not-in-inventory` | `image-missing`.
 *
 * @returns {{ available: true, id: string, title: string, rev: string, imageUrl: string, filePath: string } | { available: false, reason: string, id?: string, title?: string }}
 */
export function resolveWallpaper() {
  const paths = fontStudioHome()
  const config = readJsonFileSync(paths.wallpaperConfig)
  const settings = isPlainObject(config) && isPlainObject(config.settings) ? config.settings : undefined
  const rawId = settings !== undefined ? settings.id : undefined
  if (rawId === undefined || rawId === null || String(rawId) === '') {
    return { available: false, reason: 'no-selection' }
  }
  const id = String(rawId)

  const inventory = readJsonFileSync(paths.inventoryIndex)
  const entries = isPlainObject(inventory) && Array.isArray(inventory.we) ? inventory.we : []
  const item = entries.find((entry) => (
    isPlainObject(entry)
    && entry.id !== undefined
    && entry.id !== null
    && String(entry.id) === id
  ))
  if (item === undefined) return { available: false, reason: 'not-in-inventory' }

  const title = item.title || ''
  for (const candidate of [item.previewAbs, item.fileAbs]) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue
    const filePath = path.isAbsolute(candidate) ? candidate : path.resolve(paths.wallpaperDir, candidate)
    if (wallpaperContentType(filePath) === undefined) continue
    let stat
    try {
      stat = fs.statSync(filePath)
    } catch {
      continue
    }
    if (!stat.isFile()) continue
    return {
      available: true,
      id,
      title,
      rev: Math.round(stat.mtimeMs) + '-' + stat.size,
      imageUrl: WALLPAPER_IMAGE_ROUTE,
      filePath,
    }
  }

  return { available: false, reason: 'image-missing', id, title }
}

/**
 * Build the `/font-studio/wallpaper` handler. Only metadata leaves the host;
 * `filePath` is never included in the response.
 * @param {any} ctx
 */
export function createWallpaperHandler(ctx) {
  return async function fontStudioWallpaperHandler(req, res) {
    if (isCrossSiteRequest(req, ctx)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' })
      return
    }
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : ''
    if (method !== 'GET') {
      res.setHeader?.('Allow', 'GET')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      const info = resolveWallpaper()
      if (info.available) {
        sendJson(res, 200, {
          ok: true,
          available: true,
          id: info.id,
          title: info.title,
          rev: info.rev,
          imageUrl: info.imageUrl,
        })
      } else if (info.id !== undefined) {
        sendJson(res, 200, { ok: true, available: false, reason: info.reason, id: info.id, title: info.title })
      } else {
        sendJson(res, 200, { ok: true, available: false, reason: info.reason })
      }
    } catch (error) {
      sendJson(res, 500, { ok: false, error: errorMessage(error) })
    }
  }
}

/**
 * Build the `/font-studio/wallpaper/image` handler: raw bytes, never
 * trans-coded, with the Content-Type matching the file extension.
 * @param {any} ctx
 */
export function createWallpaperImageHandler(ctx) {
  return async function fontStudioWallpaperImageHandler(req, res) {
    if (isCrossSiteRequest(req, ctx)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' })
      return
    }
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : ''
    if (method !== 'GET') {
      res.setHeader?.('Allow', 'GET')
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }

    let info
    try {
      info = resolveWallpaper()
    } catch (error) {
      sendJson(res, 500, { ok: false, error: errorMessage(error) })
      return
    }
    if (!info.available) {
      sendJson(res, 404, { ok: false, error: 'wallpaper image unavailable', reason: info.reason })
      return
    }

    const contentType = wallpaperContentType(info.filePath)
    if (contentType === undefined) {
      sendJson(res, 404, { ok: false, error: 'wallpaper image unavailable', reason: 'image-missing' })
      return
    }

    let data
    try {
      data = await fs.promises.readFile(info.filePath)
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? error.code : undefined
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        sendJson(res, 404, { ok: false, error: 'wallpaper image unavailable', reason: 'image-missing' })
        return
      }
      sendJson(res, 500, { ok: false, error: errorMessage(error) })
      return
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(data.length),
      'Cache-Control': 'no-store',
    })
    res.end(data)
  }
}

// --------------------------------------------------------------------- plugin

/**
 * Cordis entry point: registers the four exact routes, each in its own
 * effect whose factory returns the web server's disposer.
 * @param {any} ctx
 */
export function apply(ctx) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined || webServer === null) return

  ctx.effect(function () {
    const dispose = webServer.register({
      kind: 'exact',
      path: FONTS_ROUTE,
      handler: createFontsHandler(ctx),
    })
    return dispose
  }, 'font-studio: fonts route')

  ctx.effect(function () {
    const dispose = webServer.register({
      kind: 'exact',
      path: STATE_ROUTE,
      handler: createStateHandler(ctx),
    })
    return dispose
  }, 'font-studio: state route')

  ctx.effect(function () {
    const dispose = webServer.register({
      kind: 'exact',
      path: WALLPAPER_ROUTE,
      handler: createWallpaperHandler(ctx),
    })
    return dispose
  }, 'font-studio: wallpaper route')

  ctx.effect(function () {
    const dispose = webServer.register({
      kind: 'exact',
      path: WALLPAPER_IMAGE_ROUTE,
      handler: createWallpaperImageHandler(ctx),
    })
    return dispose
  }, 'font-studio: wallpaper image route')
}
