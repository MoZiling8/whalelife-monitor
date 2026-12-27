/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";


import { Runtime } from "../core/runtime.ts";
import { Tools } from "../core/tools.ts";


// These fixtures intentionally hang or exit their plugin process. Never load them via Runtime.load.
const limits = { startupTimeoutMs: 1500, callTimeoutMs: 800, heartbeatTimeoutMs: 800, stopTimeoutMs: 250 };
const session = { id: "isolation-test", permission: "full" };

async function until(check: () => boolean | Promise<boolean>, description: string, timeout = 3500) {
  const end = Date.now() + timeout;
  while (!(await check())) {
    assert.ok(Date.now() < end, "等待超时：" + description);
    await delay(20);
  }
}

function tool(name: string, body: string) {
  return `ctx.tools.register({name: ${JSON.stringify(name)}, description: "isolation fixture",
    schema: {type: "object", properties: {}}, danger: "safe", async run() { ${body} }});`;
}

async function fixture(t: TestContext, options = limits) {
  const root = await mkdtemp(join(tmpdir(), "whale-plugin-isolation-"));
  const logger: any = { secrets: [], log() {}, debug() {}, info() {}, warn(...a:any[]) {console.log(...a)}, error() {} };
  const runtime = new Runtime(root, logger, options);
  const tools = new Tools(logger);
  await runtime.builtin("tools", tools);
  await runtime.bus.start();
  t.after(async () => {
    runtime.beginClose();
    await runtime.bus.stop();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const plugin = async (id: string, source: string, manifest: Record<string, unknown> = {}) => {
    const dir = join(root, "plugins", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.yaml"), JSON.stringify({ id, name: id, description: "isolated test fixture", version: "1.0.0", ...manifest }));
    await writeFile(join(dir, "index.ts"), source);
    return dir;
  };
  const healthy = async (id = "healthy") => plugin(id,
    `export function apply(ctx) { ${tool(id + "_ping", `return {value: "alive", pid: process.pid};`)} }`);
  const ping = async (id = "healthy") => {
    const result = await tools.call(id + "_ping", {}, session);
    assert.equal(result.ok, true);
    assert.equal(result.result.value, "alive");
    assert.notEqual(result.result.pid, process.pid, "安装插件不能运行在主干进程中");
    assert.equal(runtime.records.get(id)?.status, "active");
    return result.result;
  };
  return { root, runtime, tools, plugin, healthy, ping };
}


test("delayed relay ready stays inside startup budget",async t=>{
 const f=await fixture(t,{...limits,startupTimeoutMs:6000,callTimeoutMs:2500});
 await f.healthy();
 const stub=join(f.root,"test-delay.cjs");
 await writeFile(stub,'if(require("node:worker_threads").isMainThread&&process.send)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1400)');
 const prior=process.env.NODE_OPTIONS;
 try{
  process.env.NODE_OPTIONS=(prior||"")+' --require "'+stub.replaceAll('\\','/')+'"';
  await f.runtime.scan();
 }finally{if(prior===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=prior}
 console.log("cold",f.runtime.records.get("healthy")?.status,f.runtime.records.get("healthy")?.error);
 await f.ping();
});
test("busy host recovers pending heartbeats",async t=>{
 const f=await fixture(t,{...limits,startupTimeoutMs:6000,callTimeoutMs:2500,heartbeatTimeoutMs:800});
 for(const name of ["healthy","spare","third"])await f.healthy(name);
 await f.runtime.scan();
 for(const name of ["healthy","spare","third"])await f.ping(name);
 const buf=new Int32Array(new SharedArrayBuffer(4));
 Atomics.wait(buf,0,0,1350);
 await delay(500);
 for(const name of ["healthy","spare","third"])await f.ping(name);
});
test("worker stuck after startup is still removed",async t=>{
 const f=await fixture(t,{...limits,startupTimeoutMs:6000,callTimeoutMs:5000});
 await f.plugin("stall",'export function apply(){setTimeout(()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,6000),500)}');
 await f.runtime.scan();
 assert.equal(f.runtime.records.get("stall")?.status,"active");
 await until(()=>f.runtime.records.get("stall")?.status==="failed","stall",4200);
 assert.match(String(f.runtime.records.get("stall")?.error),/无响应/);
});

test("relay never ready still hits startup deadline",async t=>{
 const f=await fixture(t,{...limits,startupTimeoutMs:900,callTimeoutMs:2500});
 await f.healthy();
 const stub=join(f.root,"test-hold.cjs");
 await writeFile(stub,'if(require("node:worker_threads").isMainThread&&process.send)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,8000)');
 const prior=process.env.NODE_OPTIONS;
 try{
  process.env.NODE_OPTIONS=(prior||"")+' --require "'+stub.replaceAll('\\','/')+'"';
  await f.runtime.scan();
 }finally{if(prior===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=prior}
 assert.equal(f.runtime.records.get("healthy")?.status,"failed");
 assert.match(String(f.runtime.records.get("healthy")?.error),/就绪超时/);
});
