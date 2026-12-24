import type { Theme } from "@earendil-works/pi-coding-agent";

// Pi's current theme. It is not exported, so read the global pi keeps it in.
export const theme = () =>
  (globalThis as any)[Symbol.for("@earendil-works/pi-coding-agent:theme")] as Theme;
