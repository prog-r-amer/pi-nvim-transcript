// Records why pi-nvim stopped. Writes synchronously and never through console, which neovim replaces.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const LOG_FILE = join(getAgentDir(), "pi-nvim.log");

export function log(...parts: unknown[]) {
  const text = parts.map((p) => (typeof p === "string" ? p : inspect(p, { breakLength: Infinity }))).join(" ");
  try { appendFileSync(LOG_FILE, `${new Date().toISOString()} [${process.pid}] ${text}\n`, { mode: 0o600 }); }
  catch {} // logging must not take the app down
}
