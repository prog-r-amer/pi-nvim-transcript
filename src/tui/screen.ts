// What is on screen and who gets the keys: the draw loop, focus and the dialog stack.
//
// Keys and nvim's redraws are handled synchronously, with no fibers in between: this keeps the order of
// keys and adds no latency. Only streamed text goes through the two loops, one frame per 16 ms.
import { inspect } from "node:util";
import { getSelectListTheme } from "@earendil-works/pi-coding-agent";
import { Editor, getKeybindings, parseKey, type TUI } from "@earendil-works/pi-tui";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { type Dialog, Dialogs } from "./dialogs.ts";
import { KEYS, toNvim } from "../nvim/keys.ts";
import type { Nvim, NvimEvents } from "../nvim/client.ts";
import type { PiSession } from "../pi/session.ts";
import { size, type Terminal } from "./terminal.ts";
import { theme } from "./theme.ts";
import { Transcript } from "../nvim/transcript.ts";
import { NvimScreen } from "../nvim/grid.ts";
import { dialogWidth, nvimHeight, Painter, render, type View } from "./render.ts";

const make = Effect.gen(function* () {
  // One pending item each: however much changes, there is one frame and one sync to do.
  const frames = yield* Queue.sliding<void>(1);
  const syncs = yield* Queue.sliding<void>(1);
  const quitted = Deferred.makeUnsafe<number>();

  let terminal: Terminal["Service"] | undefined; // set once we are in it, and can draw
  let session: PiSession["Service"] | undefined;
  let nvim: Nvim["Service"] | undefined;
  const nvimScreen = new NvimScreen();
  // nvim has focus until it is ready, so you can answer anything your config asks during startup.
  const state: Pick<View, "focus" | "running" | "notice"> = {
    focus: "nvim",
    running: false,
    notice: "",
  };

  const changed = () => {
    Queue.offerUnsafe(frames, undefined);
    Queue.offerUnsafe(syncs, undefined);
  };
  const transcript = new Transcript(changed);

  // All that the editor and pi's dialogs use of pi's TUI.
  const tui = {
    requestRender: () => draw(),
    terminal: {
      get rows() {
        return size().rows;
      },
    },
  } as unknown as TUI;
  const editor = new Editor(
    tui,
    { borderColor: (s) => s, selectList: getSelectListTheme() },
    { paddingX: 1 },
  );
  editor.focused = true; // always mark the cursor; render() decides whether to use it

  const dialogs = new Dialogs();
  const statuses = new Map<string, string>(); // set by extensions

  let nvimSize = "";
  const fitNvim = (cols: number, rows: number) => {
    const height = nvimHeight(rows),
      sizeKey = `${cols}x${height}`;
    if (sizeKey === nvimSize || !nvim) return;
    nvimSize = sizeKey;
    nvim.resize(cols, height);
  };

  const renderPrompt = (cols: number) => {
    // Like pi, the border shows the thinking level. It dims while nvim has focus.
    editor.borderColor =
      state.focus === "prompt"
        ? theme().getThinkingBorderColor(session!.thinkingLevel())
        : (s) => theme().fg("borderMuted", s);
    return editor.render(cols);
  };

  const painter = new Painter();
  const draw = () => {
    if (!terminal || !session) return;
    const { cols, rows } = size();
    const prompt = renderPrompt(cols);
    fitNvim(cols, rows);
    const notice = [...statuses.values(), state.notice].join("  ").replace(/\s*\n\s*/g, " ");
    const frame = render(
      {
        ...state,
        screen: nvimScreen,
        scrolls: nvimScreen.takeScrolls(),
        notice,
        prompt,
        footer: session.footer(cols),
        dialog: dialogs.top?.render(dialogWidth(cols)),
      },
      cols,
      rows,
    );
    terminal.write(painter.paint(frame));
  };

  const focus = (on: View["focus"]) => {
    state.focus = on;
    draw();
  };
  const quit = (code = 0) => void Deferred.doneUnsafe(quitted, Effect.succeed(code));

  let lastIdleCtrlC = 0;
  const abort = async () => {
    if (!state.running) {
      if (Date.now() - lastIdleCtrlC < 1000) return quit();
      lastIdleCtrlC = Date.now();
      state.notice = "Ctrl+C again quits";
      if (state.focus === "prompt") editor.setText("");
      else nvim?.input("<C-c>"); // still cancels a selection or half-typed command
      return draw();
    }
    const queued = await session!.interrupt();
    if (queued.length)
      editor.setText([...queued, editor.getExpandedText()].filter(Boolean).join("\n\n"));
    draw();
  };

  const key = (data: string) => {
    const open = dialogs.top;
    if (open) {
      open.handleInput?.(data);
      return draw();
    }
    const name = parseKey(data);
    if (name === KEYS.abort) return void abort();
    if (name === KEYS.switchSide) {
      // The completion list closes with the prompt. Escape is how the editor is told.
      if (editor.isShowingAutocomplete()) editor.handleInput("\x1b");
      return focus(state.focus === "nvim" ? "prompt" : "nvim");
    }
    if (state.focus === "nvim") return nvim?.input(toNvim(data, name));
    // While completing, Escape only closes the list.
    if (name === KEYS.leavePrompt && !editor.isShowingAutocomplete()) return focus("nvim");
    // Pi's key, or yours from keybindings.json.
    if (getKeybindings().matches(data, "app.thinking.cycle")) {
      const level = session?.cycleThinkingLevel();
      state.notice = level ? `Thinking level: ${level}` : "Current model does not support thinking";
      return draw();
    }
    editor.handleInput(data);
    draw();
  };
  const paste = (text: string) => {
    const open = dialogs.top;
    if (!open && state.focus === "nvim") return nvim?.paste(text);
    (open ?? editor).handleInput?.(`\x1b[200~${text}\x1b[201~`);
    draw();
  };
  const resize = () => {
    painter.reset();
    draw();
  };

  let nvimReady = false; // nvim has a transcript buffer to write to
  const nvimEvents: NvimEvents = {
    redraw(...events) {
      if (nvimScreen.apply(events)) draw();
    },
    ready() {
      nvimReady = true;
      focus("prompt");
      Queue.offerUnsafe(syncs, undefined);
    },
    focus_prompt: () => focus("prompt"),
    copy(sequence) {
      terminal?.write(sequence);
    },
  };

  // Runs `step` at most once per 16 ms, for as long as there is something new.
  const coalesced = <E>(queue: Queue.Queue<void>, step: Effect.Effect<void, E>) =>
    Queue.take(queue).pipe(
      Effect.andThen(Effect.sleep("16 millis")),
      Effect.andThen(Queue.poll(queue)),
      Effect.andThen(step),
      Effect.forever,
    );

  const syncFailed = (e: { message: string }) =>
    Effect.sync(() => {
      state.notice = `nvim: ${e.message}`;
      Queue.offerUnsafe(frames, undefined);
    });
  /** Sends nvim what is new in the transcript. */
  const sync = (to: Nvim["Service"]) =>
    Effect.suspend(() => {
      const update = nvimReady ? transcript.take() : undefined;
      if (!update) return Effect.void;
      // Can wait a while: nvim holds API calls during a half-typed "r", "f", etc.
      return to.update(update).pipe(Effect.catch(syncFailed));
    });

  return {
    transcript,
    editor,
    tui,
    nvimEvents,
    quitted: Deferred.await(quitted),
    quit,
    crash: (cause: Cause.Cause<never>) =>
      void Deferred.doneUnsafe(quitted, Effect.failCause(cause)),
    attached: () => !!terminal,
    changed,
    draw,

    /** Takes over the terminal: from here on it gets the keys and is drawn to. */
    attach: (to: Terminal["Service"], pi: PiSession["Service"]) =>
      Effect.gen(function* () {
        session = pi;
        editor.onSubmit = (text) => void pi.submit(text);
        yield* to.listen({ key, paste, resize });
        yield* Effect.acquireRelease(
          Effect.sync(() => void (terminal = to)),
          () => Effect.sync(() => void (terminal = undefined)),
        );
      }),
    drawLoop: coalesced(frames, Effect.sync(draw)),
    /** Sends the transcript to nvim. Its own loop, so a blocked nvim call never stops drawing. */
    syncLoop: (to: Nvim["Service"]) =>
      Effect.suspend(() => {
        nvim = to;
        draw();
        return coalesced(syncs, sync(to));
      }),

    // Following the conversation.
    reset() {
      statuses.clear();
      state.running = false;
      state.notice = "";
      transcript.reset();
    },
    setRunning(running: boolean) {
      state.running = running;
    },
    notice(message: string) {
      state.notice = message;
      draw();
    },
    showNvim() {
      focus("nvim");
      nvim?.toEnd(); // follow the reply
    },

    // Dialogs.
    /** In place of the prompt; nothing brings the prompt back. */
    show(next?: Dialog) {
      dialogs.show(next);
      focus("prompt");
    },
    open(next: Dialog) {
      dialogs.open(next);
      draw();
    },
    close(old: Dialog) {
      dialogs.close(old);
      draw();
    },

    // For extensions.
    setStatus(key: string, text: string | undefined) {
      if (text) statuses.set(key, text);
      else statuses.delete(key);
      changed();
    },
    setEditorText(text: string) {
      editor.setText(text);
      changed();
    },
    pasteToEditor(text: string) {
      editor.handleInput(`\x1b[200~${text}\x1b[201~`);
      changed();
    },
    notify(message: string, type: "info" | "warning" | "error") {
      // Anything longer than the status line, or worth keeping, goes in the transcript.
      if (type === "info" && !message.includes("\n")) state.notice = message;
      else transcript.block(`**${type}:** ${message}`);
      changed();
    },
    extensionError(path: string, error: unknown) {
      transcript.block(
        `**Extension error:** ${path}: ${typeof error === "string" ? error : inspect(error)}`,
      );
    },
  };
});

export class Screen extends Context.Service<Screen, Effect.Success<typeof make>>()(
  "pi-nvim-transcript/Screen",
) {}
export const screenLayer = Layer.effect(Screen, make);
