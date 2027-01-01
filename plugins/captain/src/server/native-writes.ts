import { declarations } from "./report-files.ts";
import { Effect } from "effect";
import { call } from "./effects.ts";
import { run as runEffect } from "./runtime.ts";
import type { Evidence } from "./tasks-client.ts";
import { createHash, randomUUID } from "node:crypto";
import type { Store } from "./store.ts";
import type { Intent } from "./store/journal.ts";
import { CHANGED, pause, UNBOUND, unwrap, type Bindings, type Scope } from "./native-bindings.ts";
import { contract, type Input, type Result, type Failure } from "./tasks-v2-contract.ts";
import { faultOf, type TasksClientV2 } from "./tasks-v2.ts";
import { reportFirstLine } from "./reports.ts";

type Payload =
  | { task: Omit<Input<"createTask">, "id" | "mapRevision">; adopt?: string | undefined }
  | { body: string; taskId: string; taskKey: string; evidence: Evidence };
type Task = Extract<Result<"getTask">, { ok: true }>["task"];
type Comment = Extract<Result<"getComment">, { ok: true }>["comment"];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function identity(p: Payload, c: string, thread: string, org: string, team: string, hash: string) {
  if ("task" in p)
    return p.adopt ? `adopt:${c}:${thread}:${org}:${team}` : `create:${c}:${org}:${team}:${hash}`;
  const e = p.evidence;
  if ("askId" in e) return `comment_${e.kind}:${e.askId}`;
  if (e.kind === "report")
    return JSON.stringify([e.kind, c, thread, p.taskId, e.obligationSeq ?? 1, hash]);
  if ("role" in e) return `comment_${e.kind}:${c}:${thread}:${p.taskId}:${hash}`;
  const extra = e.kind === "verdict" ? `${e.field}:${e.value}:${e.head ?? "-"}:` : "";
  return `${e.kind}:${c}:${p.taskId}:${extra}${digest(e.reason)}`;
}

export type WriteOptions = {
  now?: () => number;
  warn?: (message: string) => void;
  expectedActorId?: string | undefined;
};

export function nativeWrites(
  client: TasksClientV2,
  bindings: Bindings,
  store: Store,
  { now = Date.now, warn = console.warn, expectedActorId }: WriteOptions = {},
) {
  const running = new Map<string, Promise<Task | Comment>>();
  function quarantine(i: Intent, reason: string): never {
    store.finishIntent(i, "quarantined", reason, now());
    pause(`quarantined ${i.operation_id}: ${reason}`);
  }
  function failure(i: Intent, r: Failure): never {
    if (["scope_mismatch", "wrong_team", "invalid_response"].includes(r.error.code))
      quarantine(i, r.error.code);
    unwrap(r);
    throw new Error("Unexpected success");
  }
  function verifyCommentRow(i: Intent, p: Extract<Payload, { body: string }>, row: Task | Comment) {
    const warnings: string[] = [];
    if (!("body" in row) || row.taskId !== i.issue_id || row.parentId !== null)
      quarantine(i, "wrong parent");
    if (expectedActorId !== undefined && row.actorId !== expectedActorId)
      quarantine(i, "actor ID mismatch");
    if (row.actorKind !== "bot" && !(row.actorKind === "unknown" && row.actorId === null))
      quarantine(i, "unexpected actor");
    if (row.actorKind === "unknown") warnings.push("unknown actor");
    if (row.body !== p.body) warnings.push("comment content differs");
    return warnings;
  }
  function verifyRow(i: Intent, p: Payload, row: Task | Comment) {
    if (row.id !== i.operation_id) quarantine(i, "UUID mismatch");
    if (!("task" in p)) return verifyCommentRow(i, p, row);
    if (
      !("title" in row) ||
      row.organizationId !== i.organization_id ||
      row.teamId !== i.team_id ||
      row.parentId !== null
    )
      quarantine(i, "wrong issue scope");
    return row.title !== p.task.title || row.description !== p.task.description
      ? ["issue content differs"]
      : [];
  }
  function commit(i: Intent, p: Payload, row: Task | Comment) {
    const warnings = verifyRow(i, p, row);
    const note = warnings.length ? warnings.join(", ") : null;
    store.finishIntent(i, "committed", note, now(), () => {
      const { captain_id: captainId, sender_thread_id: threadId } = i;
      if ("title" in row) {
        store.recordTaskOwner({
          captainId,
          taskId: row.id,
          taskKey: row.key,
          source: "created",
          at: i.created_at,
        });
        if (i.kind === "adopt_task") store.beginAdoption(threadId, captainId, row);
      } else if ("evidence" in p) {
        const e = p.evidence;
        const line = reportFirstLine(p.body);
        if ("role" in e) {
          store.postReport({
            ...(e.token ? { token: e.token } : {}),
            declared: JSON.stringify(declarations(p.body)),
            bodyHash: i.payload_fingerprint,
            threadId,
            taskId: p.taskId,
            taskKey: p.taskKey,
            commentId: row.id,
            firstLine: line,
            createdAt: i.created_at,
            wake: e.kind !== "report" || e.wake === null ? null : { captainId, text: e.wake },
          });
          store.recordProvenance(i);
        } else {
          const v = e.kind === "verdict" ? e : null;
          store.recordCaptainComment(i, line, v?.field ?? null, v?.value ?? null, v?.head ?? null);
        }
      }
    });
    if (note) warn(`${i.operation_id}: ${note}`);
    return row;
  }

  async function reconcile(i: Intent, fresh: boolean, signal?: AbortSignal) {
    const p = JSON.parse(i.payload_json) as Payload;
    const { organization_id: organizationId, team_id: teamId, operation_id: id } = i;
    const repo = store
      .captain(i.captain_id)
      ?.repos.find((r) => r.linearOrganizationId === organizationId && r.linearTeamId === teamId);
    if (!repo) pause("original team binding unavailable", UNBOUND);
    const scope = { captainId: i.captain_id, repo };
    const { mapRevision } = await bindings.validate(scope);
    signal?.throwIfAborted();
    const detail = { organizationId, teamId, consistency: "fresh" };
    const read = async () => {
      const result =
        "task" in p
          ? await client.getTask(contract.getTask.input.parse({ ...detail, taskId: id }), signal)
          : await client.getComment(
              contract.getComment.input.parse({ ...detail, taskId: p.taskId, commentId: id }),
              signal,
            );
      if (result.ok) {
        if (!result.snapshot.complete || result.snapshot.freshness !== "current")
          pause("incomplete reconciliation", CHANGED);
        return commit(i, p, "task" in result ? result.task : result.comment);
      }
      if (result.error.code !== "not_found") failure(i, result);
      return null;
    };
    const send = async (left: number) => {
      const delegate = "task" in p && (await client.supports("delegate-app", signal));
      bindings.current(scope);
      const result =
        "task" in p
          ? await client.createTask(
              contract.createTask.input.parse({
                ...p.task,
                mapRevision,
                id,
                ...(delegate ? { delegate: "app" } : {}),
              }),
              signal,
            )
          : await client.createComment(
              contract.createComment.input.parse({
                organizationId,
                teamId,
                taskId: p.taskId,
                id,
                body: p.body,
              }),
              signal,
            );
      if (result.ok) return commit(i, p, "task" in result ? result.task : result.comment);
      if (result.error.outcome !== "unknown" && result.error.code !== "timeout") {
        // A task bb refused before the first attempt reached Tasks is not there. Replaying it
        // in the background would add a second one beside the caller's retry.
        const fault = faultOf(result.error);
        const refused = "task" in p && left === 2 && (fault === "missing" || fault === "stopped");
        if (refused || ["invalid_input", "conflict"].includes(result.error.code))
          store.finishIntent(i, "abandoned", null, now());
        failure(i, result);
      }
      return null;
    };
    // An interrupted submission can only be repeated after authoritative absence.
    if (!fresh) {
      const prior = await read();
      if (prior) return prior;
    }
    for (let left = fresh ? 2 : 1; left > 0; left--) {
      signal?.throwIfAborted();
      const confirmed = (await send(left)) ?? (await read());
      if (confirmed) return confirmed;
    }
    pause(`write still pending ${id}`, CHANGED);
  }

  const run = (i: Intent, fresh: boolean, signal?: AbortSignal) => {
    const id = i.operation_id;
    let promise = running.get(id);
    if (!promise) {
      promise = reconcile(i, fresh, signal).finally(() => running.delete(id));
      running.set(id, promise);
    }
    return promise;
  };

  function reserve(scope: Scope, p: Payload, thread: string, author: string) {
    const { captainId: c, repo } = scope;
    const org = repo.linearOrganizationId!;
    const team = repo.linearTeamId!;
    const payload = JSON.stringify(p);
    const hash = digest("task" in p ? payload : p.body);
    const id = randomUUID();
    const i = store.reserveIntent(
      {
        operation_id: id,
        logical_key: identity(p, c, thread, org, team, hash),
        captain_id: c,
        organization_id: org,
        team_id: team,
        issue_id: "task" in p ? id : p.taskId,
        kind: "task" in p ? (p.adopt ? "adopt_task" : "create_task") : `comment_${p.evidence.kind}`,
        sender_thread_id: thread,
        sender_role: "evidence" in p && "role" in p.evidence ? p.evidence.role : null,
        author_name: author,
        payload_json: payload,
        payload_fingerprint: hash,
        status: "pending",
        created_at: now(),
      },
      "evidence" in p && (!("role" in p.evidence) || p.evidence.kind === "report"),
    );
    if (i.status === "quarantined") pause(`quarantined: ${i.quarantine_reason}`);
    if (
      i.captain_id !== c ||
      i.organization_id !== org ||
      i.team_id !== team ||
      ("taskId" in p && i.issue_id !== p.taskId)
    )
      pause("intent scope changed");
    return { i, id };
  }

  return {
    reserve,
    async submit(
      scope: Scope,
      p: Payload,
      thread: string,
      author: string,
    ): Promise<Task | Comment | { id: string; title?: never }> {
      const { i, id } = reserve(scope, p, thread, author);
      return i.status === "committed" ? { id: i.operation_id } : run(i, i.operation_id === id);
    },
    recover(signal?: AbortSignal): Promise<void> {
      const retry = (i: Intent & { updated_at: number }) =>
        Effect.suspend(() => {
          if (!store.isPending(i.operation_id)) return Effect.void;
          // Rotate even an aborted attempt behind other Captains and untried intents.
          store.finishIntent(i, "pending", null, Math.max(now(), i.updated_at + 1));
          return call((cut) => run(i, false, cut)).pipe(
            Effect.catch((error) => Effect.sync(() => warn(`${i.operation_id}: ${String(error)}`))),
          );
        });
      const retries = Effect.forEach(store.pendingIntents(), retry, {
        concurrency: 2,
        discard: true,
      });
      return runEffect(retries, signal);
    },
  };
}
