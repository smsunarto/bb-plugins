import { previewFailure } from "./preview.ts";
import { taskUrlField } from "./task-url.ts";
/**
 * The app ↔ server contract for the Needs you banner. Reads are tagged; the
 * server invalidates the tags wherever the data changes, so a CLI `ask`, the
 * banner's own answer and the background check all refresh every banner once.
 *
 * Asks read from `data.db` alone, so they show even while Tasks is slow; the
 * crew read, which waits on bb and Tasks, comes separately.
 */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  askIdSchema as askId,
  secretStepStateSchema,
  stepOutcomeSchema,
  stepProgressSchema,
} from "./steps.ts";
import { answerProblem, describeAnswerProblem, PLAN_FEEDBACK_MAX } from "./ask-answer.ts";
import { captainIconSchema, iconChoiceSchema } from "./icon.ts";
import { LADDER_ROLES, ladderSchema, rungSchema } from "./ladder.ts";
import { BROWSER_SESSION_ID, threadIdSchema as threadId } from "./link.ts";
import {
  askItemSchema as askItem,
  blockedItemSchema as blockedItem,
  deferFields as defer,
  healthItemSchema as healthItem,
  noteIdSchema as noteId,
  noteItemSchema as noteItem,
  taskSessionSchema,
} from "./queue.ts";
import {
  shipPullRequestLinkSchema,
  shipReviewResultSchema,
  shipSourceControlLinkSchema,
} from "./ship.ts";
import {
  ROUTINE_ACTIONS,
  ROUTINE_INSTRUCTION_MAX,
  ROUTINE_NAME_MAX,
  ROUTINE_RUNS_KEPT,
  routineRunSchema,
  routinesTag,
  routineViewSchema,
} from "./routines.ts";

export const asksTag = (captainId: string) => `asks:${captainId}`;
export const crewTag = (captainId: string) => `crew:${captainId}`;
export const notesTag = (captainId: string) => `notes:${captainId}`;
export const activeTasksTag = (captainId: string) => `active-tasks:${captainId}`;
export const driveTag = (captainId: string) => `drive:${captainId}`;
export const CAPTAINS_TAG = "captains";
export const iconTag = (captainId: string) => `icon:${captainId}`;
/** Any Captain's icon changed: the settings list reads every one. */
export const ICONS_TAG = "icons";
/**
 * Which live Captains are hidden from the sidebar: a hide or unhide invalidates
 * only this, so reads of the whole roster (adopt options, crew) stay put.
 */
export const HIDDEN_CAPTAINS_TAG = "hidden-captains";
export const LADDERS_TAG = "ladders";

/** The longest title a task made from a thread's title may have. */
export const ADOPT_TITLE_MAX = 200;

/** A thread's crew record, for the Adopt menu item: which Captain it is crew of, on a task. */
export const crewOfTag = (threadId: string) => `crew-of:${threadId}`;

const imageResult = z.strictObject({ captainId: threadId, id: z.string().max(64) });

/** Later and Skip may write only these `notices` keys; the check's own keys stay its own. */
export const DEFERRABLE_KEY = /^(ask|blocked|health):[A-Za-z0-9_:.-]{1,200}$/u;
/** Banner Dismiss accepts deferrable keys plus notes (`note:n1`). */
export const DISMISSABLE_KEY = /^(?:(?:ask|blocked|health):[A-Za-z0-9_:.-]{1,200}|note:n\d+)$/u;

/** A Captain's name: one line of at most this many characters. */
export const CAPTAIN_NAME_MAX = 80;

/** What a task's crew thread is doing, as the Overview's Tasks rows and header row label it. */
export const CREW_STATES = ["working", "needs-input", "errored", "stopped", "idle"] as const;
export type CrewState = (typeof CREW_STATES)[number];

/** One live crew member as the Captain/Crew thread header row lists it. */
const crewRosterMemberSchema = z
  .object({
    threadId,
    title: z.string(),
    /** The crew role's label, such as Implement or Review; null when not known. */
    role: z.string().nullable(),
    /** Attached task key, such as BBP-44; null when none is attached or Tasks is unavailable. */
    task: z.string().nullable(),
    /** Attached task title; null when none is attached or Tasks is unavailable. */
    taskTitle: z.string().nullable(),
    state: z.enum(CREW_STATES),
    updatedAt: z.number(),
  })
  .strict();

const crewRosterSchema = z
  .object({
    captain: z
      .object({
        threadId,
        name: z.string(),
        icon: captainIconSchema,
      })
      .strict(),
    members: z.array(crewRosterMemberSchema),
  })
  .strict();

/** One open task of the Captain's repos as the Overview's Tasks section lists it. */
const captainTask = z
  .object({
    taskUrl: taskUrlField,
    key: z.string(),
    title: z.string(),
    /** Tasks' status: backlog, todo, in_progress or in_review. */
    status: z.string(),
    /** Its review passed or was skipped: it waits only on shipping. */
    ready: z.boolean(),
    /**
     * What became of its last review: it found something, and no crew has reported since; it
     * passed, and crew was told or reported since, so the change may have moved on; or it passed
     * and the user answered Ship. Absent for a task that is none of these.
     */
    review: z.enum(["findings", "reopened", "approved"]).optional(),
    /** A low-priority follow-up not started: filed for later. Absent from older servers. */
    parked: z.boolean().optional(),
    /** The first line of its latest report. */
    report: z.string().optional(),
    /** The crew thread on it: a busy or stopped one, else the last to be told or to report; null when none is attached. */
    crew: z
      .object({
        threadId,
        /** The crew role's label, such as Implement; null when it is not known. */
        role: z.string().nullable(),
        state: z.enum(CREW_STATES),
        /** When its current stretch began: its last tell or its last report, whichever is later. */
        since: z.number().nullable().optional(),
        /** When it last posted a report; null when it never has. */
        reportedAt: z.number().nullable().optional(),
      })
      .strict()
      .nullable(),
    updatedAt: z.number(),
    /**
     * Where a ready task's change is reviewed, from its ship ask's snapshot:
     * Source Control's change page, or the PR or pinned compare on GitHub.
     * Only the banner's active read sets it; absent when no link resolves.
     */
    sourceControl: shipSourceControlLinkSchema.optional(),
    /**
     * The GitHub PRs a ready task may ship, the one to link first. One PR
     * when the ship-ask snapshot at its reviewed head pins it; several when
     * no single PR is known to match that head, each an open candidate. Only
     * the banner's active read sets it; absent for a direct ship or no PR.
     */
    pullRequests: z.array(shipPullRequestLinkSchema).min(1).optional(),
  })
  .strict();

/** A Drive card previews at most this many bytes of its file's head. */
export const DRIVE_EXCERPT_BYTES = 1_200;

/** One Drive file as an Overview card shows it. */
const driveFile = z
  .object({
    /** Drive-relative, `/`-separated. */
    path: z.string(),
    name: z.string(),
    /** The folder it sits in, Drive-relative; null at the top level. */
    folder: z.string().nullable(),
    modifiedAt: z.number(),
    /** The file's head, for a Markdown or text preview; null for other files. */
    excerpt: z.string().max(DRIVE_EXCERPT_BYTES).nullable(),
  })
  .strict();

/** Why `new` refused, and the command or step that clears it. */
const blocker = z.object({ reason: z.string(), fix: z.string() }).strict();

const roleLadderSchema = z
  .object({
    role: z.enum(LADDER_ROLES),
    label: z.string(),
    rungs: z.array(rungSchema),
    /** False while the role runs on the default ladder. */
    custom: z.boolean(),
    defaults: z.array(rungSchema),
  })
  .strict();

const taskKey = z
  .string()
  .trim()
  .regex(/^[A-Za-z][A-Za-z0-9]{0,9}-\d+$/u);

/** A curated routine: a name, a schedule and an instruction the form fills in. */
const routinePresetSchema = z
  .object({
    key: z.string(),
    name: z.string().max(ROUTINE_NAME_MAX),
    /** One line on what it does and when, for the preset card. */
    description: z.string(),
    cron: z.string(),
    instruction: z.string().max(ROUTINE_INSTRUCTION_MAX),
  })
  .strict();

/** What the Adopt into Captain dialog picks from, read when it opens. */
const adoptOptionsSchema = z
  .object({
    thread: z.object({ id: threadId, title: z.string(), projectId: z.string() }).strict(),
    captains: z.array(
      z
        .object({
          id: threadId,
          name: z.string(),
          repos: z.array(
            z.object({ key: z.string(), name: z.string(), bbProjectId: z.string() }).strict(),
          ),
          /** Open tasks in its repos. */
          tasks: z.array(
            z
              .object({
                key: z.string(),
                taskUrl: taskUrlField,
                title: z.string(),
                status: z.string(),
                /** Roles another live thread already holds on this task; adopting into one is refused. */
                held: z.array(z.enum(LADDER_ROLES)),
              })
              .strict(),
          ),
          /** Why this thread cannot join this Captain; empty when it can. */
          blockers: z.array(blocker),
        })
        .strict(),
    ),
    roles: z.array(z.object({ value: z.enum(LADDER_ROLES), label: z.string() }).strict()),
    /** Tasks did not answer: tasks are missing, and only Captains and repos show. */
    tasksError: z.string().nullable(),
    /** Tasks is still loading some of the tasks; the read refreshes once they arrive. */
    loading: z.literal(true).optional(),
    /**
     * The live Captain the thread is crew of now, if any. Adopting into another
     * Captain moves it there (`adopt` with `moveFrom`).
     */
    current: z.object({ id: threadId, name: z.string() }).strict().nullable(),
  })
  .strict();

/** What the user wants the Captain to do with an adopted thread; one line. */
export const ADOPT_GOAL_MAX = 500;

const adoptInputSchema = z
  .object({
    captainId: threadId,
    threadId,
    role: z.enum(LADDER_ROLES),
    task: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("existing"), key: taskKey }).strict(),
      z
        .object({
          kind: z.literal("new"),
          projectKey: z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/u),
          title: z
            .string()
            .trim()
            .min(1)
            .max(ADOPT_TITLE_MAX)
            .regex(/^[^\r\n]+$/u),
        })
        .strict(),
    ]),
    /** Sent to the Captain once the thread is crew, so it acts on it. */
    goal: z
      .string()
      .trim()
      .max(ADOPT_GOAL_MAX)
      .regex(/^[^\r\n]*$/u)
      .optional(),
    /**
     * The Captain the thread is crew of now, when the user chose to move it:
     * refused if the thread has moved since the dialog read it.
     */
    moveFrom: threadId.optional(),
  })
  .strict();

const okOrBlockers = <T extends z.ZodRawShape>(fields: T) =>
  z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), ...fields }).strict(),
    z.object({ ok: z.literal(false), blockers: z.array(blocker) }).strict(),
  ]);

const captainInput = z.object({ captainId: threadId }).strict();
const keysInput = z.object({ keys: z.array(z.string().min(1).max(200)).max(500) }).strict();
const resolveOutput = z
  .object({ state: z.enum(["answered", "undelivered"]), warnings: z.array(z.string()) })
  .strict();

const adoptResultSchema = okOrBlockers({
  taskUrl: taskUrlField,
  task: z.string(),
  created: z.boolean(),
  detail: z.string(),
  warnings: z.array(z.string()),
});

const routineId = z.string().regex(/^r\d+$/u);

/**
 * What the form saves. Loose on purpose: the server parses it with the CLI's
 * rules, so a refusal comes back in its words rather than as a schema error.
 */
const routineDraftSchema = z
  .object({
    name: z.string().max(ROUTINE_NAME_MAX * 4),
    instruction: z.string().max(ROUTINE_INSTRUCTION_MAX * 2),
    schedule: z.union([
      z.object({ cron: z.string().max(200), timezone: z.string().max(200) }).strict(),
      z.object({ at: z.number() }).strict(),
    ]),
  })
  .strict();

const saveRoutineResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), routine: routineViewSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      blockers: z.array(blocker),
      /** The routine changed since the form opened; nothing was saved. */
      stale: z.boolean(),
    })
    .strict(),
]);

/**
 * A routine as the Overview lists it: its stored fields at once, with the
 * live schedule last read from Automations. `scheduleLoading` holds until
 * the first read for it answers; the read refreshes the list when it does.
 */
const routineRowSchema = routineViewSchema.extend({ scheduleLoading: z.boolean() }).strict();

/**
 * A method that takes no input. The app sends `{}`; bb's CLI, `callRpc` and a
 * bare `call(method)` send JSON `null`. Both are accepted.
 */
const noInput = z.union([z.object({}).strict(), z.null()]);

const captainTasksOutput = z
  .object({
    /** The first rows of the whole ranked set. */
    tasks: z.array(captainTask),
    /** Every matching task of this Captain's read, of which `tasks` is the first slice. */
    total: z.number().int().nonnegative(),
    /** A repo had more matching tasks than its read bound: `total` is a floor. */
    truncated: z.boolean(),
    /** Why the crew could not be read; the tasks are listed without it. */
    crewError: z.string().nullable(),
    /** Repos whose tasks could not be read, by Tasks project name; the others are listed. */
    unavailable: z.array(z.string()),
    /** Tasks is still loading a repo's tasks: the rows are not all of them yet. */
    loading: z.literal(true).optional(),
  })
  .strict();

export const recoveryScope = z
  .object({
    incident: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u),
    action: z.enum(["resume-cutover"]),
    head: z.string().regex(/^[a-f0-9]{40}$/u),
    expiresAt: z.number().int().positive().max(8640000000000000),
  })
  .strict();
export const recoveryAnswer = recoveryScope.extend({
  id: z.string().uuid(),
  /** The stored decision's own action, matched against its row. */
  action: z.string(),
  answer: z.enum(["approved", "rejected"]),
});
export type RecoveryAnswer = z.infer<typeof recoveryAnswer>;
const maintenanceStatusSchema = z.object({
  enabled: z.boolean(),
  actor: z.string().nullable(),
  reason: z.string().nullable(),
  at: z.number().nullable(),
  blocked: z.string(),
  operator: z.string(),
  stage: z.string(),
  pending: z.object({
    reports: z.number(),
    answers: z.number(),
    recoveries: z.number(),
    missedSchedules: z.number(),
  }),
  decisions: z.array(
    recoveryScope.extend({
      id: z.string(),
      /** Any text: a stored decision may name an action Captain no longer has. */
      action: z.string(),
      state: z.enum(["open", "approved", "rejected", "cancelled", "expired"]),
    }),
  ),
});
export type MaintenanceStatus = z.infer<typeof maintenanceStatusSchema>;

export type RecoveryDecision = MaintenanceStatus["decisions"][number];

export const captainContract = defineRpcContract({
  /** Each dispatched role's model ladder, as Captain settings edit it. */
  retryObligation: {
    input: z
      .object({
        captainId: threadId,
        obligationKind: z.enum(["report", "routine"]),
        obligationId: z.string(),
      })
      .strict(),
    output: z.boolean(),
  },
  /** What keeps Captain from its tasks in Linear and how to fix it; null while connected. */
  linearProblem: {
    input: noInput,
    output: z.object({ reason: z.string(), fix: z.string() }).strict().nullable(),
  },
  ladders: {
    input: noInput,
    output: z
      .object({
        affectedCaptains: z.array(z.object({ threadId: threadId, name: z.string() })),
        roles: z.array(roleLadderSchema),
      })
      .strict(),
    tags: () => [LADDERS_TAG, CAPTAINS_TAG],
  },
  /** Save a role's ladder; null goes back to the default. */
  setLadder: {
    experimental_description:
      "Set the ordered provider, model and reasoning rungs a Captain crew role starts on and falls back through; null restores the default.",
    input: z.object({ role: z.enum(LADDER_ROLES), rungs: ladderSchema.nullable() }).strict(),
    output: roleLadderSchema,
  },
  maintenanceStatus: {
    input: noInput,
    output: maintenanceStatusSchema,
    tags: () => [CAPTAINS_TAG],
  },
  answerMaintenance: { input: recoveryAnswer, output: z.object({ ok: z.boolean() }) },
  /** Every live Captain's thread id: one shared read that tells the banner where to render. */
  captains: {
    input: noInput,
    output: z.object({ ids: z.array(threadId), maintenance: z.boolean().optional() }).strict(),
    tags: () => [CAPTAINS_TAG],
  },
  /**
   * The live Captains the user hid from the sidebar's main Captains list; gtd-sidebar
   * draws them in a Shelved group. Change its copy of this method when this one changes.
   * `captains` refreshes it when a Captain starts or is archived; a hide refreshes only it.
   */
  hiddenCaptains: {
    input: noInput,
    output: z.object({ ids: z.array(threadId) }).strict(),
    tags: () => [CAPTAINS_TAG, HIDDEN_CAPTAINS_TAG],
  },
  /** Hide a live Captain from the sidebar's main Captains list, or show it again. */
  setHidden: {
    experimental_description:
      "Hide a live Captain from the sidebar's main Captains list into its Shelved group, or show it again; nothing else about the Captain changes.",
    input: z.object({ captainId: threadId, hidden: z.boolean() }).strict(),
    output: z.object({ hidden: z.boolean() }).strict(),
  },
  /**
   * The bb projects the live Captains live in. t3-composer reads it to keep them out of
   * new-thread project choices; change its copy of this method when this one changes.
   */
  homeProjects: {
    input: noInput,
    output: z.object({ projectIds: z.array(z.string()) }).strict(),
    tags: () => [CAPTAINS_TAG],
  },
  /** The Captain's open asks and answers still sending, from `data.db` alone. */
  asks: {
    input: captainInput,
    output: z.object({ items: z.array(z.union([askItem, healthItem])) }).strict(),
    tags: ({ captainId }) => [asksTag(captainId)],
  },
  /** The Captain's notes still on the banner: answers, results and blockers, from `data.db`. */
  notes: {
    input: captainInput,
    output: z.object({ items: z.array(noteItem) }).strict(),
    tags: ({ captainId }) => [notesTag(captainId)],
  },
  /** Crew paused on an interaction, and health rows: read live from bb and Tasks. */
  crew: {
    input: captainInput,
    output: z
      .object({
        items: z.array(z.union([blockedItem, healthItem])),
        sessions: z.array(taskSessionSchema).optional(),
        secretSteps: z.array(secretStepStateSchema).optional(),
      })
      .strict(),
    tags: ({ captainId }) => [crewTag(captainId)],
  },
  crewRoster: {
    input: captainInput,
    output: crewRosterSchema,
    tags: ({ captainId }) => [crewTag(captainId), iconTag(captainId), CAPTAINS_TAG],
  },
  tasks: {
    input: captainInput,
    output: captainTasksOutput,
    tags: ({ captainId }) => [crewTag(captainId)],
  },
  activeTasks: {
    input: captainInput,
    output: captainTasksOutput,
    tags: ({ captainId }) => [activeTasksTag(captainId), crewTag(captainId)],
  },
  /** The Overview's Drive: its top-level files first, then the most recently changed. */
  drive: {
    input: captainInput,
    output: z
      .object({
        total: z.number().int().nonnegative(),
        truncated: z.boolean(),
        files: z.array(driveFile),
        folder: z.object({ hostId: z.string(), path: z.string() }).strict().nullable(),
      })
      .strict(),
    tags: ({ captainId }) => [driveTag(captainId)],
  },
  /** Answer an ask through the path `bb captain ask resolve` takes. */
  resolveAsk: {
    experimental_description:
      "Answer a Captain ask as the banner does: record it, post it on the task and send it to the Captain.",
    input: z
      .object({
        askId,
        answer: z
          .string()
          .superRefine((raw, ctx) => {
            const problem = answerProblem(raw);
            if (problem !== null)
              ctx.addIssue({ code: "custom", message: describeAnswerProblem(problem) });
          })
          .optional(),
        feedback: z.string().trim().min(1).max(PLAN_FEEDBACK_MAX).optional(),
      })
      .strict(),
    output: resolveOutput,
  },
  /**
   * Ship, wherever the user presses it. Each change is read again first, and one that something
   * speaks against (`shipHold`) stays open with the reason, unless the user had read just that.
   * The rest are answered Ship as `resolveAsk` does.
   */
  shipReady: {
    experimental_description:
      "Answer Ship to Captain ship questions. Each change is read again first, and one that does not pass stays open with the reason, unless seen is that reason and Ship can overrule it.",
    input: z
      .object({
        captainId: threadId,
        askIds: z.array(askId).min(1).max(50),
        /** What the user had read against the change as they pressed Ship; for one question alone. */
        seen: z.string().optional(),
      })
      .strict(),
    output: z
      .object({
        results: z.array(
          z
            .object({
              askId,
              state: z.enum(["answered", "undelivered", "stopped"]),
              /** Why it did not ship, or did not reach the Captain yet; null when it did. */
              reason: z.string().nullable(),
              failed: z.boolean().optional(),
              /** It can no longer ship: a new commit, or its pull request is merged or closed. */
              over: z.boolean().optional(),
              /** When this was read, by the clock of `shipReview`'s `readAt`. */
              at: z.number(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  moveSteps: {
    experimental_description:
      "Save a Captain steps ask's progress: the step shown and one step's outcome (opened, done or chose). A secret step's sent is recorded by the crew read once its bound request is submitted. Carries no secret value.",
    input: z
      .object({
        askId,
        at: z.number().int().nonnegative(),
        mark: z
          .object({ index: z.number().int().nonnegative(), outcome: stepOutcomeSchema })
          .strict()
          .optional(),
      })
      .strict(),
    output: z.object({ progress: stepProgressSchema }).strict(),
  },
  finishSteps: {
    experimental_description:
      "Finish a Captain steps ask once every step is done: answers it with a line summarising each step's outcome. An undelivered answer is retried by ask id through resolveAsk.",
    input: z.object({ askId }).strict(),
    output: resolveOutput,
  },
  defer: {
    input: z
      .object({
        captainId: threadId,
        key: z.string().regex(DEFERRABLE_KEY),
        action: z.enum(["later", "skip"]),
        until: z.number().nullable().optional(),
      })
      .strict(),
    output: z.object(defer).strict(),
  },
  dismiss: {
    experimental_description:
      "Dismiss a Captain banner ask, note, crew row or health row, as its Dismiss button does. A dismissed ask is not now, never an answer.",
    input: z
      .object({
        captainId: threadId,
        key: z.string().regex(DISMISSABLE_KEY),
        threadId: threadId.optional(),
      })
      .strict(),
    output: z.object({ dismissedAt: z.number() }).strict(),
  },
  /** Start a crew thread the user stopped again: at once, once bb can (`queued`), or not, as it no longer is (`already`). */
  continueCrew: {
    input: z.object({ threadId }).strict(),
    output: z.object({ state: z.enum(["continued", "queued", "already"]) }).strict(),
  },
  /**
   * Ask the crew thread that owns an ended browser session to open a new one
   * and report it again; sent once per session.
   */
  reopenBrowser: {
    input: z
      .object({ captainId: threadId, threadId, sessionId: z.string().regex(BROWSER_SESSION_ID) })
      .strict(),
    output: z.object({ state: z.enum(["sent", "already"]) }).strict(),
  },
  /** Record once that the user had these notes open on a visible banner; starts their seen expiry. */
  seeNote: {
    input: z.object({ captainId: threadId, noteIds: z.array(noteId).min(1).max(200) }).strict(),
    output: z.object({ seen: z.number().int().nonnegative() }).strict(),
  },
  needsYou: {
    experimental_description:
      "Count the Needs you items for each thread id that is a live Captain, as its banner counts them; 0 for any other thread. Until a Captain's crew is read, only its known items count.",
    input: keysInput,
    output: z.record(z.string(), z.number().int().nonnegative()),
    keyTags: (captainId) => [asksTag(captainId), crewTag(captainId)],
  },
  newCaptain: {
    experimental_description:
      "Start a Captain thread directing the given bb projects, as `bb captain new --name --repo` does; a live name converges that Captain. Refusals list every blocker and change nothing.",
    input: z
      .object({
        name: z.string().max(200),
        repos: z.array(z.string().min(1).max(200)).max(50),
      })
      .strict(),
    output: okOrBlockers({
      threadId,
      state: z.enum(["started", "exists"]),
      warnings: z.array(z.string()),
    }),
  },
  crewOf: {
    input: keysInput,
    output: z.record(z.string(), threadId.nullable()),
    keyTags: (key) => [crewOfTag(key)],
  },
  adoptOptions: {
    input: z.object({ threadId, open: z.number().int().nonnegative() }).strict(),
    output: adoptOptionsSchema,
    tags: () => [CAPTAINS_TAG],
  },
  adopt: {
    experimental_description:
      "Bring an existing thread into a Captain's crew on a task, as `bb captain dispatch <task> --role <role> --thread <id>` does; a new task is created from the given title first. Refusals list every blocker and change nothing.",
    input: adoptInputSchema,
    output: adoptResultSchema,
  },
  captainIcons: {
    input: noInput,
    output: z
      .object({
        captains: z.array(
          z.object({ threadId, name: z.string(), icon: captainIconSchema }).strict(),
        ),
      })
      .strict(),
    tags: () => [CAPTAINS_TAG, ICONS_TAG],
  },
  routines: {
    input: captainInput,
    output: z
      .object({
        routines: z.array(routineRowSchema),
        serverTimezone: z.string(),
      })
      .strict(),
    tags: ({ captainId }) => [routinesTag(captainId)],
  },
  routinePresets: {
    input: z.object({}).strict(),
    output: z.object({ presets: z.array(routinePresetSchema) }).strict(),
  },
  /** One routine's newest runs (newest first), or one requested Test run when `runId` is given. */
  routineRuns: {
    input: z
      .object({
        captainId: threadId,
        routineId,
        limit: z.number().int().min(1).max(ROUTINE_RUNS_KEPT).optional(),
        runId: z.string().min(1).optional(),
      })
      .strict(),
    output: z.object({ runs: z.array(routineRunSchema) }).strict(),
    tags: ({ captainId }) => [routinesTag(captainId)],
  },
  /** Pause, resume, run now (Test) or delete a routine, as `bb captain routine` does. */
  routineAction: {
    experimental_description:
      "Pause, resume, test-run or delete one of a Captain's routines, as `bb captain routine pause|resume|run|remove` does.",
    input: z.object({ captainId: threadId, routineId, action: z.enum(ROUTINE_ACTIONS) }).strict(),
    output: z
      .object({
        runId: z.string().nullable(),
        /** When the server accepted the action. */
        requestedAt: z.number(),
      })
      .strict(),
  },
  /**
   * Create a routine, or change one when given its id, with the CLI's
   * validation. Refusals list every blocker and change nothing.
   */
  saveRoutine: {
    experimental_description:
      "Create a Captain routine, or update one by id, as `bb captain routine add|update` does. Refusals list every blocker and change nothing.",
    input: z
      .object({
        captainId: threadId,
        routineId: routineId.optional(),
        /** The routine's `updatedAt` the form opened from; a later change refuses the save as stale. */
        updatedAt: z.number().optional(),
        routine: routineDraftSchema,
      })
      .strict(),
    output: saveRoutineResultSchema,
  },
  /** Set a Captain's icon, as `bb captain icon` does; null goes back to the default. */
  setIcon: {
    experimental_description:
      "Set a live Captain's icon, shown in its crew threads' Back to link, to a bb icon name or an image data URL; null restores the default Captain glyph.",
    input: z.object({ captainId: threadId, icon: iconChoiceSchema }).strict(),
    output: captainIconSchema,
  },
  /** Live review data for one ship ask at its exact recorded head: PR/target, commits, files, review rounds, CI checks, and head-moved status. */
  shipReview: {
    input: z.object({ captainId: threadId, askId }).strict(),
    output: shipReviewResultSchema,
    tags: ({ captainId }) => [asksTag(captainId)],
  },
  /** Whether the user's browser showed an image of an item's text, and if not, why. */
  itemImageResult: {
    input: z.discriminatedUnion("loaded", [
      imageResult.extend({ loaded: z.literal(true) }),
      imageResult.extend({ loaded: z.literal(false), reason: previewFailure }),
    ]),
    output: z.null(),
  },
  /** Fallback whole task title for older ship asks opened before `taskTitle` was stored on `ship_data`. */
  shipTaskTitle: {
    input: z.object({ captainId: threadId, askId }).strict(),
    output: z.object({ title: z.string().nullable() }).strict(),
  },
});

export type AdoptOptions = z.infer<typeof adoptOptionsSchema>;
export type RoutinePreset = z.infer<typeof routinePresetSchema>;
export type AdoptInput = z.infer<typeof adoptInputSchema>;
export type AdoptResult = z.infer<typeof adoptResultSchema>;
export type CaptainTaskItem = z.infer<typeof captainTask>;

/** A task whose review passed, with no crew at work on it. */
export const isReviewed = (task: Pick<CaptainTaskItem, "ready" | "crew">): boolean =>
  task.ready && (task.crew === null || task.crew.state === "idle");

/** A reviewed task whose change has not moved since: only shipping is left. */
export const isAtMerge = (task: Pick<CaptainTaskItem, "ready" | "crew" | "review">): boolean =>
  isReviewed(task) && task.review !== "reopened";

/** One that is the user's to ship. The banner labels it "Ready", in full "Waiting on ship". */
export const isWaitingOnShip = (
  task: Pick<CaptainTaskItem, "ready" | "crew" | "review">,
): boolean => isAtMerge(task) && task.review !== "approved";
export type CrewRosterMember = z.infer<typeof crewRosterMemberSchema>;
export type CrewRoster = z.infer<typeof crewRosterSchema>;
export type DriveFileItem = z.infer<typeof driveFile>;
export type RoutineDraft = z.infer<typeof routineDraftSchema>;
export type SaveRoutineResult = z.infer<typeof saveRoutineResultSchema>;
export type RoutineRow = z.infer<typeof routineRowSchema>;
