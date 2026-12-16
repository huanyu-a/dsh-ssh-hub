/**
 * Reconciliation: turning two independent tables plus the operator's registry
 * into one list of forwards.
 *
 * The rules under test are the ones that decide whether the list can be trusted:
 *
 *   - a port declared by several processes yields one row per process, because
 *     only one of them can serve and the rest are the leftovers to end,
 *   - a port that is open but declared by nobody becomes a relay row rather than
 *     disappearing (the WSL shape from the Windows side), and a relay is never
 *     reported as endable,
 *   - a registry entry with nothing behind it becomes a `missing` row, because a
 *     forward that silently stopped existing otherwise reads as never configured,
 *   - a source that could not be read is reported as failed rather than as empty,
 *   - a port this plugin owns is never listed twice.
 *
 * These run against injected tables rather than the live process table, so they
 * assert the reconciliation itself and stay green on a machine with no ssh.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TunnelInfo } from '../src/protocol.ts'
import type { HealthVerdict } from '../src/engine/tunnel-health.ts'
import {
  discoverExternalTunnels,
  parseForwardSpec,
  parseSshArguments,
  readForwardsConf,
  type DiscoveryScan,
  type ListenerRow,
  type ScannedProcess,
  type SourceReport,
} from '../src/engine/tunnel-discovery.ts'

/** One scanned forwarder, in the shape the scanners produce. */
function forwarder(overrides: Partial<ScannedProcess> & Pick<ScannedProcess, 'pid'>): ScannedProcess {
  return { name: 'ssh', origin: 'windows', destination: 'box', forwards: [], ...overrides }
}

/** One forward on one process. */
function localForward(localPort: number, remoteHost = '127.0.0.1', remotePort = 1): ScannedProcess['forwards'][number] {
  return { kind: 'local', localPort, remoteHost, remotePort }
}

/** The tables one test feeds the reconciliation. */
const state = {
  processes: [] as ScannedProcess[],
  sources: [] as SourceReport[],
  listeners: new Map<number, ListenerRow>(),
  listenerSource: { source: 'listeners', ok: true, count: 0 } as SourceReport,
}

/** Ports the fake prober reports as forwarding. */
const healthyPorts = new Set<number>()

/** A deterministic probe: a port in {@link healthyPorts} holds, anything else drops. */
async function fakeProbe(ports: number[]): Promise<Map<number, HealthVerdict>> {
  const map = new Map<number, HealthVerdict>()
  for (const port of ports) {
    const open = healthyPorts.has(port) ? 3 : 0
    map.set(port, {
      health: open === 3 ? 'healthy' : 'broken',
      evidence: { samples: 3, open, dropped: 3 - open, ms: 1 },
    })
  }
  return map
}

/** Reconcile with the injected tables, which is what every case here asserts. */
function reconcile(
  owned: TunnelInfo[] = [],
  remarks?: Record<string, { name?: string; description?: string }>,
): Promise<{ tunnels: TunnelInfo[]; sources: SourceReport[] }> {
  const scan: DiscoveryScan = {
    processes: state.processes,
    sources: state.sources,
    listeners: state.listeners,
    listenerSource: state.listenerSource,
  }
  return discoverExternalTunnels(owned, remarks, { confPath, scan, probe: fakeProbe })
}

let dir = ''
let confPath = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-tunnel-disc-'))
  confPath = join(dir, 'forwards.conf')
  state.processes = []
  state.sources = [{ source: 'windows-processes', ok: true, count: 0 }]
  state.listeners = new Map()
  state.listenerSource = { source: 'listeners', ok: true, count: 0 }
  healthyPorts.clear()
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** Write the registry the reconciliation reads. */
function writeConf(text: string): void {
  writeFileSync(confPath, text, 'utf8')
}

describe('parseForwardSpec', () => {
  it('parses a plain local forward', () => {
    expect(parseForwardSpec('local', '8080:localhost:80')).toEqual({
      kind: 'local', localPort: 8080, remoteHost: 'localhost', remotePort: 80,
    })
  })

  it('parses a bind address', () => {
    expect(parseForwardSpec('local', '0.0.0.0:7863:127.0.0.1:7863')).toEqual({
      kind: 'local', localPort: 7863, bindHost: '0.0.0.0', remoteHost: '127.0.0.1', remotePort: 7863,
    })
  })

  it('parses a bracketed IPv6 bind address', () => {
    expect(parseForwardSpec('local', '[::1]:9000:host:443')).toEqual({
      kind: 'local', localPort: 9000, bindHost: '::1', remoteHost: 'host', remotePort: 443,
    })
  })

  it('parses a dynamic forward', () => {
    expect(parseForwardSpec('dynamic', '1080')).toEqual({ kind: 'dynamic', localPort: 1080 })
    expect(parseForwardSpec('dynamic', '127.0.0.1:1080')).toEqual({
      kind: 'dynamic', localPort: 1080, bindHost: '127.0.0.1',
    })
  })

  it('rejects a spec it cannot understand instead of guessing', () => {
    expect(parseForwardSpec('local', '8080')).toBeUndefined()
    expect(parseForwardSpec('local', 'nope:localhost:80')).toBeUndefined()
    expect(parseForwardSpec('local', '8080:localhost:99999')).toBeUndefined()
    expect(parseForwardSpec('dynamic', '')).toBeUndefined()
  })
})

describe('parseSshArguments', () => {
  it('accepts separate and glued forward flags', () => {
    const separate = parseSshArguments(['ssh', '-N', '-L', '8080:localhost:80', 'box'])
    expect(separate.destination).toBe('box')
    expect(separate.forwards).toHaveLength(1)
    const glued = parseSshArguments(['ssh', '-N', '-L8080:localhost:80', 'box'])
    expect(glued.forwards).toHaveLength(1)
  })

  it('does not mistake an option value for the destination', () => {
    // `-o ServerAliveInterval=30` takes a value; treating it as the destination
    // labels every row with "ServerAliveInterval=30".
    const parsed = parseSshArguments(['ssh', '-o', 'ServerAliveInterval=30', '-i', '/key', 'realbox'])
    expect(parsed.destination).toBe('realbox')
  })

  it('collects several forwards from one command line', () => {
    const parsed = parseSshArguments(['ssh', '-N', '-L', '1:a:1', '-L', '2:b:2', '-R', '3:c:3', 'box'])
    expect(parsed.forwards.map(forward => forward.localPort)).toEqual([1, 2, 3])
    expect(parsed.forwards[2]?.kind).toBe('remote')
  })
})

describe('readForwardsConf', () => {
  it('reads name, port and description', () => {
    writeConf('workbuddy-api 7863 127.0.0.1:7863 panel backend\n')
    expect(readForwardsConf(confPath).get(7863)).toEqual({
      name: 'workbuddy-api', localPort: 7863, remoteTarget: '127.0.0.1:7863', description: 'panel backend',
    })
  })

  it('skips comments and blank lines', () => {
    writeConf('# a comment\n\nworkbuddy-api 7863 127.0.0.1:7863\n')
    expect([...readForwardsConf(confPath).keys()]).toEqual([7863])
  })

  it('returns nothing for a missing file instead of throwing', () => {
    expect(readForwardsConf(join(dir, 'nope.conf')).size).toBe(0)
  })
})

/** The plugin's own tunnel, used to prove ownership filtering. */
const owned: TunnelInfo = {
  id: 'own-1', alias: 'box', localPort: 9000, remoteHost: '127.0.0.1', remotePort: 80,
  state: 'forwarding', startedAt: 0, source: 'plugin',
}

describe('reconciliation', () => {
  it('lists one row per process when several processes claim one port', async () => {
    // The real case: three leftover ssh processes each declaring the same four
    // ports. Collapsing them per port would hide two thirds of the garbage and
    // leave the batch action unable to finish.
    state.processes = [
      forwarder({ pid: 10, origin: 'windows', destination: 'box', forwards: [localForward(5000, 'a', 1)] }),
      forwarder({ pid: 11, origin: 'windows', destination: 'box', forwards: [localForward(5000, 'a', 1)] }),
      forwarder({ pid: 12, origin: 'windows', destination: 'box', forwards: [localForward(5000, 'a', 1)] }),
    ]
    const result = await reconcile()
    expect(result.tunnels.map(tunnel => tunnel.pid).sort()).toEqual([10, 11, 12])
    // Every row names the contention, or the operator ends one and the port is
    // still served by the leftovers.
    expect(result.tunnels.every(tunnel => tunnel.contenders === 3)).toBe(true)
  })

  it('de-duplicates one process declaring the same port twice', async () => {
    state.processes = [
      forwarder({ pid: 10, origin: 'windows', destination: 'box', forwards: [
        localForward(5000, 'a', 1),
        localForward(5000, 'a', 1),
      ] }),
    ]
    const result = await reconcile()
    expect(result.tunnels).toHaveLength(1)
  })

  it('reports the health verdict per row', async () => {
    healthyPorts.add(5000)
    state.processes = [
      forwarder({ pid: 10, origin: 'windows', destination: 'box', forwards: [localForward(5000, 'a', 1)] }),
      forwarder({ pid: 11, origin: 'windows', destination: 'box', forwards: [localForward(5001, 'a', 1)] }),
    ]
    const result = await reconcile()
    const byPort = new Map(result.tunnels.map(tunnel => [tunnel.localPort, tunnel]))
    expect(byPort.get(5000)?.health).toBe('healthy')
    expect(byPort.get(5001)?.health).toBe('broken')
    // `killable` is what makes the end action appear; both are real forwarders.
    expect(byPort.get(5000)?.killable).toBe(true)
    expect(byPort.get(5001)?.killable).toBe(true)
  })

  it('never lists a port this plugin owns', async () => {
    state.processes = [
      forwarder({ pid: 10, origin: 'windows', destination: 'box', forwards: [localForward(9000, 'a', 1)] }),
    ]
    state.listeners.set(9000, { port: 9000, pid: 10, wildcard: false })
    const result = await reconcile([owned])
    expect(result.tunnels).toHaveLength(0)
  })

  it('reports an open port with no declaring process as a relay, not endable', async () => {
    // What a WSL forward looks like from Windows: the socket is owned by a relay
    // process the command-line scan cannot attribute to any -L.
    writeConf('wsl-thing 6000 127.0.0.1:6000\n')
    state.listeners.set(6000, { port: 6000, pid: 777, name: 'wslrelay', wildcard: false })
    const result = await reconcile()
    expect(result.tunnels).toHaveLength(1)
    const [tunnel] = result.tunnels
    expect(tunnel?.origin).toBe('relay')
    // Ending the relay would not close the tunnel, so the row must not offer it.
    expect(tunnel?.killable).toBe(false)
    expect(tunnel?.name).toBe('wsl-thing')
  })

  it('does not treat every listener on the machine as a tunnel', async () => {
    // 72 listeners exist on the development machine; only the declared ones are
    // candidates. Without this, the tab becomes a copy of netstat.
    state.listeners.set(445, { port: 445, pid: 4, name: 'System', wildcard: true })
    const result = await reconcile()
    expect(result.tunnels).toHaveLength(0)
  })

  it('reports a declared forward that nothing backs as missing, not endable', async () => {
    writeConf('gone-service 7000 127.0.0.1:7000\n')
    const result = await reconcile()
    expect(result.tunnels).toHaveLength(1)
    const [tunnel] = result.tunnels
    expect(tunnel?.missing).toBe(true)
    expect(tunnel?.health).toBe('no-listener')
    expect(tunnel?.killable).toBe(false)
    expect(tunnel?.origin).toBe('declared')
  })

  it('prefers a process-backed row over a declared-only one for the same port', async () => {
    writeConf('real-service 7000 127.0.0.1:7000\n')
    healthyPorts.add(7000)
    state.processes = [
      forwarder({ pid: 10, origin: 'windows', destination: 'box', forwards: [localForward(7000, '127.0.0.1', 7000)] }),
    ]
    state.listeners.set(7000, { port: 7000, pid: 10, wildcard: false })
    const result = await reconcile()
    expect(result.tunnels).toHaveLength(1)
    // Exactly one row, and it is the process-backed one — not a second
    // "declared but absent" row for the same port.
    expect(result.tunnels[0]?.missing).toBe(false)
    expect(result.tunnels[0]?.origin).toBe('windows')
  })

  it('carries a failed source through instead of reporting it as empty', async () => {
    // "WSL unreadable" and "no WSL tunnels" are different answers.
    state.sources = [
      { source: 'windows-processes', ok: true, count: 0 },
      { source: 'wsl:Ubuntu', ok: false, count: 0, detail: 'spawn EPERM' },
    ]
    const result = await reconcile()
    const failed = result.sources.filter(source => !source.ok)
    expect(failed).toHaveLength(1)
    expect(failed[0]?.source).toBe('wsl:Ubuntu')
    expect(failed[0]?.detail).toBe('spawn EPERM')
  })

  it('includes the listener source in the report', async () => {
    const result = await reconcile()
    expect(result.sources.some(source => source.source === 'listeners')).toBe(true)
  })

  it('labels a WSL-sourced row with its distro', async () => {
    state.processes = [
      forwarder({ pid: 42, origin: 'wsl', distro: 'Ubuntu',  destination: 'box', forwards: [localForward(5000, 'a', 1)] }),
    ]
    const result = await reconcile()
    expect(result.tunnels[0]?.origin).toBe('wsl')
    expect(result.tunnels[0]?.distro).toBe('Ubuntu')
    // A WSL forwarder is endable — inside its distro, which the terminate module
    // enforces by matching the pid against that distro's table.
    expect(result.tunnels[0]?.killable).toBe(true)
  })

  it('applies a stored remark over the registry name', async () => {
    writeConf('from-conf 5000 127.0.0.1:5000 conf description\n')
    state.processes = [
      forwarder({ pid: 10, origin: 'windows', destination: 'box', forwards: [localForward(5000, '127.0.0.1', 5000)] }),
    ]
    const result = await reconcile([], { '5000': { name: 'typed-by-me' } })
    expect(result.tunnels[0]?.name).toBe('typed-by-me')
    expect(result.tunnels[0]?.customRemark).toBe(true)
  })

  it('sorts by port then pid so a poll does not reshuffle rows', async () => {
    state.processes = [
      forwarder({ pid: 30, origin: 'windows', destination: 'c', forwards: [localForward(8000, 'a', 1)] }),
      forwarder({ pid: 20, origin: 'windows', destination: 'b', forwards: [localForward(7000, 'a', 1)] }),
      forwarder({ pid: 10, origin: 'windows', destination: 'a', forwards: [localForward(8000, 'a', 1)] }),
    ]
    const result = await reconcile()
    expect(result.tunnels.map(tunnel => `${String(tunnel.localPort)}:${String(tunnel.pid)}`))
      .toEqual(['7000:20', '8000:10', '8000:30'])
  })

  it('skips remote-only forwards, which listen on the far side', async () => {
    state.processes = [
      forwarder({ pid: 10, origin: 'windows', destination: 'box', forwards: [{ kind: 'remote', localPort: 5000, remoteHost: 'a', remotePort: 1 }] }),
    ]
    const result = await reconcile()
    expect(result.tunnels).toHaveLength(0)
  })
})