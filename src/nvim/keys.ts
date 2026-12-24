// Key names: pi's on one side, nvim's on the other.
export const KEYS = { abort: "ctrl+c", switchSide: "ctrl+s", leavePrompt: "escape" }; // everything else goes to whichever side has focus

const NAMES: Record<string, string> = {
  escape: "Esc",
  enter: "CR",
  return: "CR",
  tab: "Tab",
  space: "Space",
  backspace: "BS",
  delete: "Del",
  insert: "Insert",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
};
const MODS: Record<string, string> = { ctrl: "C-", alt: "M-", shift: "S-", super: "D-" };

/** What to send nvim for a key: `data` is what the terminal sent, `key` pi's name for it. */
export const toNvim = (data: string, key: string | undefined) => {
  if (data === "\n") return "<C-j>";
  if (data === "\x1b\r") return "<M-CR>";
  if (data >= " " && data[0] !== "\x7f") return data.replaceAll("<", "<lt>"); // printable
  if (!key) return "";
  const parts = key.split("+"),
    base = parts.pop()!;
  return `<${parts.map((m) => MODS[m] ?? "").join("")}${NAMES[base.toLowerCase()] ?? base}>`;
};
