import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import vm from "node:vm"
import plugin from "../entry.mjs"
import { startControlServer } from "../server.mjs"

test("exports a page service entry instead of a provider entry", async () => {
  assert.equal(plugin.id, "magpie-remote-tunnel")
  assert.equal(typeof plugin.server, "function")
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.version, "0.2.8")
  assert.equal(pkg.main, "./entry.mjs")
  assert.ok(pkg.keywords.includes("magpie-page"))
  assert.equal(pkg.repository.url, "https://github.com/Rayree/magpie-plugin-remote-tunnel.git")
  assert.equal(pkg.bugs.url, "https://github.com/Rayree/magpie-plugin-remote-tunnel/issues")
  assert.match(pkg.magpie.summary.zh, /远程连接.*模型接口/)
  assert.equal(pkg.magpie.page.file, "page/index.html")
  assert.equal(pkg.magpie.page.service.option, "port")
})

test("control page contains the host rewarm recovery path", async () => {
  const script = await readFile(new URL("../ui/app.js", import.meta.url), "utf8")
  assert.match(script, /_magpie_page/)
  assert.match(script, /scheduleRecovery/)
  assert.match(script, /location\.replace\(target\)/)
})

test("control page links its introduction and replaces the loading label when its service is unreachable", async () => {
  const html = await readFile(new URL("../ui/index.html", import.meta.url), "utf8")
  const script = await readFile(new URL("../ui/app.js", import.meta.url), "utf8")
  assert.match(html, /插件介绍与使用说明/)
  assert.match(html, /https:\/\/github\.com\/Rayree\/magpie-plugin-remote-tunnel#readme/)

  const elements = new Map()
  for (const id of ["phase", "models", "url", "key", "keyRow", "message", "start", "stop", "show", "copy", "filterEnabled", "filterSummary", "modelList", "saveFilter"]) {
    elements.set(id, {
      textContent: id === "phase" ? "读取中…" : "",
      disabled: false,
      className: "",
      classList: {
        values: new Set(),
        add(value) { this.values.add(value) },
        remove(value) { this.values.delete(value) },
        contains(value) { return this.values.has(value) },
      },
      addEventListener() {},
      append() {},
      replaceChildren() {},
      querySelectorAll() { return [] },
    })
  }

  vm.runInNewContext(script, {
    document: { body: { dataset: { magpieRemoteToken: "test-token" } }, getElementById: (id) => elements.get(id) },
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
  const elements = new Map()
  for (const id of ["phase", "models", "url", "key", "keyRow", "message", "start", "stop", "show", "copy", "filterEnabled", "filterSummary", "modelList", "saveFilter"]) {
    elements.set(id, {
      textContent: id === "phase" ? "读取中…" : "",
      disabled: false,
      className: "",
      classList: { add() {}, remove() {}, contains() { return true } },
      addEventListener() {},
      append() {},
      replaceChildren() {},
      querySelectorAll() { return [] },
    })
  }

  const requests = []
  vm.runInNewContext(script, {
    document: { body: { dataset: { magpieRemoteToken: "stale-token" } }, getElementById: (id) => elements.get(id) },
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

test("control page protects its status API with a private per-run token", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-page-"))
  const port = 39128
  const service = await startControlServer({}, { dataDir, configDir: dataDir, port })
  try {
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
