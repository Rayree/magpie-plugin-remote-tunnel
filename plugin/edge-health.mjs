import { open } from "node:fs/promises"

// cloudflared prints its address and metrics port once, then appends edge events.
// Preserve the startup banner but bound the amount read on every poll.
export async function readConnectorLog(file) {
  const fd = await open(file, "r")
  try {
    const { size } = await fd.stat()
    const block = 16384
    async function part(start, count) {
      const buf = Buffer.alloc(count)
      const result = await fd.read(buf, 0, count, start)
      return buf.toString("utf8", 0, result.bytesRead)
    }
    if (size <= block * 2) return await part(0, size)
    return await part(0, block) + "\n" + await part(size - block, block)
  } finally {
    await fd.close()
  }
}

export function metricsPort(log) {
  const match = String(log).match(/^(?:\S+\s+)?INF Starting metrics server on 127\.0\.0\.1:(\d{1,5})\/metrics\s*$/m)
  const port = Number(match?.[1])
  return port >= 1024 && port <= 65535 ? port : null
}

export function logConnectivity(log) {
  const events = String(log).match(/^(?:\S+\s+)?(?:(?:INF|ERR|WRN) )?(?:Registered tunnel connection|Lost connection with the edge|connection with edge closed|Serve tunnel error)\b/gmi)
  if (!events) return null
  return /Registered tunnel connection/i.test(events.at(-1))
}

// Transports supplied by the host may settle after cancellation. Always stop
// waiting at the deadline, even if the underlying implementation ignores it.
export async function abortable(signal, operation) {
  signal.throwIfAborted()
  let abort
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once:true })
  })
  try {
    return await Promise.race([operation(), cancelled])
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

function getOptions(ms, signal) {
  const timeout = AbortSignal.timeout(ms)
  return { redirect: "error", cache: "no-store", signal: signal ? AbortSignal.any([timeout, signal]) : timeout }
}

// Never infer readiness from the process or the connection gauge. In particular,
// a 503 can contain a positive readyConnections count during reconnect.
export async function edgeStatus(connector, log, fetcher = fetch, signal) {
  connector.metricsPort ||= metricsPort(log)
  if (!connector.metricsPort) {
    const ready = logConnectivity(log)
    return { ready, error: ready ? "" : ready === false ? "边缘连接已断开" : "等待隧道就绪" }
  }
  try {
    const init = getOptions(1200, signal)
    const response = await abortable(init.signal, () => fetcher("http://127.0.0.1:" + connector.metricsPort + "/ready", init))
    if (response.status === 200) {
      const body = await abortable(init.signal, () => response.json())
      if (Number.isInteger(body?.readyConnections) && body.readyConnections > 0) return { ready: true, error: "" }
      if (body?.readyConnections === 0) return { ready: false, error: "边缘连接数为零" }
    } else {
      void response.body?.cancel().catch(() => {})
      if (response.status === 503) return { ready: false, error: "隧道未就绪（HTTP 503）" }
    }
  } catch {}
  // A metrics failure alone must never repoint a working public mapping.
  return { ready: null, error: "暂时无法读取隧道就绪状态" }
}

export async function probePublicRoute(url, fetcher = fetch, signal) {
  try {
    const init = getOptions(8000, signal)
    const response = await abortable(init.signal, () => fetcher(url + "/v1/models", init))
    if (response.status !== 401) {
      void response.body?.cancel().catch(() => {})
      return "HTTP " + response.status
    }
    const body = await abortable(init.signal, () => response.json())
    return body?.error === "Remote Magpie key required" ? "" : "代理响应不匹配"
  } catch {
    return "连接失败或超时"
  }
}

export function updateEdge(tunnel, status) {
  if (tunnel.edgeConnected !== status.ready) {
    tunnel.routeCheck = null
    tunnel.edgeSince = Date.now()
  }
  tunnel.edgeConnected = status.ready
  tunnel.edgeError = status.error
  tunnel.edgeCheckedAt = Date.now()
}
