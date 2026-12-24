// The whole transcript is one nvim buffer. This is its text, and where messages and tool calls are in it.
import { stripVTControlCharacters } from "node:util";

export type Role = "user" | "assistant";
export type Content = string | { type: string; text?: string }[];
/** What nvim has not seen yet: its lines from `from` on are replaced, the rest is sent whole. */
export type Update = [
  from: number,
  lines: string[],
  starts: number[],
  roles: Role[],
  folds: number[][],
];

const plain = (c: Content) =>
  typeof c === "string" ? c : c.map((b) => (b.type === "text" ? b.text : "[image]")).join("\n");

// A code block, so markdown leaves the text alone. Long output is cut off.
const fenced = (text: string) => {
  const all = stripVTControlCharacters(text).replaceAll("\r", "").trimEnd().split("\n");
  const shown = all.length > 500 ? [...all.slice(0, 500), `… ${all.length - 500} more lines`] : all;
  const fence = "~".repeat(
    shown.reduce((n, l) => Math.max(n, /^\s*(~*)/.exec(l)![1].length + 1), 3),
  );
  return [fence, ...shown, fence];
};

export class Transcript {
  readonly lines = [""];
  readonly starts: number[] = []; // 1-based first line of each message
  readonly roles: Role[] = [];
  readonly tools: { id: string; first: number; last: number }[] = []; // each one is a fold in nvim
  private dirty = Infinity; // first line nvim has not seen yet
  private quoting = false; // the reasoning block has begun
  private held = ""; // whitespace that ends the reasoning so far
  private readonly changed: () => void;

  constructor(changed: () => void = () => {}) {
    this.changed = changed;
  }

  /** Empties it, for a new session. */
  reset() {
    this.lines.splice(0, Infinity, "");
    this.starts.length = this.roles.length = this.tools.length = 0;
    this.touch(0);
    this.changed();
  }

  take(): Update | undefined {
    if (this.dirty === Infinity) return;
    const from = this.dirty;
    this.dirty = Infinity;
    return [
      from,
      this.lines.slice(from),
      this.starts,
      this.roles,
      this.tools.map((t) => [t.first, t.last]),
    ];
  }

  append(text: string) {
    const parts = text.replaceAll("\r", "").split("\n");
    this.touch(this.lines.length - 1);
    this.lines[this.lines.length - 1] += parts[0];
    for (const p of parts.slice(1)) this.lines.push(p);
    this.changed();
  }

  // Pi's output goes into the last message, or a new one after yours.
  block(text: string) {
    if (this.roles.at(-1) !== "assistant") this.open("assistant");
    this.paragraph(text);
  }

  startReasoning() {
    this.quoting = false;
    this.held = "";
  }

  // Reasoning is quoted, to tell it from the reply. Blank lines at either end of it are left out.
  reasoning(delta: string) {
    const all = this.held + delta;
    const text = all.trimEnd();
    this.held = all.slice(text.length);
    if (!text) return;
    const quote = (s: string) => s.replaceAll("\n", "\n> ");
    if (this.quoting) this.append(quote(text));
    else this.block(`> ${quote(text.trimStart())}`);
    this.quoting = true;
  }

  showUser(content: Content) {
    this.open("user");
    this.append(plain(content));
  }

  // Folded, a tool call is its first line. Inside are the arguments, and the result once there is one.
  showTool(id: string, name: string, args: Record<string, unknown>) {
    const values = Object.entries(args ?? {}).map(([k, v]) => {
      const s = typeof v === "string" ? v : JSON.stringify(v);
      return s.includes("\n") ? `${k}:\n${s}` : `${k}: ${s}`;
    });
    const text = [`> ${name} ${JSON.stringify(args).slice(0, 100)}`, ...fenced(values.join("\n"))];
    this.block(text.join("\n"));
    const { lines } = this;
    // nvim also hides virtual lines above a closed fold, so a message cannot start with one.
    if (lines.length - text.length + 1 === this.starts.at(-1)) lines.splice(-text.length, 0, "");
    this.tools.push({ id, first: lines.length - text.length + 1, last: lines.length });
    this.append("\n");
  }

  // Goes inside the call's fold, which by now may have other things after it.
  showResult(id: string, content: Content | undefined, isError: boolean) {
    const tool = this.tools.findLast((t) => t.id === id);
    if (!tool) return;
    const added = [isError ? "error:" : "result:", ...fenced(plain(content ?? []))];
    const end = tool.last;
    this.lines.splice(end, 0, ...added);
    for (let i = 0; i < this.starts.length; i++)
      if (this.starts[i] > end) this.starts[i] += added.length;
    for (const t of this.tools)
      if (t.first > end) {
        t.first += added.length;
        t.last += added.length;
      }
    tool.last += added.length;
    if (isError) this.lines[tool.first - 1] += " ✗";
    this.touch(isError ? tool.first - 1 : end);
    this.changed();
  }

  private touch(line: number) {
    this.dirty = Math.min(this.dirty, line);
  }

  // nvim hides virtual lines next to a closed fold, so a tool call keeps one blank line after it for the border.
  private afterTool() {
    return (this.tools.at(-1)?.last ?? -1) + 1; // that line, 1-based
  }

  // Drops blank lines at the end, keeping it and the last message's first line.
  private trim() {
    const keep = Math.max(this.starts.at(-1) ?? 1, this.afterTool());
    while (this.lines.length > keep && this.lines.at(-1) === "") this.lines.pop();
    this.touch(this.lines.length - 1);
  }

  // Starts a new paragraph.
  private paragraph(text: string) {
    this.trim();
    const gap =
      this.lines.length === this.afterTool() ? "\n" : this.lines.at(-1) === "" ? "" : "\n\n";
    this.append(gap + text);
  }

  // The buffer holds only message text. nvim draws the borders between messages as virtual lines.
  private open(role: Role) {
    // The first message takes the buffer's empty line.
    if (this.starts.length) {
      this.trim();
      this.lines.push("");
    }
    this.starts.push(this.lines.length);
    this.roles.push(role);
    this.touch(this.lines.length - 1);
    this.changed();
  }
}
