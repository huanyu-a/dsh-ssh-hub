/**
 * Discovery of port forwards that already exist on this machine.
 *
 * The plugin can only list the tunnels it created itself, because they live in
 * process memory. An operator's real fleet usually also has forwards started by
 * hand (`ssh -N -L 8080:localhost:80 host`), by another tool, or from inside a
 * WSL distro, and those were invisible in the tunnels tab even while they were
 * serving traffic.
 *
 * Listing the process table alone is not enough, and that gap cost real time:
 * a WSL forward listens on the Windows side through a relay process (`wslrelay`,
 * `wslhost`) whose command line says nothing about ports, so scanning `ssh.exe`
 * arguments finds nothing while the port is plainly served. So this module reads
 * TWO independent tables and reconciles them:
 *
 *   1. the forwarder processes (Windows `ssh.exe`, POSIX `ssh`, and — best
 *      effort — one `ps` per WSL distro), which say WHAT was declared and by
 *      whom, and
 *   2. the listening socket table, which says WHAT IS ACTUALLY OPEN and which
 *      process owns it, whatever that process is.
 *
 * A port that is open but whose owner is not a recognisable forwarder is
 * reported as a `relay` row rather than dropped: that is exactly the shape a
 * WSL tunnel has from the Windows side, and hiding it is how a working tunnel
 * reads as "nothing here".
 *
 * `~/.ssh/forwards.conf` is the operator's own registry of what SHOULD exist.
 * Its entries are reconciled too: a declared port with no process and no
 * listener becomes a `missing` row. Reporting the absence is the point — a
 * forward that silently stopped existing otherwise looks like a forward that
 * was never configured.
 *
 * Everything here is best-effort, and says so. Each source reports whether it
 * could be read at all ({@link SourceReport}), because "the WSL scan failed"
 * and "there are no WSL tunnels" are different answers, and a diagnostic aid
 * that paints the second when it means the first is worse than no aid.
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { TunnelHealth, TunnelInfo } from '../protocol.ts'
import { probeHealthMany, type HealthVerdict } from './tunnel-health.ts'

/** How long a process scan is reused. The tab polls every 5s; spawning a
 * process enumeration that often is wasteful and briefly spikes CPU. */
const SCAN_TTL_MS = 6000

/** A WSL enumeration spawns one interpreter per distro; reuse it far longer. */
const WSL_TTL_MS = 60_000

/** How long a failed WSL probe is remembered, so a broken `wsl.exe` is not
 * retried on every poll and does not stall the tab each time. */
const WSL_FAILURE_TTL_MS = 30_000

/** Hard ceiling for one process-enumeration command. */
const SCAN_TIMEOUT_MS = 4500

/** Hard ceiling for one WSL command (distro list or per-distro ps). */
const WSL_TIMEOUT_MS = 5000

/** One forward extracted from a forwarder command line. */
export interface ParsedForward {
  kind: 'local' | 'remote' | 'dynamic'
  /** The port that listens on THIS machine (the local side of -L and -D). */
  localPort: number
  /** Bind address for the local listener, when given. */
  bindHost?: string
  remoteHost?: string
  remotePort?: number
}

/** Where a forward was found. */
export type ForwardOrigin =
  /** A forwarder process on this OS (ssh.exe / ssh). */
  | 'windows'
  | 'posix'
  /** A forwarder process inside a WSL distro. */
  | 'wsl'
  /**
   * An open port whose owning process is not a recognisable forwarder — the
   * shape a WSL forward has on the Windows side (`wslrelay`/`wslhost` owns the
   * socket, the `ssh` that declared it lives in the distro).
   */
  | 'relay'
  /** Declared in ~/.ssh/forwards.conf with nothing running for it. */
  | 'declared'

/** One ssh process and the forwards its command line declares. */
export interface ScannedProcess {
  pid: number
  /** Executable name, for the panel's owner line. */
  name: string
  origin: ForwardOrigin
  /** The WSL distro this process lives in, when the scan came from one. */
  distro?: string
  /** Destination alias/host: the last bare argument (OpenSSH's destination). */
  destination: string
  forwards: ParsedForward[]
}

/** What one discovery source could and could not tell us. */
export interface SourceReport {
  /** Which table was read ('windows-processes', 'wsl:Ubuntu', 'listeners', ...). */
  source: string
  /** Whether the read succeeded. False means "unknown", never "empty". */
  ok: boolean
  /** Rows contributed. Meaningful only when ok. */
  count: number
  /** Why the read failed, when it did. */
  detail?: string
}

/** One listening socket and the process that owns it. */
export interface ListenerRow {
  /** The port listening on loopback or on every interface. */
  port: number
  /** Owning process id, when the OS would tell us. */
  pid?: number
  /** Owning process name, when the OS would tell us. */
  name?: string
  /** True when the socket is bound to a non-loopback address. */
  wildcard: boolean
}

/** Everything one reconciliation pass learned. */
export interface DiscoveryResult {
  /** External forwards, with provenance, listening state and health. */
  tunnels: TunnelInfo[]
  /** Per-source read status, so the panel can distinguish "none" from "unknown". */
  sources: SourceReport[]
}

/** Cached process scan so the 5s poll does not fork a process every tick. */
let scanCache: { at: number; value: { processes: ScannedProcess[]; sources: SourceReport[] } } | undefined

/** Cached listener table. */
let listenerCache: { at: number; value: { listeners: Map<number, ListenerRow>; source: SourceReport } } | undefined

/** Cached WSL enumeration (successes are kept longer than failures). */
let wslCache: { at: number; ok: boolean; value: { processes: ScannedProcess[]; sources: SourceReport[] } } | undefined

/**
 * Split an ssh command line into arguments, tolerating both quoting styles a
 * Windows process table can contain.
 * @param commandLine - the raw command line.
 * @returns the argument list (options keep their leading dash).
 */
export function splitCommandLine(commandLine: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let started = false
  for (const char of commandLine) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (char === ' ' || char === '\t') {
      if (started || current !== '') {
        args.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (started || current !== '') args.push(current)
  return args
}

/**
 * Parse one `-L` / `-R` / `-D` specification.
 *
 * `-L` accepts `[bind_address:]port:host:hostport`; the bind part may itself be
 * an IPv6 literal in brackets. `-D` accepts `[bind_address:]port`. `-R` mirrors
 * `-L` but listens on the remote side, so it never owns a local port.
 * @param kind - which option produced the spec.
 * @param spec - the raw value after the option.
 * @returns the parsed forward, or undefined when the spec is not understood.
 */
export function parseForwardSpec(kind: 'local' | 'remote' | 'dynamic', spec: string): ParsedForward | undefined {
  const text = spec.trim()
  if (text === '') return undefined
  // A bracketed IPv6 bind address keeps its colons: pull it out first.
  let bindHost: string | undefined
  let rest = text
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']')
    if (close > 0) {
      bindHost = rest.slice(1, close)
      rest = rest.slice(close + 1).replace(/^:/, '')
    }
  }
  const parts = rest.split(':')
  const numeric = (value: string | undefined): number | undefined => {
    if (value === undefined || !/^\d+$/.test(value)) return undefined
    const parsed = Number.parseInt(value, 10)
    return parsed >= 1 && parsed <= 65535 ? parsed : undefined
  }
  if (kind === 'dynamic') {
    // [bind:]port
    const localPort = numeric(parts[parts.length - 1])
    if (localPort === undefined) return undefined
    if (bindHost === undefined && parts.length === 2) bindHost = parts[0]
    return { kind, localPort, ...(bindHost !== undefined && bindHost !== '' ? { bindHost } : {}) }
  }
  // [bind:]port:host:hostport — bind is optional, so 3 or 4 segments remain
  // after the bracketed case has been peeled off.
  if (parts.length < 3) return undefined
  const [localPortRaw, hostRaw, remotePortRaw] = parts.length === 4
    ? [parts[1], parts[2], parts[3]]
    : [parts[0], parts[1], parts[2]]
  if (parts.length === 4 && bindHost === undefined) bindHost = parts[0]
  const localPort = numeric(localPortRaw)
  const remotePort = numeric(remotePortRaw)
  if (localPort === undefined || remotePort === undefined || hostRaw === '') return undefined
  return {
    kind,
    localPort,
    remoteHost: hostRaw,
    remotePort,
    ...(bindHost !== undefined && bindHost !== '' ? { bindHost } : {}),
  }
}

/**
 * Extract the forward options and the destination from an ssh argument list.
 * @param args - argv of one ssh invocation (program name included).
 * @returns destination and forwards.
 */
export function parseSshArguments(args: string[]): { destination: string; forwards: ParsedForward[] } {
  const forwards: ParsedForward[] = []
  let destination = ''
  const takesValue = new Set(['-o', '-i', '-p', '-l', '-F', '-e', '-b', '-c', '-m', '-w', '-E', '-J', '-S', '-W'])
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string
    const next = args[index + 1]
    // The option may be glued to its value (`-L8080:host:80`) or separate.
    const attached = (flag: string): string | undefined =>
      arg.length > flag.length ? arg.slice(flag.length) : undefined
    if (arg === '-L' || arg === '-R' || arg === '-D') {
      if (next === undefined) continue
      const kind = arg === '-L' ? 'local' : arg === '-R' ? 'remote' : 'dynamic'
      const parsed = parseForwardSpec(kind, next)
      if (parsed !== undefined) forwards.push(parsed)
      index += 1
      continue
    }
    if (arg.startsWith('-L') || arg.startsWith('-R') || arg.startsWith('-D')) {
      const flag = arg.slice(0, 2)
      const value = attached(flag)
      if (value !== undefined && value !== '') {
        const kind = flag === '-L' ? 'local' : flag === '-R' ? 'remote' : 'dynamic'
        const parsed = parseForwardSpec(kind, value)
        if (parsed !== undefined) forwards.push(parsed)
      }
      continue
    }
    if (takesValue.has(arg)) {
      index += 1
      continue
    }
    if (arg.startsWith('-')) continue
    // OpenSSH: the destination is the last non-option argument.
    destination = arg
  }
  return { destination, forwards }
}

/** Executable base name without its directory or `.exe` suffix. */
function executableName(raw: string): string {
  const withoutPath = raw.split(/[\\/]/).pop() ?? raw
  return withoutPath.replace(/\.exe$/i, '')
}

/** Whether a process is an ssh-family forwarder. */
function isForwarder(name: string): boolean {
  return /^(ssh|autossh|plink)$/i.test(name)
}

/** Run a command and resolve its stdout, or '' when it fails. */
function run(command: string, args: string[], timeout = SCAN_TIMEOUT_MS): Promise<{ stdout: string; error?: string }> {
  return new Promise(resolve => {
    try {
      execFile(command, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        if (error === null) resolve({ stdout })
        else resolve({ stdout: typeof stdout === 'string' ? stdout : '', error: error.message })
      })
    } catch (error) {
      resolve({ stdout: '', error: error instanceof Error ? error.message : String(error) })
    }
  })
}

/**
 * Read the Windows process table for forwarders.
 *
 * The filter is by name rather than by command line so a forwarder whose
 * arguments are unreadable (a process of another user) is still visible with
 * zero parsed forwards — it can then own a socket in the listener table, which
 * is how a relay is identified.
 * @returns scanned processes and the source report.
 */
async function scanWindowsProcesses(): Promise<{ processes: ScannedProcess[]; source: SourceReport }> {
  const { stdout, error } = await run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='ssh.exe' OR Name='autossh.exe' OR Name='plink.exe'\" | ForEach-Object { [string]$_.ProcessId + '|' + [string]$_.Name + '|' + [string]$_.CommandLine }",
  ])
  if (error !== undefined && stdout.trim() === '') {
    return { processes: [], source: { source: 'windows-processes', ok: false, count: 0, detail: error } }
  }
  const processes: ScannedProcess[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const first = trimmed.indexOf('|')
    const second = trimmed.indexOf('|', first + 1)
    if (first < 0) continue
    const pid = Number.parseInt(trimmed.slice(0, first).trim(), 10)
    if (!Number.isInteger(pid)) continue
    const name = second < 0 ? trimmed.slice(first + 1) : trimmed.slice(first + 1, second)
    const commandLine = second < 0 ? '' : trimmed.slice(second + 1)
    const args = splitCommandLine(commandLine)
    const { destination, forwards } = parseSshArguments(args)
    processes.push({
      pid,
      name: executableName(name) === '' ? 'ssh' : executableName(name),
      origin: 'windows',
      destination,
      forwards,
    })
  }
  return { processes, source: { source: 'windows-processes', ok: true, count: processes.length } }
}

/**
 * Read the POSIX process table for forwarders.
 * @returns scanned processes and the source report.
 */
async function scanPosixProcesses(): Promise<{ processes: ScannedProcess[]; source: SourceReport }> {
  const { stdout, error } = await run('ps', ['-eo', 'pid=,args='])
  if (error !== undefined && stdout.trim() === '') {
    return { processes: [], source: { source: 'posix-processes', ok: false, count: 0, detail: error } }
  }
  const processes: ScannedProcess[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (match === null) continue
    const argv = splitCommandLine(match[2] as string)
    if (!isForwarder(executableName(argv[0] ?? ''))) continue
    const { destination, forwards } = parseSshArguments(argv)
    processes.push({
      pid: Number.parseInt(match[1] as string, 10),
      name: executableName(argv[0] ?? 'ssh'),
      origin: 'posix',
      destination,
      forwards,
    })
  }
  return { processes, source: { source: 'posix-processes', ok: true, count: processes.length } }
}

/**
 * Enumerate the ssh forwarders inside each WSL distro.
 *
 * WSL runs its own process table, so a forward declared inside a distro is
 * invisible to the Windows scan even while the port it forwards is being served
 * through a relay. This spawns `wsl.exe` twice per distro, which is why the
 * result is cached for a minute and a *failure* is cached too: `wsl.exe` can be
 * blocked by the host (EPERM / "Access is denied" when the service is damaged),
 * and retrying that on every 5s poll would stall the tab for a second each time.
 *
 * A distro whose `ps` fails contributes a failed source rather than nothing, so
 * the panel can say "WSL: unreadable" instead of implying there is no tunnel in
 * it.
 * @returns scanned processes and one source report per distro.
 */
async function scanWslProcesses(): Promise<{ processes: ScannedProcess[]; sources: SourceReport[] }> {
  const now = Date.now()
  if (wslCache !== undefined) {
    const ttl = wslCache.ok ? WSL_TTL_MS : WSL_FAILURE_TTL_MS
    if (now - wslCache.at < ttl) return wslCache.value
  }
  const distros = await run('wsl.exe', ['-l', '-q'], WSL_TIMEOUT_MS)
  if (distros.error !== undefined && distros.stdout.trim() === '') {
    const value = {
      processes: [] as ScannedProcess[],
      sources: [{ source: 'wsl', ok: false, count: 0, detail: distros.error }] as SourceReport[],
    }
    wslCache = { at: now, ok: false, value }
    return value
  }
  // `wsl -l -q` pads its output with NULs on some builds.
  const names = distros.stdout
    .replace(/\u0000/g, '')
    .split(/\r?\n/)
    .map(name => name.trim())
    .filter(name => name !== '')
  const processes: ScannedProcess[] = []
  const sources: SourceReport[] = []
  for (const distro of names) {
    const listing = await run('wsl.exe', ['-d', distro, '--exec', 'ps', '-eo', 'pid=,args='], WSL_TIMEOUT_MS)
    if (listing.error !== undefined && listing.stdout.trim() === '') {
      sources.push({ source: `wsl:${distro}`, ok: false, count: 0, detail: listing.error })
      continue
    }
    let count = 0
    for (const line of listing.stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line)
      if (match === null) continue
      const argv = splitCommandLine(match[2] as string)
      if (!isForwarder(executableName(argv[0] ?? ''))) continue
      const { destination, forwards } = parseSshArguments(argv)
      if (forwards.length === 0) continue
      processes.push({
        pid: Number.parseInt(match[1] as string, 10),
        name: executableName(argv[0] ?? 'ssh'),
        origin: 'wsl',
        distro,
        destination,
        forwards,
      })
      count += 1
    }
    sources.push({ source: `wsl:${distro}`, ok: true, count })
  }
  const value = { processes, sources: sources.length === 0 ? [{ source: 'wsl', ok: true, count: 0 }] : sources }
  wslCache = { at: now, ok: true, value }
  return value
}

/**
 * Enumerate ssh-family forwarder processes from every available source (cached).
 *
 * Sources are scanned independently so one failure cannot hide another's rows.
 * @returns forwarder processes plus one report per source.
 */
export async function scanForwarders(): Promise<{ processes: ScannedProcess[]; sources: SourceReport[] }> {
  const now = Date.now()
  if (scanCache !== undefined && now - scanCache.at < SCAN_TTL_MS) return scanCache.value

  const local = process.platform === 'win32' ? await scanWindowsProcesses() : await scanPosixProcesses()
  const sources: SourceReport[] = [local.source]
  const processes: ScannedProcess[] = [...local.processes]

  // WSL only exists on Windows. Running `wsl.exe` elsewhere would fail and add a
  // confusing "unreadable" row to a tab on a Linux host.
  if (process.platform === 'win32') {
    const wsl = await scanWslProcesses()
    processes.push(...wsl.processes)
    sources.push(...wsl.sources)
  }
  const value = { processes, sources }
  scanCache = { at: now, value }
  return value
}

/** Cached forwarder scan, shaped for tests and callers that only want processes. */
export async function scanSshProcesses(): Promise<ScannedProcess[]> {
  return (await scanForwarders()).processes
}

/**
 * Read the listening-socket table.
 *
 * This is the source that cannot be wrong about "is something serving this
 * port", and it names the owning pid — which is how a relay (`wslrelay`,
 * `wslhost`) is tied back to the port it serves.
 * @returns listeners keyed by port, plus the source report.
 */
export async function scanListeners(): Promise<{ listeners: Map<number, ListenerRow>; source: SourceReport }> {
  const now = Date.now()
  if (listenerCache !== undefined && now - listenerCache.at < SCAN_TTL_MS) return listenerCache.value

  const listeners = new Map<number, ListenerRow>()
  if (process.platform === 'win32') {
    const { stdout, error } = await run('netstat.exe', ['-ano', '-p', 'TCP'])
    if (error !== undefined && stdout.trim() === '') {
      const failed = { listeners, source: { source: 'listeners', ok: false, count: 0, detail: error } }
      listenerCache = { at: now, value: failed }
      return failed
    }
    //   TCP    0.0.0.0:7863    0.0.0.0:0    LISTENING    4620
    //   TCP    [::]:7863       [::]:0       LISTENING    4620
    const pattern = /^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i
    for (const line of stdout.split(/\r?\n/)) {
      const match = pattern.exec(line)
      if (match === null) continue
      const endpoint = match[1] as string
      const pid = Number.parseInt(match[2] as string, 10)
      const portText = endpoint.slice(endpoint.lastIndexOf(':') + 1)
      const port = Number.parseInt(portText, 10)
      if (!Number.isInteger(port) || port < 1) continue
      const address = endpoint.slice(0, endpoint.lastIndexOf(':'))
      const existing = listeners.get(port)
      // Two listeners can share a port on different addresses (v4 and v6), so
      // keep the first owner but remember that the wildcard is in play.
      const wildcard = !/^127\.|^\[::1\]/.test(address)
      if (existing === undefined) listeners.set(port, { port, pid, wildcard })
      else existing.wildcard = existing.wildcard || wildcard
    }
  } else {
    const { stdout, error } = await run('ss', ['-H', '-ltnp'])
    if (error !== undefined && stdout.trim() === '') {
      const failed = { listeners, source: { source: 'listeners', ok: false, count: 0, detail: error } }
      listenerCache = { at: now, value: failed }
      return failed
    }
    // LISTEN 0 128 127.0.0.1:7863 0.0.0.0:* users:(("sshd",pid=1234,fd=3))
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^\s*LISTEN\s+\d+\s+\d+\s+(\S+)\s+\S+(.*)$/i.exec(line)
      if (match === null) continue
      const local = match[1] as string
      const port = Number.parseInt(local.slice(local.lastIndexOf(':') + 1), 10)
      if (!Number.isInteger(port) || port < 1) continue
      const pidMatch = /pid=(\d+)/.exec(match[2] ?? '')
      const nameMatch = /\(\("([^"]+)"/.exec(match[2] ?? '')
      const address = local.slice(0, local.lastIndexOf(':'))
      const wildcard = !/^127\.|^\[::1\]$/.test(address)
      listeners.set(port, {
        port,
        ...(pidMatch === null ? {} : { pid: Number.parseInt(pidMatch[1] as string, 10) }),
        ...(nameMatch === null ? {} : { name: nameMatch[1] as string }),
        wildcard,
      })
    }
  }
  const value = { listeners, source: { source: 'listeners', ok: true, count: listeners.size } as SourceReport }
  listenerCache = { at: now, value }
  return value
}

/** Clear the process/listener/WSL caches (tests, and the panel's explicit re-check). */
export function resetTunnelScanCache(): void {
  scanCache = undefined
  listenerCache = undefined
  wslCache = undefined
}

/** One record from ~/.ssh/forwards.conf. */
export interface ForwardConfEntry {
  name: string
  localPort: number
  remoteTarget: string
  description: string
}

/**
 * Parse ~/.ssh/forwards.conf for project names and descriptions.
 * The user's forwards.conf is the authoritative registry of tunnels on the machine.
 */
export function readForwardsConf(overridePath?: string): Map<number, ForwardConfEntry> {
  const map = new Map<number, ForwardConfEntry>()
  const home = process.env.USERPROFILE ?? homedir()
  const confPath = overridePath ?? join(home, '.ssh', 'forwards.conf')
  if (!existsSync(confPath)) return map
  try {
    const content = readFileSync(confPath, 'utf8')
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (line === '' || line.startsWith('#')) continue
      const parts = line.split(/\s+/)
      if (parts.length >= 2) {
        const name = parts[0]
        const port = Number.parseInt(parts[1], 10)
        if (Number.isInteger(port)) {
          const remoteTarget = parts[2] ?? ''
          const description = parts.slice(3).join(' ')
          map.set(port, { name, localPort: port, remoteTarget, description })
        }
      }
    }
  } catch {
    // best-effort
  }
  return map
}

/** Split a `host:port` registry value into its parts. */
function parseRemoteTarget(target: string): { host: string; port: number } {
  const text = target.trim()
  if (text === '') return { host: '', port: 0 }
  const index = text.lastIndexOf(':')
  if (index < 0) return { host: text, port: 0 }
  const port = Number.parseInt(text.slice(index + 1), 10)
  return { host: text.slice(0, index), port: Number.isInteger(port) ? port : 0 }
}

/**
 * Everything one reconciliation needs to describe a forward.
 *
 * Rows are keyed per PROCESS and port, not per port, because a port can be
 * declared by several processes at once. That is not a theoretical case: the
 * operator's machine had three `ssh.exe` processes each declaring the same four
 * ports. Only one of them can ever serve a given connection; the other two are
 * leftovers from a restart loop, and they are exactly the "无效隧道" an
 * operator wants to end. Collapsing them into one row per port would hide two
 * thirds of the garbage and make the batch action unable to finish the job.
 */
interface TunnelDraft {
  localPort: number
  remoteHost: string
  remotePort: number
  kind: 'local' | 'remote' | 'dynamic'
  origin: ForwardOrigin
  pid?: number
  name?: string
  distro?: string
  destination: string
  /** Set for a registry entry that no process and no listener backs. */
  missing?: boolean
  /** How many processes declare this same local port (1 = no contention). */
  contenders: number
  /** Owning pid of the listening socket on this port, when it differs. */
  socketPid?: number
}

/**
 * The tables one reconciliation reads, already scanned.
 *
 * Passing them in is what makes the reconciliation testable without a live
 * process table, and it lets a caller that has just scanned reuse the result
 * instead of enumerating the machine a second time.
 */
export interface DiscoveryScan {
  /** Forwarder processes, from {@link scanForwarders}. */
  processes: ScannedProcess[]
  /** One report per process source that was attempted. */
  sources: SourceReport[]
  /** Listening sockets, from {@link scanListeners}. */
  listeners: Map<number, ListenerRow>
  /** The listener table's own read status. */
  listenerSource: SourceReport
}

/** Options for one reconciliation pass. */
export interface DiscoveryOptions {
  /** Registry path override (tests). */
  confPath?: string
  /** Skip health probing, leaving `health` unset. */
  skipHealth?: boolean
  /** Pre-read tables; the scanners are skipped when these are supplied. */
  scan?: DiscoveryScan
  /**
   * Health probe override. Tests supply a deterministic one so a case can
   * assert both verdicts without binding sockets to privileged ports.
   */
  probe?: (ports: number[]) => Promise<Map<number, HealthVerdict>>
}

/**
 * Reconcile the process table, the socket table and the operator's registry.
 *
 * @param owned - tunnels this plugin owns, whose ports must not be duplicated.
 * @param customRemarks - stored user remarks keyed by local port.
 * @param options - registry override, health switch, and pre-read tables.
 * @returns external rows with provenance, health and per-source read status.
 */
export async function discoverExternalTunnels(
  owned: TunnelInfo[],
  customRemarks?: Record<string, { name?: string; description?: string }>,
  options: DiscoveryOptions = {},
): Promise<DiscoveryResult> {
  let scanned: { processes: ScannedProcess[]; sources: SourceReport[] }
  let sockets: { listeners: Map<number, ListenerRow>; source: SourceReport }
  if (options.scan !== undefined) {
    scanned = { processes: options.scan.processes, sources: options.scan.sources }
    sockets = { listeners: options.scan.listeners, source: options.scan.listenerSource }
  } else {
    try {
      scanned = await scanForwarders()
    } catch (error) {
      scanned = {
        processes: [],
        sources: [{ source: 'processes', ok: false, count: 0, detail: error instanceof Error ? error.message : String(error) }],
      }
    }
    try {
      sockets = await scanListeners()
    } catch (error) {
      sockets = {
        listeners: new Map(),
        source: { source: 'listeners', ok: false, count: 0, detail: error instanceof Error ? error.message : String(error) },
      }
    }
  }

  const ownedPorts = new Set(owned.map(tunnel => tunnel.localPort))
  const forwardsMap = readForwardsConf(options.confPath)
  const sources: SourceReport[] = [...scanned.sources, sockets.source]
  const drafts: TunnelDraft[] = []

  /** How many scanned processes declare this local port. */
  const contendersFor = (port: number): number => {
    const pids = new Set<number>()
    for (const forwarder of scanned.processes) {
      if (forwarder.forwards.some(forward => forward.kind !== 'remote' && forward.localPort === port)) {
        pids.add(forwarder.pid)
      }
    }
    return pids.size
  }

  // 1. What each forwarder declared — one row per (process, port).
  const declaredPorts = new Set<number>()
  const seen = new Set<string>()
  for (const forwarder of scanned.processes) {
    for (const forward of forwarder.forwards) {
      if (forward.kind === 'remote') continue
      const { localPort } = forward
      if (ownedPorts.has(localPort)) continue
      // One process can declare the same port twice (a duplicated -L flag);
      // that is a misconfiguration, not a second tunnel.
      const rowKey = `${String(forwarder.pid)}|${String(localPort)}`
      if (seen.has(rowKey)) continue
      seen.add(rowKey)
      declaredPorts.add(localPort)
      const conf = forwardsMap.get(localPort)
      const fromConf = conf === undefined ? undefined : parseRemoteTarget(conf.remoteTarget)
      const listener = sockets.listeners.get(localPort)
      drafts.push({
        localPort,
        remoteHost: forward.remoteHost ?? (forward.kind === 'dynamic' ? 'SOCKS' : ''),
        remotePort: forward.remotePort ?? 0,
        kind: forward.kind,
        origin: forwarder.origin,
        pid: forwarder.pid,
        ...(forwarder.name === undefined ? {} : { name: forwarder.name }),
        ...(forwarder.distro === undefined ? {} : { distro: forwarder.distro }),
        destination: forwarder.destination,
        contenders: contendersFor(localPort),
        ...(listener?.pid !== undefined ? { socketPid: listener.pid } : {}),
        // A dynamic forward has no remote host of its own; the registry is the
        // only place that knows what it is for.
        ...(forward.kind === 'dynamic' && fromConf !== undefined
          ? { remoteHost: fromConf.host, remotePort: fromConf.port }
          : {}),
      })
    }
  }

  // 2. A port that is open but that no readable forwarder declared.
  //
  // This is the WSL shape: the `ssh` lives in the distro, the Windows socket is
  // owned by a relay process (`wslrelay`/`wslhost`). Requiring the port to be in
  // the operator's registry is what keeps this from listing every listener on
  // the machine (72 of them here) as a tunnel.
  for (const [port, listener] of sockets.listeners) {
    if (ownedPorts.has(port) || declaredPorts.has(port)) continue
    const conf = forwardsMap.get(port)
    if (conf === undefined) continue
    const target = parseRemoteTarget(conf.remoteTarget)
    drafts.push({
      localPort: port,
      remoteHost: target.host,
      remotePort: target.port,
      kind: 'local',
      origin: 'relay',
      ...(listener.pid === undefined ? {} : { pid: listener.pid, socketPid: listener.pid }),
      ...(listener.name === undefined ? {} : { name: listener.name }),
      destination: conf.name,
      contenders: 1,
    })
  }

  // 3. What the operator declared but nothing backs.
  for (const [port, conf] of forwardsMap) {
    if (ownedPorts.has(port) || declaredPorts.has(port) || sockets.listeners.has(port)) continue
    const target = parseRemoteTarget(conf.remoteTarget)
    drafts.push({
      localPort: port,
      remoteHost: target.host,
      remotePort: target.port,
      kind: 'local',
      origin: 'declared',
      destination: conf.name,
      missing: true,
      contenders: 1,
    })
  }

  // Health is decided per port, once, because several rows can share one port
  // and probing it repeatedly would multiply the cost of a poll.
  const ports = [...new Set(drafts.map(draft => draft.localPort))]
  const probe = options.probe ?? probeHealthMany
  const health = options.skipHealth === true
    ? new Map<number, HealthVerdict>()
    : await probe(ports)

  const tunnels: TunnelInfo[] = []
  for (const draft of drafts) {
    const { localPort } = draft
    const conf = forwardsMap.get(localPort)
    const remark = customRemarks?.[String(localPort)]
    const verdict = health.get(localPort)
    const isDeclaredMissing = draft.missing === true
    const listening = verdict !== undefined && verdict.health !== 'no-listener'
    const healthValue: TunnelHealth = isDeclaredMissing
      ? 'no-listener'
      : verdict?.health ?? 'unknown'
    const detail = isDeclaredMissing
      ? 'declared in forwards.conf, but nothing is listening and no process forwards it'
      : verdict === undefined
        ? undefined
        : `${String(verdict.evidence.open)}/${String(verdict.evidence.samples)} channel samples held`
    tunnels.push({
      id: `ext-${String(draft.pid ?? 'x')}-${String(localPort)}-${draft.kind}`,
      alias: draft.destination !== '' ? draft.destination : draft.name ?? `port ${String(localPort)}`,
      localPort,
      remoteHost: draft.remoteHost,
      remotePort: draft.remotePort,
      state: 'forwarding',
      startedAt: 0,
      source: 'external',
      origin: draft.origin,
      ...(draft.pid === undefined ? {} : { pid: draft.pid }),
      ...(draft.name === undefined ? {} : { ownerName: draft.name }),
      ...(draft.distro === undefined ? {} : { distro: draft.distro }),
      health: healthValue,
      ...(detail === undefined ? {} : { healthDetail: detail }),
      // How many processes compete for this port. More than one is a defect the
      // panel must be able to name: only a single one of them can serve.
      ...(draft.contenders > 1 ? { contenders: draft.contenders } : {}),
      listening: isDeclaredMissing ? false : listening,
      missing: isDeclaredMissing,
      live: isDeclaredMissing ? false : listening,
      kind: draft.kind,
      // A declared-but-absent forward has no process to end, and a relay socket
      // is not the tunnel (killing it would break whatever else it carries), so
      // only a real forwarder row is endable.
      killable: !isDeclaredMissing && draft.pid !== undefined && draft.origin !== 'relay',
      name: remark?.name ?? conf?.name,
      description: remark?.description ?? conf?.description,
      customRemark: remark !== undefined,
      ...(conf === undefined ? {} : { declared: true }),
    })
  }
  // Stable order: by port, then pid, so a re-poll does not reshuffle the list
  // under the operator's pointer.
  tunnels.sort((left, right) => left.localPort - right.localPort || (left.pid ?? 0) - (right.pid ?? 0))
  return { tunnels, sources }
}

/**
 * Merge the health of plugin-owned tunnels into the same vocabulary the panel
 * shows for external rows.
 *
 * A plugin tunnel that reports `forwarding` is not proof its channel works: the
 * engine keeps the listener when the remote target refuses, exactly like an
 * external forwarder. Probing the ones this plugin owns is what makes the two
 * kinds comparable in one table.
 * @param owned - the plugin's live tunnels.
 * @returns the same tunnels, enriched with health/listening fields.
 */
export async function annotateOwnedHealth(owned: TunnelInfo[]): Promise<TunnelInfo[]> {
  if (owned.length === 0) return owned
  const health = await probeHealthMany(owned.map(tunnel => tunnel.localPort))
  return owned.map(tunnel => {
    const verdict = health.get(tunnel.localPort)
    if (verdict === undefined) return tunnel
    return {
      ...tunnel,
      health: verdict.health,
      healthDetail: `${String(verdict.evidence.open)}/${String(verdict.evidence.samples)} channel samples held`,
      listening: verdict.health !== 'no-listener',
      live: verdict.health !== 'no-listener',
      killable: false,
    }
  })
}