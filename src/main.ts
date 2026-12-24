#!/usr/bin/env node
// Node owns the terminal, the keyboard, the state and the agent.
import { inspect, parseArgs } from "node:util";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Stop } from "./errors.ts";
import { log, LOG_FILE, logLayer } from "./log.ts";
import { Nvim, nvimLayer } from "./nvim/client.ts";
import { Screen, screenLayer } from "./tui/screen.ts";
import { type Flags, PiSession, sessionLayer } from "./pi/session.ts";
import { leaveTerminal, size, Terminal, terminalLayer } from "./tui/terminal.ts";
import { nvimHeight } from "./tui/render.ts";

const USAGE = "Usage: pi-nvim-transcript [-c | --continue] [-r | --resume [session-id]]";
const parseFlags = Effect.try({
  try: (): Flags => {
    const { values, positionals } = parseArgs({
      options: {
        continue: { type: "boolean", short: "c" },
        resume: { type: "boolean", short: "r" },
      },
      allowPositionals: true,
    });
    if (positionals.length > (values.resume ? 1 : 0))
      throw new Error(`Unexpected argument: ${positionals.at(-1)}`);
    if (values.continue && values.resume) throw new Error("Use either --continue or --resume");
    return {
      continue: values.continue ?? false,
      resume: values.resume ?? false,
      id: positionals[0],
    };
  },
  catch: (e) => new Stop({ message: `${(e as Error).message}\n${USAGE}`, code: 1 }),
});

// Runs until nvim exits.
const runNvim = Effect.gen(function* () {
  const screen = yield* Screen;
  const nvim = yield* Nvim;
  // The pause lets the last of nvim's stderr arrive.
  const exited = nvim.exited.pipe(Effect.andThen(Effect.sleep("100 millis")), Effect.as(0));
  return yield* Effect.raceFirst(exited, screen.syncLoop(nvim));
});

const connect = Effect.gen(function* () {
  const screen = yield* Screen;
  yield* screen.attach(yield* Terminal, yield* PiSession);
  const { cols, rows } = size();
  const args = process.env.PI_NVIM_TRANSCRIPT_CLEAN ? ["--clean"] : [];
  // Keys are already handled while nvim starts, so you can quit if it hangs.
  return yield* Effect.raceFirst(
    screen.drawLoop,
    runNvim.pipe(Effect.provide(nvimLayer(screen.nvimEvents, cols, nvimHeight(rows), args))),
  );
}).pipe(Effect.scoped);

// The outermost layer is built first and released last: session, terminal, nvim.
const app = (flags: Flags) =>
  connect.pipe(Effect.provide(terminalLayer), Effect.provide(sessionLayer(flags)));

const main = Effect.gen(function* () {
  const flags = yield* parseFlags;
  if (!process.stdin.isTTY)
    return yield* new Stop({
      message: "pi-nvim-transcript needs an interactive terminal",
      code: 1,
    });
  const screen = yield* Screen;
  // runMain only takes care of SIGINT and SIGTERM.
  process.on("SIGHUP", () => {
    log("SIGHUP");
    screen.quit(129);
  });
  // Quitting interrupts the app, which releases everything it holds.
  return yield* Effect.raceFirst(screen.quitted, app(flags));
}).pipe(Effect.provide(screenLayer), Effect.provide(logLayer));

// Errors thrown from callbacks, and unhandled rejections, do not reach Effect.
process.on("uncaughtException", (e, origin) => {
  log(origin, inspect(e));
  leaveTerminal();
  process.stderr.write(`${inspect(e)}\nLogged in ${LOG_FILE}\n`);
  process.exit(1);
});
// The stack shows who called process.exit().
process.on("exit", (code) => log("exit", code, new Error().stack));
let interrupted: NodeJS.Signals | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    log(signal);
    interrupted = signal;
  });

NodeRuntime.runMain(main, {
  disableErrorReporting: true,
  // Always exits: stdin or pi's handles could keep the process alive.
  teardown(exit) {
    if (Exit.isSuccess(exit)) process.exit(Number(exit.value));
    if (Cause.hasInterruptsOnly(exit.cause)) process.exit(interrupted === "SIGINT" ? 130 : 0);
    const error = Cause.squash(exit.cause);
    if (error instanceof Stop) {
      (error.code ? process.stderr : process.stdout).write(`${error.message}\n`);
      process.exit(error.code);
    }
    const report = Cause.pretty(exit.cause);
    log("fatal", report);
    process.stderr.write(`${report}\nLogged in ${LOG_FILE}\n`);
    process.exit(1);
  },
});
