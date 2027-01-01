/**
 * Tests for the shared theme stylesheet loader used by verify-contrast.mjs and
 * audit-text-contrast.mjs. Verifies cross-platform archive candidates, asar
 * extraction, and the DSH_APP_ASAR / DSH_THEME_CSS overrides without touching
 * any real installation.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultArchiveCandidates, extractFromAsar, readThemeStylesheet } from '../scripts/theme-sheet.mjs'

/** Build a minimal valid Electron asar archive from virtual path -> text entries. */
function buildAsar(entries: Record<string, string>): Buffer {
  const root: { files: Record<string, any> } = { files: {} }
  const buffers: Buffer[] = []
  let offset = 0
  for (const [relPath, text] of Object.entries(entries)) {
    const parts = relPath.split('/')
    let node = root
    for (const part of parts.slice(0, -1)) {
      node.files[part] ??= { files: {} }
      node = node.files[part]
    }
    const data = Buffer.from(text, 'utf8')
    node.files[parts[parts.length - 1]!] = { size: data.length, offset: String(offset) }
    buffers.push(data)
    offset += data.length
  }
  const json = Buffer.from(JSON.stringify(root), 'utf8')
  const paddedJsonLen = (json.length + 3) & ~3
  const header = Buffer.alloc(16 + paddedJsonLen)
  header.writeUInt32LE(4, 0)
  header.writeUInt32LE(8 + paddedJsonLen, 4) // outer pickle payload size
  header.writeUInt32LE(4 + paddedJsonLen, 8) // inner pickle payload size
  header.writeUInt32LE(json.length, 12) // JSON string byte length
  json.copy(header, 16)
  return Buffer.concat([header, ...buffers])
}

const THEME_ENTRY = 'dsh/node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles/design-platform.css'
const MARKER_CSS = 'body { --dsw-marker: rgb(12, 34, 56); }'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const base = join(process.cwd(), 'node_modules/.cache')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, 'theme-sheet-test-'))
  tempDirs.push(dir)
  return dir
}

describe('theme stylesheet loader for contrast scripts', () => {
  it('includes macOS, Windows (from LOCALAPPDATA) and Linux app.asar candidates', () => {
    const paths = defaultArchiveCandidates({ LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' })
    expect(paths).toContain('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar')
    expect(paths).toContain(join('C:\\Users\\test\\AppData\\Local', 'Programs/DeepSeek Harness/resources/app.asar'))
    expect(paths.some(p => p.startsWith('/opt/'))).toBe(true)
    expect(defaultArchiveCandidates({})[0]).toBe('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar')
    // DSH_APP_ASAR override comes first.
    const withOverride = defaultArchiveCandidates({ DSH_APP_ASAR: '/custom/app.asar' })
    expect(withOverride[0]).toBe('/custom/app.asar')
  })

  it('extracts design-platform.css from an asar archive regardless of nesting prefix', () => {
    const dir = tempDir()
    const asarPath = join(dir, 'app.asar')
    writeFileSync(asarPath, buildAsar({
      'node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles/design-platform.css': MARKER_CSS,
      'other.txt': 'ignore me',
    }))
    expect(extractFromAsar(asarPath)).toBe(MARKER_CSS)
    expect(readThemeStylesheet({ env: {}, candidates: ['/missing/app.asar', asarPath] })).toEqual({
      css: MARKER_CSS,
      source: asarPath,
    })
  })

  it('honors DSH_APP_ASAR and DSH_THEME_CSS overrides and returns undefined when nothing exists', () => {
    const dir = tempDir()
    const asarPath = join(dir, 'custom-app.asar')
    const cssPath = join(dir, 'design-platform.css')
    writeFileSync(asarPath, buildAsar({ [THEME_ENTRY]: MARKER_CSS }))
    writeFileSync(cssPath, 'body { --dsw-direct: rgb(1, 2, 3); }')

    expect(readThemeStylesheet({ env: { DSH_APP_ASAR: asarPath }, candidates: [] })).toEqual({
      css: MARKER_CSS,
      source: asarPath,
    })
    expect(readThemeStylesheet({ env: { DSH_THEME_CSS: cssPath, DSH_APP_ASAR: asarPath }, candidates: [] })).toEqual({
      css: 'body { --dsw-direct: rgb(1, 2, 3); }',
      source: cssPath,
    })
    expect(readThemeStylesheet({ env: {}, candidates: [] })).toBeUndefined()
    expect(readThemeStylesheet({ env: { DSH_APP_ASAR: join(dir, 'does-not-exist.asar') }, candidates: [] })).toBeUndefined()
  })
})
