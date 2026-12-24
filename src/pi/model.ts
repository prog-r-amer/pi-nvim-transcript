// /model, with pi's own selector.
import {
  type AgentSession,
  ModelSelectorComponent,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import type { Dialog } from "../tui/dialogs.ts";
import { availableModels } from "./commands.ts";

export type ModelContext = {
  session: AgentSession;
  settings: SettingsManager;
  tui: TUI;
  show(dialog?: Dialog): void;
  notify(message: string): void;
};
type Model = NonNullable<AgentSession["model"]>;

// An exact "provider/id", or an ID that only one provider has, is taken as is. Anything else is searched for.
export const chooseModel = async (ctx: ModelContext, search: string) => {
  const { session, settings } = ctx;
  const use = async (model: Model, persist: boolean) => {
    ctx.show();
    try {
      await session.setModel(model, { persist });
      ctx.notify(persist ? `Default model: ${model.provider}/${model.id}` : `Model: ${model.id}`);
    } catch (e) {
      ctx.notify((e as Error).message);
    }
  };
  const term = search.toLowerCase();
  const models = availableModels(session);
  let found = models.filter((m) => `${m.provider}/${m.id}`.toLowerCase() === term);
  if (!found.length) found = models.filter((m) => m.id.toLowerCase() === term);
  if (found.length === 1) return use(found[0], false);

  const provider = settings.getDefaultProvider(),
    id = settings.getDefaultModel();
  ctx.show(
    new ModelSelectorComponent(
      ctx.tui,
      session.model,
      session.modelRuntime,
      session.scopedModels,
      (model) => void use(model, false),
      () => ctx.show(),
      search || undefined,
      (model) => void use(model, true),
      provider && id ? { provider, id } : undefined,
    ),
  );
};
