import { videoPlayerResponse } from "@bb-plugins/video-player";
import { previewThreadVideo, createVideoChecker } from "./files/video-source";
// Local fork: tool descriptions are loaded from instructions/tools/.
import { instructionFiles } from "@bb-plugins/instructions";
// bb-plugin-genui backend. Agents send UI with render_ui, which checks it and
// returns the `::ui` line their reply carries, or write ```ui and ```app blocks
// where no tool is at hand. The backend:
// - stores what render_ui checked, per thread (project/stored-ui.ts),
// - lists components for human-facing sessions and serves references on demand,
// - loads the files specs reference with Load(path) and Snippet(path), and
//   the images Image(path) shows,
// - renders replies as plain markdown for clients that don't run the UI
//   (`bb genui render`, the `render_markdown` RPC),
// - counts which components replies use (project/usage.ts) for the Usage page
//   and `bb genui stats`,
// - does the plugin's only web lookups (web/lookups.ts), behind the
//   `webLookups` setting: photo search, geocoding, map tiles, https images,
// - reads the reply's own thread's state from BB (project/source.ts) for
//   Changes, Commits and Threads, and keeps what Changes and Commits first
//   showed per reply block; and its project's environments
//   (project/environments.ts) for Environments,
// - declares the `animations` setting, which only the page reads.
import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  loadGalleryVideo,
  loadGalleryFile,
  loadGalleryImage,
  loadThreadFile,
  loadThreadImage,
  readGallery,
  readGallerySpec,
  sketchFontDataUrl,
} from "./files/data-source";
import { Selections } from "./selections";
import { rpcContract } from "../contract/rpc";
import { MOTION_SETTINGS, SELECTION_SETTINGS, UI_REPAIR_SETTINGS } from "../contract/settings";
import { appLibrary } from "./browser-bundle";
import { blockLanguage, blockParameters, registerPreview } from "./preview/tool";
import { checkApp } from "./appLint";
import { mayHaveBlocks, uiDirective } from "../core/reply/reply";
import { asksUser } from "../core/reply/usage";
import { createDatabase } from "./database";
import { brokenBlocks, checkSpec, renderReplyMarkdown } from "./fallback";
import {
  parseChangesTarget,
  parsePathFilter,
  type ProjectFailure,
} from "../core/components/project/project";
import { examplesReport } from "./examples";
import { AGENT_INSTRUCTIONS, AGENT_INSTRUCTIONS_WEB_OFF, UI_INDEX } from "./instructions";
import { createWebLookups } from "./web/lookups";
import { createProjectSource, projectReader } from "./project/source";
import { createEnvironmentsSource } from "./project/environments";
import { createStoredUis } from "./project/stored-ui";
import { createUsage } from "./project/usage";
import { usageText } from "./usage-text";
import { createPluginsSource } from "./project/plugins";

const instructionText = instructionFiles(import.meta.url);

/** Bound the person-thread repair allowlist. */
const MAX_PERSON_THREADS = 10_000;

/**
 * Origin plugins whose root threads a person reads: none is bb's own New
 * thread page, `side-chat` is bb's side chats, and `t3-composer` is T3
 * Composer's New thread popup. bb records which plugin started a thread, not
 * whether a person asked for it.
 */
const PERSON_ORIGIN_PLUGIN_IDS: ReadonlySet<string | null> = new Set([
  null,
  "side-chat",
  "t3-composer",
]);

/** Local (bb-plugins): a repair asked about reply `asked`, or answered by reply `answered`. */
type RepairState =
  | { readonly asked: string; readonly answered?: undefined }
  | { readonly answered: string; readonly asked?: undefined };

/** A reply's identity for repair bookkeeping: equal texts are the same reply. */
function replyKey(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export default async function plugin(bb: BbPluginApi) {
  const database = createDatabase(bb);
  const web = createWebLookups(bb, database);
  registerPreview(bb);
  bb.settings.define(MOTION_SETTINGS);
  const sharing = bb.settings.define(SELECTION_SETTINGS);
  const selections = new Selections();
  sharing.onChange(({ shareSelections }) => {
    if (!shareSelections) selections.clear();
  });
  const storedUis = createStoredUis(bb, database);
  const usage = createUsage(bb, database, storedUis.read);
  bb.events.on("thread.created", ({ thread }) => storedUis.inherit(thread));
  bb.events.on("thread.deleted", async ({ thread }) => {
    selections.clear(thread.id);
    usage.forget(thread.id);
    await storedUis.release(thread);
  });
  storedUis
    .sweep()
    .catch((error: unknown) =>
      bb.log.warn(`could not catch up on threads made or deleted meanwhile: ${String(error)}`),
    );
  bb.events.on("thread.archived", ({ thread }) => selections.clear(thread.id));
  bb.agents.registerTool({
    name: "ui_state",
    description: instructionText.read("tools/ui_state"),
    parameters: z.object({}),
    presentation: { label: { pending: "Reading selections", completed: "Read selections" } },
    async execute(_, { threadId }) {
      const enabled = (await sharing.get()).shareSelections;
      return JSON.stringify({ enabled, selections: enabled ? selections.read(threadId) : [] });
    },
  });
  /** Image searches and Wikipedia photos (Map places) for markdown renderings: the photo found, or null (none, or lookups off). */
  const findImage = {
    search: async (query: string) => {
      const found = await web.search(query);
      return found.ok ? found.image : null;
    },
    photo: async (title: string) => {
      const found = await web.photo(title);
      return found.ok ? found.photo : null;
    },
  };
  const project = createProjectSource(bb);
  const environments = createEnvironmentsSource(bb.sdk);
  const plugins = createPluginsSource(bb.sdk);
  const checkThreadVideo = createVideoChecker(bb);

  /** What a block fails on, or its text version, as its thread would show it. */
  const checkBlock = async (
    threadId: string,
    block: z.infer<typeof blockParameters>,
  ): Promise<{ ok: boolean; report: string; warnings?: string }> =>
    blockLanguage(block) === "app"
      ? checkApp(block.spec)
      : checkSpec(
          block.spec,
          (request) => loadThreadFile(bb, threadId, request.path, request),
          findImage,
          projectReader(project, environments, plugins, threadId),
          (path) => loadThreadImage(bb, threadId, path),
          (path) => checkThreadVideo(threadId, path),
          async (url) => {
            const checked = await web.checkImage(url);
            // With web lookups off the block says so itself: not the agent's mistake.
            return checked.ok || checked.off ? { ok: true } : checked;
          },
        );

  bb.agents.registerTool({
    name: "render_ui",
    description: instructionText.read("tools/render_ui"),
    // Agents call it for every ui or app block, so Antigravity lists it
    // directly instead of behind bb's tool search.
    experimental_alwaysListed: true,
    instructions: UI_INDEX,
    parameters: blockParameters,
    presentation: { label: { pending: "Rendering UI", completed: "Rendered UI" }, suppress: true },
    async execute(block, { threadId }) {
      const answer = (text: string, isError = false) => ({
        content: [{ type: "text" as const, text }],
        isError,
      });
      const checked = await checkBlock(threadId, block);
      if (!checked.ok) return answer(checked.report, true);
      const ui = { source: block.spec, language: blockLanguage(block) };
      const id = await storedUis.save(threadId, ui);
      if (id === null) return answer(instructionText.read("render-full"), true);
      const line = uiDirective(id, asksUser(ui));
      return answer(checked.warnings ? `${line}\n\n${checked.warnings}` : line);
    },
  });

  bb.agents.registerTool({
    name: "check_ui",
    description: instructionText.read("tools/check_ui"),
    parameters: blockParameters,
    presentation: { label: { pending: "Checking UI", completed: "Checked UI" }, suppress: true },
    async execute(block, { threadId }) {
      const { ok, report } = await checkBlock(threadId, block);
      return { content: [{ type: "text", text: report }], isError: !ok };
    },
  });

  bb.agents.registerTool({
    name: "ui_examples",
    description: instructionText.read("tools/ui_examples"),
    parameters: z.object({
      components: z
        .array(z.string().min(1).max(40))
        .min(1)
        .max(6)
        .describe('Component names, e.g. ["Map", "Chart"]'),
    }),
    presentation: {
      label: { pending: "Reading UI examples", completed: "Read UI examples" },
      suppress: true,
    },
    async execute({ components }) {
      const { ok, text } = await examplesReport(components, web.isOn());
      return { content: [{ type: "text", text }], isError: !ok };
    },
  });

  /** Person threads whose broken UI blocks are repaired: all but `bb genui ask` trials. */
  const repairThreads = new Set<string>();
  bb.agents.configure((context) => {
    // Only sessions whose replies a person reads in chat: not threads another
    // agent spawned (their reply goes back to that agent) and not threads a
    // plugin runs (workflows, automations). A thread whose metadata names a
    // person as its audience always counts: Captain marks its Captains, and
    // `bb genui ask` the subthreads it opens to try a prompt.
    const forPerson =
      context.pluginMetadata.audience === "person" ||
      (context.thread.parentThreadId === null &&
        PERSON_ORIGIN_PLUGIN_IDS.has(context.origin.pluginId));
    repairThreads.delete(context.thread.id);
    if (!forPerson) return { tools: [], skills: [] };
    // A `bb genui ask` trial keeps its reply as written: a repair would skew what it measures.
    if (context.pluginMetadata.trial !== true) repairThreads.add(context.thread.id);
    if (repairThreads.size > MAX_PERSON_THREADS)
      repairThreads.delete(repairThreads.values().next().value!);
    const instructions = web.isOn() ? AGENT_INSTRUCTIONS : AGENT_INSTRUCTIONS_WEB_OFF;
    return {
      tools: ["render_ui", "check_ui", "ui_examples", "ui_state", "preview_ui"],
      skills: [],
      instructions,
    };
  });
  const repairSettings = bb.settings.define(UI_REPAIR_SETTINGS);
  // One repair per broken reply. `repair:<thread>` holds `{asked}` while the
  // agent answers a repair, so the next reply, whatever it holds, is that
  // answer and is never repaired; then `{answered}`, so the same idle
  // delivered again does nothing.
  //
  // Most idles end on a reply without a block and no repair pending:
  // those return before hashing or touching storage. `loaded` holds threads
  // whose stored state this process has read (it alone writes it), and
  // `pending` those of them holding `{asked}`. Bounded; oldest forgotten first.
  const loaded = new Set<string>();
  const pending = new Set<string>();
  const markLoaded = (threadId: string, asked: boolean) => {
    loaded.delete(threadId);
    loaded.add(threadId);
    if (loaded.size > MAX_PERSON_THREADS) {
      const oldest = loaded.values().next().value!;
      loaded.delete(oldest);
      pending.delete(oldest);
    }
    if (asked) pending.add(threadId);
    else pending.delete(threadId);
  };
  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    if (!repairThreads.has(thread.id)) return;
    if (
      loaded.has(thread.id) &&
      !pending.has(thread.id) &&
      (lastAssistantText === null || !mayHaveBlocks(lastAssistantText))
    )
      return;
    const stateKey = `repair:${thread.id}`;
    const reply = lastAssistantText === null ? null : replyKey(lastAssistantText);
    const state = await bb.storage.kv.get<RepairState>(stateKey);
    markLoaded(thread.id, state?.asked !== undefined);
    if (reply !== null && (state?.asked === reply || state?.answered === reply)) return;
    if (state?.asked !== undefined) {
      if (reply === null) await bb.storage.kv.delete(stateKey);
      else await bb.storage.kv.set(stateKey, { answered: reply } satisfies RepairState);
      markLoaded(thread.id, false);
      return;
    }
    if (lastAssistantText === null || reply === null || !mayHaveBlocks(lastAssistantText)) return;
    if (!(await repairSettings.get()).uiRepair) return;
    try {
      const broken = await brokenBlocks(lastAssistantText, (id) => storedUis.has(thread.id, id));
      if (broken.length === 0) return;
      const [latest] = await bb.sdk.threads.events.list({
        threadId: thread.id,
        order: "desc",
        limit: "1",
        types: ["turn/completed"],
      });
      // A stopped or failed turn is the user's call, not a broken reply.
      if (latest?.type !== "turn/completed" || latest.data.status !== "completed") return;
      const blocks = broken.map(({ block, errors }) => `Block ${block}:\n${errors}`).join("\n");
      await bb.storage.kv.set(stateKey, { asked: reply } satisfies RepairState);
      markLoaded(thread.id, true);
      try {
        await bb.sdk.threads.send({
          threadId: thread.id,
          mode: "start",
          input: [
            {
              type: "text",
              text: instructionText.read("ui-repair", { blocks }),
              mentions: [],
              visibility: "agent-only",
            },
          ],
        });
      } catch (error) {
        // Not asked, so the next reply is not an answer to a repair.
        await bb.storage.kv.delete(stateKey);
        markLoaded(thread.id, false);
        throw error;
      }
    } catch (error) {
      bb.log.warn(
        `could not ask ${thread.id} to repair its UI: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  bb.http.route("GET", "/video-player.js", (context) => videoPlayerResponse(context.req.raw));

  bb.rpc.register(rpcContract, {
    app_library: ({ name }) => appLibrary(name),
    async read_selections({ threadId }) {
      return (await sharing.get()).shareSelections ? selections.read(threadId) : [];
    },
    async share_selection(input) {
      return (await sharing.get()).shareSelections && selections.update(input);
    },
    get_ui: ({ threadId, id }) => storedUis.read(threadId, id),
    load_data: ({ threadId, path, raw }) => loadThreadFile(bb, threadId, path, { raw }),
    load_image: ({ threadId, path }) => loadThreadImage(bb, threadId, path),
    load_video: ({ threadId, path }) => previewThreadVideo(bb, threadId, path),
    async render_markdown({ threadId, text }) {
      const markdown = await renderReplyMarkdown(
        text,
        (request) => loadThreadFile(bb, threadId, request.path, request),
        findImage,
        projectReader(project, environments, plugins, threadId),
        (id) => storedUis.read(threadId, id),
      );
      return { markdown };
    },
    gallery_list: (input) => readGallery(input?.scope ?? ""),
    gallery_get: async ({ name }) => ({ source: await readGallerySpec(name) }),
    gallery_data: ({ path, raw }) => loadGalleryFile(path, { raw }),
    gallery_media: ({ kind, path }) =>
      ({
        image: loadGalleryImage,
        video: loadGalleryVideo,
      })[kind](path),
    sketch_font: async () => ({ dataUrl: await sketchFontDataUrl() }),
    web_image: ({ url, intent }) => web.image(url, intent),
    web_search: ({ query }) => web.search(query),
    web_photo: ({ title }) => web.photo(title),
    web_geocode: ({ name, near }) => web.geocode(name, near),
    web_tile: ({ z: zoom, x, y }) => web.tile(zoom, x, y),
    async project_changes({ threadId, target, paths, blockKey: block, refresh }) {
      const parsedTarget = parseChangesTarget(target);
      if (!parsedTarget.ok) return invalid(parsedTarget.error);
      const parsedPaths = parsePathFilter(paths);
      if (!parsedPaths.ok) return invalid(parsedPaths.error);
      return project.changes(
        threadId,
        parsedTarget.value,
        parsedPaths.value,
        block === null ? null : { blockKey: block, refresh },
      );
    },
    async project_patches({ threadId, target, paths }) {
      const parsedTarget = parseChangesTarget(target);
      if (!parsedTarget.ok) return invalid(parsedTarget.error);
      return project.patches(threadId, parsedTarget.value, paths);
    },
    project_commits: ({ threadId, blockKey: block, refresh }) =>
      project.commits(threadId, block === null ? null : { blockKey: block, refresh }),
    project_threads: ({ threadId, ids }) => project.threads(threadId, ids),
    project_environments: ({ threadId }) => environments.environments(threadId, false),
    project_environment: ({ threadId, environmentId }) =>
      environments.environment(threadId, environmentId),
    project_plugins: ({ ids }) => plugins.plugins(ids),
    usage_stats: (input) => usage.read({ refresh: input?.refresh === true }),
  });

  bb.cli.register(
    defineCli({
      name: "genui",
      summary: "Read replies that contain inline UI as plain markdown, and count what they use",
      commands: {
        ask: cliCommand({
          summary:
            "Try a prompt in a subthread of this thread whose agent gets the inline UI instructions",
          description:
            "The subthread is deleted with this thread. Wait for it with `bb thread wait <id>` and read it with `bb genui render <id>` or in BB.",
          options: {
            model: { type: "string", description: "Model ID; omitted, the project's default" },
            provider: {
              type: "string",
              description: "Provider ID; omitted, the project's remembered provider",
            },
            reasoning: {
              type: "string",
              description: "Reasoning level, such as low or high; omitted, the model's default",
            },
            title: { type: "string", description: "Subthread title" },
          },
          positionals: [{ name: "prompt", description: "The message to send", required: true }],
          async run(input, ctx) {
            const parentId = ctx.threadId;
            if (parentId === undefined) {
              throw new PluginCliError("ask runs inside a thread", {
                code: "thread_required",
                hint: "Run it from an agent's shell in BB, where BB_THREAD_ID is set",
              });
            }
            const parent = await bb.sdk.threads.get({ threadId: parentId });
            const thread = await bb.sdk.threads.spawn({
              projectId: parent.projectId,
              environment:
                parent.environmentId === null
                  ? { type: "project-default" }
                  : { type: "reuse", environmentId: parent.environmentId },
              parentThreadId: parentId,
              lifecycleOwnerThreadId: parentId,
              prompt: input.positionals.prompt,
              title: input.options.title,
              providerId: input.options.provider,
              model: input.options.model,
              reasoningLevel: input.options.reasoning,
              pluginMetadata: { audience: "person", trial: true },
            });
            return { exitCode: 0, stdout: `${thread.id}\n` };
          },
        }),
        render: cliCommand({
          summary: "Print a thread's last reply with its ui and app blocks rendered as markdown",
          positionals: [
            {
              name: "thread",
              description: "Thread ID; defaults to the thread running the command",
            },
          ],
          async run(input, ctx) {
            const threadId = input.positionals.thread ?? ctx.threadId;
            if (threadId === undefined) {
              throw new PluginCliError("no thread to render", {
                code: "thread_required",
                hint: "Pass a thread ID: bb genui render thr_…",
              });
            }
            const { output } = await bb.sdk.threads.output({ threadId });
            if (output === null) {
              throw new PluginCliError(`thread ${threadId} has no completed reply yet`, {
                code: "no_output",
              });
            }
            const markdown = await renderReplyMarkdown(
              output,
              (request) => loadThreadFile(bb, threadId, request.path, request),
              findImage,
              projectReader(project, environments, plugins, threadId),
              (id) => storedUis.read(threadId, id),
            );
            return { exitCode: 0, stdout: `${markdown}\n` };
          },
        }),
        stats: cliCommand({
          summary: "Print how often agents used each UI component in this bb's threads",
          description:
            "Counts new replies first; the first run reads every thread. The Usage page in the Gen-UI Gallery shows the same numbers.",
          options: {
            all: { type: "boolean", description: "Include components no reply used" },
            force: { type: "boolean", description: "Read every thread again" },
            json: { type: "boolean", description: "Print the numbers as JSON, every component" },
          },
          async run({ options }) {
            const { report, error } = await usage.count({ force: options.force === true });
            if (report === null) {
              throw new PluginCliError(error ?? "nothing was counted", { code: "count_failed" });
            }
            return {
              // Threads it couldn't read are missing from the numbers.
              exitCode: error === null ? 0 : 1,
              ...(error === null ? {} : { stderr: `Incomplete: ${error}\n` }),
              stdout: options.json
                ? `${JSON.stringify(report, null, 2)}\n`
                : usageText(report, options.all === true),
            };
          },
        }),
      },
    }),
  );
}

function invalid(message: string): ProjectFailure {
  return { ok: false, reason: "invalid", message };
}
