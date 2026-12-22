// The nvim side: a headless process with no UI attached. Keys go in, snapshots come out.
import { spawn } from "node:child_process";
import { attach } from "neovim";

export type Pane = "prompt" | "transcript";
export type Cursor = { line: number; byte: number }; // both 0-based; byte is a UTF-8 offset
export type Snapshot = {
  focus: Pane;
  mode: string; // as in :help mode(), e.g. "n", "i", "no", "V", "c"
  cursor: Record<Pane, Cursor>;
  visual: Cursor; // other end of the selection, meaningful in visual modes
  visualToEol: boolean; // block selection extended with "$"
  tail: boolean; // transcript cursor is on its last line
  topline: number; // first transcript line nvim shows, so zz, <C-d>, <C-e> work
  matches: [line: number, from: number, to: number][]; // search hits in the visible transcript
  cmdline: string; // includes the leading ":" or "/"
  prompt: string[];
};

export type EngineEvents = {
  snapshot: (s: Snapshot) => void;
  submit: (text: string) => void;
  yank: (text: string) => void;
  exit: () => void;
};

const SETUP = String.raw`
local ch = ...
local api = vim.api
vim.o.hidden, vim.o.swapfile, vim.o.more, vim.o.laststatus = true, false, false, 0

local buf = { transcript = api.nvim_create_buf(false, true), prompt = api.nvim_create_buf(false, true) }
local win = { transcript = api.nvim_get_current_win() }
api.nvim_win_set_buf(win.transcript, buf.transcript)
vim.bo[buf.transcript].modifiable = false
vim.cmd("botright split")
win.prompt = api.nvim_get_current_win()
api.nvim_win_set_buf(win.prompt, buf.prompt)

local function cursor(w)
  local c = api.nvim_win_get_cursor(w)
  return { line = c[1] - 1, byte = c[2] }
end

-- Visible search hits: the pattern being typed, or the last one while 'hlsearch' is active.
local function matches()
  local typing = vim.fn.getcmdtype()
  local pattern = (typing == "/" or typing == "?") and vim.fn.getcmdline()
    or (vim.v.hlsearch == 1 and vim.fn.getreg("/")) or ""
  local out = {}
  if pattern == "" then return out end
  -- vim.regex is always case-sensitive, so apply 'ignorecase' and 'smartcase' here.
  if vim.o.ignorecase and not (vim.o.smartcase and pattern:find("%u")) then pattern = "\\c" .. pattern end
  local ok, re = pcall(vim.regex, pattern)
  if not ok then return out end
  local first = vim.fn.line("w0", win.transcript) - 1
  local lines = api.nvim_buf_get_lines(buf.transcript, first, first + vim.o.lines, false)
  for i, text in ipairs(lines) do
    local at = 0
    while at < #text do
      local from, to = re:match_str(text:sub(at + 1))
      if not from or to == from then break end
      out[#out + 1] = { first + i - 1, at + from, at + to }
      at = at + to
    end
  end
  return out
end

local pending = false
local function snapshot()
  if pending then return end -- several autocmds can fire for one key
  pending = true
  vim.schedule(function()
    pending = false
    local v = vim.fn.getpos("v")
    local at = cursor(win.transcript)
    vim.rpcnotify(ch, "snapshot", {
      focus = api.nvim_get_current_win() == win.prompt and "prompt" or "transcript",
      mode = api.nvim_get_mode().mode,
      cursor = { prompt = cursor(win.prompt), transcript = at },
      visual = { line = v[2] - 1, byte = v[3] - 1 },
      visualToEol = vim.fn.winsaveview().curswant >= vim.v.maxcol,
      topline = vim.fn.line("w0", win.transcript) - 1,
      matches = matches(),
      tail = at.line == api.nvim_buf_line_count(buf.transcript) - 1,
      cmdline = vim.fn.getcmdtype() .. vim.fn.getcmdline(),
      prompt = api.nvim_buf_get_lines(buf.prompt, 0, -1, false),
    })
  end)
end

api.nvim_create_autocmd({ "CursorMoved", "CursorMovedI", "ModeChanged", "TextChanged", "TextChangedI",
  "CmdlineEnter", "CmdlineChanged", "CmdlineLeave", "WinEnter", "WinScrolled" }, { callback = snapshot })
api.nvim_create_autocmd("QuitPre", { callback = function() vim.rpcnotify(ch, "exit") end })

api.nvim_create_autocmd("TextYankPost", { callback = function()
  local e = vim.v.event
  if e.operator == "y" then
    vim.rpcnotify(ch, "yank", table.concat(e.regcontents, "\n") .. (e.regtype == "V" and "\n" or ""))
  end
end })

-- Focus model: Insert mode is the prompt, Normal mode is the response.
-- The exception is editing the prompt itself with Normal mode keys, which pichat_toggle turns on.
local editing_prompt = false

local function to_response()
  editing_prompt = false
  vim.cmd("stopinsert")
  api.nvim_set_current_win(win.transcript)
  snapshot()
end

local function to_prompt()
  api.nvim_set_current_win(win.prompt)
  vim.cmd("startinsert!")
  snapshot()
end

-- ModeChanged rather than an <Esc> mapping, so "jk" style mappings work too.
api.nvim_create_autocmd("ModeChanged", { pattern = "i*:n", callback = function()
  if api.nvim_get_current_win() == win.prompt and not editing_prompt then vim.schedule(to_response) end
end })

-- Submitting is decided by nvim, so it is always ordered after the keys typed before it.
local function submit()
  local text = vim.trim(table.concat(api.nvim_buf_get_lines(buf.prompt, 0, -1, false), "\n"))
  if text == "" then return end
  api.nvim_buf_set_lines(buf.prompt, 0, -1, false, {})
  api.nvim_win_set_cursor(win.transcript, { api.nvim_buf_line_count(buf.transcript), 0 }) -- follow the reply
  vim.rpcnotify(ch, "submit", text)
  to_response()
end
vim.keymap.set({ "n", "i" }, "<CR>", submit, { buffer = buf.prompt, nowait = true })
for _, key in ipairs({ "<C-j>", "<M-CR>" }) do
  vim.keymap.set("i", key, "<CR>", { buffer = buf.prompt, nowait = true })
end
for _, key in ipairs({ "i", "I", "a", "A", "o", "O" }) do
  vim.keymap.set("n", key, to_prompt, { buffer = buf.transcript, nowait = true })
end

function _G.pichat_toggle()
  if api.nvim_get_current_win() == win.prompt then return to_response() end
  editing_prompt = true
  api.nvim_set_current_win(win.prompt)
  snapshot()
end

function _G.pichat_transcript(from, lines)
  local tail = cursor(win.transcript).line == api.nvim_buf_line_count(buf.transcript) - 1
  vim.bo[buf.transcript].modifiable = true
  api.nvim_buf_set_lines(buf.transcript, from, -1, false, lines)
  vim.bo[buf.transcript].modifiable = false
  if tail then api.nvim_win_set_cursor(win.transcript, { api.nvim_buf_line_count(buf.transcript), 0 }) end
  snapshot()
end

function _G.pichat_prompt(lines)
  api.nvim_buf_set_lines(buf.prompt, 0, 0, false, lines)
  snapshot()
end

function _G.pichat_resize(cols, transcript_rows, prompt_rows)
  vim.o.columns, vim.o.lines = math.max(cols, 12), transcript_rows + prompt_rows + 3
  api.nvim_win_set_height(win.prompt, prompt_rows)
end

-- Markdown motions such as ]] and [[ then jump between messages.
api.nvim_win_call(win.transcript, function() pcall(function() vim.bo.filetype = "markdown" end) end)
for _, w in pairs(win) do
  -- Node draws no gutter and no folds, so nvim must not reserve space for them.
  vim.wo[w].number, vim.wo[w].relativenumber, vim.wo[w].signcolumn = false, false, "no"
  vim.wo[w].foldcolumn, vim.wo[w].foldenable, vim.wo[w].wrap = "0", false, true
  vim.wo[w].winbar = ""
end
to_prompt()
`;

export async function startEngine(on: EngineEvents, nvimArgs: string[] = []) {
  const quiet = () => {};
  const logger: any = { info: quiet, warn: quiet, error: quiet, debug: quiet, verbose: quiet, silly: quiet };
  const proc = spawn("nvim", ["--embed", "--headless", "-n", ...nvimArgs], { stdio: ["pipe", "pipe", "ignore"] });
  await new Promise<void>((resolve, reject) => { proc.once("spawn", resolve); proc.once("error", reject); });
  proc.once("exit", () => on.exit());

  const nvim = attach({ proc, options: { logger } });
  nvim.on("notification", (method: string, args: any[]) => (on as any)[method]?.(...args));
  await nvim.lua(SETUP, [await nvim.channelId]);

  const call = (fn: string, ...args: any[]) => nvim.lua(`return ${fn}(...)`, args);
  return {
    input: (keys: string) => nvim.input(keys),
    paste: (text: string) => nvim.request("nvim_paste", [text, true, -1]),
    toggle: () => call("pichat_toggle"),
    setTranscript: (from: number, lines: string[]) => call("pichat_transcript", from, lines),
    prependPrompt: (lines: string[]) => call("pichat_prompt", lines),
    resize: (cols: number, transcriptRows: number, promptRows: number) =>
      call("pichat_resize", cols, transcriptRows, promptRows),
    kill: () => proc.kill(),
  };
}
