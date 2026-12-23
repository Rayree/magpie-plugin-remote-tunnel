import { createServer } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { _internal } from "./index.mjs"

const DEFAULT_PORT = 3476
const SERVICE_NAME = "magpie-remote-tunnel"
const TOKEN_HEADER = "x-magpie-remote-token"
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

function stateView(runtime, state, tunnel) {
  const enabled = Boolean(state?.enabled)
  const running = Boolean(tunnel && !tunnel.stopping && _internal.childIsRunning(tunnel.child) && _internal.childIsRunning(tunnel.proxy?.child))
  const phase = runtime.error ? "error" : runtime.stopRequested ? "stopping" : runtime.operation ? "starting" : running ? "running" : enabled ? "starting" : "off"
  return {
    service: SERVICE_NAME,
    phase,
    enabled,
    running,
    error: runtime.error || "",
    url: running ? tunnel.publicURL + "/v1" : "",
    modelCount: running ? tunnel.modelCount || 0 : 0,
    shortId: state?.shortId || tunnel?.shortId || "",
    workerURL: state?.workerURL || tunnel?.workerURL || "",
  }
}

async function inspect(runtime) {
  const state = await _internal.readState(runtime.options)
  let tunnel = runtime.tunnel
  if (!tunnel && state?.enabled && !runtime.operation) {
    tunnel = await _internal.resumeTunnel(runtime.instanceId, runtime.options)
    if (tunnel) runtime.tunnel = tunnel
  }
  return { state, tunnel }
}

function begin(runtime) {
  if (runtime.operation) return runtime.operation
  runtime.error = ""
  runtime.stopRequested = false
  runtime.operation = _internal.enableTunnel(runtime.instanceId, runtime.options)
    .then(async (tunnel) => {
      runtime.tunnel = tunnel
      runtime.error = ""
      if (runtime.stopRequested) {
        await _internal.disableTunnel(runtime.instanceId, runtime.options)
        runtime.tunnel = null
        runtime.stopRequested = false
      }
      return tunnel
    })
    .catch((error) => {
      runtime.tunnel = null
      runtime.error = normalizeError(error)
      throw error
    })
    .finally(() => { runtime.operation = null })
  runtime.operation.catch(() => {})
  return runtime.operation
}

async function end(runtime) {
  runtime.error = ""
  runtime.stopRequested = true
  if (runtime.operation) return
  await _internal.disableTunnel(runtime.instanceId, runtime.options)
  runtime.tunnel = null
  runtime.stopRequested = false
}

async function startPrevious(runtime) {
  const state = await _internal.readState(runtime.options)
  if (!state?.enabled || runtime.operation) return
  runtime.operation = (async () => {
    const resumed = await _internal.resumeTunnel(runtime.instanceId, runtime.options)
    if (resumed) {
      runtime.tunnel = resumed
      if (runtime.stopRequested) {
        await _internal.disableTunnel(runtime.instanceId, runtime.options)
        runtime.tunnel = null
        runtime.stopRequested = false
      }
      return resumed
    }
    return _internal.enableTunnel(runtime.instanceId, runtime.options).then(async (tunnel) => {
      runtime.tunnel = tunnel
      if (runtime.stopRequested) {
        await _internal.disableTunnel(runtime.instanceId, runtime.options)
        runtime.tunnel = null
        runtime.stopRequested = false
      }
      return tunnel
    })
  })().catch((error) => {
    runtime.tunnel = null
    runtime.error = normalizeError(error)
    throw error
  }).finally(() => { runtime.operation = null })
  runtime.operation.catch(() => {})
}

async function pageHTML(token) {
  const html = (await readAsset("index.html")).toString()
  return html.replaceAll("__MAGPIE_REMOTE_TUNNEL_VALUE__", token)
}

async function existingService(port) {
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/api/ping", { signal: AbortSignal.timeout(700) })
    if (!response.ok) return false
    const body = await response.json()
    return body?.service === SERVICE_NAME
  } catch {
    return false
  }
}

async function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = async (error) => {
      server.off("listening", onListening)
      if (error?.code === "EADDRINUSE" && await existingService(port)) resolve(false)
      else reject(error)
    }
    const onListening = () => {
      server.off("error", onError)
      resolve(true)
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, "127.0.0.1")
  })
}

async function handle(runtime, request, response) {
  const pathname = new URL(request.url || "/", "http://127.0.0.1").pathname
  if (request.method === "OPTIONS") {
    response.writeHead(204, corsHeaders(request))
    response.end()
    return
  }
  if (pathname === "/api/ping" && request.method === "GET") {
    json(response, 200, { service: SERVICE_NAME, ok: true }, request)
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
    if (tunnel && filter.enabled) view.modelCount = filter.modelIds.length
    json(response, 200, view, request)
    return
  }
  if (pathname === "/api/models" && request.method === "GET") {
    const [models, filter] = await Promise.all([
      _internal.listAvailableModels(runtime.options),
      _internal.readModelFilter(runtime.options),
    ])
    json(response, 200, { models, filter }, request)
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
    json(response, 200, { url: tunnel.publicURL + "/v1", key: tunnel.key, modelCount: tunnel.modelCount || 0, shortId: state?.shortId || tunnel.shortId }, request)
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
    operation: null,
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
  const owned = await listen(server, runtime.port)
  if (!owned) return { ok: true, port: runtime.port, reused: true }
  runtime.server = server
  instances.set(key, runtime)
  void startPrevious(runtime)
  return {
    ok: true,
    port: runtime.port,
    close: async () => {
      instances.delete(key)
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

