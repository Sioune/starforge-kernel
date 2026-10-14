import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { test } from "node:test";

test("HTTP host recovers normal priority from a scheduled low-priority process, without changing media child policy", {
  skip: process.platform !== "win32", timeout: 15_000,
}, async () => {
  const module = new URL("./api-process-priority.ts", import.meta.url).href;
  const code = `
    import { constants,getPriority,setPriority } from 'node:os';
    import { spawn } from 'node:child_process';
    import { ensureApiProcessPriority,apiProcessPrioritySnapshot } from ${JSON.stringify(module)};
    setPriority(0,constants.priority.PRIORITY_BELOW_NORMAL);
    const inherited=getPriority(0), first=ensureApiProcessPriority(), second=ensureApiProcessPriority();
    const child=spawn(process.execPath,['--input-type=module','-e',
      "import {getPriority,setPriority,constants} from 'node:os';setPriority(0,constants.priority.PRIORITY_BELOW_NORMAL);console.log(getPriority(0))"],
      {windowsHide:true,stdio:['ignore','pipe','pipe']});
    let data='';child.stdout.on('data',x=>data+=x);
    child.once('exit',status=>{if(status!==0)process.exit(status??1);
      console.log(JSON.stringify({inherited,first,second,mediaPriority:Number(data),host:apiProcessPrioritySnapshot()}));});
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => stdout += data); child.stderr.on("data", data => stderr += data);
  const status = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(status, 0, stderr);
  const result = JSON.parse(stdout);
  assert.equal(result.inherited, constants.priority.PRIORITY_BELOW_NORMAL);
  assert.equal(result.first.changed, true); assert.equal(result.second.changed, false);
  assert.equal(result.host.normal, true);
  assert.equal(result.mediaPriority, constants.priority.PRIORITY_BELOW_NORMAL);
});
