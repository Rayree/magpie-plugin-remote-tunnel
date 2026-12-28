import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"
import os from "node:os"
import path from "node:path"
import vm from "node:vm"
import plugin from "../entry.mjs"
import { _internal } from "../index.mjs"
import { startControlServer } from "../server.mjs"

test("exports a page service entry instead of a provider entry", async () => {
  assert.equal(plugin.id, "magpie-remote-tunnel")
  assert.equal(typeof plugin.server, "function")
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.version, "0.2.11")
  assert.equal(pkg.main, "./entry.mjs")
  assert.equal(pkg.homepage, "https://github.com/Rayree/magpie-plugin-remote-tunnel#readme")
  assert.ok(pkg.keywords.includes("magpie-page"))
  assert.equal(pkg.repository.url, "https://github.com/Rayree/magpie-plugin-remote-tunnel.git")
  assert.equal(pkg.bugs.url, "https://github.com/Rayree/magpie-plugin-remote-tunnel/issues")
  assert.equal(pkg.magpie.page.file, "page/index.html")
  assert.equal(pkg.magpie.page.service.option, "port")
})

test("marketplace lists the remote model controls and uses the page's cloud arrow", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const { icon, summary } = pkg.magpie
  assert.match(pkg.description, /Cloudflare Quick Tunnel/)
  assert.match(summary.zh, /本机模型.*选择.*独立 Key/)
  assert.match(summary.en, /choose which models.*separate API key/i)
  for (const text of [summary.zh, summary.en]) assert.ok(Buffer.byteLength(text) <= 300)

  const html = await readFile(new URL("../ui/index.html", import.meta.url), "utf8")
  const cloud = html.match(/\.transfer-icon\s*\{[^}]*--icon:\s*path\("([^"]+)"\)/)
  assert.ok(cloud, "missing control page icon")
  assert.match(icon, /^data:image\/svg\+xml;base64,/)
  assert.ok(Buffer.byteLength(icon) < 1024 * 1024)
  const svg = Buffer.from(icon.split(",")[1], "base64").toString("utf8")
  assert.ok(svg.includes('d="' + cloud[1] + '"'))
})

test("control page contains the host rewarm recovery path", async () => {
  const script = await readFile(new URL("../ui/app.js", import.meta.url), "utf8")
  assert.match(script, /_magpie_page/)
  assert.match(script, /scheduleRecovery/)
  assert.match(script, /location\.replace\(target\)/)
})

function pageDocument(html, token = "test-token") {
  function element() {
    const classes = new Set();
    return {
      textContent: "", value: "", children: [], disabled: false, checked: false,
      classList: {
        add(value) { classes.add(value) },
        remove(value) { classes.delete(value) },
        contains(value) { return classes.has(value) },
      },
      addEventListener(name, fn) { this[name] = fn },
      append(...children) { this.children.push(...children) },
      replaceChildren(...children) { this.children = children },
      focus() {},
    }
  }
  const elements = new Map(Array.from(html.matchAll(/ id="([^"]+)"/g), match => [match[1], element()]))
  elements.get("phase").textContent = "读取中…"
  elements.get("keyRow").classList.add("hidden")
  return {
    body: { dataset: { magpieRemoteToken: token } }, elements,
    getElementById: id => elements.get(id), createElement: element,
  }
}

class Option {
  constructor(text, value) {
    this.textContent = text
    this.value = value
  }
}

test("control page replaces the loading label when its service is unreachable", async () => {
  const html = await readFile(new URL("../ui/index.html", import.meta.url), "utf8")
  const script = await readFile(new URL("../ui/app.js", import.meta.url), "utf8")

  const document = pageDocument(html)
  const { elements } = document
  vm.runInNewContext(script, {
    document, Option,
    URL,
    window: { location: { href: "http://localhost/_magpie/plugin/_magpie/service/test/" } },
    fetch: async () => { throw new TypeError("Failed to fetch") },
    setInterval() {},
  })
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(elements.get("phase").textContent, "控制服务不可用")
  assert.match(elements.get("message").textContent, /无法连接插件控制服务/)
  assert.equal(elements.get("start").disabled, false)
})

test("control page fetches a fresh service token and retries once after an expired token", async () => {
  const script = await readFile(new URL("../ui/app.js", import.meta.url), "utf8")
  const html = await readFile(new URL("../ui/index.html", import.meta.url), "utf8")
  const document = pageDocument(html, "stale-token")
  const { elements } = document
  const requests = []
  vm.runInNewContext(script, {
    document, Option,
    URL,
    window: { location: { href: "http://localhost/_magpie/plugin/_magpie/service/test/" } },
    fetch: async (url, init = {}) => {
      const requestURL = new URL(url)
      requests.push({ url: requestURL, headers: init.headers || {} })
      if (requestURL.pathname === "/_magpie/plugin/_magpie/service/test/") {
        return { ok: true, text: async () => '<body data-magpie-remote-token="fresh-token">' }
      }
      if (requestURL.pathname.endsWith("/api/status") && requests.filter((request) => request.url.pathname.endsWith("/api/status")).length === 1) {
        return { ok: false, status: 401, json: async () => ({ error: "stale token" }) }
      }
      return { ok: true, status: 200, json: async () => ({ phase: "off", enabled: false, running: false }) }
    },
    setInterval() {},
  })
  await new Promise((resolve) => setImmediate(resolve))

  const apiPaths = requests.map((request) => request.url.pathname).filter(url => url.includes("/api/"))
  assert.deepEqual(apiPaths, [
    "/_magpie/plugin/_magpie/service/test/api/status",
    "/_magpie/plugin/_magpie/service/test/api/models",
    "/_magpie/plugin/_magpie/service/test/api/status",
  ])
  const retriedStatus = requests.filter(request => request.url.pathname.endsWith("/api/status"))[1]
  assert.equal(retriedStatus.headers["x-magpie-remote-token"], "fresh-token")
  assert.equal(elements.get("phase").textContent, "未开启")
})

test("bulk operations affect only matching models and save the full draft", async () => {
  const html = await readFile(new URL("../ui/index.html", import.meta.url), "utf8")
  const script = await readFile(new URL("../ui/app.js", import.meta.url), "utf8")
  const document = pageDocument(html)
  const el = document.getElementById
  const models = Array.from({length: 120}, (_, i) => ({
    id: (i < 60 ? "one/" : "two/") + i, name: i % 2 ? "Alpha" : "Beta",
  }))
  const filter = { enabled: true, modelIds: [...models.map(m => m.id), "offline"] }
  let request, poll, finishSave, completeRefresh
  let version = 1
  const ok = body => ({ ok: true, json: async () => body })
  const fetch = async (url, init) => {
    if (url.pathname === "/api/status") return ok({phase:"off", catalogVersion:version})
    if (url.pathname === "/api/models") {
      if (version === 2) await new Promise(resolve => { completeRefresh = resolve })
      return ok({models, filter, catalogVersion:version})
    }
    assert.equal(url.pathname, "/api/filter")
    assert.equal(init.method, "PUT")
    request = JSON.parse(init.body)
    return new Promise(resolve => { finishSave = resolve })
  }
  vm.runInNewContext(script, {
    document, URL, Option, fetch, window: { location: new URL("http://localhost/") },
    setInterval(fn) { poll = fn },
  })
  await new Promise(resolve => setImmediate(resolve))
  function search(value) {
    el("modelSearch").value = value
    el("modelSearch").input()
  }
  function click(index, shiftKey = false) {
    const target = el("modelList").children[index + 1].children[0]
    target.checked = !target.checked
    el("modelList").click({target, shiftKey})
  }
  assert.equal(el("saveFilter").disabled, true, "unavailable IDs do not mark a clean draft dirty")
  el("selectNone").click()
  assert.match(el("filterSummary").textContent, /禁止所有模型/)
  click(0)
  click(9, true)
  assert.match(el("filterSummary").textContent, /10 \/ 120/)
  el("resetFilter").click()
  assert.equal(el("saveFilter").disabled, true)
  const field = el("modelSearch")
  field.setRangeText = value => { field.value = value }
  let prevented = false
  field.paste({
    clipboardData: { getData: () => "one/24\r\ntwo/60\n\t two/72 \n" },
    preventDefault() { prevented = true },
  })
  assert.equal(prevented, true)
  assert.equal(field.value, "one/24, two/60, two/72")
  assert.match(el("resultCount").textContent, /3 个/)
  el("selectNone").click()
  assert.match(el("filterSummary").textContent, /117 \/ 120/)
  el("resetFilter").click()
  version = 2
  await poll()
  search("ALPHA，two/60")
  assert.match(el("resultCount").textContent, /61 个/)
  el("modelSource").value = "one"
  el("modelSource").change()
  assert.match(el("resultCount").textContent, /30 个/)
  el("selectNone").click()
  completeRefresh()
  await new Promise(resolve => setImmediate(resolve))
  assert.match(el("filterSummary").textContent, /90 \/ 120/)
  el("modelScope").value = "unselected"
  el("modelScope").change()
  el("selectAll").click()
  assert.equal(el("invert").disabled, true, "no matching unchecked items remain")
  assert.equal(el("saveFilter").disabled, true)
  el("clearView").click()
  search("two/")
  el("invert").click()
  search("nothing")
  assert.equal(el("noModels").hidden, false)
  assert.equal(el("selectAll").disabled, true)
  assert.equal(el("selectNone").disabled, true)
  el("filterEnabled").checked = false
  el("filterEnabled").change()
  el("filterEnabled").checked = true
  el("filterEnabled").change()
  assert.match(el("filterSummary").textContent, /60 \/ 120/)
  const saving = el("saveFilter").click()
  assert.deepEqual(request, { enabled: true, modelIds: models.slice(0,60).map(m => m.id) })
  assert.equal(el("filterEnabled").disabled, true)
  assert.equal(el("resetFilter").disabled, true)
  finishSave({ok:false, status:503, json:async () => ({error:"busy"})})
  await saving
  assert.match(el("filterFeedback").textContent, /保存失败/)
  assert.equal(el("saveFilter").disabled, false)
  const retry = el("saveFilter").click()
  finishSave(ok({filter:request}))
  await retry
  assert.equal(el("saveFilter").disabled, true)
  assert.match(el("filterFeedback").textContent, /已保存/)
})

test("control page protects its status API with a private per-run token", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-page-"))
  const port = 39128
  const service = await startControlServer({}, { dataDir, configDir: dataDir, port })
  try {
    const ping = await (await fetch("http://127.0.0.1:" + port + "/api/ping")).json()
    assert.deepEqual(ping, {service:"magpie-remote-tunnel", ok:true, version:"0.2.11"})
    const root = await fetch("http://127.0.0.1:" + port + "/")
    assert.equal(root.status, 200)
    assert.match(root.headers.get("content-security-policy"), new RegExp("connect-src 'self' http://127\\.0\\.0\\.1:" + port))
    const html = await root.text()
    const token = html.match(/data-magpie-remote-token="([^"]+)"/)?.[1] || ""
    assert.equal(typeof token, "string")
    assert.match(html, new RegExp('<script src="app\\.js" nonce="' + token + '"></script>'))
    assert.equal((await fetch("http://127.0.0.1:" + port + "/api/status")).status, 401)
    const response = await fetch("http://127.0.0.1:" + port + "/api/status", { headers: { "x-magpie-remote-token": token } })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).phase, "off")
  } finally {
    await service.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("a replacement plugin host takes over the control port after the previous host exits", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-handoff-"))
  const oldHost = createServer((_req, res) => res.end(JSON.stringify({ service: "magpie-remote-tunnel", ok: true })))
  let service
  try {
    await new Promise(resolve => oldHost.listen(0, "127.0.0.1", resolve))
    const port = oldHost.address().port
    service = await startControlServer({}, { dataDir, configDir: dataDir, port })
    assert.equal(service.reused, true)
    const stopped = new Promise(resolve => oldHost.close(resolve))
    oldHost.closeAllConnections?.()
    await stopped
    const deadline = Date.now() + 4500
    let html = ""
    while (!html && Date.now() < deadline) {
      await sleep(100)
      try { html = await (await fetch("http://127.0.0.1:" + port + "/")).text() } catch {}
    }
    assert.match(html, /data-magpie-remote-token=/)
  } finally {
    if (oldHost.listening) oldHost.close()
    await service?.close?.()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("page waits through a 530 until the proxy answers, with no keys in the probe", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-route-"))
  const options = { dataDir, configDir: dataDir, port: 39133 }
  const tunnel = {
    child: { exitCode: null }, proxy: { child: { exitCode: null } },
    url: "https://silver-fern.trycloudflare.com", publicURL: "https://rbbbbbb.abc-tunnel.us",
  }
  const originalFetch = globalThis.fetch
  const originalEnable = _internal.enableTunnel
  const probes = []
  let service
  try {
    _internal.enableTunnel = async () => tunnel
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith("http://127.0.0.1:")) return originalFetch(url, init)
      probes.push({ url, init })
      if (probes.length === 1) return new Response("not ready", { status: 530 })
      return Response.json({ error: "Remote Magpie key required" }, { status: 401 })
    }
    service = await startControlServer({}, options)
    const base = "http://127.0.0.1:" + service.port
    const html = await (await fetch(base)).text()
    const headers = { "x-magpie-remote-token": html.match(/data-magpie-remote-token="([^"]+)"/)[1] }
    const status = async () => (await fetch(base + "/api/status", { headers })).json()
    await fetch(base + "/api/start", { method: "POST", headers })
    assert.equal((await status()).phase, "checking")
    const pending = await status()
    assert.equal(pending.routeError, "HTTP 530")
    assert.equal(pending.running, false)
    assert.equal(probes.length, 1)
    tunnel.routeCheck.next = 0
    await status()
    assert.equal((await status()).phase, "running")
    assert.equal((await status()).running, true)
    assert.equal(probes.length, 2)
    for (const { url, init } of probes) {
      assert.equal(url, tunnel.publicURL + "/v1/models")
      assert.equal(init.headers, undefined)
      assert.equal(init.redirect, "error")
    }
    // A formerly reachable address can stop working without any URL change.
    const probe = globalThis.fetch
    globalThis.fetch = (url, init) => String(url).startsWith(tunnel.publicURL)
      ? Promise.resolve(new Response("route lost", { status: 530 }))
      : probe(url, init)
    tunnel.routeCheck.next = 0
    await status()
    const lost = await status()
    assert.equal(lost.running, false)
    assert.equal(lost.routeError, "HTTP 530")
    globalThis.fetch = probe
    tunnel.routeCheck.next = 0
    await status()
    assert.equal((await status()).running, true)
    tunnel.url = "https://quiet-river.trycloudflare.com"
    assert.equal((await status()).phase, "checking")
  } finally {
    globalThis.fetch = originalFetch
    _internal.enableTunnel = originalEnable
    await service?.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("stopping an automatic restart cancels the EOF retry and retains the address", {
  skip: process.platform === "win32", // The cloudflared fixture uses /bin/sh.
}, async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-stop-retry-"))
  const gateway = createServer((_req, res) => res.end(JSON.stringify({ data: [{ id: "test" }] })))
  const cloudflaredPath = path.join(dataDir, "cloudflared")
  let service, options
  try {
    await new Promise(resolve => gateway.listen(0, "127.0.0.1", resolve))
    await writeFile(cloudflaredPath, [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "cloudflared version 2026.10.0"; exit 0; fi',
      'echo "failed to request quick Tunnel: Post https://api.trycloudflare.com/tunnel: EOF" >&2',
      "exit 1",
    ].join("\n"), { mode: 0o700 })
    options = {
      dataDir, configDir: dataDir, cloudflaredPath, port: 39132,
      gatewayPort: gateway.address().port, gatewayKey: "gateway-test", remoteKey: "remote-test",
    }
    await _internal.writeState(options, { enabled: true, shortId: "dddddd" })
    service = await startControlServer({}, options)
    const base = "http://127.0.0.1:" + service.port
    const html = await (await fetch(base)).text()
    const headers = { "x-magpie-remote-token": html.match(/data-magpie-remote-token="([^"]+)"/)[1] }
    const status = async () => (await fetch(base + "/api/status", { headers })).json()
    // Allow the local proxy startup (10 s) and binary probe (5 s) before
    // timing cancellation. The stop assertion below has its own deadline.
    const deadline = Date.now() + 15000
    let state = await status()
    while (!state.retryMessage && !state.error && Date.now() < deadline) {
      await sleep(25)
      state = await status()
    }
    assert.equal(state.phase, "starting")
    assert.match(state.retryMessage, /重试（1\/4）/)
    await fetch(base + "/api/stop", { method: "POST", headers })
    const stopDeadline = Date.now() + 1500
    do {
      await sleep(25)
      state = await status()
    } while (state.phase === "stopping" && Date.now() < stopDeadline)
    assert.equal(state.phase, "off")
    assert.equal(state.enabled, false)
    assert.equal(state.shortId, "dddddd")
    assert.equal(state.retryMessage, "")
    assert.equal(state.error, "")
  } finally {
    await service?.close()
    // A failed startup assertion may leave a retry writing into dataDir.
    if (service) await _internal.disableTunnel(_internal.instanceIdFor(options), options)
    await new Promise(resolve => gateway.close(resolve))
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("control API answers the sandbox CORS preflight for its token header", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-page-cors-"))
  const port = 39129
  const service = await startControlServer({}, { dataDir, configDir: dataDir, port })
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/api/status", {
      method: "OPTIONS",
      headers: {
        origin: "null",
        "access-control-request-method": "GET",
        "access-control-request-headers": "x-magpie-remote-token",
      },
    })
    assert.equal(response.status, 204)
    assert.equal(response.headers.get("access-control-allow-origin"), "null")
    assert.match(response.headers.get("access-control-allow-headers"), /x-magpie-remote-token/i)
  } finally {
    await service.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("control API allows the Magpie desktop wails origin", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-page-wails-"))
  const port = 39131
  const service = await startControlServer({}, { dataDir, configDir: dataDir, port })
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/api/status", {
      method: "OPTIONS",
      headers: {
        origin: "wails://localhost",
        "access-control-request-method": "GET",
        "access-control-request-headers": "x-magpie-remote-token",
      },
    })
    assert.equal(response.status, 204)
    assert.equal(response.headers.get("access-control-allow-origin"), "wails://localhost")
  } finally {
    await service.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("control API lists models and saves a selected-model filter", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-filter-page-"))
  const port = 39130
  const fetcher = async () => new Response(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }), {
    headers: { "content-type": "application/json" },
  })
  const service = await startControlServer({}, { dataDir, configDir: dataDir, port, gatewayPort: 3451, gatewayKey: "gateway-test" })
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async (input, init) => String(input).startsWith("http://127.0.0.1:3451/")
      ? fetcher(input, init)
      : originalFetch(input, init)
    const root = await fetch("http://127.0.0.1:" + port + "/")
    const token = (await root.text()).match(/data-magpie-remote-token="([^"]+)"/)?.[1]
    const modelsResponse = await fetch("http://127.0.0.1:" + port + "/api/models", {
      headers: { "x-magpie-remote-token": token },
    })
    assert.deepEqual(await modelsResponse.json(), {
      catalogVersion: 1,
      models: [{ id: "model-a", name: "model-a" }, { id: "model-b", name: "model-b" }],
      filter: { enabled: false, modelIds: [] },
    })
    const saveResponse = await fetch("http://127.0.0.1:" + port + "/api/filter", {
      method: "PUT",
      headers: { "x-magpie-remote-token": token, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, modelIds: ["model-b"] }),
    })
    assert.equal(saveResponse.status, 200)
    assert.deepEqual((await saveResponse.json()).filter, { enabled: true, modelIds: ["model-b"] })
  } finally {
    globalThis.fetch = originalFetch
    await service.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("refreshes a changing gateway catalog and counts only available selected models", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-catalog-"))
  const options = { configDir: dataDir, dataDir, port: 39135 }
  const original = { list: _internal.listAvailableModels, enable: _internal.enableTunnel, fetch, now: Date.now }
  let now = Date.now(), calls = 0, models = ["first"]
  let service
  try {
    Date.now = () => now
    _internal.listAvailableModels = async () => {
      calls++
      if (!models) throw new Error("gateway temporarily unavailable")
      return models.map(id => ({ id, name: id }))
    }
    _internal.enableTunnel = async () => ({
      child: { exitCode: null }, proxy: { child: { exitCode: null } },
      url: "https://current.trycloudflare.com", publicURL: "https://rbbbbbb.abc-tunnel.us", modelCount: 1,
    })
    globalThis.fetch = (url, init) => String(url).startsWith("http://127.0.0.1:")
      ? original.fetch(url, init)
      : Promise.resolve(Response.json({ error: "Remote Magpie key required" }, { status: 401 }))
    service = await startControlServer({}, options)
    const base = "http://127.0.0.1:" + service.port
    const html = await (await fetch(base)).text()
    const headers = { "x-magpie-remote-token": html.match(/data-magpie-remote-token="([^"]+)"/)[1] }
    const get = async name => (await fetch(base + "/api/" + name, { headers })).json()
    await fetch(base + "/api/start", { method: "POST", headers })
    assert.equal((await get("models")).models.length, 1)
    assert.equal((await get("status")).modelCount, 1)
    models = ["first", "second", "third"]
    now += 16000
    await get("status")
    const fresh = await get("status")
    assert.equal(fresh.modelCount, 3)
    assert.equal(fresh.catalogVersion, 2)
    assert.equal((await get("models")).models.length, 3)
    assert.equal(calls, 2)
    await _internal.writeModelFilter(options, { enabled: true, modelIds: ["first", "gone"] })
    assert.equal((await get("status")).modelCount, 1)
    assert.equal((await get("connection")).modelCount, 1)
    models = null
    now += 16000
    await get("status")
    assert.match((await get("status")).catalogError, /unavailable/)
    models = ["third"]
    now += 6000
    await get("status")
    const recovered = await get("status")
    assert.equal(recovered.catalogError, "")
    assert.equal(recovered.modelCount, 0)
    assert.equal(recovered.phase, "running")
  } finally {
    Date.now = original.now
    globalThis.fetch = original.fetch
    _internal.listAvailableModels = original.list
    _internal.enableTunnel = original.enable
    await service?.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

const sampleURL = "https://test.example/v1"
const sampleText = "URL=" + sampleURL + "\nAPI Key=test-only"

async function copyPage({ parent = "wails://localhost", reply = true, clipboard, navigator = { clipboard }, connectionStatus = 200 } = {}) {
  const script = await readFile(new URL("../ui/app.js", import.meta.url), "utf8")
  const html = await readFile(new URL("../ui/index.html", import.meta.url), "utf8")
  const document = pageDocument(html)
  const location = new URL("http://127.0.0.1:3476/")
  location.searchParams.set("_magpie_page", parent + "/_magpie/plugin/demo/index.html")
  const posted = []
  const window = {
    location,
    addEventListener(name, fn) { this[name] = fn },
    removeEventListener(name) { delete this[name] },
    parent: { postMessage(message, origin) {
      posted.push({ message, origin })
      if (reply === "timeout") return
      window.message({ source: window.parent, origin, data: { magpie: 1, id: message.id, result: { ok: reply } } })
    } },
  }
  let reads = 0
  const fetch = async url => {
    if (url.pathname === "/api/connection") {
      reads++
      return { ok: connectionStatus === 200, status: connectionStatus, json: async () => ({ url: sampleURL, key: "test-only" }) }
    }
    return { ok: true, json: async () => ({ phase: "running", modelCount: 0, url: sampleURL }) }
  }
  class ClipboardItem {
    constructor(items) { this.items = items }
  }
  vm.runInNewContext(script, {
    window, document, fetch, navigator, URL, URLSearchParams, Option, ClipboardItem, Blob,
    setInterval() {}, clearTimeout() {}, setTimeout(fn, ms) { if (ms === 2500) queueMicrotask(fn) },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 0, "status polling must not fetch the key")
  return { el: document.getElementById, document, window, posted }
}

test("copy posts both lines only to a trusted Magpie parent, leaving the key hidden", async () => {
  const { el, posted } = await copyPage()
  await el("copy").click()
  assert.equal(el("key").textContent, "")
  assert.equal(el("models").textContent, "0 个")
  assert.equal(posted[0].origin, "wails://localhost")
  assert.equal(posted[0].message.method, "text.copy")
  assert.equal(posted[0].message.params.text, sampleText)
  assert.match(el("feedback").textContent, /已复制/)
  const other = await copyPage({ parent: "https://untrusted.example" })
  await other.el("copy").click()
  assert.equal(other.posted.length, 0)
  assert.match(other.el("feedback").textContent, /复制失败/)
  assert.equal(other.el("connectionText").value, "")
  assert.equal(other.el("manualCopy").hidden, false)
  other.el("connectionText").select = () => {}
  await other.el("manualCopy").click()
  assert.equal(other.el("connectionText").value, sampleText)
  other.el("connectionText").blur()
  assert.equal(other.el("connectionText").value, "")
  assert.equal(other.el("connectionText").hidden, true)
})

test("clipboard.write starts in the click handler before the connection request resolves", async () => {
  let item
  const { el, posted } = await copyPage({ clipboard: {
    async write(items) {
      item = items[0]
      await item.items["text/plain"]
    },
  } })
  const copied = el("copy").click()
  assert.ok(item, "WebKit requires write() in the user gesture")
  await copied
  const blob = await item.items["text/plain"]
  assert.equal(blob.type, "text/plain")
  assert.equal(await blob.text(), sampleText)
  assert.match(el("feedback").textContent, /已复制/)
  assert.equal(posted.length, 0)
  assert.equal(el("key").textContent, "")
})

test("the host can copy when the browser blocks even reading navigator.clipboard", async () => {
  const { el, posted } = await copyPage({
    navigator: { get clipboard() { throw new Error("Access denied") } },
  })
  await el("copy").click()
  assert.equal(posted[0].message.params.text, sampleText)
  assert.match(el("feedback").textContent, /已复制/)
  assert.equal(el("key").textContent, "")
})

test("a changed address cancels clipboard fallbacks while awaiting the host", async () => {
  const writes = []
  const { el, window, document } = await copyPage({ clipboard: {
    async writeText(value) { writes.push(value) },
  } })
  window.parent.postMessage = () => { el("url").textContent = "https://changed.example/v1" }
  document.execCommand = cmd => writes.push(cmd)
  await el("copy").click()
  assert.equal(el("url").textContent, "https://changed.example/v1")
  assert.deepEqual(writes, [])
  assert.equal(el("feedback").textContent, "")
  assert.equal(el("manualCopy").hidden, true)
})

test("denied and timed-out host copies fall back to the clipboard and clean up listeners", async () => {
  for (const reply of [false, "timeout"]) {
    const writes = []
    const { el, posted, window } = await copyPage({ reply, clipboard: {
      write() { throw new Error("denied") },
      async writeText(text) { writes.push(text) },
    } })
    await el("show").click()
    await el("copy").click()
    assert.equal(posted.length, 1)
    assert.equal(window.message, undefined)
    assert.deepEqual(writes, [sampleText])
    assert.match(el("feedback").textContent, /已复制/)
    assert.equal(el("key").textContent, "test-only")
    assert.equal(el("keyRow").classList.contains("hidden"), false)
  }
})

test("sandbox fallback selects both lines, removes the field and restores focus", async () => {
  const { document, el } = await copyPage({ reply: false })
  let field, selected, removed, focused
  document.activeElement = {focus() { focused = true }}
  document.body.append = node => { field = node }
  document.createElement = () => ({
    style: {}, focus() {}, select() { selected = this.value }, remove() { removed = true },
  })
  document.execCommand = command => command === "copy"
  await el("copy").click()
  assert.equal(selected, sampleText)
  assert.equal(field.value, "")
  assert.equal(removed, true)
  assert.equal(focused, true)
  assert.match(el("feedback").textContent, /已复制/)
})

test("a tunnel that stops during copy never writes a partial connection", async () => {
  const { el, posted } = await copyPage({ connectionStatus: 409, clipboard: {
    async write() { throw new Error("denied") },
  } })
  await el("copy").click()
  assert.equal(posted.length, 0)
  assert.equal(el("manualCopy").hidden, true)
  assert.match(el("feedback").textContent, /尚未就绪/)
})
