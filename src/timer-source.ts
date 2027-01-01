/**
 * A live source for the host's Cordis timer service across DSH lines.
 *
 * DSH 0.2 / 0.3 (`@deepseek-ai/cordis-plugin-timer` 1.1–1.3) provides `timer`;
 * DSH 0.4 (`cordis-plugin-timer` 1.4+) provides `std:timer` instead. Neither
 * name is provided on the other line, so declaring either one in the plugin's
 * top-level `inject` leaves the whole fiber pending forever on that release
 * ("pending (waiting for service: timer)", issue #5).
 *
 * Like `liveConnectionFence`, each candidate name is declared on its own child
 * fiber via `ctx.inject`: where that service exists the child activates and
 * reads it through an inject-admitted context; where it does not, the child
 * simply stays pending without holding up the plugin. A bare `setInterval`
 * fallback is deliberately not used — `TimerService.interval` is backed by a
 * fiber effect (and `Monitor` also registers its stopper on the plugin fiber),
 * so probes never outlive the plugin.
 *
 * Both names can be present at once (for example when an operator kept a
 * `timer` -> `std:timer` alias bridge alongside the upgrade). `std:timer` wins
 * while its binding fiber is live (`LOADING`/`ACTIVE`); once a child fiber
 * starts unloading — before its cleanup callbacks have run — its binding is
 * immediately treated as gone so callers never arm an interval on it, and
 * `onChange` notifies the caller on every binding change so a fallback or
 * replacement timer takes over.
 */

import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { TimerHost } from './monitor/loop.ts'

/** Timer service name on DSH 0.4+ (`@deepseek-ai/cordis-plugin-timer` 1.4+). */
export const MODERN_TIMER_SERVICE = 'std:timer'
/** Timer service name on DSH 0.2 / 0.3 (`@deepseek-ai/cordis-plugin-timer` 1.1–1.3). */
export const LEGACY_TIMER_SERVICE = 'timer'

/** A timer binding owned by one child fiber; valid only while that fiber is live. */
interface TimerBinding {
  timer: TimerHost
  fiber: Fiber
}

/**
 * Whether the child fiber behind a binding can still accept `ctx.effect` calls.
 *
 * FiberState.LOADING is 1 and ACTIVE is 2 (const enums, compared numerically).
 * UNLOADING (5) is set synchronously before effect cleanup callbacks run, so
 * checking `state` here closes the window between unload start and cleanup.
 */
function bindingTimer(binding: TimerBinding | undefined): TimerHost | undefined {
  if (binding === undefined) return undefined
  const { fiber } = binding
  if (fiber.uid === null || (fiber.state !== 1 && fiber.state !== 2)) return undefined
  return binding.timer
}

/**
 * Build the timer source for this plugin instance.
 *
 * Call once from `apply`: the child fibers' lifetimes are tied to the calling
 * plugin fiber. `onChange` runs whenever either candidate binding is acquired
 * or released, so the caller can start or stop the monitoring loop to match.
 *
 * @param ctx - the plugin's context; it does not need `timer` or `std:timer` in
 *   its own `inject` list.
 * @param onChange - invoked after a timer binding is added or removed.
 * @returns a function returning the active timer service (`std:timer` preferred
 *   when both are live), or undefined when no timer binding is currently usable.
 */
export function liveTimerHost(ctx: Context, onChange?: () => void): () => TimerHost | undefined {
  let modern: TimerBinding | undefined
  let legacy: TimerBinding | undefined

  ctx.inject([MODERN_TIMER_SERVICE], (timerCtx) => {
    const binding: TimerBinding = {
      timer: Reflect.get(timerCtx, MODERN_TIMER_SERVICE) as TimerHost,
      fiber: timerCtx.fiber,
    }
    modern = binding
    timerCtx.effect(() => () => {
      if (modern === binding) modern = undefined
      onChange?.()
    }, 'dsh-ssh-hub: std:timer binding')
    onChange?.()
  })

  ctx.inject([LEGACY_TIMER_SERVICE], (timerCtx) => {
    const binding: TimerBinding = {
      timer: Reflect.get(timerCtx, LEGACY_TIMER_SERVICE) as TimerHost,
      fiber: timerCtx.fiber,
    }
    legacy = binding
    timerCtx.effect(() => () => {
      if (legacy === binding) legacy = undefined
      onChange?.()
    }, 'dsh-ssh-hub: timer binding')
    onChange?.()
  })

  return () => bindingTimer(modern) ?? bindingTimer(legacy)
}
