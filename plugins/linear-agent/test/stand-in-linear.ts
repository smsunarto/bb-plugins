/**
 * Linear in memory, behind the plugin's own `fetch`: the data methods, the
 * rate gate and the GraphQL parsing run as they do against Linear. It answers
 * one workspace with one team, OPS, whose issues, comments, attachments and
 * files it keeps until the plugin stops.
 *
 * Tests use `standInLinear`. A bb test instance loads this file as Linear Agent's
 * server entry (.agents/skills/verify-bb-plugins/features/linear-agent.md), which
 * also adds `bb linear stand-in offline|online|issues`.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { linearAgentPlugin } from "../src/server/server.ts";
import { openStore } from "../src/server/store.ts";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const ORG = uuid(1);
export const TEAM = uuid(2);
const APP_USER = { id: uuid(3), name: "bb" };
const STATES = [
  ["Backlog", "backlog"],
  ["Todo", "unstarted"],
  ["In Progress", "started"],
  ["In Review", "started"],
  ["Done", "completed"],
  ["Canceled", "canceled"],
].map(([name, type], position) => ({
  id: uuid(10 + position),
  name: name!,
  type: type!,
  position,
  color: "#5e6ad2",
}));

/** A row as Linear's GraphQL returns it. Every field is sent, whatever a query selects. */
type Row = Record<string, unknown> & { id: string };
type Issue = Row & {
  identifier: string;
  title: string;
  description: string | null;
  priority: number;
  state: (typeof STATES)[number];
  parent: { id: string } | null;
  delegate: { id: string } | null;
  updatedAt: string;
};
type Variables = Record<string, unknown> & { input?: Record<string, unknown> };
interface Filter {
  state?: { id: { in: string[] } };
  priority?: { eq: number };
  parent?: { null?: boolean; id?: { eq: string } };
  id?: { in: string[] };
  issue?: { id: { eq: string } };
  updatedAt?: { gte: string };
  url?: { startsWith: string };
}

class LinearError extends Error {}

export function standInLinear() {
  let offline = false;
  let clock = Date.now();
  /** Later than every earlier stamp, so an edit in the same millisecond still reads as newer. */
  const stamp = () => new Date((clock = Math.max(clock + 1, Date.now()))).toISOString();
  const issues: Issue[] = [];
  const comments: Row[] = [];
  const attachments: Array<Row & { issueId: string; url: string }> = [];
  const files = new Map<string, Buffer>();
  const calls: Array<{ operation: string; variables: Variables }> = [];

  const issue = (ref: unknown) => {
    const found = issues.find((row) => row.id === ref || row.identifier === ref);
    if (!found) throw new LinearError("Entity not found: Issue");
    return found;
  };
  const attachment = (id: unknown) => {
    const found = attachments.find((row) => row.id === id);
    if (!found) throw new LinearError("Entity not found: Attachment");
    return { ...found, issue: issue(found.issueId) };
  };

  function edit(row: Issue, fields: Record<string, unknown>) {
    const { stateId, parentId, delegateId, ...rest } = fields;
    Object.assign(
      row,
      Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
      {
        updatedAt: stamp(),
      },
    );
    if (stateId !== undefined) {
      const state = STATES.find((s) => s.id === stateId);
      if (!state) throw new LinearError("Entity not found: WorkflowState");
      row.state = state;
      const at = { startedAt: "started", completedAt: "completed", canceledAt: "canceled" };
      for (const [field, type] of Object.entries(at))
        row[field] = state.type === type ? (row[field] ?? row.updatedAt) : null;
    }
    if (parentId !== undefined) row.parent = parentId === null ? null : { id: String(parentId) };
    if (delegateId !== undefined)
      row.delegate = delegateId === null ? null : { id: String(delegateId) };
    return row;
  }
  function create({ id, ...fields }: Variables) {
    if (id !== undefined && issues.some((row) => row.id === id))
      throw new LinearError("Entity already exists");
    const number = issues.length + 1;
    const createdAt = stamp();
    const row: Issue = {
      id: String(id ?? crypto.randomUUID()),
      team: { id: TEAM },
      number,
      identifier: `OPS-${number}`,
      title: "",
      description: null,
      priority: 0,
      state: STATES[0]!,
      parent: null,
      delegate: null,
      labelIds: [],
      dueDate: null,
      sortOrder: number,
      subIssueSortOrder: null,
      startedAt: null,
      completedAt: null,
      canceledAt: null,
      archivedAt: null,
      trashed: false,
      createdAt,
      updatedAt: createdAt,
      url: `https://linear.app/stand-in/issue/OPS-${number}`,
    };
    issues.push(row);
    return edit(row, fields);
  }

  const rowsOf: Record<string, (filter: Filter, scope: string | undefined) => Row[]> = {
    teams: () => [{ id: TEAM, key: "OPS", name: "Operations", color: null }],
    workflowStates: () => STATES,
    issues: (filter) =>
      issues.filter(
        (row) =>
          (!filter.state || filter.state.id.in.includes(row.state.id)) &&
          (!filter.priority || filter.priority.eq === row.priority) &&
          (!filter.parent?.null || row.parent === null) &&
          (!filter.parent?.id || filter.parent.id.eq === row.parent?.id) &&
          (!filter.id || filter.id.in.includes(row.id)) &&
          (!filter.updatedAt || row.updatedAt >= filter.updatedAt.gte),
      ),
    attachments: (filter, scope) =>
      attachments
        .filter(
          (row) =>
            (scope === undefined || row.issueId === scope) &&
            (!filter.url || row.url.startsWith(filter.url.startsWith)),
        )
        .map((row) => attachment(row.id)),
  };
  function page(field: string, { first, after, filter, issueId }: Variables) {
    const scope = issueId === undefined ? undefined : issue(issueId).id;
    const rows = rowsOf[field]!((filter ?? {}) as Filter, scope);
    const start = Number(after ?? 0);
    const end = start + Number(first);
    return {
      nodes: rows.slice(start, end),
      pageInfo: { hasNextPage: end < rows.length, endCursor: end < rows.length ? `${end}` : null },
    };
  }

  /** Answers data-rpc.ts's one query shape: the checks it makes, and what it asks for as `result`. */
  function read(query: string, variables: Variables) {
    const data: Record<string, unknown> = {
      organization: { id: ORG },
      team: variables.teamId === undefined ? undefined : { id: variables.teamId },
    };
    for (const [name, id] of Object.entries(variables))
      if (/^t\d+$/.test(name)) data[name] = { id };
    if (variables.issueId !== undefined) data.issue = { ...issue(variables.issueId) };
    if (variables.parentId != null) data.parent = issue(variables.parentId);
    if (query.includes(" attachment(id:$id)")) data.attachment = attachment(variables.id);
    const field = /result:(\w+)\(/.exec(query)?.[1];
    if (field === undefined) return data;
    if (field === "issue") data.result = issue(variables.id);
    else if (field === "attachment") data.result = attachment(variables.id);
    else if (field === "comment") {
      const row = comments.find(({ id }) => id === variables.id);
      if (!row) throw new LinearError("Entity not found: Comment");
      data.result = { ...row, issue: issue(row.issueId) };
    } else if (field === "comments") {
      const about = (variables.filter as Filter).issue!.id.eq;
      data.result = {
        nodes: comments.filter(({ issueId }) => issueId === about),
        pageInfo: { hasPreviousPage: false, endCursor: null },
      };
    } else if (variables.issueId === undefined) data.result = page(field, variables);
    else Object.assign(data.issue as object, { result: page(field, variables) });
    return data;
  }

  const writes: Record<string, (variables: Variables) => unknown> = {
    issueCreate: ({ input = {} }) => create(input),
    issueUpdate: ({ id, input = {} }) => edit(issue(id), input),
    commentCreate: ({ input = {} }) => {
      const at = stamp();
      const row = {
        id: String(input.id ?? crypto.randomUUID()),
        issueId: issue(input.issueId).id,
        body: input.body,
        parentId: null,
        createdAt: at,
        updatedAt: at,
        user: APP_USER,
        externalUser: null,
        botActor: null,
      };
      comments.push(row);
      return row;
    },
    // Linear keeps one attachment for each URL on an issue.
    attachmentCreate: ({ input = {} }) => {
      const issueId = issue(input.issueId).id;
      const url = String(input.url);
      let row = attachments.find((a) => a.issueId === issueId && a.url === url);
      if (!row) {
        row = { id: crypto.randomUUID(), issueId, url, createdAt: stamp() };
        attachments.push(row);
      }
      Object.assign(row, { title: input.title, metadata: input.metadata, updatedAt: stamp() });
      return attachment(row.id);
    },
    attachmentDelete: ({ id }) => {
      attachments.splice(attachments.indexOf(attachments.find((row) => row.id === id)!), 1);
    },
    fileUpload: ({ filename }) => {
      const path = `${ORG}/${crypto.randomUUID()}/${encodeURIComponent(String(filename))}`;
      return {
        assetUrl: `https://uploads.linear.app/${path}`,
        uploadUrl: `https://uploads.stand-in.example/${path}`,
        headers: [],
      };
    },
  };
  function graphql(query: string, variables: Variables) {
    const write = /mutation DataWrite.*?result:(\w+)\(/s.exec(query)?.[1];
    if (write === undefined && !query.startsWith("query DataRead"))
      throw new LinearError("The stand-in only answers the data methods");
    calls.push({ operation: write ?? "read", variables });
    if (write === undefined) return read(query, variables);
    return { result: { success: true, value: writes[write]!(variables) } };
  }

  const fetch: typeof globalThis.fetch = async (input, init) => {
    // As when the machine loses its connection: nothing is sent, so nothing is written.
    if (offline) throw new TypeError("fetch failed");
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "uploads.stand-in.example") {
      files.set(url.pathname, Buffer.from(init?.body as Buffer));
      return new Response();
    }
    if (url.hostname === "uploads.linear.app") {
      const bytes = files.get(url.pathname);
      return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
    }
    if (url.href !== "https://api.linear.app/graphql")
      throw new TypeError(`the stand-in does not answer ${url.host}`);
    const { query, variables = {} } = JSON.parse(String(init?.body));
    try {
      const data = graphql(query, variables);
      linear.graphqlAnswered(calls.at(-1)!.operation);
      return Response.json({ data }, { headers: { "x-complexity": "50" } });
    } catch (error) {
      if (!(error instanceof LinearError)) throw error;
      return Response.json({ data: null, errors: [{ message: error.message }] });
    }
  };

  for (const [n, title] of ["Check logs", "Rotate keys", "Trim images"].entries())
    create({ id: uuid(101 + n), title, stateId: STATES[1]!.id });
  const linear = {
    fetch,
    /** Runs once Linear has done a call and before it answers: a test throws here to lose the answer. */
    graphqlAnswered(_operation: string) {},
    calls,
    issues,
    comments,
    attachments,
    /** A person's edit in Linear. The plugin hears of it only by webhook or its next refresh. */
    edit: (key: string, fields: Record<string, unknown>) => edit(issue(key), fields),
    setOffline(value: boolean) {
      offline = value;
    },
  };
  return linear;
}

/** bb with an HTTPS app URL, which thread links need and a test instance lacks. */
export function withAppUrl(
  bb: BbPluginApi,
  overrides: Partial<BbPluginApi> = {},
  experimental_appUrl = "https://bb.example.org",
): BbPluginApi {
  // Inherits instead of copying: a copy reads every getter, and one throws for outside plugins.
  return Object.create(
    bb,
    Object.getOwnPropertyDescriptors({
      ...overrides,
      server: { ...bb.server, experimental_appUrl },
    }),
  );
}

/** Installs the stand-in's workspace, as a finished OAuth callback would. */
export function installStandIn(bb: BbPluginApi, now = Date.now()) {
  openStore(bb.storage, () => now).putInstallation(
    {
      organizationId: ORG,
      organizationName: "Stand-in",
      organizationUrlKey: "stand-in",
      appUserId: APP_USER.id,
      appUserName: APP_USER.name,
      accessToken: "stand-in",
      refreshToken: "stand-in",
      expiresAt: now + 30 * 24 * 60 * 60_000,
      scope: "read,write,app:assignable,app:mentionable",
    },
    now,
  );
}

/** Linear Agent over the stand-in, for a bb test instance. */
export default async function standInPlugin(bb: BbPluginApi): Promise<void> {
  const linear = standInLinear();
  installStandIn(bb);
  // Leaves no workspace behind that the real plugin would call Linear for.
  bb.onDispose(() => {
    bb.storage.database().prepare("DELETE FROM installations WHERE organization_id = ?").run(ORG);
  });
  const controls: Record<string, () => string> = {
    offline: () => (linear.setOffline(true), "Linear is offline"),
    online: () => (linear.setOffline(false), "Linear is online"),
    issues: () => JSON.stringify({ ...linear, fetch: undefined }),
  };
  const cli: BbPluginApi["cli"] = {
    ...bb.cli,
    register: (spec) =>
      bb.cli.register({
        ...spec,
        run(argv, ctx) {
          const control = argv[0] === "stand-in" ? controls[argv[1] ?? ""] : undefined;
          return control ? { exitCode: 0, stdout: control() } : spec.run(argv, ctx);
        },
      }),
  };
  await linearAgentPlugin({ fetch: linear.fetch })(withAppUrl(bb, { cli }));
}
