// The nvim side: a real nvim that draws the transcript into a grid we receive over RPC (see grid.ts).
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { attach } from "neovim";
import { NvimError } from "../errors.ts";
import { log } from "../log.ts";
import type { Update } from "./transcript.ts";

export type NvimEvents = {
  redraw(...events: any[]): void; // :help ui-events
  ready(): void; // your config has loaded and the transcript is on screen
  focus_prompt(): void;
  copy(sequence: string): void; // OSC 52, from nvim's clipboard
};

// input, paste, toEnd and resize are plain calls: they are on the input path, which runs no fibers.
export class Nvim extends Context.Service<
  Nvim,
  {
    input(keys: string): void;
    paste(text: string): void;
    toEnd(): void;
    resize(cols: number, rows: number): void;
    update(update: Update): Effect.Effect<void, NvimError>;
    readonly exited: Effect.Effect<void>;
  }
>()("pi-nvim-transcript/Nvim") {}

const TRANSCRIPT = "pi-nvim-transcript://transcript";
const SETUP = readFileSync(new URL("nvim.lua", import.meta.url), "utf8");

const make = (on: NvimEvents, cols: number, rows: number, nvimArgs: string[]) =>
  Effect.gen(function* () {
    // nvim cannot see the terminal, so tell it what its own TUI would have detected.
    const truecolor = /truecolor|24bit/i.test(process.env.COLORTERM ?? "");
    // g:pi_nvim_transcript is set before your config loads, so it can tell it is running here.
    const args = [
      "--embed",
      "-n",
      "--cmd",
      "let g:pi_nvim_transcript = 1",
      "--cmd",
      `set ${truecolor ? "" : "no"}termguicolors`,
      ...nvimArgs,
      TRANSCRIPT,
    ];
    const exited = Deferred.makeUnsafe<void>();
    const proc = yield* Effect.acquireRelease(
      Effect.callback<ChildProcess, NvimError>((resume) => {
        const p = spawn("nvim", args, { stdio: ["pipe", "pipe", "pipe"] });
        p.stderr.on("data", (d) => log("nvim stderr:", String(d).trimEnd()));
        p.once("spawn", () => resume(Effect.succeed(p)));
        p.once("error", (cause) => resume(Effect.fail(new NvimError({ cause }))));
        p.once("exit", (code, signal) => {
          log("nvim exit", code, signal);
          Deferred.doneUnsafe(exited, Effect.void);
        });
      }),
      (p) => Effect.sync(() => p.kill()),
    );

    const quiet = () => {};
    const report = (...args: unknown[]) => log("neovim client:", ...args);
    const logger: any = {
      info: quiet,
      warn: report,
      error: report,
      debug: quiet,
      verbose: quiet,
      silly: quiet,
    };
    const nvim = attach({ proc, options: { logger } });
    nvim.on("notification", (method: string, args: any[]) => (on as any)[method]?.(...args));
    const call = <A>(request: () => Promise<A>) =>
      Effect.tryPromise({ try: request, catch: (cause) => new NvimError({ cause }) });
    // --embed waits for a UI before loading your config, so this is in place before VimEnter.
    const setup = call(async () => {
      await nvim.lua(SETUP, [await nvim.channelId, TRANSCRIPT]);
      // ext_termcolors: report unset default colors as unset, so the terminal's own background shows.
      await nvim.uiAttach(cols, rows, {
        ext_linegrid: true,
        ext_termcolors: true,
        rgb: true,
      } as any);
    });
    // Requests to an nvim that has died may never settle.
    yield* Effect.raceFirst(setup, Deferred.await(exited));

    return Nvim.of({
      input: (keys) => void nvim.input(keys),
      paste: (text) => void nvim.request("nvim_paste", [text, true, -1]),
      toEnd: () => void nvim.lua("pi_nvim_transcript_end()", []).catch(() => {}),
      resize: (cols, rows) => void nvim.uiTryResize(cols, rows).catch(() => {}),
      update: (update) =>
        call(() => nvim.lua("pi_nvim_transcript_update(...)", update)).pipe(Effect.asVoid),
      exited: Deferred.await(exited),
    });
  });

export const nvimLayer = (on: NvimEvents, cols: number, rows: number, args: string[] = []) =>
  Layer.effect(Nvim, make(on, cols, rows, args));
