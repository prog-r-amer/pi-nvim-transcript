// Node owns the terminal, the keyboard, the state and the agent.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { inspect, parseArgs, stripVTControlCharacters } from "node:util";
import {
  createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, ExtensionSelectorComponent, FooterComponent, getAgentDir, getSelectListTheme,
  hasTrustRequiringProjectResources, initTheme, ProjectTrustStore, SessionManager, SessionSelectorComponent,
  SettingsManager, type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component, Editor, getKeybindings, parseKey, ProcessTerminal, setKeybindings, StdinBuffer, TuiMainScreen, type TUI,
} from "@earendil-works/pi-tui";
import { startEngine } from "./engine.ts";
import { log, LOG_FILE } from "./log.ts";
import { type Dialog, login } from "./login.ts";
import { createUIContext } from "./ui.ts";
import { dialogWidth, NvimScreen, nvimHeight, render, type View } from "./view.ts";

const KEYS = { abort: "ctrl+c", switchSide: "ctrl+s", leavePrompt: "escape" }; // everything else goes to whichever side has focus

let engine: Awaited<ReturnType<typeof startEngine>> | undefined;

// ── state ─────────────────────────────────────────────────────────────
const screen = new NvimScreen();
// nvim has focus until it is ready, so you can answer anything your config asks during startup.
const state: Omit<View, "prompt" | "footer"> = { screen, focus: "nvim", running: false, notice: "" };
const size = () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 });

// Pi's current theme. It is not exported, so read the global pi keeps it in.
const theme = () => (globalThis as any)[Symbol.for("@earendil-works/pi-coding-agent:theme")] as Theme;
// All that the editor and pi's dialogs use of pi's TUI.
const tui = { requestRender: () => draw(), terminal: { get rows() { return size().rows; } } } as unknown as TUI;
const editor = new Editor(
  tui,
  { borderColor: (s) => s, selectList: getSelectListTheme() },
  { paddingX: 1 },
);
editor.focused = true; // always mark the cursor; render() decides whether to use it

// Dialogs float over the screen. The one on top gets all the keys.
let dialog: Dialog | undefined; // /login
const extensionDialogs: Dialog[] = [];
const topDialog = () => extensionDialogs.at(-1) ?? dialog;
const statuses = new Map<string, string>(); // set by extensions

// The whole transcript is one nvim buffer.
const lines = [""];
const starts: number[] = []; // 1-based first line of each message
const roles: ("user" | "assistant")[] = [];
const tools: { id: string; first: number; last: number }[] = []; // each one is a fold in nvim
let dirty = Infinity; // first line nvim has not seen yet

function append(text: string) {
  const parts = text.replaceAll("\r", "").split("\n");
  dirty = Math.min(dirty, lines.length - 1);
  lines[lines.length - 1] += parts[0];
  for (const p of parts.slice(1)) lines.push(p);
  changed();
}
// nvim hides virtual lines next to a closed fold, so a tool call keeps one blank line after it for the border.
const afterTool = () => (tools.at(-1)?.last ?? -1) + 1; // that line, 1-based
// Drops blank lines at the end, keeping it and the last message's first line.
function trim() {
  while (lines.length > Math.max(starts.at(-1) ?? 1, afterTool()) && lines.at(-1) === "") lines.pop();
  dirty = Math.min(dirty, lines.length - 1);
}
// Starts a new paragraph.
function paragraph(text: string) {
  trim();
  append((lines.length === afterTool() ? "\n" : lines.at(-1) === "" ? "" : "\n\n") + text);
}
// The buffer holds only message text. nvim draws the borders between messages as virtual lines.
function open(r: "user" | "assistant") {
  if (starts.length) { trim(); lines.push(""); } // the first message takes the buffer's empty line
  starts.push(lines.length);
  roles.push(r);
  dirty = Math.min(dirty, lines.length - 1);
  changed();
}
// Pi's output goes into the last message, or a new one after yours.
function block(text: string) {
  if (roles.at(-1) !== "assistant") open("assistant");
  paragraph(text);
}

type Content = string | { type: string; text?: string }[];
const plain = (c: Content) => typeof c === "string" ? c : c.map((b) => (b.type === "text" ? b.text : "[image]")).join("\n");
function showUser(c: Content) {
  open("user");
  append(plain(c));
}
// A code block, so markdown leaves the text alone. Long output is cut off.
function fenced(text: string) {
  const all = stripVTControlCharacters(text).replaceAll("\r", "").trimEnd().split("\n");
  const shown = all.length > 500 ? [...all.slice(0, 500), `… ${all.length - 500} more lines`] : all;
  const fence = "~".repeat(shown.reduce((n, l) => Math.max(n, (/^\s*(~*)/.exec(l)![1].length) + 1), 3));
  return [fence, ...shown, fence];
}
// Folded, a tool call is its first line. Inside are the arguments, and the result once there is one.
function showTool(id: string, name: string, args: Record<string, unknown>) {
  const values = Object.entries(args ?? {}).map(([k, v]) => {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.includes("\n") ? `${k}:\n${s}` : `${k}: ${s}`;
  });
  const text = [`> ${name} ${JSON.stringify(args).slice(0, 100)}`, ...fenced(values.join("\n"))];
  block(text.join("\n"));
  // nvim also hides virtual lines above a closed fold, so a message cannot start with one.
  if (lines.length - text.length + 1 === starts.at(-1)) lines.splice(-text.length, 0, "");
  tools.push({ id, first: lines.length - text.length + 1, last: lines.length });
  append("\n");
}
// Goes inside the call's fold, which by now may have other things after it.
function showResult(id: string, content: Content | undefined, isError: boolean) {
  const tool = tools.findLast((t) => t.id === id);
  if (!tool) return;
  const added = [isError ? "error:" : "result:", ...fenced(plain(content ?? []))];
  const end = tool.last;
  lines.splice(end, 0, ...added);
  for (let i = 0; i < starts.length; i++) if (starts[i] > end) starts[i] += added.length;
  for (const t of tools) if (t.first > end) { t.first += added.length; t.last += added.length; }
  tool.last += added.length;
  if (isError) lines[tool.first - 1] += " ✗";
  dirty = Math.min(dirty, isError ? tool.first - 1 : end);
  changed();
}

// ── output ────────────────────────────────────────────────────────────
// Streamed text: at most one frame and one transcript sync per 16 ms. Keys and nvim's redraws draw at once.
let timer: NodeJS.Timeout | undefined;
function changed() { timer ??= setTimeout(() => { timer = undefined; draw(); void syncTranscript(); }, 16); }

let ready = false, syncing = false;
async function syncTranscript() {
  if (!ready || syncing || dirty === Infinity) return;
  syncing = true;
  const from = dirty;
  dirty = Infinity;
  // Can wait a while: nvim holds API calls during a half-typed "r", "f", etc.
  await engine!.update(from, lines.slice(from), starts, roles, tools.map((t) => [t.first, t.last])).catch((e) => { state.notice = `nvim: ${e.message}`; });
  syncing = false;
  if (dirty !== Infinity) changed();
}

let nvimSize = "", painted: string[] = [];
function draw() {
  if (!inTerminal) return;
  const { cols, rows } = size();
  // Like pi, the border shows the thinking level. It dims while nvim has focus.
  editor.borderColor = state.focus === "prompt"
    ? theme().getThinkingBorderColor(session.thinkingLevel)
    : (s) => theme().fg("borderMuted", s);
  const prompt = editor.render(cols);
  const height = nvimHeight(rows), key = `${cols}x${height}`;
  if (key !== nvimSize && engine) { nvimSize = key; engine.resize(cols, height).catch(() => {}); }

  const notice = [...statuses.values(), state.notice].join("  ").replace(/\s*\n\s*/g, " ");
  const { lines, cursor } = render(
    { ...state, notice, prompt, footer: footer.render(cols), dialog: topDialog()?.render(dialogWidth(cols)) }, cols, rows,
  );
  let out = "\x1b[?2026h\x1b[?25l";
  lines.forEach((l, i) => { if (l !== painted[i]) out += `\x1b[${i + 1};1H\x1b[0m${l}\x1b[0m\x1b[K`; });
  painted = lines;
  process.stdout.write(
    `${out}\x1b[${cursor.row + 1};${cursor.col + 1}H\x1b[${cursor.shape} q${cursor.visible ? "\x1b[?25h" : ""}\x1b[?2026l`,
  );
}
function focus(on: View["focus"]) { state.focus = on; draw(); }
function show(next?: Dialog) {
  if (dialog !== next) dialog?.dispose?.();
  dialog = next;
  if (next && "focused" in next) next.focused = true;
  focus("prompt");
}

// The last one opened is on top.
function openDialog(next: Dialog) {
  if ("focused" in next) next.focused = true;
  extensionDialogs.push(next);
  draw();
}
function closeDialog(old: Dialog) {
  const i = extensionDialogs.indexOf(old);
  if (i >= 0) extensionDialogs.splice(i, 1);
  old.dispose?.();
  draw();
}

// ── terminal ──────────────────────────────────────────────────────────
let inTerminal = false;
function enterTerminal() {
  inTerminal = true;
  process.stdin.setRawMode(true);
  process.stdout.write("\x1b[?1049h\x1b[?2004h"); // alternate screen, bracketed paste
}
function leaveTerminal() {
  inTerminal = false;
  process.stdout.write("\x1b[?2004l\x1b[0 q\x1b[?25h\x1b[?1049l");
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
}

const NAMES: Record<string, string> = {
  escape: "Esc", enter: "CR", return: "CR", tab: "Tab", space: "Space", backspace: "BS", delete: "Del",
  insert: "Insert", up: "Up", down: "Down", left: "Left", right: "Right", home: "Home", end: "End",
  pageup: "PageUp", pagedown: "PageDown",
};
const MODS: Record<string, string> = { ctrl: "C-", alt: "M-", shift: "S-", super: "D-" };
function toNvim(data: string, key: string | undefined) {
  if (data === "\n") return "<C-j>";
  if (data === "\x1b\r") return "<M-CR>";
  if (data >= " " && data[0] !== "\x7f") return data.replaceAll("<", "<lt>"); // printable
  if (!key) return "";
  const parts = key.split("+"), base = parts.pop()!;
  return `<${parts.map((m) => MODS[m] ?? "").join("")}${NAMES[base.toLowerCase()] ?? base}>`;
}

// ── start ─────────────────────────────────────────────────────────────
function fail(message: string): never { console.error(message); process.exit(1); }

const USAGE = "Usage: node main.ts [-c | --continue] [-r | --resume [session-id]]";
function parseFlags() {
  try {
    const { values, positionals } = parseArgs({
      options: { continue: { type: "boolean", short: "c" }, resume: { type: "boolean", short: "r" } }, allowPositionals: true,
    });
    if (positionals.length > (values.resume ? 1 : 0)) throw new Error(`Unexpected argument: ${positionals.at(-1)}`);
    if (values.continue && values.resume) throw new Error("Use either --continue or --resume");
    return { continue: values.continue ?? false, resume: values.resume ?? false, id: positionals[0] };
  } catch (e) { return fail(`${(e as Error).message}\n${USAGE}`); }
}
const flags = parseFlags();
if (!process.stdin.isTTY) throw new Error("pi-nvim needs an interactive terminal");
let cwd = process.cwd();

// Project settings stay unread until the project is trusted.
const globalSettings = () => SettingsManager.create(cwd, getAgentDir(), { projectTrusted: false });

// Shows one of pi's selectors before nvim starts. Resolves to what it passes to done().
async function select<T>(create: (done: (value?: T) => void, ui: TuiMainScreen) => { view: Component; focus?: Component }) {
  initTheme(globalSettings().getTheme());
  const ui = new TuiMainScreen(new ProcessTerminal());
  const previous = getKeybindings();
  const value = await new Promise<T | undefined>((resolve) => {
    const { view, focus = view } = create(resolve, ui);
    ui.addChild(view);
    ui.setFocus(focus);
    ui.start();
  });
  ui.stop();
  setKeybindings(previous);
  return value;
}

// Pi's own session picker. Resolves to undefined when cancelled.
const pickSession = () => select<string>((done, ui) => {
  const cancel = () => done();
  const selector = new SessionSelectorComponent(
    (onProgress, signal) => SessionManager.list(cwd, undefined, onProgress, signal),
    (onProgress, signal) => SessionManager.listAll(undefined, onProgress, signal),
    done, cancel, cancel, () => ui.requestRender(), { showRenameHint: false },
  );
  // It loads your pi keybindings but reads some through this global, and pi does not export the class.
  setKeybindings((selector as any).keybindings);
  return { view: selector, focus: selector.getSessionList() };
});

// Project settings and extensions can run code, so ask first. Shares pi's saved decisions.
async function resolveTrust() {
  if (!hasTrustRequiringProjectResources(cwd)) return true;
  const store = new ProjectTrustStore(getAgentDir());
  const saved = store.get(cwd);
  if (saved !== null) return saved;
  const fallback = globalSettings().getDefaultProjectTrust();
  if (fallback !== "ask") return fallback === "always";
  const choices = ["Trust", "Trust (this session only)", "Do not trust"];
  const choice = await select<string>((done) => ({
    view: new ExtensionSelectorComponent(
      `Trust project folder?\n${cwd}\n\nThis allows loading project settings and resources, installing missing packages and running project extensions.`,
      choices, done, () => done(),
    ),
  }));
  // Cancelling distrusts this once.
  if (choice === choices[0] || choice === choices[2]) store.set(cwd, choice === choices[0]);
  return choice === choices[0] || choice === choices[1];
}

// Like pi: --continue takes this directory's latest session, --resume shows the picker.
// --resume also takes an ID, which can be shortened to a unique prefix.
async function openSession() {
  if (flags.continue) return SessionManager.continueRecent(cwd);
  if (!flags.resume) return SessionManager.create(cwd);
  if (!flags.id) {
    const path = await pickSession();
    if (path) return SessionManager.open(path);
    console.log("No session selected");
    process.exit(0);
  }
  const all = await SessionManager.list(cwd);
  const exact = all.find((s) => s.id === flags.id);
  const found = exact ? [exact] : all.filter((s) => s.id.startsWith(flags.id!));
  if (found.length === 1) return SessionManager.open(found[0].path);
  const recent = (found.length ? found : all).slice(0, 10)
    .map((s) => `  ${s.id}  ${(s.name ?? s.firstMessage).replace(/\s+/g, " ").slice(0, 60)}`);
  return fail([`${found.length ? "Several sessions match" : "No session matches"} "${flags.id}" in ${cwd}`, ...recent].join("\n"));
}
const sessionManager = await openSession();
// The picker can also open another directory's session: move there, so tools and nvim use its files.
cwd = sessionManager.getCwd();
if (!existsSync(cwd)) fail(`This session's directory no longer exists: ${cwd}`);
process.chdir(cwd);
const settingsManager = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: await resolveTrust() });
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir: getAgentDir(), settingsManager,
  extensionFactories: [createCodemodeExtension({ mode: "on" }), createToolSearchExtension(), createMcpExtension()],
});
await resourceLoader.reload();
settingsManager.applyOverrides({ defaultTools: ["+codemode", "+tool_search"] });
const { session, modelFallbackMessage } = await createAgentSession({ resourceLoader, settingsManager, sessionManager });
if ((flags.resume || flags.continue) && modelFallbackMessage) state.notice = modelFallbackMessage;

// Show a resumed conversation the way it looked live.
for (const m of session.messages) {
  if (m.role === "user") {
    showUser(m.content);
    const text = typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
    editor.addToHistory(text);
  } else if (m.role === "assistant") {
    for (const b of m.content) {
      if (b.type === "text") block(b.text);
      if (b.type === "toolCall") showTool(b.id, b.name, b.arguments);
    }
    if (m.stopReason === "error") block(`**Error:** ${m.errorMessage}`);
  } else if (m.role === "toolResult") showResult(m.toolCallId, m.content, m.isError);
  else if (m.role === "compactionSummary") block(`**Earlier conversation, summarized:**\n\n${m.summary}`);
}
// Before extensions start: some draw with the theme as they load.
initTheme(settingsManager.getTheme());
await session.bindExtensions({
  mode: "tui",
  uiContext: createUIContext({
    tui, theme,
    ready: () => inTerminal,
    open: openDialog,
    close: closeDialog,
    // Anything longer than the status line, or worth keeping, goes in the transcript.
    notify(message, type) {
      if (type === "info" && !message.includes("\n")) state.notice = message;
      else block(`**${type}:** ${message}`);
      changed();
    },
    setStatus(key, text) {
      if (text) statuses.set(key, text);
      else statuses.delete(key);
      changed();
    },
    getEditorText: () => editor.getExpandedText(),
    setEditorText: (text) => { editor.setText(text); changed(); },
    pasteToEditor: (text) => { editor.handleInput(`\x1b[200~${text}\x1b[201~`); changed(); },
  }),
  onError: (e) => { block(`**Extension error:** ${e.extensionPath}: ${e.error}`); },
});
let branch: string | null = null;
try { branch = execFileSync("git", ["branch", "--show-current"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null; }
catch {} // not a repository
const footer = new FooterComponent(session, {
  getGitBranch: () => branch, getAvailableProviderCount: () => 1, getExtensionStatuses: () => new Map(),
} as any);
footer.setAutoCompactEnabled(session.autoCompactionEnabled);

let quitting = false;
function quit(code = 0) {
  if (quitting) return;
  quitting = true;
  clearTimeout(timer);
  leaveTerminal();
  session.dispose();
  engine?.kill();
  process.exit(code);
}

async function submit(text: string) {
  if (!text) return;
  state.notice = "";
  editor.addToHistory(text);
  // Pi's built-in commands live in its interactive mode, so they are handled here.
  const [command, ...args] = text.split(" ");
  if (command === "/login") {
    const notify = (message: string) => { state.notice = message; draw(); };
    return login({ session, settings: settingsManager, tui, show, notify }, args.join(" ") || undefined);
  }
  focus("nvim");
  engine?.toEnd().catch(() => {}); // follow the reply
  await session.prompt(text, { streamingBehavior: "steer" }).catch((e) => block(`**Error:** ${e.message}`));
}
editor.onSubmit = (text) => void submit(text);

session.subscribe((event) => {
  // Breadcrumbs: what was going on just before a crash. No message text.
  if (event.type === "tool_execution_start") log(event.type, event.toolName, JSON.stringify(event.args)?.slice(0, 200));
  else if (event.type === "message_end" && event.message.role === "assistant")
    log(event.type, event.message.stopReason, event.message.errorMessage ?? "");
  else if (event.type === "message_update") {
    const { type } = event.assistantMessageEvent;
    if (!type.endsWith("_delta")) log(type);
  } else log(event.type);
  switch (event.type) {
    case "agent_start": state.running = true; break;
    case "agent_settled": state.running = false; break;
    case "message_start": {
      if (event.message.role !== "user") break;
      showUser(event.message.content);
      break;
    }
    case "message_update": {
      const e = event.assistantMessageEvent;
      if (e.type === "text_start") block("");
      if (e.type === "text_delta") append(e.delta);
      break;
    }
    case "message_end":
      if (event.message.role === "assistant" && event.message.stopReason === "error")
        block(`**Error:** ${event.message.errorMessage}`);
      break;
    case "tool_execution_start":
      showTool(event.toolCallId, event.toolName, event.args);
      break;
    case "tool_execution_end":
      showResult(event.toolCallId, event.result?.content, event.isError);
      break;
  }
  changed();
});

let lastIdleCtrlC = 0;
async function abort() {
  if (!state.running) {
    if (Date.now() - lastIdleCtrlC < 1000) return quit();
    lastIdleCtrlC = Date.now();
    state.notice = "Ctrl+C again quits";
    if (state.focus === "prompt") editor.setText("");
    else void engine?.input("<C-c>"); // still cancels a selection or half-typed command
    return draw();
  }
  const { steering, followUp } = session.clearQueue(); // otherwise pi carries on with these
  const queued = [...steering, ...followUp];
  await session.abort();
  if (queued.length) editor.setText([...queued, editor.getExpandedText()].filter(Boolean).join("\n\n"));
  draw();
}

const stdin = new StdinBuffer(); // splits chunks into whole keys
stdin.on("data", (data) => {
  const open = topDialog();
  if (open) { open.handleInput?.(data); return draw(); }
  const key = parseKey(data);
  if (key === KEYS.abort) return void abort();
  if (key === KEYS.switchSide) return focus(state.focus === "nvim" ? "prompt" : "nvim");
  if (state.focus === "nvim") return void engine?.input(toNvim(data, key));
  if (key === KEYS.leavePrompt) return focus("nvim");
  editor.handleInput(data);
  draw();
});
stdin.on("paste", (text) => {
  const open = topDialog();
  if (!open && state.focus === "nvim") return void engine?.paste(text);
  (open ?? editor).handleInput?.(`\x1b[200~${text}\x1b[201~`);
  draw();
});

// Also gets unhandled rejections.
process.on("uncaughtException", (e, origin) => {
  log(origin, inspect(e));
  leaveTerminal();
  process.stderr.write(`${inspect(e)}\nLogged in ${LOG_FILE}\n`);
  process.exit(1);
});
// The stack shows who called process.exit().
process.on("exit", (code) => log("exit", code, new Error().stack));
process.on("SIGHUP", () => { log("SIGHUP"); quit(129); });
log("start", process.argv.slice(2), "node", process.version, "session", session.sessionId);
process.on("SIGTERM", () => { log("SIGTERM"); quit(); });
enterTerminal();
process.stdin.on("data", (d) => stdin.process(d));
process.stdin.resume(); // the session picker leaves it paused
process.stdout.on("resize", () => { painted = []; draw(); });

const { cols, rows } = size();
engine = await startEngine({
  redraw(...events) { if (screen.apply(events)) draw(); },
  ready() { ready = true; focus("prompt"); void syncTranscript(); },
  focus_prompt: () => focus("prompt"),
  // OSC 52: the terminal puts it on the system clipboard, also over SSH.
  yank(text) { process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`); },
  exit: () => quit(),
}, cols, nvimHeight(rows), process.env.PI_NVIM_CLEAN ? ["--clean"] : []);
draw();
