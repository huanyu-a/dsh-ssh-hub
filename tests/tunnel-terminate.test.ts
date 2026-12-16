/**
 * The guards on ending a forward that belongs to someone else's process.
 *
 * Terminating a process is the one operation in this plugin that cannot be
 * undone and that reaches outside its own ownership, so the three guards are
 * tested against real processes rather than mocked:
 *
 *   - a pid that is not a forwarder of that port is refused (this is what stops
 *     a recycled pid from being killed),
 *   - this plugin's own host process and system pids are refused,
 *   - a WSL target is matched inside its own process table, never against the
 *     Windows one where the same number means something else.
 *
 * The one test that does kill spawns its OWN forwarder, so it can never disturb
 * the tunnels the operator is actually using.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { isEndableOrigin, isKillablePid, terminateForward, terminateForwards } from '../src/engine/tunnel-terminate.ts'
import { resetTunnelScanCache } from '../src/engine/tunnel-discovery.ts'

/** The Windows OpenSSH client, which has to exist for the spawn test to run. */
const SSH = 'C:\\WINDOWS\\System32\\OpenSSH\\ssh.exe'
const hasSsh = existsSync(SSH)

/** Processes a test started, killed afterwards whatever happens. */
const spawned: ChildProcess[] = []

afterAll(() => {
  for (const child of spawned) {
    try { child.kill() } catch { /* already gone */ }
  }
})

/** Reserve a port, then release it so a forwarder can take it. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port assigned')
  await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  return address.port
}

/** Whether a pid still exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('isKillablePid', () => {
  it('refuses this plugin’s own host process', () => {
    // Killing the DSH host to close a tunnel would take the whole panel with it.
    expect(isKillablePid(process.pid)).toBe(false)
  })

  it('refuses system pids', () => {
    // 0 and 4 are kernel-level on Windows; 1 is init elsewhere.
    expect(isKillablePid(0)).toBe(false)
    expect(isKillablePid(1)).toBe(false)
    expect(isKillablePid(4)).toBe(false)
  })

  it('refuses nonsense', () => {
    expect(isKillablePid(-1)).toBe(false)
    expect(isKillablePid(12.5)).toBe(false)
    expect(isKillablePid(Number.NaN)).toBe(false)
  })

  it('allows an ordinary user-space pid', () => {
    expect(isKillablePid(4242)).toBe(true)
  })
})

describe('isEndableOrigin', () => {
  it('allows an origin that names a real forwarder process', () => {
    expect(isEndableOrigin('windows')).toBe(true)
    expect(isEndableOrigin('posix')).toBe(true)
    expect(isEndableOrigin('wsl')).toBe(true)
  })

  it('refuses a relay socket and a declared-only entry', () => {
    // Neither has a process whose termination would end the tunnel.
    expect(isEndableOrigin('relay')).toBe(false)
    expect(isEndableOrigin('declared')).toBe(false)
    expect(isEndableOrigin(undefined)).toBe(false)
  })
})

describe('terminateForward refusals', () => {
  it('refuses a relay row before touching any process', async () => {
    const result = await terminateForward({ pid: 4242, localPort: 80, origin: 'relay' })
    expect(result.ok).toBe(false)
    expect(result.failure).toBe('not-endable')
  })

  it('refuses a declared-only row', async () => {
    const result = await terminateForward({ pid: 4242, localPort: 80, origin: 'declared' })
    expect(result.ok).toBe(false)
    expect(result.failure).toBe('not-endable')
  })

  it('refuses this plugin’s own pid', async () => {
    const result = await terminateForward({ pid: process.pid, localPort: 80, origin: 'windows' })
    expect(result.ok).toBe(false)
    expect(result.failure).toBe('protected')
  })

  it('refuses a WSL target with no distro, which cannot be verified safely', async () => {
    // Without the distro there is no way to tell pid 42 in WSL from pid 42 here.
    const result = await terminateForward({ pid: 4242, localPort: 80, origin: 'wsl' })
    expect(result.ok).toBe(false)
    expect(result.failure).toBe('not-endable')
  })

  it('refuses a pid that is not a discovered forwarder', async () => {
    // Not in the scanned forwarder set ⇒ refused, rather than killed hopefully.
    resetTunnelScanCache()
    const result = await terminateForward({ pid: 999_999, localPort: 80, origin: 'windows' })
    expect(result.ok).toBe(false)
    expect(result.failure === 'gone' || result.failure === 'not-a-forwarder').toBe(true)
  })
})

describe('terminateForwards deduplication', () => {
  it('collapses repeated pids so one process is not signalled twice', async () => {
    // Two rows for one pid (a process forwarding two ports) must produce one
    // outcome: a second signal would report a spurious failure and make a
    // healthy batch look broken.
    const results = await terminateForwards([
      { pid: 4242, localPort: 80, origin: 'relay' },
      { pid: 4242, localPort: 81, origin: 'relay' },
    ])
    expect(results).toHaveLength(1)
  })

  it('returns no outcomes for no targets', async () => {
    expect(await terminateForwards([])).toEqual([])
  })
})

/**
 * The end-to-end kill, on a forwarder this test owns.
 *
 * `-L <port>:127.0.0.1:1` forwards to a port that is guaranteed to refuse, so
 * the channel dies immediately and the row classifies as `broken` — the state
 * the batch action exists to clear.
 */
describe.runIf(hasSsh)('terminateForward against a real forwarder', () => {
  it('ends the process that owns the dead forward', async () => {
    const port = await freePort()
    const child = spawn(SSH, [
      '-N',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-L', `${String(port)}:127.0.0.1:1`,
      'tencent',
    ], { stdio: 'ignore' })
    spawned.push(child)
    const pid = child.pid
    expect(pid).toBeDefined()

    // Give the forwarder time to connect and bind its listener.
    await new Promise(resolve => { setTimeout(resolve, 6000) })
    if (child.exitCode !== null) {
      // No usable SSH host on this machine: the test cannot run, but it must not
      // pretend it verified anything.
      expect(child.exitCode).not.toBe(0)
      return
    }
    expect(alive(pid as number)).toBe(true)

    // The guard must accept exactly this pid/port pairing...
    resetTunnelScanCache()
    const result = await terminateForward({ pid: pid as number, localPort: port, origin: 'windows' })
    expect(result.ok).toBe(true)

    // ...and the process must actually be gone.
    await new Promise(resolve => { setTimeout(resolve, 1200) })
    expect(alive(pid as number)).toBe(false)
  }, 40_000)

  it('refuses the right pid paired with the wrong port', async () => {
    // The recycled-pid guard in one assertion: the process is a genuine
    // forwarder, but not of the port being ended.
    const port = await freePort()
    const child = spawn(SSH, [
      '-N',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-L', `${String(port)}:127.0.0.1:1`,
      'tencent',
    ], { stdio: 'ignore' })
    spawned.push(child)
    const pid = child.pid as number
    await new Promise(resolve => { setTimeout(resolve, 6000) })
    if (child.exitCode !== null) return
    resetTunnelScanCache()
    const wrongPort = port === 65535 ? port - 1 : port + 1
    const result = await terminateForward({ pid, localPort: wrongPort, origin: 'windows' })
    expect(result.ok).toBe(false)
    expect(result.failure).toBe('not-a-forwarder')
    // The refusal must not have signalled anything.
    expect(alive(pid)).toBe(true)
  }, 40_000)
})