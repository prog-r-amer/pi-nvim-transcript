// The pi side: project trust, picking a session, creating it and following its events.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  type AgentSession,
  type AgentSessionEvent,
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  ExtensionSelectorComponent,
  FooterComponent,
  getAgentDir,
  hasTrustRequiringProjectResources,
  initTheme,
  ProjectTrustStore,
  SessionManager,
  SessionSelectorComponent,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  getKeybindings,
  ProcessTerminal,
  setKeybindings,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import { Stop } from "../errors.ts";
import { log } from "../log.ts";
import { autocomplete, isUnsupported, parseCommand } from "./commands.ts";
import { login } from "./login.ts";
import { chooseModel } from "./model.ts";
import { chooseThinkingLevel } from "./thinking.ts";
import { Screen } from "../tui/screen.ts";
import { theme } from "../tui/theme.ts";
import { createUIContext } from "./extension-ui.ts";

export type Flags = { continue: boolean; resume: boolean; id: string | undefined };

export class PiSession extends Context.Service<
  PiSession,
  {
    thinkingLevel(): AgentSession["thinkingLevel"];
    /** Moves to the model's next level. Resolves to undefined if it cannot think. */
    cycleThinkingLevel(): AgentSession["thinkingLevel"] | undefined;
    footer(cols: number): string[];
    submit(text: string): Promise<void>;
    /** Stops the reply. Resolves to the messages that were still queued. */
    interrupt(): Promise<string[]>;
  }
>()("pi-nvim-transcript/PiSession") {}

// Project settings stay unread until the project is trusted.
const globalSettings = (cwd: string) =>
  SettingsManager.create(cwd, getAgentDir(), { projectTrusted: false });

// Shows one of pi's selectors before nvim starts. Resolves to what it passes to done().
const select = <T>(
  cwd: string,
  create: (done: (value?: T) => void, ui: TuiMainScreen) => { view: Component; focus?: Component },
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      initTheme(globalSettings(cwd).getTheme());
      return { ui: new TuiMainScreen(new ProcessTerminal()), previous: getKeybindings() };
    }),
    ({ ui }) =>
      Effect.callback<T | undefined>((resume) => {
        const done = (value?: T) => resume(Effect.succeed(value));
        const { view, focus = view } = create(done, ui);
        ui.addChild(view);
        ui.setFocus(focus);
        ui.start();
      }),
    ({ ui, previous }) =>
      Effect.sync(() => {
        ui.stop();
        setKeybindings(previous);
      }),
  );

// Pi's dialogs need its own key bindings, such as the one that saves the default model, and yours from
// keybindings.json. Pi does not export the class, but its session picker makes one.
const usePiKeybindings = () => {
  const none = async () => [];
  const nothing = () => {};
  const selector = new SessionSelectorComponent(none, none, nothing, nothing, nothing, nothing);
  setKeybindings((selector as any).keybindings);
};

// Pi's own session picker. Resolves to undefined when cancelled.
const pickSession = (cwd: string) =>
  select<string>(cwd, (done, ui) => {
    const cancel = () => done();
    const selector = new SessionSelectorComponent(
      (onProgress, signal) => SessionManager.list(cwd, undefined, onProgress, signal),
      (onProgress, signal) => SessionManager.listAll(undefined, onProgress, signal),
      done,
      cancel,
      cancel,
      () => ui.requestRender(),
      { showRenameHint: false },
    );
    // It reads some of its key bindings through the global.
    setKeybindings((selector as any).keybindings);
    return { view: selector, focus: selector.getSessionList() };
  });

// Project settings and extensions can run code, so ask first. Shares pi's saved decisions.
const resolveTrust = (cwd: string) =>
  Effect.gen(function* () {
    if (!hasTrustRequiringProjectResources(cwd)) return true;
    const store = new ProjectTrustStore(getAgentDir());
    const saved = store.get(cwd);
    if (saved !== null) return saved;
    const fallback = globalSettings(cwd).getDefaultProjectTrust();
    if (fallback !== "ask") return fallback === "always";
    const choices = ["Trust", "Trust (this session only)", "Do not trust"];
    const choice = yield* select<string>(cwd, (done) => ({
      view: new ExtensionSelectorComponent(
        `Trust project folder?\n${cwd}\n\nThis allows loading project settings and resources, installing missing packages and running project extensions.`,
        choices,
        done,
        () => done(),
      ),
    }));
    // Cancelling distrusts this once.
    if (choice === choices[0] || choice === choices[2]) store.set(cwd, choice === choices[0]);
    return choice === choices[0] || choice === choices[1];
  });

// Like pi: --continue takes this directory's latest session, --resume shows the picker.
// --resume also takes an ID, which can be shortened to a unique prefix.
const openSession = (flags: Flags, cwd: string) =>
  Effect.gen(function* () {
    if (flags.continue) return SessionManager.continueRecent(cwd);
    if (!flags.resume) return SessionManager.create(cwd);
    const { id } = flags;
    if (!id) {
      const path = yield* pickSession(cwd);
      if (path) return SessionManager.open(path);
      return yield* new Stop({ message: "No session selected", code: 0 });
    }
    const all = yield* Effect.promise(() => SessionManager.list(cwd));
    const exact = all.find((s) => s.id === id);
    const found = exact ? [exact] : all.filter((s) => s.id.startsWith(id));
    if (found.length === 1) return SessionManager.open(found[0].path);
    const recent = (found.length ? found : all)
      .slice(0, 10)
      .map((s) => `  ${s.id}  ${(s.name ?? s.firstMessage).replace(/\s+/g, " ").slice(0, 60)}`);
    const problem = found.length ? "Several sessions match" : "No session matches";
    return yield* new Stop({
      message: [`${problem} "${id}" in ${cwd}`, ...recent].join("\n"),
      code: 1,
    });
  });

const summarized = (summary: string) => `**Earlier conversation, summarized:**\n\n${summary}`;

// Shows a resumed conversation the way it looked live.
const replay = (session: AgentSession, screen: Screen["Service"]) => {
  const { transcript, editor } = screen;
  for (const m of session.messages) {
    if (m.role === "user") {
      transcript.showUser(m.content);
      const text =
        typeof m.content === "string"
          ? m.content
          : m.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      editor.addToHistory(text);
    } else if (m.role === "assistant") {
      for (const b of m.content) {
        if (b.type === "thinking") {
          transcript.startReasoning();
          transcript.reasoning(b.thinking);
        }
        if (b.type === "text") transcript.block(b.text);
        if (b.type === "toolCall") transcript.showTool(b.id, b.name, b.arguments);
      }
      if (m.stopReason === "error") transcript.block(`**Error:** ${m.errorMessage}`);
    } else if (m.role === "toolResult") transcript.showResult(m.toolCallId, m.content, m.isError);
    else if (m.role === "compactionSummary") transcript.block(summarized(m.summary));
  }
};

// Breadcrumbs: what was going on just before a crash. No message text.
const breadcrumb = (event: AgentSessionEvent) => {
  if (event.type === "tool_execution_start")
    log(event.type, event.toolName, JSON.stringify(event.args)?.slice(0, 200));
  else if (event.type === "message_end" && event.message.role === "assistant")
    log(event.type, event.message.stopReason, event.message.errorMessage ?? "");
  else if (event.type === "message_update") {
    const { type } = event.assistantMessageEvent;
    if (!type.endsWith("_delta")) log(type);
  } else log(event.type);
};

const follow = (event: AgentSessionEvent, session: AgentSession, screen: Screen["Service"]) => {
  const { transcript } = screen;
  breadcrumb(event);
  switch (event.type) {
    case "agent_start":
      screen.setRunning(true);
      break;
    case "agent_settled":
      screen.setRunning(false);
      break;
    case "message_start":
      if (event.message.role === "user") transcript.showUser(event.message.content);
      break;
    case "message_update": {
      const e = event.assistantMessageEvent;
      if (e.type === "thinking_start") transcript.startReasoning();
      if (e.type === "thinking_delta") transcript.reasoning(e.delta);
      if (e.type === "text_start") transcript.block("");
      if (e.type === "text_delta") transcript.append(e.delta);
      break;
    }
    case "message_end":
      if (event.message.role === "assistant" && event.message.stopReason === "error")
        transcript.block(`**Error:** ${event.message.errorMessage}`);
      break;
    case "tool_execution_start":
      transcript.showTool(event.toolCallId, event.toolName, event.args);
      break;
    case "tool_execution_end":
      transcript.showResult(event.toolCallId, event.result?.content, event.isError);
      break;
    case "compaction_start":
      screen.setRunning(true);
      screen.notice("Compacting… Ctrl+C cancels");
      break;
    case "compaction_end":
      // Automatic compaction can happen in the middle of a reply.
      screen.setRunning(session.isStreaming);
      screen.notice(event.aborted ? "Compaction cancelled" : "");
      if (event.result) transcript.block(summarized(event.result.summary));
      else if (event.errorMessage) transcript.block(`**Error:** ${event.errorMessage}`);
      break;
  }
  screen.changed();
};

const gitBranch = () => {
  try {
    return (
      execFileSync("git", ["branch", "--show-current"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null; // not a repository
  }
};

const make = (flags: Flags) =>
  Effect.gen(function* () {
    const screen = yield* Screen;
    const sessionManager = yield* openSession(flags, process.cwd());
    // The picker can also open another directory's session: move there, so tools and nvim use its files.
    const cwd = sessionManager.getCwd();
    if (!existsSync(cwd))
      return yield* new Stop({
        message: `This session's directory no longer exists: ${cwd}`,
        code: 1,
      });
    process.chdir(cwd);
    const projectTrusted = yield* resolveTrust(cwd);
    usePiKeybindings(); // after the pickers above, which put the global back

    // Also used by /new, which replaces the session.
    const createRuntime: CreateAgentSessionRuntimeFactory = async (options) => {
      const services = await createAgentSessionServices({
        cwd: options.cwd,
        agentDir: options.agentDir,
        settingsManager: SettingsManager.create(options.cwd, options.agentDir, {
          projectTrusted: options.cwd === cwd && projectTrusted,
        }),
        resourceLoaderOptions: {
          extensionFactories: [
            createCodemodeExtension({ mode: "on" }),
            createToolSearchExtension(),
            createMcpExtension(),
          ],
        },
      });
      services.settingsManager.applyOverrides({ defaultTools: ["+codemode", "+tool_search"] });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager: options.sessionManager,
        sessionStartEvent: options.sessionStartEvent,
      });
      return { ...created, services, diagnostics: services.diagnostics };
    };
    const runtime = yield* Effect.acquireRelease(
      Effect.promise(() =>
        createAgentSessionRuntime(createRuntime, { cwd, agentDir: getAgentDir(), sessionManager }),
      ),
      // Aborts the reply, lets extensions shut down and waits for credentials to be saved.
      // Shutting down must not hang on an extension.
      (r) =>
        Effect.tryPromise({ try: () => r.dispose(), catch: (e) => e }).pipe(
          Effect.timeout("5 seconds"),
          Effect.catch((e) => Effect.sync(() => log("shutdown:", e))),
        ),
    );
    if ((flags.resume || flags.continue) && runtime.modelFallbackMessage)
      screen.notice(runtime.modelFallbackMessage);

    const branch = gitBranch();
    const footer = new FooterComponent(runtime.session, {
      getGitBranch: () => branch,
      getAvailableProviderCount: () => 1,
      getExtensionStatuses: () => new Map(),
    } as any);

    const unsupported = (what: string) => async () => {
      screen.notice(`${what} is not supported here`);
      return { cancelled: true };
    };
    // Connects a session to the screen: the first one, and each one that replaces it.
    const bind = async (session: AgentSession) => {
      footer.setSession(session);
      footer.setAutoCompactEnabled(session.autoCompactionEnabled);
      replay(session, screen);
      // Before extensions start: some draw with the theme as they load.
      initTheme(session.settingsManager.getTheme());
      await session.bindExtensions({
        mode: "tui",
        uiContext: createUIContext({
          tui: screen.tui,
          theme,
          attached: screen.attached,
          open: screen.open,
          close: screen.close,
          notify: screen.notify,
          setStatus: screen.setStatus,
          getEditorText: () => screen.editor.getExpandedText(),
          setEditorText: screen.setEditorText,
          pasteToEditor: screen.pasteToEditor,
        }),
        commandContextActions: {
          waitForIdle: () => session.waitForIdle(),
          newSession: (options) => runtime.newSession(options),
          fork: unsupported("Forking"),
          navigateTree: unsupported("Navigating the session tree"),
          switchSession: unsupported("Switching sessions"),
          reload: async () => void (await unsupported("Reloading")()),
        },
        onError: (e) => screen.extensionError(e.extensionPath, e.error),
      });
      session.subscribe((event) => follow(event, session, screen));
      screen.editor.setAutocompleteProvider(autocomplete(session, cwd));
      log("start", process.argv.slice(2), "node", process.version, "session", session.sessionId);
    };
    runtime.setRebindSession(async (session) => {
      screen.reset();
      await bind(session);
      screen.notice("New session started");
    });
    yield* Effect.promise(() => bind(runtime.session));

    // Fibers started from callbacks; they end with the session.
    const fork = yield* FiberSet.makeRuntime<never>();
    const start = <E>(effect: Effect.Effect<unknown, E>) =>
      void fork(
        effect.pipe(
          Effect.orDie,
          Effect.tapCause((cause) => Effect.sync(() => screen.crash(cause))),
        ),
      );

    let replacing = false;
    const submit = async (text: string) => {
      if (!text) return;
      const { session } = runtime;
      // Pi queues what you send meanwhile. We leave it in the prompt.
      if (replacing || session.isCompacting) {
        screen.setEditorText(text);
        screen.notice("Not sent: wait until this is done");
        return;
      }
      screen.notice("");
      screen.editor.addToHistory(text);
      const { name, args } = parseCommand(text);
      const context = {
        session,
        settings: session.settingsManager,
        tui: screen.tui,
        show: screen.show,
        notify: screen.notice,
      };
      if (name === "login") return start(login(context, args || undefined));
      if (name === "model") return start(Effect.promise(() => chooseModel(context, args)));
      if (name === "thinking") return chooseThinkingLevel(context, args);
      if (name === "new") {
        replacing = true;
        return start(Effect.promise(() => runtime.newSession().finally(() => (replacing = false))));
      }
      if (name && isUnsupported(session, name)) {
        screen.notice(`/${name} is not supported here`);
        return;
      }
      screen.showNvim();
      // Failures are reported by the compaction_end event.
      if (name === "compact") return void session.compact(args || undefined).catch(() => {});
      await session
        .prompt(text, { streamingBehavior: "steer" })
        .catch((e) => screen.transcript.block(`**Error:** ${e.message}`));
    };

    return PiSession.of({
      thinkingLevel: () => runtime.session.thinkingLevel,
      cycleThinkingLevel: () => runtime.session.cycleThinkingLevel(),
      footer: (cols) => footer.render(cols),
      submit,
      async interrupt() {
        const { session } = runtime;
        const { steering, followUp } = session.clearQueue(); // otherwise pi carries on with these
        session.abortCompaction();
        await session.abort();
        return [...steering, ...followUp];
      },
    });
  });

export const sessionLayer = (flags: Flags) => Layer.effect(PiSession, make(flags));
