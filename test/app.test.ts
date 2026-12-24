import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { type Sandbox, sandbox, start } from "./harness.ts";

const ready = async (t: TestContext, box?: Sandbox, args: string[] = []) => {
  box ??= await sandbox(t);
  const app = await start(t, box, args);
  await app.ready();
  return { app, box };
};
const nvimChildren = (pid: number) => {
  try {
    return execFileSync("pgrep", ["-P", String(pid), "nvim"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};
// A zombie has exited: in a container, nothing may be there to reap it.
const alive = (pid: string) => {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};
const gone = async (pid: string) => {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 30));
  return !alive(pid);
};

const quitting: [string, number, (app: Awaited<ReturnType<typeof start>>) => Promise<unknown>][] = [
  [
    "Ctrl+C twice",
    0,
    async (app) => {
      await app.send("\x03");
      await app.waitFor(/Ctrl\+C again quits/);
      await app.send("\x03");
    },
  ],
  [
    ":q in nvim",
    0,
    async (app) => {
      await app.send("\x13");
      await app.waitFor(/ NVIM /);
      await app.send(":qa!\r");
    },
  ],
  ["SIGTERM", 0, async (app) => process.kill(app.pid(), "SIGTERM")],
  ["SIGHUP", 129, async (app) => process.kill(app.pid(), "SIGHUP")],
];
for (const [name, expected, quit] of quitting)
  test(`quits on ${name}`, async (t) => {
    const { app, box } = await ready(t);
    const nvim = nvimChildren(app.pid());
    assert.notEqual(nvim, "");
    await quit(app);
    assert.equal(await app.exit(), expected);
    assert.ok(await gone(nvim), "nvim is still running");
    // The alternate screen is gone.
    assert.doesNotMatch(await app.screen(), /PROMPT|NVIM {2}/);
    assert.match(box.log(), new RegExp(`\\] exit ${expected} `));
  });

test("streams a reply and a tool call", async (t) => {
  const { app } = await ready(t);
  await app.submit("hello");
  await app.waitFor(/You said: hello/);
  await app.send("i");
  await app.ready();
  await app.submit("tool");
  await app.waitFor(/Tool finished\./);
  await app.waitFor(/> bash \{"command":"echo from-the-tool"\}/);
});

test("shows reasoning, live and resumed", async (t) => {
  const { app, box } = await ready(t);
  await app.submit("think");
  await app.waitFor(/> Weighing it\.[^]*> Decided\.[^]*Answer\./);
  await app.waitFor(/○ idle/);
  process.kill(app.pid(), "SIGTERM");
  await app.exit();
  const { app: continued } = await ready(t, box, ["-c"]);
  await continued.waitFor(/> Weighing it\.[^]*> Decided\.[^]*Answer\./);
});

test("Ctrl+C aborts a reply, and typing r does not freeze the screen", async (t) => {
  const { app } = await ready(t);
  await app.submit("slow");
  await app.waitFor(/word20 /);
  await app.send("r"); // nvim now holds API calls until the next key
  await app.waitFor(/idle/, 20_000);
  await app.send("x");
  await app.waitFor(/word399/);
  await app.send("i");
  await app.submit("slow");
  await app.waitFor(/● working/);
  await app.send("\x03");
  await app.waitFor(/○ idle/);
});

test("--continue and --resume", async (t) => {
  const { app, box } = await ready(t);
  await app.submit("remember me");
  await app.waitFor(/You said: remember me/);
  await app.waitFor(/○ idle/);
  process.kill(app.pid(), "SIGTERM");
  await app.exit();

  const { app: continued } = await ready(t, box, ["-c"]);
  await continued.waitFor(/You said: remember me/);

  const picker = await start(t, box, ["-r"]);
  await picker.waitFor(/remember me/);
  await picker.send("\r");
  await picker.ready();
  await picker.waitFor(/You said: remember me/);

  const cancelled = await start(t, box, ["--resume"]);
  await cancelled.waitFor(/remember me/);
  await cancelled.send("\x1b");
  assert.equal(await cancelled.exit(), 0);
  await cancelled.waitFor(/No session selected/);

  const wrong = await start(t, box, ["-r", "nope"]);
  assert.equal(await wrong.exit(), 1);
  await wrong.waitFor(/No session matches "nope"/);

  const [, id] = /session (\S+)/.exec(box.log())!;
  const { app: prefixed } = await ready(t, box, ["-r", id]);
  await prefixed.waitFor(/You said: remember me/);
});

test("bad flags and project trust", async (t) => {
  const box = await sandbox(t);
  const bad = await start(t, box, ["--continue", "--resume"]);
  assert.equal(await bad.exit(), 1);
  await bad.waitFor(/Use either --continue or --resume/);

  execFileSync("mkdir", ["-p", join(box.cwd, ".pi")]);
  writeFileSync(join(box.cwd, ".pi", "settings.json"), "{}");
  const app = await start(t, box);
  await app.waitFor(/Trust project folder\?/);
  await app.send("\r");
  await app.ready();
  assert.match(readFileSync(join(box.agentDir, "trust.json"), "utf8"), /true/);
});

// /login, then down to our provider, which is found by searching.
const openLogin = async (t: TestContext, method: "account" | "key") => {
  const { app, box } = await ready(t);
  await app.submit("/login zz");
  await app.waitFor(/ZZ Login/);
  if (method === "key") await app.send("\x1b[B");
  await app.send("\r");
  return { app, box };
};
const auth = (dir: string) => readFileSync(join(dir, "auth.json"), "utf8");

test("login: the browser callback wins over the manual code", async (t) => {
  const { app, box } = await openLogin(t, "account");
  await app.waitFor(/Pick a method/);
  await app.send("\r");
  await app.waitFor(/Paste the code/);
  await app.waitFor(/Logged in to ZZ Login/);
  assert.match(auth(box.agentDir), /zz-login/);
});

test("login: a manual code", async (t) => {
  const { app } = await openLogin(t, "account");
  await app.waitFor(/Pick a method/);
  await app.send("\r");
  await app.waitFor(/Paste the code/);
  await app.send("1234");
  await app.send("\r");
  await app.waitFor(/Logged in to ZZ Login/);
});

test("login: a withdrawn question", async (t) => {
  const { app } = await openLogin(t, "account");
  await app.waitFor(/Pick a method/);
  await app.send("\x1b[B");
  await app.send("\r");
  await app.waitFor(/Withdrawn question/);
  await app.waitGone(/Withdrawn question/);
  assert.doesNotMatch(await app.screen(), /Logged in/);
  await app.waitFor(/Logged in to ZZ Login/);
});

test("login: API key", async (t) => {
  const { app, box } = await openLogin(t, "key");
  await app.waitFor(/Your key/);
  await app.send("secret-key");
  await app.send("\r");
  await app.waitFor(/Logged in to ZZ Login/);
  assert.match(auth(box.agentDir), /secret-key/);
});

test("login: cancel", async (t) => {
  const { app } = await openLogin(t, "account");
  await app.waitFor(/Pick a method/);
  await app.send("\x1b");
  await app.waitFor(/Login cancelled/);
});
