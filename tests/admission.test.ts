/**
 * Admission for the /api/dsh-ssh route family.
 *
 * The regression under test is a measured one: with no cookie, the plugin's
 * routes answered 200 with fleet metadata while the DSH-native API answered
 * 401. The loopback fence proved "this request came from this machine", which
 * is not the same fact as "this caller is the logged-in operator", and only the
 * second one may gate an endpoint that runs remote commands or kills processes.
 *
 * These cases pin down the three ways that check can silently disappear:
 * the fence mounted but never consulted, the fence consulted but its rejection
 * downgraded to a pass, and the fence missing entirely (treated as "nobody
 * objected" rather than "nobody can vouch").
 */
import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { admitRequest, rejectionReason, type ConnectionFence } from '../src/admission.ts'

/** A request that the loopback fence would accept: loopback socket and Host. */
function localRequest(overrides: Partial<{ host: string; origin: string; forwarded: boolean; remote: string }> = {}): IncomingMessage {
  const headers: Record<string, string> = { host: overrides.host ?? '127.0.0.1:10297' }
  if (overrides.origin !== undefined) headers.origin = overrides.origin
  if (overrides.forwarded === true) headers['x-forwarded-for'] = '203.0.113.9'
  return {
    headers,
    socket: { remoteAddress: overrides.remote ?? '127.0.0.1' },
  } as unknown as IncomingMessage
}

/** A fence that answers with one fixed verdict, recording the calls. */
function fence(verdict: number | undefined): ConnectionFence & { calls: number } {
  const holder = {
    calls: 0,
    requestRejection() {
      holder.calls += 1
      return verdict
    },
  }
  return holder
}

describe('admitRequest: the composition fence decides first', () => {
  it('passes an admitted loopback request', () => {
    const gate = fence(undefined)
    const admission = admitRequest(localRequest(), gate)
    // Admitted by the fence AND local: both halves must hold.
    expect(admission.ok).toBe(true)
    expect(gate.calls).toBe(1)
  })

  it('forwards an unauthenticated rejection verbatim', () => {
    // 401 is the measured native-API answer for a request without a cookie.
    // Downgrading it to a pass here is exactly the bug this module prevents.
    const admission = admitRequest(localRequest(), fence(401))
    expect(admission).toEqual({ ok: false, status: 401, error: expect.stringContaining('unauthorized') })
  })

  it('forwards a 403 (untrusted authority or origin)', () => {
    const admission = admitRequest(localRequest(), fence(403))
    expect(admission).toMatchObject({ ok: false, status: 403 })
  })

  it('forwards a 503', () => {
    const admission = admitRequest(localRequest(), fence(503))
    expect(admission).toMatchObject({ ok: false, status: 503 })
  })

  it('never lets the fence answer for the loopback question', () => {
    // An admitted fence does not make a forwarded public request local: the
    // proxy case is refused by the second half, so one check cannot vouch for
    // the other.
    const admission = admitRequest(localRequest({ forwarded: true }), fence(undefined))
    expect(admission).toMatchObject({ ok: false, status: 403 })
    expect(admission.ok === false && admission.error).toContain('loopback-only')
  })

  it('refuses a non-loopback socket even when the fence admits it', () => {
    const admission = admitRequest(localRequest({ remote: '10.1.2.3' }), fence(undefined))
    expect(admission).toMatchObject({ ok: false, status: 403 })
  })

  it('refuses a non-loopback Host even from a loopback socket', () => {
    const admission = admitRequest(localRequest({ host: 'evil.example.com' }), fence(undefined))
    expect(admission).toMatchObject({ ok: false, status: 403 })
  })

  it('refuses a cross-origin browser call', () => {
    const admission = admitRequest(localRequest({ origin: 'https://evil.example.com' }), fence(undefined))
    expect(admission).toMatchObject({ ok: false, status: 403 })
  })
})

describe('admitRequest: the older `admit` shape still authenticates', () => {
  it('reads the rejection out of `admit` when `requestRejection` is absent', () => {
    // 0.2.3-alpha removed `requestRejection` but kept `admit`, verified by
    // reading both published packages. A fence that assumed the newer name would
    // lose authentication — silently, by reading a missing method as no objection.
    const older: ConnectionFence = { admit: () => ({ rejection: 401 }) }
    expect(admitRequest(localRequest(), older)).toMatchObject({ ok: false, status: 401 })
  })

  it('admits when `admit` returns a peer and nothing to reject', () => {
    const older: ConnectionFence = { admit: () => ({ peer: { id: 'owner' } }) }
    expect(admitRequest(localRequest(), older).ok).toBe(true)
  })

  it('refuses when `admit` answers with nothing at all', () => {
    // `admit` returns an object in every shipped version; an empty answer is a
    // broken fence, not a pass.
    const broken: ConnectionFence = { admit: () => undefined }
    expect(admitRequest(localRequest(), broken)).toMatchObject({ ok: false, status: 503 })
  })

  it('refuses when the service offers neither method', () => {
    // A release that renamed the API again: nothing here can vouch for the
    // caller, so nothing is admitted.
    const admission = admitRequest(localRequest(), {})
    expect(admission).toMatchObject({ ok: false, status: 503 })
    expect(admission.ok === false && admission.error).toContain('neither requestRejection nor admit')
  })
})

describe('admitRequest: fail closed', () => {
  it('refuses when the connection service is not mounted', () => {
    // The dangerous reading is "no fence, so nothing objected". A composition
    // that cannot authenticate anyone must not expose an authenticated-looking
    // surface on the strength of a loopback address.
    const admission = admitRequest(localRequest(), undefined)
    expect(admission).toMatchObject({ ok: false, status: 503 })
    expect(admission.ok === false && admission.error).toContain('connection service is not mounted')
  })

  it('refuses when the fence itself throws', () => {
    // A crashing check has admitted nothing. Treating the throw as a pass is
    // how a broken gate becomes an open one.
    const broken: ConnectionFence = {
      requestRejection() { throw new Error('peer scope disposed') },
    }
    const admission = admitRequest(localRequest(), broken)
    expect(admission).toMatchObject({ ok: false, status: 503 })
    expect(admission.ok === false && admission.error).toContain('peer scope disposed')
  })
})

describe('rejectionReason', () => {
  it('keeps the statuses that need different operator actions distinct', () => {
    // "Sign in again" and "this origin may not call us" are not the same
    // problem; one merged sentence would send the operator to the wrong fix.
    const unauthorized = rejectionReason(401)
    const forbidden = rejectionReason(403)
    expect(unauthorized).not.toBe(forbidden)
    expect(unauthorized).toContain('sign in')
    expect(forbidden).toContain('origin')
  })

  it('names an unknown status rather than pretending to know it', () => {
    expect(rejectionReason(418)).toContain('418')
  })
})

describe('admitRequest: a live connection source', () => {
  it('resolves the fence per request and admits through it', () => {
    // The fence is read lazily because the context allowed to use
    // `connection.authentication` can be rebound while the plugin runs.
    let calls = 0
    const admission = admitRequest(localRequest(), () => {
      calls += 1
      return { admit: () => ({ peer: { id: 'owner' } }) }
    })
    expect(admission.ok).toBe(true)
    expect(calls).toBe(1)
  })

  it('forwards a rejection from the resolved fence', () => {
    const admission = admitRequest(localRequest(), () => ({ admit: () => ({ rejection: 401 }) }))
    expect(admission).toMatchObject({ ok: false, status: 401 })
  })

  it('refuses when the source resolves no fence', () => {
    const admission = admitRequest(localRequest(), () => undefined)
    expect(admission).toMatchObject({ ok: false, status: 503 })
    expect(admission.ok === false && admission.error).toContain('connection service is not mounted')
  })

  it('refuses when resolving the source throws', () => {
    // A context that cannot produce the service has vouched for nobody.
    const admission = admitRequest(localRequest(), () => { throw new Error('inactive context') })
    expect(admission).toMatchObject({ ok: false, status: 503 })
    expect(admission.ok === false && admission.error).toContain('inactive context')
  })
})