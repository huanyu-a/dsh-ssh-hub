/**
 * Regression for `cannot get property "connection.authentication" without inject`.
 *
 * DSH 0.3.0-rc.2's `HostConnectionService.admit()` authenticates through the
 * `connection.authentication` Cordis sub-service. Cordis resolves that nested
 * read against the inject list of the context that read `connection`, so a
 * plugin injecting only `connection` gets the access error and every route
 * answers 503 "authentication unavailable".
 *
 * These cases drive the real Cordis 4.1.0 runtime with service classes that
 * mirror the shipped `HostConnectionService` (a `Service` named `connection`
 * whose `admit()` reads `this.authentication`):
 *  - the control case reproduces the failure on a connection-only context;
 *  - the fixed source reads `connection` through a child context that injects
 *    `connection.authentication` and is admitted;
 *  - a 0.2.2-shaped host with no such sub-service still works through the
 *    plugin's own context (no hard inject, so it activates there).
 */
import type { IncomingMessage } from 'node:http'
import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { admitRequest } from '../src/admission.ts'
import { liveConnectionFence } from '../src/connection-fence.ts'

/** A request the loopback fence accepts: loopback socket and Host. */
function localRequest(): IncomingMessage {
  return {
    headers: { host: '127.0.0.1:61111' },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage
}

/** The credential registry mounted as `connection.authentication`. */
class FakeAuthentication extends Service {
  constructor(ctx: Context) {
    super(ctx, 'connection.authentication')
  }
  authenticate(): { peer: { id: string } } {
    return { peer: { id: 'owner' } }
  }
}

/** 0.3.0-rc.2 shape: `admit()` reads `this.authentication`. */
class ModernConnection extends Service {
  private readonly authentication: { authenticate(): { peer: { id: string } } }
  constructor(ctx: Context) {
    super(ctx, 'connection')
    this.authentication = (ctx as unknown as Record<string, { authenticate(): { peer: { id: string } } }>)['connection.authentication']
  }
  admit(_request: IncomingMessage): { peer?: unknown } {
    return this.authentication.authenticate()
  }
}

/** 0.2.2 line shape: self-contained fence, no authentication sub-service. */
class LegacyConnection extends Service {
  constructor(ctx: Context) {
    super(ctx, 'connection')
  }
  requestRejection(_request: IncomingMessage): number | undefined {
    return undefined
  }
}

/** Mount a root context with the modern host's two services, as the Host does. */
async function mountModernHost(): Promise<Context> {
  const ctx = new Context()
  // The registry is provided by the connection plugin's own fiber
  // (client-connection/src/index.ts: new ConnectionAuthentication(ctx)), not
  // by the root fiber — otherwise Cordis' locate() walk would find it as an
  // ancestor provision and every context could read it.
  await ctx.plugin({
    apply(authCtx: Context) {
      new FakeAuthentication(authCtx)
    },
  })
  await ctx.inject(['connection.authentication'], (connectionCtx) => {
    new ModernConnection(connectionCtx)
  })
  return ctx
}

/** Wait until a freshly mounted child fiber has activated. */
async function settle(check: () => boolean): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > 2000) throw new Error('Cordis child fiber did not activate in time')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('connection.admit() requires connection.authentication on 0.3.0-rc.2', () => {
  it('reproduces the reported error when connection is read from a context injecting only connection', async () => {
    const ctx = await mountModernHost()
    let failure: unknown
    await ctx.plugin({
      inject: ['connection'],
      apply(pluginCtx: Context) {
        try {
          const connection = (pluginCtx as unknown as { connection: { admit(request: IncomingMessage): unknown } }).connection
          connection.admit(localRequest())
        } catch (error) {
          failure = error
        }
      },
    })
    expect(String(failure)).toContain('cannot get property "connection.authentication" without inject')
  })

  it('is admitted through the source that injects connection.authentication', async () => {
    const ctx = await mountModernHost()
    let source: ReturnType<typeof liveConnectionFence> | undefined
    await ctx.plugin({
      inject: ['connection'],
      apply(pluginCtx: Context) {
        source = liveConnectionFence(pluginCtx)
      },
    })
    expect(source).toBeTypeOf('function')
    await settle(() => source !== undefined && admitRequest(localRequest(), source).ok)
    expect(admitRequest(localRequest(), source)).toEqual({ ok: true })
  })

  it('keeps the plugin alive on a 0.2.2-shaped host without the sub-service', async () => {
    const ctx = new Context()
    await ctx.plugin({
      apply(legacyCtx: Context) {
        new LegacyConnection(legacyCtx)
      },
    })
    let source: ReturnType<typeof liveConnectionFence> | undefined
    await ctx.plugin({
      inject: ['connection'],
      apply(pluginCtx: Context) {
        source = liveConnectionFence(pluginCtx)
      },
    })
    expect(source).toBeTypeOf('function')
    // No connection.authentication exists here, so the child fiber never
    // activates; the plugin's own context (injecting connection) is used.
    expect(admitRequest(localRequest(), source)).toEqual({ ok: true })
  })
})
