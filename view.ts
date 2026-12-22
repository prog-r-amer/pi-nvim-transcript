// Pure rendering: (state, size) -> one full frame. No I/O, no nvim, no pi.
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Cursor, Pane, Snapshot } from "./engine.ts";

export type State = {
  transcript: string[];
  running: boolean;
  notice: string;
  nvim: Snapshot;
};

type Cell = { text: string; width: number; byte: number; col: number };
type Row = { line: number; start: number; end: number; cells: Cell[] };

const segmenter = new Intl.Segmenter();
const wrapCache = new Map<string, Omit<Row, "line">[]>();

// Soft-wrap one buffer line, keeping byte offsets so nvim positions can be mapped to cells.
function wrap(line: string, width: number) {
  if (wrapCache.size > 20_000) wrapCache.clear();
  const key = `${width}:${line}`;
  const hit = wrapCache.get(key);
  if (hit) return hit;
  const rows: Omit<Row, "line">[] = [];
  let cells: Cell[] = [], used = 0, byte = 0, start = 0, col = 0;
  for (const { segment } of segmenter.segment(line)) {
    // Never pass control characters through: model output must not drive the terminal.
    const text = segment === "\t" ? "  " : /[\x00-\x1f\x7f-\x9f]/.test(segment) ? "?" : segment;
    const w = visibleWidth(text);
    if (used + w > width && cells.length) {
      rows.push({ start, end: byte, cells });
      cells = []; used = 0; start = byte;
    }
    cells.push({ text, width: w, byte, col });
    col += w;
    used += w;
    byte += Buffer.byteLength(segment);
  }
  rows.push({ start, end: Infinity, cells });
  wrapCache.set(key, rows);
  return rows;
}

const layout = (lines: string[], width: number): Row[] =>
  lines.flatMap((l, line) => wrap(l, width).map((r) => ({ line, ...r })));

function locate(rows: Row[], c: Cursor) {
  let row = rows.findIndex((r) => r.line === c.line && c.byte < r.end);
  if (row < 0) row = rows.length - 1;
  const col = (rows[row]?.cells ?? []).filter((x) => x.byte < c.byte).reduce((n, x) => n + x.width, 0);
  return { row, col };
}

type Test = (line: number, cell: Pick<Cell, "byte" | "col" | "width">) => boolean;

function selection(state: State, pane: Pane, width: number): Test {
  const s = state.nvim, kind = s.mode[0];
  if (s.focus !== pane || !["v", "V", "\x16"].includes(kind)) return () => false;
  const [a, b] = [s.visual, s.cursor[pane]].sort((x, y) => x.line - y.line || x.byte - y.byte);
  if (kind === "V") return (l) => l >= a.line && l <= b.line;
  if (kind === "\x16") {
    // Blocks are rectangles on screen, so compare display columns rather than bytes.
    const lines = pane === "prompt" ? s.prompt : state.transcript;
    const span = (c: Cursor) => {
      const cell = wrap(lines[c.line] ?? "", width).flatMap((r) => r.cells).findLast((x) => x.byte <= c.byte);
      return cell ? [cell.col, cell.col + cell.width - 1] : [0, 0];
    };
    const [p, q] = [span(a), span(b)];
    const lo = Math.min(p[0], q[0]), hi = s.visualToEol ? Infinity : Math.max(p[1], q[1]);
    return (l, c) => l >= a.line && l <= b.line && c.col + c.width > lo && c.col <= hi;
  }
  return (l, { byte: c }) =>
    (l > a.line || (l === a.line && c >= a.byte)) && (l < b.line || (l === b.line && c <= b.byte));
}

function paint(row: Row | undefined, lines: string[], selected: Test, found: Test = () => false) {
  if (!row) return "";
  const line = lines[row.line] ?? "";
  const base = line.startsWith("# ") ? "\x1b[1m" : line.startsWith("> ") ? "\x1b[2m" : "";
  if (!row.cells.length) return selected(row.line, { byte: 0, col: 0, width: 1 }) ? "\x1b[7m \x1b[0m" : "";
  let out = base, last = "";
  for (const c of row.cells) {
    const style = selected(row.line, c) ? "\x1b[7m" : found(row.line, c) ? "\x1b[30;43m" : "";
    if (style !== last) { out += "\x1b[0m" + base + style; last = style; }
    out += c.text;
  }
  return out + "\x1b[0m";
}

const MODES: Record<string, string> = {
  n: "NORMAL", i: "INSERT", v: "VISUAL", V: "V-LINE", "\x16": "V-BLOCK", c: "COMMAND", R: "REPLACE", s: "SELECT", S: "S-LINE",
};
const modeName = (mode: string) => (mode.startsWith("no") ? "PENDING" : MODES[mode[0]] ?? "");

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(n, hi));

export function sizes(state: State, cols: number, rows: number) {
  const wanted = layout(state.nvim.prompt, Math.max(1, cols - 2)).length;
  const prompt = clamp(wanted, 1, Math.max(1, Math.floor(rows / 3)));
  return { prompt, transcript: Math.max(1, rows - prompt - 1) };
}

export function render(state: State, cols: number, rows: number) {
  const s = state.nvim;
  const size = sizes(state, cols, rows);

  const tRows = layout(state.transcript, cols);
  const tCur = locate(tRows, s.cursor.transcript);
  const maxScroll = Math.max(0, tRows.length - size.transcript);
  // Follow the end while a reply streams in or you type; otherwise scroll exactly where nvim does.
  const follow = s.tail && (state.running || s.focus === "prompt");
  const top = tRows.findIndex((r) => r.line === s.topline);
  const scroll = follow
    ? maxScroll
    : clamp(clamp(top, tCur.row - size.transcript + 1, tCur.row), 0, Math.max(0, tRows.length - 1));

  const pRows = layout(s.prompt, Math.max(1, cols - 2));
  const pCur = locate(pRows, s.cursor.prompt);
  const pScroll = Math.max(0, pCur.row - size.prompt + 1);

  const inPrompt = selection(state, "prompt", Math.max(1, cols - 2));
  const inTranscript = selection(state, "transcript", cols);
  const found: Test = (l, c) => s.matches.some(([line, from, to]) => l === line && c.byte >= from && c.byte < to);
  const out: string[] = [];
  for (let i = 0; i < size.transcript; i++) out.push(paint(tRows[scroll + i], state.transcript, inTranscript, found));

  const status = s.cmdline || ` ${modeName(s.mode)}  ${s.focus === "prompt" ? "prompt" : "response"}  ${state.running ? "● working" : "○ idle"}  ${state.notice}`;
  out.push(`\x1b[2m${[...status].slice(0, cols).join("")}\x1b[0m`);
  for (let i = 0; i < size.prompt; i++) out.push((i ? "  " : "› ") + paint(pRows[pScroll + i], s.prompt, inPrompt));

  const cursor = s.cmdline
    ? { row: size.transcript, col: visibleWidth(s.cmdline) }
    : s.focus === "transcript"
      ? { row: tCur.row - scroll, col: tCur.col }
      : { row: size.transcript + 1 + pCur.row - pScroll, col: pCur.col + 2 };
  cursor.row = clamp(cursor.row, 0, rows - 1);
  cursor.col = clamp(cursor.col, 0, cols - 1);
  return { lines: out, cursor, bar: s.mode[0] === "i" || s.mode[0] === "c" };
}
