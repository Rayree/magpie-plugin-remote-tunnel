import { spawn as spawnProcess, execFile } from "node:child_process"
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { closeSync, openSync } from "node:fs"
import { createHash, randomBytes, randomInt } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { abortable, edgeStatus, probePublicRoute, readConnectorLog, updateEdge } from "./plugin/edge-health.mjs"
import { resolveCloudflared } from "./plugin/cloudflared-runtime.mjs"

const PROVIDER = "magpie-remote-tunnel"
const DEFAULT_PORT = 3425
const START_TIMEOUT_MS = 90_000
const PROBE_TIMEOUT_MS = 8_000
const WORKER_TIMEOUT_MS = 8_000
const RETRY_DELAYS_MS = [2000, 5000, 10000, 20000]
const SHORT_ID_CHARS = "abcdefghijklmnpqrstuvwxyz23456789"
const SHORT_ID_PATTERN = /^[abcdefghijklmnpqrstuvwxyz23456789]{6}$/
const DEFAULT_WORKER_URL = "https://abc-tunnel.us"
const executeFile = promisify(execFile)
const tunnels = new Map()
const adopting = new Map()
const spawnPromises = new Map()
const enablePromises = new Map()
const enableControllers = new Map()
const disablePromises = new Map()
const remoteKeyPromises = new Map()
const stateWritePromises = new Map()
const modelFilterWritePromises = new Map()

function instanceIdFor(options = {}) {
  return options.instanceId || createHash("sha256").update(resolveConfigDirectory(options)).digest("hex").slice(0, 16)
}

function resolvePort(options = {}, env = process.env) {
  const configured = Number(options.gatewayPort || env.MAGPIE_PORT || env.MAGPIE_ADDR?.split(":").at(-1))
  return Number.isInteger(configured) && configured > 0 && configured < 65536 ? configured : DEFAULT_PORT
}

function normalizeProxyHeaders(headers) {
  const normalized = {}
  for (const [name, value] of Object.entries(headers || {})) normalized[String(name).toLowerCase()] = value
  return normalized
}

function resolveConfigDirectory(options = {}, env = process.env) {
  return options.configDir || path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "magpie")
}

function resolveDataDirectory(options = {}) {
  return options.dataDir || resolveConfigDirectory(options)
}

function normalizeGatewayKey(value) {
  return typeof value === "string" ? value.trim() : ""
}

async function readGatewayKey(options = {}, read = readFile) {
  if (options.gatewayKey) return normalizeGatewayKey(options.gatewayKey)
  try {
    const settings = JSON.parse(await read(path.join(resolveConfigDirectory(options), "settings.json"), "utf8"))
    return normalizeGatewayKey(settings.lanKey)
  } catch {
    return ""
  }
}

function localEndpoint(port) {
  return "http://127.0.0.1:" + port + "/v1"
}

function proxyHealthURL(port) {
  return "http://127.0.0.1:" + port + "/_magpie_remote_health"
}

function resolveWorkerOrigin(value = DEFAULT_WORKER_URL) {
  try {
    const url = new URL(value)
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || url.pathname !== "/") return ""
    return url.origin
  } catch {
    return ""
  }
}

function configuredWorkerURL(options = {}) {
  return options.workerURL || process.env.MAGPIE_REMOTE_TUNNEL_WORKER_URL || DEFAULT_WORKER_URL
}

function createShortId(random = randomInt) {
  let value = ""
  for (let index = 0; index < 6; index++) value += SHORT_ID_CHARS[random(0, SHORT_ID_CHARS.length)]
  return value
}

function shortPublicURL(shortId, workerOrigin = DEFAULT_WORKER_URL) {
  const origin = resolveWorkerOrigin(workerOrigin)
  if (!origin || !SHORT_ID_PATTERN.test(shortId)) return ""
  const base = new URL(origin)
  const domain = process.env.MAGPIE_REMOTE_TUNNEL_DOMAIN || base.hostname
  if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(domain)) return ""
  return "https://r" + shortId + "." + domain
}

function resolveRemoteKey(options = {}) {
  if (typeof options.remoteKey === "string" && options.remoteKey.trim()) return options.remoteKey.trim()
}

function childIsRunning(child) {
  return Boolean(child) && child.exitCode === null && child.signalCode == null
}

async function persistRemoteKey(options = {}, key, dependencies = {}) {
  const directory = path.join(resolveDataDirectory(options), "remote-tunnel")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await (dependencies.chmod || chmod)(directory, 0o700)
  const target = path.join(directory, "remote-key.json")
  const temporary = target + ".tmp"
  await (dependencies.writeFile || writeFile)(temporary, JSON.stringify({ key }), { mode: 0o600 })
  await (dependencies.chmod || chmod)(temporary, 0o600)
  await (dependencies.rename || rename)(temporary, target)
}

async function readRemoteKey(options = {}, dependencies = {}) {
  const direct = resolveRemoteKey(options)
  if (direct) return direct
  try {
    const read = dependencies.readFile || readFile
    const stored = JSON.parse(await read(path.join(resolveDataDirectory(options), "remote-tunnel", "remote-key.json"), "utf8"))
    return typeof stored.key === "string" ? stored.key : ""
  } catch {
    return ""
  }
}

async function getOrCreateRemoteKey(options = {}, dependencies = {}) {
  const keyPath = path.join(resolveDataDirectory(options), "remote-tunnel", "remote-key.json")
  if (remoteKeyPromises.has(keyPath)) return remoteKeyPromises.get(keyPath)
  const creating = createOrReadRemoteKey(options, dependencies, keyPath).finally(() => remoteKeyPromises.delete(keyPath))
  remoteKeyPromises.set(keyPath, creating)
  return creating
}

async function createOrReadRemoteKey(options, dependencies, keyPath) {
  const existing = await readRemoteKey(options, dependencies)
  if (existing) return existing
  const random = dependencies.randomBytes || randomBytes
  const key = "magpie-remote-" + random(32).toString("base64url")
  try { await persistRemoteKey(options, key, dependencies) }
  catch (error) {
    const saved = await (dependencies.readFile || readFile)(keyPath, "utf8").catch(() => "")
    const storedKey = JSON.parse(saved || "{}").key
    if (typeof storedKey === "string" && storedKey) return storedKey
    throw error
  }
  return key
}

async function registerTunnelURL(shortId, tunnelURL, options = {}, dependencies = {}) {
  const origin = resolveWorkerOrigin(configuredWorkerURL(options))
  if (!origin) throw new Error("9router Tunnel Worker URL 无效。")
  if (!SHORT_ID_PATTERN.test(shortId) || !publicOrigin(tunnelURL)) throw new Error("Tunnel Worker 注册参数无效。")
  const fetcher = dependencies.fetch || fetch
  const timeout = AbortSignal.timeout(options.registrationTimeoutMs ?? WORKER_TIMEOUT_MS)
  const response = await fetcher(origin + "/api/tunnel/register", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ shortId, tunnelUrl: tunnelURL }),
    redirect: "error",
    signal: dependencies.signal ? AbortSignal.any([timeout, dependencies.signal]) : timeout,
  })
  void response.body?.cancel().catch(() => {})
  if (!response.ok) {
    const error = new Error("9router Tunnel Worker 注册失败（HTTP " + response.status + "）。")
    error.retryable = [408, 500, 502, 503, 504].includes(response.status)
    throw error
  }
  return response
}

// Include injected transports in the same deadline. A late reply cannot mutate
// local ownership even when an embedded transport ignores AbortSignal.
async function registerMapping(shortId, url, options, dependencies) {
  const timeout = AbortSignal.timeout(options.registrationTimeoutMs ?? WORKER_TIMEOUT_MS)
  const signal = dependencies.signal ? AbortSignal.any([timeout, dependencies.signal]) : timeout
  return abortable(signal, () => dependencies.registerTunnel
    ? dependencies.registerTunnel(shortId, url, options, signal)
    : registerTunnelURL(shortId, url, options, { ...dependencies, signal }))
}

async function retryConnection(stage, connect, dependencies) {
  const { signal, onRetry } = dependencies
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await connect()
    } catch (error) {
      const code = error.cause?.code || error.code
      const temporary = error.retryable || error.name === "TimeoutError" ||
        ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(code)
      if (!temporary || attempt >= RETRY_DELAYS_MS.length) throw error
      onRetry?.(stage, attempt + 1, RETRY_DELAYS_MS.length)
      await (dependencies.sleep || sleep)(RETRY_DELAYS_MS[attempt], undefined, { signal })
    }
  }
}

function publicOrigin(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash) return ""
    if (!/^[a-z0-9-]+\.trycloudflare\.com$/i.test(url.hostname) || url.hostname.toLowerCase() === "api.trycloudflare.com") return ""
    return url.origin
  } catch {
    return ""
  }
}

function tunnelURLFromOutput(value) {
  const matches = String(value).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi) || []
  return matches.map(publicOrigin).filter(Boolean).at(-1) || ""
}

async function fetchModels(endpoint, key, fetcher = fetch, signal) {
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
  const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout
  const response = await fetcher(endpoint + "/models", {
    headers: { authorization: "Bearer " + key, accept: "application/json" },
    redirect: "error",
    signal: requestSignal,
  })
  if (!response.ok) throw new Error("Magpie 网关模型接口返回 HTTP " + response.status + "。")
  const body = await response.json()
  if (!Array.isArray(body?.data)) throw new Error("Magpie 网关没有返回有效的模型清单。")
  return body.data
}

async function checkGateway(options = {}, dependencies = {}) {
  const port = resolvePort(options, dependencies.env || process.env)
  const key = await readGatewayKey(options, dependencies.readFile || readFile)
  if (!key) throw new Error("没有找到 Magpie LAN API Key。请先在 Magpie 设置中启用局域网服务。")
  const models = await fetchModels(localEndpoint(port), key, dependencies.fetch || fetch, dependencies.signal)
  if (!models.length) throw new Error("Magpie 当前没有可透传的模型。")
  return { port, key, models, modelCount: models.length }
}

function modelFilterFile(options = {}) {
  return path.join(resolveDataDirectory(options), "remote-tunnel", "model-filter.json")
}

function normalizeModelIds(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(id => typeof id === "string").map(id => id.trim()).filter(Boolean))]
}

async function readModelFilter(options = {}, dependencies = {}) {
  try {
    const read = dependencies.readFile || readFile
    const value = JSON.parse(await read(modelFilterFile(options), "utf8"))
    return { enabled: value.enabled === true, modelIds: normalizeModelIds(value.modelIds) }
  } catch (error) {
    if (error?.code === "ENOENT") return { enabled: false, modelIds: [] }
    throw error
  }
}

async function writeModelFilter(options = {}, filter, dependencies = {}) {
  const target = modelFilterFile(options)
  const previous = modelFilterWritePromises.get(target) || Promise.resolve()
  const writing = previous.catch(() => {}).then(() => writeModelFilterFile(target, filter, dependencies))
  modelFilterWritePromises.set(target, writing)
  try {
    return await writing
  } finally {
    if (modelFilterWritePromises.get(target) === writing) modelFilterWritePromises.delete(target)
  }
}

async function writeModelFilterFile(target, filter, dependencies = {}) {
  const directory = path.dirname(target)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await (dependencies.chmod || chmod)(directory, 0o700)
  const temporary = target + ".tmp"
  const safeFilter = { enabled: filter.enabled === true, modelIds: normalizeModelIds(filter.modelIds) }
  await (dependencies.writeFile || writeFile)(temporary, JSON.stringify(safeFilter), { mode: 0o600 })
  await (dependencies.chmod || chmod)(temporary, 0o600)
  await (dependencies.rename || rename)(temporary, target)
  return safeFilter
}

async function listAvailableModels(options = {}, dependencies = {}) {
  const gateway = await checkGateway(options, dependencies)
  return gateway.models.map(model => ({
    id: typeof model?.id === "string" ? model.id : "",
    name: typeof model?.name === "string" && model.name ? model.name : model?.id,
  })).filter(model => model.id)
}

async function saveModelFilter(options = {}, requested, dependencies = {}) {
  if (!requested || typeof requested !== "object" || typeof requested.enabled !== "boolean" || !Array.isArray(requested.modelIds)) {
    throw new Error("模型筛选设置无效。")
  }
  const models = await listAvailableModels(options, dependencies)
  const availableIds = new Set(models.map(model => model.id))
  const modelIds = normalizeModelIds(requested.modelIds).filter(id => availableIds.has(id))
  return writeModelFilter(options, { enabled: requested.enabled, modelIds }, dependencies)
}

async function readState(options = {}, read = readFile) {
  try { return JSON.parse(await read(stateFile(options), "utf8")) }
  catch { return null }
}

function stateFile(options = {}) {
  return path.join(resolveDataDirectory(options), "remote-tunnel", "state.json")
}

async function writeState(options, state, dependencies = {}) {
  const target = stateFile(options)
  const previous = stateWritePromises.get(target) || Promise.resolve()
  const writing = previous.catch(() => {}).then(() => writeStateFile(target, state, dependencies))
  stateWritePromises.set(target, writing)
  try {
    await writing
  } finally {
    if (stateWritePromises.get(target) === writing) stateWritePromises.delete(target)
  }
}

async function writeStateFile(target, state, dependencies = {}) {
  const write = dependencies.writeFile || writeFile
  const move = dependencies.rename || rename
  const directory = path.dirname(target)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  const temporary = target + ".tmp"
  const safeState = {
    enabled: Boolean(state.enabled),
    url: state.url || "",
    logName: connectorLogName(state.logName),
    secondary: savedConnector(state.secondary, state.pid),
    routePending: Boolean(state.routePending),
    port: state.port || null,
    gatewayPort: state.gatewayPort || null,
    shortId: state.shortId || "",
    pid: state.pid || null,
    configPath: state.configPath || "",
    proxyPid: state.proxyPid || null,
    proxyPort: state.proxyPort || null,
    proxyConfigPath: state.proxyConfigPath || "",
    workerURL: state.workerURL || "",
    updatedAt: new Date().toISOString(),
  }
  try { await chmod(target, 0o600) } catch {}
  await write(temporary, JSON.stringify(safeState), { mode: 0o600 })
  await chmod(temporary, 0o600)
  await move(temporary, target)
}

function cloudflaredEnvironment(options = {}, env = process.env) {
  const protocol = options.tunnelTransportProtocol || env.TUNNEL_TRANSPORT_PROTOCOL || "auto"
  if (!["auto", "http2", "quic"].includes(protocol)) throw new Error("隧道传输协议无效。")
  return { ...env, TUNNEL_TRANSPORT_PROTOCOL: protocol }
}

function makeCloudflaredArgs(port, configPath) {
  return ["tunnel", "--url", "http://127.0.0.1:" + port,
    ...(configPath ? ["--config", configPath] : []),
    "--no-autoupdate", "--metrics", "127.0.0.1:0", "--retries", "5"]
}

function connectorLogName(name) {
  return /^cloudflared-[a-f0-9]{16}\.log$/.test(name) ? name : "cloudflared.log"
}

// Save the additional process even before it receives a URL. A replacement
// host may otherwise inherit an invisible cloudflared after a hard exit.
function savedConnector(connector, activePid) {
  const pid = connector?.child?.pid ?? connector?.pid
  if (!Number.isInteger(pid) || pid <= 1 || pid === activePid) return null
  return {
    pid, logName:connectorLogName(connector.logName),
    until:Number.isFinite(connector.until) ? connector.until : 0,
    url:publicOrigin(connector.url),
  }
}

function connectorLogPath(connector) {
  return path.join(resolveDataDirectory(connector.options), "remote-tunnel", connectorLogName(connector.logName))
}

async function retireConnector(connector, dependencies = {}) {
  if (!connector) return
  if (connector.detached && !connector.exited) await terminateOwnedPid(connector.pid, connector.port, dependencies, connector.configPath)
  else if (childIsRunning(connector.child)) {
    try { connector.child.kill() } catch {}
  }
  try { await (dependencies.unlink || (await import("node:fs/promises")).unlink)(connectorLogPath(connector)) } catch {}
}

async function stopTunnel(instanceId, options = {}) {
  const tunnel = tunnels.get(instanceId)
  if (!tunnel) return false
  tunnel.stopping = true
  tunnel.routeCheck = null
  tunnel.monitorController?.abort()
  if (!options.skipMonitorWait && tunnel.monitorPromise) await tunnel.monitorPromise.catch(() => {})
  if (tunnels.get(instanceId) === tunnel) tunnels.delete(instanceId)
  await retireConnector(tunnel, options.dependencies)
  await retireConnector(tunnel.candidate, options.dependencies)
  await retireConnector(tunnel.draining, options.dependencies)
  if (tunnel.proxy) {
    if (tunnel.proxy.detached) await terminateOwnedProxy(tunnel.proxy.pid, tunnel.proxy.configPath, options.dependencies)
    else {
      try { tunnel.proxy.child.kill() } catch {}
    }
    await removeProxyConfig(tunnel.proxy.configPath, options.dependencies)
  }
  if (tunnel.proxy?.logPath) {
    try { await (options.dependencies?.unlink || (await import("node:fs/promises")).unlink)(tunnel.proxy.logPath) } catch {}
  }
  if (options.persist !== false) {
    await writeState(tunnel.options, {
      enabled: false,
      shortId: tunnel.shortId,
      workerURL: configuredWorkerURL(tunnel.options),
    }, options.dependencies)
  }
  return true
}

async function commandLineFor(pid, dependencies = {}) {
  const processId = Number(pid)
  if (!Number.isInteger(processId) || processId <= 1) return ""
  const platform = dependencies.platform || process.platform
  const run = dependencies.executeFile || executeFile
  try {
    if (platform === "win32") {
      const script = "Get-CimInstance Win32_Process -Filter 'ProcessId=" + processId + "' | Select-Object -ExpandProperty CommandLine"
      const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 5000, maxBuffer: 16384, windowsHide: true })
      return result.stdout.trim()
    }
    const result = await run("ps", ["-p", String(processId), "-o", "args="], { timeout: 5000, maxBuffer: 16384 })
    return result.stdout.trim()
  } catch {
    return ""
  }
}

function ownsTunnelCommandLine(commandLine, port, configPath) {
  if (typeof commandLine !== "string" || !/(?:^|[\\/\s"'])cloudflared(?:\.exe)?(?=$|[\s"'])/i.test(commandLine)) return false
  if (configPath) {
    const escaped = path.resolve(configPath).replace(/[.*+?^$()|[\]\\]/g, "\\$&")
    if (!new RegExp("(?:^|\\s)--config(?:=|\\s+)[\"']?" + escaped + "[\"']?(?=$|\\s)").test(commandLine)) return false
  }
  const target = commandLine.match(/(?:^|\s)--url(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i)
  const url = target?.[1] || target?.[2] || target?.[3]
  if (!url || !/(?:^|[\s"'])tunnel(?:$|[\s"'])/i.test(commandLine)) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === "http:" && parsed.hostname === "127.0.0.1" && parsed.port === String(Number(port))
  } catch {
    return false
  }
}

async function terminateOwnedPid(pid, port, dependencies = {}, configPath) {
  const commandLine = await commandLineFor(pid, dependencies)
  if (!ownsTunnelCommandLine(commandLine, port, configPath)) return false
  const processId = Number(pid)
  try {
    if ((dependencies.platform || process.platform) === "win32") {
      await (dependencies.executeFile || executeFile)("taskkill.exe", ["/PID", String(processId), "/T", "/F"], { timeout: 5000, windowsHide: true })
    } else {
      (dependencies.kill || process.kill)(processId, "SIGTERM")
    }
    return true
  } catch {
    return false
  }
}

function ownsProxyCommandLine(commandLine, configPath, platform = process.platform) {
  if (typeof commandLine !== "string" || !/(?:^|[\\/])proxy-server\.mjs(?:\s|["']|$)/i.test(commandLine)) return false
  const expectedPath = path.resolve(configPath).replace(/[.*+?^$()|\\]/g, "\\$&")
  const pattern = platform === "win32"
    ? new RegExp("(?:^|\\s|[\"'])" + expectedPath + "(?=$|\\s|[\"'])", "i")
    : new RegExp("(?:^|\\s)" + expectedPath + "(?=$|\\s)")
  return pattern.test(commandLine)
}

async function terminateOwnedProxy(pid, configPath, dependencies = {}) {
  const commandLine = await commandLineFor(pid, dependencies)
  if (!ownsProxyCommandLine(commandLine, configPath, dependencies.platform || process.platform)) return false
  try {
    if ((dependencies.platform || process.platform) === "win32") {
      await (dependencies.executeFile || executeFile)("taskkill.exe", ["/PID", String(Number(pid)), "/T", "/F"], { timeout: 5000, windowsHide: true })
    } else {
      ;(dependencies.kill || process.kill)(Number(pid), "SIGTERM")
    }
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      if (!await commandLineFor(pid, dependencies)) return true
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return true
  } catch {
    return false
  }
}

async function removeProxyConfig(configPath, dependencies = {}) {
  if (!configPath) return
  try { await (dependencies.unlink || (await import("node:fs/promises")).unlink)(configPath) } catch {}
}

async function startRemoteProxy(instanceId, gateway, remoteKey, options = {}, dependencies = {}) {
  const directory = path.join(resolveDataDirectory(options), "remote-tunnel")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await (dependencies.chmod || chmod)(directory, 0o700)
  const instanceSuffix = createHash("sha256").update(String(instanceId)).digest("hex").slice(0, 16)
  const configPath = path.join(directory, "proxy-" + instanceSuffix + ".json")
  const temporaryConfigPath = configPath + ".tmp"
  const config = JSON.stringify({ gatewayPort: gateway.port, gatewayKey: gateway.key, remoteKey, modelFilterPath: modelFilterFile(options) })
  await (dependencies.writeFile || writeFile)(temporaryConfigPath, config, { mode: 0o600 })
  await (dependencies.chmod || chmod)(temporaryConfigPath, 0o600)
  await (dependencies.rename || rename)(temporaryConfigPath, configPath)

  const spawn = dependencies.spawn || spawnProcess
  const proxyScript = options.proxyScriptPath || fileURLToPath(new URL("./proxy-server.mjs", import.meta.url))
  const logPath = path.join(directory, "proxy-" + instanceSuffix + ".log")
  const logDescriptor = openSync(logPath, "w", 0o600)
  await chmod(logPath, 0o600)
  let child
  try {
    child = spawn(process.execPath, [proxyScript, configPath], {
      detached: true,
      windowsHide: true,
      cwd: os.tmpdir(),
      stdio: ["ignore", logDescriptor, logDescriptor],
    })
  } finally {
    closeSync(logDescriptor)
  }
  let spawnError
  child.once("error", error => { spawnError = error })

  const readLog = dependencies.readLog || (file => readFile(file, "utf8"))
  const deadline = Date.now() + (options.proxyStartTimeoutMs || 10_000)
  try {
    while (Date.now() < deadline) {
      if (spawnError) throw new Error("远程鉴权代理启动失败：" + spawnError.message)
      if (!childIsRunning(child)) throw new Error("远程鉴权代理提前退出。")
      let log = ""
      try { log = String(await readLog(logPath)).slice(-4000) } catch {}
      const port = Number(log.match(/MAGPIE_REMOTE_PROXY_READY (\d+)/)?.[1])
      if (Number.isInteger(port) && port > 0 && port < 65536) {
        try {
          const response = await (dependencies.fetch || fetch)(proxyHealthURL(port), {
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
          })
          if (response.ok) {
            child.unref?.()
            return { child, pid: child.pid, port, configPath, logPath, remoteKey }
          }
        } catch {}
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error("远程鉴权代理启动超时。")
  } catch (error) {
    try { child.kill() } catch {}
    await removeProxyConfig(configPath, dependencies)
    throw error
  }
}

function tunnelExitError(code, logs) {
  const tail = String(logs).trim().slice(-1000)
  const transient = tail.match(/failed to request quick tunnel:.*?\b(EOF|connection reset by peer|connection refused|i\/o timeout|TLS handshake timeout|context deadline exceeded|temporary failure in name resolution)\b/i)
  if (transient) {
    const error = new Error("申请 Cloudflare 隧道时连接中断（" + transient[1] + "）。请检查网络或代理后重试。")
    error.retryable = true
    return error
  }
  return new Error("cloudflared 提前退出（" + (code ?? "signal") + "）。请检查本机网络和隧道日志。")
}

function startTunnelProcess(instanceId, gateway, proxy, shortId, options = {}, dependencies = {}) {
  if (spawnPromises.has(instanceId)) return spawnPromises.get(instanceId)
  const existing = tunnels.get(instanceId)
  if (existing && !existing.stopping && childIsRunning(existing.child) && childIsRunning(existing.proxy?.child)) return Promise.resolve(existing)
  const starting = spawnConnector(instanceId, gateway, proxy, shortId, options, dependencies, false)
    .finally(() => spawnPromises.delete(instanceId))
  spawnPromises.set(instanceId, starting)
  return starting
}

async function spawnConnector(instanceId, gateway, proxy, shortId, options, dependencies, candidate) {
  const spawn = dependencies.spawn || spawnProcess
  const resolveBinary = dependencies.resolveCloudflared || resolveCloudflared
  const readLog = dependencies.readLog || readConnectorLog
  const dataDir = resolveDataDirectory(options)
  const binary = await resolveBinary(options, dataDir, dependencies.installDependencies)
  const logDirectory = path.join(dataDir, "remote-tunnel")
  await mkdir(logDirectory, { recursive: true, mode: 0o700 })
  await chmod(logDirectory, 0o700)
  const configPath = path.join(logDirectory, "cloudflared.yml")
  await writeFile(configPath, "originRequest: {}\n", { mode: 0o600 })
  await chmod(configPath, 0o600)
  const logName = candidate ? "cloudflared-" + randomBytes(8).toString("hex") + ".log" : "cloudflared.log"
  const logPath = path.join(logDirectory, logName)
  const { signal } = dependencies
  signal?.throwIfAborted()
  const logDescriptor = openSync(logPath, "w", 0o600)
  let child
  try {
    await chmod(logPath, 0o600)
    signal?.throwIfAborted()
    child = spawn(binary, makeCloudflaredArgs(proxy.port, configPath), {
      detached: true,
      windowsHide: true,
      cwd: os.tmpdir(),
      stdio: ["ignore", logDescriptor, logDescriptor],
      env: cloudflaredEnvironment(options),
    })
  } finally {
    closeSync(logDescriptor)
  }
  const tunnel = { child, options, logName, port: proxy.port, gatewayPort: gateway.port, key: proxy.remoteKey, modelCount: gateway.modelCount, configPath, url: "", shortId, proxy, stopping: false }
  if (!candidate) tunnels.set(instanceId, tunnel)
  else candidate.candidate = tunnel

  return new Promise((resolve, reject) => {
    let settled = false
    const timeout = setTimeout(() => fail(new Error("Cloudflare Quick Tunnel 启动超时（90 秒）。")), START_TIMEOUT_MS)
    const onAbort = () => fail(signal.reason)
    const finish = () => {
      settled = true
      clearTimeout(timeout)
      signal?.removeEventListener("abort", onAbort)
    }
    const fail = error => {
      if (settled) return
      finish()
      if (tunnels.get(instanceId) === tunnel) tunnels.delete(instanceId)
      void retireConnector(tunnel, dependencies)
      if (candidate) {
        candidate.candidate = null
        candidate.dirty = true
      }
      reject(error)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    if (signal?.aborted) onAbort()
    child.once("error", fail)
    child.once("exit", async code => {
      if (settled) return
      let logs = ""
      try { logs = await readLog(logPath) } catch {}
      fail(tunnelExitError(code, logs))
    })
    const pollOutput = async () => {
      try {
        if (!settled) await writeState(options, tunnelState(candidate || tunnel), dependencies)
      } catch (error) { return fail(error) }
      while (!settled && !tunnel.stopping) {
        try {
          const outputTail = String(await readLog(logPath))
          if (settled || tunnel.stopping || !childIsRunning(child)) return
          const url = tunnelURLFromOutput(outputTail)
          if (url) {
            tunnel.url = url
            tunnel.edgeConnected = null
            finish()
            child.unref?.()
            resolve(tunnel)
            return
          }
        } catch {}
        await new Promise(done => setTimeout(done, 250))
      }
    }
    void pollOutput()
  })
}

async function createTunnel(instanceId, gateway, options = {}, dependencies = {}) {
  const state = await readState(options, dependencies.readFile || readFile)
  const shortId = state?.shortId || createShortId(dependencies.randomInt || randomInt)
  const workerURL = configuredWorkerURL(options)
  const remoteKey = await getOrCreateRemoteKey(options, dependencies)
  dependencies.signal?.throwIfAborted()
  const proxy = await (dependencies.startProxy || startRemoteProxy)(instanceId, gateway, remoteKey, options, dependencies)
  try {
    dependencies.signal?.throwIfAborted()
    // A host can disappear while cloudflared is still requesting its first URL.
    // Record the owned proxy now so the next host can clean it up before retrying.
    await writeState(options, {
      enabled: true, shortId, workerURL, gatewayPort: gateway.port,
      proxyPid: proxy.child.pid, proxyPort: proxy.port, proxyConfigPath: proxy.configPath,
    }, dependencies)
    // cloudflared's own --retries only applies after it has obtained a tunnel.
    const tunnel = await retryConnection("申请 Cloudflare 隧道", () => {
      if (!childIsRunning(proxy.child)) throw new Error("远程鉴权代理提前退出。")
      return startTunnelProcess(instanceId, gateway, proxy, shortId, options, dependencies)
    }, dependencies)
    const publicURL = shortPublicURL(shortId, workerURL)
    if (!publicURL) throw new Error("9router Tunnel Worker 没有可用的公开短地址域名。")
    await retryConnection("注册短地址", () => {
      if (!childIsRunning(tunnel.child)) throw new Error("Cloudflare 隧道在注册前已退出。")
      return registerMapping(shortId, tunnel.url, options, dependencies)
    }, dependencies)
    dependencies.signal?.throwIfAborted()
    if (!childIsRunning(tunnel.child) || !childIsRunning(proxy.child)) throw new Error("隧道或本机代理在注册时已退出。")
    tunnel.publicURL = publicURL
    tunnel.workerURL = workerURL
    await writeState(options, tunnelState(tunnel), dependencies)
    // A newly registered 9router short hostname can return Cloudflare 530
    // while its route propagates. Do not hold Magpie's sign-in request on
    // that external propagation. Tests and embedded hosts can still ask
    // for the old synchronous verification explicitly.
    if (options.verifyPublicURL === true || dependencies.verifyPublicURL) {
      await waitForTunnel(tunnel, options, dependencies)
    }
    return tunnel
  } catch (error) {
    const tunnel = tunnels.get(instanceId)
    if (tunnel) await stopTunnel(instanceId, { persist: false, dependencies })
    else {
      try { proxy.child.kill() } catch {}
      await removeProxyConfig(proxy.configPath, dependencies)
    }
    await writeState(options, { enabled: false, shortId, workerURL }, dependencies)
    throw error
  }
}

async function waitForTunnel(tunnel, options = {}, dependencies = {}) {
  const fetcher = dependencies.fetch || fetch
  const deadline = Date.now() + (options.healthTimeoutMs || 60_000)
  const workerURL = configuredWorkerURL(options)
  let registeredTunnelURL = tunnel.workerURL === workerURL ? tunnel.url : ""
  let registeredPublicURL = tunnel.publicURL || ""
  let lastError
  while (Date.now() < deadline) {
    if (tunnel.stopping || !childIsRunning(tunnel.child) || !childIsRunning(tunnel.proxy.child)) {
      throw new Error("Cloudflare Quick Tunnel 或本机代理在验证前已退出。")
    }
    try {
      const activeWorkerURL = configuredWorkerURL(options)
      const publicURL = shortPublicURL(tunnel.shortId, activeWorkerURL)
      if (!publicURL) throw new Error("9router Tunnel Worker 没有可用的公开短地址域名。")
      const tunnelURL = tunnel.url
      if (registeredTunnelURL !== tunnel.url || registeredPublicURL !== publicURL) {
        await registerMapping(tunnel.shortId, tunnelURL, options, dependencies)
        registeredTunnelURL = tunnelURL
        registeredPublicURL = publicURL
      }
      tunnel.publicURL = publicURL
      if (!publicURL) throw new Error("9router Tunnel Worker 没有可用的公开短地址域名。")
      const models = dependencies.verifyPublicURL
        ? await dependencies.verifyPublicURL(tunnel.publicURL, tunnel.key)
        : await fetchModels(tunnel.publicURL + "/v1", tunnel.key, fetcher)
      if (!models.length) throw new Error("远程入口已连通，但没有可用模型。")
      if (registeredTunnelURL !== tunnel.url || registeredPublicURL !== shortPublicURL(tunnel.shortId, configuredWorkerURL(options)) || workerURL !== configuredWorkerURL(options)) continue
      tunnel.modelCount = models.length
      tunnel.workerURL = activeWorkerURL
      return models
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, options.healthIntervalMs || 2000))
  }
  throw new Error("Cloudflare 公网入口未能通过模型接口验证。" + (lastError ? " 最近错误：" + lastError.message : ""))
}

function tunnelState(tunnel) {
  return {
    enabled: true, url: tunnel.url, port: tunnel.port, gatewayPort: tunnel.gatewayPort,
    shortId: tunnel.shortId, pid: tunnel.child.pid, configPath: tunnel.configPath,
    proxyPid: tunnel.proxy.child.pid, proxyPort: tunnel.proxy.port,
    proxyConfigPath: tunnel.proxy.configPath, workerURL: tunnel.workerURL || configuredWorkerURL(tunnel.options), logName: tunnel.logName,
    secondary: savedConnector(tunnel.candidate || tunnel.draining, tunnel.child.pid),
    routePending: tunnel.routePending,
  }
}

async function sampleEdge(connector, dependencies) {
  if (connector.exited || !childIsRunning(connector.child)) {
    updateEdge(connector, {ready:false, error:"隧道进程已退出"})
    return ""
  }
  const readLog = dependencies.readLog || readConnectorLog
  const log = await readLog(connectorLogPath(connector)).catch(() => "")
  const status = await edgeStatus(connector, log, dependencies.fetch, dependencies.signal)
  if (!connector.stopping && !dependencies.signal.aborted) {
    updateEdge(connector, childIsRunning(connector.child) ? status : {ready:false, error:"隧道进程已退出"})
  }
  return log
}

function canRepair(tunnel, dependencies) {
  return !tunnel.stopping && !dependencies.signal.aborted && childIsRunning(tunnel.proxy.child)
}

async function registerRoute(tunnel, url, options, dependencies) {
  if (!canRepair(tunnel, dependencies)) return
  await registerMapping(tunnel.shortId, url, options, dependencies)
}

// Keep a single logical tunnel and proxy throughout recovery. A candidate owns
// only its connector and log. It never appears in the instance map or status API.
async function prepareReplacement(instanceId, tunnel, options, dependencies) {
  const gateway = {port:tunnel.gatewayPort, modelCount:tunnel.modelCount}
  const next = await spawnConnector(instanceId, gateway, tunnel.proxy, tunnel.shortId, options, dependencies, tunnel)
  const deadline = Date.now() + (options.healthTimeoutMs || 60000)
  while (canRepair(tunnel, dependencies) && childIsRunning(next.child) && Date.now() < deadline) {
    await sampleEdge(next, dependencies)
    if (tunnel.edgeConnected !== false) return
    if (next.edgeConnected && !await probePublicRoute(next.url, dependencies.fetch, dependencies.signal)) {
      // Recheck both after the public request. A late success must not replace
      // an already recovered connector or publish a now-unready candidate.
      await Promise.all([sampleEdge(tunnel, dependencies), sampleEdge(next, dependencies)])
      if (tunnel.edgeConnected !== false || !next.edgeConnected || !canRepair(tunnel, dependencies)) return
      next.verified = true
      return
    }
    await sleep(Math.min(options.monitorIntervalMs || 1000, 1000), undefined, {signal:dependencies.signal})
  }
}

async function discardCandidate(tunnel, dependencies) {
  const candidate = tunnel.candidate
  tunnel.candidate = null
  tunnel.dirty = true
  await retireConnector(candidate, dependencies)
}

async function promoteCandidate(tunnel, options, dependencies) {
  const next = tunnel.candidate
  // Persist the uncertain interval *before* the request. After a crash the
  // next owner must confirm one mapping before retiring the other connector.
  const pending = tunnel.routePending
  if (next.needsProbe) {
    if (!ownsTunnelCommandLine(await commandLineFor(next.pid, dependencies), next.port, next.configPath) ||
        await probePublicRoute(next.url, dependencies.fetch, dependencies.signal)) {
      await discardCandidate(tunnel, dependencies)
      return false
    }
    next.needsProbe = false
  }
  tunnel.routePending = true
  await writeState(options, tunnelState(tunnel), dependencies)
  await Promise.all([sampleEdge(tunnel, dependencies), sampleEdge(next, dependencies)])
  if (!canRepair(tunnel, dependencies)) return
  if (!next.edgeConnected || !childIsRunning(next.child) || tunnel.edgeConnected !== false) {
    tunnel.routePending = pending
    if (pending && tunnel.edgeConnected && next.edgeConnected) return
    await discardCandidate(tunnel, dependencies)
    return false
  }
  try {
    await registerRoute(tunnel, next.url, options, dependencies)
  } catch (error) {
    // A definite refusal cannot have switched the mapping. For timeouts and
    // transient failures keep the same pair and retry after backoff.
    if (error.retryable === false && !pending) {
      tunnel.routePending = false
      await discardCandidate(tunnel, dependencies)
    }
    throw error
  }
  if (!canRepair(tunnel, dependencies)) return
  await sampleEdge(next, dependencies)
  if (!canRepair(tunnel, dependencies)) return
  if (!next.edgeConnected || !childIsRunning(next.child)) {
    await discardCandidate(tunnel, dependencies)
    return false
  }
  const old = { child:tunnel.child, pid:tunnel.pid, detached:tunnel.detached, exited:tunnel.exited, port:tunnel.port, configPath:tunnel.configPath,
    options:tunnel.options, logName:tunnel.logName, until:Date.now() + (options.drainMs ?? 60000) }
  tunnel.candidate = null
  tunnel.draining = old
  Object.assign(tunnel, {
    child:next.child, pid:next.child.pid, detached:next.detached || false, exited:false,
    url:next.url, logName:next.logName, metricsPort:next.metricsPort, configPath:next.configPath,
    workerURL:configuredWorkerURL(options), publicURL:shortPublicURL(tunnel.shortId, configuredWorkerURL(options)),
    routeCheck:null, dirty:true, routePending:false,
  })
  updateEdge(tunnel, {ready:true, error:""})
  return true
}

async function monitorTunnelURL(instanceId, tunnel, options = {}, dependencies = {}) {
  const controller = tunnel.monitorController = new AbortController()
  const signal = controller.signal
  const deps = { ...dependencies, signal }
  let failures = 0
  let retryAt = 0
  const backoff = () => {
    retryAt = Date.now() + Math.min(60000, (options.recoveryRetryMs ?? 5000) * 2 ** Math.min(failures++, 4))
  }
  let preparing
  let preparationController
  let ownershipAt = 0
  try {
    while (canRepair(tunnel, deps)) {
      try {
        if ((tunnel.detached || tunnel.proxy.detached) && Date.now() >= ownershipAt) {
          ownershipAt = Date.now() + 5000
          if (tunnel.proxy.detached && !ownsProxyCommandLine(await commandLineFor(tunnel.proxy.pid, deps),
              tunnel.proxy.configPath, deps.platform || process.platform)) break
          if (tunnel.detached && !ownsTunnelCommandLine(await commandLineFor(tunnel.pid, deps), tunnel.port, tunnel.configPath)) tunnel.exited = true
        }
        const log = await sampleEdge(tunnel, deps)
        if (!canRepair(tunnel, deps)) break
        if (tunnel.draining && (tunnel.draining.exited || tunnel.draining.until <= Date.now() || !childIsRunning(tunnel.draining.child))) {
          await retireConnector(tunnel.draining, deps)
          tunnel.draining = null
          tunnel.dirty = true
        }
        if (preparing && tunnel.edgeConnected !== false) preparationController.abort()
        if (!preparing && tunnel.routePending && tunnel.edgeConnected && Date.now() >= retryAt) {
          // The original came back while the Worker result was unknown. Confirm
          // the original once, then allow time for previously routed requests.
          await registerRoute(tunnel, tunnel.url, options, deps)
          if (!canRepair(tunnel, deps)) break
          if (tunnel.candidate) {
            tunnel.draining = tunnel.candidate
            tunnel.draining.until = Date.now() + (options.drainMs ?? 60000)
            tunnel.candidate = null
          }
          Object.assign(tunnel, {routePending:false, dirty:true, routeCheck:null})
        } else if (!preparing && tunnel.candidate) {
          if (!tunnel.candidate.verified || (!tunnel.routePending && tunnel.edgeConnected !== false)) {
            await discardCandidate(tunnel, deps)
          } else if (Date.now() >= retryAt && tunnel.edgeConnected === false) {
            if (await promoteCandidate(tunnel, options, deps) === false) backoff()
          }
        } else if (!preparing && Date.now() >= retryAt && !tunnel.dirty) {
          const dead = tunnel.exited || !childIsRunning(tunnel.child)
          if (tunnel.edgeConnected === false && (dead || Date.now() - tunnel.edgeSince >= (options.edgeReconnectGraceMs ?? 12000))) {
            if (tunnel.draining) {
              await retireConnector(tunnel.draining, deps)
              tunnel.draining = null
            }
            if (!canRepair(tunnel, deps)) break
            preparationController = new AbortController()
            const preparationSignal = AbortSignal.any([signal, preparationController.signal])
            preparing = prepareReplacement(instanceId, tunnel, options, { ...deps, signal:preparationSignal })
              .then(() => { if (!tunnel.candidate?.verified) backoff() }, backoff)
              .finally(() => { preparing = null })
          } else if (tunnel.edgeConnected) {
            const workerURL = configuredWorkerURL(options)
            const publicURL = shortPublicURL(tunnel.shortId, workerURL)
            const url = tunnelURLFromOutput(log.split("\n").filter(line =>
              /(?:INF\s+\||^Registered tunnel connection https:)/.test(line)).join("\n")) || tunnel.url
            if (publicURL && (url !== tunnel.url || publicURL !== tunnel.publicURL || workerURL !== tunnel.workerURL)) {
              await registerRoute(tunnel, url, options, deps)
              if (!canRepair(tunnel, deps)) break
              Object.assign(tunnel, {url, publicURL, workerURL, routeCheck:null, dirty:true})
            }
            failures = 0
          }
        }
        if (tunnel.dirty && canRepair(tunnel, deps)) {
          await writeState(options, tunnelState(tunnel), deps)
          tunnel.dirty = false
        }
      } catch (error) {
        backoff()
        if (error.retryable === false) retryAt = Date.now() + 60000
      }
      await sleep(options.monitorIntervalMs || 1000, undefined, {signal})
    }
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    controller.abort()
    await preparing
    if (!tunnel.stopping && tunnels.get(instanceId) === tunnel) {
      await stopTunnel(instanceId, { skipMonitorWait:true, dependencies })
    }
  }
}

function startTunnelMonitor(instanceId, tunnel, options = {}, dependencies = {}) {
  if (tunnel.monitorPromise) return tunnel.monitorPromise
  tunnel.monitorPromise = monitorTunnelURL(instanceId, tunnel, options, dependencies).finally(() => {
    tunnel.monitorPromise = null
  })
  tunnel.monitorPromise.catch(() => {})
  return tunnel.monitorPromise
}

async function resumeTunnel(instanceId, options = {}, dependencies = {}) {
  if (disablePromises.has(instanceId)) return null
  const active = tunnels.get(instanceId)
  if (active && !active.stopping && childIsRunning(active.proxy.child) &&
      (active.monitorPromise || childIsRunning(active.child))) return active
  if (active || enablePromises.has(instanceId) && !adopting.has(instanceId)) return null
  if (adopting.has(instanceId)) return adopting.get(instanceId)
  const pending = adoptConnector(instanceId, options, dependencies).finally(() => adopting.delete(instanceId))
  adopting.set(instanceId, pending)
  return pending
}

async function savedSecondary(state, options, dependencies) {
  const saved = savedConnector(state?.secondary, state?.pid)
  if (!saved || !state.port || saved.logName === connectorLogName(state.logName)) return null
  const command = await commandLineFor(saved.pid, dependencies)
  if (!state.configPath || !ownsTunnelCommandLine(command, state.port, state.configPath)) return null
  return { ...saved, options, child:{pid:saved.pid, exitCode:null}, port:state.port,
    configPath:state.configPath, detached:true }
}

async function cleanupStateProcesses(state, options, dependencies) {
  const secondary = await savedSecondary(state, options, dependencies)
  if (secondary) await retireConnector(secondary, dependencies)
  if (state?.pid && state.port) await terminateOwnedPid(state.pid, state.port, dependencies, state.configPath)
  if (state?.proxyPid && state.proxyConfigPath) {
    await terminateOwnedProxy(state.proxyPid, state.proxyConfigPath, dependencies)
    await removeProxyConfig(state.proxyConfigPath, dependencies)
  }
}

async function adoptConnector(instanceId, options, dependencies) {
  const state = await readState(options, dependencies.readFile || readFile)
  if (!state?.enabled || !Number.isInteger(state.port) || !Number.isInteger(state.pid) || !state.url ||
      !Number.isInteger(state.proxyPort) || !Number.isInteger(state.proxyPid) || !state.proxyConfigPath || !state.shortId) return null
  let gateway
  try { gateway = await checkGateway(options, dependencies) }
  catch { return null }
  if (gateway.port !== state.gatewayPort) return null
  let url = publicOrigin(state.url)
  if (!url) return null
  const commandLine = await commandLineFor(state.pid, dependencies)
  const exited = !ownsTunnelCommandLine(commandLine, state.port, state.configPath)
  // A dead connector alone does not invalidate a live, owned proxy. Resume
  // recovery in place, including a verified candidate from the previous host.
  if (state.port !== state.proxyPort) return null
  const proxyCommandLine = await commandLineFor(state.proxyPid, dependencies)
  if (!ownsProxyCommandLine(proxyCommandLine, state.proxyConfigPath, dependencies.platform || process.platform)) return null
  const remoteKey = await readRemoteKey(options, dependencies)
  if (!remoteKey) return null
  try {
    const publicURL = shortPublicURL(state.shortId, configuredWorkerURL(options))
    if (!publicURL) return null
    const storedWorkerURL = state.workerURL || configuredWorkerURL(options)
    if (!exited && storedWorkerURL !== configuredWorkerURL(options)) {
      await registerMapping(state.shortId, url, options, dependencies)
      await writeState(options, { ...state, enabled: true, workerURL: configuredWorkerURL(options) }, dependencies)
    }
    const proxy = {
      child: { pid: state.proxyPid, exitCode: null },
      pid: state.proxyPid,
      port: state.proxyPort,
      configPath: state.proxyConfigPath,
      remoteKey,
      detached: true,
    }
    const tunnel = {
      child: { pid: state.pid, exitCode: null },
      pid: state.pid,
      options,
      port: state.port,
      gatewayPort: gateway.port,
      key: remoteKey,
      modelCount: gateway.modelCount,
      configPath: state.configPath,
      logName: connectorLogName(state.logName),
      exited,
      edgeConnected: null,
      url,
      publicURL: shortPublicURL(state.shortId, configuredWorkerURL(options)),
      workerURL: configuredWorkerURL(options),
      shortId: state.shortId,
      proxy,
      stopping: false,
      detached: true,
    }
    const secondary = await savedSecondary(state, options, dependencies)
    tunnel.routePending = Boolean(state.routePending)
    if (secondary && tunnel.routePending && secondary.url) {
      // The previous host may have lost the acknowledgement. Keep both
      // connectors until either the original or the candidate is confirmed.
      tunnel.candidate = secondary
      secondary.verified = true
      secondary.needsProbe = true
    } else if (secondary) {
      tunnel.draining = secondary
    } else if (state.secondary) tunnel.dirty = true
    dependencies.signal?.throwIfAborted()
    tunnels.set(instanceId, tunnel)
    void startTunnelMonitor(instanceId, tunnel, options, dependencies)
    return tunnel
  } catch {
    return null
  }
}

async function enableTunnel(instanceId, options = {}, dependencies = {}) {
  if (disablePromises.has(instanceId)) await disablePromises.get(instanceId)
  if (enablePromises.has(instanceId)) return enablePromises.get(instanceId)
  const controller = new AbortController()
  enableControllers.set(instanceId, controller)
  const signal = dependencies.signal ? AbortSignal.any([controller.signal, dependencies.signal]) : controller.signal
  const enabling = performEnableTunnel(instanceId, options, {...dependencies, signal}).finally(() => {
    enablePromises.delete(instanceId)
    enableControllers.delete(instanceId)
  })
  enablePromises.set(instanceId, enabling)
  return enabling
}

async function disableTunnel(instanceId, options = {}, dependencies = {}) {
  if (disablePromises.has(instanceId)) return disablePromises.get(instanceId)
  enableControllers.get(instanceId)?.abort()
  const stopping = performDisableTunnel(instanceId, options, dependencies).finally(() => disablePromises.delete(instanceId))
  disablePromises.set(instanceId, stopping)
  return stopping
}

async function performDisableTunnel(instanceId, options, dependencies) {
  // Serialize with both automatic startup and a concurrent status-page adoption.
  // Neither operation may publish an enabled state after stop has returned.
  await Promise.allSettled([enablePromises.get(instanceId), adopting.get(instanceId)])
  if (await stopTunnel(instanceId, { dependencies })) return
  const state = await readState(options, dependencies.readFile || readFile)
  await cleanupStateProcesses(state, options, dependencies)
  await writeState(options, { enabled: false, shortId: state?.shortId, workerURL: state?.workerURL || configuredWorkerURL(options) }, dependencies)
}

async function performEnableTunnel(instanceId, options = {}, dependencies = {}) {
  const resumed = await resumeTunnel(instanceId, options, dependencies)
  if (resumed) return resumed
  const stale = await readState(options, dependencies.readFile || readFile)
  dependencies.signal.throwIfAborted()
  await cleanupStateProcesses(stale, options, dependencies)
  dependencies.signal.throwIfAborted()
  const gateway = await checkGateway(options, dependencies)
  dependencies.signal.throwIfAborted()
  const tunnel = await (dependencies.createTunnel || createTunnel)(instanceId, gateway, options, dependencies)
  void startTunnelMonitor(instanceId, tunnel, options, dependencies)
  return tunnel
}

function connectionInfo(tunnel) {
  return [
    "Magpie API URL",
    tunnel.publicURL + "/v1",
    "",
    "API Key",
    tunnel.key,
    "",
    "OpenAI-compatible 客户端环境变量",
    "OPENAI_BASE_URL=" + tunnel.publicURL + "/v1",
    "OPENAI_API_KEY=" + tunnel.key,
  ].join("\n")
}

async function RemoteTunnelPlugin(input, options = {}) {
  const instanceId = instanceIdFor(options)
  const controlKey = options.controlKey || createHash("sha256").update("magpie-remote-tunnel:" + instanceId).digest("hex")
  const authorize = async (inputs = {}) => {
    if (inputs.confirm !== "ENABLE") return { type: "failed", error: "请输入 ENABLE 以确认启动公网隧道。" }
    try {
      await enableTunnel(instanceId, options)
      return { type: "success", key: controlKey, accountId: instanceId, metadata: { instanceId } }
    } catch (error) {
      return { type: "failed", error: error.message }
    }
  }

  return {
    config: async config => {
      config.provider ??= {}
      config.provider[PROVIDER] ??= { name: "Magpie 远程透传", models: {} }
    },
    auth: {
      provider: PROVIDER,
      single: true,
      methods: [{
        type: "api",
        keyless: true,
        label: "启用 Magpie 远程透传",
        prompts: [{ type: "text", key: "confirm", message: "输入 ENABLE 以启动公网透传", validate: value => value === "ENABLE" ? undefined : "请输入 ENABLE 确认。" }],
        authorize,
      }],
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.metadata?.instanceId !== instanceId || auth.key !== controlKey) throw new Error("远程透传账号无效，请重新启用隧道。")
        const tunnel = await resumeTunnel(instanceId, options)
        if (!tunnel || tunnel.stopping || !childIsRunning(tunnel.child) || !childIsRunning(tunnel.proxy.child)) throw new Error("Cloudflare 隧道未运行，请重新启用远程透传。")
        return {}
      },
      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.metadata?.instanceId !== instanceId || auth.key !== controlKey) return { error: "远程透传账号校验失败。", windows: [] }
        const tunnel = await resumeTunnel(instanceId, options)
        const actions = input?.magpie?.cardActions ? tunnel
          ? [{ id: "show-connection", label: "显示连接信息" }, { id: "stop-tunnel", label: "关闭远程透传", confirm: "关闭后远程客户端将无法访问这台 Magpie。" }]
          : [{ id: "start-tunnel", label: "重新启动远程透传" }]
          : undefined
        return { plan: "Magpie 远程透传", windows: [], ...(actions ? { actions } : {}) }
      },
      async action(getAuth, _provider, { id }) {
        const auth = await getAuth()
        if (auth?.metadata?.instanceId !== instanceId || auth.key !== controlKey) throw new Error("远程透传账号校验失败。")
        if (id === "start-tunnel") {
          await enableTunnel(instanceId, options)
          return { message: "Magpie 远程透传已启动。" }
        }
        if (id === "stop-tunnel") {
          await disableTunnel(instanceId, options)
          return { message: "Magpie 远程透传已关闭。" }
        }
        if (id !== "show-connection") throw new Error("未知的远程透传操作。")
        const tunnel = await resumeTunnel(instanceId, options)
        if (!tunnel || tunnel.stopping || !childIsRunning(tunnel.child) || !childIsRunning(tunnel.proxy.child)) throw new Error("Cloudflare Quick Tunnel 未运行。")
        return { message: connectionInfo(tunnel) }
      },
    },
  }
}

// The current plugin is a page plugin. Keep the old callable export as a
// compatibility surface for existing tests and older hosts, while exposing
// the page service through the OpenCode v1 server entry that Magpie loads.
async function RemoteTunnelServer(input, options = {}) {
  const { startControlServer } = await import("./server.mjs")
  return startControlServer(input, options)
}

RemoteTunnelPlugin.id = "magpie-remote-tunnel"
RemoteTunnelPlugin.server = RemoteTunnelServer

export { RemoteTunnelServer }

function stopOwnedChildrenOnExit(activeTunnels = tunnels.values(), kill = process.kill) {
  for (const tunnel of activeTunnels) {
    for (const owner of [tunnel, tunnel.candidate, tunnel.draining, tunnel.proxy]) {
      // Adopted PIDs may have been reused or acquired by the incoming host.
      // Only signal children spawned by this process on synchronous exit.
      if (!owner || owner.exited || owner.detached) continue
      const {child} = owner
      if (!childIsRunning(child) || !Number.isInteger(Number(child.pid)) || Number(child.pid) <= 1) continue
      try { kill(Number(child.pid), "SIGTERM") } catch {}
    }
  }
}

process.once("exit", () => stopOwnedChildrenOnExit())

export const _internal = {
  resolvePort,
  instanceIdFor,
  resolveConfigDirectory,
  normalizeGatewayKey,
  readGatewayKey,
  localEndpoint,
  publicOrigin,
  resolveWorkerOrigin,
  configuredWorkerURL,
  createShortId,
  shortPublicURL,
  resolveRemoteKey,
  childIsRunning,
  persistRemoteKey,
  readRemoteKey,
  getOrCreateRemoteKey,
  registerTunnelURL,
  proxyHealthURL,
  tunnelURLFromOutput,
  fetchModels,
  checkGateway,
  modelFilterFile,
  readModelFilter,
  writeModelFilter,
  listAvailableModels,
  saveModelFilter,
  readState,
  commandLineFor,
  ownsTunnelCommandLine,
  terminateOwnedPid,
  ownsProxyCommandLine,
  terminateOwnedProxy,
  startRemoteProxy,
  createTunnel,
  cloudflaredEnvironment,
  makeCloudflaredArgs,
  writeState,
  startTunnelProcess,
  waitForTunnel,
  monitorTunnelURL,
  stopOwnedChildrenOnExit,
  resumeTunnel,
  enableTunnel,
  disableTunnel,
  connectionInfo,
  stopTunnel,
}

export default RemoteTunnelPlugin
