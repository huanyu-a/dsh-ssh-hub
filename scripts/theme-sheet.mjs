/**
 * Shared loader for the installed DSH theme stylesheet (`design-platform.css`).
 *
 * Both contrast audits measure the theme the operator actually runs, which
 * ships inside Electron's `app.asar`. Candidates cover Windows (per-user
 * install), macOS (`/Applications` and `~/Applications`) and common Linux
 * package layouts. Two env overrides exist for custom locations or CI:
 *   - `DSH_APP_ASAR`: path to a specific Electron `app.asar` archive.
 *   - `DSH_THEME_CSS`: path to an already-extracted `design-platform.css` file.
 *
 * Returns `{ css, source }` or `undefined` when nothing readable is found; the
 * callers treat `undefined` as "could not verify" (exit 2), never as a pass.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Default Electron archive candidates, most explicit locations first. */
export function defaultArchiveCandidates(env = process.env) {
  return [
    ...(env.DSH_APP_ASAR ? [env.DSH_APP_ASAR] : []),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs/DeepSeek Harness/resources/app.asar')] : []),
    // macOS: system-wide and per-user Applications.
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar',
    join(homedir(), 'Applications/DeepSeek Harness.app/Contents/Resources/app.asar'),
    // Linux: AppImage extraction / deb / rpm install roots.
    '/opt/DeepSeek Harness/resources/app.asar',
    '/opt/deepseek-harness/resources/app.asar',
    '/usr/lib/deepseek-harness/resources/app.asar',
  ]
}

/** Pull `design-platform.css` out of one Electron asar archive. */
export function extractFromAsar(path) {
  let fd
  try {
    fd = openSync(path, 'r')
    const pre = Buffer.alloc(16)
    readSync(fd, pre, 0, 16, 0)
    const headerSize = pre.readUInt32LE(4)
    const jsonLen = pre.readUInt32LE(12)
    const json = Buffer.alloc(jsonLen)
    readSync(fd, json, 0, jsonLen, 16)
    const head = JSON.parse(json.toString('utf8'))
    const dataStart = 8 + headerSize
    const files = []
    ;(function walk(node, prefix) {
      for (const [name, value] of Object.entries(node.files ?? {})) {
        const full = `${prefix}/${name}`
        if (value.files !== undefined) walk(value, full)
        // Unpacked entries live outside the archive and carry no offset.
        else if (value.offset !== undefined) files.push({ path: full, size: value.size, offset: Number(value.offset) })
      }
    })(head, '')
    const target = files.find(file => file.path.endsWith('dsh-client-ui-theme/src/styles/design-platform.css'))
    if (target === undefined) return undefined
    const buf = Buffer.alloc(target.size)
    readSync(fd, buf, 0, target.size, dataStart + target.offset)
    return buf.toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Read the theme stylesheet, returning its text and where it came from.
 *
 * @param options.env - environment to read overrides from (default process.env).
 * @param options.candidates - archive candidates (defaults to platform list).
 */
export function readThemeStylesheet(options = {}) {
  const env = options.env ?? process.env
  // Explicit env override always wins, even when `candidates` is supplied.
  const candidates = [...new Set([
    ...(env.DSH_APP_ASAR ? [env.DSH_APP_ASAR] : []),
    ...(options.candidates ?? defaultArchiveCandidates(env)),
  ])]

  if (env.DSH_THEME_CSS && existsSync(env.DSH_THEME_CSS)) {
    try {
      return { css: readFileSync(env.DSH_THEME_CSS, 'utf8'), source: env.DSH_THEME_CSS }
    } catch { /* fall through to archives */ }
  }

  for (const asar of candidates) {
    if (!asar || !existsSync(asar)) continue
    const css = extractFromAsar(asar)
    if (css !== undefined) return { css, source: asar }
  }
  return undefined
}
