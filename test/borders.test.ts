import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { attach } from "neovim";
import { Transcript } from "../src/nvim/transcript.ts";

const SETUP = readFileSync(new URL("../src/nvim/nvim.lua", import.meta.url), "utf8");

// Guards speed without timing it: redoing every border on each streamed update made long transcripts lag.
test("an update redraws borders only from the message it changed", async (t) => {
  const proc = spawn("nvim", ["--clean", "--embed", "--headless", "-n"]);
  t.after(() => void proc.kill());
  const quiet = () => {};
  const logger: any = { info: quiet, warn: quiet, error: quiet, debug: quiet };
  const nvim = attach({ proc, options: { logger } });
  await nvim.lua(SETUP, [await nvim.channelId, "transcript"]);

  const transcript = new Transcript();
  const update = () => nvim.lua("pi_nvim_transcript_update(...)", transcript.take()!);
  // Counts the borders drawn from here on.
  await nvim.lua(`local set = vim.api.nvim_buf_set_extmark
    local ours = vim.api.nvim_get_namespaces()["pi-nvim-transcript"]
    vim.api.nvim_buf_set_extmark = function(buf, ns, ...)
      if ns == ours then _G.drawn = _G.drawn + 1 end
      return set(buf, ns, ...)
    end`);
  const drawn = async () => {
    await nvim.lua("_G.drawn = 0");
    await update();
    return nvim.lua("return _G.drawn");
  };
  const rows = () =>
    nvim.lua(`local ns = vim.api.nvim_get_namespaces()["pi-nvim-transcript"]
      return vim.tbl_map(function(m) return m[2] end,
        vim.api.nvim_buf_get_extmarks(vim.fn.bufnr("transcript"), ns, 0, -1, {}))`);

  transcript.showUser("one");
  transcript.block("two");
  transcript.showUser("three");
  transcript.block("four");
  assert.equal(await drawn(), 8);
  assert.deepEqual(await rows(), [0, 0, 1, 1, 2, 2, 3, 3]);

  transcript.append("\nmore");
  assert.equal(await drawn(), 2);
  assert.deepEqual(await rows(), [0, 0, 1, 1, 2, 2, 3, 4]);

  transcript.showUser("five");
  assert.equal(await drawn(), 4); // the message that was last, and the new one
  assert.deepEqual(await rows(), [0, 0, 1, 1, 2, 2, 3, 4, 5, 5]);
});
