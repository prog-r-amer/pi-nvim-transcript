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
  await app.send("/login zz");
  await app.waitFor(/→ zz-login/);
  await app.send("\r"); // takes the completion
  await app.send("\r");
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

test("completes commands, and Escape closes the list before leaving the prompt", async (t) => {
  const { app } = await ready(t);
  await app.send("/");
  await app.waitFor(/Start a new session/);
  await app.send("\x1b");
  await app.waitGone(/Start a new session/);
  await app.waitFor(/ PROMPT /);
  await app.send("\x7f");
  await app.send("/comp");
  await app.waitFor(/Manually compact/);
  await app.send("\x13");
  await app.waitFor(/ NVIM /);
  await app.waitGone(/Manually compact/);
});

test("/model, and built-ins that are not supported", async (t) => {
  const { app } = await ready(t);
  await app.send("/model fake");
  await app.waitFor(/→ fake-1/);
  await app.send("\r"); // takes the completion
  await app.send("\r");
  await app.waitFor(/Model: fake-1/);
  await app.submit("/model nothing-like-it");
  await app.waitFor(/nothing-like-it[^]*No matching models/);
  await app.send("\x1b");
  await app.waitGone(/No matching models/);
  await app.submit("/tree");
  await app.waitFor(/\/tree is not supported here/);
  assert.doesNotMatch(await app.screen(), /You said/);
});

test("/new starts over, and shuts extensions down as quitting does", async (t) => {
  const { app, box } = await ready(t);
  const shutdowns = () => readFileSync(join(box.cwd, "shutdown.log"), "utf8");
  await app.submit("forget me");
  await app.waitFor(/You said: forget me/);
  await app.send("i");
  await app.submit("/new");
  await app.waitFor(/New session started/);
  await app.waitGone(/forget me/);
  assert.equal(shutdowns(), "new\n");
  await app.submit("fresh");
  await app.waitFor(/You said: fresh/);
  process.kill(app.pid(), "SIGTERM");
  assert.equal(await app.exit(), 0);
  assert.equal(shutdowns(), "new\nquit\n");
});

test("/compact", async (t) => {
  const box = await sandbox(t);
  const file = join(box.agentDir, "settings.json");
  const settings = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...settings, compaction: { keepRecentTokens: 1 } }));
  const { app } = await ready(t, box);
  await app.submit("/compact");
  await app.waitFor(/Nothing to compact/);
  for (const text of ["first", "second"]) {
    await app.send("i");
    await app.ready();
    await app.submit(text);
    await app.waitFor(new RegExp(`You said: ${text}`));
    await app.waitFor(/○ idle/);
  }
  await app.send("i");
  await app.submit("/compact");
  // The fake model echoes the request, so this is the end of the summary.
  await app.waitFor(/Only summarize information explicitly present/);
  await app.waitFor(/○ idle/);
});

test("/model saves a default with Ctrl+S", async (t) => {
  const box = await sandbox(t);
  const file = join(box.agentDir, "models.json");
  const models = JSON.parse(readFileSync(file, "utf8"));
  models.providers.fake.models.push({ id: "fake-2" });
  writeFileSync(file, JSON.stringify(models));
  const { app } = await ready(t, box);
  await app.submit("/model");
  await app.waitFor(/Ctrl\+S to set as default/i);
  await app.send("\x1b[B");
  await app.send("\x13");
  await app.waitFor(/Default model: fake\/fake-2/);
  const settings = () => readFileSync(join(box.agentDir, "settings.json"), "utf8");
  assert.match(settings(), /"defaultModel": *"fake-2"/);
});

test("Shift+Tab and /thinking change the thinking level", async (t) => {
  const box = await sandbox(t);
  const file = join(box.agentDir, "models.json");
  const models = JSON.parse(readFileSync(file, "utf8"));
  models.providers.fake.models[0].reasoning = true;
  writeFileSync(file, JSON.stringify(models));
  const { app } = await ready(t, box);
  await app.send("\x1b[Z");
  await app.waitFor(/Thinking level: high/);
  await app.submit("/thinking LOW");
  await app.send("\r"); // the first one took the completion
  await app.waitFor(/Thinking level: low/);
  await app.submit("/thinking huge");
  await app.waitFor(/Unknown thinking level "huge"/);
  await app.submit("/thinking");
  await app.waitFor(/to set as default/);
  await app.send("\x1b[B");
  await app.send("\x13");
  await app.waitFor(/Default thinking level: medium/);
  const settings = readFileSync(join(box.agentDir, "settings.json"), "utf8");
  assert.match(settings, /"defaultThinkingLevel": *"medium"/);
});

// Runs the app with a config of ours. The nvim on PATH may be a wrapper that brings its own,
// so this starts the real one.
const startWithConfig = async (t: TestContext, config: string) => {
  const box = await sandbox(t);
  const init = join(box.cwd, "init.lua");
  writeFileSync(init, config);
  const nvim = execFileSync(
    "nvim",
    ["--clean", "--headless", "-c", "lua io.stdout:write(vim.v.progpath)", "-c", "q"],
    { encoding: "utf8" },
  );
  const shim = `#!/bin/sh\nexec '${nvim}' "$@" -u '${init}'\n`;
  writeFileSync(join(box.cwd, "nvim"), shim, { mode: 0o755 });
  const app = await start(t, box, [], { PATH: `${box.cwd}:${process.env.PATH}` });
  await app.ready();
  return app;
};

test("your config can change the transcript's settings from an autocommand", async (t) => {
  const app = await startWithConfig(
    t,
    `vim.api.nvim_create_autocmd("User", {
       pattern = "PiNvimTranscript",
       callback = function(ev) vim.wo[ev.data.win][0].foldlevel = 1 end,
     })`,
  );
  await app.submit("tool");
  await app.waitFor(/result:/); // tool calls start out open
});

test("copying follows your clipboard settings, OSC 52 included", async (t) => {
  const app = await startWithConfig(t, `vim.g.clipboard = "osc52"`);
  await app.watchClipboard();
  await app.submit("copy me");
  await app.waitFor(/You said: copy me/);
  await app.send("gg");
  await app.send("yy"); // no system clipboard asked for
  await app.send("G");
  await app.send('"+yy');
  assert.deepEqual(await app.copied(), ["You said: copy me\n"]);
});
