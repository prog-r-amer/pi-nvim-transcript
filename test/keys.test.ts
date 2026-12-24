import assert from "node:assert/strict";
import { test } from "node:test";
import { parseKey } from "@earendil-works/pi-tui";
import { toNvim } from "../src/nvim/keys.ts";

test("terminal input becomes nvim key names", () => {
  const cases = {
    a: "a",
    "<": "<lt>",
    é: "é",
    "\n": "<C-j>",
    "\x1b\r": "<M-CR>",
    "\r": "<CR>",
    "\x1b": "<Esc>",
    "\x7f": "<BS>",
    "\x17": "<C-w>",
    "\x1b[A": "<Up>",
    "\x1b[5~": "<PageUp>",
    "\x1b[1;5C": "<C-Right>",
    "\x1b[Z": "<S-Tab>",
  };
  for (const [data, expected] of Object.entries(cases))
    assert.equal(toNvim(data, parseKey(data)), expected, JSON.stringify(data));
  assert.equal(toNvim("\x1b[999z", undefined), "");
});
