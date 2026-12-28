// Slash commands. Pi's built-in ones live in its interactive mode, so the ones we support are handled here.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AgentSession, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  CombinedAutocompleteProvider,
  fuzzyFilter,
  type SlashCommand,
} from "@earendil-works/pi-tui";
import { listProviders } from "./login.ts";

// Pi's other built-ins. Sent on, they would reach the model as text.
const UNSUPPORTED = new Set(
  (
    "settings tree scoped-models export import share bug copy name session changelog " +
    "hotkeys fork clone trust logout resume reload quit"
  ).split(" "),
);

/** Splits "/name arguments"; other text has no name. */
export const parseCommand = (text: string) => {
  const [, name, args = ""] = /^\/(\S+)\s*([\s\S]*)$/.exec(text) ?? [];
  return { name, args: args.trim() };
};

/** A built-in of pi that we lack, and that no extension or prompt template provides. */
export const isUnsupported = (session: AgentSession, name: string) =>
  UNSUPPORTED.has(name) &&
  !session.extensionRunner.getCommand(name) &&
  !session.promptTemplates.some((t) => t.name === name);

export const availableModels = (session: AgentSession) =>
  session.scopedModels.length
    ? session.scopedModels.map((s) => s.model)
    : [...session.modelRuntime.getAvailableSnapshot()];

const complete = <T>(
  items: T[],
  prefix: string,
  search: (item: T) => string,
  toItem: (item: T) => { value: string; label: string; description?: string },
) => {
  const found = fuzzyFilter(items, prefix, search).map(toItem);
  return found.length ? found : null;
};

const builtins = (session: AgentSession): SlashCommand[] => [
  {
    name: "model",
    description: "Select model (opens selector UI)",
    argumentHint: "<provider/model>",
    getArgumentCompletions: (prefix) =>
      complete(
        availableModels(session),
        prefix,
        (m) => `${m.id} ${m.provider} ${m.provider}/${m.id} ${m.name}`,
        (m) => ({ value: `${m.provider}/${m.id}`, label: m.id, description: m.provider }),
      ),
  },
  {
    name: "thinking",
    description: "Set thinking level",
    argumentHint: "<level>",
    getArgumentCompletions: (prefix) =>
      complete(
        session.getAvailableThinkingLevels(),
        prefix,
        (level) => level,
        (level) => ({ value: level, label: level }),
      ),
  },
  {
    name: "login",
    description: "Configure provider authentication",
    argumentHint: "<provider>",
    getArgumentCompletions: (prefix) =>
      complete(
        // A provider with two ways to log in is listed once.
        [...new Map(listProviders(session.modelRuntime).map((p) => [p.id, p])).values()],
        prefix,
        (p) => `${p.id} ${p.name}`,
        (p) => ({ value: p.id, label: p.id, description: p.name }),
      ),
  },
  { name: "new", description: "Start a new session" },
  { name: "compact", description: "Manually compact the session context" },
];

// Makes "@" search fuzzily. Pi downloads fd into its own directory; we only use what is there.
const findFd = () => {
  const own = join(getAgentDir(), "bin", "fd");
  if (existsSync(own)) return own;
  return (
    ["fd", "fdfind"].find((name) => {
      try {
        execFileSync(name, ["--version"], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    }) ?? null
  );
};

/** Completion of commands and file paths, as in pi. */
export const autocomplete = (session: AgentSession, cwd: string) => {
  const ours = builtins(session);
  const taken = new Set(ours.map((c) => c.name));
  const skills = session.settingsManager.getEnableSkillCommands()
    ? session.resourceLoader.getSkills().skills
    : [];
  return new CombinedAutocompleteProvider(
    [
      ...ours,
      ...session.promptTemplates.map((t) => ({
        name: t.name,
        description: t.description,
        argumentHint: t.argumentHint,
      })),
      ...session.extensionRunner
        .getRegisteredCommands()
        .filter((c) => !taken.has(c.name))
        .map((c) => ({
          name: c.invocationName,
          description: c.description,
          getArgumentCompletions: c.getArgumentCompletions,
        })),
      ...skills.map((s) => ({ name: `skill:${s.name}`, description: s.description })),
    ],
    cwd,
    findFd(),
  );
};
