// Node owns the terminal, the keyboard, the state and the agent.
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, getAgentDir, initTheme, SessionManager, SessionSelectorComponent, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  Editor, getKeybindings, parseKey, ProcessTerminal, setKeybindings, StdinBuffer, TuiMainScreen, type TUI,
} from "@earendil-works/pi-tui";
import { startEngine } from "./engine.ts";
import { NvimScreen, nvimHeight, render, type View } from "./view.ts";

const KEYS = { abort: "ctrl+c", leavePrompt: "escape" }; // everything else goes to whichever side has focus

let engine: Awaited<ReturnType<typeof startEngine>> | undefined;

// ── state ─────────────────────────────────────────────────────────────
const screen = new NvimScreen();
// nvim has focus until it is ready, so you can answer anything your config asks during startup.
const state: Omit<View, "prompt"> = { screen, focus: "nvim", running: false, notice: "" };
const size = () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 });

const plain = (s: string) => s;
const editor = new Editor(
  // All the editor uses of pi's TUI.
  { requestRender: () => draw(), terminal: { get rows() { return size().rows; } } } as unknown as TUI,
  { borderColor: plain, selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain } },
);
editor.focused = true; // always mark the cursor; render() decides whether to use it

// The whole transcript is one nvim buffer.
const lines = [""];
const starts: number[] = []; // 1-based line of each message's header
let role: "user" | "assistant" | undefined; // of the last message
let dirty = Infinity; // first line nvim has not seen yet

function append(text: string) {
  const parts = text.replaceAll("\r", "").split("\n");
  dirty = Math.min(dirty, lines.length - 1);
  lines[lines.length - 1] += parts[0];
  for (const p of parts.slice(1)) lines.push(p);
  changed();
}
// Starts a new paragraph.
function paragraph(text: string) {
  while (lines.length > 1 && lines.at(-1) === "") lines.pop();
  dirty = Math.min(dirty, lines.length - 1);
  append((lines.at(-1) === "" ? "" : "\n\n") + text);
}
function open(r: "user" | "assistant") {
  role = r;
  paragraph(r === "user" ? "# You" : "# Pi");
  starts.push(lines.length);
  append("\n\n");
}
// Pi's output goes into the last message, or a new one after yours.
function block(text: string) {
  if (role !== "assistant") open("assistant");
  paragraph(text);
}

type Content = string | { type: string; text?: string }[];
function showUser(c: Content) {
  open("user");
  append(typeof c === "string" ? c : c.map((b) => (b.type === "text" ? b.text : "[image]")).join("\n"));
}
function showTool(name: string, args: unknown) { block(`> ${name} ${JSON.stringify(args).slice(0, 100)}`); }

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
  await engine!.update(from, lines.slice(from), starts).catch((e) => { state.notice = `nvim: ${e.message}`; });
  syncing = false;
  if (dirty !== Infinity) changed();
}

let nvimSize = "", painted: string[] = [];
function draw() {
  if (!inTerminal) return;
  const { cols, rows } = size();
  const prompt = editor.render(Math.max(1, cols - 2)).slice(1, -1); // without its borders
  const height = nvimHeight(prompt.length, rows), key = `${cols}x${height}`;
  if (key !== nvimSize && engine) { nvimSize = key; engine.resize(cols, height).catch(() => {}); }

  const { lines, cursor } = render({ ...state, prompt }, cols, rows);
  let out = "\x1b[?2026h\x1b[?25l";
  lines.forEach((l, i) => { if (l !== painted[i]) out += `\x1b[${i + 1};1H\x1b[0m${l}\x1b[0m\x1b[K`; });
  painted = lines;
  process.stdout.write(
    `${out}\x1b[${cursor.row + 1};${cursor.col + 1}H\x1b[${cursor.shape} q${cursor.visible ? "\x1b[?25h" : ""}\x1b[?2026l`,
  );
}
function focus(on: View["focus"]) { state.focus = on; draw(); }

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

// Pi's own session picker. Resolves to undefined when cancelled.
async function pickSession() {
  initTheme(SettingsManager.create(cwd).getTheme());
  const ui = new TuiMainScreen(new ProcessTerminal());
  const previous = getKeybindings();
  const path = await new Promise<string | undefined>((resolve) => {
    const cancel = () => resolve(undefined);
    const selector = new SessionSelectorComponent(
      (onProgress, signal) => SessionManager.list(cwd, undefined, onProgress, signal),
      (onProgress, signal) => SessionManager.listAll(undefined, onProgress, signal),
      resolve, cancel, cancel, () => ui.requestRender(), { showRenameHint: false },
    );
    // It loads your pi keybindings but reads some through this global, and pi does not export the class.
    setKeybindings((selector as any).keybindings);
    ui.addChild(selector);
    ui.setFocus(selector.getSessionList());
    ui.start();
  });
  ui.stop();
  setKeybindings(previous);
  return path;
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
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir: getAgentDir(),
  extensionFactories: [createCodemodeExtension({ mode: "on" }), createToolSearchExtension(), createMcpExtension()],
});
await resourceLoader.reload();
const settingsManager = SettingsManager.create(cwd);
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
      if (b.type === "toolCall") showTool(b.name, b.arguments);
    }
    if (m.stopReason === "error") block(`**Error:** ${m.errorMessage}`);
  } else if (m.role === "compactionSummary") block(`**Earlier conversation, summarized:**\n\n${m.summary}`);
}
await session.bindExtensions({});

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
  focus("nvim");
  engine?.toEnd().catch(() => {}); // follow the reply
  await session.prompt(text, { streamingBehavior: "steer" }).catch((e) => block(`**Error:** ${e.message}`));
}
editor.onSubmit = (text) => void submit(text);

session.subscribe((event) => {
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
      showTool(event.toolName, event.args);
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
  const key = parseKey(data);
  if (key === KEYS.abort) return void abort();
  if (state.focus === "nvim") return void engine?.input(toNvim(data, key));
  if (key === KEYS.leavePrompt) return focus("nvim");
  editor.handleInput(data);
  draw();
});
stdin.on("paste", (text) => {
  if (state.focus === "nvim") return void engine?.paste(text);
  editor.handleInput(`\x1b[200~${text}\x1b[201~`);
  draw();
});

process.on("uncaughtException", (e) => { leaveTerminal(); console.error(e); process.exit(1); });
process.on("SIGTERM", () => quit());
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
}, cols, nvimHeight(1, rows), process.env.PI_NVIM_CLEAN ? ["--clean"] : []);
draw();
