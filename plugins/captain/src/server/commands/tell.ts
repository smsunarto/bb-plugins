import { servedCrewContract } from "../served.ts";
import {
  recordOutcome,
  ISSUE_OPTION,
  batchTargets,
  requireTask,
  CAPTAIN_JSON_OPTIONS,
  runCaptainCommand,
  textOption,
  type CommandDeps,
} from "./deps.ts";
import { advanceRound, roundSeed, scopeReads } from "../rounds.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  crewOnTask,
  ownerRoute,
  isActive,
  readCrew,
  listChildren,
  recordCrewTasks,
  ruleLine,
  continueStopped,
  steerCrew,
  tasksOrRefuse,
  type CrewThread,
} from "../crew.ts";
import { Refusal, render, type Blocker, type Item } from "../output.ts";
import type { Captain } from "../registry.ts";
import { parseRole, ROLE_SPECS, type Role } from "../roles.ts";
import { disabledProviderRefusal, readProviderCatalog, type CatalogViews } from "../rung-checks.ts";
import { eligibleStall } from "../status.ts";
import { continueFix, STOPPED_REASON } from "../stopped.ts";
import type { CrewRule } from "../store.ts";
import { withDeadline, mapLimit, errorMessage } from "../deadline.ts";
import { adoptionContract } from "../adopt.ts";

const THREAD_ID = /^thr_[A-Za-z0-9_-]+$/u;

function tellTargets(
  args: string[] | undefined,
  issue: string | undefined,
  options: { all: boolean; stalled: boolean; rule: boolean; "if-stalled": boolean },
) {
  const targets = issue === undefined ? (args ?? []) : batchTargets(args, issue);
  if (issue !== undefined && (options.all || options.stalled))
    throw new Refusal([{ reason: "--issue requires one target", fix: "drop --all and --stalled" }]);
  if (
    options["if-stalled"] &&
    (options.rule ||
      options.all ||
      options.stalled ||
      !targets.length ||
      targets.some((t) => !THREAD_ID.test(t)))
  )
    throw new Refusal([
      {
        reason: "--if-stalled requires named crew threads",
        fix: "pass only eligible thread ids with --if-stalled",
      },
    ]);
  return targets;
}

async function resolveCrew(
  deps: CommandDeps,
  captain: Captain,
  targets: string[],
  options: { issue?: string; all: boolean; stalled: boolean },
  role: Role | null,
  blockers: Blocker[],
) {
  const refs = new Map<string, { id: string; key: string }>();
  for (const target of targets) {
    const role = deps.store.crewRole(target.trim());
    const owner = role && deps.registry.get(role.captainId);
    if (owner && owner.threadId !== captain.threadId) throw new Refusal([ownerRoute(owner)]);
  }
  if (deps.native || deps.store.liveCaptains().length > 1) {
    targets = [
      ...new Set(
        targets.map((raw) => (THREAD_ID.test(raw.trim()) ? raw.trim() : raw.trim().toUpperCase())),
      ),
    ];
    await mapLimit(
      targets.filter((k) => !THREAD_ID.test(k)),
      4,
      async (key) => {
        refs.set(key, await requireTask(deps, captain, key, options.issue));
      },
    );
  }
  const crew = await tasksOrRefuse(() => readCrew(deps, captain.threadId));
  return options.stalled
    ? crew.filter(
        (m) => eligibleStall(deps.store, m, deps.now()) && (role === null || m.role === role),
      )
    : pick(crew, targets, role, options.all, blockers, refs);
}

export function tellCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Steer crew threads with one message: named ones, every stalled one or all; --rule also adds it to CREW.md",
    positionals: [
      {
        name: "target",
        variadic: true,
        description:
          "Task keys or crew thread ids; a task reaches its live or errored crew threads",
      },
    ],
    options: {
      issue: ISSUE_OPTION,
      final: { type: "boolean", description: "Mark this Review recheck final" },
      role: {
        type: "string",
        placeholder: "role",
        description: "Only the thread with this role on each task, such as Implement",
      },
      all: { type: "boolean", description: "Every live crew thread" },
      continue: {
        type: "boolean",
        description:
          "Continue named crew the user stopped. Only when the user asked for that thread to go on; the message is optional",
      },
      "if-stalled": {
        type: "boolean",
        description:
          "Recheck named threads immediately before steering. Skip active work, forms and open asks.",
      },
      stalled: {
        type: "boolean",
        description:
          "Compatibility only. Prefer named eligible thread IDs. Skips pending interactions and open asks",
      },
      rule: {
        type: "boolean",
        description:
          "Append the message to CREW.md as a rule for every crew thread; idle crew get it atop their next message; owes no report",
      },
      message: {
        type: "string",
        stdin: true,
        placeholder: "text",
        description: "The message",
      },
      "message-file": {
        type: "string",
        placeholder: "path",
        description: "Read the message from this UTF-8 file on the invoking machine",
      },
      ...CAPTAIN_JSON_OPTIONS,
    },
    constraints: [{ kind: "at-most-one", options: ["message", "message-file"] }],
    run({ positionals, options }, ctx) {
      return runCaptainCommand(deps, "captain tell", ctx, options, async ({ captain }) => {
        const message = (
          await textOption(deps, ctx, options.message, options["message-file"], "--message-stdin")
        ).trim();
        const targets = tellTargets(positionals.target, options.issue, options);
        const blockers: Blocker[] = [];
        if (message === "" && !options.continue)
          blockers.push({ reason: "the message is empty", fix: "pass --message <text>" });
        if (options.continue && (options.rule || options["if-stalled"] || targets.length === 0))
          blockers.push({
            reason: "--continue takes the crew the user asked to go on, by name",
            fix: "pass task keys or thread ids, without --all, --stalled, --if-stalled or --rule",
          });
        blockers.push(
          ...selectorBlockers(targets.length > 0, options.all, options.stalled, options.rule),
        );
        const role = options.role === undefined ? null : parseRole(options.role);
        if (options.role !== undefined && role === null) {
          blockers.push({
            reason: `no role ${JSON.stringify(options.role)}`,
            fix: "pass --role Implement or Review",
          });
        }
        const driveDir = deps.registry.driveDir(captain.threadId);
        if (options.rule && driveDir === null)
          blockers.push({ reason: "the Captain's Drive is not known yet", fix: "bb host list" });
        if (blockers.length > 0) throw new Refusal(blockers);

        const chosen = await resolveCrew(deps, captain, targets, options, role, blockers);
        if (blockers.length > 0) throw new Refusal(blockers);

        const items: Item[] = [];
        let rule: CrewRule | null = null;
        if (options.rule && driveDir !== null) {
          items.push(appendRule(driveDir, message));
          // After CREW.md, so a rerun after a crash between the two converges.
          rule = deps.store.addRule(captain.threadId, message, deps.now());
        }
        const text = options.rule
          ? deps.files.read("rule-tell", { captain: JSON.stringify(captain.name), rule: message })
          : message || deps.files.read("continue");
        const notes =
          chosen.length === 0
            ? [options.stalled ? "no stalled crew to tell" : "no live crew to tell"]
            : [];
        const needsSend = chosen.some(
          (m) =>
            rule === null ||
            (!deps.store.ruleSeen(m.thread.id, rule.id) && isActive(m.thread.status)),
        );
        const catalog = needsSend ? await readProviderCatalog(deps.bb) : null;
        const reads = scopeReads(deps, captain);
        const guard = stallGuard(deps, captain, options.stalled || options["if-stalled"]);
        const outcomes = await mapLimit(chosen, 4, async (member): Promise<Item> => {
          try {
            const send = () =>
              options.continue
                ? continueMember(deps, captain, member, text, catalog)
                : tellMember(deps, captain, member, text, rule, catalog, options.final, reads, {
                    guard,
                    named: targets.length > 0 && !options["if-stalled"],
                  });
            const task = member.rows[0]?.task;
            // Hold the same lock as round writers until the delivered seed is saved.
            return await (task && shouldReview(rule, member)
              ? deps.taskGuard(deps.store.taskRef(task), send)
              : send());
          } catch (error) {
            if (chosen.length === 1) throw error;
            return error instanceof Refusal
              ? { id: member.thread.id, ok: false, state: "refused", blockers: error.blockers }
              : {
                  id: member.thread.id,
                  ok: false,
                  state: "failed",
                  detail: errorMessage(error),
                  data: { error: errorMessage(error) },
                };
          }
        });
        items.push(...outcomes);
        return render(items, options.json, notes);
      });
    },
  });
}

function skipTellItem(
  deps: CommandDeps,
  member: CrewThread,
  taskKey: string,
  label: string,
  rule: CrewRule | null,
  catalog: CatalogViews | null,
): Item | null {
  const data = { task: taskKey, role: label };
  if (rule !== null && deps.store.ruleSeen(member.thread.id, rule.id)) {
    return {
      id: member.thread.id,
      ok: true,
      state: "kept",
      detail: `${taskKey}  ${label}  already has this rule`,
      data,
    };
  }
  // Steering an idle thread would start a turn in every idle child;
  // the rule tops the next message Captain sends it instead.
  if (rule !== null && (member.thread.stopped || !isActive(member.thread.status))) {
    return {
      id: member.thread.id,
      ok: true,
      state: "queued",
      detail: `${taskKey}  ${label}  ${member.thread.stopped ? "stopped by the user" : "idle"}; gets it with its next message`,
      data,
    };
  }
  const disabled = disabledProviderRefusal(member.thread.providerId, catalog);
  if (disabled === null) return null;
  const enableFix = disabled.fix.replace(/, or use another rung$/u, "");
  const cmd = `bb captain dispatch ${taskKey === "-" ? "<task>" : taskKey} --role ${member.role === null ? "<role>" : label}`;
  return {
    id: member.thread.id,
    ok: false,
    state: "refused",
    detail: `${taskKey}  ${label}`,
    data: { ...data, providerId: member.thread.providerId },
    blockers: [
      {
        reason: disabled.reason,
        fix: `start a new thread with \`${cmd}\` (archive ${member.thread.id} first, or pass --again), or ${enableFix}`,
      },
    ],
  };
}

async function reviewMessage(
  deps: CommandDeps,
  captain: Captain,
  member: CrewThread,
  final: boolean,
  reads: ReturnType<typeof scopeReads>,
) {
  const row = member.rows[0];
  const round = row && deps.store.reviewRound(captain.threadId, row.task.id);
  if (!row || !round)
    throw new Refusal([
      { reason: "missing Review round", fix: "dispatch Review with the task branch first" },
    ]);
  if (round.reviewerThreadId !== member.thread.id)
    throw new Refusal([{ reason: "superseded reviewer", fix: "use " + round.reviewerThreadId }]);
  const task = await requireTask(
    deps,
    captain,
    row.task.key,
    deps.native ? round.taskId : undefined,
  );
  const next = await advanceRound(deps, captain, task, round, undefined, final, reads);
  return { text: roundSeed(deps, next), next: next === round ? null : next };
}
/** Share a fresh read only among sends that reach the guard together. */
function stallGuard(deps: CommandDeps, captain: Captain, enabled: boolean) {
  if (!enabled) return undefined;
  let pending: Promise<CrewThread[]> | undefined;
  return async (id: string) => {
    pending ??= readCrew(deps, captain.threadId).finally(() => {
      pending = undefined;
    });
    const member = (await pending).find((m) => m.thread.id === id);
    if (!member) return false;
    try {
      const fresh = await withDeadline(
        (signal) => deps.bb.sdk.threads.get({ threadId: id, signal }),
        5000,
      );
      if (
        fresh.archivedAt != null ||
        fresh.deletedAt != null ||
        fresh.parentThreadId !== captain.threadId ||
        fresh.status !== "idle"
      )
        return false;
      // Some SDK versions expose pending interactions only on listed threads.
      const thread =
        "hasPendingInteraction" in fresh && typeof fresh.hasPendingInteraction === "boolean"
          ? {
              ...member.thread,
              status: fresh.status,
              hasPendingInteraction: fresh.hasPendingInteraction,
            }
          : (await listChildren(deps.bb, captain.threadId, false)).find((t) => t.id === id);
      return !!thread && eligibleStall(deps.store, { ...member, thread }, deps.now());
    } catch {
      return false;
    }
  };
}
const shouldReview = (rule: CrewRule | null, member: CrewThread) =>
  rule === null && member.role === "review";
function tellContract(
  deps: CommandDeps,
  captain: Captain,
  member: CrewThread,
  taskKey: string,
  text: string,
) {
  // Adoption (no rung) always requires the explicit handoff. A reconciled
  // spawn may have received its fixed rules since the role was backfilled.
  const { crewRole, role } = member;
  const pending = crewRole?.contractSent === false && role !== null;
  const owed =
    pending &&
    (crewRole.rung === null ||
      !servedCrewContract(deps.store, member.thread.id, captain.threadId, role));
  const body = owed ? `${adoptionContract(deps, captain, role, taskKey)}\n\n---\n\n${text}` : text;
  return { body, owed, pending };
}

async function tellMember(
  deps: CommandDeps,
  captain: Captain,
  member: CrewThread,
  text: string,
  rule: CrewRule | null,
  catalog: CatalogViews | null,
  final: boolean,
  reads: ReturnType<typeof scopeReads>,
  /** `named` crew is refused with the reason a broad tell skips it for. */
  { guard, named }: { guard: ReturnType<typeof stallGuard>; named: boolean },
): Promise<Item> {
  const { taskKey, label } = memberLabels(member);
  const skipped = skipTellItem(deps, member, taskKey, label, rule, catalog);
  if (skipped !== null) return skipped;
  const held = heldTell(member.thread);
  if (held !== null) {
    if (named) throw new Refusal([held]);
    return {
      id: member.thread.id,
      ok: true,
      state: "skipped",
      detail: `${taskKey}  ${label}  ${held.reason}`,
      data: { task: taskKey, role: label, reason: held.reason },
    };
  }
  const review = shouldReview(rule, member)
    ? await reviewMessage(deps, captain, member, final, reads)
    : null;
  text = review?.text ?? text;
  let contract: ReturnType<typeof tellContract>;
  let rules: number;
  try {
    if (guard && !(await guard(member.thread.id)))
      return {
        id: member.thread.id,
        ok: true,
        state: "skipped",
        detail: "No longer eligible for a stall nudge",
      };
    contract = tellContract(deps, captain, member, taskKey, text);
    ({ rules } = await steerCrew(deps, captain, member.thread.id, contract.body, {
      told: rule ?? undefined,
    }));
  } catch (error) {
    return {
      id: member.thread.id,
      ok: false,
      state: "failed",
      detail: `${taskKey}  ${label}  ${(error as Error).message}`,
    };
  }
  if (review?.next) deps.store.saveRound(review.next, deps.now());
  const { owed, pending } = contract;
  if (pending) deps.store.setContractSent(member.thread.id);
  // A rule broadcast owes no report; any other tell does, from now.
  if (rule === null) {
    markReportDue(deps, captain.threadId, member);
    await recordOutcome(
      deps,
      captain.threadId,
      "tell",
      deps.now(),
      member.rows.map(({ task }) => task.id),
      member.thread.id,
    );
  }
  const extras = [
    owed ? "with contract" : null,
    rules === 0 ? null : `with ${rules} unseen rule${rules === 1 ? "" : "s"}`,
  ].filter((part) => part !== null);
  return {
    id: member.thread.id,
    ok: true,
    state: "told",
    detail: [`${taskKey}  ${label}`, ...extras].join("  "),
    data: { task: taskKey, role: label, contractSent: owed, rulesSent: rules },
  };
}

const memberLabels = (member: CrewThread) => ({
  taskKey: member.rows[0]?.task.key ?? "-",
  label: member.role === null ? "-" : ROLE_SPECS[member.role].label,
});

/** Why the Captain may not tell this thread anything now, or null. */
const heldTell = ({ id, stopped }: CrewThread["thread"]): Blocker | null =>
  stopped === false
    ? null
    : stopped
      ? { reason: STOPPED_REASON, fix: continueFix(id) }
      : { reason: "could not read whether the user stopped it", fix: "run the command again" };

/** `--continue`: the user asked, through the Captain, for a thread they stopped to go on. */
async function continueMember(
  deps: CommandDeps,
  captain: Captain,
  member: CrewThread,
  text: string,
  catalog: CatalogViews | null,
): Promise<Item> {
  const { taskKey, label } = memberLabels(member);
  const { id } = member.thread;
  const refused = skipTellItem(deps, member, taskKey, label, null, catalog);
  if (refused !== null) return refused;
  if (!(await continueStopped(deps, captain, id, text)))
    return { id, ok: true, state: "skipped", detail: `${taskKey}  ${label}  not stopped` };
  markReportDue(deps, captain.threadId, member);
  return { id, ok: true, state: "continued", detail: `${taskKey}  ${label}` };
}

/** Exactly one of targets, `--stalled` and `--all` names the crew; a rule is for all of them. */
function selectorBlockers(
  targets: boolean,
  all: boolean,
  stalled: boolean,
  rule: boolean,
): Blocker[] {
  const selectors = [targets, all, stalled].filter(Boolean).length;
  return [
    ...(selectors === 0
      ? [{ reason: "no crew named", fix: "pass task keys or thread ids, --stalled or --all" }]
      : []),
    ...(selectors > 1
      ? [
          {
            reason: "targets, --stalled and --all each name the crew",
            fix: "pass only one of them",
          },
        ]
      : []),
    ...(stalled && rule
      ? [
          {
            reason: "a rule is for every crew thread, not only the stalled ones",
            fix: "bb captain tell --all --rule",
          },
        ]
      : []),
  ];
}

const noCrewBlocker = (display: string, role: Role | null): Blocker => ({
  reason: `${display} has no live ${role === null ? "" : `${ROLE_SPECS[role].label} `}crew thread`,
  fix: `bb captain dispatch ${display} --role ${role === null ? "<role>" : ROLE_SPECS[role].label}`,
});

/** The crew threads a tell reaches, deduplicated; unresolved targets become blockers. */
function pick(
  crew: readonly CrewThread[],
  targets: readonly string[],
  role: Role | null,
  all: boolean,
  blockers: Blocker[],
  refs: Map<string, { id: string; key: string }>,
): CrewThread[] {
  const chosen = new Map<string, CrewThread>();
  const matches = all ? crew.filter((m) => role === null || m.role === role) : [];
  for (const m of matches) chosen.set(m.thread.id, m);
  for (const raw of targets) {
    const target = raw.trim();
    if (THREAD_ID.test(target)) {
      const member = crew.find((entry) => entry.thread.id === target);
      if (member) chosen.set(member.thread.id, member);
      else
        blockers.push({
          reason: `${target} is not live crew of this Captain`,
          fix: "bb captain status --all",
        });
      continue;
    }
    const key = target.toUpperCase();
    const members = crewOnTask(crew, refs.get(key) ?? key, role ?? undefined, {
      includeErrored: true,
    });
    if (members.length === 0) blockers.push(noCrewBlocker(refs.get(key)?.key ?? key, role));
    for (const member of members) chosen.set(member.thread.id, member);
  }
  return [...chosen.values()];
}

/** Append a rule to CREW.md once: a rerun with the same text appends nothing. */
function appendRule(driveDir: string, rule: string): Item {
  mkdirSync(driveDir, { recursive: true });
  const path = join(driveDir, "CREW.md");
  // Read the disk, not the Drive cache: this read decides a write.
  const current = readFileSync(path, { encoding: "utf8", flag: "a+" });
  const line = ruleLine(rule);
  if (current.includes(line))
    return { id: "CREW.md", ok: true, state: "kept", detail: "rule already there" };
  // Appending, not rewriting, so two tells never drop each other's rule.
  appendFileSync(path, `${current === "" || current.endsWith("\n") ? "" : "\n"}${line}\n`);
  return { id: "CREW.md", ok: true, state: "appended", detail: rule.split("\n")[0] ?? "" };
}

function markReportDue(deps: CommandDeps, captainId: string, member: CrewThread): void {
  const now = deps.now();
  if (member.crewRole !== null) {
    deps.store.setReportDue(member.thread.id, now);
    return;
  }
  // A child with no row yet: backfill it from its preset's role, when it names one.
  const role = member.role;
  if (role !== null) {
    const wrote = deps.store.transaction(() => {
      const inserted = deps.store.backfillCrewRole({
        threadId: member.thread.id,
        captainId,
        role,
        reportDueSince: now,
        contractSent: true,
      });
      // A report posted before backfill already used the initial obligation.
      deps.store.setReportDue(member.thread.id, now);
      return inserted;
    });
    // Crew attached outside dispatch: its tasks are this Captain's, as a dispatch's are.
    // A pending adoption records its task itself once the attach succeeds.
    if (wrote) recordCrewTasks(deps, captainId, member.rows);
  }
}
