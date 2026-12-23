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

async function readModelFilter(config) {
  if (!config.modelFilterPath) return { enabled: false, modelIds: [] }
  try {
    const filter = JSON.parse(await readFile(config.modelFilterPath, "utf8"))
    const modelIds = Array.isArray(filter.modelIds)
      ? [...new Set(filter.modelIds.filter(id => typeof id === "string" && id.trim()).map(id => id.trim()))]
      : []
    return { enabled: filter.enabled === true, modelIds }
  } catch (error) {
    if (error?.code === "ENOENT") return { enabled: false, modelIds: [] }
    throw error
  }
}

function jsonError(response, status, message) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  response.end(JSON.stringify({ error: message }))
}

function isModelListPath(pathname) {
  return /(?:^|\/)models$/.test(pathname)
}

function modelFromBody(body, contentType = "") {
  if (!body.length) return ""
  const multipart = contentType.match(/(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i)
  if (contentType.toLowerCase().startsWith("multipart/form-data") && multipart) {
    const boundary = Buffer.from("--" + (multipart[1] || multipart[2]))
    const headerSeparator = Buffer.from("\r\n\r\n")
    let offset = 0
    while (true) {
      const partStart = body.indexOf(boundary, offset)
      if (partStart < 0) return ""
      const headersStart = partStart + boundary.length + 2
      const headersEnd = body.indexOf(headerSeparator, headersStart)
      if (headersEnd < 0) return ""
      const headers = body.toString("utf8", headersStart, headersEnd)
      const contentStart = headersEnd + headerSeparator.length
      const nextPart = body.indexOf(boundary, contentStart)
      if (nextPart < 0) return ""
      if (/content-disposition:[^\r\n]*\bname="model"/i.test(headers)) {
        const contentEnd = body[nextPart - 2] === 13 && body[nextPart - 1] === 10 ? nextPart - 2 : nextPart
        return body.toString("utf8", contentStart, contentEnd)
      }
      offset = nextPart
    }
  }
  try {
    const parsed = JSON.parse(body.toString("utf8"))
    return typeof parsed.model === "string" ? parsed.model : ""
  } catch {
    return ""
  }
}

function isModelGenerationPath(pathname) {
  return /(?:^|\/)(?:chat\/completions|completions|responses(?:\/.*)?|embeddings|messages|images\/(?:generations|edits|variations)|audio\/(?:speech|transcriptions|translations)|rerank)$/.test(pathname)
}

function bodyLimitExceeded(request, limit = 64 * 1024 * 1024) {
  const length = Number(request.headers["content-length"])
  return Number.isFinite(length) && length > limit
}

export function createRemoteProxyServer(config, dependencies = {}) {
  const transport = dependencies.http || http
  const server = transport.createServer(async (request, response) => {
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

    let modelFilter
    try { modelFilter = await readModelFilter(config) }
    catch { jsonError(response, 503, "Remote model filter is unavailable"); return }
    const filterEnabled = modelFilter.enabled
    const allowedModels = new Set(modelFilter.modelIds)
    if (filterEnabled && isModelListPath(url.pathname) && request.method !== "GET") {
      jsonError(response, 403, "Remote access to model catalog changes is disabled"); return
    }
    const modelPath = url.pathname.match(/(?:^|\/)models\/([^/:]+)(?::[^/]+)?$/)?.[1]
    if (filterEnabled && modelPath) {
      let requestedModel
      try { requestedModel = decodeURIComponent(modelPath) }
      catch { jsonError(response, 400, "Requested model path is invalid"); return }
      if (!allowedModels.has(requestedModel)) {
        jsonError(response, 403, "Requested model is not enabled for remote access"); return
      }
    }
    const queryModel = url.searchParams.get("model")
    if (filterEnabled && queryModel && !allowedModels.has(queryModel)) {
      jsonError(response, 403, "Requested model is not enabled for remote access"); return
    }

    const isJSONBody = filterEnabled && request.headers["content-type"]?.toLowerCase().includes("application/json")
    const modelGenerationRequest = filterEnabled && isModelGenerationPath(url.pathname) && request.method !== "GET" && request.method !== "HEAD"
    const shouldBufferRequest = (isJSONBody || modelGenerationRequest) && request.method !== "GET" && request.method !== "HEAD"
    if (shouldBufferRequest && bodyLimitExceeded(request)) {
      request.resume()
      jsonError(response, 413, "Request body is too large for remote model filtering")
      return
    }

    let requestBody = null
    if (shouldBufferRequest) {
      const chunks = []
      let totalBytes = 0
      const bodyLimit = 64 * 1024 * 1024
      try {
        for await (const chunk of request) {
          totalBytes += chunk.length
          if (totalBytes > bodyLimit) {
            jsonError(response, 413, "Request body is too large for remote model filtering")
            return
          }
          chunks.push(chunk)
        }
      } catch {
        jsonError(response, 400, "Request body could not be read")
        return
      }
      requestBody = Buffer.concat(chunks)
      const requestedModel = modelFromBody(requestBody, request.headers["content-type"] || "")
      if ((modelGenerationRequest && !requestedModel) || (requestedModel && !allowedModels.has(requestedModel))) {
        jsonError(response, 403, "Requested model is not enabled for remote access")
        return
      }
    }

    url.searchParams.delete("key")
    const upstreamPath = url.pathname + url.search
    const normalizedHeaders = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]))
    const requestHeaders = upstreamHeaders(normalizedHeaders, config.gatewayKey)
    if (requestBody) requestHeaders["content-length"] = String(requestBody.length)
    if (filterEnabled && isModelListPath(url.pathname)) requestHeaders["accept-encoding"] = "identity"
    const upstream = transport.request({
      host: "127.0.0.1",
      port: Number(config.gatewayPort),
      method: request.method,
      path: upstreamPath,
      headers: requestHeaders,
    }, result => {
      const headers = downstreamHeaders(result.headers)
      if (!filterEnabled || !isModelListPath(url.pathname) || request.method !== "GET" || (result.statusCode || 502) < 200 || (result.statusCode || 502) >= 300) {
        response.writeHead(result.statusCode || 502, headers)
        result.pipe(response)
        return
      }
      const chunks = []
      result.on("data", chunk => chunks.push(chunk))
      result.once("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
          if (Array.isArray(body.data)) body.data = body.data.filter(model => allowedModels.has(model?.id))
          const filteredBody = Buffer.from(JSON.stringify(body))
          delete headers["content-length"]
          headers["content-length"] = String(filteredBody.length)
          response.writeHead(result.statusCode || 502, headers)
          response.end(filteredBody)
        } catch {
          jsonError(response, 502, "Magpie returned an invalid model catalog")
        }
      })
    })
    upstream.once("error", error => {
      if (!response.headersSent) response.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" })
      response.end(error?.code === "ECONNREFUSED" || error?.code === "EHOSTUNREACH"
        ? '{"error":"Magpie gateway unavailable"}'
        : '{"error":"Magpie upstream request failed"}')
    })
    request.once("aborted", () => upstream.destroy())
    response.once("close", () => { if (!response.writableEnded) upstream.destroy() })
    if (requestBody) upstream.end(requestBody)
    else request.pipe(upstream)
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
