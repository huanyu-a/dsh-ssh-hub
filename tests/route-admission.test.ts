/**
 * Every route in the family, behind the connection fence.
 *
 * The unit tests prove the admission decision; this proves the *coverage* of it,
 * over real HTTP against the real handlers. That distinction matters because the
 * original defect was not a wrong decision — it was a correct decision applied
 * to nothing. A denial test for one hand-picked route would have passed while
 * the other twenty answered 200.
 *
 * So the central case iterates every route `makeRoutes` returns and asserts a
 * rejection for each, which is what makes a future route that forgets the guard
 * fail here instead of shipping.
 */
import { createServer, type Server, type IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeRoutes } from '../src/routes.ts'
import { HostStore } from '../src/store.ts'
import { SshEngine } from '../src/engine.ts'
import type { ConnectionFence } from '../src/admission.ts'

let dir = ''
let store: HostStore
let engine: SshEngine
let server: Server | undefined
let baseUrl = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-hub-admission-'))
  store = new HostStore(join(dir, 'hosts.json'))
  engine = new SshEngine(store)
})

afterEach(async () => {
  await new Promise<void>(resolve => {
    if (server === undefined) { resolve(); return }
    server.close(() => { resolve() })
    server.closeAllConnections?.()
  })
  server = undefined
  engine.dispose?.()
  rmSync(dir, { recursive: true, force: true })
})

/** Serve one route family with a fixed fence verdict on a loopback port. */
async function serve(rejection: number | undefined): Promise<{
  routes: ReturnType<typeof makeRoutes>['routes']
  upgrade: ReturnType<typeof makeRoutes>['upgrade']
  server: Server
  base: string
}> {
  const connection: ConnectionFence = { requestRejection: () => rejection }
  const built = makeRoutes({ store, engine, connection, stagingDir: join(dir, 'staging') })
  const http = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    const route = built.routes.find(candidate => candidate.kind === 'exact' && candidate.path === pathname)
    if (route === undefined || route.kind !== 'exact') {
      res.statusCode = 404
      res.end('{"error":"no route"}')
      return
    }
    void Promise.resolve(route.handler(req, res)).catch(() => {
      if (!res.headersSent) res.statusCode = 500
      res.end()
    })
  })
  // The terminal upgrade is its own surface; wire it so the handshake test can
  // reach the real handler instead of a stub.
  http.on('upgrade', (req, socket, head) => { built.upgrade.handler(req, socket as Socket, head) })
  await new Promise<void>(resolve => { http.listen(0, '127.0.0.1', () => { resolve() }) })
  const address = http.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { ...built, server: http, base: `http://127.0.0.1:${String(address.port)}` }
}

/** Every route answered with the expected status, regardless of its own logic. */
async function probeAll(routes: ReturnType<typeof makeRoutes>['routes'], base: string): Promise<Array<{ path: string; status: number }>> {
  const results: Array<{ path: string; status: number }> = []
  for (const route of routes) {
    // POST with a harmless body: admission runs before any handler logic, so a
    // route that answered 200 here would be one that never consulted the fence.
    const response = await fetch(`${base}${route.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"action":"list"}',
    })
    results.push({ path: route.path, status: response.status })
    await response.arrayBuffer()
  }
  return results
}

describe('every route is behind the connection fence', () => {
  it('refuses all of them with 401 when the caller is not authenticated', async () => {
    const harness = await serve(401)
    server = harness.server
    const results = await probeAll(harness.routes, harness.base)
    // The assertion names the offenders, so a new unguarded route reports itself
    // by path instead of as a bare count.
    const leaked = results.filter(result => result.status !== 401)
    expect(leaked.map(leakedRoute => `${leakedRoute.path} -> ${String(leakedRoute.status)}`)).toEqual([])
    expect(results.length).toBeGreaterThan(15)
  })

  it('refuses all of them with 403 when the authority is not trusted', async () => {
    const harness = await serve(403)
    server = harness.server
    const results = await probeAll(harness.routes, harness.base)
    expect(results.filter(result => result.status !== 403)).toEqual([])
  })

  it('refuses all of them with 503 when the composition cannot authenticate', async () => {
    // No `connection` at all: a composition without the web UI. Refusing beats
    // treating "nobody can vouch for this caller" as "nobody objected".
    const built = makeRoutes({ store, engine, stagingDir: join(dir, 'staging') })
    const http = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
      const route = built.routes.find(candidate => candidate.kind === 'exact' && candidate.path === pathname)
      if (route === undefined || route.kind !== 'exact') { res.statusCode = 404; res.end(); return }
      void Promise.resolve(route.handler(req, res)).catch(() => { if (!res.headersSent) res.statusCode = 500; res.end() })
    })
    await new Promise<void>(resolve => { http.listen(0, '127.0.0.1', () => { resolve() }) })
    server = http
    const address = http.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const results = await probeAll(built.routes, `http://127.0.0.1:${String(address.port)}`)
    expect(results.filter(result => result.status !== 503)).toEqual([])
  })
})

describe('admitted callers still get through', () => {
  it('answers an admitted request, so the fence is a gate and not a wall', async () => {
    const harness = await serve(undefined)
    server = harness.server
    // `monitor` with no monitor mounted is the lightest dependency-free read.
    const response = await fetch(`${harness.base}/api/dsh-ssh/monitor`)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('enabled')
  })

  it('still enforces the loopback fence on an admitted request from elsewhere', async () => {
    // The two halves are independent: the composition admitting a caller does
    // not make a non-local authority local.
    const harness = await serve(undefined)
    server = harness.server
    const port = Number(harness.base.split(':').at(-1))
    const line = await rawStatusLine(port, [
      'GET /api/dsh-ssh/monitor HTTP/1.1',
      `Host: evil.example.com:${String(port)}`,
      '', '',
    ].join('\r\n'))
    expect(line).toContain('403')
  })

  it('still refuses a request carrying a forwarding header', async () => {
    // A reverse proxy in front of this host makes both the socket address and
    // the Host describe the proxy; the forwarded marker is what says a hop
    // stands in between.
    const harness = await serve(undefined)
    server = harness.server
    const port = Number(harness.base.split(':').at(-1))
    const line = await rawStatusLine(port, [
      'GET /api/dsh-ssh/monitor HTTP/1.1',
      `Host: 127.0.0.1:${String(port)}`,
      'X-Forwarded-For: 203.0.113.9',
      '', '',
    ].join('\r\n'))
    expect(line).toContain('403')
  })
})

/**
 * Send one raw HTTP request and report its status line.
 *
 * `fetch` cannot be used for the Host-header cases: `host` is a forbidden header
 * name there, so the override is silently dropped and the request goes out with
 * the real authority — which would test the opposite of what is intended. A raw
 * socket sends exactly the bytes written.
 */
async function rawStatusLine(port: number, request: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const client = new Socket()
    let data = ''
    let settled = false
    const settle = (value: string): void => {
      if (settled) return
      settled = true
      client.destroy()
      resolve(value)
    }
    client.on('data', chunk => {
      data += String(chunk)
      // The status line is the first line; nothing else is needed.
      if (data.includes('\r\n')) settle(data.split('\r\n')[0] ?? '')
    })
    client.on('close', () => { settle(data.split('\r\n')[0] ?? '<no response>') })
    client.on('error', reject)
    client.connect(port, '127.0.0.1', () => { client.write(request) })
    setTimeout(() => { settle('<timeout>') }, 3000)
  })
}

/** One raw HTTP upgrade attempt, returning the server's status line. */
async function upgradeStatusLine(port: number): Promise<string> {
  return rawStatusLine(port, [
    'GET /api/dsh-ssh/terminal?alias=box HTTP/1.1',
    `Host: 127.0.0.1:${String(port)}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    '', '',
  ].join('\r\n'))
}

describe('the terminal upgrade takes the same admission', () => {
  it('refuses the handshake with 401 before any PTY is opened', async () => {
    // The most privileged surface in the plugin: an interactive shell on a
    // remote server. A fence that covered HTTP but not the upgrade would still
    // hand out shells.
    const harness = await serve(401)
    server = harness.server
    const port = Number(harness.base.split(':').at(-1))
    const line = await upgradeStatusLine(port)
    expect(line).toContain('401')
    expect(line).not.toContain('101')
  })
})