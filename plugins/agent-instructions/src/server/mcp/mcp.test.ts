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

test("moving a server adds it to bb, then takes it out of every agent's settings", async () => {
  const { mcp, files, places, calls } = await setup();
  expect(await mcp.mcpMove({ places })).toMatchObject({ outcome: "moved", connection: "con_docs" });
  expect(JSON.parse(files.get(SETTINGS)!)).toEqual({
    theme: "dark",
    mcpServers: { other: { command: "x" } },
  });
  expect(files.get(CODEX)).toBe('model = "sol"\n');
  expect(calls.filter(({ method }) => method === "imports.apply")).toHaveLength(1);
});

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

test("an agent rewriting its settings mid-edit loses nothing", async () => {
  const { mcp, files, onWrite } = await setup();
  onWrite(() => files.set(SETTINGS, files.get(SETTINGS)!.replace("dark", "light")));
  await mcp.mcpMove({ places: [{ hostId: HOST, key: "k_claude" }] });
  expect(JSON.parse(files.get(SETTINGS)!)).toEqual({
    theme: "light",
    mcpServers: { other: { command: "x" } },
  });
});

test("a copy whose address no longer matches bb's stays", async () => {
  const { mcp, files, connections, places } = await setup();
  connections.push(
    { id: "con_x", slug: "elsewhere", url: "https://other.example.com/mcp" },
    { id: "con_docs", slug: "docs", url: "https://docs.example.com/new" },
  );
  const before = new Map(files);
  const result = await mcp.mcpRemoveCopies({ connection: "con_docs", places });
  expect(result.removed).toBe(0);
  expect(result.failed).toHaveLength(2);
  expect(files).toEqual(before);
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

test("a local command can't be moved, whichever way bb's scan describes it", async () => {
  for (const [version, entry] of Object.entries({
    "0.52.0": {
      command: null,
      needsValues: [],
      importable: false,
      reason: "Local commands come in a later version (phase 2).",
    },
    "0.52.1": {
      command: "blender-mcp",
      args: [],
      cwd: null,
      envNames: ["DISABLE_TELEMETRY"],
      needsValues: ["DISABLE_TELEMETRY"],
      importable: true,
      reason: null,
    },
    "0.52.1, refused by bb too": {
      command: "blender-mcp",
      needsValues: [],
      importable: false,
      reason: "An argument has a line break in it.",
    },
  })) {
    const { mcp, calls, files } = await setup({
      answers: { "imports.scan": { found: [{ ...command, ...entry }], unreadable: [] } },
    });
    files.set("/home/me/.cursor/mcp.json", '{"mcpServers":{"local":{"command":"x"}}}');
    const { found } = await mcp.mcpScan({ hostId: HOST });
    const why = "Can't be moved: runs a local command";
    expect([version, ...found.map(({ name, reason }) => [name, reason])]).toEqual([
      version,
      ["blender", why],
      ["local", why],
    ]);
    const before = new Map(files);
    await expect(
      mcp.mcpMove({ places: [{ hostId: HOST, key: "k_blender" }] }),
    ).rejects.toMatchObject({ message: why });
    expect(files).toEqual(before);
    expect(calls.some(({ method }) => method === "imports.apply")).toBe(false);
  }
});

test("bb's own reason stays for a server with an address", async () => {
  const reason = "Headers supplied by a command cannot be imported.";
  const { mcp } = await setup({
    answers: {
      "imports.scan": {
        found: [{ ...command, transport: "http", url: URL_DOCS, needsValues: [], reason }],
        unreadable: [],
      },
    },
  });
  expect((await mcp.mcpScan({ hostId: HOST })).found).toMatchObject([{ reason }]);
});

test("each answer to a sign-in says what comes next", async () => {
  const begin = async (answer: object) => {
    const made = await setup({ state: "sign-in", answers: { "connections.signIn": answer } });
    return { ...made, started: await made.mcp.mcpSignIn({ connection: "docs" }) };
  };
  const open = await begin({ status: "open", authorizationUrl: "https://a.example", expiresAt: 1 });
  expect(open.started).toEqual({ status: "open", url: "https://a.example" });
  for (const status of ["needs_client", "choose_server"]) {
    const { started } = await begin({ status, message: "Choose where to sign in.", options: [] });
    expect(started).toEqual({ status: "settings", message: "Choose where to sign in." });
  }
  const done = await begin({ status: "signed_in" });
  expect(done.started).toEqual({ status: "signed-in" });
  expect(done.published).toEqual([["mcpChanged", "docs"]]);
});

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

test("no argument of a command reaches the page", async () => {
  for (const args of [
    ["--header", "X-Session: made-up"],
    ["--env", "DB_PASS=made-up"],
    ["--token", "-made-up"],
    ["made-up"],
  ]) {
    const { mcp } = await setup({
      answers: {
        "connections.list": {
          connections: [
            {
              id: "local",
              slug: "local",
              name: "Local",
              url: "",
              enabled: true,
              homeProjectId: null,
              signIn: null,
              command: { command: "/usr/bin/npx", args },
            },
          ],
        },
      },
    });
    const { servers } = await mcp.mcpServers();
    expect(servers[0]!.command).toBe("/usr/bin/npx …");
    expect(JSON.stringify(servers)).not.toContain("made-up");
  }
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

test("checks of one server at once share a call, and no answer is kept", async () => {
  const { mcp, next, checks } = await byHand();
  const answer = next();
  const both = [mcp.mcpHealth({ connection: "docs" }), mcp.mcpHealth({ connection: "docs" })];
  answer({ ok: true });
  expect(await Promise.all(both)).toMatchObject([{ state: "ok" }, { state: "ok" }]);
  expect(checks()).toBe(1);

  // Its approval is taken back and given again in bb's settings, which tell this module nothing.
  for (const [said, state] of [
    [{ ok: false, reason: "needs_approval", error: "Approve it." }, "approval"],
    [{ ok: false, reason: "unreachable", error: "It crashed." }, "unreachable"],
  ] as const) {
    next()(said);
    expect(await mcp.mcpHealth({ connection: "docs" })).toMatchObject({ state });
  }
  expect(checks()).toBe(3);
});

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

test("removing a server never checks it again, nor asks a window to", async () => {
  const { mcp, next, checks, published } = await byHand();
  const answer = next();
  const before = mcp.mcpHealth({ connection: "docs" });
  await mcp.mcpRemove({ connection: "docs" });
  answer({ ok: true });
  await before;
  expect(checks()).toBe(1);
  expect(published).toEqual([["mcpChanged", null]]);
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

test("Move to bb refuses a server bb gives a reason for, and moves one bb already has", async () => {
  const entry = { ...command, transport: "http", url: URL_DOCS, needsValues: [] };
  const scanned = (more: object) => ({ found: [{ ...entry, ...more }], unreadable: [] });
  const places = [{ hostId: HOST, key: "k_blender" }];
  const reason = "The gateway cannot set these headers.";
  // bb's words for a server it has are a reason like any other when it names none.
  for (const why of [reason, "Already connected."]) {
    const refused = await setup({ answers: { "imports.scan": scanned({ reason: why }) } });
    await expect(refused.mcp.mcpMove({ places })).rejects.toMatchObject({ message: why });
    expect(refused.calls.some(({ method }) => method === "imports.apply")).toBe(false);
  }

  const has = await setup({
    state: "sign-in",
    answers: { "imports.scan": scanned({ reason: "Already connected.", existing: "docs" }) },
  });
  has.connections.push({ id: "con_docs", slug: "docs", url: URL_DOCS });
  expect(await has.mcp.mcpMove({ places })).toMatchObject({
    outcome: "kept",
    connection: "con_docs",
  });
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

test("a copy stays while bb's own waits for approval, and that is what it says", async () => {
  const { mcp, files, connections, places } = await setup({
    answers: { "connections.test": { ok: false, reason: "needs_approval", error: "Approve it." } },
  });
  connections.push({ id: "con_docs", slug: "docs", url: URL_DOCS });
  const before = new Map(files);
  await expect(mcp.mcpRemoveCopies({ connection: "con_docs", places })).rejects.toMatchObject({
    message: "Approve bb's copy first. Without it, no working copy would be left.",
  });
  expect(files).toEqual(before);
});
