import { expect, test } from "vite-plus/test";
import { createHash } from "node:crypto";
import { Layer } from "effect";
import { displayAddress } from "../../core/mcp-address.ts";
import { PluginApi } from "../plugin-api.ts";
import { openService } from "../test/service.ts";
import { McpCopies } from "./copies.ts";
import { McpGateway } from "./gateway.ts";
import { Mcp } from "./mcp.ts";

const mcpLayer = (bb: never) =>
  Mcp.layer.pipe(
    Layer.provideMerge(McpCopies.layer),
    Layer.provideMerge(McpGateway.layer),
    Layer.provideMerge(Layer.succeed(PluginApi, bb)),
  );

const HOST = "host_1";
const SETTINGS = "/home/me/.claude.json";
const CODEX = "/home/me/.codex/config.toml";
const URL_DOCS = "https://docs.example.com/mcp";
const TOKEN = "Bearer token-that-must-stay-put";

type Copy = { key: string; name: string; source: string; agent: string; path: string };

/** The gateway and one machine's files, as the module reaches them through the SDK. */
async function setup({
  state = "ok",
  needsValues = [] as string[],
  /** What bb answers for these methods instead. */
  answers = {} as Record<string, unknown>,
} = {}) {
  const files = new Map([
    [
      SETTINGS,
      JSON.stringify(
        {
          theme: "dark",
          mcpServers: {
            docs: { url: URL_DOCS, headers: { Authorization: TOKEN } },
            other: { command: "x" },
          },
        },
        null,
        2,
      ),
    ],
    [CODEX, `model = "sol"\n\n[mcp_servers.docs]\nurl = "${URL_DOCS}"\n`],
  ]);
  const copies: Copy[] = [
    { key: "k_claude", name: "docs", source: "claude-user", agent: "Claude Code", path: SETTINGS },
    { key: "k_codex", name: "docs", source: "codex-config", agent: "Codex", path: CODEX },
  ];
  const connections: { id: string; slug: string; url: string }[] = [];
  const calls: { method: string; input: unknown }[] = [];
  const logs: string[] = [];
  const published: unknown[] = [];
  let beforeWrite: (() => void) | null = null;
  const connection = (entry: (typeof connections)[number]) => ({
    ...entry,
    name: entry.slug,
    enabled: true,
    homeProjectId: null,
    signIn: null,
  });
  const defined = (copy: Copy) => files.get(copy.path)!.includes(URL_DOCS);
  const answer = (method: string): unknown => {
    if (method in answers) return answers[method];
    switch (method) {
      case "connections.list":
        return { connections: connections.map(connection) };
      case "connections.test":
        return state === "ok"
          ? { ok: true }
          : {
              ok: false,
              reason: state === "sign-in" ? "needs_sign_in" : "timeout",
              error: "No answer.",
            };
      case "imports.scan":
        return {
          found: copies.filter(defined).map(({ key, name, source, agent, path }) => ({
            key,
            name,
            source,
            agent,
            path,
            transport: "http",
            url: URL_DOCS,
            needsValues,
            reason: connections[0] === undefined ? null : "Already connected.",
            existing: connections[0]?.slug ?? null,
          })),
          unreadable: [],
        };
      case "imports.apply":
        connections.push({ id: "con_docs", slug: "docs", url: URL_DOCS });
        return { added: [{ connection: connection(connections[0]!), needsValues }], skipped: [] };
      default:
        return null;
    }
  };
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const bb = {
    log: { warn: (line: string) => logs.push(line) },
    realtime: { publish: (...event: unknown[]) => published.push(event) },
    sdk: {
      plugins: {
        callRpc: async ({
          method,
          input,
          outputSchema,
        }: {
          method: string;
          input: unknown;
          outputSchema: { parse: (value: unknown) => unknown };
        }) => {
          calls.push({ method, input });
          return outputSchema.parse(await answer(method));
        },
      },
      hosts: { directory: async () => ({ directory: "/home/me" }) },
      files: {
        read: async ({ path }: { path: string }) => {
          const content = files.get(path);
          if (content === undefined) throw Object.assign(new Error("missing"), { status: 404 });
          return { content, contentEncoding: "utf8", sha256: sha(content) };
        },
        write: async ({
          path,
          content,
          expectedSha256,
        }: {
          path: string;
          content: string;
          expectedSha256: string;
        }) => {
          beforeWrite?.();
          beforeWrite = null;
          if (sha(files.get(path)!) !== expectedSha256) return { outcome: "conflict" };
          files.set(path, content);
          return { outcome: "written", sha256: sha(content) };
        },
      },
    },
  };
  return {
    mcp: await openService(Mcp, mcpLayer(bb as never), bb.log),
    files,
    calls,
    connections,
    logs,
    published,
    onWrite: (run: () => void) => (beforeWrite = run),
    places: copies.map(({ key }) => ({ hostId: HOST, key })),
  };
}

test("the agents keep their copies until bb's own copy answers", async () => {
  for (const [state, next] of [
    ["sign-in", "sign-in"],
    ["down", null],
  ] as const) {
    const { mcp, files, places } = await setup({ state });
    const before = new Map(files);
    expect(await mcp.mcpMove({ places })).toMatchObject({ outcome: "kept", next });
    expect(files).toEqual(before);
    await expect(mcp.mcpRemoveCopies({ connection: "con_docs", places })).rejects.toThrow();
    expect(files).toEqual(before);
  }
});

test("a server that needs a token says so, and passes on only the header it asked for", async () => {
  const { mcp, places, calls } = await setup({ state: "sign-in", needsValues: ["Authorization"] });
  expect(await mcp.mcpMove({ places })).toMatchObject({ outcome: "kept", next: "values" });
  await mcp.mcpMove({ places, values: { Authorization: TOKEN, "X-Other": "no" } });
  expect(calls.filter(({ method }) => method === "connections.setHeaderValues")).toEqual([
    {
      method: "connections.setHeaderValues",
      input: { connection: "con_docs", values: { Authorization: TOKEN } },
    },
  ]);
});

test("nothing the page or the log gets holds a header value or a key in an address", async () => {
  const { mcp, places, logs } = await setup({ needsValues: ["Authorization"] });
  const seen = JSON.stringify([
    await mcp.mcpScan({ hostId: HOST }),
    await mcp.mcpMove({ places, values: { Authorization: TOKEN } }),
    await mcp.mcpServers(),
    logs,
  ]);
  expect(seen).not.toContain("token-that-must-stay-put");
  expect(displayAddress("https://u:p@mcp.example.com/s/abcdEFGH1234abcdEFGH1234?key=1#x")).toBe(
    "https://mcp.example.com/s/…",
  );
});

const command = {
  key: "k_blender",
  name: "blender",
  source: "claude-user",
  agent: "Claude Code",
  path: SETTINGS,
  transport: "stdio",
  url: null,
  existing: null,
};

test("a connection that runs a command shows it, and says when it waits for approval", async () => {
  const shared = { slug: "x", enabled: true, homeProjectId: null, signIn: null };
  const { mcp } = await setup({
    answers: {
      "connections.list": {
        connections: [
          { ...shared, id: "old", name: "From 0.52.0", url: URL_DOCS },
          { ...shared, id: "http", name: "Docs", url: URL_DOCS, command: null },
          {
            ...shared,
            id: "local",
            name: "Blender",
            url: "",
            command: {
              hostId: HOST,
              command: "/usr/bin/uvx",
              args: ["blender-mcp"],
              cwd: null,
              env: [],
            },
          },
        ],
      },
      "connections.test": { ok: false, reason: "needs_approval", error: "Approve it." },
    },
  });
  const { servers } = await mcp.mcpServers();
  expect(servers.map(({ address, command: runs }) => [address, runs])).toEqual([
    [URL_DOCS, undefined],
    [URL_DOCS, undefined],
    [null, "/usr/bin/uvx …"],
  ]);
  expect(await mcp.mcpHealth({ connection: "local" })).toEqual({
    state: "approval",
    message: "Approve it.",
  });
});

/** The gateway's answers to checks, given by hand and in any order. */
async function byHand(more: Record<string, unknown> = {}) {
  const answers: Record<string, unknown> = { ...more };
  const made = await setup({ answers });
  const next = () => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    answers["connections.test"] = promise;
    return resolve;
  };
  const checks = () => made.calls.filter(({ method }) => method === "connections.test").length;
  return { ...made, answers, next, checks };
}
const OUT = { ok: false, reason: "needs_sign_in", error: "Sign in." };

test("a check asked for after a sign-in began never joins one from before", async () => {
  for (const status of ["open", "signed_in"]) {
    const { mcp, next, checks } = await byHand({
      "connections.signIn": { status, authorizationUrl: "https://a.example" },
    });
    const old = next();
    const before = mcp.mcpHealth({ connection: "docs" });
    await mcp.mcpSignIn({ connection: "docs" });
    const fresh = next();
    const after = mcp.mcpHealth({ connection: "docs" });
    old({ ok: true });
    expect(await before).toMatchObject({ state: "ok" });
    // The old one ending leaves the new one shared.
    const joined = mcp.mcpHealth({ connection: "docs" });
    fresh(OUT);
    expect(await Promise.all([after, joined])).toMatchObject([
      { state: "sign-in" },
      { state: "sign-in" },
    ]);
    expect(checks()).toBe(2);
  }
});

test("a Cursor server that runs a command or has no web address is never taken for one bb has", async () => {
  const { mcp, files } = await setup({
    answers: {
      "connections.list": {
        connections: [
          {
            id: "con_local",
            slug: "blender",
            name: "Blender",
            url: "",
            command: { command: "/usr/bin/uvx", args: [] },
            enabled: true,
            homeProjectId: null,
            signIn: null,
          },
          {
            id: "con_docs",
            slug: "docs",
            name: "Docs",
            url: URL_DOCS,
            enabled: true,
            homeProjectId: null,
            signIn: null,
          },
        ],
      },
    },
  });
  const path = "/home/me/.cursor/mcp.json";
  files.set(
    path,
    JSON.stringify({
      mcpServers: {
        empty: { command: "node", url: "" },
        both: { command: "npx", url: URL_DOCS },
        socket: { url: "ws://127.0.0.1:1" },
        hostless: { url: "https://" },
        named: { url: "https://me:pass@wiki.example.com/mcp" },
      },
    }),
  );
  const before = files.get(path);
  const found = (await mcp.mcpScan({ hostId: HOST })).found.filter(({ path: at }) => at === path);
  expect(found.map(({ name, reason, connection }) => [name, reason, connection])).toEqual([
    ["empty", "Can't be moved: runs a local command", null],
    ["both", "Can't be moved: runs a local command", null],
    ["socket", "Not a complete HTTP or HTTPS address.", null],
    ["hostless", "Not a complete HTTP or HTTPS address.", null],
    ["named", null, null],
  ]);
  const places = found.map(({ key }) => ({ hostId: HOST, key }));
  expect(await mcp.mcpRemoveCopies({ connection: "con_local", places })).toMatchObject({
    removed: 0,
  });
  expect(files.get(path)).toBe(before);
});

test("Move to bb refuses what bb can't take even when bb has that address, and removes nothing", async () => {
  const reason = "Headers supplied by a command cannot be imported.";
  const docs = { id: "con_docs", slug: "docs", url: URL_DOCS };
  const entry = {
    ...command,
    name: "docs",
    transport: "http",
    url: URL_DOCS,
    needsValues: [],
    existing: "docs",
  };
  const codex = { ...entry, source: "codex-config", agent: "Codex", path: CODEX };
  const scanned = (inClaude: string, inCodex: string) => ({
    "imports.scan": {
      found: [
        { ...entry, key: "k_0", reason: inClaude },
        { ...codex, key: "k_1", reason: inCodex },
      ],
      unreadable: [],
    },
  });
  const places = [0, 1].map((at) => ({ hostId: HOST, key: `k_${at}` }));

  const first = await setup({ answers: scanned(reason, "Already connected.") });
  first.connections.push(docs);
  const before = new Map(first.files);
  await expect(first.mcp.mcpMove({ places })).rejects.toMatchObject({ message: reason });
  expect(first.files).toEqual(before);

  // A later copy with a reason stays too.
  const later = await setup({ answers: scanned("Already connected.", reason) });
  later.connections.push(docs);
  const moved = await later.mcp.mcpMove({ places });
  expect(moved.outcome).toBe("kept");
  expect(moved.message).toContain("docs in Codex changed.");
  expect(later.files.get(SETTINGS)).not.toContain(URL_DOCS);
  expect(later.files.get(CODEX)).toBe(before.get(CODEX));
});
