// /login, built from pi's own dialogs. Follows pi's interactive mode, which does not export its flow.
import {
  type AgentSession,
  ExtensionSelectorComponent,
  LoginDialogComponent,
  ModelSelectorComponent,
  OAuthSelectorComponent,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import * as Effect from "effect/Effect";
import type { Dialog } from "../tui/dialogs.ts";
import { LoginCancelled } from "../errors.ts";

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
type Model = NonNullable<AgentSession["model"]>;

/** Fails with LoginCancelled, interrupting `self`, as soon as the signal aborts. */
const untilAborted = <A, E>(self: Effect.Effect<A, E>, signal: AbortSignal) =>
  Effect.raceFirst(
    self,
    Effect.callback<never, LoginCancelled>((resume) => {
      const abort = () => resume(Effect.fail(new LoginCancelled()));
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      return Effect.sync(() => signal.removeEventListener("abort", abort));
    }),
  );

export const listProviders = (runtime: Runtime) => {
  return runtime
    .getProviders()
    .flatMap((p) => {
      const auth = runtime.getProviderAuthStatus(p.id);
      const status = auth.configured
        ? {
            kind: "configured" as const,
            type: runtime.isUsingOAuth(p.id) ? ("oauth" as const) : ("api_key" as const),
            source: auth.label ?? auth.source,
          }
        : auth.source === "stored"
          ? { kind: "unresolved" as const }
          : undefined;
      const common = {
        id: p.id,
        name: p.name,
        status,
        subscription: p.auth.oauth?.isSubscription === true,
      };
      return [
        ...(p.auth.oauth ? [{ ...common, authType: "oauth" as const, method: p.auth.oauth }] : []),
        ...(p.auth.apiKey
          ? [{ ...common, authType: "api_key" as const, method: p.auth.apiKey }]
          : []),
      ];
    })
    .sort((a, b) => a.name.localeCompare(b.name)); // stable: a provider's account option stays first
};
type Provider = ReturnType<typeof listProviders>[number];

const pickProvider = (ctx: LoginContext, search?: string) =>
  Effect.callback<Provider | undefined>((resume) => {
    const providers = listProviders(ctx.session.modelRuntime);
    ctx.show(
      new OAuthSelectorComponent(
        "login",
        providers,
        (id, type) => {
          const provider = providers.find((p) => p.id === id && p.authType === type);
          if (provider) resume(Effect.succeed(provider));
        },
        () => {
          ctx.show();
          resume(Effect.succeed(undefined));
        },
        search,
        ctx.tui,
      ),
    );
  });

// A question with fixed answers, in place of the login dialog. Puts the dialog back however it ends.
const choose = (
  ctx: LoginContext,
  dialog: Dialog,
  message: string,
  options: readonly { id: string; label: string }[],
) =>
  Effect.callback<string, LoginCancelled>((resume) => {
    const done = (choice?: string) => {
      const option = options.find((o) => o.label === choice);
      resume(option ? Effect.succeed(option.id) : Effect.fail(new LoginCancelled()));
    };
    ctx.show(
      new ExtensionSelectorComponent(
        message,
        options.map((o) => o.label),
        done,
        () => done(),
      ),
    );
  }).pipe(Effect.ensuring(Effect.sync(() => ctx.show(dialog))));

// Answers the provider's questions, and shows what it has to say, in the dialog.
const interact = (ctx: LoginContext, dialog: LoginDialogComponent): Interaction => {
  return {
    signal: dialog.signal,
    prompt(p) {
      const answer =
        p.type === "select"
          ? choose(ctx, dialog, p.message, p.options)
          : Effect.tryPromise({
              try: () =>
                p.type === "manual_code"
                  ? dialog.showManualInput(p.message)
                  : dialog.showPrompt(p.message, p.placeholder),
              catch: (e) => e,
            });
      // The provider can withdraw a question, for example when the browser callback arrives first.
      return Effect.runPromise(p.signal ? untilAborted(answer, p.signal) : answer);
    },
    notify(event) {
      if (event.type === "auth_url") dialog.showAuth(event.url, event.instructions);
      else if (event.type === "device_code") {
        dialog.showDeviceCode(event);
        dialog.showWaiting("Waiting for authentication...");
      } else if (event.type === "info") dialog.showInfo(event.message, event.links);
      else dialog.showProgress(event.message);
    },
  };
};

// Resolves to whether it worked; if not, says why.
const authenticate = (ctx: LoginContext, id: string, name: string, type: AuthType) =>
  Effect.suspend(() => {
    const runtime = ctx.session.modelRuntime;
    const label = type === "oauth" ? runtime.getProvider(id)?.auth.oauth?.loginLabel : undefined;
    const dialog = new LoginDialogComponent(ctx.tui, id, () => ctx.show(), name, label);
    ctx.show(dialog);
    return Effect.tryPromise({
      try: () =>
        runtime.login(id, type, interact(ctx, dialog), {
          getDeviceId: () => ctx.settings.getOrCreateDeviceId(),
        }),
      catch: (e) => e as Error,
    }).pipe(
      Effect.match({
        onSuccess: () => {
          ctx.show();
          ctx.notify(`Logged in to ${name}`);
          return true;
        },
        onFailure: ({ message }) => {
          ctx.show();
          const cancelled = dialog.signal.aborted || message === "Login cancelled";
          ctx.notify(cancelled ? "Login cancelled" : `Login to ${name} failed: ${message}`);
          return false;
        },
      }),
    );
  });

// Some providers only take credentials from the environment or a config file.
const explainOutside = (ctx: LoginContext, id: string, name: string) => {
  const dialog = new LoginDialogComponent(ctx.tui, id, () => ctx.show(), name);
  ctx.show(dialog);
  dialog.showInfo(`${name} is configured outside pi.`, [], true);
};

const pickModel = (ctx: LoginContext) =>
  Effect.callback<Model | undefined>((resume) => {
    const done = (model?: Model) => {
      ctx.show();
      resume(Effect.succeed(model));
    };
    ctx.show(
      new ModelSelectorComponent(
        ctx.tui,
        ctx.session.model,
        ctx.session.modelRuntime,
        ctx.session.scopedModels,
        done,
        () => done(),
      ),
    );
  });

export const login = (ctx: LoginContext, search?: string) =>
  Effect.gen(function* () {
    const provider = yield* pickProvider(ctx, search);
    if (!provider) return;
    const { id, name, authType, method } = provider;
    if (!method.login) return explainOutside(ctx, id, name);
    if (!(yield* authenticate(ctx, id, name, authType))) return;

    // Without a model there is nothing to talk to yet, so pick one.
    const { model } = ctx.session;
    if (model && model.provider !== "unknown") return;
    const chosen = yield* pickModel(ctx);
    if (chosen)
      yield* Effect.tryPromise({
        try: () => ctx.session.setModel(chosen),
        catch: (e) => e as Error,
      }).pipe(Effect.catch((e) => Effect.sync(() => ctx.notify(e.message))));
  });
