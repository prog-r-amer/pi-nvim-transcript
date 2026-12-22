// Node owns the terminal, the keyboard, the state and the agent.
import {
  createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, getAgentDir, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { parseKey, StdinBuffer } from "@earendil-works/pi-tui";
import { startEngine } from "./engine.ts";
import { render, sizes, type State } from "./view.ts";

const KEYS = { toggle: "ctrl+w", abort: "ctrl+c" }; // everything else goes to nvim

// ── state ─────────────────────────────────────────────────────────────
const state: State = {
  transcript: [""],
  running: false,
  notice: "",
  nvim: {
    focus: "prompt", mode: "i", tail: true, topline: 0, matches: [], visualToEol: false, cmdline: "", prompt: [""],
    cursor: { prompt: { line: 0, byte: 0 }, transcript: { line: 0, byte: 0 } }, visual: { line: 0, byte: 0 },
  },
};

let dirtyFrom = Infinity; // first transcript line nvim has not seen yet
function append(text: string) {
  const parts = text.replaceAll("\r", "").split("\n");
  dirtyFrom = Math.min(dirtyFrom, state.transcript.length - 1);
  state.transcript[state.transcript.length - 1] += parts[0];
  for (const p of parts.slice(1)) state.transcript.push(p);
  changed();
}
function block(text: string) {
  while (state.transcript.length > 1 && state.transcript.at(-1) === "") state.transcript.pop();
  dirtyFrom = Math.min(dirtyFrom, state.transcript.length - 1);
  append((state.transcript.at(-1) === "" ? "" : "\n\n") + text);
}

// ── throttled output: at most one frame and one transcript sync per 16 ms ──
let timer: NodeJS.Timeout | undefined;
function changed() { timer ??= setTimeout(() => { timer = undefined; draw(); void syncTranscript(); }, 16); }

let syncing = false;
async function syncTranscript() {
  if (syncing || dirtyFrom === Infinity) return;
  syncing = true;
  const from = dirtyFrom;
  dirtyFrom = Infinity;
  // Can wait a while: nvim holds API calls during a half-typed "r", "f", etc.
  await engine.setTranscript(from, state.transcript.slice(from)).catch(() => {});
  syncing = false;
  if (dirtyFrom !== Infinity) changed();
}

let lastSize = "";
function draw() {
  const cols = process.stdout.columns || 80, rows = process.stdout.rows || 24;
  const size = sizes(state, cols, rows);
  const key = [cols, size.transcript, size.prompt].join();
  if (key !== lastSize) { lastSize = key; engine.resize(cols, size.transcript, size.prompt).catch(() => {}); }

  const frame = render(state, cols, rows);
  process.stdout.write(
    "\x1b[?2026h\x1b[?25l" +
    frame.lines.map((l, i) => `\x1b[${i + 1};1H${l}\x1b[K`).join("") +
    `\x1b[${frame.cursor.row + 1};${frame.cursor.col + 1}H\x1b[${frame.bar ? 6 : 2} q\x1b[?25h\x1b[?2026l`,
  );
}

// ── terminal ──────────────────────────────────────────────────────────
function enterTerminal() {
  process.stdin.setRawMode(true);
  process.stdout.write("\x1b[?1049h\x1b[?2004h"); // alternate screen, bracketed paste
}
function leaveTerminal() {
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
if (!process.stdin.isTTY) throw new Error("pichat needs an interactive terminal");
const cwd = process.cwd();
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir: getAgentDir(),
  extensionFactories: [createCodemodeExtension({ mode: "on" }), createToolSearchExtension(), createMcpExtension()],
});
await resourceLoader.reload();
const settingsManager = SettingsManager.create(cwd);
settingsManager.applyOverrides({ defaultTools: ["+codemode", "+tool_search"] });
const { session } = await createAgentSession({ resourceLoader, settingsManager });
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

const engine = await startEngine({
  snapshot(s) { state.nvim = s; changed(); },
  submit(text) {
    state.notice = "";
    session.prompt(text, { streamingBehavior: "steer" }).catch((e) => block(`**Error:** ${e.message}`));
  },
  // OSC 52: the terminal puts it on the system clipboard, also over SSH.
  yank(text) { process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`); },
  exit: () => quit(),
}, process.env.PICHAT_CLEAN ? ["--clean"] : []);

session.subscribe((event) => {
  switch (event.type) {
    case "agent_start": state.running = true; break;
    case "agent_settled": state.running = false; break;
    case "message_start": {
      if (event.message.role !== "user") break;
      const c = event.message.content;
      block(`# You\n\n${typeof c === "string" ? c : c.map((b) => (b.type === "text" ? b.text : "[image]")).join("\n")}\n\n# Pi\n\n`);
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
      block(`> ${event.toolName} ${JSON.stringify(event.args).slice(0, 100)}`);
      break;
  }
  changed();
});

let lastIdleCtrlC = 0;
async function abort() {
  if (!state.running) {
    if (Date.now() - lastIdleCtrlC < 1000) return quit();
    lastIdleCtrlC = Date.now();
    state.notice = "Ctrl+C again or :q quits";
    changed();
    return void engine.input("<C-c>"); // still cancels a selection or half-typed command
  }
  const { steering, followUp } = session.clearQueue(); // otherwise pi carries on with these
  const queued = [...steering, ...followUp];
  await session.abort();
  // After the abort, because nvim may be holding API calls (see syncTranscript).
  if (queued.length) await engine.prependPrompt(queued.join("\n\n").split("\n"));
}

const stdin = new StdinBuffer(); // splits chunks into whole keys
stdin.on("data", (data) => {
  const key = parseKey(data);
  if (key === KEYS.abort) return void abort();
  if (key === KEYS.toggle) return void engine.toggle();
  void engine.input(toNvim(data, key));
});
stdin.on("paste", (text) => void engine.paste(text));

enterTerminal();
process.on("uncaughtException", (e) => { leaveTerminal(); console.error(e); process.exit(1); });
process.on("SIGTERM", () => quit());
process.stdin.on("data", (d) => stdin.process(d));
process.stdout.on("resize", changed);
draw();
