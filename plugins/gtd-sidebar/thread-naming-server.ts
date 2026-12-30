import { cliCommand, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { createProjectTitleRulesCache } from "./lib/project-title-rules.ts";
import { renderAgentRenameInstructions, selectProjectTitleRules } from "./lib/thread-naming.ts";
import { createThreadNamer, loadProjectTitleInstructions } from "./thread-namer.ts";

interface NamingSettings {
  get(): Promise<{ automaticallyNameThreads: boolean }>;
  onChange(listener: (next: { automaticallyNameThreads: boolean }) => void): void;
}

/**
 * Origin plugins whose root threads the person started: none is bb's own New
 * thread page, and T3 Composer's New thread popup only passes on what the
 * person sent. bb records which plugin started a thread but not whether a
 * person asked for it: a popup thread's record differs from a SlopCop review's
 * only in this id. A plugin left out writes its thread's prompt and title.
 */
const PERSON_ORIGIN_PLUGIN_IDS: ReadonlySet<string | null> = new Set([null, "t3-composer"]);

/**
 * Thread naming end to end: the thread's agent titles it on the first request
 * and renames it when the work changes direction, through
 * `bb gtd-sidebar rename --title`, guided by instructions this registers for
 * root threads a person started.
 */
export function registerThreadNaming(
  bb: BbPluginApi,
  options: {
    settings: NamingSettings;
    /** The plugin's tools. bb takes one selection per plugin, and this makes it. */
    tools: string[];
  },
): { renameCommand: ReturnType<typeof cliCommand> } {
  const { settings, tools } = options;
  const projectTitleRules = createProjectTitleRulesCache(
    (environmentId) => loadProjectTitleInstructions(bb, environmentId),
    { onError: (error) => bb.log.warn(`could not read project title rules: ${String(error)}`) },
  );
  const threadNamer = createThreadNamer(bb);

  // `configure` is synchronous, so it reads the setting from this copy.
  let namingEnabled = false;
  void settings.get().then((values) => {
    namingEnabled = values.automaticallyNameThreads;
    return undefined;
  });
  settings.onChange((next) => {
    namingEnabled = next.automaticallyNameThreads;
  });
  const agentRenames = createAgentRenameGuard(bb);
  // Selecting nothing would drop the manifest skill and the tools from every thread.
  const skills = ["configure-gtd-naming"];
  // The sidebar never lists a hidden thread, so its tools do nothing there. bb configures a
  // session without saying whether its thread is hidden; one from before this load keeps them.
  const hidden = new Set<string>();
  bb.events.on("thread.created", ({ thread }) => {
    if (thread.visibility === "hidden") hidden.add(thread.id);
  });
  bb.events.on("thread.deleted", ({ thread }) => void hidden.delete(thread.id));
  bb.agents.configure((session) => {
    const agentSelection = { tools: hidden.has(session.thread.id) ? [] : tools, skills };
    // A child thread is named by its parent, a plugin's own thread by that plugin.
    if (
      !namingEnabled ||
      session.thread.parentThreadId !== null ||
      !PERSON_ORIGIN_PLUGIN_IDS.has(session.origin.pluginId)
    ) {
      return agentSelection;
    }
    try {
      // A harness thread has no environment, so it reuses rules another thread read.
      const rules = projectTitleRules.peek(session.project.id, session.environment?.id ?? null);
      return { ...agentSelection, instructions: renderAgentRenameInstructions(rules) };
    } catch (error) {
      // A throw here would reject the whole selection, skill included.
      bb.log.warn(`could not render rename instructions: ${String(error)}`);
      return agentSelection;
    }
  });

  const readProjectTitleRules = async (thread: {
    projectId: string;
    environmentId: string | null;
  }): Promise<string> =>
    projectTitleRules.peek(thread.projectId, null) ??
    (thread.environmentId === null
      ? ""
      : ((await loadProjectTitleInstructions(bb, thread.environmentId)) ?? ""));

  const renameCommand = cliCommand({
    summary: "Rename a thread using --title.",
    options: {
      title: {
        type: "string",
        description:
          "Title to set, at most 48 characters, following the thread's title rules (required).",
      },
    },
    positionals: [
      {
        name: "threadId",
        description: "Thread to rename (thr_…); defaults to the thread this command runs from.",
      },
    ],
    async run({ options: { title }, positionals }, context) {
      if (positionals.threadId !== undefined && !positionals.threadId.startsWith("thr_")) {
        throw new PluginCliError(
          `"${positionals.threadId}" is not a thread id. Pass the title with --title.`,
          {
            code: "not_a_thread_id",
            exitCode: 2,
            hint: 'bb gtd-sidebar rename --title "<new title>"',
          },
        );
      }
      const threadId = positionals.threadId ?? context.threadId;
      if (threadId === undefined) {
        throw new PluginCliError("Pass a thread id or run this command from a thread.", {
          code: "missing_thread",
          exitCode: 2,
        });
      }
      if (title === undefined) {
        throw new PluginCliError("Pass the new title with --title.", {
          code: "missing_title",
          exitCode: 2,
          hint: 'bb gtd-sidebar rename --title "<new title>"',
        });
      }

      // An agent titling its own thread. So is a background agent in the same
      // provider process, such as Codex memory consolidation.
      const slot = threadId === context.threadId ? await agentRenames.claim(threadId) : null;
      if (slot?.claimed === false) return { exitCode: 0, stdout: `${slot.reason}\n` };

      const renamed = await threadNamer.renameThread(threadId, title);
      if (!renamed.ok) {
        // A rejected title leaves the slot open, so the agent can fix it.
        slot?.release();
        throw new PluginCliError(renamed.error, { code: "rename_failed" });
      }
      // For a session whose instructions were built before the rules loaded.
      const selectedRules = selectProjectTitleRules(await readProjectTitleRules(renamed));
      return {
        exitCode: 0,
        stdout:
          `Renamed "${renamed.previousTitle ?? ""}" → "${renamed.title}"\n` +
          (selectedRules
            ? `\nProject title rules, from .agents/GTD_NAMING.md:\n${selectedRules}\n`
            : ""),
      };
    },
  });

  return { renameCommand };
}

type AgentRenameSlot = { claimed: true; release(): void } | { claimed: false; reason: string };

/**
 * Lets a thread rename itself only while a turn runs, once per user request.
 * A call claims its request's slot before it writes, so concurrent calls
 * cannot both rename. The record lives in memory; a plugin reload forgets it.
 */
function createAgentRenameGuard(bb: BbPluginApi) {
  // Per thread: the latest user request whose turn claimed a rename.
  const claims = new Map<string, number | null>();

  return {
    async claim(threadId: string): Promise<AgentRenameSlot> {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.status !== "active") {
        return {
          claimed: false,
          reason: "Not renamed: no turn is running in this thread, so its title stays.",
        };
      }
      const latestRequest = await bb.sdk.threads.events.list({
        threadId,
        types: ["client/turn/requested"],
        order: "desc",
        limit: "1",
      });
      const requestSeq = latestRequest[0]?.seq ?? null;
      // No await from here on: checking and claiming happen in one step.
      if (claims.has(threadId) && claims.get(threadId) === requestSeq) {
        return {
          claimed: false,
          reason: "Not renamed: this thread was already renamed for this request.",
        };
      }
      claims.set(threadId, requestSeq);
      return {
        claimed: true,
        release() {
          if (claims.get(threadId) === requestSeq) claims.delete(threadId);
        },
      };
    },
  };
}
