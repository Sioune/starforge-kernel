import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { codexRuntimeEnv, jimengControllerEnv } from "./codex-runtime-env.ts";
import { spawnSync } from "node:child_process";
import { powershellExecutable } from "../system-tools.ts";
import { codexReconnectNotice, codexDiagnosticMessage } from "./codex-stream-status.ts";
import { readOriginalCodexThread } from "./codex-thread-read.ts";

test("即梦 Codex A/B 控制器与 SDK 使用相同代理；其他供应商不受影响", () => {
  const env = { KERNEL_CODEX_PROXY_URL: "http://127.0.0.1:7890", CODEX_HOME: "C:/existing-codex" };
  for (const slot of ["A", "B"]) {
    const input = { ...env, WORKER_SLOT: slot };
    assert.deepEqual(jimengControllerEnv("codex-agent", input), codexRuntimeEnv(input));
  }
  assert.equal(jimengControllerEnv("deepseek-compatible", env), undefined);
  assert.equal(jimengControllerEnv("codex-agent", {}), undefined);
  assert.throws(() => jimengControllerEnv("codex-agent", { KERNEL_CODEX_PROXY_URL: "invalid" }), /CONFIGURATION_INVALID/);
  const source = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
  assert.match(source, /env: jimengControllerEnv\(controller.kind\)/);
});

test("真实 PowerShell 控制器及后代继承相同代理，不调用模型或安装程序", () => {
  const result = spawnSync(powershellExecutable(), ["-NoProfile", "-NonInteractive", "-Command",
    '& $env:STARFORGE_TEST_NODE -e \'console.log(JSON.stringify({proxy:process.env.HTTPS_PROXY,noProxy:process.env.NO_PROXY}))\''], {
    windowsHide: true, encoding: "utf8", timeout: 15_000,
    env: jimengControllerEnv("codex-agent", { ...process.env, STARFORGE_TEST_NODE: process.execPath,
      KERNEL_CODEX_PROXY_URL: "http://127.0.0.1:7890" }),
  });
  assert.equal(result.status, 0, result.stderr);
  const actual = JSON.parse(result.stdout.trim());
  assert.equal(actual.proxy, "http://127.0.0.1:7890");
  assert(actual.noProxy.split(",").includes("127.0.0.1"));
});

test("服务只配置 Codex 代理：保留环境和账号配置，绕过本地接口，不改变父进程",()=>{
  const original={KERNEL_CODEX_PROXY_URL:"http://127.0.0.1:7890",HTTP_PROXY:"http://another-proxy:8080",NO_PROXY:"internal.test",CODEX_HOME:"C:/codex-home",OPENAI_BASE_URL:"https://existing-endpoint.test"};
  const before={...original},child=codexRuntimeEnv(original)!;
  assert.deepEqual(original,before);assert.equal(child.HTTPS_PROXY,original.KERNEL_CODEX_PROXY_URL);
  assert.equal(child.NO_PROXY,"internal.test,localhost,127.0.0.1,::1");
  assert.equal(child.OPENAI_BASE_URL,original.OPENAI_BASE_URL);assert.equal(child.CODEX_HOME,original.CODEX_HOME);
  assert.equal(codexRuntimeEnv({HTTP_PROXY:"http://existing-proxy:8080"}),undefined);
  for(const invalid of ["127.0.0.1:7890","file:///etc/config","http://proxy.test/wrong-path","http://proxy.test/?token=private"])
    assert.throws(()=>codexRuntimeEnv({KERNEL_CODEX_PROXY_URL:invalid}),/CODEX_PROXY_CONFIGURATION_INVALID/);
});

test("仅明确 CLI 重连通知保持原流，权限/配额/未知错误不能被吞掉；诊断移除凭据",()=>{
  assert.deepEqual(codexReconnectNotice("Reconnecting... 2/5 (request timed out)"),{attempt:2,total:5});
  assert.deepEqual(codexReconnectNotice("Reconnecting... 5/5 (stream disconnected)"),{attempt:5,total:5});
  for(const message of ["Unauthorized: login required","UsageLimitExceeded","Reconnecting... 6/5 (timeout)","Reconnecting... 0/5 (timeout)","Unexpected fatal error"])
    assert.equal(codexReconnectNotice(message),null);
  const diagnostic=codexDiagnosticMessage("connection failed Authorization: Bearer private-access-token https://endpoint/?access_token=private-query-token");
  assert(!diagnostic.includes("private-access-token"));assert(!diagnostic.includes("private-query-token"));
});

test("真实只读元数据子进程继承已配置 Codex 代理，始终仅 thread/read 且本地接口不经过代理",async()=>{
  const directory=mkdtempSync(join(tmpdir(),"codex-proxy-child-")),script=join(directory,"reader.mjs"),log=join(directory,"env.json");
  const previous=process.env.KERNEL_CODEX_PROXY_URL;
  writeFileSync(script,`import readline from 'node:readline';import {writeFileSync} from 'node:fs';const methods=[];readline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);methods.push(r.method);if(r.method==='initialize')console.log(JSON.stringify({id:r.id,result:{}}));if(r.method==='thread/read'){writeFileSync(process.argv[2],JSON.stringify({methods,proxy:process.env.HTTPS_PROXY,noProxy:process.env.NO_PROXY}));console.log(JSON.stringify({id:r.id,result:{thread:{id:r.params.threadId,turns:[{status:'completed',items:[]}]}}}));}});`);
  try{process.env.KERNEL_CODEX_PROXY_URL="http://127.0.0.1:7890";
    const result=await readOriginalCodexThread("proxy-test-thread",{executable:process.execPath,args:[script,log],timeoutMs:3000});
    assert.equal(result?.status,"completed");const actual=JSON.parse(readFileSync(log,"utf8"));
    assert.equal(actual.proxy,"http://127.0.0.1:7890");assert(actual.noProxy.split(",").includes("127.0.0.1"));
    assert.deepEqual(actual.methods,["initialize","initialized","thread/read"]);
  }finally{if(previous===undefined)delete process.env.KERNEL_CODEX_PROXY_URL;else process.env.KERNEL_CODEX_PROXY_URL=previous;rmSync(directory,{recursive:true,force:true});}
});
