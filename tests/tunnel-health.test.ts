/**
 * Health classification: the difference between "the port is open" and "the
 * forward works".
 *
 * This is the module whose absence let a green panel sit above four dead
 * tunnels. A connect-only probe reports those as healthy because OpenSSH keeps
 * the local listener alive for the life of the process and only fails when it
 * tries to open the channel — accept, then drop a few milliseconds later. The
 * regression these tests lock is that `dropped` must never be read as healthy.
 *
 * The pure classifier is tested exhaustively here; the socket-level probe is
 * exercised against a throwaway server so the "connect then hold" behaviour is
 * proven rather than assumed.
 */
import { createServer, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { classifySamples, clearHealthCache, probeHealth, type SampleOutcome } from '../src/engine/tunnel-health.ts'

/** A promise that resolves with the next free port the OS hands out. */
async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port assigned')
  return address.port
}

/** Servers opened by a test, closed afterwards whatever happens. */
const open: Server[] = []

afterEach(async () => {
  await Promise.all(open.splice(0).map(server => new Promise<void>(resolve => { server.close(() => { resolve() }) })))
  clearHealthCache()
})

describe('classifySamples', () => {
  it('calls a forward healthy only when every sample held the connection', () => {
    expect(classifySamples(['open', 'open', 'open'], 12).health).toBe('healthy')
  })

  it('calls a forward broken when every sample connected and was dropped', () => {
    // The exact shape of a dead channel: the local listener is alive, so the
    // connect succeeds, and the channel open fails immediately after.
    const verdict = classifySamples(['dropped', 'dropped', 'dropped'], 30)
    expect(verdict.health).toBe('broken')
    expect(verdict.evidence).toEqual({ samples: 3, open: 0, dropped: 3, ms: 30 })
  })

  it('calls a forward with nothing listening no-listener', () => {
    expect(classifySamples(['no-listener', 'no-listener', 'no-listener'], 5).health).toBe('no-listener')
  })

  it('does not let one lucky open outvote two drops', () => {
    // Measured on the operator's machine: a dead forward still answered one
    // probe in ten, because the channel raced the teardown. Majority decides,
    // so one open among three samples is still broken.
    expect(classifySamples(['open', 'dropped', 'dropped'], 20).health).toBe('broken')
  })

  it('reports a real but unreliable channel as flapping', () => {
    // Two of three held: the link works, intermittently. Distinct from broken,
    // because the remedy is different (the link is unstable, not dead).
    expect(classifySamples(['open', 'open', 'dropped'], 20).health).toBe('flapping')
  })

  it('is unknown when no sample ran at all', () => {
    // Not "no-listener": nothing was learned, and reporting a silence as a
    // verdict would be inventing evidence.
    expect(classifySamples([], 0).health).toBe('unknown')
  })

  it('reports the counts it actually saw', () => {
    const verdict = classifySamples(['open', 'open', 'dropped'] as SampleOutcome[], 41)
    expect(verdict.evidence.open).toBe(2)
    expect(verdict.evidence.dropped).toBe(1)
    expect(verdict.evidence.samples).toBe(3)
  })
})

describe('probeHealth', () => {
  it('calls a server that keeps the connection open healthy', async () => {
    const server = createServer(() => { /* hold the connection, send nothing */ })
    open.push(server)
    const port = await listen(server)
    const verdict = await probeHealth(port, { holdMs: 80, samples: 2 })
    expect(verdict.health).toBe('healthy')
  })

  it('calls a server that drops the connection immediately broken', async () => {
    // This is the dead-channel forwarder: accept, then close at once.
    const server = createServer(socket => { socket.destroy() })
    open.push(server)
    const port = await listen(server)
    const verdict = await probeHealth(port, { holdMs: 150, samples: 2 })
    expect(verdict.health).toBe('broken')
    expect(verdict.evidence.dropped).toBeGreaterThan(0)
  })

  it('calls a port with no listener no-listener', async () => {
    const server = createServer()
    const port = await listen(server)
    // Closed, and nothing else will take that port during the test.
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    const verdict = await probeHealth(port, { holdMs: 60, samples: 1 })
    expect(verdict.health).toBe('no-listener')
  })

  it('does not leave the probed connection open', async () => {
    // A leaked socket here would accumulate silently: the tab probes a dozen
    // ports every five seconds.
    let opened = 0
    let closed = 0
    const server = createServer(socket => {
      opened += 1
      socket.on('close', () => { closed += 1 })
    })
    open.push(server)
    const port = await listen(server)
    await probeHealth(port, { holdMs: 40, samples: 2 })
    // Give the close notifications a tick to arrive.
    await new Promise(resolve => { setTimeout(resolve, 120) })
    expect(opened).toBe(2)
    expect(closed).toBe(2)
  })
})