// Records why pi-nvim-transcript stopped, if PI_NVIM_TRANSCRIPT_DEBUG is set. Writes synchronously and never through console, which neovim replaces.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import * as Cause from "effect/Cause";
import * as Logger from "effect/Logger";

export const LOG_FILE = join(getAgentDir(), "pi-nvim-transcript.log");

const enabled = !!process.env.PI_NVIM_TRANSCRIPT_DEBUG;

// Ends a crash report.
export const logHint = enabled
  ? `Logged in ${LOG_FILE}`
  : "Set PI_NVIM_TRANSCRIPT_DEBUG=1 to write a log";

export const log = (...parts: unknown[]) => {
  if (!enabled) return;
  const text = parts
    .map((p) => (typeof p === "string" ? p : inspect(p, { breakLength: Infinity })))
    .join(" ");
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} [${process.pid}] ${text}\n`, {
      mode: 0o600,
    });
  } catch {} // logging must not take the app down
};

// Effect's default logger writes to the console, which neovim replaces.
export const logLayer = Logger.layer([
  Logger.make(({ logLevel, message, cause }) =>
    log(logLevel, message, ...(cause.reasons.length ? [Cause.pretty(cause)] : [])),
  ),
]);
