// The nvim side: a real nvim that draws the transcript into a grid we receive over RPC (see view.ts).
import { spawn } from "node:child_process";
import { attach } from "neovim";
import { log } from "./log.ts";

export type EngineEvents = {
  redraw: (...events: any[]) => void; // :help ui-events
  ready: () => void; // your config has loaded and the transcript is on screen
  focus_prompt: () => void;
  yank: (text: string) => void;
  exit: () => void;
};

const TRANSCRIPT = "pi-nvim://transcript";

const SETUP = String.raw`
local ch, name = ...
local api = vim.api
local buf
local starts, roles = {}, {} -- 1-based first line of each message, and who it is from
local ns = api.nvim_create_namespace("pi-nvim")
local levels = {} -- line -> fold level, for the lines of tool calls

function _G.pi_nvim_fold() return levels[vim.v.lnum] or 0 end
-- The last line the cursor is on: of the whole fold, if it is on a closed one.
local function cursor_end(w)
  local line = api.nvim_win_get_cursor(w)[1]
  local fold = api.nvim_win_call(w, function() return vim.fn.foldclosedend(line) end)
  return fold < 0 and line or fold
end

-- Override these in your config to change the colors.
api.nvim_set_hl(0, "PiUserBorder", { default = true, link = "DiagnosticInfo" })
api.nvim_set_hl(0, "PiAssistantBorder", { default = true, link = "DiagnosticOk" })
local function border_hl(i) return roles[i] == "user" and "PiUserBorder" or "PiAssistantBorder" end

-- The left border. As the status column it also covers the rows of wrapped lines.
function _G.pi_nvim_column()
  local at = 0
  for i, s in ipairs(starts) do if s <= vim.v.lnum then at = i end end
  if at == 0 then return "  " end
  return "%#" .. border_hl(at) .. "#│ "
end

-- The top and bottom borders: virtual lines, so the cursor cannot land on them.
local function decorate()
  api.nvim_buf_clear_namespace(buf, ns, 0, -1)
  local rule = string.rep("─", 500) -- cut off at the window's edge
  for i, s in ipairs(starts) do
    local last = (starts[i + 1] or api.nvim_buf_line_count(buf) + 1) - 1
    local function border(line, corner, above)
      api.nvim_buf_set_extmark(buf, ns, line - 1, 0, {
        virt_lines = { { { corner .. rule, border_hl(i) } } },
        virt_lines_above = above,
        virt_lines_leftcol = true, -- start in the status column
      })
    end
    border(s, "╭", true)
    border(last, "╰", false)
  end
end

-- Scrolling skips virtual lines at the window's edges, so bring the outer borders into view.
local function reveal()
  local line = api.nvim_win_get_cursor(0)[1]
  if line == 1 and #starts > 0 then
    vim.fn.winrestview({ topfill = 1 })
  elseif cursor_end(0) == api.nvim_buf_line_count(buf) and vim.fn.winline() == api.nvim_win_get_height(0) then
    vim.cmd("normal! \5") -- <C-e>
  end
end

local function focus_prompt() vim.rpcnotify(ch, "focus_prompt") end

local function jump(step)
  local line, at = api.nvim_win_get_cursor(0)[1], 0
  for i, s in ipairs(starts) do if s <= line then at = i end end
  local target = starts[math.max(1, math.min(at + step, #starts))]
  if target then
    -- One filler line: the top border, without the bottom border of the message before.
    vim.fn.winrestview({ lnum = target, col = 0, topline = target, topfill = 1 })
  end
end

local function to_end(w)
  local n = api.nvim_buf_line_count(buf)
  -- The end of the line, not its start: a streaming paragraph can be taller than the window.
  api.nvim_win_set_cursor(w, { n, #api.nvim_buf_get_lines(buf, n - 1, n, false)[1] })
  api.nvim_win_call(w, function()
    vim.cmd("normal! zb") -- scroll now, so reveal() sees where the cursor ends up
    reveal()
  end)
end

local function setup()
  buf = vim.fn.bufnr(name)
  if buf < 0 then
    buf = api.nvim_create_buf(true, false)
    api.nvim_buf_set_name(buf, name)
  end
  vim.bo[buf].buftype, vim.bo[buf].bufhidden, vim.bo[buf].swapfile = "nofile", "hide", false
  local win = api.nvim_get_current_win()
  api.nvim_win_set_buf(win, buf)
  vim.bo[buf].filetype = "markdown"
  pcall(vim.treesitter.start, buf, "markdown") -- configs often skip nofile buffers
  vim.bo[buf].modifiable = false
  -- [0]: only while this buffer is shown, so other files opened here keep your settings.
  local wo = vim.wo[win][0]
  wo.number, wo.relativenumber, wo.signcolumn = false, false, "no"
  wo.statuscolumn = "%!v:lua.pi_nvim_column()"
  wo.wrap, wo.linebreak, wo.smoothscroll = true, true, true
  -- Workaround for a use-after-free in nvim 0.13.0 that can crash it: virtual lines (our borders) plus
  -- treesitter conceal (neovim/neovim#43311). It will be fixed in the next release; remove this then.
  if vim.version.eq(vim.version(), { 0, 13, 0 }) then wo.conceallevel = 0 end
  -- Tool calls start out closed. za and friends open them.
  wo.foldmethod, wo.foldexpr, wo.foldlevel, wo.foldenable = "expr", "v:lua.pi_nvim_fold()", 0, true
  wo.foldtext = "" -- the first line, highlighted as usual
  vim.opt_local.fillchars:append({ fold = " " })

  api.nvim_create_autocmd("CursorMoved", { buffer = buf, callback = reveal })

  local opts = { buffer = buf, nowait = true }
  for _, key in ipairs({ "i", "I", "a", "A", "o", "O" }) do vim.keymap.set("n", key, focus_prompt, opts) end
  vim.keymap.set("n", "<C-n>", function() jump(vim.v.count1) end, opts)
  vim.keymap.set("n", "<C-p>", function() jump(-vim.v.count1) end, opts)
  vim.rpcnotify(ch, "ready")
end

api.nvim_create_autocmd("TextYankPost", { callback = function()
  local e = vim.v.event
  if e.operator == "y" then
    vim.rpcnotify(ch, "yank", table.concat(e.regcontents, "\n") .. (e.regtype == "V" and "\n" or ""))
  end
end })

-- Replaces the transcript from 0-based line "from" on.
function _G.pi_nvim_update(from, lines, new_starts, new_roles, folds)
  starts, roles, levels = new_starts, new_roles, {}
  for _, f in ipairs(folds) do
    levels[f[1]] = ">1"
    for line = f[1] + 1, f[2] do levels[line] = 1 end
  end
  local last, follow = api.nvim_buf_line_count(buf), {}
  for _, w in ipairs(vim.fn.win_findbuf(buf)) do
    -- Follow new output when on the last line, unless in the middle of a selection.
    local idle = w ~= api.nvim_get_current_win() or api.nvim_get_mode().mode == "n"
    if idle and cursor_end(w) == last then follow[#follow + 1] = w end
  end
  vim.bo[buf].modifiable = true
  api.nvim_buf_set_lines(buf, from, -1, false, lines)
  vim.bo[buf].modifiable = false
  decorate()
  for _, w in ipairs(follow) do to_end(w) end
end

function _G.pi_nvim_end()
  for _, w in ipairs(vim.fn.win_findbuf(buf)) do to_end(w) end
end

if vim.v.vim_did_enter == 1 then setup()
else api.nvim_create_autocmd("VimEnter", { once = true, callback = function() vim.schedule(setup) end }) end
`;

export async function startEngine(on: EngineEvents, cols: number, rows: number, nvimArgs: string[] = []) {
  const quiet = () => {};
  const report = (...args: unknown[]) => log("neovim client:", ...args);
  const logger: any = { info: quiet, warn: report, error: report, debug: quiet, verbose: quiet, silly: quiet };
  // nvim cannot see the terminal, so tell it what its own TUI would have detected.
  const truecolor = /truecolor|24bit/i.test(process.env.COLORTERM ?? "");
  // g:pi_nvim is set before your config loads, so it can tell it is running here.
  const args = [
    "--embed", "-n", "--cmd", "let g:pi_nvim = 1", "--cmd", `set ${truecolor ? "" : "no"}termguicolors`,
    ...nvimArgs, TRANSCRIPT,
  ];
  const proc = spawn("nvim", args, { stdio: ["pipe", "pipe", "pipe"] });
  proc.stderr.on("data", (d) => log("nvim stderr:", String(d).trimEnd()));
  await new Promise<void>((resolve, reject) => { proc.once("spawn", resolve); proc.once("error", reject); });
  proc.once("exit", (code, signal) => {
    log("nvim exit", code, signal);
    setTimeout(on.exit, 100); // let the last of stderr arrive
  });

  const nvim = attach({ proc, options: { logger } });
  nvim.on("notification", (method: string, args: any[]) => (on as any)[method]?.(...args));
  // --embed waits for a UI before loading your config, so this is in place before VimEnter.
  await nvim.lua(SETUP, [await nvim.channelId, TRANSCRIPT]);
  // ext_termcolors: report unset default colors as unset, so the terminal's own background shows.
  await nvim.uiAttach(cols, rows, { ext_linegrid: true, ext_termcolors: true, rgb: true } as any);

  return {
    input: (keys: string) => nvim.input(keys),
    paste: (text: string) => nvim.request("nvim_paste", [text, true, -1]),
    update: (from: number, lines: string[], starts: number[], roles: string[], folds: number[][]) =>
      nvim.lua("pi_nvim_update(...)", [from, lines, starts, roles, folds]),
    toEnd: () => nvim.lua("pi_nvim_end()", []),
    resize: (cols: number, rows: number) => nvim.uiTryResize(cols, rows),
    kill: () => proc.kill(),
  };
}
