/**
 * Ending a forward that this plugin does not own.
 *
 * A tunnel the plugin created is stopped by closing its own channel
 * (`engine.stopTunnel`). A tunnel another process created has no such handle:
 * the only way to end it is to terminate that process, which is a different
 * kind of act — destructive, outside this plugin's ownership, and capable of
 * hitting the wrong thing.
 *
 * The guards below are enforced here rather than in the caller, because the
 * panel and the agent tool are two callers and a rule enforced at one of them
 * is not a rule:
 *
 * 1. **Only a discovered forwarder of that exact port.** The pid must appear in
 *    the current scan as forwarding the port being ended. A pid that is not in
 *    that set is refused, not "killed hopefully".
 * 2. **Re-verified at kill time.** Process ids are recycled and the scan that
 *    produced a row can be minutes old, so the target is re-scanned immediately
 *    before the signal and the kill is abandoned if the pid no longer forwards
 *    that port. That closes the window where the pid now belongs to something
 *    unrelated.
 * 3. **Never this process, never PID 0/1/4.** Terminating the host DSH process
 *    to end a tunnel would be a spectacular own goal; on Windows pid 4 is the
 *    kernel.
 * 4. **A WSL pid is signalled inside its own distro.** WSL keeps a separate
 *    process namespace, so pid 42 there and pid 42 on Windows are unrelated
 *    processes. Signalling the Windows pid would be a textbook wrong-kill, so a
 *    WSL target is verified against the distro's process table and terminated
 *    with `wsl.exe -d <distro> -- kill`.
 *
 * The relay case is deliberately NOT killable. When a port is served by a relay
 * process (`wslrelay`) rather than by the `ssh` that declared it, the tunnel
 * lives in the distro; killing the relay would not end it and would disturb
 * whatever else that relay carries. The panel reports such a row as visible but
 * not endable from here, which is the truth, instead of offering an action that
 * cannot do what it says.
 */

import { execFile } from 'node:child_process'
import type { TunnelOrigin } from '../protocol.ts'
import { resetTunnelScanCache, scanForwarders, type ScannedProcess } from './tunnel-discovery.ts'

/** Why a termination was refused or failed. */
export type KillFailure =
  /** No such process, or it already exited. */
  | 'gone'
  /** The pid is not a discovered forwarder for the requested port. */
  | 'not-a-forwarder'
  /** This plugin's host process, or a system pid. */
  | 'protected'
  /** The row names no process that could be ended (relay socket, declared-only). */
  | 'not-endable'
  /** The OS or the distro refused the signal. */
  | 'denied'

/** The outcome of one termination attempt. */
export interface KillResult {
  pid: number
  localPort: number
  origin: TunnelOrigin
  ok: boolean
  failure?: KillFailure
  /** Human-readable detail for the failure, when there is one. */
  detail?: string
}

/** A termination target, as the panel or the tool names it. */
export interface KillTarget {
  pid: number
  localPort: number
  /** The discovery source, so a WSL process is signalled inside its distro. */
  origin: TunnelOrigin
  /** The distro a WSL target lives in. */
  distro?: string
}

/** Pids that must never be signalled, whatever a caller asks. */
const UNKILLABLE_PIDS = new Set([0, 1, 4])

/**
 * Whether a pid may be signalled at all.
 *
 * @param pid - the process id to test.
 * @returns true when the pid is a plausible user-space process.
 */
export function isKillablePid(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (UNKILLABLE_PIDS.has(pid)) return false
  // Never the process hosting this plugin: killing it ends the whole panel.
  return pid !== process.pid
}

/**
 * Whether a discovered row can be ended from this plugin at all.
 *
 * A relay socket is served by a process that is not the tunnel, and a declared
 * entry has no process. Neither can be ended here, and saying so is more useful
 * than an action that would either fail or break something else.
 * @param origin - the row's discovery source.
 * @returns true when terminating a process is the right way to end it.
 */
export function isEndableOrigin(origin: TunnelOrigin | undefined): boolean {
  return origin === 'windows' || origin === 'posix' || origin === 'wsl'
}

/**
 * Re-scan and decide whether this pid still forwards this port.
 *
 * A fresh scan, cache bypassed, because the whole point is to check the world
 * as it is now rather than as it was when the row was rendered.
 *
 * @param target - the pid, port and source to verify.
 * @returns the matched process, or the reason it could not be verified.
 */
async function verifyTarget(target: KillTarget): Promise<{ ok: true; process: ScannedProcess } | { ok: false; failure: KillFailure; detail: string }> {
  if (!isEndableOrigin(target.origin)) {
    return {
      ok: false,
      failure: 'not-endable',
      detail: `a ${target.origin ?? 'unknown'}-sourced row has no forwarder process this plugin may end`,
    }
  }
  if (!isKillablePid(target.pid)) {
    return { ok: false, failure: 'protected', detail: `pid ${String(target.pid)} is this plugin's host process or a system pid` }
  }
  if (target.origin === 'wsl' && (target.distro === undefined || target.distro === '')) {
    return { ok: false, failure: 'not-endable', detail: 'a WSL target needs its distro name to be verified inside it' }
  }
  resetTunnelScanCache()
  const { processes } = await scanForwarders()
  // Match on the namespace as well as the number: a WSL pid belongs to a
  // different table than a Windows pid, and conflating them is a wrong-kill.
  const match = processes.find(entry => {
    if (entry.pid !== target.pid) return false
    if (target.origin === 'wsl') return entry.origin === 'wsl' && entry.distro === target.distro
    return entry.origin !== 'wsl'
  })
  if (match === undefined) {
    return {
      ok: false,
      failure: 'gone',
      detail: `pid ${String(target.pid)} is no longer a running forwarder (it may have exited, or the pid was reused)`,
    }
  }
  if (!match.forwards.some(forward => forward.localPort === target.localPort)) {
    const ports = match.forwards.map(forward => forward.localPort).join(', ')
    return {
      ok: false,
      failure: 'not-a-forwarder',
      detail: `pid ${String(target.pid)} no longer forwards port ${String(target.localPort)} (it forwards: ${ports === '' ? 'nothing' : ports})`,
    }
  }
  return { ok: true, process: match }
}

/** Run one command, resolving stdout/stderr and whether it succeeded. */
function runCommand(command: string, args: string[], timeout: number): Promise<{ ok: boolean; detail?: string }> {
  return new Promise(resolve => {
    try {
      execFile(command, args, { timeout, windowsHide: true }, error => {
        if (error === null) resolve({ ok: true })
        else resolve({ ok: false, detail: error.message })
      })
    } catch (error) {
      resolve({ ok: false, detail: error instanceof Error ? error.message : String(error) })
    }
  })
}

/**
 * Terminate one forwarder process.
 *
 * @param target - pid, port and discovery source of the forward to end.
 * @returns the outcome; a refusal is reported, never thrown.
 */
export async function terminateForward(target: KillTarget): Promise<KillResult> {
  const base = { pid: target.pid, localPort: target.localPort, origin: target.origin }
  const verified = await verifyTarget(target)
  if (!verified.ok) {
    return { ...base, ok: false, failure: verified.failure, detail: verified.detail }
  }
  if (target.origin === 'wsl') {
    const distro = target.distro as string
    // `--exec` keeps the call out of the login shell, so no profile can swallow
    // the signal or rewrite the pid.
    const killed = await runCommand('wsl.exe', ['-d', distro, '--exec', 'kill', '-TERM', String(target.pid)], 8000)
    return killed.ok ? { ...base, ok: true } : { ...base, ok: false, failure: 'denied', detail: killed.detail }
  }
  try {
    // SIGTERM asks the forwarder to close its channels and exit. On Windows Node
    // maps this to TerminateProcess, the only signal the OS has; either way the
    // listener is released, which is the goal.
    process.kill(target.pid, 'SIGTERM')
    return { ...base, ok: true }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return { ...base, ok: false, failure: 'gone', detail }
    return { ...base, ok: false, failure: 'denied', detail }
  }
}

/**
 * Terminate several forwarders, one verified attempt each.
 *
 * Duplicate targets are collapsed: one process only has to die once, and
 * signalling it twice would report a spurious `gone` failure for the second
 * entry and make a successful batch look partly broken.
 *
 * @param targets - the forwards to end.
 * @returns one outcome per distinct target pid, in the order given.
 */
export async function terminateForwards(targets: KillTarget[]): Promise<KillResult[]> {
  const seen = new Set<string>()
  const results: KillResult[] = []
  for (const target of targets) {
    const key = `${String(target.pid)}@${target.distro ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    results.push(await terminateForward(target))
  }
  return results
}