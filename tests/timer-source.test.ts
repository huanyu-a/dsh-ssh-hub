/**
 * Regression for issue #5: on DSH 0.4.0-rc.2 the plugin stayed pending with
 * "waiting for service: timer" because cordis-plugin-timer 1.4 renamed its
 * service from `timer` to `std:timer`.
 *
 * These cases drive the real Cordis runtime (no fake context proxy):
 *  - `liveTimerHost` resolves `std:timer` on 0.4-shaped hosts and `timer` on
 *    0.2/0.3-shaped hosts, follows late mounts and provider unloads, and never
 *    requires either name in the plugin's own top-level `inject`;
 *  - the plugin's actual `inject` + `apply` entrypoint activates (rather than
 *    stalling pending) on both host shapes, arms the monitoring loop through
 *    the host's timer service, and leaves zero live intervals after a settings
 *    disable or fiber disposal.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Context, Service, type Fiber } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { LEGACY_TIMER_SERVICE, MODERN_TIMER_SERVICE, liveTimerHost } from '../src/timer-source.ts'
import type { TimerHost } from '../src/monitor/loop.ts'
import { apply, inject, name, type ResolvedConfig } from '../src/index.ts'

/**
 * Mirrors cordis-plugin-timer's callback form of `interval`: creates the
 * underlying timer inside a fiber effect and returns its disposer.
 */
class TrackedTimer extends Service {
  activeIntervals = 0
  callbacks: Array<() => void> = []
  readonly delays: number[] = []

  constructor(ctx: Context, serviceName: string) {
    super(ctx, serviceName)
  }

  interval(callback: () => void, delay: number): () => void {
    this.callbacks.push(callback)
    this.delays.push(delay)
    return this.ctx.effect(() => {
      this.activeIntervals++
      const handle = setInterval(callback, delay)
      return () => {
        clearInterval(handle)
        this.activeIntervals--
      }
    }, `${this.name}.interval()`) as unknown as () => void
  }
}

/** Minimal stand-ins for the host's non-timer required services. */
class FakeWebServer extends Service {
  routes = 0
  upgrades = 0
  constructor(ctx: Context) {
    super(ctx, 'webServer')
  }
  register(_route: unknown): () => void {
    this.routes++
    return () => { this.routes-- }
  }
  registerUpgrade(_upgrade: unknown): () => void {
    this.upgrades++
    return () => { this.upgrades-- }
  }
}

class FakeTools extends Service {
  tools = new Map<string, unknown>()
  constructor(ctx: Context) {
    super(ctx, 'tools')
  }
  register(tool: { name?: string }): () => void {
    const key = tool?.name ?? `tool-${this.tools.size}`
    this.tools.set(key, tool)
    return () => { this.tools.delete(key) }
  }
}

class FakeSystemPrompt extends Service {
  constructor(ctx: Context) {
    super(ctx, 'systemPrompt')
  }
  section(_options: unknown): () => void {
    return () => {}
  }
}

class FakeConnection extends Service {
  constructor(ctx: Context) {
    super(ctx, 'connection')
  }
}

const cleanups: Array<() => unknown> = []
const tempDirs: string[] = []

afterEach(async () => {
  // Do not swallow disposal errors here: a failing teardown (e.g. INACTIVE_EFFECT
  // during unload) is exactly the class of bug this suite guards against.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Track a fiber so afterEach disposes it even when the test fails mid-way. */
function track(fiber: Fiber & PromiseLike<Fiber>): Fiber & PromiseLike<Fiber> {
  cleanups.push(() => fiber.dispose())
  return fiber
}

/** Wait until a predicate holds (child inject fibers activate on microtasks). */
async function settle(check: () => boolean): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > 2000) throw new Error('condition was not met within 2000ms')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** Mount a separate provider plugin owning a `TrackedTimer`. */
async function mountTimerProvider(root: Context, serviceName: string): Promise<{ fiber: Fiber; timer: TrackedTimer }> {
  let timer: TrackedTimer | undefined
  const fiber = track(root.plugin({
    apply(timerCtx: Context) {
      timer = new TrackedTimer(timerCtx, serviceName)
    },
  }))
  await fiber
  await settle(() => timer !== undefined)
  return { fiber, timer: timer! }
}

/** Read a service instance through an inject-admitted context. */
async function readService<T>(root: Context, serviceName: string): Promise<T> {
  let value: T | undefined
  const probe = track(root.inject([serviceName], (serviceCtx) => {
    value = Reflect.get(serviceCtx, serviceName) as T
  }))
  await probe
  await probe.dispose()
  if (value === undefined) throw new Error(`service ${serviceName} not provided`)
  return value
}

/** Mount the base non-timer services a full plugin mount requires. */
async function mountBaseServices(root: Context): Promise<{ webServer: FakeWebServer; tools: FakeTools }> {
  let webServer: FakeWebServer | undefined
  let tools: FakeTools | undefined
  const fiber = track(root.plugin({
    apply(baseCtx: Context) {
      const ws = new FakeWebServer(baseCtx)
      const ts = new FakeTools(baseCtx)
      new FakeSystemPrompt(baseCtx)
      new FakeConnection(baseCtx)
      webServer = ws
      tools = ts
    },
  }))
  await fiber
  return { webServer: webServer!, tools: tools! }
}

/** Child fibers of this plugin context that inject the given timer service name. */
function timerChildrenOf(root: Context, pluginCtx: Context, serviceName: string): Fiber[] {
  const found: Fiber[] = []
  for (const runtime of root.registry.values()) {
    for (const fiber of runtime.fibers) {
      if (fiber.parent === pluginCtx && serviceName in fiber.inject) found.push(fiber)
    }
  }
  return found
}

function isolatedDshHome(): void {
  const base = join(process.cwd(), 'node_modules/.cache')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, 'ssh-hub-test-'))
  tempDirs.push(dir)
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  cleanups.push(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
}

describe('liveTimerHost across DSH timer service names', () => {
  it('resolves std:timer on a 0.4-shaped host without timer in the plugin inject', async () => {
    const root = new Context()
    const provider = await mountTimerProvider(root, MODERN_TIMER_SERVICE)

    let getTimer: (() => TimerHost | undefined) | undefined
    let changes = 0
    const fiber = track(root.plugin({
      apply(ctx: Context) {
        getTimer = liveTimerHost(ctx, () => { changes++ })
      },
    }))
    await fiber
    await settle(() => getTimer?.() !== undefined)

    // Reading the timer outside the child fiber must not require inject on root.
    const timer = getTimer!()
    expect(timer).toBeInstanceOf(TrackedTimer)
    expect(changes).toBeGreaterThan(0)

    const stop = timer!.interval(() => {}, 1000)
    expect(provider.timer.activeIntervals).toBe(1)
    stop()
    await settle(() => provider.timer.activeIntervals === 0)

    await fiber.dispose()
    expect(getTimer!()).toBeUndefined()
  })

  it('resolves legacy timer on a 0.2/0.3-shaped host and follows late mounts and unload', async () => {
    const root = new Context()
    let getTimer: (() => TimerHost | undefined) | undefined
    let changes = 0
    const fiber = track(root.plugin({
      apply(ctx: Context) {
        getTimer = liveTimerHost(ctx, () => { changes++ })
      },
    }))
    await fiber
    expect(getTimer!()).toBeUndefined()
    expect(changes).toBe(0)

    const legacyProvider = await mountTimerProvider(root, LEGACY_TIMER_SERVICE)
    await settle(() => getTimer!() !== undefined)
    // Confirm it is the legacy provider's timer (getTimer returns a traceable proxy).
    const probeStop = getTimer!()!.interval(() => {}, 1000)
    expect(legacyProvider.timer.activeIntervals).toBe(1)
    probeStop()
    const changesAfterLegacy = changes

    await legacyProvider.fiber.dispose()
    await settle(() => getTimer!() === undefined)
    expect(changes).toBeGreaterThan(changesAfterLegacy)

    // Later a modern timer appears: the source picks it up too.
    const modernProvider = await mountTimerProvider(root, MODERN_TIMER_SERVICE)
    await settle(() => getTimer!() !== undefined)
    getTimer!()!.interval(() => {}, 1000)()
    expect(modernProvider.timer.delays).toContain(1000)
    expect(legacyProvider.timer.delays).toHaveLength(1)
    await fiber.dispose()
  })

  it('prefers std:timer when both exist and falls back to timer when std:timer goes away', async () => {
    const root = new Context()
    const legacyProvider = await mountTimerProvider(root, LEGACY_TIMER_SERVICE)
    const modernProvider = await mountTimerProvider(root, MODERN_TIMER_SERVICE)

    let getTimer: (() => TimerHost | undefined) | undefined
    const fiber = track(root.plugin({
      apply(ctx: Context) {
        getTimer = liveTimerHost(ctx)
      },
    }))
    await fiber
    await settle(() => getTimer!() !== undefined)
    getTimer!()!.interval(() => {}, 1001)()
    expect(modernProvider.timer.delays).toContain(1001)
    expect(legacyProvider.timer.delays).not.toContain(1001)

    await modernProvider.fiber.dispose()
    // Immediately after dispose() returns, the modern binding is either cleared
    // or filtered out as UNLOADING — getTimer() must already route to legacy.
    getTimer!()!.interval(() => {}, 1002)()
    expect(legacyProvider.timer.delays).toContain(1002)
    expect(modernProvider.timer.delays).not.toContain(1002)
    await fiber.dispose()
  })
})

describe('plugin entrypoint activation on DSH 0.4 vs 0.2/0.3 timer services', () => {
  it('declares neither timer name as a hard top-level inject', () => {
    expect(inject).not.toContain(LEGACY_TIMER_SERVICE)
    expect(inject).not.toContain(MODERN_TIMER_SERVICE)
    expect(inject).toEqual(['webServer', 'tools', 'systemPrompt', 'connection'])
  })

  it('activates on a 0.4-shaped host (only std:timer), arms and stops the monitor cleanly', async () => {
    isolatedDshHome()
    const root = new Context()
    await mountBaseServices(root)
    const { timer } = await mountTimerProvider(root, MODERN_TIMER_SERVICE)

    const config: ResolvedConfig = { enabled: true, monitorEnabled: true, monitorIntervalMs: 10_000 }
    const pluginFiber = track(root.plugin({
      name,
      inject,
      apply: (ctx: Context, cfg?: ResolvedConfig) => apply(ctx, cfg),
    }, config))
    await pluginFiber

    expect(pluginFiber.state).toBe(2)
    await settle(() => timer.activeIntervals === 1)
    expect(timer.delays).toContain(10_000)

    // Turning monitorEnabled off through the volatile-update path stops the timer.
    config.monitorEnabled = false
    root.emit('loader/volatile-update', [])
    await settle(() => timer.activeIntervals === 0)

    // Turning it back on re-arms through the same service without duplicates.
    config.monitorEnabled = true
    root.emit('loader/volatile-update', [])
    await settle(() => timer.activeIntervals === 1)

    // Disabling the whole plugin also stops the monitoring interval.
    config.enabled = false
    root.emit('loader/volatile-update', [])
    await settle(() => timer.activeIntervals === 0)

    config.enabled = true
    root.emit('loader/volatile-update', [])
    await settle(() => timer.activeIntervals === 1)

    await pluginFiber.dispose()
    expect(timer.activeIntervals).toBe(0)
  })

  it('re-arms the monitor with a new monitorIntervalMs after a settings volatile update', async () => {
    isolatedDshHome()
    const root = new Context()
    const { tools } = await mountBaseServices(root)
    const { timer } = await mountTimerProvider(root, MODERN_TIMER_SERVICE)

    const config: ResolvedConfig = { enabled: true, monitorEnabled: true, monitorIntervalMs: 20_000 }
    const pluginFiber = track(root.plugin({
      name,
      inject,
      apply: (ctx: Context, cfg?: ResolvedConfig) => apply(ctx, cfg),
    }, config))
    await pluginFiber

    await settle(() => timer.activeIntervals === 1)
    expect(timer.delays).toContain(20_000)
    const delaysBefore = timer.delays.length

    // Edit monitorIntervalMs through the volatile-update path: old interval
    // stops, exactly one new interval with the new delay is armed.
    config.monitorIntervalMs = 45_000
    root.emit('loader/volatile-update', [])
    await settle(() => timer.activeIntervals === 1 && timer.delays.length > delaysBefore)
    expect(timer.activeIntervals).toBe(1)
    expect(timer.delays[timer.delays.length - 1]).toBe(45_000)

    const hubMonitor = [...tools.tools.values()].find(t => (t as { name?: string }).name === 'hub_monitor') as { execute: (args?: Record<string, unknown>) => Promise<{ running: boolean; summary: string }> }
    const report = await hubMonitor.execute({})
    expect(report.running).toBe(true)
    expect(report.summary).toContain('间隔 45s')

    await pluginFiber.dispose()
    expect(timer.activeIntervals).toBe(0)
  })

  it('activates on a legacy host (only timer) and moves the loop across timer provider restarts', async () => {
    isolatedDshHome()
    const root = new Context()
    await mountBaseServices(root)
    const first = await mountTimerProvider(root, LEGACY_TIMER_SERVICE)

    const config: ResolvedConfig = { enabled: true, monitorEnabled: true }
    const pluginFiber = track(root.plugin({
      name,
      inject,
      apply: (ctx: Context, cfg?: ResolvedConfig) => apply(ctx, cfg),
    }, config))
    await pluginFiber

    expect(pluginFiber.state).toBe(2)
    await settle(() => first.timer.activeIntervals === 1)

    // Timer service goes away (e.g. host HMR reload of cordis-plugin-timer).
    await first.fiber.dispose()
    await settle(() => first.timer.activeIntervals === 0)

    // A fresh timer provider comes up: the loop rebinds to it without duplicating.
    const second = await mountTimerProvider(root, LEGACY_TIMER_SERVICE)
    await settle(() => second.timer.activeIntervals === 1)
    expect(first.timer.activeIntervals).toBe(0)

    // Simultaneous unload of plugin and timer service must not re-arm on the way out.
    await Promise.all([pluginFiber.dispose(), second.fiber.dispose()])
    expect(second.timer.activeIntervals).toBe(0)
  })

  it('still activates when the host has no timer service at all', async () => {
    isolatedDshHome()
    const root = new Context()
    const { webServer, tools } = await mountBaseServices(root)
    const pluginFiber = track(root.plugin({
      name,
      inject,
      apply: (ctx: Context, cfg?: ResolvedConfig) => apply(ctx, cfg),
    }, { enabled: true, monitorEnabled: true } satisfies ResolvedConfig))
    await pluginFiber

    expect(pluginFiber.state).toBe(2)
    expect(tools.tools.size).toBeGreaterThan(0)
    expect(webServer.routes).toBeGreaterThan(0)

    // Disposal tears down routes and tools cleanly.
    await pluginFiber.dispose()
    expect(tools.tools.size).toBe(0)
    expect(webServer.routes).toBe(0)
  })

  it('arms monitoring when timer appears after a full plugin mount, and stops when it leaves', async () => {
    isolatedDshHome()
    const root = new Context()
    await mountBaseServices(root)

    const pluginFiber = track(root.plugin({
      name,
      inject,
      apply: (ctx: Context, cfg?: ResolvedConfig) => apply(ctx, cfg),
    }, { enabled: true, monitorEnabled: true } satisfies ResolvedConfig))
    await pluginFiber
    expect(pluginFiber.state).toBe(2)

    // Give the pending child timer fibers time to settle in their pending state.
    await new Promise(resolve => setTimeout(resolve, 20))

    // Timer arrives late: the loop must arm without a settings change or remount.
    const late = await mountTimerProvider(root, MODERN_TIMER_SERVICE)
    await settle(() => late.timer.activeIntervals === 1)

    // Timer goes away: monitoring stops honestly (no fake "running").
    await late.fiber.dispose()
    await settle(() => late.timer.activeIntervals === 0)
    await pluginFiber.dispose()
    expect(late.timer.activeIntervals).toBe(0)
  })

  it('survives concurrent timer restarts interleaved with volatile updates on a dual-timer host', async () => {
    isolatedDshHome()
    const root = new Context()
    const errorLogs: unknown[][] = []
    root.logger.exporter({
      colors: 0,
      levels: { default: 0 }, // LoggerLevel.ERROR = 0
      export: (message) => { if (message.level === 0) errorLogs.push(message.args) },
    })
    await mountBaseServices(root)
    // Both names exist, as on a machine that kept issue #5's timer alias bridge.
    const modern = await mountTimerProvider(root, MODERN_TIMER_SERVICE)
    const legacy = await mountTimerProvider(root, LEGACY_TIMER_SERVICE)

    let pluginCtx: Context | undefined
    const pluginFiber = track(root.plugin({
      name,
      inject,
      apply: (ctx: Context, cfg?: ResolvedConfig) => {
        pluginCtx = ctx
        return apply(ctx, cfg)
      },
    }, { enabled: true, monitorEnabled: true } satisfies ResolvedConfig))
    await pluginFiber
    await settle(() => modern.timer.activeIntervals + legacy.timer.activeIntervals === 1)

    // Find this plugin instance's timer child fibers (parented on its apply ctx).
    const timerChildren = (): Array<Fiber & { restart(): Promise<void> }> => {
      const found: Array<Fiber & { restart(): Promise<void> }> = []
      for (const runtime of root.registry.values()) {
        for (const fiber of runtime.fibers) {
          if (fiber.parent === pluginCtx && ('std:timer' in fiber.inject || 'timer' in fiber.inject)) {
            found.push(fiber as unknown as Fiber & { restart(): Promise<void> })
          }
        }
      }
      return found
    }

    // Reproduce the UNLOADING window: restart() sets child state UNLOADING
    // synchronously while its effect cleanups run on later microtasks.
    for (let round = 0; round < 20; round++) {
      const children = timerChildren()
      for (const child of children) {
        void child.restart()
        // Must never throw INACTIVE_EFFECT into the loader's emit call.
        root.emit('loader/volatile-update', [])
      }
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    await settle(() => {
      const children = timerChildren()
      return children.length >= 2 && children.every(c => c.state === 2) && modern.timer.activeIntervals + legacy.timer.activeIntervals === 1
    })

    expect(errorLogs).toEqual([])
    expect(timerChildren().every(c => c.state !== 3)).toBe(true)
    expect(modern.timer.activeIntervals + legacy.timer.activeIntervals).toBe(1)

    await pluginFiber.dispose()
    expect(modern.timer.activeIntervals + legacy.timer.activeIntervals).toBe(0)
  })

  it('does not throw into emit when a settings update races timer child restart (scenario A)', async () => {
    isolatedDshHome()
    const root = new Context()
    const errorLogs: unknown[][] = []
    const disposeExporter = root.logger.exporter({
      colors: 0,
      levels: { default: 0 }, // LoggerLevel.ERROR = 0
      export: (message) => { if (message.level === 0) errorLogs.push(message.args) },
    })
    cleanups.push(() => { disposeExporter() })
    await mountBaseServices(root)
    const { timer } = await mountTimerProvider(root, MODERN_TIMER_SERVICE)

    const config: ResolvedConfig = { enabled: true, monitorEnabled: true, monitorIntervalMs: 10_000 }
    let pluginCtx!: Context
    const pluginFiber = track(root.plugin({
      name,
      inject,
      apply: (ctx: Context, cfg?: ResolvedConfig) => {
        pluginCtx = ctx
        apply(ctx, cfg)
      },
    }, config))
    await pluginFiber
    await settle(() => timer.activeIntervals === 1)

    const modChild = timerChildrenOf(root, pluginCtx, MODERN_TIMER_SERVICE)[0]!
    // restart() synchronously flips the binding child fiber to UNLOADING (5);
    // its effect cleanups that clear the binding only run on later microtasks.
    const restart = modChild.restart()
    expect(() => root.emit('loader/volatile-update', [])).not.toThrow()
    await restart

    await settle(() => timer.activeIntervals === 1 && modChild.state === 2)
    expect(modChild.state).toBe(2) // ACTIVE
    expect(pluginFiber.state).toBe(2)
    expect(timer.activeIntervals).toBe(1)
    expect(errorLogs).toEqual([])

    await pluginFiber.dispose()
    expect(timer.activeIntervals).toBe(0)
  })

  it('keeps legacy fallback healthy when legacy activates inside modern UNLOADING window (scenario B)', async () => {
    isolatedDshHome()
    const root = new Context()
    const errorLogs: unknown[][] = []
    const disposeExporter = root.logger.exporter({
      colors: 0,
      levels: { default: 0 },
      export: (message) => { if (message.level === 0) errorLogs.push(message.args) },
    })
    cleanups.push(() => { disposeExporter() })
    await mountBaseServices(root)
    const { fiber: modernProvider, timer: modernTimer } = await mountTimerProvider(root, MODERN_TIMER_SERVICE)

    const config: ResolvedConfig = { enabled: true, monitorEnabled: true, monitorIntervalMs: 10_000 }
    let pluginCtx!: Context
    const pluginFiber = track(root.plugin({
      name,
      inject,
      apply: (ctx: Context, cfg?: ResolvedConfig) => {
        pluginCtx = ctx
        apply(ctx, cfg)
      },
    }, config))
    await pluginFiber
    await settle(() => modernTimer.activeIntervals === 1)

    const modChild = timerChildrenOf(root, pluginCtx, MODERN_TIMER_SERVICE)[0]!
    // Microtask order is fixed by these two synchronous calls (keep synchronous):
    // 1. new TrackedTimer(root, 'timer') provides synchronously (root fiber is ACTIVE)
    //    and queues the legacy child fiber's activation microtask FIRST.
    // 2. modChild.restart() synchronously flips modern child to UNLOADING (5) and
    //    queues its cleanup microtasks SECOND.
    // So legacy activates while modern is UNLOADING and its binding is not yet
    // cleared. Do NOT replace with `await mountTimerProvider(...)`.
    const legacyTimer = new TrackedTimer(root, LEGACY_TIMER_SERVICE)
    const restart = modChild.restart()
    await restart

    await settle(() => {
      const legacyChildren = timerChildrenOf(root, pluginCtx, LEGACY_TIMER_SERVICE)
      return legacyChildren.length === 1
        && (legacyChildren[0]!.state === 2 || legacyChildren[0]!.state === 3)
        && modChild.state === 2
        && modernTimer.activeIntervals + legacyTimer.activeIntervals === 1
    })
    const legacyChild = timerChildrenOf(root, pluginCtx, LEGACY_TIMER_SERVICE)[0]!
    expect(legacyChild.state).toBe(2) // ACTIVE, not FAILED (3)
    expect(modChild.state).toBe(2)
    expect(modernTimer.activeIntervals + legacyTimer.activeIntervals).toBe(1)
    expect(errorLogs).toEqual([])

    // Legacy binding must still be healthy to take over once modern disappears.
    await modernProvider.dispose()
    await settle(() => legacyTimer.activeIntervals === 1)
    expect(legacyChild.state).toBe(2)
    expect(modernTimer.activeIntervals).toBe(0)
    expect(legacyTimer.activeIntervals).toBe(1)

    await pluginFiber.dispose()
    expect(modernTimer.activeIntervals).toBe(0)
    expect(legacyTimer.activeIntervals).toBe(0)
  })
})
