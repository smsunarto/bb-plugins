import { UpstreamBudget } from "./rate-gate.ts";
import type { registerDataRpc } from "./data-rpc.ts";
import { failure, type DataResult } from "./data-contract.ts";

export type ProbeData = ReturnType<typeof registerDataRpc>;
const markdown = [
  "## Linear probe",
  "",
  "- [ ] Pending",
  "- [x] Done",
  "",
  "```ts",
  "const n = 1;",
  "```",
  "",
  "| Task | Link |",
  "| --- | --- |",
  "| Test | [bb](https://getbb.app/) |",
  "",
  "<!-- bb:marker -->",
  "",
  "",
].join("\n");

function compare(sent: string, received: string | null) {
  if (sent === received) return { equal: true };
  // A single whole-document hunk keeps invisible changes at EOF observable.
  function lines(value: string, prefix: string) {
    const parts = value.split("\n");
    const last = parts.pop();
    if (last) parts.push(last);
    return {
      count: parts.length,
      text:
        parts.map((line) => prefix + line + "\n").join("") +
        (last ? "\\ No newline at end of file\n" : ""),
    };
  }
  const a = lines(sent, "-"),
    b = lines(received ?? "", "+");
  return {
    equal: false,
    received,
    diff: `--- sent\n+++ received\n@@ -1,${a.count} +${b.count ? 1 : 0},${b.count} @@\n${a.text}${b.text}`,
  };
}

function author(
  appUserId: string,
  { user, botActor, externalUser }: Extract<DataResult<"dataCommentCreate">, { ok: true }>["value"],
) {
  return {
    appUserId,
    user,
    botActor,
    externalUser,
    userIsApp: user?.id === appUserId,
    hasBotActor: botActor !== null,
  };
}

function measurement(call: string, endpoint: string, h: Headers) {
  const cost = h.get("x-complexity");
  return {
    call,
    endpoint,
    complexityPresent: cost !== null,
    "x-complexity": cost,
    "x-ratelimit-requests-remaining": h.get("x-ratelimit-requests-remaining"),
    "x-ratelimit-complexity-remaining": h.get("x-ratelimit-complexity-remaining"),
    "x-ratelimit-endpoint-requests-remaining": h.get("x-ratelimit-endpoint-requests-remaining"),
  };
}

class ProbeFailure extends Error {}
function required<T>(result: { ok: true; value: T } | { ok: false; code: string }) {
  if (!result.ok) throw new ProbeFailure(result.code);
  return result.value;
}

function reason(error: unknown) {
  const parsed = failure.safeParse(error);
  return parsed.success
    ? parsed.data.code
    : error instanceof ProbeFailure
      ? error.message
      : "failed";
}

export async function dataProbe(
  data: ProbeData,
  key: string,
  confirm: string,
  count: number,
  delegate = false,
) {
  const teamKey = key.trim().toUpperCase();
  const calls: ReturnType<typeof measurement>[] = [];
  // Owner check, archive, then both archived reads.
  const cleanupCalls = 4;
  const cleanup: { issueId: string; archived: boolean; error: string | null }[] = [];
  const pagination = {
    createdCount: 0,
    pagesFetched: 0,
    uniqueReturnedCount: 0,
    duplicates: [] as number[],
    missingNumbers: [] as number[],
    orderedAsc: true,
    stalled: false,
    error: null as string | null,
  };
  const report = {
    teamKey,
    calls,
    cleanup,
    pagination,
    observations: [] as (ReturnType<ProbeData["delegationEvidence"]> & { phase: string })[],
    error: null as string | null,
    issues100Over5000: null as boolean | null,
    reads: {} as Record<string, unknown>,
    authorship: {} as Record<string, unknown>,
    markdown: {} as Record<string, unknown>,
    failures: {} as Record<string, string>,
    organizationId: null as string | null,
    teamId: null as string | null,
  };
  if (!teamKey || teamKey !== confirm.trim().toUpperCase() || teamKey === "BBP") {
    report.error = "Require matching --team and --confirm-disposable keys. BBP is forbidden.";
    return report;
  }
  const api = data.handlers;
  let current = "dataWorkspaces";
  let upstream = new UpstreamBudget();
  function ctx(call: string, budget = upstream) {
    current = call;
    return {
      experimental_caller: { kind: "plugin", pluginId: "linear-agent" } as const,
      experimental_signal: new AbortController().signal,
      observe: (endpoint: string, headers: Headers) => {
        budget.observe(headers);
        calls.push(measurement(call, endpoint, headers));
      },
    };
  }
  function record(result: { ok: boolean; code?: string }) {
    if (!result.ok) report.failures[current] = result.code ?? "failed";
  }
  async function resolveTeam() {
    const { organizations } = required(api.dataWorkspaces({}, ctx(current)));
    const matches = [];
    for (const org of organizations) {
      const budget = new UpstreamBudget();
      let after: string | undefined;
      const seen = new Set<string>();
      do {
        const page = required(
          await api.dataTeams(
            { organizationId: org.id, first: 100, after },
            ctx("dataTeams", budget),
          ),
        );
        for (const team of page.nodes)
          if (team.key.toUpperCase() === teamKey) matches.push({ org, team, budget });
        if (!page.pageInfo.hasNextPage) break;
        const cursor = page.pageInfo.endCursor;
        if (!cursor || seen.has(cursor) || seen.size >= 100)
          throw new ProbeFailure("team pagination stalled");
        seen.add(cursor);
        after = cursor;
      } while (after);
    }
    const match = matches[0];
    if (!match || matches.length !== 1)
      throw new ProbeFailure("team missing, inaccessible or ambiguous");
    upstream = match.budget;
    const { id: organizationId, appUserId, scopes } = match.org;
    if (!scopes.includes("write")) throw new ProbeFailure("missing write scope");
    return { organizationId, appUserId, teamId: match.team.id };
  }
  try {
    const { organizationId, appUserId, teamId } = await resolveTeam();
    Object.assign(report, { organizationId, teamId });
    const team = { organizationId, teamId };
    const issueId = crypto.randomUUID();
    const target = { ...team, issueId };
    async function reads(label: string, id: string) {
      const snapshot = {
        id,
        dataIssues: await api.dataIssues(
          { ...team, ids: [id], first: 100 },
          ctx("dataIssues." + label),
        ),
        dataIssue: await api.dataIssue({ ...team, id }, ctx("dataIssue." + label)),
      };
      report.reads[label] = snapshot;
      return snapshot.dataIssue;
    }
    async function requireRoom(callsBeforeCleanup: number) {
      if (
        Math.min(await data.headroom(organizationId), upstream.headroom()) <
        cleanupCalls + callsBeforeCleanup
      )
        throw new ProbeFailure("shared request or complexity budget reserved for cleanup");
    }
    const sinceSeq = delegate ? data.maxWebhookSeq() : 0;
    await runProbe();
    async function runProbe() {
      if (!delegate) await baseline();
      current = "dataIssueCreate";
      await requireRoom(delegate ? 10 : 8);
      const created = await api.dataIssueCreate(
        {
          ...team,
          id: issueId,
          fields: delegate
            ? { title: "Disposable delegate probe " + issueId, delegateId: appUserId }
            : { title: "Disposable Linear probe " + issueId, description: markdown },
        },
        ctx("dataIssueCreate"),
      );
      if (!created.ok && created.code !== "unknown_outcome") throw new ProbeFailure(created.code);
      try {
        if (!created.ok) report.error = "dataIssueCreate: " + created.code;
        else if (delegate) await verifyDelegation();
        else await verifyContent();
      } finally {
        await archive();
        if (!delegate && cleanup[0]?.archived) await reads("archived", issueId);
      }
    }
    async function verifyDelegation() {
      const single = required(await api.dataIssue({ ...team, id: issueId }, ctx("dataIssue")));
      const list = required(
        await api.dataIssues({ ...team, first: 100, ids: [issueId] }, ctx("dataIssues.first100")),
      );
      const cost = calls.findLast((c) => c.call === "dataIssues.first100")?.["x-complexity"];
      if (!cost?.trim() || !Number.isFinite(Number(cost)))
        throw new ProbeFailure("missing complexity");
      report.issues100Over5000 = Number(cost) > 5000;
      if (
        single.id !== issueId ||
        single.delegate?.id !== appUserId ||
        !list.nodes.some((i) => i.id === issueId && i.delegate?.id === appUserId)
      )
        throw new ProbeFailure("delegate readback mismatch");
      await observe("create");
      for (const delegateId of [null, appUserId]) {
        await requireRoom(3);
        required(
          await api.dataIssueUpdate({ ...target, fields: { delegateId } }, ctx("dataIssueUpdate")),
        );
        const row = required(await api.dataIssue({ ...team, id: issueId }, ctx("dataIssue")));
        if (
          row.id !== issueId ||
          (delegateId === null ? row.delegate !== null : row.delegate?.id !== delegateId)
        )
          throw new ProbeFailure("delegate update mismatch");
      }
      await observe("reassign");
      if (report.issues100Over5000) throw new ProbeFailure("complexity exceeds 5000");
    }
    async function observe(phase: string) {
      current = "observe." + phase;
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      const evidence = data.delegationEvidence(organizationId, issueId, sinceSeq);
      report.observations.push({ phase, ...evidence });
      if (evidence.sessions) throw new ProbeFailure("unexpected agent session");
    }
    async function baseline() {
      record(await api.dataStateMap(team, ctx("dataStateMap")));
      for (const first of [100, 50]) {
        record(await api.dataIssues({ ...team, first }, ctx("dataIssues.first" + first)));
      }
      const cost = calls.findLast((c) => c.call === "dataIssues.first100")?.["x-complexity"];
      if (cost && Number.isFinite(Number(cost))) report.issues100Over5000 = Number(cost) > 5000;
      await reads("missing", crypto.randomUUID());
    }
    async function verifyContent() {
      const issue = await reads("fresh", issueId);
      record(issue);
      if (issue.ok) report.markdown.issue = compare(markdown, issue.value.description);
      record(
        await api.dataIssueUpdate(
          { ...target, fields: { title: "Disposable probe in progress " + issueId } },
          ctx("dataIssueUpdate"),
        ),
      );
      record(await api.dataAttachments({ ...target, first: 100 }, ctx("dataAttachments.issue")));
      record(
        await api.dataAttachments(
          { organizationId, teamIds: [teamId], urlPrefix: "https://getbb.app/", first: 100 },
          ctx("dataAttachments.urlPrefix"),
        ),
      );
      await comments();
    }
    async function archive() {
      // A lost create response may still leave the preallocated UUID behind.
      try {
        const previous = current;
        await data.archive(target, ctx("issueArchive"));
        current = previous;
        cleanup.push({ issueId, archived: true, error: null });
      } catch (error) {
        cleanup.push({ issueId, archived: false, error: reason(error) });
        report.error = "issueArchive: " + reason(error);
      }
    }
    async function comments() {
      const numbers = new Map<string, number>();
      const seen = new Set<number>();
      let previous = 0;
      try {
        for (let n = 1; n <= count; n++) {
          // Owner check and write, first comment readback, and at least one list page.
          await requireRoom(2 + (n === 1 ? 1 : 0) + Math.ceil(n / 100));
          const body = "Probe " + n + (n === 1 ? "\n\n" + markdown : "");
          const comment = required(
            await api.dataCommentCreate({ ...target, body }, ctx("dataCommentCreate")),
          );
          numbers.set(comment.id, n);
          pagination.createdCount++;
          if (n === 1) {
            const read = await api.dataComment(
              { organizationId, id: comment.id },
              ctx("dataComment"),
            );
            record(read);
            if (read.ok) {
              report.authorship.dataComment = author(appUserId, read.value);
              report.markdown.comment = compare(body, read.value.body);
            }
          }
        }
      } catch (error) {
        pagination.error = reason(error);
        report.error = "dataCommentCreate: " + pagination.error;
      }
      if (numbers.size) {
        try {
          await drain();
        } catch (error) {
          const message = reason(error);
          pagination.error = pagination.error
            ? pagination.error + "; dataComments: " + message
            : message;
          report.error ??= "dataComments: " + message;
        }
      }
      pagination.uniqueReturnedCount = seen.size;
      pagination.missingNumbers = Array.from(numbers.values()).filter((n) => !seen.has(n));

      async function drain() {
        let continuation: string | undefined;
        for (let i = 0; i < 10; i++) {
          await requireRoom(1);
          const result = await api.dataComments({ ...target, continuation }, ctx("dataComments"));
          if (!result.ok) {
            pagination.stalled = i > 0 && result.code === "rejected";
            throw new ProbeFailure(result.code);
          }
          pagination.pagesFetched++;
          for (const row of result.value.nodes) {
            const n = numbers.get(row.id);
            if (n === undefined) continue;
            if (n === 1) report.authorship.dataComments = author(appUserId, row);
            if (seen.has(n)) pagination.duplicates.push(n);
            if (n <= previous) pagination.orderedAsc = false;
            previous = n;
            seen.add(n);
          }
          if (!result.value.continuation) return;
          continuation = result.value.continuation;
        }
        pagination.stalled = true;
        throw new ProbeFailure("page limit");
      }
    }
    if (Object.keys(report.failures).length) report.error ??= "Some data calls failed";
  } catch (error) {
    report.error = current + ": " + reason(error);
  }
  return report;
}
