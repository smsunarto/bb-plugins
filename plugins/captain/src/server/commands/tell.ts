import {
  ISSUE_OPTION,
  batchTargets,
  requireTask,
  CAPTAIN_JSON_OPTIONS,
  runCaptainCommand,
  textOption,
  type CommandDeps,
} from "./deps.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  crewOnTask,
  isActive,
  readCrew,
  recordCrewTasks,
  ruleLine,
  steerCrew,
  tasksOrRefuse,
  type CrewThread,
} from "../crew.ts";
import { Refusal, render, type Blocker, type Item } from "../output.ts";
import { parseRole, ROLE_SPECS, type Role } from "../roles.ts";
import { disabledProviderRefusal, readProviderCatalog, type CatalogViews } from "../rung-checks.ts";
import { crewState } from "../status.ts";
import type { CrewRule } from "../store.ts";
import { mapLimit } from "../deadline.ts";
import { adoptionContract } from "../adopt.ts";

const THREAD_ID = /^thr_[A-Za-z0-9_-]+$/u;

function tellTargets(
  args: string[] | undefined,
  issue: string | undefined,
  options: { all: boolean; stalled: boolean },
) {
  const targets = issue === undefined ? (args ?? []) : batchTargets(args, issue);
  if (issue !== undefined && (options.all || options.stalled))
    throw new Refusal([{ reason: "--issue requires one target", fix: "drop --all and --stalled" }]);
  return targets;
}
async function resolveCrew(
  deps: CommandDeps,
  captain: import("../registry.ts").Captain,
  targets: string[],
  issue: string | undefined,
  role: Role | null,
  all: boolean,
  stalled: boolean,
  blockers: Blocker[],
) {
  const refs = new Map<string, { id: string; key: string }>();
  if (deps.native) {
    targets = [
      ...new Set(
        targets.map((raw) => {
          const target = raw.trim();
          return THREAD_ID.test(target) ? target : target.toUpperCase();
        }),
      ),
    ];
    await mapLimit(
      targets.filter((k) => !THREAD_ID.test(k)),
      4,
      async (key) => {
        refs.set(key, await requireTask(deps, captain, key, issue));
      },
    );
  }
  const crew = await tasksOrRefuse(() => readCrew(deps, captain.threadId));
  return stalled
    ? crew.filter(
        (member) =>
          crewState(member, deps.now()) === "stalled" && (role === null || member.role === role),
      )
    : pick(crew, targets, role, all, blockers, refs);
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
      role: {
        type: "string",
        placeholder: "role",
        description: "Only the thread with this role on each task, such as Implement",
      },
      all: { type: "boolean", description: "Every live crew thread" },
      stalled: {
        type: "boolean",
        description: "Every stalled crew thread: idle, owing a report, with none since it fell due",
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
    constraints: [{ kind: "exactly-one", options: ["message", "message-file"] }],
    run(input, ctx) {
      const json = input.options.json;
      return runCaptainCommand(deps, "captain tell", ctx, input.options, async ({ captain }) => {
        const message = (
          await textOption(
            deps,
            ctx,
            input.options.message,
            input.options["message-file"],
            "--message-stdin",
          )
        ).trim();
        const issue = input.options.issue;
        const targets = tellTargets(input.positionals.target, issue, input.options);
        const blockers: Blocker[] = [];
        if (message === "")
          blockers.push({ reason: "the message is empty", fix: "pass --message <text>" });
        const { all, stalled } = input.options;
        blockers.push(...selectorBlockers(targets.length > 0, all, stalled, input.options.rule));
        let role: Role | null = null;
        if (input.options.role !== undefined) {
          role = parseRole(input.options.role);
          if (role === null) {
            blockers.push({
              reason: `no role ${JSON.stringify(input.options.role)}`,
              fix: "pass --role Implement or Review",
            });
          }
        }
        const driveDir = deps.registry.driveDir(captain.threadId);
        if (input.options.rule && driveDir === null) {
          blockers.push({ reason: "the Captain's Drive is not known yet", fix: "bb host list" });
        }
        if (blockers.length > 0) throw new Refusal(blockers);

        const chosen = await resolveCrew(
          deps,
          captain,
          targets,
          issue,
          role,
          all,
          stalled,
          blockers,
        );
        if (blockers.length > 0) throw new Refusal(blockers);

        const items: Item[] = [];
        let rule: CrewRule | null = null;
        if (input.options.rule && driveDir !== null) {
          items.push(appendRule(driveDir, message));
          // After CREW.md, so a rerun after a crash between the two converges.
          rule = deps.store.addRule(captain.threadId, message, deps.now());
        }
        const text = input.options.rule
          ? deps.files.read("rule-tell", { captain: JSON.stringify(captain.name), rule: message })
          : message;
        const notes =
          chosen.length === 0 ? [stalled ? "no stalled crew to tell" : "no live crew to tell"] : [];
        const needsSend = chosen.some(
          (member) =>
            rule === null ||
            (!deps.store.ruleSeen(member.thread.id, rule.id) && isActive(member.thread.status)),
        );
        const catalog = needsSend ? await readProviderCatalog(deps.bb) : null;
        items.push(
          ...(await Promise.all(
            chosen.map(async (member): Promise<Item> => {
              const taskKey = member.rows[0]?.task.key ?? "-";
              const label = member.role === null ? "-" : ROLE_SPECS[member.role].label;
              const data = { task: taskKey, role: label };
              const skipped = skippedRuleItem(deps, member, taskKey, label, rule);
              if (skipped !== null) return skipped;
              const disabled = disabledTellItem(member, taskKey, label, catalog);
              if (disabled !== null) return disabled;
              const owed =
                member.crewRole !== null && !member.crewRole.contractSent && member.role !== null;
              const body =
                owed && member.role !== null
                  ? `${adoptionContract(deps, captain, member.role, taskKey)}\n\n---\n\n${text}`
                  : text;
              let rules: number;
              try {
                rules = await steerCrew(deps, captain, member.thread.id, body, rule ?? undefined);
              } catch (error) {
                return {
                  id: member.thread.id,
                  ok: false,
                  state: "failed",
                  detail: `${taskKey}  ${label}  ${(error as Error).message}`,
                };
              }
              if (owed) deps.store.setContractSent(member.thread.id);
              // A rule broadcast owes no report; any other tell does, from now.
              if (rule === null) markReportDue(deps, captain.threadId, member);
              const extras = [
                owed ? "with contract" : null,
                rules === 0 ? null : `with ${rules} unseen rule${rules === 1 ? "" : "s"}`,
              ].filter((part) => part !== null);
              return {
                id: member.thread.id,
                ok: true,
                state: "told",
                detail: [`${taskKey}  ${label}`, ...extras].join("  "),
                data: { ...data, contractSent: owed, rulesSent: rules },
              };
            }),
          )),
        );
        return render(items, json, notes);
      });
    },
  });
}

function skippedRuleItem(
  deps: CommandDeps,
  member: CrewThread,
  taskKey: string,
  label: string,
  rule: CrewRule | null,
): Item | null {
  if (rule === null) return null;
  const data = { task: taskKey, role: label };
  if (deps.store.ruleSeen(member.thread.id, rule.id)) {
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
  if (!isActive(member.thread.status)) {
    return {
      id: member.thread.id,
      ok: true,
      state: "queued",
      detail: `${taskKey}  ${label}  idle; gets it with its next message`,
      data,
    };
  }
  return null;
}

function disabledTellItem(
  member: CrewThread,
  taskKey: string,
  label: string,
  catalog: CatalogViews | null,
): Item | null {
  const disabled = disabledProviderRefusal(member.thread.providerId, catalog);
  if (disabled === null) return null;
  const enableFix = disabled.fix.replace(/, or use another rung$/u, "");
  const dispatchCmd = `bb captain dispatch ${taskKey === "-" ? "<task>" : taskKey} --role ${member.role === null ? "<role>" : label}`;
  return {
    id: member.thread.id,
    ok: false,
    state: "refused",
    detail: `${taskKey}  ${label}`,
    data: { task: taskKey, role: label, providerId: member.thread.providerId },
    blockers: [
      {
        reason: disabled.reason,
        fix: `start a new thread with \`${dispatchCmd}\` (archive ${member.thread.id} first, or pass --again), or ${enableFix}`,
      },
    ],
  };
}

/** Exactly one of targets, `--stalled` and `--all` names the crew; a rule is for all of them. */
function selectorBlockers(
  targets: boolean,
  all: boolean,
  stalled: boolean,
  rule: boolean,
): Blocker[] {
  const blockers: Blocker[] = [];
  const selectors = [targets, all, stalled].filter(Boolean).length;
  if (selectors === 0) {
    blockers.push({
      reason: "no crew named",
      fix: "pass task keys or thread ids, --stalled or --all",
    });
  }
  if (selectors > 1) {
    blockers.push({
      reason: "targets, --stalled and --all each name the crew",
      fix: "pass only one of them",
    });
  }
  if (stalled && rule) {
    blockers.push({
      reason: "a rule is for every crew thread, not only the stalled ones",
      fix: "bb captain tell --all --rule",
    });
  }
  return blockers;
}

function noCrew(key: string, role: Role | null): Blocker {
  const label = role === null ? "" : `${ROLE_SPECS[role].label} `;
  return {
    reason: `${key} has no live ${label}crew thread`,
    fix: `bb captain dispatch ${key} --role ${role === null ? "<role>" : ROLE_SPECS[role].label}`,
  };
}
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
  const withRole = (member: CrewThread) => role === null || member.role === role;
  if (all) for (const member of crew.filter(withRole)) chosen.set(member.thread.id, member);
  for (const raw of targets) {
    const target = raw.trim();
    if (THREAD_ID.test(target)) {
      const member = crew.find((entry) => entry.thread.id === target);
      if (member === undefined) {
        blockers.push({
          reason: `${target} is not live crew of this Captain`,
          fix: "bb captain status --all",
        });
      } else chosen.set(member.thread.id, member);
      continue;
    }
    const key = target.toUpperCase();
    const members = crewOnTask(crew, refs.get(key) ?? key, role ?? undefined, {
      includeErrored: true,
    });
    if (members.length === 0) {
      blockers.push(noCrew(refs.get(key)?.key ?? key, role));
    }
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
  const separator = current === "" || current.endsWith("\n") ? "" : "\n";
  // Appending, not rewriting, so two tells never drop each other's rule.
  appendFileSync(path, `${separator}${line}\n`);
  return { id: "CREW.md", ok: true, state: "appended", detail: rule.split("\n")[0] ?? "" };
}

function markReportDue(deps: CommandDeps, captainId: string, member: CrewThread): void {
  const now = deps.now();
  if (member.crewRole !== null) {
    deps.store.setReportDue(member.thread.id, now);
    return;
  }
  // A child with no row yet: backfill it from its preset's role, when it names one.
  if (member.role !== null) {
    const wrote = deps.store.backfillCrewRole({
      threadId: member.thread.id,
      captainId,
      role: member.role,
      reportDueSince: now,
      contractSent: true,
    });
    // Crew attached outside dispatch: its tasks are this Captain's, as a dispatch's are.
    // A pending adoption records its task itself once the attach succeeds.
    if (wrote) recordCrewTasks(deps, captainId, member.rows);
  }
}
