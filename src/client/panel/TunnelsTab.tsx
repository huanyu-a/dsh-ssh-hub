/**
 * Tunnels tab: every local port-forward on this machine (auto-refresh every 5s
 * while visible), classified by whether it actually forwards traffic, with
 * per-row edit/stop, a filter, and one batch action that ends the invalid ones.
 *
 * The classification is the point of the tab. "The port accepts a connection"
 * and "the forward works" are different facts, and only the second one is worth
 * showing on its own: a forward whose SSH channel died still accepts the local
 * connection and drops it immediately, so a panel that stopped at reachability
 * called four dead tunnels healthy. See engine/tunnel-health.ts.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { SshApi } from '../api.ts'
import type { SshHostSummary, TunnelHealth, TunnelInfo, TunnelSourceReport } from '../../protocol.ts'
import { errorMessage, tt } from './helpers.ts'
import { TunnelEditDialog } from './TunnelEditDialog.tsx'
import css from './panel.module.css'

/** Live-tunnel polling interval while the tab and page are visible (ms). */
export const TUNNEL_POLL_MS = 5000

/**
 * Return `next` only when the tunnel list changed in a user-visible way
 * (identity, ordering or any renderable field), else `null` so a poll tick
 * with no real change keeps the previous reference and React skips the
 * re-render. `prev === null` (first load) always accepts the list.
 */
export function diffTunnels(prev: TunnelInfo[] | null, next: TunnelInfo[]): TunnelInfo[] | null {
  if (prev === null) return next
  if (prev.length !== next.length) return next
  for (let index = 0; index < prev.length; index += 1) {
    const a = prev[index]
    const b = next[index]
    if (a.id !== b.id || a.alias !== b.alias || a.state !== b.state
      || a.localPort !== b.localPort || a.remoteHost !== b.remoteHost
      || a.remotePort !== b.remotePort || a.startedAt !== b.startedAt
      || a.error !== b.error || a.source !== b.source || a.pid !== b.pid
      || a.live !== b.live || a.kind !== b.kind
      || a.name !== b.name || a.description !== b.description
      || a.customRemark !== b.customRemark
      // Health and its evidence are the reason this tab exists; a change here
      // must re-render even though nothing else moved.
      || a.health !== b.health || a.healthDetail !== b.healthDetail
      || a.listening !== b.listening || a.missing !== b.missing
      || a.killable !== b.killable || a.origin !== b.origin
      || a.ownerName !== b.ownerName || a.distro !== b.distro
      || a.contenders !== b.contenders) {
      return next
    }
  }
  return null
}

/**
 * Whether a tunnel carries traffic.
 *
 * `unknown` counts as healthy here on purpose: a probe that could not run is
 * not evidence of a fault, and lumping it in with the broken ones would make
 * the "end all invalid" button a destructive action taken on a guess.
 * @param tunnel - the row to judge.
 * @returns true when the row is proven to forward, or could not be judged.
 */
export function isTunnelHealthy(tunnel: TunnelInfo): boolean {
  if (tunnel.missing === true) return false
  switch (tunnel.health) {
    case 'healthy':
    case 'unknown':
    case undefined:
      return true
    case 'broken':
    case 'flapping':
    case 'no-listener':
      return false
    default:
      return true
  }
}

/**
 * The rows that are proven not to forward, which is what the batch action ends.
 * @param tunnels - all rows.
 * @returns the invalid subset, in list order.
 */
export function invalidTunnels(tunnels: TunnelInfo[] | null): TunnelInfo[] {
  return (tunnels ?? []).filter(tunnel => !isTunnelHealthy(tunnel))
}

/**
 * Whether any forward is one this plugin can stop.
 *
 * External forwards belong to processes we did not start, so "Stop all" must not
 * be offered when they are all there is: the button would look enabled and do
 * nothing. Kept as a pure function so the rule can be asserted without a browser.
 */
export function hasOwnedTunnels(tunnels: TunnelInfo[] | null): boolean {
  return (tunnels ?? []).some(tunnel => tunnel.source !== 'external')
}

/**
 * Whether a row may be ended by this plugin, and why not when it may not.
 *
 * Two rows look endable but are not: a relay socket is served by a process that
 * is not the tunnel (ending it would break whatever else that relay carries and
 * leave the tunnel up), and a declared-only entry has no process at all.
 * @param tunnel - the row to test.
 * @returns `endable`, or the reason it is not.
 */
export function endability(tunnel: TunnelInfo): 'endable' | 'relay' | 'declared' | 'plugin' {
  if (tunnel.missing === true || tunnel.origin === 'declared') return 'declared'
  if (tunnel.origin === 'relay') return 'relay'
  if (tunnel.source !== 'external') return 'plugin'
  return tunnel.killable === true ? 'endable' : 'plugin'
}

/** Locale key for one health verdict. */
function healthLabel(health: TunnelHealth | undefined): string {
  switch (health) {
    case 'healthy': return tt('tunnel.health.healthy')
    case 'broken': return tt('tunnel.health.broken')
    case 'flapping': return tt('tunnel.health.flapping')
    case 'no-listener': return tt('tunnel.health.noListener')
    default: return tt('tunnel.health.unknown')
  }
}

/** The sentence that explains a verdict, shown as the row's tooltip. */
function healthHint(tunnel: TunnelInfo): string {
  if (tunnel.missing === true) return tt('tunnel.health.declaredMissing')
  switch (tunnel.health) {
    case 'broken': return tt('tunnel.health.brokenHint')
    case 'flapping': return tt('tunnel.health.flappingHint')
    case 'no-listener': return tt('tunnel.health.noListenerHint')
    default: return tunnel.healthDetail ?? ''
  }
}

/** Locale key for the source that produced a row. */
function originLabel(tunnel: TunnelInfo): string | undefined {
  switch (tunnel.origin) {
    case 'windows': return tt('tunnel.origin.windows')
    case 'posix': return tt('tunnel.origin.posix')
    case 'wsl': return tt('tunnel.origin.wsl')
    case 'relay': return tt('tunnel.origin.relay')
    case 'declared': return tt('tunnel.origin.declared')
    default: return undefined
  }
}

/**
 * Why the server refused to end a forward, in the operator's language.
 *
 * The server's `detail` is an English diagnostic meant for a log. Showing it raw
 * in a banner reads as an error, when "that process was already gone" is the
 * normal outcome of clicking a row that was rendered seconds ago.
 * @param failure - the refusal class the server returned.
 * @returns the matching sentence, or the generic one for an unknown class.
 */
export function endRefusalText(failure: string | undefined): string {
  switch (failure) {
    case 'gone': return tt('tunnel.endRefused.gone')
    case 'not-a-forwarder': return tt('tunnel.endRefused.notForwarder')
    case 'protected': return tt('tunnel.endRefused.protected')
    case 'not-endable': return tt('tunnel.endRefused.notEndable')
    default: return tt('tunnel.endRefused.denied')
  }
}

/** Tunnels tab props. */
export interface TunnelsTabProps {
  api: SshApi
  /** Pause automatic reads while the owning panel is closed, preserving form state. */
  active?: boolean
}

/** The tunnels tab. */
export function TunnelsTab({ api, active = true }: TunnelsTabProps) {
  const [hosts, setHosts] = useState<SshHostSummary[]>([])
  const [tunnels, setTunnels] = useState<TunnelInfo[] | null>(null)
  const [sources, setSources] = useState<TunnelSourceReport[]>([])
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [alias, setAlias] = useState('')
  const [remotePort, setRemotePort] = useState('')
  const [remoteHost, setRemoteHost] = useState('')
  const [localPort, setLocalPort] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<TunnelInfo | null>(null)
  /** Restrict the list to the rows proven not to forward. */
  const [invalidOnly, setInvalidOnly] = useState(false)

  // Hosts for the new-tunnel form (failure does not block tunnel listing).
  useEffect(() => {
    let disposed = false
    void (async () => {
      try {
        const list = await api.listHosts()
        if (!disposed) setHosts(list)
      } catch {
        // Tunnels may still exist; keep the list usable.
      }
    })()
    return () => { disposed = true }
  }, [api])

  // Live list with a TUNNEL_POLL_MS heartbeat while visible. Every load
  // carries a sequence number so stale responses never overwrite newer
  // state, and the list is diff-set so an unchanged poll tick keeps the
  // previous state reference (no wasted re-render).
  const seqRef = useRef(0)
  const automaticRead = useRef<{ running: boolean; resume?: () => void }>({ running: false })
  useEffect(() => {
    if (!active) return
    let disposed = false
    const read = automaticRead.current
    let timer: ReturnType<typeof setInterval> | undefined
    const load = async (): Promise<void> => {
      if (disposed || read.running || document.visibilityState === 'hidden') return
      read.running = true
      const seq = ++seqRef.current
      try {
        const result = await api.listTunnels()
        if (disposed || seq !== seqRef.current) return
        setTunnels(prev => diffTunnels(prev, result.tunnels) ?? prev)
        setSources(result.sources)
        setError(null)
      } catch (cause) {
        if (disposed || seq !== seqRef.current) return
        setError(errorMessage(cause))
      } finally {
        read.running = false
        const resume = read.resume
        read.resume = undefined
        resume?.()
      }
    }
    const resume = (): void => {
      if (disposed || document.visibilityState === 'hidden') return
      // Rapid close/reopen must not start more reads while the old effect's
      // request is pending. Keep only the latest visible refresh.
      if (read.running) read.resume = resume
      else void load()
    }
    const stop = (): void => {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') {
        stop()
        if (read.resume === resume) read.resume = undefined
      } else if (timer === undefined) {
        resume()
        timer = setInterval(() => { void load() }, TUNNEL_POLL_MS)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    onVisibility()
    return () => {
      disposed = true
      seqRef.current += 1
      if (read.resume === resume) read.resume = undefined
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [api, active])

  const refresh = async (): Promise<void> => {
    const seq = ++seqRef.current
    try {
      const result = await api.listTunnels()
      if (seq !== seqRef.current) return
      setTunnels(result.tunnels)
      setSources(result.sources)
      setError(null)
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(errorMessage(cause))
    }
  }

  const stopTunnel = async (tunnelId: string): Promise<void> => {
    try {
      await api.stopTunnel(tunnelId)
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const stopAll = async (): Promise<void> => {
    if (!window.confirm(tt('tunnel.stopAllConfirm'))) return
    setBusy(true)
    try {
      await api.stopAllTunnels(alias === '' ? undefined : alias)
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  /**
   * End one discovered forward by terminating its process.
   *
   * The confirmation names the pid and the port, because "end this tunnel" is
   * an irreversible act on a process that may also serve something else, and a
   * bare "are you sure" would not tell the operator which process they are
   * about to kill.
   */
  const endTunnel = async (tunnel: TunnelInfo): Promise<void> => {
    const pid = tunnel.pid
    if (pid === undefined) return
    const ok = window.confirm(tt('tunnel.endConfirm', { alias: tunnel.alias, localPort: tunnel.localPort, pid }))
    if (!ok) return
    setBusy(true)
    setNotice(null)
    try {
      const result = await api.endTunnel({
        pid,
        localPort: tunnel.localPort,
        origin: tunnel.origin ?? 'windows',
        ...(tunnel.distro === undefined ? {} : { distro: tunnel.distro }),
      })
      if (result.ok) {
        setNotice(tt('tunnel.endDone', { ended: 1, stopped: 0 }))
      } else {
        // A refusal is not a crash: "the process was already gone" is a normal
        // outcome and must read as one rather than as a mysterious failure.
        setError(tt('tunnel.endRefused', { reason: endRefusalText(result.failure) }))
      }
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  /** End every proven-invalid forward in one pass. */
  const endAllInvalid = async (): Promise<void> => {
    const targets = invalidTunnels(tunnels)
    if (targets.length === 0) {
      setNotice(tt('tunnel.endAllNone'))
      return
    }
    if (!window.confirm(tt('tunnel.endAllInvalidConfirm', { count: targets.length }))) return
    setBusy(true)
    setNotice(null)
    setError(null)
    try {
      const result = await api.endInvalidTunnels()
      if (result.failed === 0) {
        setNotice(tt('tunnel.endDone', { ended: result.ended, stopped: result.stoppedOwned }))
      } else {
        // A partial batch is a real outcome: some forwards were ended and some
        // resisted. Reporting only the failure count would read as "nothing
        // happened" and invite a second click on an already-depleted set.
        setError(tt('tunnel.endPartial', {
          ended: result.ended,
          failed: result.failed,
          reason: tt('tunnel.endPartialWhy'),
        }))
      }
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const start = async (): Promise<void> => {
    if (alias === '' || remotePort.trim() === '') return
    const remotePortNumber = Number(remotePort)
    const localPortNumber = localPort.trim() === '' ? undefined : Number(localPort)
    if (!Number.isInteger(remotePortNumber) || remotePortNumber < 1 || remotePortNumber > 65535) {
      setError(tt('form.portInvalid'))
      return
    }
    if (localPortNumber !== undefined && (!Number.isInteger(localPortNumber) || localPortNumber < 1 || localPortNumber > 65535)) {
      setError(tt('form.portInvalid'))
      return
    }
    setBusy(true)
    setNotice(null)
    try {
      const tunnel = await api.startTunnel({
        alias,
        remotePort: remotePortNumber,
        remoteHost: remoteHost.trim() === '' ? undefined : remoteHost.trim(),
        localPort: localPortNumber,
        name: name.trim() === '' ? undefined : name.trim(),
      })
      setNotice(tt('tunnel.started', { localPort: tunnel.localPort }))
      setRemotePort('')
      setRemoteHost('')
      setLocalPort('')
      setName('')
      await refresh()
    } catch (cause) {
      setError(tt('tunnel.failed', { error: errorMessage(cause) }))
    } finally {
      setBusy(false)
    }
  }

  const ownedExists = hasOwnedTunnels(tunnels)
  const all = tunnels ?? []
  const invalid = useMemo(() => invalidTunnels(tunnels), [tunnels])
  const visible = invalidOnly ? invalid : all
  const healthyCount = all.length - invalid.length
  // A source that could not be read makes the list incomplete, and saying so is
  // the difference between "no tunnels" and "could not look".
  const blind = sources.filter(source => !source.ok)

  return (
    <div className={css.tabBody}>
      <div className={css.controls}>
        {/* The count first: "12 条:正常 8,无效 4" answers the operator's actual
            question before any row is read. */}
        {tunnels !== null && all.length > 0 && (
          <span className={css.tunnelSummary} data-invalid={invalid.length > 0 ? 'true' : 'false'}>
            {invalid.length === 0
              ? tt('tunnel.summaryNone', { total: all.length })
              : tt('tunnel.summary', { total: all.length, healthy: healthyCount, invalid: invalid.length })}
          </span>
        )}
        {invalid.length > 0 && (
          <button
            type="button"
            className={css.dangerButton}
            disabled={busy}
            onClick={() => { void endAllInvalid() }}
          >
            {tt('tunnel.endAllInvalid')}
          </button>
        )}
        {/* Filter chips: two states, because "only the broken ones" is the
            reason the operator opened this tab after a link drop. */}
        <button
          type="button"
          className={css.filterChip}
          data-selected={invalidOnly ? 'false' : 'true'}
          onClick={() => { setInvalidOnly(false) }}
        >
          {tt('tunnel.filter.all')}
        </button>
        <button
          type="button"
          className={css.filterChip}
          data-selected={invalidOnly ? 'true' : 'false'}
          disabled={invalid.length === 0}
          onClick={() => { setInvalidOnly(true) }}
        >
          {tt('tunnel.filter.invalid')} ({invalid.length})
        </button>
        {/* "Stop all" can only act on forwards this plugin owns. When every row
            is an external process it would do nothing at all, so it is hidden
            rather than left there to disappoint the click. */}
        {ownedExists && (
          <button type="button" className={css.ghostButton} disabled={busy} onClick={() => { void stopAll() }}>{tt('tunnel.stopAll')}</button>
        )}
        <button type="button" className={css.ghostButton} onClick={() => { void refresh() }}>{tt('common.refresh')}</button>
      </div>
      {error !== null && <div className={css.banner} data-kind="error" role="alert">{error}</div>}
      {notice !== null && <div className={css.banner} data-kind="ok" role="status">{notice}</div>}
      {blind.length > 0 && (
        <div className={css.banner} data-kind="warn" role="status">
          {tt('tunnel.blind', { sources: blind.map(source => `${source.source}${source.detail === undefined ? '' : ` (${source.detail})`}`).join('; ') })}
        </div>
      )}
      {tunnels !== null && all.length === 0 && <div className={css.empty}>{tt('tunnel.empty')}</div>}
      {all.some(tunnel => tunnel.source === 'external') && (
        <div className={css.hint}>{tt('tunnel.externalHint')}</div>
      )}
      <div className={css.tunnelList}>
        {visible.map(tunnel => {
          const capable = endability(tunnel)
          return (
            <div
              key={tunnel.id}
              className={css.tunnelRow}
              data-state={tunnel.state}
              data-source={tunnel.source ?? 'plugin'}
              data-health={tunnel.health ?? 'unknown'}
            >
              <div className={css.tunnelInfo}>
                <div className={css.tunnelHeaderLine}>
                  {tunnel.name !== undefined && tunnel.name !== '' && (
                    <span className={css.tunnelName}>{tunnel.name}</span>
                  )}
                  <span className={css.tunnelEndpoint}>
                    {tunnel.alias}: 127.0.0.1:{tunnel.localPort} -&gt; {tunnel.remoteHost}:{tunnel.remotePort}
                  </span>
                  {/* The verdict sits next to the endpoint, not in an actions
                      column: it describes the forward, not an action on it. */}
                  <span
                    className={css.tunnelHealthBadge}
                    data-health={tunnel.health ?? 'unknown'}
                    title={healthHint(tunnel)}
                  >
                    {healthLabel(tunnel.health)}
                  </span>
                </div>
                {(Boolean(tunnel.description) || tunnel.source === 'external') && (
                  <div className={css.tunnelMetaLine}>
                    {tunnel.customRemark === true && (
                      <span className={css.tunnelRemarkTag}>{tt('tunnel.customRemark')}</span>
                    )}
                    {tunnel.description !== undefined && tunnel.description !== '' && (
                      <span className={css.tunnelDesc}>{tunnel.description}</span>
                    )}
                    {tunnel.source === 'external' && (
                      <span className={css.tunnelPid}>
                        {tt('tunnel.externalMeta', { pid: tunnel.pid ?? 0 })}
                        {originLabel(tunnel) === undefined ? '' : ` · ${originLabel(tunnel)}`}
                        {tunnel.distro === undefined ? '' : ` · ${tunnel.distro}`}
                      </span>
                    )}
                    {/* Three processes fighting over one port is a defect the
                        row must name, or the operator ends one and the port is
                        still served by the leftovers. */}
                    {tunnel.contenders !== undefined && tunnel.contenders > 1 && (
                      <span className={css.tunnelContention}>
                        {tt('tunnel.contended', { count: tunnel.contenders })}
                      </span>
                    )}
                  </div>
                )}
              </div>
              <div className={css.tunnelActions}>
                <button type="button" className={css.ghostButton} onClick={() => { setEditing(tunnel) }}>{tt('tunnel.edit')}</button>
                {capable === 'endable' && (
                  <button
                    type="button"
                    className={css.dangerButton}
                    disabled={busy}
                    title={tt('tunnel.endConfirm', { alias: tunnel.alias, localPort: tunnel.localPort, pid: tunnel.pid ?? 0 })}
                    onClick={() => { void endTunnel(tunnel) }}
                  >
                    {tt('tunnel.end')}
                  </button>
                )}
                {capable === 'relay' && (
                  <span className={css.tunnelHintTag} title={tt('tunnel.endRelayHint')}>{tt('tunnel.origin.relay')}</span>
                )}
                {capable === 'declared' && (
                  <span className={css.tunnelHintTag} title={tt('tunnel.endDeclaredHint')}>{tt('tunnel.origin.declared')}</span>
                )}
                {capable === 'plugin' && tunnel.source !== 'external' && (
                  <button type="button" className={css.ghostButton} onClick={() => { void stopTunnel(tunnel.id) }}>{tt('tunnel.stop')}</button>
                )}
              </div>
            </div>
          )
        })}
      </div>
      {invalidOnly && invalid.length === 0 && <div className={css.empty}>{tt('tunnel.summaryNone', { total: all.length })}</div>}
      {editing !== null && (
        <TunnelEditDialog
          api={api}
          tunnel={editing}
          onClose={() => { setEditing(null) }}
          onSaved={notice => {
            setEditing(null)
            setNotice(notice)
            setError(null)
            void refresh()
          }}
        />
      )}
      <div className={css.formCard}>
        <div className={css.formRow}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('tunnel.alias')}</span>
            <select className={css.input} value={alias} onChange={event => { setAlias(event.target.value) }}>
              <option value="">{tt('terminal.selectHost')}</option>
              {hosts.map(host => <option key={host.alias} value={host.alias}>{host.alias}</option>)}
            </select>
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('tunnel.remotePort')}</span>
            <input className={css.input} type="number" min={1} max={65535} value={remotePort} onChange={event => { setRemotePort(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('tunnel.remoteHost')}</span>
            <input className={css.input} value={remoteHost} placeholder={tt('tunnel.remoteHostHint')} onChange={event => { setRemoteHost(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('tunnel.localPort')}</span>
            <input className={css.input} type="number" min={1} max={65535} value={localPort} placeholder={tt('tunnel.localPortHint')} onChange={event => { setLocalPort(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('tunnel.name')}</span>
            <input className={css.input} value={name} placeholder={tt('tunnel.nameHint')} onChange={event => { setName(event.target.value) }} />
          </label>
        </div>
        <div>
          <button type="button" className={css.primaryButton} disabled={busy || alias === '' || remotePort.trim() === ''} onClick={() => { void start() }}>{tt('tunnel.start')}</button>
        </div>
      </div>
    </div>
  )
}