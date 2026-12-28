import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, rm, readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { _internal } from "../index.mjs"
import { startControlServer } from "../server.mjs"

const first = "https://one.trycloudflare.com"
const second = "https://two.trycloudflare.com"
const challenge = () => Response.json({error: "Remote Magpie key required"}, {status:401})
async function until(predicate) {
  const deadline = Date.now() + 2000
  while (!await predicate()) {
    if (Date.now() > deadline) assert.fail("condition did not converge")
    await sleep(5)
  }
}

async function fixture(t, extra = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "magpie-reconnect-"))
  const options = {configDir: dataDir, dataDir, gatewayKey:"test", gatewayPort:3452, remoteKey:"test-remote",
    monitorIntervalMs:5, edgeReconnectGraceMs:80, recoveryRetryMs:100, drainMs:20, ...extra}
  const id = _internal.instanceIdFor(options)
  const f = { children:[], logs:new Map(), registrations:[], checks:[], ready:[200,200], direct:challenge, options, id }
  const proxy = { child: {exitCode:null,pid:53123,kill(){this.exitCode=0}}, port:34334, configPath:path.join(dataDir,"proxy.json"), remoteKey:options.remoteKey }
  f.proxy = proxy
  f.deps = {
    resolveCloudflared:async()=>"/bin/cloudflared",
    startProxy:async()=>proxy,
    spawn(binary,args,opts) {
      const n=f.children.length
      const child=Object.assign(new EventEmitter(), {pid:53200+n, exitCode:null, kill(){this.exitCode=0;this.emit("exit",0)}})
      f.children.push(child)
      child.args=args
      child.protocol=opts.env.TUNNEL_TRANSPORT_PROTOCOL
      return child
    },
    readLog:async file=>{
      if (!f.logs.has(file)) f.logs.set(file,f.logs.size)
      const n=f.logs.get(file)
      return "INF |  "+(n ? second : first)+"  |\nINF Starting metrics server on 127.0.0.1:"+(20241+n)+"/metrics\nINF Registered tunnel connection protocol=quic\n"
    },
    fetch:async (url,init)=>{
      if(url==="http://127.0.0.1:3452/v1/models") return Response.json({data:[{id:"m"}]})
      f.checks.push(url)
      assert.equal(init.headers,undefined)
      assert.equal(init.redirect,"error")
      assert.equal(init.method || "GET","GET")
      const m=url.match(/^http:\/\/127\.0\.0\.1:(\d+)\/ready$/)
      if(m) return Response.json({readyConnections:1},{status:f.ready[Number(m[1])-20241]})
      assert.equal(url,second+"/v1/models")
      return f.direct(init)
    },
    registerTunnel:async (shortId,url)=>{
      f.registrations.push([shortId,url])
      if (url===second) await f.onRegister?.()
    },
  }
  await _internal.writeState(options,{enabled:true,shortId:"bbbbbb"})
  t.after(async()=>{
    await _internal.stopTunnel(id,{persist:false})
    await rm(dataDir,{recursive:true,force:true})
  })
  f.tunnel=await _internal.enableTunnel(id,options,f.deps)
  return f
}

test("a 503 overrides a live process and readyConnections=1, natural recovery keeps the connector",async t=>{
  const f=await fixture(t,{edgeReconnectGraceMs:1000})
  await until(()=>f.tunnel.edgeConnected===true)
  f.tunnel.routeCheck={ready:true}
  f.ready[0]=503
  await until(()=>f.tunnel.edgeConnected===false)
  assert.ok(!f.tunnel.routeCheck?.ready)
  f.ready[0]=200
  await until(()=>f.tunnel.edgeConnected===true)
  assert.equal(f.children.length,1)
  assert.equal(f.registrations.length,1)
  assert.equal(f.children[0].args.includes("127.0.0.1:0"),true)
})

test("only a verified replacement takes the original mapping, without a second proxy",async t=>{
  const f=await fixture(t)
  f.direct=()=>new Response("",{status:530})
  f.ready[0]=503
  await until(()=>f.checks.includes(second+"/v1/models"))
  assert.equal(f.children[0].exitCode,null)
  assert.equal(f.registrations.length,1)
  assert.equal((await _internal.resumeTunnel(f.id,f.options,f.deps)),f.tunnel)
  f.direct=challenge
  await until(async()=>(await _internal.readState(f.options))?.pid===f.children[1].pid)
  assert.deepEqual(f.registrations,[["bbbbbb",first],["bbbbbb",second]])
  assert.equal(f.tunnel.url,second)
  assert.equal(f.tunnel.proxy,f.proxy)
  assert.equal(f.tunnel.key,"test-remote")
  assert.equal(f.tunnel.publicURL,"https://rbbbbbb.abc-tunnel.us")
  await until(()=>f.children[0].exitCode===0)
  assert.equal(f.logs.size,2)
  assert.equal(f.children.length,2)
  assert.equal(f.children[1].exitCode,null)
})

test("recovery during candidate verification abandons the candidate without registration",async t=>{
  const f=await fixture(t)
  let resolve
  f.direct=()=>new Promise(done=>{resolve=done})
  f.ready[0]=503
  await until(()=>resolve)
  f.ready[0]=200
  resolve(challenge())
  await until(()=>f.children[1].exitCode===0)
  assert.equal(f.registrations.length,1)
  assert.equal(f.children[0].exitCode,null)
  assert.equal(f.tunnel.url,first)
})

test("stopping with an unready replacement cancels both connectors without another registration",async t=>{
  const f=await fixture(t)
  f.ready=[503,503]
  await until(()=>f.children.length===2)
  await _internal.disableTunnel(f.id,f.options,f.deps)
  await sleep(100)
  assert.equal(f.registrations.length,1)
  assert.deepEqual(f.children.map(c=>c.exitCode),[0,0])
  assert.equal(f.proxy.child.exitCode,0)
  const state=await _internal.readState(f.options)
  assert.equal(state.enabled,false)
  assert.equal(state.shortId,"bbbbbb")
})

test("a connector exit initiates just one repair and reuses the proxy",async t=>{
  const f=await fixture(t)
  f.children[0].kill()
  await until(()=>f.tunnel.url===second)
  assert.equal(f.children.length,2)
  assert.equal(f.proxy.child.exitCode,null)
  assert.equal(f.registrations.length,2)
  assert.equal((await _internal.enableTunnel(f.id,f.options,f.deps)),f.tunnel)
})

test("control API invalidates an old public success across loss and same-URL recovery",async t=>{
  const f=await fixture(t,{port:39271,edgeReconnectGraceMs:10000})
  const original=globalThis.fetch
  let release
  let answer=()=>new Promise(done=>{release=done})
  globalThis.fetch=async (url,init)=>String(url).startsWith(f.tunnel.publicURL) ? answer() : original(url,init)
  const server=await startControlServer({},f.options)
  t.after(async()=>{globalThis.fetch=original;await server.close()})
  const base="http://127.0.0.1:"+server.port
  const html=await (await original(base)).text()
  const headers={"x-magpie-remote-token":html.match(/data-magpie-remote-token="([^"]+)"/)[1]}
  const view=async()=> (await original(base+"/api/status",{headers})).json()
  await until(async()=>{await view();return release})
  const old=release
  f.ready[0]=503
  await until(()=>f.tunnel.edgeConnected===false)
  const down=await view()
  assert.equal(down.phase,"recovering")
  assert.equal(down.running,false)
  assert.match(down.routeError,/503/)
  assert.equal(down.url,f.tunnel.publicURL+"/v1")
  answer=()=>new Response("Tunnel error",{status:530})
  f.ready[0]=200
  await until(()=>f.tunnel.edgeConnected===true)
  await until(async()=>(await view()).routeError==="HTTP 530")
  old(challenge())
  await sleep(10)
  assert.equal((await view()).running,false)
  answer=challenge
  f.tunnel.routeCheck.next=0
  await until(async()=>(await view()).running)
  assert.equal(f.children.length,1)
})

test("an unready candidate at the final check is reaped and a later candidate can recover", async t => {
  const f = await fixture(t, { edgeReconnectGraceMs:0, recoveryRetryMs:80 })
  let polls = 0
  const ready = [503,200,200]
  Object.defineProperty(ready, 1, { get: () => ++polls <= 2 ? 200 : 503 })
  f.ready = ready
  await until(() => polls >= 3)
  await until(() => f.children[1].exitCode === 0)
  assert.equal(f.registrations.length, 1)
  await until(() => f.tunnel.child === f.children[2])
  assert.equal(f.registrations.length, 2)
  assert.equal(f.proxy.child.exitCode, null)
})

test("a timed-out registration retries the same verified connector and ignores a late return", async t => {
  const f = await fixture(t, {edgeReconnectGraceMs:0, registrationTimeoutMs:40, recoveryRetryMs:50})
  let late
  f.onRegister = () => late ? undefined : new Promise(done => { late = done })
  f.ready[0] = 503
  await until(() => f.registrations.length === 3)
  await until(() => f.tunnel.child === f.children[1])
  assert.deepEqual(f.registrations[1], f.registrations[2])
  late()
  await sleep(90)
  assert.equal(f.children.length, 2)
  assert.equal(f.registrations.length, 3)
  assert.equal((await _internal.readState(f.options)).pid, f.children[1].pid)
})

test("a rejected registration cannot seize the address after the original recovers", async t => {
  const f = await fixture(t, { edgeReconnectGraceMs:0, recoveryRetryMs:30 })
  f.onRegister = () => {
    f.ready[0] = 200
    throw Object.assign(new Error("denied"), {retryable:false})
  }
  f.ready[0] = 503
  await until(() => f.registrations.length > 1)
  await sleep(160)
  assert.equal(f.registrations.length, 2)
  assert.equal(f.children[1].exitCode, 0)
  assert.equal(f.tunnel.url, first)
  assert.equal(f.tunnel.edgeConnected, true)
})

test("an ambiguous registration restores a recovered original once, before retiring the candidate", async t => {
  const f = await fixture(t, {edgeReconnectGraceMs:0, recoveryRetryMs:40})
  f.onRegister = () => {
    f.ready[0] = 200
    throw new DOMException("timeout", "TimeoutError")
  }
  f.ready[0] = 503
  await until(() => f.registrations.length >= 3)
  assert.equal(f.children[1].exitCode, null)
  await until(() => f.children[1].exitCode === 0)
  await sleep(100)
  assert.deepEqual(f.registrations.map(r => r[1]), [first,second,first])
  assert.equal(f.tunnel.url, first)
  assert.equal(f.tunnel.edgeConnected, true)
})

test("a candidate lost during registration is never marked healthy on acknowledgement", async t => {
  const f = await fixture(t, {edgeReconnectGraceMs:0, recoveryRetryMs:40})
  f.onRegister = () => { f.ready = [200,503] }
  f.ready[0] = 503
  await until(() => f.registrations.length > 1)
  await sleep(140)
  assert.equal(f.tunnel.url, first)
  assert.deepEqual(f.registrations.map(r => r[1]), [first,second,first])
  assert.equal(f.children[0].exitCode, null)
  assert.equal(f.children[1].exitCode, 0)
})

test("stop interrupts an in-flight registration even if the hook ignores abort", async t => {
  const f = await fixture(t, {edgeReconnectGraceMs:0})
  let late
  f.onRegister = () => new Promise(done => { late = done })
  f.ready[0] = 503
  await until(() => late)
  const stopping = _internal.disableTunnel(f.id, f.options, f.deps)
  try {
    assert.equal(await Promise.race([stopping.then(() => true), sleep(250).then(() => false)]), true)
  } finally { late(); await stopping }
  await sleep(40)
  assert.equal((await _internal.readState(f.options)).enabled, false)
  assert.deepEqual(f.children.map(c => c.exitCode), [0,0])
  assert.equal(await _internal.resumeTunnel(f.id, f.options, f.deps), null)
  assert.equal(f.registrations.length, 2)
})

test("a disabled instance cannot be revived by a delayed enable", async t => {
  const f = await fixture(t)
  await _internal.disableTunnel(f.id, f.options, f.deps)
  let release
  const deps = {...f.deps, startProxy:async () => {
    await new Promise(done => { release = done })
    f.proxy.child.exitCode = null
    return f.proxy
  }}
  const enabling = _internal.enableTunnel(f.id, f.options, deps).catch(e => e)
  await until(() => release)
  const stopping = _internal.disableTunnel(f.id, f.options, deps)
  await sleep(30)
  release()
  await Promise.all([enabling, stopping])
  assert.equal((await _internal.readState(f.options)).enabled, false)
  assert.equal(f.proxy.child.exitCode, 0)
  assert.equal(f.children.length, 1)
  assert.equal(f.registrations.length, 1)
})

test("a recovery or stop interrupts a stuck anonymous candidate probe", async t => {
  const f = await fixture(t, {edgeReconnectGraceMs:0})
  let release
  f.direct = () => new Promise(done => { release = done })
  f.ready[0] = 503
  await until(() => release)
  f.ready[0] = 200
  try {
    await until(() => f.children[1].exitCode === 0)
  } finally { release(challenge()) }
  assert.equal(f.tunnel.child, f.children[0])
  assert.equal(f.registrations.length, 1)
})

test("a candidate that never becomes ready expires and frees its slot", async t => {
  const f = await fixture(t, {edgeReconnectGraceMs:0, healthTimeoutMs:60, recoveryRetryMs:80})
  f.ready = [503,503,200]
  await until(() => f.children[1]?.exitCode === 0)
  assert.equal(f.registrations.length, 1)
  await until(() => f.tunnel.child === f.children[2])
  assert.equal(f.registrations.length, 2)
  await until(async () => !(await _internal.readState(f.options)).secondary)
  assert.equal(f.children.filter(c => c.exitCode === null).length, 1)
})

test("a metrics transport fault invalidates status without replacing a healthy mapping", async t => {
  const f = await fixture(t, {edgeReconnectGraceMs:0})
  await until(() => f.tunnel.edgeConnected === true)
  f.ready[0] = 500
  await until(() => f.tunnel.edgeConnected === null)
  await sleep(70)
  assert.equal(f.children.length, 1)
  assert.equal(f.registrations.length, 1)
  f.ready[0] = 200
  await until(() => f.tunnel.edgeConnected === true)
})

test("synchronous host exit skips adopted and already exited process IDs", () => {
  const calls = []
  const owner = (pid, extra) => ({child:{pid,exitCode:null}, ...extra})
  _internal.stopOwnedChildrenOnExit([{
    ...owner(51111, {detached:true}),
    candidate:owner(51112), draining:owner(51113,{exited:true}), proxy:owner(51114,{detached:true}),
  }], (pid, signal) => calls.push([pid, signal]))
  assert.deepEqual(calls, [[51112, "SIGTERM"]])
})

async function takeover(t, {lost = false, pending = false, foreign = false} = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(),"magpie-adopt-"))
  const options = {configDir:dataDir, dataDir, gatewayKey:"test", gatewayPort:3452, remoteKey:"test-remote",
    monitorIntervalMs:5, drainMs:30, workerURL:"https://example.invalid"}
  const id = _internal.instanceIdFor(options)
  const configPath = path.join(dataDir,"remote-tunnel","cloudflared.yml")
  const proxyConfigPath = path.join(dataDir,"remote-tunnel","proxy.json")
  const args = "cloudflared tunnel --url http://127.0.0.1:34334 --config " + configPath
  const commands = new Map([
    [52100, lost ? "node unrelated.js" : args],
    [52101, "node /bin/proxy-server.mjs " + proxyConfigPath],
    [52102, foreign ? args + "-other" : args],
  ])
  const killed = [], registered = [], probes = []
  const deps = {
    platform:"darwin",
    executeFile:async (_, args) => ({stdout:commands.get(Number(args[1])) || ""}),
    kill:pid => { killed.push(pid); commands.delete(pid) },
    readLog:async file => "INF Registered tunnel connection protocol=quic\n",
    registerTunnel:async (_, url) => registered.push(url),
    fetch:async (url, init) => {
      if (url === "http://127.0.0.1:3452/v1/models") return Response.json({data:[{id:"m"}]})
      probes.push(url)
      assert.equal(init.headers, undefined)
      return challenge()
    },
    spawn:() => assert.fail("unexpected new connector"),
  }
  await _internal.writeState(options, {enabled:true, shortId:"bbbbbb", url:first, pid:52100, port:34334,
    configPath, proxyPid:52101, proxyPort:34334, gatewayPort:3452, proxyConfigPath,
    routePending:pending, secondary:{pid:52102, logName:"cloudflared-0123456789abcdef.log", url:second}})
  t.after(async () => {
    await _internal.stopTunnel(id, {persist:false, dependencies:deps})
    await rm(dataDir,{recursive:true, force:true})
  })
  const tunnel = await _internal.enableTunnel(id, options, deps)
  return {id,options,tunnel,registered,killed,probes,deps}
}

test("handoff recovers an interrupted registration without duplicating a live proxy", async t => {
  const f = await takeover(t, {lost:true, pending:true})
  await until(async () => (await _internal.readState(f.options)).pid === 52102)
  assert.deepEqual(f.probes, [second+"/v1/models"])
  assert.deepEqual(f.registered, [second])
  assert.equal(f.tunnel.proxy.pid, 52101)
  assert.equal(f.tunnel.detached, true)
  await _internal.disableTunnel(f.id, f.options, f.deps)
  assert.deepEqual(f.killed, [52102,52101])
  assert.equal((await _internal.readState(f.options)).secondary, null)
})

test("handoff with a recovered original confirms it once and drains the other connector", async t => {
  const f = await takeover(t, {pending:true})
  await until(() => f.killed.length === 1)
  assert.deepEqual(f.killed, [52102])
  assert.deepEqual(f.registered, [first])
  assert.equal(f.tunnel.url, first)
  await until(async () => !(await _internal.readState(f.options)).secondary)
  assert.equal((await _internal.readState(f.options)).routePending, false)
})

test("handoff cleans an unpublished connector but never a different config with the same prefix", async t => {
  const f = await takeover(t)
  await until(() => f.killed.length === 1)
  assert.deepEqual(f.killed, [52102])
  assert.deepEqual(f.registered, [])
  const other = await takeover(t, {foreign:true})
  await until(async () => !(await _internal.readState(other.options)).secondary)
  await _internal.disableTunnel(other.id, other.options, other.deps)
  assert.deepEqual(other.killed, [52100,52101])
})
