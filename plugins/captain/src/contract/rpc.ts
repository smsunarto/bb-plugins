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
  SECRET_STEP_STATUSES,
  stepOutcomeSchema,
  stepProgressSchema,
  stepsSchema,
} from "./steps.ts";
import { answerProblem, describeAnswerProblem } from "./ask-answer.ts";
import { captainIconSchema, iconChoiceSchema } from "./icon.ts";
import { LADDER_ROLES, ladderSchema, rungSchema } from "./ladder.ts";
import { BROWSER_SESSION_ID, checkLinkLabel, checkLinkUrl, LINK_URL_MAX } from "./link.ts";
import { ASK_KINDS, NOTE_KINDS } from "./queue.ts";
import { PLAN_FEEDBACK_MAX } from "./plan.ts";
import {
  shipDiffResultSchema,
  shipPathSchema,
  shipPreviewSchema,
  shipReviewResultSchema,
  shipPullRequestLinkSchema,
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

const threadId = z.string().regex(/^thr_[A-Za-z0-9_-]+$/u);
const askId = z.string().regex(/^a\d+$/u);
const defer = { snoozedUntil: z.number().nullable(), skipOrder: z.number().nullable() };

/** A banner link: checked again here, so no RPC reply can carry another scheme or host. */
const itemLink = z
  .object({
    url: z
      .string()
      .max(LINK_URL_MAX)
      .refine((url) => checkLinkUrl(url).ok, { message: "not an allowed banner link" }),
    label: z.string().refine((label) => checkLinkLabel(label).ok, {
      message: "not plain text of 1 to 24 columns",
    }),
    bbBrowser: z.boolean(),
  })
  .strict();

const browserSession = z
  .object({
    sessionId: z.string().regex(BROWSER_SESSION_ID),
    threadId,
    hostId: z.string().min(1).max(160),
    backend: z.enum(["desktop", "local"]),
  })
  .strict();

/** A pending secret request's names and purpose; never a value. */
const secretRequest = z
  .object({
    names: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u)).min(1),
    purpose: z.string().nullable(),
    path: z.string().max(4_000).optional(),
    count: z.number().int().positive().optional(),
  })
  .strict();

/** The open steps ask and step a pending secret request is bound to. */
const stepClaim = z.object({ askId, step: z.number().int().nonnegative() }).strict();
/** A bound secret step's request, as the crew read last saw it by id. */
const secretStepState = z
  .object({
    askId,
    step: z.number().int().nonnegative(),
    threadId: z.string(),
    interaction: z.string(),
    status: z.enum(SECRET_STEP_STATUSES),
  })
  .strict();

/** A pending sudo approval's command, machine and purpose; never the password. */
const sudoRequest = z
  .object({
    command: z.string().min(1).max(400),
    host: z.string().max(200).nullable(),
    purpose: z.string().max(400).nullable(),
  })
  .strict();

const askItem = z
  .object({
    kind: z.literal("ask"),
    key: z.string(),
    id: askId,
    askKind: z.enum(ASK_KINDS),
    text: z.string(),
    detail: z.string(),
    options: z.array(z.string()),
    optionDetails: z.array(z.string().nullable()).optional(),
    task: z.string().nullable(),
    since: z.number(),
    answer: z.string().nullable(),
    feedback: z.string().nullable().optional(),
    head: z.string().nullable().optional(),
    verdict: z.enum(["passed", "skipped"]).nullable().optional(),
    shipPath: shipPathSchema.nullable().optional(),
    ship: shipPreviewSchema.nullable().optional(),
    messageSeq: z.number().int().nonnegative().nullable().optional(),
    captainProjectId: z.string().min(1).nullable().optional(),
    link: itemLink.nullable().optional(),
    browser: browserSession.nullable().optional(),
    steps: stepsSchema.optional(),
    stepProgress: stepProgressSchema.optional(),
    ...defer,
  })
  .strict();

const healthItem = z
  .object({
    kind: z.literal("health"),
    key: z.string(),
    title: z.string(),
    detail: z.string().nullable(),
    task: z.string().nullable(),
    since: z.number().nullable(),
    action: z
      .discriminatedUnion("kind", [
        z.object({ kind: z.literal("retry-thread"), threadId }).strict(),
        z.object({ kind: z.literal("retry-answer"), askId }).strict(),
        z.object({ kind: z.literal("open-thread"), threadId }).strict(),
      ])
      .nullable(),
    ...defer,
  })
  .strict();

const noteId = z.string().regex(/^n\d+$/u);

const noteItem = z
  .object({
    kind: z.literal("note"),
    key: z.string(),
    id: noteId,
    noteKind: z.enum(NOTE_KINDS),
    text: z.string(),
    detail: z.string(),
    task: z.string().nullable(),
    since: z.number(),
    messageSeq: z.number().int().nonnegative().nullable(),
    captainProjectId: z.string().min(1).nullable(),
    seenAt: z.number().nullable(),
    expiresAt: z.number().nullable(),
    link: itemLink.nullable().optional(),
    browser: browserSession.nullable().optional(),
    ...defer,
  })
  .strict();

const blockedItem = z
  .object({
    kind: z.literal("blocked"),
    key: z.string(),
    threadId,
    title: z.string(),
    interactionKind: z.string(),
    secret: secretRequest.nullable().optional(),
    claim: stepClaim.nullable().optional(),
    sudo: sudoRequest.nullable().optional(),
    plan: z.string().nullable().optional(),
    browser: browserSession.nullable().optional(),
    formIndex: z.number().int().nonnegative().optional(),
    task: z.string().nullable(),
    role: z.string().nullable(),
    since: z.number(),
    ...defer,
  })
  .strict();

/** A task or thread a Since you left count opens. */
const changeRef = z
  .object({
    task: z.string().nullable(),
    title: z.string().nullable(),
    threadId: threadId.nullable(),
  })
  .strict();

export const asksTag = (captainId: string) => `asks:${captainId}`;
export const crewTag = (captainId: string) => `crew:${captainId}`;
export const notesTag = (captainId: string) => `notes:${captainId}`;
export const activeTasksTag = (captainId: string) => `active-tasks:${captainId}`;
export const sinceTag = (captainId: string) => `since:${captainId}`;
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

/** Later and Skip may write only these `notices` keys; the check's own keys stay its own. */
export const DEFERRABLE_KEY = /^(ask|blocked|health):[A-Za-z0-9_:.-]{1,200}$/u;

/** A Captain's name: one line of at most this many characters. */
export const CAPTAIN_NAME_MAX = 80;

/** What a task's crew thread is doing, as the Overview's Tasks rows and header row label it. */
export const CREW_STATES = ["working", "needs-input", "errored", "idle"] as const;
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
    key: z.string(),
    title: z.string(),
    /** Tasks' status: backlog, todo, in_progress or in_review. */
    status: z.string(),
    /** Its review passed or was skipped: it waits only on shipping. */
    ready: z.boolean(),
    /** The crew thread on it, the live one first; null when none is attached. */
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

const adoptResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      task: z.string(),
      /** The task was created from the thread's title. */
      created: z.boolean(),
      /** Whether the contract was sent now or waits for the first tell. */
      detail: z.string(),
      /** What `dispatch --thread` prints as notes, such as a non-full permission mode. */
      warnings: z.array(z.string()),
    })
    .strict(),
  z.object({ ok: z.literal(false), blockers: z.array(blocker) }).strict(),
]);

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
    /**
     * The one-time placing of older tasks with their Captains: `pending`
     * while it runs, `failed` while it waits to retry. Until `ready`, older
     * tasks may be missing from `tasks`.
     */
    owners: z.enum(["ready", "pending", "failed"]),
  })
  .strict();

export const captainContract = defineRpcContract({
  /** Each dispatched role's model ladder, as Captain settings edit it. */
  ladders: {
    input: noInput,
    output: z.object({ roles: z.array(roleLadderSchema) }).strict(),
    tags: () => [LADDERS_TAG],
  },
  /** Save a role's ladder; null goes back to the default. */
  setLadder: {
    experimental_description:
      "Set the ordered provider, model and reasoning rungs a Captain crew role starts on and falls back through; null restores the default.",
    input: z.object({ role: z.enum(LADDER_ROLES), rungs: ladderSchema.nullable() }).strict(),
    output: roleLadderSchema,
  },
  /** Every live Captain's thread id: one shared read that tells the banner where to render. */
  captains: {
    input: noInput,
    output: z.object({ ids: z.array(threadId) }).strict(),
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
    input: z.object({ captainId: threadId }).strict(),
    output: z.object({ items: z.array(z.union([askItem, healthItem])) }).strict(),
    tags: ({ captainId }) => [asksTag(captainId)],
  },
  /** The Captain's notes still on the banner: answers, results and blockers, from `data.db`. */
  notes: {
    input: z.object({ captainId: threadId }).strict(),
    output: z.object({ items: z.array(noteItem) }).strict(),
    tags: ({ captainId }) => [notesTag(captainId)],
  },
  /** Crew paused on an interaction, and health rows: read live from bb and Tasks. */
  crew: {
    input: z.object({ captainId: threadId }).strict(),
    output: z
      .object({
        items: z.array(z.union([blockedItem, healthItem])),
        /**
         * Open browser sessions of crew whose task has an open access ask or
         * blocker note without one: the banner shows them on that item.
         */
        sessions: z
          .array(
            z
              .object({
                task: z.string(),
                browser: browserSession,
                replaces: z.array(z.string()).optional(),
              })
              .strict(),
          )
          .optional(),
        /** Each bound secret step's request status, read by its id; absent when none is bound. */
        secretSteps: z.array(secretStepState).optional(),
      })
      .strict(),
    tags: ({ captainId }) => [crewTag(captainId)],
  },
  /**
   * The Captain's identity and live crew threads for the thread header row:
   * shares the server's in-flight crew read and refreshes on crew, icon, and
   * Captain changes.
   */
  crewRoster: {
    input: z.object({ captainId: threadId }).strict(),
    output: crewRosterSchema,
    tags: ({ captainId }) => [crewTag(captainId), iconTag(captainId), CAPTAINS_TAG],
  },
  /**
   * The Overview's Tasks: the open tasks this Captain owns in its repos (ones it
   * created, dispatched or claimed), those waiting on the user first, each with
   * its crew thread. Carries the crew tag, so a crew change refreshes it with
   * the banner.
   */
  tasks: {
    input: z.object({ captainId: threadId }).strict(),
    output: captainTasksOutput,
    tags: ({ captainId }) => [crewTag(captainId)],
  },
  /**
   * The banner's narrow Tasks read: only `in_progress` and `in_review` tasks
   * this Captain owns, with their crew threads. Uses its own watch tag so the
   * banner never starts Overview's full open-tasks read or re-reads backlog/todo
   * on crew events.
   */
  activeTasks: {
    input: z.object({ captainId: threadId }).strict(),
    output: captainTasksOutput,
    tags: ({ captainId }) => [activeTasksTag(captainId), crewTag(captainId)],
  },
  /** The Overview's Drive: its top-level files first, then the most recently changed. */
  drive: {
    input: z.object({ captainId: threadId }).strict(),
    output: z
      .object({
        /** Every file in the Drive, of which `files` is the first slice. */
        total: z.number().int().nonnegative(),
        /** The listing stopped at its bound: there are more files than `total`. */
        truncated: z.boolean(),
        files: z.array(driveFile),
        /** Where the Drive folder is, for opening it; null until the storage root is known. */
        folder: z.object({ hostId: z.string(), path: z.string() }).strict().nullable(),
      })
      .strict(),
    tags: ({ captainId }) => [driveTag(captainId)],
  },
  /** What changed since the stored last-seen time: transitions after it, not current state. */
  sinceYouLeft: {
    input: z.object({ captainId: threadId }).strict(),
    output: z
      .object({
        cutoff: z.number().nullable(),
        done: z.array(changeRef),
        ready: z.array(changeRef),
        failed: z.array(changeRef),
      })
      .strict(),
    tags: ({ captainId }) => [sinceTag(captainId)],
  },
  /** Answer an ask through the path `bb captain ask resolve` takes. */
  resolveAsk: {
    experimental_description:
      "Answer a Captain ask as the banner does: record it, post it on the task and send it to the Captain.",
    input: z
      .object({
        askId,
        // The rule in ask-answer.ts; omitted, the recorded answer is sent again.
        answer: z
          .string()
          .superRefine((raw, ctx) => {
            const problem = answerProblem(raw);
            if (problem !== null)
              ctx.addIssue({ code: "custom", message: describeAnswerProblem(problem) });
          })
          .optional(),
        /** A plan ask's Request changes text; it may span lines. */
        feedback: z.string().trim().min(1).max(PLAN_FEEDBACK_MAX).optional(),
      })
      .strict(),
    output: z
      .object({ state: z.enum(["answered", "undelivered"]), warnings: z.array(z.string()) })
      .strict(),
  },
  /**
   * Save the user's move through a steps ask: the step shown and, optionally,
   * one step's outcome. A secret step's `sent` is never the user's to mark:
   * the crew read records it once bb shows the bound request submitted.
   */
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
  /**
   * Finish a steps ask: answer it with one line built from its saved outcomes.
   * On a finished ask whose answer did not reach the Captain, send it again.
   */
  finishSteps: {
    experimental_description:
      "Finish a Captain steps ask once every step is done: answers it with a line summarising each step's outcome. An undelivered answer is retried by ask id through resolveAsk.",
    input: z.object({ askId }).strict(),
    output: z
      .object({ state: z.enum(["answered", "undelivered"]), warnings: z.array(z.string()) })
      .strict(),
  },
  /**
   * Later hides an item until `until` (an hour when omitted; null unsnoozes it);
   * Skip moves it to the back of the queue and takes no `until`.
   */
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
  /**
   * Dismiss an ask, a crew row or a health row from the banner, once its Undo
   * window has passed in the client. An ask closes as dismissed ("not now",
   * never an answer or Ship approval) and its Captain is woken at once; a
   * crew row is hidden while its interaction id is pending (`threadId` names
   * the thread it is pending on) and is never answered, denied or cancelled;
   * a health row is hidden by its key. Notes take `dismissNote`. Refused,
   * writing nothing, when the row is not showing on this live Captain's banner.
   */
  dismiss: {
    experimental_description:
      "Dismiss a Captain banner ask, crew row or health row, as its Dismiss button does. A dismissed ask is not now, never an answer.",
    input: z
      .object({
        captainId: threadId,
        key: z.string().regex(DEFERRABLE_KEY),
        threadId: threadId.optional(),
      })
      .strict(),
    output: z.object({ dismissedAt: z.number() }).strict(),
  },
  /** Take a note off the banner for good: Dismiss. */
  dismissNote: {
    experimental_description: "Dismiss a Captain banner note, as its Dismiss button does.",
    input: z.object({ captainId: threadId, noteId }).strict(),
    output: z.object({ dismissedAt: z.number() }).strict(),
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
  /** Record once that the user had a note open on a visible banner; starts its seen expiry. */
  seeNote: {
    input: z.object({ captainId: threadId, noteId }).strict(),
    output: z.object({ seenAt: z.number().nullable() }).strict(),
  },
  /** Advance the Since you left cutoff: on Mark seen, or when the pane is hidden. */
  markSeen: {
    input: z.object({ captainId: threadId, client: z.string().min(1).max(64) }).strict(),
    output: z.object({ at: z.number() }).strict(),
  },
  /**
   * How many items each Captain's Needs you banner holds, for a thread list's
   * rows: one batched read over every row's thread id; 0 for a thread that is
   * not a live Captain. Each row refreshes with its Captain's banner reads.
   */
  needsYou: {
    experimental_description:
      "Count the Needs you items for each thread id that is a live Captain, as its banner counts them; 0 for any other thread.",
    input: z.object({ keys: z.array(z.string().min(1).max(200)).max(500) }).strict(),
    output: z.record(z.string(), z.number().int().nonnegative()),
    // Blocker notes count too; they refresh under asksTag (`server/notes.ts`).
    keyTags: (captainId) => [asksTag(captainId), crewTag(captainId)],
  },
  /** Start a Captain as `bb captain new` does, with its first message from `first-turn`. */
  newCaptain: {
    experimental_description:
      "Start a Captain thread directing the given bb projects, as `bb captain new --name --repo` does; a live name converges that Captain. Refusals list every blocker and change nothing.",
    input: z
      .object({
        name: z.string().max(200),
        repos: z.array(z.string().min(1).max(200)).max(50),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z
        .object({
          ok: z.literal(true),
          threadId,
          state: z.enum(["started", "exists"]),
          warnings: z.array(z.string()),
        })
        .strict(),
      z.object({ ok: z.literal(false), blockers: z.array(blocker) }).strict(),
    ]),
  },
  /**
   * The Captain each thread is live crew of on a task, keyed by thread id; null
   * for any other thread: its role record from `data.db`, else a live Tasks
   * attachment under a Captain parent. One batched read for the thread menu rows.
   */
  crewOf: {
    input: z.object({ keys: z.array(z.string().min(1).max(200)).max(500) }).strict(),
    output: z.record(z.string(), threadId.nullable()),
    keyTags: (key) => [crewOfTag(key)],
  },
  /** The Captains, open tasks and roles the Adopt into Captain dialog offers for one thread. */
  adoptOptions: {
    /** `open` numbers each opening of the dialog, so each one reads fresh rather than from cache. */
    input: z.object({ threadId, open: z.number().int().nonnegative() }).strict(),
    output: adoptOptionsSchema,
    tags: () => [CAPTAINS_TAG],
  },
  /** Adopt a thread into a Captain's crew as `bb captain dispatch <task> --role <role> --thread` does. */
  adopt: {
    experimental_description:
      "Bring an existing thread into a Captain's crew on a task, as `bb captain dispatch <task> --role <role> --thread <id>` does; a new task is created from the given title first. Refusals list every blocker and change nothing.",
    input: adoptInputSchema,
    output: adoptResultSchema,
  },
  /**
   * Each live Captain's sidebar icon, for a thread list's rows: one batched
   * read over the rows' thread ids. Every key gets an entry, null for a thread
   * that is not a live Captain (an archived one, or any other), so the list
   * keeps its own lead for that row. bb fails a keyed read that omits a key.
   */
  icons: {
    experimental_description:
      "Read the sidebar icon of each thread id: a live Captain's default glyph, bb icon name, or image data URL; null for any other thread.",
    input: z.object({ keys: z.array(z.string().min(1).max(200)).max(500) }).strict(),
    output: z.record(z.string(), captainIconSchema.nullable()),
    keyTags: (captainId) => [iconTag(captainId)],
  },
  /** Every live Captain with its name and icon, for the icon setter in settings. */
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
  /**
   * The Overview's Routines: every routine from `data.db`, each with its live
   * schedule from Automations. A row Automations does not answer in time comes
   * back with `automation: null` and why, so the list never waits on it.
   */
  routines: {
    input: z.object({ captainId: threadId }).strict(),
    output: z
      .object({
        routines: z.array(routineRowSchema),
        /** The bb server's time zone: a one-shot's time and a CLI cron default to it. */
        serverTimezone: z.string(),
      })
      .strict(),
    tags: ({ captainId }) => [routinesTag(captainId)],
  },
  /** Curated routines the New routine form offers to start from; one fills the form, never saves. */
  routinePresets: {
    input: z.object({}).strict(),
    output: z.object({ presets: z.array(routinePresetSchema) }).strict(),
  },
  /** One routine's newest runs, newest first. */
  routineRuns: {
    input: z
      .object({
        captainId: threadId,
        routineId,
        limit: z.number().int().min(1).max(ROUTINE_RUNS_KEPT).optional(),
      })
      .strict(),
    output: z.object({ runs: z.array(routineRunSchema) }).strict(),
    tags: ({ captainId }) => [routinesTag(captainId)],
  },
  /** One requested Test, independent of the visible history window. */
  routineRun: {
    input: z.object({ captainId: threadId, routineId, runId: z.string().min(1) }).strict(),
    output: z.object({ run: routineRunSchema.nullable() }).strict(),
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
  /** Set a Captain's sidebar icon, as `bb captain icon` does; null goes back to the default. */
  setIcon: {
    experimental_description:
      "Set a live Captain's sidebar icon to a bb icon name or an image data URL; null restores the default Captain glyph.",
    input: z.object({ captainId: threadId, icon: iconChoiceSchema }).strict(),
    output: captainIconSchema,
  },
  /** Live review data for one ship ask at its exact recorded head: PR/target, commits, files, review rounds, CI checks, and head-moved status. */
  shipReview: {
    input: z.object({ captainId: threadId, askId }).strict(),
    output: shipReviewResultSchema,
    tags: ({ captainId }) => [asksTag(captainId)],
  },
  /**
   * A ship ask's whole task title, read once from Tasks, for a banner whose
   * ask text the 80-character cut ended and whose task is not in its
   * `activeTasks` read. Null when the ask is not this Captain's ship ask, has
   * no task, or Tasks cannot be read.
   */
  shipTaskTitle: {
    input: z.object({ captainId: threadId, askId }).strict(),
    output: z.object({ title: z.string().nullable() }).strict(),
  },
  /** Unified file patch(es) for one ship ask at its exact recorded head: one file when `path` is named, or all files when null. */
  shipDiff: {
    input: z
      .object({
        captainId: threadId,
        askId,
        path: z.string().min(1).max(1024).nullable(),
      })
      .strict(),
    output: shipDiffResultSchema,
  },
});

export type CaptainContract = typeof captainContract;
export type AdoptOptions = z.infer<typeof adoptOptionsSchema>;
export type RoutinePreset = z.infer<typeof routinePresetSchema>;
export type AdoptInput = z.infer<typeof adoptInputSchema>;
export type AdoptResult = z.infer<typeof adoptResultSchema>;
export type ChangeRef = z.infer<typeof changeRef>;
export type CaptainTaskItem = z.infer<typeof captainTask>;

/**
 * A ready task whose crew, if any, sits idle: only shipping is left. The
 * banner labels it "Ready" (in full, "Waiting on ship") and opens its change; the server looks
 * up `sourceControl` only for these rows.
 */
export function isWaitingOnShip(task: Pick<CaptainTaskItem, "ready" | "crew">): boolean {
  return task.ready && (task.crew === null || task.crew.state === "idle");
}
export type CrewRosterMember = z.infer<typeof crewRosterMemberSchema>;
export type CrewRoster = z.infer<typeof crewRosterSchema>;
export type DriveFileItem = z.infer<typeof driveFile>;
export type RoutineDraft = z.infer<typeof routineDraftSchema>;
export type SaveRoutineResult = z.infer<typeof saveRoutineResultSchema>;
export type RoutineRow = z.infer<typeof routineRowSchema>;
