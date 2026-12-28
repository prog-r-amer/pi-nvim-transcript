// /thinking, with pi's own selector.
import { ThinkingSelectorComponent } from "@earendil-works/pi-coding-agent";
import type { ModelContext } from "./model.ts";

type Level = ModelContext["session"]["thinkingLevel"];

// A level that the model has is taken as is. Without one, you pick.
export const chooseThinkingLevel = (ctx: ModelContext, search: string) => {
  const { session, settings } = ctx;
  const use = (level: Level, persist: boolean) => {
    ctx.show();
    try {
      session.setThinkingLevel(level, { persist });
      ctx.notify(persist ? `Default thinking level: ${level}` : `Thinking level: ${level}`);
    } catch (e) {
      ctx.notify((e as Error).message);
    }
  };
  const levels = session.getAvailableThinkingLevels();
  if (search) {
    const level = levels.find((l) => l === search.toLowerCase());
    if (level) return use(level, false);
    return ctx.notify(
      `Unknown thinking level "${search}". Available levels: ${levels.join(", ")}.`,
    );
  }
  ctx.show(
    new ThinkingSelectorComponent(
      session.thinkingLevel,
      levels,
      (level) => use(level, false),
      () => ctx.show(),
      (level) => use(level, true),
      // Pi's default, when none is saved.
      settings.getDefaultThinkingLevel() ?? "medium",
    ),
  );
};
