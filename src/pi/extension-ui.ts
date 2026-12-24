// What extensions get as ctx.ui: their dialogs, notifications and status texts.
import {
  ExtensionInputComponent,
  ExtensionSelectorComponent,
  type ExtensionUIContext,
  type ExtensionUIDialogOptions,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, type TUI } from "@earendil-works/pi-tui";
import * as Effect from "effect/Effect";
import { aborted } from "../abort.ts";
import type { Dialog } from "../tui/dialogs.ts";

export type UIHost = {
  tui: TUI;
  theme(): Theme;
  attached(): boolean; // false until the terminal can show a dialog
  open(dialog: Dialog): void; // the last one opened gets the keys
  close(dialog: Dialog): void;
  notify(message: string, type: "info" | "warning" | "error"): void;
  setStatus(key: string, text: string | undefined): void;
  getEditorText(): string;
  setEditorText(text: string): void;
  pasteToEditor(text: string): void;
};

export const createUIContext = (host: UIHost): ExtensionUIContext => {
  // Resolves to what is passed to done(), or to undefined when the signal aborts or time runs out.
  const show = <T>(
    create: (done: (value: T) => void) => Dialog | Promise<Dialog>,
    { signal, timeout }: ExtensionUIDialogOptions = {},
  ): Promise<T> => {
    const cancelled = undefined as T;
    if (!host.attached() || signal?.aborted) return Promise.resolve(cancelled);
    // Shows the dialog until done() is called, or until interrupted.
    let answer: Effect.Effect<T, unknown> = Effect.suspend(() => {
      let dialog: Dialog | undefined,
        closed = false;
      return Effect.callback<T, unknown>((resume) => {
        Promise.resolve()
          .then(() => create((value) => resume(Effect.succeed(value))))
          .then((created) => {
            // It can be answered or cancelled before there is anything to show.
            if (closed) return created.dispose?.();
            host.open((dialog = created));
          })
          .catch((e) => resume(Effect.fail(e)));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            closed = true;
            if (dialog) host.close(dialog);
          }),
        ),
      );
    });
    if (signal) answer = Effect.raceFirst(answer, aborted(signal).pipe(Effect.as(cancelled)));
    if (timeout)
      answer = Effect.timeoutOrElse(answer, {
        duration: timeout,
        orElse: () => Effect.succeed(cancelled),
      });
    return Effect.runPromise(answer);
  };
  const select = (title: string, options: string[], opts?: ExtensionUIDialogOptions) =>
    show<string | undefined>(
      (done) =>
        new ExtensionSelectorComponent(title, options, done, () => done(undefined), {
          tui: host.tui,
        }),
      opts,
    );

  const ui: Partial<ExtensionUIContext> = {
    select,
    confirm: async (title, message, opts) =>
      (await select(`${title}\n${message}`, ["Yes", "No"], opts)) === "Yes",
    input: (title, placeholder, opts) =>
      show<string | undefined>(
        (done) =>
          new ExtensionInputComponent(title, placeholder, done, () => done(undefined), {
            tui: host.tui,
          }),
        opts,
      ),
    custom: <T>(factory: Parameters<ExtensionUIContext["custom"]>[0]) =>
      show<T>((done) =>
        factory(host.tui, host.theme(), getKeybindings() as any, done as (value: unknown) => void),
      ),
    notify: (message, type = "info") => host.notify(message, type),
    setStatus: (key, text) => host.setStatus(key, text),
    getEditorText: () => host.getEditorText(),
    setEditorText: (text) => host.setEditorText(text),
    pasteToEditor: (text) => host.pasteToEditor(text),
    // Not supported here.
    editor: async () => undefined,
    onTerminalInput: () => () => {},
    setWorkingMessage() {},
    setWorkingVisible() {},
    setWorkingIndicator() {},
    setHiddenThinkingLabel() {},
    setWidget() {},
    setFooter() {},
    setHeader() {},
    setTitle() {},
    addAutocompleteProvider() {},
    setEditorComponent() {},
    getEditorComponent: () => undefined,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Not supported" }),
    getToolsExpanded: () => false,
    setToolsExpanded() {},
  };
  // Enumerable, because pi copies this object.
  Object.defineProperty(ui, "theme", { get: () => host.theme(), enumerable: true });
  return ui as ExtensionUIContext;
};
