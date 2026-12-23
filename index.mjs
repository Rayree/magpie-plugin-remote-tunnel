import { spawn as spawnProcess, execFile } from "node:child_process"
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { closeSync, openSync } from "node:fs"
import { createHash, randomBytes, randomInt } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { resolveCloudflared } from "./plugin/cloudflared-runtime.mjs"

const PROVIDER = "magpie-remote-tunnel"
const DEFAULT_PORT = 3425
const START_TIMEOUT_MS = 90_000
const PROBE_TIMEOUT_MS = 8_000
const WORKER_TIMEOUT_MS = 8_000
const SHORT_ID_CHARS = "abcdefghijklmnpqrstuvwxyz23456789"
const SHORT_ID_PATTERN = /^[abcdefghijklmnpqrstuvwxyz23456789]{6}$/
const DEFAULT_WORKER_URL = "https://abc-tunnel.us"
const executeFile = promisify(execFile)
const tunnels = new Map()
const spawnPromises = new Map()
const enablePromises = new Map()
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
  const response = await fetcher(origin + "/api/tunnel/register", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ shortId, tunnelUrl: tunnelURL }),
    redirect: "error",
    signal: AbortSignal.timeout(WORKER_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error("9router Tunnel Worker 注册失败（HTTP " + response.status + "）。")
  return response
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
  const models = await fetchModels(localEndpoint(port), key, dependencies.fetch || fetch)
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

function makeCloudflaredArgs(port) {
  return ["tunnel", "--url", "http://127.0.0.1:" + port, "--no-autoupdate", "--retries", "99"]
}

async function stopTunnel(instanceId, options = {}) {
  const tunnel = tunnels.get(instanceId)
  if (!tunnel) return false
  tunnel.stopping = true
  tunnels.delete(instanceId)
  if (!options.skipMonitorWait && tunnel.monitorPromise) await tunnel.monitorPromise.catch(() => {})
  if (tunnel.detached) await terminateOwnedPid(tunnel.pid, tunnel.port, options.dependencies)
  else {
    try { tunnel.child.kill() } catch {}
  }
  if (tunnel.proxy) {
    if (tunnel.proxy.detached) await terminateOwnedProxy(tunnel.proxy.pid, tunnel.proxy.configPath, options.dependencies)
    else {
      try { tunnel.proxy.child.kill() } catch {}
    }
    await removeProxyConfig(tunnel.proxy.configPath, options.dependencies)
  }
  const logDirectory = path.join(resolveDataDirectory(tunnel.options), "remote-tunnel")
  try { await (options.dependencies?.unlink || (await import("node:fs/promises")).unlink)(path.join(logDirectory, "cloudflared.log")) } catch {}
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

function ownsTunnelCommandLine(commandLine, port) {
  if (typeof commandLine !== "string" || !/(?:^|[\\/\s"'])cloudflared(?:\.exe)?(?=$|[\s"'])/i.test(commandLine)) return false
  const target = commandLine.match(/--url(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i)
  const url = target?.[1] || target?.[2] || target?.[3]
  if (!url || !/(?:^|[\s"'])tunnel(?:$|[\s"'])/i.test(commandLine)) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === "http:" && parsed.hostname === "127.0.0.1" && parsed.port === String(Number(port))
  } catch {
    return false
  }
}

async function terminateOwnedPid(pid, port, dependencies = {}) {
  const commandLine = await commandLineFor(pid, dependencies)
  if (!ownsTunnelCommandLine(commandLine, port)) return false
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

function startTunnelProcess(instanceId, gateway, proxy, shortId, options = {}, dependencies = {}) {
  if (spawnPromises.has(instanceId)) return spawnPromises.get(instanceId)
  const existing = tunnels.get(instanceId)
  if (existing && !existing.stopping && childIsRunning(existing.child) && childIsRunning(existing.proxy?.child)) return Promise.resolve(existing)
  const spawn = dependencies.spawn || spawnProcess
  const resolveBinary = dependencies.resolveCloudflared || resolveCloudflared
  const readLog = dependencies.readLog || (logPath => readFile(logPath, "utf8"))
  const dataDir = resolveDataDirectory(options)

  const starting = (async () => {
    const binary = await resolveBinary(options, dataDir, dependencies.installDependencies)
    const logDirectory = path.join(dataDir, "remote-tunnel")
    await mkdir(logDirectory, { recursive: true, mode: 0o700 })
    await chmod(logDirectory, 0o700)
    const configPath = path.join(logDirectory, "cloudflared.yml")
    await writeFile(configPath, "originRequest: {}\n", { mode: 0o600 })
    await chmod(configPath, 0o600)
    const logPath = path.join(logDirectory, "cloudflared.log")
    const logDescriptor = openSync(logPath, "w", 0o600)
    let child
    try {
      await chmod(logPath, 0o600)
      child = spawn(binary, ["tunnel", "--url", "http://127.0.0.1:" + proxy.port, "--config", configPath, "--no-autoupdate", "--retries", "99"], {
        detached: true,
        windowsHide: true,
        cwd: os.tmpdir(),
        stdio: ["ignore", logDescriptor, logDescriptor],
        env: { ...process.env, TUNNEL_TRANSPORT_PROTOCOL: process.env.TUNNEL_TRANSPORT_PROTOCOL || "http2" },
      })
    } finally {
      closeSync(logDescriptor)
    }
    const tunnel = { child, options, port: proxy.port, gatewayPort: gateway.port, key: proxy.remoteKey, modelCount: gateway.modelCount, configPath, url: "", shortId, proxy, stopping: false }
    tunnels.set(instanceId, tunnel)

    return new Promise((resolve, reject) => {
      let settled = false
      let outputTail = ""
      const timeout = setTimeout(() => fail(new Error("Cloudflare Quick Tunnel 启动超时（90 秒）。")), START_TIMEOUT_MS)
      const fail = error => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        if (tunnels.get(instanceId) === tunnel) tunnels.delete(instanceId)
        try { child.kill() } catch {}
        reject(error)
      }
      child.once("error", fail)
      child.once("exit", code => {
        clearTimeout(timeout)
        if (!settled) {
          if (tunnels.get(instanceId) === tunnel) tunnels.delete(instanceId)
          void readFile(logPath, "utf8").then(logs => {
            fail(new Error("cloudflared 提前退出（" + (code ?? "signal") + "）。" + logs.slice(-1000)))
          }).catch(() => fail(new Error("cloudflared 提前退出（" + (code ?? "signal") + "）。")))
        }
      })
      const pollOutput = async () => {
        while (!settled && !tunnel.stopping) {
          try {
            outputTail = String(await readLog(logPath)).slice(-8000)
            const url = tunnelURLFromOutput(outputTail)
            if (url) {
              tunnel.url = url
              settled = true
              clearTimeout(timeout)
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
  })().finally(() => spawnPromises.delete(instanceId))

  spawnPromises.set(instanceId, starting)
  return starting
}

async function createTunnel(instanceId, gateway, options = {}, dependencies = {}) {
  const remoteKey = await getOrCreateRemoteKey(options, dependencies)
  const proxy = await (dependencies.startProxy || startRemoteProxy)(instanceId, gateway, remoteKey, options, dependencies)
  try {
    const state = await readState(options, dependencies.readFile || readFile)
    const shortId = state?.shortId || createShortId(dependencies.randomInt || randomInt)
    const tunnel = await startTunnelProcess(instanceId, gateway, proxy, shortId, options, dependencies)
    const workerURL = configuredWorkerURL(options)
    const publicURL = shortPublicURL(shortId, workerURL)
    if (!publicURL) throw new Error("9router Tunnel Worker 没有可用的公开短地址域名。")
    await (dependencies.registerTunnel
      ? dependencies.registerTunnel(shortId, tunnel.url, options)
      : registerTunnelURL(shortId, tunnel.url, options, dependencies))
    tunnel.publicURL = publicURL
    tunnel.workerURL = workerURL
    await writeState(options, {
      enabled: true,
      url: tunnel.url,
      port: tunnel.port,
      gatewayPort: gateway.port,
      shortId,
      pid: tunnel.child.pid,
      configPath: tunnel.configPath,
      proxyPid: proxy.child.pid,
      proxyPort: proxy.port,
      proxyConfigPath: proxy.configPath,
      workerURL,
    }, dependencies)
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
    await writeState(options, { enabled: false }, dependencies)
    throw error
  }
}

async function waitForTunnel(tunnel, options = {}, dependencies = {}) {
  const fetcher = dependencies.fetch || fetch
  const deadline = Date.now() + (options.healthTimeoutMs || 60_000)
  const workerURL = configuredWorkerURL(options)
  let registeredTunnelURL = ""
  let registeredPublicURL = ""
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
        if (dependencies.registerTunnel) await dependencies.registerTunnel(tunnel.shortId, tunnelURL, options)
        else await registerTunnelURL(tunnel.shortId, tunnelURL, options, dependencies)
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

async function monitorTunnelURL(instanceId, tunnel, options = {}, dependencies = {}) {
  const readLog = dependencies.readLog || (logPath => readFile(logPath, "utf8"))
  const register = dependencies.registerTunnel || ((shortId, url, currentOptions) => registerTunnelURL(shortId, url, currentOptions, dependencies))
  let registeredURL = tunnel.url
  let registeredPublicURL = tunnel.publicURL
  let registeredWorkerURL = configuredWorkerURL(options)
  const state = {
    enabled: true,
    port: tunnel.port,
    gatewayPort: tunnel.gatewayPort,
    shortId: tunnel.shortId,
    pid: tunnel.child.pid,
    configPath: tunnel.configPath,
    proxyPid: tunnel.proxy.child.pid,
    proxyPort: tunnel.proxy.port,
    proxyConfigPath: tunnel.proxy.configPath,
    workerURL: configuredWorkerURL(options),
  }
  while (!tunnel.stopping && childIsRunning(tunnel.child) && childIsRunning(tunnel.proxy.child)) {
    if (tunnel.detached) {
      const tunnelCommandLine = await commandLineFor(tunnel.pid, dependencies)
      const proxyCommandLine = await commandLineFor(tunnel.proxy.pid, dependencies)
      if (!ownsTunnelCommandLine(tunnelCommandLine, tunnel.port) ||
          !ownsProxyCommandLine(proxyCommandLine, tunnel.proxy.configPath, dependencies.platform || process.platform)) break
    }
    try {
      const logPath = path.join(resolveDataDirectory(options), "remote-tunnel", "cloudflared.log")
      const newestURL = tunnelURLFromOutput(await readLog(logPath))
      if (newestURL) tunnel.url = newestURL
      const workerURL = configuredWorkerURL(options)
      const publicURL = shortPublicURL(tunnel.shortId, workerURL)
      if (tunnel.url !== registeredURL || publicURL !== registeredPublicURL || workerURL !== registeredWorkerURL) {
        if (tunnel.stopping) break
        await register(tunnel.shortId, tunnel.url, options)
        if (tunnel.stopping) break
        registeredURL = tunnel.url
        registeredPublicURL = publicURL
        registeredWorkerURL = workerURL
        tunnel.publicURL = publicURL
        tunnel.workerURL = workerURL
        state.url = tunnel.url
        state.workerURL = configuredWorkerURL(options)
        await writeState(options, state, dependencies)
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, options.monitorIntervalMs || 1000))
  }
  if (!tunnel.stopping) await stopTunnel(instanceId, { ...options, skipMonitorWait: true, dependencies })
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
  const active = tunnels.get(instanceId)
  if (active && !active.stopping && childIsRunning(active.child) && childIsRunning(active.proxy.child)) {
    const previousWorkerURL = active.workerURL || configuredWorkerURL(options)
    const currentWorkerURL = configuredWorkerURL(options)
    if (previousWorkerURL !== currentWorkerURL) {
      try {
        if (dependencies.registerTunnel) await dependencies.registerTunnel(active.shortId, active.url, options)
        else await registerTunnelURL(active.shortId, active.url, options, dependencies)
        active.publicURL = shortPublicURL(active.shortId, currentWorkerURL)
        active.workerURL = currentWorkerURL
        await writeState(options, {
          enabled: true,
          url: active.url,
          port: active.port,
          gatewayPort: active.gatewayPort,
          shortId: active.shortId,
          pid: active.child.pid,
          configPath: active.configPath,
          proxyPid: active.proxy.pid,
          proxyPort: active.proxy.port,
          proxyConfigPath: active.proxy.configPath,
          workerURL: currentWorkerURL,
        }, dependencies)
      } catch {
        return null
      }
    }
    return active
  }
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
  if (!ownsTunnelCommandLine(commandLine, state.port)) return null
  const proxyCommandLine = await commandLineFor(state.proxyPid, dependencies)
  if (!ownsProxyCommandLine(proxyCommandLine, state.proxyConfigPath, dependencies.platform || process.platform)) return null
  const remoteKey = await readRemoteKey(options, dependencies)
  if (!remoteKey) return null
  try {
    const publicURL = shortPublicURL(state.shortId, configuredWorkerURL(options))
    if (!publicURL) return null
    const storedWorkerURL = state.workerURL || configuredWorkerURL(options)
    if (storedWorkerURL !== configuredWorkerURL(options)) {
      if (dependencies.registerTunnel) await dependencies.registerTunnel(state.shortId, url, options)
      else await registerTunnelURL(state.shortId, url, options, dependencies)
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
      url,
      publicURL: shortPublicURL(state.shortId, configuredWorkerURL(options)),
      workerURL: configuredWorkerURL(options),
      shortId: state.shortId,
      proxy,
      stopping: false,
      detached: true,
    }
    tunnels.set(instanceId, tunnel)
    void startTunnelMonitor(instanceId, tunnel, options, dependencies)
    return tunnel
  } catch {
    return null
  }
}

async function enableTunnel(instanceId, options = {}, dependencies = {}) {
  if (enablePromises.has(instanceId)) return enablePromises.get(instanceId)
  const enabling = performEnableTunnel(instanceId, options, dependencies).finally(() => enablePromises.delete(instanceId))
  enablePromises.set(instanceId, enabling)
  return enabling
}

async function disableTunnel(instanceId, options = {}, dependencies = {}) {
  const tunnel = await resumeTunnel(instanceId, options, dependencies)
  if (tunnel) {
    await stopTunnel(instanceId, { dependencies })
    return
  }
  const state = await readState(options, dependencies.readFile || readFile)
  if (state?.pid && state.port) await terminateOwnedPid(state.pid, state.port, dependencies)
  if (state?.proxyPid && state.proxyConfigPath) {
    await terminateOwnedProxy(state.proxyPid, state.proxyConfigPath, dependencies)
    await removeProxyConfig(state.proxyConfigPath, dependencies)
  }
  await writeState(options, { enabled: false, shortId: state?.shortId, workerURL: state?.workerURL || configuredWorkerURL(options) }, dependencies)
}

async function performEnableTunnel(instanceId, options = {}, dependencies = {}) {
  const resumed = await resumeTunnel(instanceId, options, dependencies)
  if (resumed) return resumed
  const stale = await readState(options, dependencies.readFile || readFile)
  if (stale?.pid && stale.port) await terminateOwnedPid(stale.pid, stale.port, dependencies)
  if (stale?.proxyPid && stale.proxyConfigPath) {
    await terminateOwnedProxy(stale.proxyPid, stale.proxyConfigPath, dependencies)
    await removeProxyConfig(stale.proxyConfigPath, dependencies)
  }
  const gateway = await checkGateway(options, dependencies)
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
    for (const child of [tunnel.child, tunnel.proxy?.child]) {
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
