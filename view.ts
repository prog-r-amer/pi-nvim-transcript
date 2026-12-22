// Drawing: nvim's grid on top, a status line, and the prompt below. No I/O.
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";

type Highlight = Record<string, any>; // as in :help ui-event-hl_attr_define
type Cell = { text: string; hl: number }; // the right half of a wide character is ""
export type Cursor = { row: number; col: number; shape: number; visible: boolean };

const SHAPES: Record<string, number> = { block: 2, horizontal: 4, vertical: 6 }; // DECSCUSR
const blank = (width: number): Cell[] => Array.from({ length: width }, () => ({ text: " ", hl: 0 }));

// Turns nvim's redraw events into rows of terminal output.
export class NvimScreen {
  // What to paint. Only changes on "flush", because the grid can be half-updated in between.
  rows: string[] = [];
  cursor: Cursor = { row: 0, col: 0, shape: 2, visible: true };

  private grid: Cell[][] = [];
  private at = { row: 0, col: 0 };
  private busy = false;
  private modes: Highlight[] = [];
  private shape = 2;
  private rgb = true;
  private highlights = new Map<number, { gui: Highlight; cterm: Highlight }>();
  private groups: Record<string, number> = {};
  private defaults: { gui: Highlight; cterm: Highlight } = { gui: {}, cterm: {} };
  private cache = new Map<number, string>(); // highlight id -> SGR

  // Returns true if there is something new to paint.
  apply(events: any[]) {
    let flushed = false;
    for (const [name, ...calls] of events) {
      if (name === "flush") { this.flush(); flushed = true; }
      else for (const args of calls) this.handlers[name]?.(...args);
    }
    return flushed;
  }

  style(group: string) { return this.sgr(this.groups[group] ?? 0); }

  private handlers: Record<string, (...args: any[]) => void> = {
    grid_resize: (_g, width, height) => {
      this.grid = Array.from({ length: height }, (_, y) => {
        const old = this.grid[y] ?? [];
        return blank(width).map((c, x) => old[x] ?? c);
      });
    },
    grid_clear: () => { this.grid = this.grid.map((r) => blank(r.length)); },
    grid_cursor_goto: (_g, row, col) => { this.at = { row, col }; },
    grid_line: (_g, row, col, cells) => {
      let hl = 0; // cells without one repeat the previous
      for (const [text, id, repeat = 1] of cells) {
        hl = id ?? hl;
        for (let i = 0; i < repeat; i++) this.grid[row][col++] = { text, hl };
      }
    },
    grid_scroll: (_g, top, bottom, left, right, n) => {
      const from = this.grid.map((r) => [...r]);
      for (let y = top; y < bottom; y++) {
        if (y + n < top || y + n >= bottom) continue; // nvim redraws these itself
        for (let x = left; x < right; x++) this.grid[y][x] = from[y + n][x];
      }
    },
    default_colors_set: (fg, bg, sp, ctermFg, ctermBg) => {
      // The cterm ones count from 1, with 0 for unset.
      this.defaults = {
        gui: { foreground: fg, background: bg, special: sp },
        cterm: { foreground: ctermFg - 1, background: ctermBg - 1 },
      };
      this.cache.clear();
    },
    hl_attr_define: (id, gui, cterm) => { this.highlights.set(id, { gui, cterm }); this.cache.delete(id); },
    hl_group_set: (name, id) => { this.groups[name] = id; },
    option_set: (name, value) => { if (name === "termguicolors") { this.rgb = value; this.cache.clear(); } },
    mode_info_set: (_enabled, modes) => { this.modes = modes; },
    mode_change: (_name, i) => { this.shape = SHAPES[this.modes[i]?.cursor_shape] ?? 2; },
    busy_start: () => { this.busy = true; },
    busy_stop: () => { this.busy = false; },
  };

  private flush() {
    this.cursor = { ...this.at, shape: this.shape, visible: !this.busy };
    this.rows = this.grid.map((row) => {
      let out = "", last = -1;
      for (const { text, hl } of row) {
        if (hl !== last) { out += this.sgr(hl); last = hl; }
        out += text;
      }
      return out;
    });
  }

  private sgr(id: number) {
    let s = this.cache.get(id);
    if (s !== undefined) return s;
    const kind = this.rgb ? "gui" : "cterm";
    const h = this.highlights.get(id)?.[kind] ?? {}, d = this.defaults[kind];
    const codes = ["0"];
    if (h.bold) codes.push("1");
    if (h.italic) codes.push("3");
    if (h.underline || h.undercurl || h.underdouble || h.underdotted || h.underdashed) codes.push("4");
    if (h.reverse) codes.push("7");
    if (h.strikethrough) codes.push("9");
    for (const [base, n] of [[38, h.foreground ?? d.foreground], [48, h.background ?? d.background]]) {
      if (n == null || n < 0) continue; // the terminal's default
      codes.push(this.rgb ? `${base};2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}` : `${base};5;${n}`);
    }
    this.cache.set(id, s = `\x1b[${codes.join(";")}m`);
    return s;
  }
}

export type Frame = { lines: string[]; cursor: Cursor };
export type View = {
  screen: NvimScreen;
  prompt: readonly string[]; // editor rows, with CURSOR_MARKER in one of them
  focus: "prompt" | "nvim";
  running: boolean;
  notice: string;
};

export const nvimHeight = (promptRows: number, rows: number) => Math.max(1, rows - promptRows - 1);

export function render(v: View, cols: number, rows: number): Frame {
  const height = nvimHeight(v.prompt.length, rows);
  // The grid lags a resize by one round trip, so it may briefly have the wrong size.
  const lines = Array.from({ length: height }, (_, i) => v.screen.rows[i] ?? "");

  const status = ` ${v.focus === "prompt" ? "PROMPT" : "NVIM"}  ${v.running ? "● working" : "○ idle"}  ${v.notice}`;
  lines.push(v.screen.style("StatusLine") + [...status].slice(0, cols).join("").padEnd(cols));

  let cursor = v.screen.cursor;
  v.prompt.forEach((line, i) => {
    const at = line.indexOf(CURSOR_MARKER);
    if (at >= 0 && v.focus === "prompt")
      cursor = { row: lines.length, col: 2 + visibleWidth(line.slice(0, at)), shape: 6, visible: true };
    lines.push((i ? "  " : "› ") + line.replace(/\x1b_pi:.*?\x07/g, "")); // the real cursor replaces the editor's
  });
  return {
    lines: lines.slice(0, rows),
    cursor: { ...cursor, row: Math.min(cursor.row, rows - 1), col: Math.min(cursor.col, cols - 1) },
  };
}
