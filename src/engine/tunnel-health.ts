/**
 * Is a local port forward actually carrying traffic?
 *
 * The panel used to answer that question with "can I open a TCP connection to
 * the local port?". That answer is wrong in the one case that matters: when the
 * SSH link behind a forward is dead (or the remote target refuses), the
 * forwarder still ACCEPTS the local connection — OpenSSH binds its listener for
 * the life of the process — and then closes it a few milliseconds later when
 * the channel open fails. Measured on the operator's machine: four forwards
 * whose channels were dead accepted the connection and dropped it within
 * 9–18 ms, while seven working forwards held the same connection open
 * indefinitely. A connect-only probe reports all eleven as healthy, which is
 * how "隧道挂了" and a green panel could both be true.
 *
 * So a probe here connects AND holds: a forward is healthy only if the
 * connection is still open after {@link HOLD_MS}. The connection is closed
 * without sending anything, so the check adds no protocol traffic to the remote
 * service — a bare TCP connect and disconnect.
 *
 * One sample is not enough. A dead forward's listener sits inside the SSH
 * process, and one probe in ten still came back "open" (the channel raced the
 * teardown). Samples are therefore repeated and decided by majority, which put
 * every port in this machine into the same stable class across repeated rounds.
 */

import { connect } from 'node:net'

/** How long a connection must survive to count as a working channel (ms). */
export const HOLD_MS = 250

/** How long a connect attempt may take before the port counts as not listening. */
export const CONNECT_TIMEOUT_MS = 1200

/** How many probes one classification is decided from. */
export const PROBE_SAMPLES = 3

/** How long one port's classification is reused (ms). The tab polls every 5s. */
export const HEALTH_TTL_MS = 4000

/**
 * What a probe learned about one local port.
 *
 * `healthy` and `broken` are both "something listens here" — the difference is
 * whether the connection carried a live channel or died on the spot. Collapsing
 * them is the bug this module exists to fix.
 */
export type TunnelHealth =
  /** Listening, and the channel stayed open for the hold window. */
  | 'healthy'
  /** Listening, but the channel closed immediately: the link is dead or the remote target refused. */
  | 'broken'
  /** The channel opened in a minority of samples: real, but not reliable. */
  | 'flapping'
  /** Nothing accepted the connection. */
  | 'no-listener'
  /** The probe itself could not run (permission, exhaustion), so the state is unknown. */
  | 'unknown'

/** The evidence behind one verdict, so the panel can show why it judged a row. */
export interface HealthEvidence {
  /** How many probes were sent. */
  samples: number
  /** How many of those kept the channel open for the whole hold window. */
  open: number
  /** How many of those got a connection but lost it inside the window. */
  dropped: number
  /** Wall-clock cost of the classification (ms). */
  ms: number
}

/** One classification, verdict plus evidence. */
export interface HealthVerdict {
  health: TunnelHealth
  evidence: HealthEvidence
}

/** One raw sample: what a single connect-and-hold attempt saw. */
export type SampleOutcome = 'open' | 'dropped' | 'no-listener'

/** Probe knobs; every field defaults to the module constant. */
export interface ProbeOptions {
  holdMs?: number
  connectTimeoutMs?: number
  samples?: number
}

/**
 * One connect-and-hold attempt.
 *
 * The socket is destroyed before resolving, so a probe never leaves a pending
 * connection behind — with a 5s poll and a dozen ports that would accumulate.
 *
 * @param port - the local port to probe.
 * @param options - hold window, connect timeout and sample count are unused here.
 * @returns what this single attempt saw.
 */
function sampleOnce(port: number, options: ProbeOptions = {}): Promise<SampleOutcome> {
  const holdMs = options.holdMs ?? HOLD_MS
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  return new Promise(resolve => {
    let settled = false
    let connected = false
    let lost = false
    let timers: NodeJS.Timeout[] = []
    const socket = connect({ host: '127.0.0.1', port })
    const finish = (outcome: SampleOutcome): void => {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimeout(timer)
      timers = []
      // Never leave a pending connection behind: with a 5s poll and a dozen
      // ports, leaking these would accumulate until the process ran out of
      // descriptors.
      socket.destroy()
      resolve(outcome)
    }
    // A connect that never completes answers the same question as a refused
    // one: this port is not serving right now.
    timers.push(setTimeout(() => {
      finish(connected ? (lost ? 'dropped' : 'open') : 'no-listener')
    }, connectTimeoutMs))
    socket.on('connect', () => {
      connected = true
      // Survive the hold window ⇒ the forwarder's channel is open. Anything
      // that ends the connection before it expires is a failed channel open.
      timers.push(setTimeout(() => { finish(lost ? 'dropped' : 'open') }, holdMs))
    })
    socket.on('error', () => {
      if (connected) {
        lost = true
        finish('dropped')
        return
      }
      finish('no-listener')
    })
    socket.on('close', () => {
      // A close AFTER a successful connect, before the hold expired, is the
      // signature of a dead channel — not of an unplugged port.
      finish(connected ? 'dropped' : 'no-listener')
    })
  })
}

/**
 * Turn raw samples into one verdict.
 *
 * The majority rule is the whole point: a single "open" from a dying forward
 * must not outvote two "dropped" ones. When no sample even connected, the
 * verdict is `no-listener` regardless of how the failures were spelled.
 *
 * @param outcomes - one entry per sample, in the order they ran.
 * @param ms - how long the whole classification took.
 * @returns the verdict and its evidence.
 */
export function classifySamples(outcomes: SampleOutcome[], ms: number): HealthVerdict {
  const samples = outcomes.length
  const open = outcomes.filter(outcome => outcome === 'open').length
  const dropped = outcomes.filter(outcome => outcome === 'dropped').length
  const evidence: HealthEvidence = { samples, open, dropped, ms }
  if (samples === 0) return { health: 'unknown', evidence }
  if (open === samples) return { health: 'healthy', evidence }
  if (open === 0 && dropped === 0) return { health: 'no-listener', evidence }
  // A minority of clean opens means the channel is real but unstable — worth
  // reporting separately from a flat failure, because the fix is different.
  if (open * 2 > samples) return { health: 'flapping', evidence }
  return { health: dropped > 0 ? 'broken' : 'no-listener', evidence }
}

/** Cached verdicts, keyed by port. */
const cache = new Map<number, { at: number; verdict: HealthVerdict }>()

/** Clear the probe cache (tests, and the panel's explicit re-check). */
export function clearHealthCache(): void {
  cache.clear()
}

/**
 * Classify one local port.
 *
 * @param port - the local listening port to probe.
 * @param options - probe knobs.
 * @returns the verdict, from cache when it is still fresh.
 */
export async function probeHealth(port: number, options: ProbeOptions = {}): Promise<HealthVerdict> {
  const fresh = cache.get(port)
  const now = Date.now()
  if (options.samples === undefined && fresh !== undefined && now - fresh.at < HEALTH_TTL_MS) {
    return fresh.verdict
  }
  const started = now
  const wanted = Math.max(1, options.samples ?? PROBE_SAMPLES)
  const outcomes: SampleOutcome[] = []
  for (let index = 0; index < wanted; index += 1) {
    outcomes.push(await sampleOnce(port, options))
  }
  const verdict = classifySamples(outcomes, Date.now() - started)
  cache.set(port, { at: Date.now(), verdict })
  return verdict
}

/**
 * Classify many ports concurrently.
 *
 * Concurrent rather than sequential because the panel probes every row on each
 * poll: twelve ports at three sequential 250 ms holds would be nine seconds per
 * tick, and the tab would look frozen.
 *
 * @param ports - the local ports to classify.
 * @param options - probe knobs.
 * @returns verdicts keyed by port.
 */
export async function probeHealthMany(ports: number[], options: ProbeOptions = {}): Promise<Map<number, HealthVerdict>> {
  const unique = [...new Set(ports.filter(port => Number.isInteger(port) && port > 0 && port <= 65535))]
  const results = await Promise.all(unique.map(async port => [port, await probeHealth(port, options)] as const))
  return new Map(results)
}