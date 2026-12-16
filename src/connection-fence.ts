/**
 * A live source for the composition's `connection` fence that works on both
 * DSH lines this plugin declares support for.
 *
 * Since DSH 0.2.3-alpha.1 `connection.admit(request)` verifies the caller
 * through `connection.authentication`, a Cordis sub-service. Cordis resolves
 * that nested property access against the inject list of the context that
 * read `connection` (`Service` instances are wrapped with the reader's
 * context as the tracker), so a plugin that declares only `connection` gets
 * `cannot get property "connection.authentication" without inject` the moment
 * it calls `admit`. Verified against the installed 0.3.0-rc.2:
 * `dsh-client-connection/src/rpc-host.ts` reads `this.authentication` in
 * `admit()` and its `Service` directory says "consumers inject
 * `connection.authentication`".
 *
 * The 0.2.2 line has no such sub-service: `connection` verifies the cookie
 * itself and exposes `requestRejection`, and `engines.dsh` still covers both
 * lines (`>=0.2.2-rc.3`; DESIGN.md D9). Making `connection.authentication` a
 * hard inject would keep this plugin from ever activating on a 0.2.2 host,
 * because Cordis only runs a fiber once every declared inject is available.
 *
 * So this mounts a child fiber that declares `connection.authentication` and,
 * where the host provides it, reads `connection` from that child's context —
 * the nested access is then admitted. On hosts without the sub-service the
 * child simply stays pending and the plugin's own context (which injects
 * `connection`) remains the reader, exactly as before.
 *
 * The service is read per request, not captured once: the child fiber
 * activates asynchronously, and it is re-created when the provider restarts.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionFence } from './admission.ts'

/** Credential registry the newer `connection.admit()` authenticates through. */
const AUTHENTICATION_SERVICE = 'connection.authentication'

/**
 * Build the fence source for this plugin instance.
 *
 * Call once from the plugin's `apply`: the child fiber's lifetime is tied to
 * the calling plugin fiber, and the source reads the current binding on every
 * call.
 *
 * @param ctx - the plugin's context; its `inject` declares `connection`.
 * @returns a function returning the connection service read through the
 * context that may also use `connection.authentication`, or undefined when the
 * service is not mounted.
 */
export function liveConnectionFence(ctx: Context): () => ConnectionFence | undefined {
  let fenceContext: Context = ctx
  ctx.inject([AUTHENTICATION_SERVICE], (authCtx) => {
    fenceContext = authCtx
    authCtx.effect(() => () => {
      // The sub-service is going away (host reload). Fall back to the plugin's
      // own context: a 0.2.2 fence still works there, and a newer one without
      // the registry fails closed through the admission guard.
      if (fenceContext === authCtx) fenceContext = ctx
    }, 'dsh-ssh-hub: connection authentication context')
  })
  return () => Reflect.get(fenceContext, 'connection') as ConnectionFence | undefined
}
