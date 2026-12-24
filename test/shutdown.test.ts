import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sandbox, start } from "./harness.ts";

// A zombie has exited: in a container, nothing may be there to reap it.
const alive = (pid: string) => {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};
const nvimChildren = (pid: number) =>
  execFileSync("pgrep", ["-P", String(pid), "nvim"], { encoding: "utf8" }).trim();

test("an error thrown from a callback leaves the terminal and is logged", async (t) => {
  const box = await sandbox(t);
  const app = await start(t, box);
  await app.ready();
  const nvim = nvimChildren(app.pid());
  await app.submit("/crash");
  assert.equal(await app.exit(), 1);
  await app.waitFor(/boom from a callback/);
  await app.waitFor(/Logged in .*pi-nvim-transcript\.log/);
  assert.doesNotMatch(await app.screen(), /○ idle/);
  assert.match(box.log(), /uncaughtException .*boom from a callback/);
  for (let i = 0; i < 100 && alive(nvim); i++) await new Promise((r) => setTimeout(r, 30));
  assert.ok(!alive(nvim), "nvim is still running");
});

test("without PI_NVIM_TRANSCRIPT_DEBUG nothing is logged", async (t) => {
  const box = await sandbox(t);
  const app = await start(t, box, [], { PI_NVIM_TRANSCRIPT_DEBUG: "" });
  await app.ready();
  await app.submit("/crash");
  assert.equal(await app.exit(), 1);
  await app.waitFor(/Set PI_NVIM_TRANSCRIPT_DEBUG=1/);
  assert.equal(box.log(), "");
});

test("nvim missing: a message on the normal screen, and exit code 1", async (t) => {
  const app = await start(t, await sandbox(t), [], { PATH: "/nonexistent" });
  assert.equal(await app.exit(), 1);
  await app.waitFor(/spawn nvim ENOENT/);
  await app.waitFor(/Logged in /);
});

test("SIGINT from outside exits 130", async (t) => {
  const box = await sandbox(t);
  const app = await start(t, box);
  await app.ready();
  process.kill(app.pid(), "SIGINT");
  assert.equal(await app.exit(), 130);
});

test("SIGTERM during the trust question exits", async (t) => {
  const box = await sandbox(t);
  mkdirSync(join(box.cwd, ".pi"));
  writeFileSync(join(box.cwd, ".pi", "settings.json"), "{}");
  const app = await start(t, box);
  await app.waitFor(/Trust project folder\?/);
  // Nothing is logged yet: the app is the only child of the driver's terminal.
  process.kill(await app.jobPid(), "SIGTERM");
  assert.equal(await app.exit(), 0);
});

test("a config that asks something at startup can be answered, or quit", async (t) => {
  const box = await sandbox(t);
  // An nvim that asks during startup, as a config might.
  const real = execFileSync("sh", ["-c", "command -v nvim"], { encoding: "utf8" }).trim();
  const init = join(box.cwd, "init.vim");
  writeFileSync(init, "call input('Question from init: ')\n");
  writeFileSync(join(box.cwd, "nvim"), `#!/bin/sh\nexec ${real} "$@" -u ${init}\n`, {
    mode: 0o755,
  });
  const env = { PATH: `${box.cwd}:${process.env.PATH}` };

  const app = await start(t, box, [], env);
  await app.waitFor(/Question from init/);
  await app.send("yes\r");
  await app.ready();

  const stuck = await start(t, box, [], env);
  await stuck.waitFor(/Question from init/);
  await stuck.send("\x13"); // to the prompt, where Ctrl+C quits without telling nvim
  await stuck.send("\x03");
  await stuck.send("\x03");
  assert.equal(await stuck.exit(), 0);
});

test("extension dialogs and notifications", async (t) => {
  const app = await start(t, await sandbox(t));
  await app.ready();
  await app.submit("/ask");
  await app.waitFor(/An extension asks\./);
  await app.send("\r");
  await app.waitFor(/answered true/);
});
