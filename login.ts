// /login, built from pi's own dialogs. Follows pi's interactive mode, which does not export its flow.
import {
  type AgentSession, ExtensionSelectorComponent, LoginDialogComponent, ModelSelectorComponent, OAuthSelectorComponent,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

export type Dialog = Component & { focused?: boolean; dispose?(): void };
export type LoginContext = {
  session: AgentSession;
  settings: SettingsManager;
  tui: TUI;
  show(dialog?: Dialog): void; // in place of the prompt; nothing brings the prompt back
  notify(message: string): void;
};
type Runtime = AgentSession["modelRuntime"];
type Interaction = Parameters<Runtime["login"]>[2];
type AuthType = Parameters<Runtime["login"]>[1];

export function login(ctx: LoginContext, search?: string) {
  const runtime = ctx.session.modelRuntime;
  const providers = runtime.getProviders().flatMap((p) => {
    const auth = runtime.getProviderAuthStatus(p.id);
    const status = auth.configured
      ? { kind: "configured" as const, type: runtime.isUsingOAuth(p.id) ? "oauth" as const : "api_key" as const, source: auth.label ?? auth.source }
      : auth.source === "stored" ? { kind: "unresolved" as const } : undefined;
    const common = { id: p.id, name: p.name, status, subscription: p.auth.oauth?.isSubscription === true };
    return [
      ...(p.auth.oauth ? [{ ...common, authType: "oauth" as const, method: p.auth.oauth }] : []),
      ...(p.auth.apiKey ? [{ ...common, authType: "api_key" as const, method: p.auth.apiKey }] : []),
    ];
  }).sort((a, b) => a.name.localeCompare(b.name)); // stable: a provider's account option stays first

  ctx.show(new OAuthSelectorComponent("login", providers, (id, type) => {
    const provider = providers.find((p) => p.id === id && p.authType === type);
    if (provider) void authenticate(ctx, id, provider.name, type, !!provider.method.login);
  }, () => ctx.show(), search, ctx.tui));
}

async function authenticate(ctx: LoginContext, id: string, name: string, type: AuthType, interactive: boolean) {
  const runtime = ctx.session.modelRuntime;
  const label = type === "oauth" ? runtime.getProvider(id)?.auth.oauth?.loginLabel : undefined;
  const dialog = new LoginDialogComponent(ctx.tui, id, () => ctx.show(), name, label);
  ctx.show(dialog);
  // Some providers only take credentials from the environment or a config file.
  if (!interactive) return dialog.showInfo(`${name} is configured outside pi.`, [], true);

  const select = (message: string, options: readonly { id: string; label: string }[]) =>
    new Promise<string>((resolve, reject) => {
      const done = (choice?: string) => {
        ctx.show(dialog);
        const option = options.find((o) => o.label === choice);
        if (option) resolve(option.id);
        else reject(new Error("Login cancelled"));
      };
      ctx.show(new ExtensionSelectorComponent(message, options.map((o) => o.label), done, () => done()));
    });

  const interaction: Interaction = {
    signal: dialog.signal,
    async prompt(p) {
      const answer = p.type === "select" ? select(p.message, p.options)
        : p.type === "manual_code" ? dialog.showManualInput(p.message)
        : dialog.showPrompt(p.message, p.placeholder);
      // The provider can withdraw a question, for example when the browser callback arrives first.
      const { signal } = p;
      if (!signal) return answer;
      if (signal.aborted) throw new Error("Login cancelled");
      let onAbort = () => {};
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("Login cancelled"));
        signal.addEventListener("abort", onAbort, { once: true });
      });
      return Promise.race([answer, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
    },
    notify(event) {
      if (event.type === "auth_url") dialog.showAuth(event.url, event.instructions);
      else if (event.type === "device_code") { dialog.showDeviceCode(event); dialog.showWaiting("Waiting for authentication..."); }
      else if (event.type === "info") dialog.showInfo(event.message, event.links);
      else dialog.showProgress(event.message);
    },
  };

  try {
    await runtime.login(id, type, interaction, { getDeviceId: () => ctx.settings.getOrCreateDeviceId() });
  } catch (e) {
    ctx.show();
    const message = (e as Error).message;
    const cancelled = dialog.signal.aborted || message === "Login cancelled";
    return ctx.notify(cancelled ? "Login cancelled" : `Login to ${name} failed: ${message}`);
  }
  ctx.show();
  ctx.notify(`Logged in to ${name}`);

  // Without a model there is nothing to talk to yet, so pick one.
  const { model } = ctx.session;
  if (model && model.provider !== "unknown") return;
  ctx.show(new ModelSelectorComponent(ctx.tui, model, runtime, ctx.session.scopedModels, async (chosen) => {
    ctx.show();
    await ctx.session.setModel(chosen).catch((e) => ctx.notify(e.message));
  }, () => ctx.show()));
}
