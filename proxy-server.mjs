import http from "node:http"
import { readFile } from "node:fs/promises"
import { timingSafeEqual } from "node:crypto"
import { pathToFileURL } from "node:url"

const MODEL_API_PREFIXES = ["/v1", "/v1beta", "/api/v1", "/api/v1beta", "/responses", "/codex"]
const REQUEST_HOP_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "x-forwarded-for",
  "x-real-ip",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-forwarded-prefix",
  "x-9r-real-ip",
  "x-9r-via-proxy",
  "x-9r-peer-token",
  "host",
  "connection",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "keep-alive",
  "te",
  "trailer",
  "expect",
])
const RESPONSE_HOP_HEADERS = new Set([
  "connection",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "keep-alive",
  "te",
  "trailer",
])

function isLoopback(address) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1"
}

function sameSecret(expectedValue, suppliedValue) {
  const expected = Buffer.from(String(expectedValue || ""))
  const supplied = Buffer.from(String(suppliedValue || ""))
  const matches = expected.length === supplied.length && expected.length > 0 && timingSafeEqual(expected, supplied)
  expected.fill(0)
  supplied.fill(0)
  return matches
}

function suppliedKey(request, url) {
  const authorization = request.headers.authorization || ""
  if (/^Bearer\s+/i.test(authorization)) return authorization.replace(/^Bearer\s+/i, "")
  if (/^ApiKey\s+/i.test(authorization)) return authorization.replace(/^ApiKey\s+/i, "")
  if (request.headers["x-api-key"]) return String(request.headers["x-api-key"])
  if (request.headers["x-goog-api-key"]) return String(request.headers["x-goog-api-key"])
  return url.searchParams.get("key") || ""
}

function isModelApiPath(pathname) {
  return MODEL_API_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(prefix + "/"))
}

function upstreamHeaders(headers, gatewayKey) {
  const result = {}
  for (const [name, value] of Object.entries(headers)) {
    const normalizedName = name.toLowerCase()
    if (!REQUEST_HOP_HEADERS.has(normalizedName) && !normalizedName.startsWith("x-9r-")) result[normalizedName] = value
  }
  result.authorization = "Bearer " + gatewayKey
  result.host = "127.0.0.1"
  result.connection = "close"
  return result
}

function downstreamHeaders(headers) {
  const result = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!RESPONSE_HOP_HEADERS.has(name)) result[name] = value
  }
  return result
}

function isValidPort(value) {
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port < 65536
}

export function createRemoteProxyServer(config, dependencies = {}) {
  const transport = dependencies.http || http
  const server = transport.createServer((request, response) => {
    let url
    try { url = new URL(request.url, "http://magpie-remote.local") }
    catch { response.writeHead(400).end(); return }

    if (url.pathname === "/_magpie_remote_health" && isLoopback(request.socket.remoteAddress)) {
      response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }).end("ok")
      return
    }
    if (url.pathname === "/_magpie_remote_health") {
      response.writeHead(404, { "cache-control": "no-store" }).end()
      return
    }

    if (!isModelApiPath(url.pathname)) {
      response.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" }).end('{"error":"Not found"}')
      return
    }
    if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(request.method)) {
      response.writeHead(405, { allow: "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS", "cache-control": "no-store" }).end()
      return
    }
    if (!sameSecret(config.remoteKey, suppliedKey(request, url))) {
      response.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer", "cache-control": "no-store" }).end('{"error":"Remote Magpie key required"}')
      return
    }

    url.searchParams.delete("key")
    const upstreamPath = url.pathname + url.search
    const normalizedHeaders = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]))
    const requestHeaders = upstreamHeaders(normalizedHeaders, config.gatewayKey)
    if (request.headers["content-length"] !== undefined) requestHeaders["content-length"] = request.headers["content-length"]
    const upstream = transport.request({
      host: "127.0.0.1",
      port: Number(config.gatewayPort),
      method: request.method,
      path: upstreamPath,
      headers: requestHeaders,
    }, result => {
      response.writeHead(result.statusCode || 502, downstreamHeaders(result.headers))
      result.pipe(response)
    })
    upstream.once("error", error => {
      if (!response.headersSent) response.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" })
      response.end(error?.code === "ECONNREFUSED" || error?.code === "EHOSTUNREACH"
        ? '{"error":"Magpie gateway unavailable"}'
        : '{"error":"Magpie upstream request failed"}')
    })
    request.once("aborted", () => upstream.destroy())
    response.once("close", () => { if (!response.writableEnded) upstream.destroy() })
    request.pipe(upstream)
  })
  return server
}

async function run() {
  const configPath = process.argv[2]
  if (!configPath) throw new Error("Proxy configuration path is required")
  const config = JSON.parse(await readFile(configPath, "utf8"))
  if (!config.gatewayKey || !config.remoteKey || !isValidPort(config.gatewayPort)) {
    throw new Error("Proxy configuration is incomplete")
  }
  const server = createRemoteProxyServer(config)
  server.listen(Number(config.proxyPort) || 0, "127.0.0.1", () => {
    process.stdout.write("MAGPIE_REMOTE_PROXY_READY " + server.address().port + "\n")
  })
  const shutdown = () => server.close(() => process.exit(0))
  process.once("SIGTERM", shutdown)
  process.once("SIGINT", shutdown)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(error => {
    process.stderr.write("Magpie Remote proxy failed: " + error.message + "\n")
    process.exitCode = 1
  })
}
