// Dialogs float over the screen. The one on top gets all the keys. Drawing is up to the caller.
import type { Component } from "@earendil-works/pi-tui";

export type Dialog = Component & { focused?: boolean; dispose?(): void };

export class Dialogs {
  private base: Dialog | undefined; // /login
  private readonly stack: Dialog[] = []; // from extensions

  get top(): Dialog | undefined {
    return this.stack.at(-1) ?? this.base;
  }

  /** Replaces the dialog under the extensions' ones; none closes it. */
  show(next?: Dialog) {
    if (this.base !== next) this.base?.dispose?.();
    this.base = next;
    if (next) focusOn(next);
  }

  // The last one opened is on top.
  open(next: Dialog) {
    focusOn(next);
    this.stack.push(next);
  }

  close(old: Dialog) {
    const i = this.stack.indexOf(old);
    if (i >= 0) this.stack.splice(i, 1);
    old.dispose?.();
  }
}

// Only some components can be focused.
const focusOn = (dialog: Dialog) => {
  if ("focused" in dialog) dialog.focused = true;
};
