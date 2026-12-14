import { randomUUID } from "node:crypto";
import type { ProbeData } from "../src/server/data-probe.ts";
import { status, type DataInput } from "../src/server/data-contract.ts";
const ok = <T>(value: T) => ({ ok: true, value });
export const fail = (code = "missing_grant") => ({
  ok: false,
  code,
  retryable: false,
  retryAfterMs: 1,
});
const page = <T>(nodes: T[]) => ok({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
export function fake(team: { organizationId: string; teamId: string; teamKey: string }) {
  const destinations = Object.fromEntries(status.options.map((s) => [s, randomUUID()]));
  const issues: DataInput<"dataIssueCreate">[] = [],
    comments: DataInput<"dataCommentCreate">[] = [],
    attachments: (DataInput<"dataAttachmentUpsert"> & { id: string })[] = [],
    uploads: DataInput<"dataUpload">[] = [],
    archives: string[] = [],
    calls: string[] = [];
  const control = {
    stop: "",
    landed: false,
    code: "unknown_outcome",
    room: 100,
    grant: "",
    paginate: false,
    lowBudget: false,
    onWrite: () => {},
  };
  function write<T>(kind: string, fn: () => T) {
    calls.push(kind);
    control.onWrite();
    if (control.stop !== kind) return ok(fn());
    control.stop = "";
    if (control.landed) fn();
    return fail(control.code);
  }
  function issue(row: DataInput<"dataIssueCreate">) {
    return {
      ...row,
      archivedAt: archives.includes(row.id!) ? "2024-02-29T00:00:00Z" : null,
      identifier: team.teamKey + "-" + (issues.indexOf(row) + 1),
      team: { id: team.teamId },
      url: "https://linear.app/" + row.id,
    };
  }
  const handlers = {
    dataWorkspaces: () =>
      ok({
        organizations:
          control.grant === "workspace"
            ? []
            : [{ id: team.organizationId, scopes: ["read", "write"] }],
      }),
    dataTeams: () =>
      page([{ id: team.teamId, key: control.grant === "team" ? "NO" : team.teamKey }]),
    dataStateMap: (
      _: DataInput<"dataStateMap">,
      ctx: { observe: (endpoint: string, h: Headers) => void },
    ) => {
      if (control.lowBudget)
        ctx.observe("states", new Headers({ "x-ratelimit-requests-remaining": "1" }));
      return control.grant === "map" ? fail("invalid_state_map") : ok({ destinations });
    },
    dataIssueCreate: (row: DataInput<"dataIssueCreate">) =>
      write("issue", () => {
        issues.push(row);
        return issue(row);
      }),
    dataIssues: ({ ids }: DataInput<"dataIssues">) =>
      page(issues.filter((i) => ids?.includes(i.id!)).map(issue)),
    dataIssue: () => fail(control.grant === "wrong" ? "wrong_team" : "missing_grant"),
    dataCommentCreate: (row: DataInput<"dataCommentCreate">) =>
      write(row.body.startsWith("Imported") ? "comment" : "note", () => {
        comments.push(row);
        return row;
      }),
    dataComment: ({ id }: DataInput<"dataComment">) => {
      if (control.paginate) return fail();
      const c = comments.find((x) => x.id === id);
      return c ? ok({ ...c, issue: { id: c.issueId, team: { id: c.teamId } } }) : fail();
    },
    dataComments: ({ continuation }: DataInput<"dataComments">) =>
      control.paginate && !continuation
        ? ok({ nodes: [], continuation: randomUUID() })
        : ok({ nodes: comments, continuation: null }),
    dataUpload: (row: DataInput<"dataUpload">) =>
      write("upload", () => {
        uploads.push(row);
        return "https://assets.test/" + randomUUID();
      }),
    dataAttachmentUpsert: (row: DataInput<"dataAttachmentUpsert">) =>
      write(row.metadata.bbKind ? "thread" : "file", () => {
        const result = { ...row, id: randomUUID() };
        attachments.push(result);
        return result;
      }),
    dataAttachments: ({ after }: DataInput<"dataAttachments">) =>
      control.paginate && !after
        ? ok({ nodes: [], pageInfo: { hasNextPage: true, endCursor: "next" } })
        : page(attachments),
  };
  const data = {
    handlers,
    headroom: async () => control.room,
    archive: async ({ issueId }: { issueId: string }) => {
      if (control.stop === "archive") {
        control.stop = "";
        throw fail("rate_limited");
      }
      if (!issues.some((i) => i.id === issueId)) throw fail();
      archives.push(issueId);
    },
  } as unknown as ProbeData;
  const deps = {
    data,
    appUrl: () => "https://bb.test/",
    getThread: async (id: string) => {
      if (id === "gone") throw Error("thread not found: gone");
      return { projectId: "proj/1" };
    },
  };
  return {
    control,
    issues,
    comments,
    attachments,
    uploads,
    archives,
    calls,
    deps,
    destinations,
    handlers,
  };
}
