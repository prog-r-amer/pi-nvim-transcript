// The real terminal: raw mode, the alternate screen, keys and resizes.
import { StdinBuffer } from "@earendil-works/pi-tui";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

export const size = () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 });

let entered = false;
const enterTerminal = () => {
  entered = true;
  process.stdin.setRawMode(true);
  process.stdout.write("\x1b[?1049h\x1b[?2004h"); // alternate screen, bracketed paste
};
/** Synchronous and safe to repeat, so crash handlers can call it too. */
export const leaveTerminal = () => {
  if (!entered) return;
  entered = false;
  process.stdout.write("\x1b[?2004l\x1b[0 q\x1b[?25h\x1b[?1049l");
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
};

export type TerminalEvents = {
  key(data: string): void;
  paste(text: string): void;
  resize(): void;
};

export class Terminal extends Context.Service<
  Terminal,
  {
    write(text: string): void;
    listen(on: TerminalEvents): Effect.Effect<void, never, Scope.Scope>;
  }
>()("pi-nvim-transcript/Terminal") {}

export const terminalLayer = Layer.effect(
  Terminal,
  Effect.acquireRelease(Effect.sync(enterTerminal), () => Effect.sync(leaveTerminal)).pipe(
    Effect.as({
      write: (text: string) => void process.stdout.write(text),
      listen: (on: TerminalEvents) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const keys = new StdinBuffer(); // splits chunks into whole keys
            keys.on("data", on.key);
            keys.on("paste", on.paste);
            const data = (d: Buffer) => keys.process(d);
            process.stdin.on("data", data);
            process.stdin.resume(); // the session picker leaves it paused
            process.stdout.on("resize", on.resize);
            return () => {
              process.stdin.off("data", data);
              process.stdin.pause();
              process.stdout.off("resize", on.resize);
              keys.destroy();
            };
          }),
          (stop) => Effect.sync(stop),
        ).pipe(Effect.asVoid),
    }),
  ),
);
