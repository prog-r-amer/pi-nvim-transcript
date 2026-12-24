// Drawing: nvim's grid on top, a status line, and the prompt below. No I/O.
import {
  CURSOR_MARKER,
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

import type { Cursor, NvimScreen, Scroll } from "../nvim/grid.ts";

export type Frame = { lines: string[]; cursor: Cursor; scrolls?: Scroll[] };
export type View = {
  screen: NvimScreen;
  prompt: readonly string[]; // the editor with its borders, with CURSOR_MARKER in one row
  footer: readonly string[];
  focus: "prompt" | "nvim";
  running: boolean;
  notice: string;
  dialog?: readonly string[]; // floats over everything else, dialogWidth() columns wide
  scrolls?: readonly Scroll[]; // what screen did since the last frame
};

const PROMPT_MIN_ROWS = 4; // two lines of text between two borders
const FOOTER_ROWS = 2;
// nvim leaves room for the smallest prompt and the status line. A taller prompt covers its bottom rows,
// so nvim is not resized (and does not reflow) while you type.
export const nvimHeight = (rows: number) => Math.max(1, rows - PROMPT_MIN_ROWS - FOOTER_ROWS - 1);

export const dialogWidth = (cols: number) => Math.max(1, Math.min(100, cols - 4) - 4); // inside the box

// Draws the dialog in a box centered over lines. Returns where its cursor ends up, if it has one.
const float = (
  lines: string[],
  dialog: readonly string[],
  cols: number,
  rows: number,
): Cursor | undefined => {
  const inner = dialogWidth(cols),
    width = inner + 4;
  const left = Math.max(0, Math.floor((cols - width) / 2));
  // A dialog too tall for the screen scrolls to keep its cursor in view.
  const room = Math.max(1, rows - 2);
  const at = dialog.findIndex((line) => line.includes(CURSOR_MARKER));
  const from = Math.max(0, Math.min(at - room + 1, dialog.length - room));
  const shown = dialog.slice(from, from + room);
  const box = [
    `╭${"─".repeat(width - 2)}╮`,
    ...shown.map(
      (row) =>
        // oxlint-disable-next-line no-control-regex -- strips pi's cursor marker
        `│ ${truncateToWidth(row.replace(/\x1b_pi:.*?\x07/g, ""), inner, "", true)}\x1b[0m │`,
    ),
    `╰${"─".repeat(width - 2)}╯`,
  ];
  const top = Math.max(0, Math.floor((rows - box.length) / 2));
  box.slice(0, rows).forEach((row, i) => {
    const under = lines[top + i] ?? "";
    const before = sliceByColumn(under, 0, left, true);
    const after = sliceByColumn(under, left + width, Math.max(0, cols - left - width), true);
    const gap = cols - left - width - visibleWidth(after);
    lines[top + i] =
      before +
      "\x1b[0m" +
      " ".repeat(left - visibleWidth(before)) +
      row +
      "\x1b[0m" +
      (after ? " ".repeat(Math.max(0, gap)) + after : "");
  });
  if (at < 0) return;
  const col = left + 2 + visibleWidth(dialog[at].slice(0, dialog[at].indexOf(CURSOR_MARKER)));
  return { row: top + 1 + at - from, col, shape: 6, visible: true };
};

// The prompt at its smallest, around the cursor, so it covers nothing while you are in nvim.
const collapse = (prompt: readonly string[]) => {
  const text = prompt.slice(1, -1),
    shown = PROMPT_MIN_ROWS - 2;
  const at = text.findIndex((line) => line.includes(CURSOR_MARKER));
  const from = Math.max(0, Math.min(at, text.length - shown));
  const more = ` +${text.length - shown} more lines`;
  // The bottom border keeps its color: only its end makes way for the hint.
  const border = prompt.at(-1)!.replace(new RegExp(`─{${more.length}}(?!.*─)`), more);
  return [prompt[0], ...text.slice(from, from + shown), border];
};

export const render = (v: View, cols: number, rows: number): Frame => {
  const height = nvimHeight(rows);
  // The grid lags a resize by one round trip, so it may briefly have the wrong size.
  const lines = Array.from({ length: height }, (_, i) => v.screen.rows[i] ?? "");

  const status = ` ${v.focus === "prompt" ? "PROMPT" : "NVIM"}  ${v.running ? "● working" : "○ idle"}  ${v.notice}`;
  const bottom = ["\x1b[2m" + truncateToWidth(status, cols, "")];

  let cursor = v.screen.cursor;
  const prompt =
    v.focus === "nvim" && v.prompt.length > PROMPT_MIN_ROWS ? collapse(v.prompt) : [...v.prompt];
  while (prompt.length < PROMPT_MIN_ROWS) prompt.splice(-1, 0, "");
  const footer = v.footer.slice(0, FOOTER_ROWS);
  const top = Math.max(0, rows - 1 - prompt.length - footer.length); // of the status line
  for (const line of prompt) {
    const at = line.indexOf(CURSOR_MARKER);
    if (at >= 0 && v.focus === "prompt")
      cursor = {
        row: top + bottom.length,
        col: visibleWidth(line.slice(0, at)),
        shape: 6,
        visible: true,
      };
    // The real cursor replaces the editor's.
    // oxlint-disable-next-line no-control-regex -- strips pi's cursor marker
    bottom.push(line.replace(/\x1b_pi:.*?\x07/g, ""));
  }
  bottom.push(...footer);
  lines.splice(top, bottom.length, ...bottom);
  if (v.dialog) cursor = float(lines, v.dialog, cols, rows) ?? { ...cursor, visible: false };
  // Scrolls stop short of what covers nvim, so that stays put. A dialog is in the way of all of them.
  const scrolls = v.dialog
    ? []
    : v.scrolls?.map((s) => ({ ...s, bottom: Math.min(s.bottom, top) }));
  return {
    scrolls,
    lines: lines.slice(0, rows),
    cursor: { ...cursor, row: Math.min(cursor.row, rows - 1), col: Math.min(cursor.col, cols - 1) },
  };
};

/** Turns frames into terminal output, writing only the lines that changed. */
export class Painter {
  private painted: (string | undefined)[] = []; // undefined: not known

  /** Makes the next frame write every line. */
  reset() {
    this.painted = [];
  }

  paint({ lines, cursor, scrolls = [] }: Frame): string {
    let out = "\x1b[?2026h\x1b[?25l";
    for (const s of scrolls) out += this.scroll(s);
    lines.forEach((l, i) => {
      if (l !== this.painted[i]) out += `\x1b[${i + 1};1H\x1b[0m${l}\x1b[0m\x1b[K`;
    });
    this.painted = [...lines];
    return `${out}\x1b[${cursor.row + 1};${cursor.col + 1}H\x1b[${cursor.shape} q${cursor.visible ? "\x1b[?25h" : ""}\x1b[?2026l`;
  }

  // Has the terminal move rows it already shows. paint() then writes whatever still differs.
  private scroll({ top, bottom, n }: Scroll): string {
    const height = bottom - top;
    // A scroll region is at least two rows. After a reset there is nothing worth moving.
    if (height < 2 || Math.abs(n) >= height || bottom > this.painted.length) return "";
    const rows = this.painted.slice(top, bottom);
    const blank = Array<undefined>(Math.abs(n)).fill(undefined);
    const moved = n > 0 ? [...rows.slice(n), ...blank] : [...blank, ...rows.slice(0, n)];
    this.painted.splice(top, height, ...moved);
    // Set the region, scroll it, and give the whole screen back.
    return `\x1b[0m\x1b[${top + 1};${bottom}r\x1b[${Math.abs(n)}${n > 0 ? "S" : "T"}\x1b[r`;
  }
}
