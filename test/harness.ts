// Runs pi-nvim-transcript in the terminal of a second, headless nvim, which is our PTY and terminal emulator.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { attach } from "neovim";
import { fakeModel } from "./fake-model.ts";

// CI points this at the installed package, to test what gets published.
const MAIN =
  process.env.PI_NVIM_TRANSCRIPT_MAIN ?? fileURLToPath(new URL("../src/main.ts", import.meta.url));
const PROVIDER = fileURLToPath(new URL("fixtures/fake-provider.ts", import.meta.url));
const quiet = () => {};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const sandbox = async (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), "pi-nvim-transcript-test-"));
  const agentDir = join(root, "agent"),
    cwd = join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-1", extensions: [PROVIDER] }),
  );
  const fake = {
    baseUrl: await fakeModel(t),
    api: "openai-completions",
    apiKey: "x",
    models: [{ id: "fake-1" }],
  };
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fake } }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logFile = join(agentDir, "pi-nvim-transcript.log");
  return {
    agentDir,
    cwd,
    log: () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : ""),
  };
};

export type Sandbox = Awaited<ReturnType<typeof sandbox>>;

export const start = async (
  t: TestContext,
  box: Sandbox,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
) => {
  const proc = spawn("nvim", ["--clean", "--embed", "--headless", "-n"]);
  const logger: any = { info: quiet, warn: quiet, error: quiet, debug: quiet };
  const nvim = attach({ proc, options: { logger } });
  t.after(() => void proc.kill());
  const env = {
    PI_CODING_AGENT_DIR: box.agentDir,
    PI_NVIM_TRANSCRIPT_CLEAN: "1",
    PI_OFFLINE: "1",
    PI_NVIM_TRANSCRIPT_DEBUG: "1",
    ...extraEnv,
  };
  await nvim.lua(
    `local cmd, cwd, env = ...
     vim.o.columns, vim.o.lines, vim.o.laststatus, vim.o.cmdheight = 100, 40, 0, 1
     vim.o.showtabline = 0
     _G.job = vim.fn.jobstart(cmd, { term = true, cwd = cwd, env = env,
       on_exit = function(_, code) _G.code = code end })`,
    [[process.execPath, MAIN, ...args], box.cwd, env],
  );

  const screen = async () =>
    (
      (await nvim.lua(
        `return vim.api.nvim_buf_get_lines(0, -vim.api.nvim_win_get_height(0) - 1, -1, false)`,
      )) as string[]
    ).join("\n");
  const code = async () => (await nvim.lua(`return _G.code`)) as number | null;

  const until = async <T>(
    what: string,
    check: () => Promise<T | false>,
    ms = 10_000,
  ): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await check();
      if (value !== false) return value;
      if (Date.now() > end)
        throw new Error(`Timed out waiting for ${what}\n${await screen()}\n--- log\n${box.log()}`);
      await sleep(30);
    }
  };

  const app = {
    screen,
    send: async (keys: string) => {
      await nvim.lua(`vim.fn.chansend(_G.job, ...)`, [keys]);
      await sleep(60); // one key at a time, as a person types
    },
    waitFor: (pattern: RegExp, ms?: number) =>
      until(String(pattern), async () => pattern.test(await screen()), ms),
    waitGone: (pattern: RegExp, ms?: number) =>
      until(`no ${pattern}`, async () => !pattern.test(await screen()), ms),
    exit: () => until("exit", async () => (await code()) ?? false),
    jobPid: async () => (await nvim.lua(`return vim.fn.jobpid(_G.job)`)) as number,
    // The app's own process, from its log.
    pid: () => Number([...box.log().matchAll(/\[(\d+)\] start /g)].at(-1)![1]),
    // Collects what the app asks the terminal to put on the clipboard.
    watchClipboard: () =>
      nvim.lua(`_G.copied = {}
        vim.api.nvim_create_autocmd("TermRequest", { callback = function(ev)
          local data = ev.data.sequence:match("^\\27%]52;c;([%w+/=]*)")
          if data then table.insert(_G.copied, vim.base64.decode(data)) end
        end })`),
    copied: () =>
      until("a copy", async () => {
        const all = (await nvim.lua(`return _G.copied`)) as string[];
        return all.length ? all : false;
      }),
    // Types in the prompt and sends it.
    async submit(text: string) {
      await app.send(text);
      await app.send("\r");
    },
    ready: () => app.waitFor(/ PROMPT {2}○ idle/),
  };
  return app;
};
