import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import plugin from "../entry.mjs"
import { startControlServer } from "../server.mjs"

test("exports a page service entry instead of a provider entry", async () => {
  assert.equal(plugin.id, "magpie-remote-tunnel")
  assert.equal(typeof plugin.server, "function")
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.main, "./entry.mjs")
  assert.ok(pkg.keywords.includes("magpie-page"))
  assert.equal(pkg.magpie.page.file, "page/index.html")
  assert.equal(pkg.magpie.page.service.option, "port")
})

test("control page protects its status API with a private per-run token", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-remote-page-"))
  const port = 39128
  const service = await startControlServer({}, { dataDir, configDir: dataDir, port })
  try {
    const root = await fetch("http://127.0.0.1:" + port + "/")
    assert.equal(root.status, 200)
    const html = await root.text()
    const token = JSON.parse(html.match(/window\.__MAGPIE_REMOTE_TUNNEL_TOKEN__ = ("[^"]+")/)?.[1] || "null")
    assert.equal(typeof token, "string")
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
