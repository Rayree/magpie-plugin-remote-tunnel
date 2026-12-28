import test from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { EventEmitter } from "node:events"
import { setTimeout as sleep } from "node:timers/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import RemoteTunnelPlugin, { _internal } from "../index.mjs"
import { createRemoteProxyServer } from "../proxy-server.mjs"

test("resolves the gateway port and ignores nonnumeric LAN address values", () => {
  assert.equal(_internal.resolvePort({}, { MAGPIE_ADDR: "127.0.0.1:3811" }), 3811)
  assert.equal(_internal.resolvePort({}, { MAGPIE_ADDR: "bad-address" }), 3425)
  assert.equal(_internal.resolvePort({ gatewayPort: 0 }, {}), 3425)
  assert.equal(_internal.resolvePort({ gatewayPort: 5000 }, {}), 5000)
})

test("reads the Magpie LAN key from isolated settings", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-key-"))
  try {
    await mkdir(directory, { recursive: true })
    await writeFile(path.join(directory, "settings.json"), JSON.stringify({ lanKey: "sk-test-lan-key" }))
    assert.equal(await _internal.readGatewayKey({ configDir: directory }), "sk-test-lan-key")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("probes the protected local model list and rejects empty or invalid keys", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-probe-"))
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url, init })
    return new Response(JSON.stringify({ data: [{ id: "model-a" }] }), { headers: { "content-type": "application/json" } })
  }
  try {
    const gateway = await _internal.checkGateway({ gatewayPort: 3451, gatewayKey: "long-test-key-123" }, { fetch: fetcher })
    assert.equal(gateway.port, 3451)
    assert.equal(gateway.modelCount, 1)
    assert.equal(calls[0].url, "http://127.0.0.1:3451/v1/models")
    assert.equal(calls[0].init.headers.authorization, "Bearer long-test-key-123")
    await assert.rejects(() => _internal.checkGateway({ configDir: directory }, { fetch: fetcher }), /LAN API Key/)
    await assert.rejects(() => _internal.fetchModels("http://localhost/v1", "key", async () => new Response("unauthorized", { status: 401 })), /Magpie 网关模型接口/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("stores an enabled model allowlist using only IDs in the current Magpie catalog", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-filter-"))
  try {
    const fetcher = async () => new Response(JSON.stringify({
      data: [{ id: "model-a", name: "Model A" }, { id: "model-b" }],
    }), { headers: { "content-type": "application/json" } })
    const models = await _internal.listAvailableModels({ gatewayPort: 3451, gatewayKey: "gateway-test", dataDir }, { fetch: fetcher })
    assert.deepEqual(models, [{ id: "model-a", name: "Model A" }, { id: "model-b", name: "model-b" }])
    const filter = await _internal.saveModelFilter({ gatewayPort: 3451, gatewayKey: "gateway-test", dataDir }, {
      enabled: true,
      modelIds: ["model-b", "unknown", "model-b"],
    }, { fetch: fetcher })
    assert.deepEqual(filter, { enabled: true, modelIds: ["model-b"] })
    assert.deepEqual(await _internal.readModelFilter({ dataDir }), filter)
    assert.equal((await stat(path.join(dataDir, "remote-tunnel", "model-filter.json"))).mode & 0o777, 0o600)
    await assert.rejects(() => _internal.saveModelFilter({ dataDir }, { enabled: true }), /模型筛选设置无效/)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("extracts only public Quick Tunnel addresses", () => {
  assert.equal(_internal.publicOrigin("https://clean-fox.trycloudflare.com"), "https://clean-fox.trycloudflare.com")
  assert.equal(_internal.publicOrigin("https://api.trycloudflare.com"), "")
  assert.equal(_internal.publicOrigin("http://clean-fox.trycloudflare.com"), "")
  assert.equal(_internal.publicOrigin("https://user:pass@clean-fox.trycloudflare.com"), "")
  assert.equal(_internal.tunnelURLFromOutput("level=info url=https://api.trycloudflare.com https://clean-fox.trycloudflare.com"), "https://clean-fox.trycloudflare.com")
})

test("lets cloudflared choose its transport unless the host explicitly overrides it", () => {
  assert.equal(_internal.cloudflaredEnvironment({}, { PATH: "/bin" }).TUNNEL_TRANSPORT_PROTOCOL, "auto")
  assert.equal(_internal.cloudflaredEnvironment({ tunnelTransportProtocol: "quic" }, { PATH: "/bin" }).TUNNEL_TRANSPORT_PROTOCOL, "quic")
  assert.equal(_internal.cloudflaredEnvironment({}, { PATH: "/bin", TUNNEL_TRANSPORT_PROTOCOL: "http2" }).TUNNEL_TRANSPORT_PROTOCOL, "http2")
})

test("builds and registers the 9router short tunnel URL", async () => {
  assert.equal(_internal.createShortId(() => 1), "bbbbbb")
  assert.equal(_internal.shortPublicURL("bbbbbb", "https://abc-tunnel.us"), "https://rbbbbbb.abc-tunnel.us")
  assert.equal(_internal.shortPublicURL("bbbbbb", "https://example.net"), "https://rbbbbbb.example.net")
  assert.equal(_internal.shortPublicURL("bbbbbb", "https://abc-tunnel.us/base"), "")
  assert.equal(_internal.shortPublicURL("too-long", "https://abc-tunnel.us"), "")
  let request
  await _internal.registerTunnelURL("bbbbbb", "https://silver-fern.trycloudflare.com", { workerURL: "https://abc-tunnel.us" }, {
    fetch: async (url, init) => {
      request = { url, init }
      return new Response("ok", { status: 200 })
    },
  })
  assert.equal(request.url, "https://abc-tunnel.us/api/tunnel/register")
  assert.deepEqual(JSON.parse(request.init.body), { shortId: "bbbbbb", tunnelUrl: "https://silver-fern.trycloudflare.com" })
  await assert.rejects(() => _internal.registerTunnelURL("bbbbbb", "https://silver-fern.trycloudflare.com", {}, {
    fetch: async () => new Response("error", { status: 403 }),
  }), /Worker 注册失败/)
  await assert.rejects(() => _internal.registerTunnelURL("bbbbbb", "https://silver-fern.trycloudflare.com/extra", {}, {
    fetch: async () => new Response("unexpected"),
  }), /注册参数无效/)
})

test("state files omit keys and are written with private permissions", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-state-"))
  try {
    await _internal.writeState({ dataDir: directory }, { enabled: true, url: "https://clean-fox.trycloudflare.com", port: 3425, pid: 321 })
    const file = path.join(directory, "remote-tunnel", "state.json")
    const text = await readFile(file, "utf8")
    const metadata = await stat(file)
    assert.equal(JSON.parse(text).enabled, true)
    assert.equal(text.includes("apiKey"), false)
    assert.equal(text.includes("lanKey"), false)
    assert.equal(metadata.mode & 0o777, 0o600)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("state writes serialize so disabling cannot be overwritten by a late enable write", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-state-race-"))
  const originalWrite = writeFile
  let releaseFirstWrite
  let firstWriteEntered
  const entered = new Promise(resolve => { firstWriteEntered = resolve })
  const write = async (...args) => {
    if (args[0].endsWith("state.json.tmp") && !releaseFirstWrite) {
      await new Promise(resolve => { releaseFirstWrite = resolve; firstWriteEntered() })
    }
    return originalWrite(...args)
  }
  try {
    const enabling = _internal.writeState({ dataDir }, { enabled: true, url: "https://clean-fox.trycloudflare.com" }, { writeFile: write })
    await entered
    const disabling = _internal.writeState({ dataDir }, { enabled: false })
    releaseFirstWrite()
    await Promise.all([enabling, disabling])
    const state = JSON.parse(await readFile(path.join(dataDir, "remote-tunnel", "state.json"), "utf8"))
    assert.equal(state.enabled, false)
  } finally {
    releaseFirstWrite?.()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("generates the remote key once and stores it in a private config directory", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-secret-"))
  try {
    const options = { dataDir }
    const first = await _internal.getOrCreateRemoteKey(options)
    const second = await _internal.getOrCreateRemoteKey(options)
    assert.match(first, /^magpie-remote-/)
    assert.equal(second, first)
    const file = path.join(dataDir, "remote-tunnel", "remote-key.json")
    assert.equal(JSON.parse(await readFile(file, "utf8")).key, first)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("remote key creation propagates storage failures without returning an unsaved secret", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-key-error-"))
  try {
    const options = { dataDir }
    await assert.rejects(() => _internal.getOrCreateRemoteKey(options, { chmod: async () => { throw new Error("storage denied") } }), /storage denied/)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("process ownership checks require the exact tunnel command and local port", () => {
  const command = "/opt/cloudflared tunnel --url http://127.0.0.1:3425 --no-autoupdate"
  assert.equal(_internal.ownsTunnelCommandLine(command, 3425), true)
  assert.equal(_internal.ownsTunnelCommandLine("/opt/cloudflared tunnel --url http://127.0.0.1:3425-other", 3425), false)
  assert.equal(_internal.ownsTunnelCommandLine("/opt/cloudflared tunnel http://127.0.0.1:3425", 3425), false)
  assert.equal(_internal.ownsTunnelCommandLine(command, 3426), false)
  assert.equal(_internal.ownsTunnelCommandLine("/opt/other tunnel --url http://127.0.0.1:3425", 3425), false)
  assert.equal(_internal.ownsTunnelCommandLine("/opt/notcloudflared tunnel --url http://127.0.0.1:3425", 3425), false)
  assert.equal(_internal.ownsTunnelCommandLine("/opt/cloudflared-tampered tunnel --url http://127.0.0.1:3425", 3425), false)
  assert.equal(_internal.ownsTunnelCommandLine("/opt/cloudflared --not-tunnel --url http://127.0.0.1:3425", 3425), false)
  assert.equal(_internal.ownsTunnelCommandLine("", 3425), false)
})

test("proxy process ownership requires its own script and config path", () => {
  const script = path.join(os.tmpdir(), "magpie-remote-tunnel", "proxy-server.mjs")
  const config = path.join(os.tmpdir(), "magpie-remote-tunnel", "proxy.json")
  assert.equal(_internal.ownsProxyCommandLine("node " + script + " " + config, config), true)
  assert.equal(_internal.ownsProxyCommandLine("node \"" + script + "\" \"" + config + "\"", config, "win32"), true)
  assert.equal(_internal.ownsProxyCommandLine("node " + script + " " + config + "-other", config), false)
  assert.equal(_internal.ownsProxyCommandLine("node unrelated.mjs " + config, config), false)
  assert.equal(_internal.ownsProxyCommandLine("node " + script + " " + config.replace(".json", "-other.json"), config), false)
})

test("rejects forwarding headers supplied by remote clients before reaching Magpie", async () => {
  const remoteKey = "remote-proxy-test-key"
  const gateway = http.createServer((request, response) => {
    assert.equal(request.headers["x-forwarded-for"], undefined)
    assert.equal(request.headers["x-real-ip"], undefined)
    assert.equal(request.headers["x-9r-peer-token"], undefined)
    response.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}')
  })
  await new Promise(resolve => gateway.listen(0, "127.0.0.1", resolve))
  const proxy = createRemoteProxyServer({ gatewayPort: gateway.address().port, gatewayKey: "local-proxy-test-key", remoteKey })
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve))
  try {
    await fetch("http://127.0.0.1:" + proxy.address().port + "/v1/models", {
      headers: {
        authorization: "Bearer " + remoteKey,
        "x-forwarded-for": "127.0.0.1",
        "x-real-ip": "127.0.0.1",
        "x-9r-peer-token": "forged-peer-token",
      },
    })
  } finally {
    await Promise.all([
      new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections?.() }),
      new Promise(resolve => gateway.close(resolve)),
    ])
  }
})

test("remote key creation is serialized and returns the single persisted value", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-key-race-"))
  try {
    const [first, second] = await Promise.all([
      _internal.getOrCreateRemoteKey({ dataDir }),
      _internal.getOrCreateRemoteKey({ dataDir }),
    ])
    assert.equal(first, second)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("proxy authenticates a remote key, replaces it with the LAN key and streams responses", async () => {
  const remoteKey = "remote-proxy-test-key"
  const gateway = http.createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bearer local-proxy-test-key")
    assert.equal(request.url, "/v1/chat/completions?stream=true")
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write("data: first\n\n")
    setTimeout(() => response.end("data: [DONE]\n\n"), 5)
  })
  await new Promise(resolve => gateway.listen(0, "127.0.0.1", resolve))
  const proxy = createRemoteProxyServer({ gatewayPort: gateway.address().port, gatewayKey: "local-proxy-test-key", remoteKey })
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve))
  const baseURL = "http://127.0.0.1:" + proxy.address().port
  try {
    const denied = await fetch(baseURL + "/v1/models")
    assert.equal(denied.status, 401)
    const response = await fetch(baseURL + "/v1/chat/completions?stream=true", {
      headers: { authorization: "Bearer " + remoteKey },
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("content-type"), "text/event-stream")
    assert.equal(await response.text(), "data: first\n\ndata: [DONE]\n\n")
  } finally {
    await Promise.all([
      new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections?.() }),
      new Promise(resolve => gateway.close(resolve)),
    ])
  }
})

test("proxy filters the remote model catalog and blocks requests for unselected models", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-filter-proxy-"))
  const remoteKey = "remote-proxy-test-key"
  let forwardedChat = ""
  const gateway = http.createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bearer local-proxy-test-key")
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }))
      return
    }
    if (request.url === "/v1/models/model-b") {
      response.writeHead(200, { "content-type": "application/json" }).end('{"id":"model-b"}')
      return
    }
    if (request.url === "/v1beta/models/model-b:generateContent") {
      request.resume()
      response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}')
      return
    }
    if (request.url === "/v1/chat/completions") {
      let body = ""
      request.setEncoding("utf8")
      request.on("data", chunk => { body += chunk })
      request.on("end", () => {
        forwardedChat = body
        response.writeHead(200, { "content-type": "application/json" }).end(body)
      })
      return
    }
    if (request.url === "/v1/messages") {
      request.resume()
      request.once("end", () => response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'))
    }
  })
  await new Promise(resolve => gateway.listen(0, "127.0.0.1", resolve))
  const filterPath = path.join(dataDir, "model-filter.json")
  await writeFile(filterPath, JSON.stringify({ enabled: true, modelIds: ["model-b"] }))
  const proxy = createRemoteProxyServer({
    gatewayPort: gateway.address().port,
    gatewayKey: "local-proxy-test-key",
    remoteKey,
    modelFilterPath: filterPath,
  })
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve))
  const baseURL = "http://127.0.0.1:" + proxy.address().port
  const headers = { authorization: "Bearer " + remoteKey, "content-type": "application/json" }
  try {
    const modelsResponse = await fetch(baseURL + "/v1/models", { headers })
    assert.equal(modelsResponse.status, 200)
    assert.deepEqual((await modelsResponse.json()).data, [{ id: "model-b" }])

    const allowedDetail = await fetch(baseURL + "/v1/models/model-b", { headers })
    assert.equal(allowedDetail.status, 200)
    const deniedDetail = await fetch(baseURL + "/v1/models/model-a", { headers })
    assert.equal(deniedDetail.status, 403)
    const deniedCatalogHead = await fetch(baseURL + "/v1/models", { method: "HEAD", headers })
    assert.equal(deniedCatalogHead.status, 403)

    const denied = await fetch(baseURL + "/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "model-a", messages: [] }),
    })
    assert.equal(denied.status, 403)
    assert.equal(forwardedChat, "")

    const missingModel = await fetch(baseURL + "/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ messages: [] }),
    })
    assert.equal(missingModel.status, 403)

    const deniedQueryModel = await fetch(baseURL + "/v1/chat/completions?model=model-a", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "model-b", messages: [] }),
    })
    assert.equal(deniedQueryModel.status, 403)

    const allowedGemini = await fetch(baseURL + "/v1beta/models/model-b:generateContent", {
      method: "POST",
      headers,
      body: JSON.stringify({ contents: [] }),
    })
    assert.equal(allowedGemini.status, 200)
    const deniedGemini = await fetch(baseURL + "/v1beta/models/model-a:generateContent", {
      method: "POST",
      headers,
      body: JSON.stringify({ contents: [] }),
    })
    assert.equal(deniedGemini.status, 403)

    const multipartBody = [
      "--model-boundary",
      'Content-Disposition: form-data; name="model"',
      "",
      "model-a",
      "--model-boundary--",
      "",
    ].join("\r\n")
    const deniedMultipart = await fetch(baseURL + "/v1/messages", {
      method: "POST",
      headers: { ...headers, "content-type": "multipart/form-data; boundary=model-boundary" },
      body: multipartBody,
    })
    assert.equal(deniedMultipart.status, 403)

    const allowedMultipart = await fetch(baseURL + "/v1/messages", {
      method: "POST",
      headers: { ...headers, "content-type": "multipart/form-data; boundary=model-boundary" },
      body: multipartBody.replace("model-a", "model-b"),
    })
    assert.equal(allowedMultipart.status, 200)

    const allowed = await fetch(baseURL + "/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "model-b", messages: [] }),
    })
    assert.equal(allowed.status, 200)
    assert.equal(JSON.parse(forwardedChat).model, "model-b")
  } finally {
    await Promise.all([
      new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections?.() }),
      new Promise(resolve => { gateway.close(resolve); gateway.closeAllConnections?.() }),
    ])
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("proxy removes query API keys while retaining unrelated query parameters", async () => {
  const remoteKey = "remote-proxy-test-key"
  const gateway = http.createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bearer local-proxy-test-key")
    assert.equal(request.url, "/v1/models?limit=7")
    response.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}')
  })
  await new Promise(resolve => gateway.listen(0, "127.0.0.1", resolve))
  const proxy = createRemoteProxyServer({ gatewayPort: gateway.address().port, gatewayKey: "local-proxy-test-key", remoteKey })
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve))
  try {
    const response = await fetch("http://127.0.0.1:" + proxy.address().port + "/v1/models?key=" + encodeURIComponent(remoteKey) + "&limit=7")
    assert.equal(response.status, 200)
  } finally {
    await Promise.all([
      new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections?.() }),
      new Promise(resolve => gateway.close(resolve)),
    ])
  }
})

test("starts the packaged proxy child and confirms its loopback health endpoint", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-proxy-child-"))
  try {
    const proxy = await _internal.startRemoteProxy("proxy-child-test", {
      port: 3425,
      key: "proxy-child-lan-key",
      modelCount: 1,
    }, "proxy-child-remote-key", { dataDir, proxyStartTimeoutMs: 3000 })
    const response = await fetch("http://127.0.0.1:" + proxy.port + "/_magpie_remote_health")
    assert.equal(response.status, 200)
    assert.equal(await response.text(), "ok")
    const config = JSON.parse(await readFile(proxy.configPath, "utf8"))
    assert.equal(config.gatewayKey, "proxy-child-lan-key")
    assert.equal(config.remoteKey, "proxy-child-remote-key")
    assert.equal(config.modelFilterPath, path.join(dataDir, "remote-tunnel", "model-filter.json"))
    const commandLine = await _internal.commandLineFor(proxy.pid)
    assert.equal(_internal.ownsProxyCommandLine(commandLine, proxy.configPath), true)
    const exitPromise = new Promise(resolve => proxy.child.once("exit", code => resolve(code)))
    assert.equal(await _internal.terminateOwnedProxy(proxy.pid, proxy.configPath), true)
    const exitCode = await exitPromise
    assert.equal(typeof exitCode, "number")
    await rm(proxy.configPath, { force: true })
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("provider actions require the saved control identity and do not expose credentials during sign-in", async () => {
  const plugin = await RemoteTunnelPlugin({ magpie: { cardActions: true } }, { instanceId: "test" })
  assert.equal(plugin.auth.provider, "magpie-remote-tunnel")
  assert.equal(plugin.auth.single, true)
  assert.equal(typeof plugin.auth.methods[0].authorize, "function")
  assert.equal(plugin.auth.methods[0].keyless, true)
  assert.equal(plugin.auth.methods[0].prompts[0].validate("NO"), "请输入 ENABLE 确认。")
  assert.equal(plugin.auth.methods[0].prompts[0].validate("ENABLE"), undefined)
  const result = await plugin.auth.methods[0].authorize({ confirm: "wrong" })
  assert.equal(result.type, "failed")
  assert.match(result.error, /输入 ENABLE/)
  await assert.rejects(() => plugin.auth.action(async () => ({ key: "wrong", metadata: { instanceId: "test" } }), null, { id: "show-connection" }), /账号校验失败/)
})

test("starts and verifies a simulated tunnel without exposing its key through its URL", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-start-"))
  const calls = []
  let child
  let updatedTunnelLog = ""
  const spawn = (binary, args, options) => {
    const process = new EventEmitter()
    process.pid = 93421
    process.exitCode = null
    process.signalCode = null
    process.kill = () => { process.exitCode = 0; process.emit("exit", 0); return true }
    process.unref = () => {}
    child = process
    calls.push({ binary, args, options })
    return process
  }
  const fetcher = async (url, init) => {
    if (url === "http://127.0.0.1:3452/v1/models") assert.equal(init.headers.authorization, "Bearer gateway-key-test")
    else assert.equal(init.headers.authorization, "Bearer remote-test-key")
    return new Response(JSON.stringify({ data: [{ id: "model-one" }] }), { headers: { "content-type": "application/json" } })
  }
  try {
    let registeredShortId = ""
    const tunnelOptions = { dataDir, gatewayPort: 3452, gatewayKey: "gateway-key-test", remoteKey: "remote-test-key", healthIntervalMs: 1, workerURL: "https://abc-tunnel.us" }
    const dependencies = {
        fetch: fetcher,
        randomInt: () => 1,
        spawn,
        startProxy: async (_instanceId, _gateway, remoteKey) => ({ child: { pid: 93420, exitCode: null, kill() { this.exitCode = 0 } }, pid: 93420, port: 4200, configPath: path.join(dataDir, "proxy.json"), remoteKey }),
        readLog: async file => file.endsWith("cloudflared.log") ? (updatedTunnelLog || "Registered tunnel connection https://silver-fern.trycloudflare.com") : "",
        registerTunnel: async (shortId, url) => { registeredShortId = shortId; assert.match(shortId, /^[abcdefghijklmnpqrstuvwxyz23456789]{6}$/); assert.match(url, /^https:\/\/(?:silver-fern|quiet-river)\.trycloudflare\.com$/) },
        verifyPublicURL: async (url, key) => { assert.equal(url, "https://r" + registeredShortId + ".abc-tunnel.us"); assert.equal(key, "remote-test-key"); return [{ id: "model-one" }] },
        resolveCloudflared: async () => "/fake/cloudflared",
      }
    const [first, second] = await Promise.all([
      _internal.enableTunnel("isolated", tunnelOptions, dependencies),
      _internal.enableTunnel("isolated", tunnelOptions, dependencies),
    ])
    assert.equal(first, second)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].args.slice(0, 3), ["tunnel", "--url", "http://127.0.0.1:4200"])
    assert.equal(first.publicURL, "https://r" + registeredShortId + ".abc-tunnel.us")
    assert.equal(first.modelCount, 1)
    assert.equal(child.exitCode, null)
    assert.equal(_internal.childIsRunning({ exitCode: null, signalCode: null }), true)
    assert.equal(_internal.childIsRunning({ exitCode: null, signalCode: "SIGTERM" }), false)
    const refreshed = "Registered tunnel connection https://quiet-river.trycloudflare.com"
    updatedTunnelLog = refreshed
    await writeFile(path.join(dataDir, "remote-tunnel", "cloudflared.log"), refreshed)
    const monitorDeadline = Date.now() + 3000
    while (first.url !== "https://quiet-river.trycloudflare.com" && Date.now() < monitorDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(first.url, "https://quiet-river.trycloudflare.com")
    assert.equal(registeredShortId.length, 6)
    await _internal.stopTunnel("isolated", { persist: false })
    assert.equal(child.exitCode, 0)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("reconnects a live tunnel after an edge disconnect while preserving its short address and proxy key", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-edge-recovery-"))
  const options = {
    dataDir,
    gatewayPort: 3452,
    gatewayKey: "gateway-test",
    remoteKey: "remote-test-key",
    workerURL: "https://abc-tunnel.us",
    edgeReconnectGraceMs: 0,
    monitorIntervalMs: 1,
    recoveryRetryMs: 1,
  }
  let launches = 0
  let proxyStarts = 0
  let log = "Registered tunnel connection https://silver-fern.trycloudflare.com"
  const registrations = []
  const spawn = () => {
    const child = new EventEmitter()
    child.pid = 94100 + ++launches
    child.exitCode = null
    child.signalCode = null
    child.kill = () => {
      if (child.exitCode !== null) return true
      child.exitCode = 0
      child.signalCode = "SIGTERM"
      child.emit("exit", 0)
      return true
    }
    child.unref = () => {}
    return child
  }
  const dependencies = {
    spawn,
    resolveCloudflared: async () => "/fake/cloudflared",
    readLog: async file => file.endsWith("cloudflared.log") ? log : "Registered tunnel connection https://quiet-river.trycloudflare.com",
    fetch: async () => Response.json({error:"Remote Magpie key required"}, {status:401}),
    startProxy: async () => {
      proxyStarts++
      return {
        child: { pid: 94099, exitCode: null, signalCode: null, kill() { this.exitCode = 0 } },
        pid: 94099,
        port: 4202,
        configPath: path.join(dataDir, "proxy.json"),
        remoteKey: "remote-test-key",
      }
    },
    registerTunnel: async (shortId, url) => { registrations.push({ shortId, url }) },
  }
  try {
    await _internal.writeState(options, { enabled: true, shortId: "bbbbbb" })
    const initial = await _internal.createTunnel("edge-recovery", { port: 3452, key: "gateway-test", modelCount: 1 }, options, dependencies)
    log = "Lost connection with the edge"
    const monitor = _internal.monitorTunnelURL("edge-recovery", initial, options, dependencies)
    initial.monitorPromise = monitor
    const deadline = Date.now() + 3000
    while ((await _internal.readState(options))?.pid !== 94102 && Date.now() < deadline) await sleep(5)
    assert.equal(proxyStarts, 1)
    assert.equal(launches, 2)
    assert.deepEqual(registrations, [
      { shortId: "bbbbbb", url: "https://silver-fern.trycloudflare.com" },
      { shortId: "bbbbbb", url: "https://quiet-river.trycloudflare.com" },
    ])
    const active = await _internal.resumeTunnel("edge-recovery", options, dependencies)
    assert.equal(active.publicURL, "https://rbbbbbb.abc-tunnel.us")
    assert.equal(active.key, "remote-test-key")
    assert.equal(JSON.parse(await readFile(path.join(dataDir, "remote-tunnel", "state.json"))).shortId, "bbbbbb")
    await _internal.stopTunnel("edge-recovery", { persist: false })
    await monitor
  } finally {
    await _internal.stopTunnel("edge-recovery", {persist:false})
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("completes enable after Worker registration without waiting for short-host propagation", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-async-enable-"))
  const process = new EventEmitter()
  process.pid = 93431
  process.exitCode = null
  process.signalCode = null
  process.kill = () => { process.exitCode = 0; process.emit("exit", 0); return true }
  process.unref = () => {}
  let registered
  const tunnelOptions = {
    dataDir,
    gatewayPort: 3452,
    gatewayKey: "gateway-key-test",
    remoteKey: "remote-test-key",
    workerURL: "https://abc-tunnel.us",
  }
  const dependencies = {
    spawn: () => process,
    resolveCloudflared: async () => "/fake/cloudflared",
    readLog: async () => "Registered tunnel connection https://silver-fern.trycloudflare.com",
    startProxy: async () => ({
      child: { pid: 93430, exitCode: null, signalCode: null, kill() { this.exitCode = 0 } },
      pid: 93430,
      port: 4201,
      configPath: path.join(dataDir, "proxy.json"),
      remoteKey: "remote-test-key",
    }),
    registerTunnel: async (shortId, url) => { registered = { shortId, url } },
  }
  try {
    const tunnel = await _internal.createTunnel("async-enable", { port: 3452, key: "gateway-key-test", modelCount: 1 }, tunnelOptions, dependencies)
    assert.deepEqual(registered, { shortId: tunnel.shortId, url: "https://silver-fern.trycloudflare.com" })
    assert.equal(tunnel.publicURL, "https://r" + tunnel.shortId + ".abc-tunnel.us")
    assert.equal(JSON.parse(await readFile(path.join(dataDir, "remote-tunnel", "state.json"))).enabled, true)
    await _internal.stopTunnel("async-enable", { persist: false })
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("retries a Quick Tunnel EOF and Worker outage with the same proxy and address", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-retry-"))
  const options = { dataDir, remoteKey: "remote-test" }
  const gateway = { port: 3452, key: "gateway-test", modelCount: 1 }
  let launches = 0
  let registrations = 0
  let proxies = 0
  const delays = []
  const dependencies = {
    startProxy: async () => {
      proxies++
      return { child: { pid: 32100, exitCode: null, kill() { this.exitCode = 0 } }, port: 4000 }
    },
    resolveCloudflared: async () => "/fake/cloudflared",
    spawn: () => {
      const child = new EventEmitter()
      child.pid = 32101 + launches++
      child.exitCode = null
      child.kill = () => { child.exitCode = 0 }
      if (launches === 1) queueMicrotask(() => {
        child.exitCode = 1
        child.emit("exit", 1)
      })
      return child
    },
    readLog: async () => launches === 1
      ? 'failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": EOF'
      : "Registered tunnel connection https://silver-fern.trycloudflare.com",
    fetch: async (url, init) => {
      assert.equal(JSON.parse(init.body).shortId, "bbbbbb")
      return new Response("", { status: ++registrations === 1 ? 503 : 200 })
    },
    sleep: async ms => { delays.push(ms) },
  }
  try {
    await _internal.writeState(options, { enabled: true, shortId: "bbbbbb" })
    const tunnel = await _internal.createTunnel("retry", gateway, options, dependencies)
    assert.equal(tunnel.publicURL, "https://rbbbbbb.abc-tunnel.us")
    assert.equal(launches, 2)
    assert.equal(proxies, 1)
    assert.equal(registrations, 2)
    assert.deepEqual(delays, [2000, 2000])
    assert.equal((await _internal.readState(options)).enabled, true)
  } finally {
    await _internal.stopTunnel("retry")
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("cleans up a proxy and preserves the short address on a permanent startup failure", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-fail-start-"))
  let killed = false
  let removedConfig = false
  try {
    await _internal.writeState({ dataDir }, { enabled: true, shortId: "cccccc", pid: 32104 })
    await assert.rejects(() => _internal.createTunnel("failed-start", { port: 3452, key: "gateway-test", modelCount: 1 }, {
      dataDir,
      remoteKey: "remote-test",
      createTunnel: undefined,
    }, {
      startProxy: async () => ({
        child: { pid: 32100, exitCode: null, kill() { killed = true } },
        pid: 32100,
        port: 4000,
        configPath: path.join(dataDir, "proxy-config.json"),
      }),
      resolveCloudflared: async () => { throw new Error("cloudflared install failed") },
      sleep: async () => assert.fail("an install error is not transient"),
      unlink: async () => { removedConfig = true },
    }), /cloudflared install failed/)
    assert.equal(killed, true)
    assert.equal(removedConfig, true)
    const state = await _internal.readState({ dataDir })
    assert.equal(state.enabled, false)
    assert.equal(state.pid, null)
    assert.equal(state.shortId, "cccccc")
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("terminates a detached proxy child when the host exits", () => {
  const killed = []
  const tunnel = { child: { pid: 102, exitCode: null, signalCode: null }, proxy: { child: { pid: 103, exitCode: null, signalCode: null } } }
  _internal.stopOwnedChildrenOnExit([tunnel], (pid, signal) => { killed.push([pid, signal]) })
  assert.deepEqual(killed, [[102, "SIGTERM"], [103, "SIGTERM"]])
})

test("connection info shows the short URL and isolated remote key", () => {
  const text = _internal.connectionInfo({ publicURL: "https://rbbbbbb.abc-tunnel.us", key: "remote-test-key" })
  assert.match(text, /https:\/\/rbbbbbb\.abc-tunnel\.us\/v1/)
  assert.match(text, /remote-test-key/)
  assert.doesNotMatch(text, /local-lan-key/)
})
