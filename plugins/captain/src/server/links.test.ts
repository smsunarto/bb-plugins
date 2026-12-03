import Database from "better-sqlite3";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { checkLinkLabel, checkLinkUrl } from "../contract/link.ts";
import type { QueueItem } from "../contract/queue.ts";
import { captainHost, newCaptain, type CaptainHost } from "../../test/test-host.ts";
import { DEFAULT_LINK_LABEL, parseLink } from "./links.ts";
import { openNotes } from "./notes.ts";
import { ownPendingShape } from "./rpc.ts";
import { ensureUnnumberedTables } from "./store/migrations.ts";

type Run = Awaited<ReturnType<CaptainHost["runCli"]>>;
type Items = { items: QueueItem[] };
const json = (result: Run) =>
  JSON.parse(result.stdout) as {
    ok: boolean;
    results: ({ id: string; state: string; data?: Record<string, unknown> } & Record<
      string,
      unknown
    >)[];
    blockers?: { reason: string; fix: string }[];
  };

const SESSION = "0f8e1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f";

async function setup() {
  const host = await captainHost();
  const captainId = await newCaptain(host);
  host.addTask("BBPLUGINS-1", { title: "Render PR images" });
  const as = (argv: string[]) => host.runCli(argv, { threadId: captainId });
  const asks = async () => ((await host.callRpc("asks", { captainId })) as Items).items;
  const notes = async () => ((await host.callRpc("notes", { captainId })) as Items).items;
  const crew = async () => ((await host.callRpc("crew", { captainId })) as Items).items;
  return { host, captainId, as, asks, notes, crew };
}

const access = (...extra: string[]) => [
  "ask",
  "Sign in to Linear for the issue sync",
  "--kind",
  "access",
  "--option",
  "Done",
  "--option",
  "Can't now",
  "--detail",
  "1. Click Sign in to Linear.\n2. Sign in.\n3. Click Done.",
  ...extra,
  "--json",
];

describe("a banner link's URL", () => {
  test.each([
    ["https://linear.app/login", "https://linear.app/login", "linear.app"],
    ["  https://expo.dev/login?next=/  ", "https://expo.dev/login?next=/", "expo.dev"],
    ["http://localhost:5173/auth", "http://localhost:5173/auth", "localhost:5173"],
    ["http://127.0.0.1:8080/", "http://127.0.0.1:8080/", "127.0.0.1:8080"],
    ["https://bücher.example/", "https://xn--bcher-kva.example/", "xn--bcher-kva.example"],
    [
      "https://accounts.linear.app/login",
      "https://accounts.linear.app/login",
      "accounts.linear.app",
    ],
  ])("%s is allowed, normalized", (raw, url, host) => {
    expect(checkLinkUrl(raw)).toEqual({ ok: true, url, host });
  });

  test.each([
    ["", "the URL is empty"],
    ["linear.app/login", "it is not an absolute URL"],
    ["http://linear.app/login", "http: is allowed only on localhost or 127.0.0.1, not linear.app"],
    ["http://10.0.0.2:3000/", "http: is allowed only on localhost or 127.0.0.1, not 10.0.0.2"],
    ["javascript:alert(1)", "javascript: links are not allowed"],
    ["data:text/html,<b>x</b>", "data: links are not allowed"],
    ["file:///etc/passwd", "file: links are not allowed"],
    ["linear://issue/ABC-1", "linear: links are not allowed"],
    ["https://linear.app@evil.example/", "the URL carries a user name or password before its host"],
    ["https://a b.example/", "the URL holds whitespace or a control character"],
    [`https://x.example/${"a".repeat(2048)}`, "the URL is over 2048 characters"],
    // Short as typed, but each é is 6 characters once normalized.
    [`https://x.com/${"é".repeat(1000)}`, "the URL is over 2048 characters"],
    // The banner shows a host's end, so `com.` would be all it kept whole.
    [
      "https://secure-login.notgithub.com./",
      "the host secure-login.notgithub.com. has an empty label or a trailing dot",
    ],
    ["https://evil.github.io./", "the host evil.github.io. has an empty label or a trailing dot"],
    [
      "https://linear.app..evil.com/",
      "the host linear.app..evil.com has an empty label or a trailing dot",
    ],
  ])("%j is refused: %s", (raw, reason) => {
    expect(checkLinkUrl(raw)).toEqual({ ok: false, reason });
  });

  test("the default label does not repeat the host the button shows beside it", () => {
    expect(DEFAULT_LINK_LABEL).toBe("Open page");
    expect(parseLink({ url: "https://linear.app/login" }).link).toEqual({
      url: "https://linear.app/login",
      label: "Open page",
      bbBrowser: false,
    });
  });

  test.each([
    ["Sign in \u202Eppa.raenil", "bidi override"],
    ["Sign\u0000in", "NUL"],
    ["Sign\tin", "tab"],
    ["Sign\u200Bin", "zero-width space"],
    ["Sign\nin", "newline"],
    ["Sign\u2028in", "line separator"],
    ["Sign\u2029in", "paragraph separator"],
    ["\u3164\u3164\u3164", "Hangul filler, blank"],
    ["Sign\u115Fin", "Hangul choseong filler"],
  ])("a label with a control or formatting character is refused: %j (%s)", (label) => {
    expect(checkLinkLabel(label).ok).toBe(false);
    expect(parseLink({ url: "https://x.example/", urlLabel: label }).blockers).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("control or formatting character"),
      }),
    ]);
  });

  test("a label is one line of at most 24 columns, wide characters counting 2", () => {
    expect(parseLink({ url: "https://x.example/", urlLabel: "a".repeat(24) }).blockers).toEqual([]);
    expect(parseLink({ url: "https://x.example/", urlLabel: "a".repeat(25) }).blockers).toEqual([
      expect.objectContaining({ reason: expect.stringContaining("(this is 25)") }),
    ]);
    expect(
      parseLink({ url: "https://x.example/", urlLabel: "サインイン".repeat(3) }).blockers,
    ).toHaveLength(1);
  });
});

describe("bb captain ask --url", () => {
  test("an access ask carries its link to the banner as given", async () => {
    const { as, asks } = await setup();
    const result = await as(
      access(
        "--url",
        "https://linear.app/login",
        "--url-label",
        "Sign in to Linear",
        "--bb-browser",
      ),
    );
    expect(result.exitCode).toBe(0);
    const link = { url: "https://linear.app/login", label: "Sign in to Linear", bbBrowser: true };
    expect(json(result).results[0]).toEqual(expect.objectContaining({ link }));
    expect(await asks()).toEqual([expect.objectContaining({ askKind: "access", link })]);
  });

  test("an invalid URL is refused with a fix, and nothing opens", async () => {
    const { as, asks } = await setup();
    for (const url of ["http://linear.app/", "javascript:alert(1)", "https://u:p@linear.app/"]) {
      const result = await as(access("--url", url));
      expect(result.exitCode).toBe(1);
      expect(json(result).blockers).toEqual([
        expect.objectContaining({
          reason: expect.stringMatching(/^--url refused: /u),
          fix: expect.stringContaining("pass an https:// URL"),
        }),
      ]);
    }
    expect(await asks()).toEqual([]);
  });

  test("--url-label or --bb-browser without --url is refused", async () => {
    const { as } = await setup();
    const result = await as(access("--url-label", "Sign in", "--bb-browser"));
    expect(result.exitCode).toBe(1);
    expect(json(result).blockers).toEqual([
      { reason: "--url-label names a link's button", fix: "pass --url <https-url>" },
      { reason: "--bb-browser opens a link", fix: "pass --url <https-url>" },
    ]);
  });

  test("an ask that is not access takes no --url", async () => {
    const { as } = await setup();
    const result = await as([
      "ask",
      "Pick the cache",
      "--task",
      "BBPLUGINS-1",
      "--option",
      "Redis",
      "--option",
      "SQLite",
      "--detail",
      "d",
      "--url",
      "https://linear.app/",
      "--json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(json(result).blockers?.[0]?.reason).toBe(
      "only an access ask takes --url or --browser-session; this is decision",
    );
  });

  test("an access ask without a URL is stored and served exactly as before", async () => {
    const { as, asks } = await setup();
    const result = await as(access());
    expect(result.exitCode).toBe(0);
    expect(json(result).results[0]).not.toHaveProperty("link");
    const [item] = await asks();
    expect(item).not.toHaveProperty("link");
    expect(item).not.toHaveProperty("browser");
  });

  test("a rerun with a new URL replaces the expired one; a rerun with none keeps it", async () => {
    const { as, asks } = await setup();
    await as(access("--url", "https://linear.app/login?token=old"));
    const rerun = await as(access("--url", "https://linear.app/login?token=new"));
    expect(json(rerun).results[0]?.state).toBe("exists");
    expect(await asks()).toEqual([
      expect.objectContaining({
        link: expect.objectContaining({ url: "https://linear.app/login?token=new" }),
      }),
    ]);
    await as(access());
    expect(await asks()).toEqual([
      expect.objectContaining({
        link: expect.objectContaining({ url: "https://linear.app/login?token=new" }),
      }),
    ]);
  });
});

describe("bb captain post --kind blocker --url", () => {
  const blocker = (...extra: string[]) => [
    "post",
    "Sign in to expo.dev on Dev Mac",
    "--kind",
    "blocker",
    "--detail",
    "1. Open it.\n2. Sign in.",
    ...extra,
    "--json",
  ];

  test("a blocker carries its link; a rerun with a new one updates it", async () => {
    const { as, notes } = await setup();
    const first = await as(blocker("--url", "https://expo.dev/login"));
    expect(first.exitCode).toBe(0);
    expect(await notes()).toEqual([
      expect.objectContaining({
        noteKind: "blocker",
        link: { url: "https://expo.dev/login", label: "Open page", bbBrowser: false },
      }),
    ]);
    const again = await as(
      blocker("--url", "https://expo.dev/login?again=1", "--url-label", "Sign in"),
    );
    expect(json(again).results[0]?.state).toBe("updated");
    expect(await notes()).toEqual([
      expect.objectContaining({
        link: { url: "https://expo.dev/login?again=1", label: "Sign in", bbBrowser: false },
      }),
    ]);
  });

  test("answers and results take no --url, and a bad URL is refused", async () => {
    const { as, notes } = await setup();
    const result = await as([
      "post",
      "Shipped",
      "--kind",
      "result",
      "--url",
      "https://x.example/",
      "--json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(json(result).blockers?.[0]?.reason).toBe(
      "only a blocker note takes --url or --browser-session; this is result",
    );
    const bad = await as(blocker("--url", "ftp://x.example/"));
    expect(bad.exitCode).toBe(1);
    expect(await notes()).toEqual([]);
  });

  test("a rerun with new detail and no --url keeps the stored link", async () => {
    const { as, notes } = await setup();
    await as(blocker("--url", "https://expo.dev/login"));
    const rerun = await as([
      "post",
      "Sign in to expo.dev on Dev Mac",
      "--kind",
      "blocker",
      "--detail",
      "1. Open it.\n2. Sign in with the team account.",
      "--json",
    ]);
    expect(json(rerun).results[0]?.state).toBe("updated");
    expect(await notes()).toEqual([
      expect.objectContaining({
        detail: "1. Open it.\n2. Sign in with the team account.",
        link: expect.objectContaining({ url: "https://expo.dev/login" }),
      }),
    ]);
  });

  test("a blocker without a URL has no link key", async () => {
    const { as, notes } = await setup();
    await as(blocker());
    const [item] = await notes();
    expect(item).not.toHaveProperty("link");
  });
});

describe("--browser-session", () => {
  async function withSession(state: "ready" | "stopped" = "ready") {
    const ctx = await setup();
    const crew = "thr_crewbrowser";
    ctx.host.addThread({ id: crew, parentThreadId: ctx.captainId, status: "idle" });
    ctx.host.browserSessions.set(crew, [
      {
        id: SESSION,
        threadId: crew,
        hostId: "host_devmac",
        backend: "desktop",
        state,
        createdAt: 1,
        expiresAt: Date.now() + 60 * 60_000,
      },
    ]);
    return { ...ctx, crew };
  }

  test("a crew's open session is found and served with its thread and host", async () => {
    const { as, asks, crew } = await withSession();
    const result = await as(access("--browser-session", SESSION.toUpperCase()));
    expect(result.exitCode).toBe(0);
    expect(await asks()).toEqual([
      expect.objectContaining({
        browser: { sessionId: SESSION, threadId: crew, hostId: "host_devmac", backend: "desktop" },
      }),
    ]);
  });

  test("an unknown, malformed or stopped session is refused with its fix", async () => {
    const { as, asks } = await withSession("stopped");
    const stopped = await as(access("--browser-session", SESSION));
    expect(json(stopped).blockers?.[0]).toEqual({
      reason: `browser session ${SESSION} has stopped`,
      fix: "have its thread open a new session and pass the new id",
    });
    const unknown = await as(access("--browser-session", "00000000-0000-4000-8000-000000000000"));
    expect(json(unknown).blockers?.[0]?.reason).toContain("no open browser session");
    const malformed = await as(access("--browser-session", "abc"));
    expect(json(malformed).blockers?.[0]?.reason).toContain(
      "is not a browser-automation session id",
    );
    expect(await asks()).toEqual([]);
  });

  test("a rerun naming only a session keeps the stored link, and the reverse", async () => {
    const { as, asks, crew } = await withSession();
    await as(access("--url", "https://linear.app/login"));
    const rerun = await as(access("--browser-session", SESSION));
    expect(json(rerun).results[0]?.state).toBe("exists");
    const both = expect.objectContaining({
      link: expect.objectContaining({ url: "https://linear.app/login" }),
      browser: expect.objectContaining({ sessionId: SESSION, threadId: crew }),
    });
    expect(await asks()).toEqual([both]);
    await as(access("--url", "https://linear.app/login"));
    expect(await asks()).toEqual([both]);
  });

  test("a blocker note rerun naming only a session keeps its link", async () => {
    const { as, notes } = await withSession();
    const post = (...extra: string[]) =>
      as(["post", "Sign in to expo.dev", "--kind", "blocker", ...extra, "--json"]);
    await post("--url", "https://expo.dev/login");
    expect(json(await post("--browser-session", SESSION)).results[0]?.state).toBe("updated");
    expect(await notes()).toEqual([
      expect.objectContaining({
        link: expect.objectContaining({ url: "https://expo.dev/login" }),
        browser: expect.objectContaining({ sessionId: SESSION }),
      }),
    ]);
  });

  test("a blocker note takes a session too", async () => {
    const { as, notes, crew } = await withSession();
    const result = await as([
      "post",
      "Sign in to expo.dev in the crew's browser",
      "--kind",
      "blocker",
      "--browser-session",
      SESSION,
      "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expect(await notes()).toEqual([
      expect.objectContaining({ browser: expect.objectContaining({ threadId: crew }) }),
    ]);
  });
});

describe("secret requests on the banner", () => {
  const VALUE = "s3cr3t-VALUE-never-shown";
  /** A pending `bb secret request` form, with a value planted where Captain must not look. */
  const secretForm = (threadId: string, id: string) => ({
    id,
    threadId,
    status: "pending",
    createdAt: 2_000,
    origin: { kind: "plugin", pluginId: "scott-secrets", rendererId: "secret-request" },
    payload: {
      kind: "plugin",
      title: "Add secrets",
      data: {
        purpose: "Linear API access for the issue sync",
        destination: { kind: "dotenv", path: "/repo/.env" },
        fields: [
          { name: "LINEAR_API_KEY", description: "Personal key", value: VALUE },
          { name: "not a name; DROP", description: null },
        ],
        values: { LINEAR_API_KEY: VALUE },
      },
      presentation: { label: { pending: "Requesting LINEAR_API_KEY", completed: "x" } },
    },
    resolution: { kind: "plugin_submitted", description: { payload: { values: { X: VALUE } } } },
  });

  test("a crew thread's pending form shows its names and purpose, and jumps to the thread", async () => {
    const { host, captainId, as, crew } = await setup();
    const thread = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    const crewId = String(json(thread).results[0]?.["thread"]);
    host.updateThread(crewId, { status: "active", hasPendingInteraction: true });
    host.interactions.set(crewId, [secretForm(crewId, "pint_crew")]);
    const items = await crew();
    expect(items).toEqual([
      expect.objectContaining({
        kind: "blocked",
        key: "blocked:pint_crew",
        threadId: crewId,
        role: "Implement",
        secret: {
          names: ["LINEAR_API_KEY"],
          purpose: "Linear API access for the issue sync",
          path: "/repo/.env",
          // Every field counts, the one with a bad name too: a secret step binds only one.
          count: 2,
        },
      }),
    ]);
    expect(JSON.stringify(items)).not.toContain(VALUE);
    expect(captainId).not.toBe(crewId);
  });

  test("a crew thread that reported Blocked: and went idle still shows its background request", async () => {
    const { host, as, crew } = await setup();
    const thread = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    const crewId = String(json(thread).results[0]?.["thread"]);
    host.updateThread(crewId, { status: "idle", hasPendingInteraction: true });
    host.interactions.set(crewId, [secretForm(crewId, "pint_idle_crew")]);
    expect(await crew()).toEqual([
      expect.objectContaining({
        key: "blocked:pint_idle_crew",
        threadId: crewId,
        task: "BBPLUGINS-1",
        secret: expect.objectContaining({ names: ["LINEAR_API_KEY"], path: "/repo/.env" }),
      }),
    ]);
  });

  test("the Captain's own pending form shows while its turn runs, and leaves once answered", async () => {
    const { host, captainId, crew } = await setup();
    host.updateThread(captainId, { status: "active" });
    host.interactions.set(captainId, [secretForm(captainId, "pint_own")]);
    const items = await crew();
    expect(items).toEqual([
      expect.objectContaining({
        kind: "blocked",
        key: "blocked:pint_own",
        threadId: captainId,
        role: "Captain",
        secret: {
          names: ["LINEAR_API_KEY"],
          purpose: "Linear API access for the issue sync",
          path: "/repo/.env",
          // Every field counts, the one with a bad name too: a secret step binds only one.
          count: 2,
        },
      }),
    ]);
    host.interactions.set(captainId, [
      { ...secretForm(captainId, "pint_own"), status: "resolved" },
    ]);
    expect(await crew()).toEqual([]);
  });

  test("the Captain's own other prompts and an idle Captain add no row", async () => {
    const { host, captainId, crew } = await setup();
    host.updateThread(captainId, { status: "active" });
    host.interactions.set(captainId, [
      {
        id: "int_q",
        threadId: captainId,
        status: "pending",
        createdAt: 1,
        payload: { kind: "user_question" },
      },
    ]);
    expect(await crew()).toEqual([]);
    host.updateThread(captainId, { status: "idle" });
    host.interactions.set(captainId, [secretForm(captainId, "pint_idle")]);
    expect(await crew()).toEqual([]);
  });

  test("an idle Captain's background secret request shows while a steps ask has a secret step", async () => {
    const { host, captainId, crew, as } = await setup();
    host.updateThread(captainId, { status: "idle" });
    host.interactions.set(captainId, [secretForm(captainId, "pint_bg")]);
    expect(await crew()).toEqual([]);
    const path = join(host.storageRoot, "steps.json");
    writeFileSync(
      path,
      JSON.stringify([
        {
          title: "Paste the key",
          action: { kind: "secret", name: "LINEAR_API_KEY", env: ".env" },
        },
      ]),
    );
    const opened = await as([
      "ask",
      "Store the Linear key",
      "--kind",
      "access",
      "--detail",
      "The sync needs it.",
      "--steps-file",
      path,
    ]);
    expect(opened.exitCode, opened.stdout + opened.stderr).toBe(0);
    expect(await crew()).toEqual([
      expect.objectContaining({ key: "blocked:pint_bg", role: "Captain" }),
    ]);
  });

  test("no secret value reaches Captain's storage or any RPC payload", async () => {
    const { host, captainId, as, crew, asks, notes } = await setup();
    host.updateThread(captainId, { status: "active" });
    host.interactions.set(captainId, [secretForm(captainId, "pint_own")]);
    await as(access("--url", "https://linear.app/login"));
    const payloads = [
      await crew(),
      await asks(),
      await notes(),
      await host.callRpc("needsYou", { keys: [captainId] }),
      await host.callRpc("crewRoster", { captainId }),
    ];
    expect(payloads[3]).toEqual({ [captainId]: 2 });
    expect(JSON.stringify(payloads)).toContain("LINEAR_API_KEY");
    expect(JSON.stringify(payloads)).not.toContain(VALUE);
    // Defer writes the row's notice; the value must still never be stored.
    await host.callRpc("defer", { captainId, key: "blocked:pint_own", action: "later" });
    const db = host.bb.storage.database();
    db.pragma("wal_checkpoint(TRUNCATE)");
    const tables = db
      .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all();
    for (const { name } of tables) {
      const rows = db.prepare(`SELECT * FROM "${name}"`).all();
      expect(JSON.stringify(rows), name).not.toContain(VALUE);
    }
    const file = db.name;
    expect(readFileSync(file).includes(Buffer.from(VALUE))).toBe(false);
  });
});

describe("sudo approvals on the banner", () => {
  const PASSWORD = "hunter2-never-shown";
  const sudoForm = (threadId: string, id: string) => ({
    id,
    threadId,
    status: "pending",
    createdAt: 3_000,
    origin: { kind: "plugin", pluginId: "scott-secrets", rendererId: "sudo-request" },
    payload: {
      kind: "plugin",
      title: "Run with sudo",
      data: {
        argv: ["systemctl", "restart", "caddy"],
        cwd: "/repo",
        host: "Dev PC",
        purpose: "Reload the proxy\u202E with the new route",
        cacheMinutes: 5,
        password: PASSWORD,
      },
    },
    resolution: { kind: "plugin_submitted", description: { payload: { password: PASSWORD } } },
  });

  test("a crew's and the Captain's own sudo approvals show the command, never the password", async () => {
    const { host, captainId, as, crew } = await setup();
    const thread = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    const crewId = String(json(thread).results[0]?.["thread"]);
    host.updateThread(crewId, { status: "active", hasPendingInteraction: true });
    host.interactions.set(crewId, [sudoForm(crewId, "pint_sudo_crew")]);
    host.updateThread(captainId, { status: "active" });
    host.interactions.set(captainId, [sudoForm(captainId, "pint_sudo_own")]);
    const sudo = {
      command: "systemctl restart caddy",
      host: "Dev PC",
      purpose: "Reload the proxy with the new route",
    };
    const items = await crew();
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "blocked:pint_sudo_own", role: "Captain", sudo }),
        expect.objectContaining({ key: "blocked:pint_sudo_crew", threadId: crewId, sudo }),
      ]),
    );
    expect(JSON.stringify(items)).not.toContain(PASSWORD);
  });
});

describe("browser sessions found on their own", () => {
  const session = (threadId: string, backend: "desktop" | "local" = "desktop") => ({
    id: SESSION,
    threadId,
    hostId: "host_devmac",
    backend,
    state: "ready",
    createdAt: 1,
    expiresAt: Date.now() + 60 * 60_000,
  });

  test("a blocked crew row offers the session its thread holds", async () => {
    const { host, as, crew } = await setup();
    const thread = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    const crewId = String(json(thread).results[0]?.["thread"]);
    host.updateThread(crewId, { status: "active", hasPendingInteraction: true });
    host.interactions.set(crewId, [
      {
        id: "int_q",
        threadId: crewId,
        status: "pending",
        createdAt: 1,
        payload: { kind: "user_question" },
      },
    ]);
    host.browserSessions.set(crewId, [session(crewId)]);
    expect(await crew()).toEqual([
      expect.objectContaining({
        key: "blocked:int_q",
        browser: {
          sessionId: SESSION,
          threadId: crewId,
          hostId: "host_devmac",
          backend: "desktop",
        },
      }),
    ]);
  });

  test("an access ask about a task gets its crew's open session; an ended one is left out", async () => {
    const { host, captainId, as } = await setup();
    const thread = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    const crewId = String(json(thread).results[0]?.["thread"]);
    host.updateThread(crewId, { status: "idle" });
    host.browserSessions.set(crewId, [session(crewId)]);
    await as(access("--task", "BBPLUGINS-1"));
    const read = async () =>
      (await host.callRpc("crew", { captainId })) as { sessions?: unknown[] };
    expect((await read()).sessions).toEqual([
      {
        task: "BBPLUGINS-1",
        browser: {
          sessionId: SESSION,
          threadId: crewId,
          hostId: "host_devmac",
          backend: "desktop",
        },
      },
    ]);
    host.browserSessions.set(crewId, [{ ...session(crewId), state: "closed" }]);
    expect((await read()).sessions).toBeUndefined();
  });

  test("a steps ask on the task asks its crew for no session: it shows steps, not a browser", async () => {
    const { host, captainId, as } = await setup();
    const thread = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    const crewId = String(json(thread).results[0]?.["thread"]);
    host.updateThread(crewId, { status: "idle" });
    host.browserSessions.set(crewId, [session(crewId)]);
    const file = join(host.storageRoot, "confirm-steps.json");
    writeFileSync(
      file,
      JSON.stringify([{ title: "Approve the app", action: { kind: "confirm" } }]),
    );
    const opened = await as([
      "ask",
      "Approve the Linear app",
      "--kind",
      "access",
      "--task",
      "BBPLUGINS-1",
      "--detail",
      "d",
      "--steps-file",
      file,
      "--json",
    ]);
    expect(opened.exitCode, opened.stdout + opened.stderr).toBe(0);
    const read = (await host.callRpc("crew", { captainId })) as { sessions?: unknown[] };
    expect(read.sessions).toBeUndefined();
  });
});

describe("tables from before BBP-210", () => {
  test("an old notes table gains the link columns once, keeping its rows", () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE notes (
      id TEXT PRIMARY KEY, captain_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('answer', 'result', 'blocker')),
      task_key TEXT, text TEXT NOT NULL, detail TEXT NOT NULL, posted_at INTEGER NOT NULL,
      message_seq INTEGER, seen_at INTEGER, dismissed_at INTEGER,
      dismissed_by TEXT CHECK (dismissed_by IN ('user', 'captain')))`);
    db.prepare(
      "INSERT INTO notes (id, captain_id, kind, text, detail, posted_at) VALUES ('n1', 'thr_c', 'blocker', 'Old', 'd', 1)",
    ).run();
    const storage = { database: () => db } as never;
    const notes = openNotes({ storage });
    openNotes({ storage });
    const columns = db
      .prepare<[], { name: string }>("PRAGMA table_info(notes)")
      .all()
      .map(({ name }) => name);
    expect(columns).toEqual(
      expect.arrayContaining(["link_url", "link_label", "link_bb_browser", "browser_session"]),
    );
    expect(notes.note("n1")).toEqual(
      expect.objectContaining({ text: "Old", link: null, browser: null }),
    );
  });

  test("an old asks table gains the link columns once", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE asks (id TEXT PRIMARY KEY)");
    db.exec(
      "CREATE TABLE pending_adoptions (thread_id TEXT PRIMARY KEY, captain_id TEXT, task_key TEXT, task_id TEXT)",
    );
    db.exec("CREATE TABLE crew_roles (thread_id TEXT PRIMARY KEY, attached_at INTEGER)");
    ensureUnnumberedTables(db as never);
    ensureUnnumberedTables(db as never);
    const columns = db
      .prepare<[], { name: string }>("PRAGMA table_info(asks)")
      .all()
      .map(({ name }) => name);
    expect(columns).toEqual([
      "id",
      "link_url",
      "link_label",
      "link_bb_browser",
      "browser_session",
      "option_details",
      "feedback",
      "steps",
      "step_progress",
      "dismissed_at",
    ]);
  });
});

describe("Ask crew to reopen", () => {
  const listedSession = (threadId: string, state: "ready" | "closed", id = SESSION) => ({
    id,
    threadId,
    hostId: "host_devmac",
    backend: "desktop",
    state,
    createdAt: 1,
    expiresAt: Date.now() + 60 * 60_000,
  });

  async function withEnded() {
    const ctx = await setup();
    const crewId = "thr_crewreopen";
    ctx.host.addThread({ id: crewId, parentThreadId: ctx.captainId, status: "idle" });
    ctx.host.browserSessions.set(crewId, [listedSession(crewId, "closed")]);
    const reopen = (input: Record<string, string> = {}, caller?: unknown) =>
      ctx.host.harness.behavior.callRpc(
        "reopenBrowser",
        { captainId: ctx.captainId, threadId: crewId, sessionId: SESSION, ...input },
        ...((caller === undefined ? [] : [caller]) as []),
      );
    const steers = () => ctx.host.sent.filter((each) => each.threadId === crewId);
    return { ...ctx, crewId, reopen, steers };
  }

  test("the crew thread is told once, with the machine rule, however often the user clicks", async () => {
    const { reopen, steers } = await withEnded();
    const [first, second] = await Promise.all([reopen(), reopen()]);
    expect([first, second]).toEqual(
      expect.arrayContaining([{ state: "sent" }, { state: "already" }]),
    );
    expect(await reopen()).toEqual({ state: "already" });
    expect(steers()).toHaveLength(1);
    expect(steers()[0]?.text).toContain(`The browser session ${SESSION}`);
    expect(steers()[0]?.text).toContain("on the machine the Captain's rules name");
  });

  test("only the user's client may ask; an agent or another plugin is refused", async () => {
    const { reopen, steers } = await withEnded();
    for (const kind of ["agent", "plugin"]) {
      await expect(reopen({}, { experimental_caller: { kind, pluginId: "x" } })).rejects.toThrow(
        "only the user can ask crew to reopen",
      );
    }
    expect(steers()).toEqual([]);
  });

  test("a thread that is not this Captain's crew, or a Captain that is not registered, is refused", async () => {
    const { host, captainId, reopen, steers } = await withEnded();
    const other = await newCaptain(host, ["--name", "Other", "--repo", "bb-plugins"]);
    host.addThread({ id: "thr_otherchild", parentThreadId: other, status: "idle" });
    host.addThread({ id: "thr_stranger", status: "idle" });
    for (const threadId of ["thr_otherchild", "thr_stranger"]) {
      host.browserSessions.set(threadId, [listedSession(threadId, "closed")]);
      await expect(reopen({ threadId })).rejects.toThrow("is not a crew thread of this Captain");
      expect(host.sent.filter((each) => each.threadId === threadId)).toEqual([]);
    }
    await expect(reopen({ captainId: "thr_notacaptain" })).rejects.toThrow("is not a Captain");
    expect(steers()).toEqual([]);
    expect(captainId).not.toBe(other);
  });

  test("a session still open, held by another thread, or unknown is refused", async () => {
    const { host, crewId, reopen, steers } = await withEnded();
    host.browserSessions.set(crewId, [listedSession(crewId, "ready")]);
    await expect(reopen()).rejects.toThrow("is still open");
    host.browserSessions.set(crewId, [listedSession("thr_elsewhere", "closed")]);
    await expect(reopen()).rejects.toThrow(`holds no browser session ${SESSION}`);
    host.browserSessions.set(crewId, []);
    await expect(reopen()).rejects.toThrow(`holds no browser session ${SESSION}`);
    expect(steers()).toEqual([]);
  });
});

describe("browser session reads", () => {
  const listed = (threadId: string, id = SESSION, state = "ready") => ({
    id,
    threadId,
    hostId: "host_devmac",
    backend: "desktop",
    state,
    createdAt: 1,
    expiresAt: Date.now() + 60 * 60_000,
  });

  async function blockedCrew() {
    const ctx = await setup();
    const thread = await ctx.as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    const crewId = String(json(thread).results[0]?.["thread"]);
    ctx.host.updateThread(crewId, { status: "active", hasPendingInteraction: true });
    ctx.host.interactions.set(crewId, [
      { id: "int_q", threadId: crewId, status: "pending", createdAt: 1, payload: {} },
    ]);
    return { ...ctx, crewId };
  }

  test("a session listed under another thread is never offered as this thread's", async () => {
    const { host, crewId, crew } = await blockedCrew();
    host.browserSessions.set(crewId, [listed("thr_elsewhere")]);
    expect(await crew()).toEqual([expect.not.objectContaining({ browser: expect.anything() })]);
  });

  test("--browser-session finds a session only under the thread that owns it", async () => {
    const { host, captainId, as } = await setup();
    host.addThread({ id: "thr_crewx", parentThreadId: captainId, status: "idle" });
    host.browserSessions.set("thr_crewx", [listed("thr_elsewhere")]);
    const result = json(await as(access("--browser-session", SESSION)));
    expect(result.ok).toBe(false);
    expect(result.blockers?.[0]?.reason).toContain(`no open browser session ${SESSION}`);
  });

  test("the needs-you count reads no browser sessions; the banner's crew read does", async () => {
    const { host, captainId, crewId } = await blockedCrew();
    host.browserSessions.set(crewId, [listed(crewId)]);
    let reads = 0;
    const get = host.browserSessions.get.bind(host.browserSessions);
    host.browserSessions.get = (key: string) => {
      reads += 1;
      return get(key);
    };
    expect(await host.callRpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 1 });
    expect(reads).toBe(0);
    await host.callRpc("crew", { captainId });
    expect(reads).toBe(1);
  });

  test("an access ask whose attached session ended gets the one its crew opened since", async () => {
    const { host, captainId, as } = await setup();
    const thread = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    const crewId = String(json(thread).results[0]?.["thread"]);
    host.updateThread(crewId, { status: "idle" });
    host.browserSessions.set(crewId, [listed(crewId)]);
    await as(access("--task", "BBPLUGINS-1", "--browser-session", SESSION));
    const read = async () =>
      (await host.callRpc("crew", { captainId })) as { sessions?: unknown[] };
    // Still open: nothing to replace.
    expect((await read()).sessions).toBeUndefined();
    const NEW = "1f8e1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
    host.browserSessions.set(crewId, [listed(crewId, SESSION, "closed"), listed(crewId, NEW)]);
    expect((await read()).sessions).toEqual([
      {
        task: "BBPLUGINS-1",
        browser: { sessionId: NEW, threadId: crewId, hostId: "host_devmac", backend: "desktop" },
        replaces: [SESSION],
      },
    ]);
  });
});

describe("the crew watch's view of the Captain", () => {
  const bbWith = (status: string, pending: string[]) =>
    ({
      sdk: {
        threads: {
          get: async () => ({ status }),
          interactions: {
            list: async () => pending.map((id) => ({ id, status: "pending" })),
          },
        },
      },
    }) as never;

  test("is empty while the Captain is idle, so its turns raise no crew event", async () => {
    const signal = new AbortController().signal;
    expect(await ownPendingShape(bbWith("idle", []), "thr_c", signal)).toBe("");
    expect(await ownPendingShape(bbWith("error", []), "thr_c", signal)).toBe("");
    expect(await ownPendingShape(bbWith("active", []), "thr_c", signal)).toBe("");
    expect(await ownPendingShape(bbWith("active", ["i1", "i2"]), "thr_c", signal)).toBe("i1+i2");
  });
});
