import { createServer } from "node:http"
import { createRequire } from "node:module"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { probePublicRoute } from "./plugin/edge-health.mjs"
import { _internal } from "./index.mjs"

const DEFAULT_PORT = 3476
const SERVICE_NAME = "magpie-remote-tunnel"
const VERSION = createRequire(import.meta.url)("./package.json").version
const TOKEN_HEADER = "x-magpie-remote-token"
const ROUTE_RECHECK_MS = 5_000
const ROUTE_ERROR_RECHECK_MS = 2_000
const here = path.dirname(fileURLToPath(import.meta.url))
const instances = new Map()

function servicePort(options = {}) {
  const port = Number(options.port)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT
}

function corsHeaders(request) {
  const origin = String(request?.headers?.origin || "")
  const allowed = origin === "null" || /^(?:https?:|wails:)\/\//i.test(origin) ? origin || "null" : "null"
  return {
    "access-control-allow-origin": allowed,
    "access-control-allow-headers": TOKEN_HEADER + ", content-type",
    "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
    vary: "Origin",
  }
}

function json(response, status, body, request) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...corsHeaders(request),
  })
  response.end(JSON.stringify(body))
}

function tokenMatches(request, token) {
  const got = Buffer.from(String(request.headers[TOKEN_HEADER] || ""))
  const want = Buffer.from(token)
  return got.length === want.length && timingSafeEqual(got, want)
}

function normalizeError(error) {
  return error instanceof Error ? error.message : String(error || "未知错误")
}

async function readRequestJSON(request, limit = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw new Error("模型筛选请求内容过大。")
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw new Error("模型筛选请求不是有效 JSON。")
  }
}

async function readAsset(name) {
  return readFile(path.join(here, "ui", name))
}

// Poll only while the control page is being used. A successful check can
// become stale even when cloudflared and its public hostname stay the same.
function checkPublicRoute(tunnel) {
  const now = Date.now()
  let check = tunnel.routeCheck
  if (!check || check.url !== tunnel.url || check.publicURL !== tunnel.publicURL) {
    check = { url: tunnel.url, publicURL: tunnel.publicURL, started: now, next: now, ready: false, error: "", requestId: 0 }
    tunnel.routeCheck = check
  }
  if (now >= check.next) {
    check.next = Infinity
    const requestId = ++check.requestId
    void probePublicRoute(check.publicURL).then(error => {
      if (tunnel.stopping || tunnel.routeCheck !== check || check.requestId !== requestId ||
          tunnel.url !== check.url || tunnel.publicURL !== check.publicURL) return
      if (error && check.ready) check.started = Date.now()
      check.error = error
      check.ready = !error
      check.next = Date.now() + (error && Date.now() - check.started < 60000 ? ROUTE_ERROR_RECHECK_MS : ROUTE_RECHECK_MS)
    })
  }
  return check
}

// Magpie may finish loading other providers after our tunnel has started.
// Share the current local catalog across page polls without holding up status.
function readCatalog(runtime) {
  if (runtime.catalogRead) return runtime.catalogRead
  if (runtime.catalog && Date.now() < runtime.catalogNext) return Promise.resolve(runtime.catalog)
  runtime.catalogRead = _internal.listAvailableModels(runtime.options)
    .then(models => {
      if (JSON.stringify(runtime.catalog) !== JSON.stringify(models)) runtime.catalogVersion++
      runtime.catalog = models
      runtime.catalogNext = Date.now() + 15000
      runtime.catalogError = ""
      return models
    })
    .catch(error => {
      runtime.catalogNext = Date.now() + 5000
      runtime.catalogError = normalizeError(error)
      throw error
    })
    .finally(() => { runtime.catalogRead = null })
  return runtime.catalogRead
}

function visibleCount(runtime, tunnel, filter) {
  if (!runtime.catalog) return filter.enabled ? filter.modelIds.length : tunnel.modelCount || 0
  if (!filter.enabled) return runtime.catalog.length
  const allowed = new Set(filter.modelIds)
  return runtime.catalog.filter(model => allowed.has(model.id)).length
}

function stateView(runtime, state, tunnel) {
  const enabled = Boolean(state?.enabled)
  const active = tunnel && !tunnel.stopping && _internal.childIsRunning(tunnel.child) && _internal.childIsRunning(tunnel.proxy?.child)
  let phase = enabled ? "starting" : "off"
  let routeError = ""
  if (runtime.error) phase = "error"
  else if (runtime.stopRequested) phase = "stopping"
  else if (runtime.operation) phase = "starting"
  else if (tunnel && !tunnel.stopping && _internal.childIsRunning(tunnel.proxy?.child) &&
      (!active || tunnel.exited || tunnel.routePending || tunnel.edgeConnected === false || tunnel.edgeConnected === null ||
        (tunnel.edgeCheckedAt && Date.now() - tunnel.edgeCheckedAt > 6000))) {
    tunnel.routeCheck = null
    phase = "recovering"
    routeError = tunnel.edgeError || (active ? "正在确认隧道连接" : "隧道进程已退出")
  }
  else if (active) {
    const check = checkPublicRoute(tunnel)
    routeError = check.error
    if (check.ready) phase = "running"
    else phase = Date.now() - check.started < 60000 ? "checking" : "unverified"
  }
  return {
    service: SERVICE_NAME,
    phase,
    enabled,
    running: phase === "running",
    routeError,
    error: runtime.error || "",
    retryMessage: runtime.retryMessage,
    url: (active || phase === "recovering") && tunnel.publicURL ? tunnel.publicURL + "/v1" : "",
    modelCount: active ? tunnel.modelCount || 0 : 0,
    shortId: state?.shortId || tunnel?.shortId || "",
    workerURL: state?.workerURL || tunnel?.workerURL || "",
  }
}

async function inspect(runtime) {
  const state = await _internal.readState(runtime.options)
  let tunnel = runtime.tunnel
  if (!tunnel && state?.enabled && !runtime.operation && !runtime.stopRequested) {
    tunnel = await _internal.resumeTunnel(runtime.instanceId, runtime.options)
    if (tunnel) runtime.tunnel = tunnel
  }
  return { state, tunnel }
}

async function launch(runtime, signal) {
  try {
    runtime.tunnel = await _internal.enableTunnel(runtime.instanceId, runtime.options, {
      signal,
      onRetry(stage, attempt, total) {
        runtime.retryMessage = stage + "时网络连接中断，正在重试（" + attempt + "/" + total + "）…"
      },
    })
  } catch (error) {
    if (!signal.aborted) throw error
  }
  // Stop can arrive during a retry delay, a fresh start or adoption of an existing tunnel.
  if (signal.aborted) {
    await _internal.disableTunnel(runtime.instanceId, runtime.options)
    runtime.tunnel = null
  }
}

function begin(runtime) {
  if (runtime.operation || runtime.stopRequested) return
  runtime.error = ""
  runtime.controller = new AbortController()
  runtime.operation = launch(runtime, runtime.controller.signal)
    .catch((error) => {
      runtime.tunnel = null
      runtime.error = normalizeError(error)
    })
    .finally(() => {
      runtime.operation = null
      runtime.controller = null
      runtime.stopRequested = false
      runtime.retryMessage = ""
    })
}

async function end(runtime) {
  if (runtime.stopRequested) return
  runtime.error = ""
  runtime.stopRequested = true
  if (runtime.operation) {
    runtime.controller.abort()
    return
  }
  try {
    await _internal.disableTunnel(runtime.instanceId, runtime.options)
    runtime.tunnel = null
  } finally {
    runtime.stopRequested = false
  }
}

async function startPrevious(runtime) {
  const state = await _internal.readState(runtime.options)
  if (state?.enabled) begin(runtime)
}

async function pageHTML(token) {
  const html = (await readAsset("index.html")).toString()
  return html.replaceAll("__MAGPIE_REMOTE_TUNNEL_VALUE__", token)
}

async function existingService(port) {
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/api/ping", { redirect: "error", signal: AbortSignal.timeout(700) })
    if (!response.ok) return false
    const body = await response.json()
    return body?.service === SERVICE_NAME
  } catch {
    return false
  }
}

function bind(server, port) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      server.off("listening", onListening)
      server.off("error", onError)
      reject(error)
    }
    const onListening = () => {
      server.off("error", onError)
      resolve(true)
    }
    server.once("error", onError)
    server.once("listening", onListening)
    try { server.listen(port, "127.0.0.1") }
    catch (error) { onError(error) }
  })
}

async function listen(server, port) {
  try {
    return await bind(server, port)
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error
    if (await existingService(port)) return false
    // The old host may have released the port between bind and ping.
    return bind(server, port)
  }
}

async function handle(runtime, request, response) {
  const pathname = new URL(request.url || "/", "http://127.0.0.1").pathname
  if (request.method === "OPTIONS") {
    response.writeHead(204, corsHeaders(request))
    response.end()
    return
  }
  if (pathname === "/api/ping" && request.method === "GET") {
    json(response, 200, { service: SERVICE_NAME, version: VERSION, ok: true }, request)
    return
  }
  if (pathname.startsWith("/api/") && !tokenMatches(request, runtime.token)) {
    json(response, 401, { error: "远程透传控制令牌无效。" }, request)
    return
  }
  if (pathname === "/api/status" && request.method === "GET") {
    const { state, tunnel } = await inspect(runtime)
    const view = stateView(runtime, state, tunnel)
    const filter = await _internal.readModelFilter(runtime.options)
    view.modelFilter = filter
    if (Date.now() >= runtime.catalogNext) void readCatalog(runtime).catch(() => {})
    if (view.url) view.modelCount = visibleCount(runtime, tunnel, filter)
    view.catalogVersion = runtime.catalogVersion
    view.catalogError = runtime.catalogError
    json(response, 200, view, request)
    return
  }
  if (pathname === "/api/models" && request.method === "GET") {
    try {
      const [models, filter] = await Promise.all([
        readCatalog(runtime),
        _internal.readModelFilter(runtime.options),
      ])
      json(response, 200, { models, filter, catalogVersion: runtime.catalogVersion }, request)
    } catch (error) {
      json(response, 503, { error: normalizeError(error) }, request)
    }
    return
  }
  if (pathname === "/api/filter" && request.method === "PUT") {
    try {
      const requested = await readRequestJSON(request)
      const filter = await _internal.saveModelFilter(runtime.options, requested)
      json(response, 200, { filter }, request)
    } catch (error) {
      json(response, 400, { error: normalizeError(error) }, request)
    }
    return
  }
  if (pathname === "/api/start" && request.method === "POST") {
    begin(runtime)
    json(response, 202, { ok: true, phase: "starting" }, request)
    return
  }
  if (pathname === "/api/stop" && request.method === "POST") {
    try {
      await end(runtime)
      json(response, runtime.operation ? 202 : 200, { ok: true, phase: runtime.operation ? "stopping" : "off" }, request)
    } catch (error) {
      runtime.error = normalizeError(error)
      json(response, 500, { error: runtime.error }, request)
    }
    return
  }
  if (pathname === "/api/connection" && request.method === "GET") {
    const { state, tunnel } = await inspect(runtime)
    if (!tunnel || !tunnel.publicURL || tunnel.stopping) {
      json(response, 409, { error: "远程透传尚未就绪。" }, request)
      return
    }
    const filter = await _internal.readModelFilter(runtime.options)
    json(response, 200, { url: tunnel.publicURL + "/v1", key: tunnel.key, modelCount: visibleCount(runtime, tunnel, filter), shortId: state?.shortId || tunnel.shortId }, request)
    return
  }
  if (pathname === "/" || pathname === "/index.html") {
    const serviceOrigin = "http://127.0.0.1:" + runtime.port
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // The desktop page is framed from wails://localhost. WebKit does not
      // treat a bare wildcard as allowing that custom scheme.
      // The page remains inside Magpie's sandboxed iframe after it
      // navigates here, so its origin is opaque. WebKit does not consider
      // that origin to match connect-src 'self'. Name the loopback service
      // explicitly so the status fetch is allowed in the desktop window.
      "content-security-policy": "default-src 'self'; script-src 'self' 'nonce-" + runtime.token + "'; connect-src 'self' " + serviceOrigin + "; style-src 'self' 'unsafe-inline'; frame-ancestors * wails:",
      "x-content-type-options": "nosniff",
    })
    response.end(await pageHTML(runtime.token))
    return
  }
  if (pathname === "/app.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" })
    response.end(await readAsset("app.js"))
    return
  }
  response.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
  response.end("Not found")
}

export async function startControlServer(_input, options = {}) {
  const instanceId = _internal.instanceIdFor(options)
  const key = instanceId + ":" + servicePort(options)
  const previous = instances.get(key)
  if (previous) return { ok: true, port: previous.port }

  const runtime = {
    instanceId,
    options,
    token: randomBytes(32).toString("hex"),
    tunnel: null,
    catalog: null,
    catalogVersion: 0,
    catalogNext: 0,
    catalogError: "",
    operation: null,
    controller: null,
    retryMessage: "",
    stopRequested: false,
    error: "",
    port: servicePort(options),
  }
  const server = createServer((request, response) => {
    Promise.resolve(handle(runtime, request, response)).catch((error) => {
      runtime.error = normalizeError(error)
      if (!response.headersSent) json(response, 500, { error: runtime.error })
      else response.destroy()
    })
  })
  instances.set(key, runtime)
  let timer
  let closed = false
  // Magpie can start a replacement host before retiring the owner of the page service.
  // A successful ping only proves that the old host is still alive at this instant.
  function waitForHandoff() {
    if (closed) return
    timer = setTimeout(async () => {
      if (await existingService(runtime.port)) return waitForHandoff()
      if (closed) return
      try {
        await claim()
      } catch {
        waitForHandoff()
      }
    }, 1000)
    timer.unref?.()
  }
  async function claim() {
    const owned = await listen(server, runtime.port)
    if (closed) {
      if (owned) server.close()
    } else if (owned) {
      void startPrevious(runtime)
    } else {
      waitForHandoff()
    }
    return owned
  }
  let owned
  try {
    owned = await claim()
  } catch (error) {
    instances.delete(key)
    throw error
  }
  return {
    ok: true,
    port: runtime.port,
    reused: !owned,
    close: async () => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      instances.delete(key)
      if (server.listening) await new Promise(resolve => server.close(resolve))
    },
  }
}

