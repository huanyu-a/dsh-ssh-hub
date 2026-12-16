/**
 * The tunnel tab's pure rules: which forwards are invalid, which can be ended,
 * and whether a poll that changed nothing is reported as a change.
 *
 * Each of these encodes a decision that was wrong once, in a way that looked
 * right: a dead channel read as healthy because the port answered, a relay
 * socket offered as a killable process, and a health change dropped by a diff
 * that only compared routing fields.
 */
import { describe, expect, it } from 'vitest'
import type { TunnelInfo } from '../src/protocol.ts'
import { diffTunnels, endability, endRefusalText, invalidTunnels, isTunnelHealthy } from '../src/client/panel/TunnelsTab.tsx'

/** A minimal row; tests override only the field under test. */
function row(overrides: Partial<TunnelInfo> = {}): TunnelInfo {
  return {
    id: 'ext-1-8080-local',
    alias: 'box',
    localPort: 8080,
    remoteHost: '127.0.0.1',
    remotePort: 80,
    state: 'forwarding',
    startedAt: 0,
    source: 'external',
    origin: 'windows',
    pid: 4242,
    health: 'healthy',
    listening: true,
    killable: true,
    ...overrides,
  }
}

describe('isTunnelHealthy', () => {
  it('accepts a healthy forward', () => {
    expect(isTunnelHealthy(row({ health: 'healthy' }))).toBe(true)
  })

  it('rejects a broken channel even though the port is listening', () => {
    // The exact row the old panel called healthy: live:true, and forwarding
    // nothing.
    expect(isTunnelHealthy(row({ health: 'broken', live: true, listening: true }))).toBe(false)
  })

  it('rejects flapping and no-listener', () => {
    expect(isTunnelHealthy(row({ health: 'flapping' }))).toBe(false)
    expect(isTunnelHealthy(row({ health: 'no-listener', live: false, listening: false }))).toBe(false)
  })

  it('rejects a row that is declared but absent', () => {
    expect(isTunnelHealthy(row({ health: 'no-listener', missing: true, killable: false }))).toBe(false)
  })

  it('does not condemn a forward whose probe could not run', () => {
    // `unknown` is not evidence of a fault. Treating it as invalid would make
    // "end all invalid" a destructive action taken on a guess.
    expect(isTunnelHealthy(row({ health: 'unknown' }))).toBe(true)
    expect(isTunnelHealthy(row({ health: undefined }))).toBe(true)
  })
})

describe('invalidTunnels', () => {
  it('returns only the rows proven not to forward', () => {
    const invalid = invalidTunnels([
      row({ id: 'a', health: 'healthy' }),
      row({ id: 'b', health: 'broken' }),
      row({ id: 'c', health: 'flapping' }),
      row({ id: 'd', health: 'unknown' }),
    ])
    expect(invalid.map(tunnel => tunnel.id)).toEqual(['b', 'c'])
  })

  it('handles null as empty', () => {
    expect(invalidTunnels(null)).toEqual([])
  })
})

describe('endability', () => {
  it('allows a discovered forwarder', () => {
    expect(endability(row({ origin: 'windows', killable: true }))).toBe('endable')
  })

  it('refuses a relay socket, because ending it would not end the tunnel', () => {
    // A WSL forward is served on Windows by a relay that is not the tunnel.
    expect(endability(row({ origin: 'relay', killable: false }))).toBe('relay')
  })

  it('refuses a declared-only entry, which has no process', () => {
    expect(endability(row({ origin: 'declared', missing: true, killable: false }))).toBe('declared')
  })

  it('routes a plugin-owned tunnel to the stop action instead', () => {
    // Owned tunnels are closed through the engine, never by killing a pid.
    expect(endability(row({ source: 'plugin', killable: false }))).toBe('plugin')
  })
})

describe('endRefusalText', () => {
  it('explains a refusal instead of echoing the server diagnostic', () => {
    // The whole point: "gone" is a normal click-on-a-stale-row outcome, and the
    // raw server detail ("process.kill ESRCH") would read as a fault.
    const gone = endRefusalText('gone')
    expect(gone).not.toContain('ESRCH')
    expect(gone).toContain('无需处理')
  })

  it('distinguishes the refusal classes, whose remedies differ', () => {
    const classes = ['gone', 'not-a-forwarder', 'protected', 'not-endable', 'denied'] as const
    const texts = classes.map(name => endRefusalText(name))
    expect(new Set(texts).size).toBe(classes.length)
  })

  it('falls back to a generic sentence for an unknown class', () => {
    expect(endRefusalText('something-new')).toBe(endRefusalText(undefined))
  })
})

describe('diffTunnels', () => {
  it('accepts the first load', () => {
    expect(diffTunnels(null, [row()])).toEqual([row()])
  })

  it('reports no change for an identical poll', () => {
    expect(diffTunnels([row()], [row()])).toBeNull()
  })

  it('reports a change when the health verdict flips', () => {
    // The regression this guards: the diff compared routing fields only, so a
    // tunnel going from healthy to broken kept its old row and the panel showed
    // a stale green badge until something else changed.
    expect(diffTunnels([row({ health: 'healthy' })], [row({ health: 'broken' })])).not.toBeNull()
  })

  it('reports a change when the process behind a port changes', () => {
    // A restarted forwarder has a new pid; the row must follow it or the end
    // action targets a pid that no longer exists.
    expect(diffTunnels([row({ pid: 1 })], [row({ pid: 2 })])).not.toBeNull()
  })

  it('reports a change when a port becomes contended', () => {
    expect(diffTunnels([row()], [row({ contenders: 3 })])).not.toBeNull()
  })

  it('reports a change in the evidence line', () => {
    expect(diffTunnels([row({ healthDetail: '3/3 channel samples held' })], [row({ healthDetail: '0/3 channel samples held' })])).not.toBeNull()
  })
})