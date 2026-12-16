/**
 * Admission for the /api/dsh-ssh route family: the composition's trust fence,
 * then this plugin's own loopback fence.
 *
 * Why both. The plugin's `isLoopbackRequest` proves a request came from this
 * machine and is not cross-site; it does NOT prove the caller is the logged-in
 * operator. Those are different facts, and only the second one gates an
 * endpoint that executes commands on remote servers or terminates processes.
 * Measured before this module existed: with no cookie at all,
 * `GET /api/dsh-ssh/hosts` answered 200 with host/port/user metadata while the
 * DSH-native `GET /api/sessions` answered 401. Any local process — including a
 * script, another user's tool, or anything that can reach the loopback port —
 * could read the fleet and drive it.
 *
 * The composition already owns that decision in its `connection` service:
 * `requestRejection(req)` applies the Host/Origin fence (DNS rebinding,
 * cross-site) AND browser authentication (the login-token cookie or an API
 * token), returning the HTTP status to answer with, or undefined when admitted.
 * This module asks it first, exactly as the shipped `dsh-host-open-in-app`
 * routes do, so there is one authority for "who may call us" rather than a
 * second, weaker copy of it here.
 *
 * Fail closed. When the service is absent (a composition without the web UI,
 * e.g. headless) the routes refuse instead of falling back to loopback-only
 * trust: an unauthenticated surface must never be the fallback of a missing
 * dependency.
 */

import type { IncomingMessage } from 'node:http'
import { isLoopbackRequest } from './loopback.ts'

/**
 * The slice of the composition's `connection` service this plugin needs.
 *
 * Declared locally rather than imported: `@deepseek-ai/dsh-client-connection`
 * is a browser-side package whose Host half is provided by the composition, so
 * a plugin reads the service off the context instead of depending on the
 * package. Only what is actually used appears here, which keeps the contract
 * honest about what this plugin relies on.
 *
 * Two shapes are accepted because the API moved between releases, verified by
 * reading the published packages rather than assuming one version's surface:
 *
 * - `requestRejection(req)` → status | undefined. Present throughout the 0.2.2
 *   line (checked rc.3 through rc.5), removed in 0.2.3-alpha.1/.2.
 * - `admit(req)` → `{ rejection }` | `{ peer }`. Present in both lines, with the
 *   same meaning; `requestRejection` was only ever a thin wrapper over it.
 *
 * Accepting either keeps the fence working across that rename instead of
 * silently losing authentication when the host upgrades — which is the failure
 * mode that matters most here, since a missing method would otherwise read as
 * "no objection" and open every route.
 */
export interface ConnectionFence {
  /**
   * The status to reject a request with, or undefined when it is admitted.
   * @param request - the incoming Node HTTP request.
   */
  requestRejection?(request: IncomingMessage): number | undefined
  /**
   * The full admission decision: a rejection status, or the authenticated Peer.
   * @param request - the incoming Node HTTP request.
   */
  admit?(request: IncomingMessage): { rejection?: number; peer?: unknown } | undefined
}

/**
 * Resolves the connection fence for one request.
 *
 * A source rather than a fixed object because on hosts that mount the
 * credential registry, `connection.admit()` reads `connection.authentication`
 * and Cordis checks that nested access against the context that read
 * `connection`. That context is provided by `connection-fence.ts` and may be
 * rebound while the plugin runs (its child fiber activates asynchronously and
 * is re-created when the provider restarts), so it must be read per request.
 */
export type ConnectionFenceSource = () => ConnectionFence | undefined

/** One admission outcome: proceed, or answer with this status and reason. */
export type Admission =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number; readonly error: string }

/** Sentinel distinguishing "this service has no fence method" from "admitted". */
const NO_FENCE = Symbol('no-fence')

/**
 * Admit one request through the composition fence and then the loopback fence.
 *
 * Order matters. The composition fence runs first because it is the broader
 * authority (it knows the deployment's trusted hosts and holds the session
 * state); answering its rejection verbatim keeps the status meaningful to the
 * browser, which distinguishes 401 "log in again" from 403 "not your origin".
 * The loopback fence runs second and stays stricter than the composition's:
 * it also refuses forwarded requests, so a tunnel in front of the host cannot
 * make a public request look local.
 *
 * @param request - the incoming request.
 * @param connection - the composition's fence, a live source for it, or
 * undefined when unmounted.
 * @returns whether to proceed, or the status and reason to answer with.
 */
export function admitRequest(
  request: IncomingMessage,
  connection: ConnectionFence | ConnectionFenceSource | undefined,
): Admission {
  let fence: ConnectionFence | undefined
  try {
    fence = typeof connection === 'function' ? connection() : connection
  } catch (error) {
    // A source that cannot be resolved has vouched for nobody: fail closed,
    // like a fence that throws.
    return {
      ok: false,
      status: 503,
      error: `authentication unavailable: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (fence === undefined) {
    // No fence mounted means no way to authenticate anyone. Refusing is the
    // only honest answer: silently allowing would turn a missing dependency
    // into an open door on endpoints that run remote commands.
    return { ok: false, status: 503, error: 'authentication unavailable: the connection service is not mounted' }
  }
  let rejection: number | undefined | typeof NO_FENCE
  try {
    rejection = askFence(fence, request)
  } catch (error) {
    // A fence that throws has not admitted the request. Treating a crash as
    // admission is how a broken check becomes an open one.
    return {
      ok: false,
      status: 503,
      error: `authentication unavailable: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (rejection === NO_FENCE) {
    // Neither shape exists on the mounted service: this DSH release does not
    // offer the check, so nothing can vouch for the caller.
    return {
      ok: false,
      status: 503,
      error: 'authentication unavailable: the connection service exposes neither requestRejection nor admit',
    }
  }
  if (rejection !== undefined) {
    return { ok: false, status: rejection, error: rejectionReason(rejection) }
  }
  if (!isLoopbackRequest(request)) {
    return { ok: false, status: 403, error: 'forbidden: loopback-only' }
  }
  return { ok: true }
}

/**
 * The reason sentence for a rejection status, matching what the status means.
 *
 * Kept separate from the status so a caller can log or render the reason
 * without re-deriving it, and so 401 and 403 never collapse into one message:
 * "log in" and "this origin may not call us" need different actions.
 * @param status - the rejection status the fence returned.
 * @returns a short reason naming the actual condition.
 */
export function rejectionReason(status: number): string {
  switch (status) {
    case 401: return 'unauthorized: sign in to the DSH web UI first'
    case 403: return 'forbidden: the request authority or origin is not trusted'
    case 503: return 'authentication unavailable'
    default: return `rejected by the connection fence (${String(status)})`
  }
}

/**
 * Ask whichever admission method the mounted service provides.
 *
 * `requestRejection` is preferred because it states the intent in one call;
 * `admit` is the older primitive it wrapped, still present after the newer name
 * was removed. Reading the method off the object (rather than assuming one)
 * means a release that ships only one of them still authenticates callers.
 * @param connection - the mounted fence.
 * @param request - the incoming request.
 * @returns a rejection status, undefined when admitted, or NO_FENCE when the
 * service offers neither method.
 */
function askFence(connection: ConnectionFence, request: IncomingMessage): number | undefined | typeof NO_FENCE {
  if (typeof connection.requestRejection === 'function') {
    return connection.requestRejection(request)
  }
  if (typeof connection.admit === 'function') {
    const admission = connection.admit(request)
    // A call that returns nothing has admitted nobody; `admit` returns an
    // object in every shipped version, so an empty answer is a broken fence,
    // not a pass.
    if (admission === undefined) return 503
    return admission.rejection
  }
  return NO_FENCE
}