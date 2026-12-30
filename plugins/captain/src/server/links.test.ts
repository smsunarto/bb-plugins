import { uuid, v2Session } from "../../test/tasks-v2-fake.ts";
import Database from "better-sqlite3";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { checkLinkLabel, checkLinkUrl } from "../contract/link.ts";
import type { QueueItem } from "../contract/queue.ts";
import {
  captainSession,
  expectCliOk,
  expectCliRefused,
  expectNoLeakedSecret,
  firstResult,
  newCaptain,
  parseCliJson,
  PLUGIN_CALLER,
  secretInteraction,
  seedCrewRole,
  seedIssueThread,
  sentTo,
  writeDrive,
  type CaptainHost,
} from "../../test/test-host.ts";
import { DEFAULT_LINK_LABEL, parseLink } from "./links.ts";
import { openNotes } from "./notes.ts";
import { ownPendingShape } from "./rpc.ts";
import { ensureUnnumberedTables } from "./store/migrations.ts";

type Run = Awaited<ReturnType<CaptainHost["runCli"]>>;
type Items = { items: QueueItem[] };
const json = (result: Run) => parseCliJson(result.stdout);

const SESSION = "0f8e1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
const LIN = "https://linear.app/login";
const EXPO = "https://expo.dev/login";
const TASK = "BBP-1";
const OTHER = "BBP-2";
const BS = "--browser-session";
const browserSession = (
  threadId: string,
  state: "ready" | "stopped" | "closed" = "ready",
  id = SESSION,
  backend: "desktop" | "local" = "desktop",
) => ({
  id,
  threadId,
  hostId: "host_devmac",
  backend,
  state,
  createdAt: 1,
  expiresAt: Date.now() + 3_600_000,
});
const browserRef = (threadId: string, sessionId = SESSION) => ({
  sessionId,
  threadId,
  hostId: "host_devmac",
  backend: "desktop",
});

const ACCESS_TAIL = [
  "--option",
  "Done",
  "--option",
  "Can't now",
  "--detail",
  "1. Click Sign in to Linear.\n2. Sign in.\n3. Click Done.",
];
const access = (...extra: string[]) => [
  "ask",
  "Sign in to Linear for the issue sync",
  "--kind",
  "access",
  ...ACCESS_TAIL,
  ...extra,
  "--json",
];
const BLOCKER_HEAD = ["post", "Sign in to expo.dev on Dev Mac", "--kind", "blocker"];
const blocker = (...extra: string[]) => [
  ...BLOCKER_HEAD,
  "--detail",
  "1. Open it.\n2. Sign in.",
  ...extra,
  "--json",
];
const userQuestion = (threadId: string) => ({
  id: "int_q",
  threadId,
  status: "pending",
  createdAt: 1,
  payload: { kind: "user_question" },
});

async function setup() {
  const session = await captainSession({
    tasks: [
      { key: TASK, title: "Render PR images" },
      { key: OTHER, title: "Cache the builds" },
    ],
  });
  const { host, captainId, as, rpc, dispatch } = session;
  const crewWithSession = (
    state: "ready" | "stopped" | "closed" = "ready",
    id = "thr_crewbrowser",
  ) => {
    host.addThread({ id, parentThreadId: captainId, status: "idle" });
    host.browserSessions.set(id, [browserSession(id, state)]);
    return id;
  };
  const dispatchedCrew = async (
    status: "active" | "idle",
    o: {
      interactions?: (id: string) => unknown[];
      sessions?: (id: string) => Record<string, unknown>[];
    } = {},
  ) => {
    const id = await dispatch(TASK);
    host.updateThread(id, { status, hasPendingInteraction: o.interactions !== undefined });
    if (o.interactions) host.interactions.set(id, o.interactions(id));
    if (o.sessions) host.browserSessions.set(id, o.sessions(id));
    return id;
  };
  const openSteps = async (title: string, steps: unknown[], ...extra: string[]) => {
    const file = writeDrive(host, captainId, "crew/steps.json", JSON.stringify(steps));
    const r = await as([
      "ask",
      title,
      "--kind",
      "access",
      "--detail",
      "d",
      "--steps-file",
      file,
      ...extra,
    ]);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
  };
  return {
    ...session,
    asks: async () => (await rpc<Items>("asks", { captainId })).items,
    notes: async () => (await rpc<Items>("notes", { captainId })).items,
    crew: async () => (await rpc<Items>("crew", { captainId })).items,
    crewSessions: async () => (await rpc<{ sessions?: unknown[] }>("crew", { captainId })).sessions,
    crewWithSession,
    dispatchedCrew,
    openSteps,
  };
}

describe("a banner link's URL", () => {
  test.each([
    [LIN, LIN, "linear.app"],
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

  const httpOnly = (h: string) => `http: is allowed only on localhost or 127.0.0.1, not ${h}`;
  const badDot = (h: string) => `the host ${h} has an empty label or a trailing dot`;
  test.each([
    ["", "the URL is empty"],
    ["linear.app/login", "it is not an absolute URL"],
    ["http://linear.app/login", httpOnly("linear.app")],
    ["http://10.0.0.2:3000/", httpOnly("10.0.0.2")],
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
    ["https://secure-login.notgithub.com./", badDot("secure-login.notgithub.com.")],
    ["https://evil.github.io./", badDot("evil.github.io.")],
    ["https://linear.app..evil.com/", badDot("linear.app..evil.com")],
  ])("%j is refused: %s", (raw, reason) => {
    expect(checkLinkUrl(raw)).toEqual({ ok: false, reason });
  });

  const labelBlockers = (urlLabel: string) =>
    parseLink({ url: "https://x.example/", urlLabel }).blockers;

  test("default label and 24-column width limit, wide characters counting 2", () => {
    expect(DEFAULT_LINK_LABEL).toBe("Open page");
    expect(parseLink({ url: LIN }).link).toEqual({
      url: LIN,
      label: "Open page",
      bbBrowser: false,
    });
    expect(labelBlockers("a".repeat(24))).toEqual([]);
    expect(labelBlockers("a".repeat(25))[0]?.reason).toContain("(this is 25)");
    expect(labelBlockers("サインイン".repeat(3))).toHaveLength(1);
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
    expect(labelBlockers(label)[0]?.reason).toContain("control or formatting character");
  });
});

describe("bb captain ask --url and post --kind blocker --url", () => {
  test("an access ask carries its link, is asked anew with a new URL, and keeps it on rerun with none", async () => {
    const { as, asks } = await setup();
    const res = expectCliOk(
      await as(access("--url", LIN, "--url-label", "Sign in to Linear", "--bb-browser")),
    );
    const link = { url: LIN, label: "Sign in to Linear", bbBrowser: true };
    expect(firstResult(res)).toMatchObject({ link });
    expect(await asks()).toMatchObject([{ askKind: "access", link }]);

    const rerun = await as(access("--url", `${LIN}?token=new`));
    expect(firstResult(rerun)).toMatchObject({ id: "a2", state: "open", replaces: "a1" });
    expect(await asks()).toMatchObject([{ link: { url: `${LIN}?token=new` } }]);
    await as(access());
    expect(await asks()).toMatchObject([{ link: { url: `${LIN}?token=new` } }]);
  });

  test("an access ask and a blocker note without a URL store no link or browser key", async () => {
    const { as, asks, notes } = await setup();
    const res = expectCliOk(await as(access()));
    expect(firstResult(res)).not.toHaveProperty("link");
    const [item] = await asks();
    expect(item).not.toHaveProperty("link");
    expect(item).not.toHaveProperty("browser");
    await as(blocker());
    expect((await notes())[0]).not.toHaveProperty("link");
  });

  test("a blocker carries its link, updates on rerun, and keeps its link when detail changes without --url", async () => {
    const { as, notes } = await setup();
    expectCliOk(await as(blocker("--url", EXPO)));
    expect(await notes()).toMatchObject([
      { noteKind: "blocker", link: { url: EXPO, label: "Open page", bbBrowser: false } },
    ]);
    const again = await as(blocker("--url", `${EXPO}?again=1`, "--url-label", "Sign in"));
    expect(firstResult(again)?.state).toBe("updated");
    expect(await notes()).toMatchObject([
      { link: { url: `${EXPO}?again=1`, label: "Sign in", bbBrowser: false } },
    ]);
    const detail = "1. Open it.\n2. Sign in with the team account.";
    const rerun = await as([...BLOCKER_HEAD, "--detail", detail, "--json"]);
    expect(firstResult(rerun)?.state).toBe("updated");
    expect(await notes()).toMatchObject([{ detail, link: { url: `${EXPO}?again=1` } }]);
  });

  const decisionUrl = [
    "ask",
    "Pick the cache",
    "--task",
    TASK,
    ...ACCESS_TAIL,
    "--url",
    "https://linear.app/",
    "--json",
  ];
  const resultUrl = [
    "post",
    "Shipped",
    "--kind",
    "result",
    "--url",
    "https://x.example/",
    "--json",
  ];
  test.each([
    [
      "invalid URLs on ask",
      "asks" as const,
      ["http://linear.app/", "javascript:alert(1)", "https://u:p@linear.app/"].map((u) =>
        access("--url", u),
      ),
      [
        {
          reason: expect.stringMatching(/^--url refused: /u),
          fix: expect.stringContaining("pass an https:// URL"),
        },
      ],
    ],
    [
      "--url-label or --bb-browser without --url",
      "asks" as const,
      [access("--url-label", "Sign in", "--bb-browser")],
      [
        { reason: "--url-label names a link's button", fix: "pass --url <https-url>" },
        { reason: "--bb-browser opens a link", fix: "pass --url <https-url>" },
      ],
    ],
    [
      "an ask that is not access takes no --url",
      "asks" as const,
      [decisionUrl],
      [{ reason: "only an access ask takes --url or --browser-session; this is decision" }],
    ],
    [
      "answers and results take no --url",
      "notes" as const,
      [resultUrl],
      [{ reason: "only a blocker note takes --url or --browser-session; this is result" }],
    ],
    [
      "a bad URL on a blocker note",
      "notes" as const,
      [blocker("--url", "ftp://x.example/")],
      [{ reason: expect.stringMatching(/^--url refused: /u) }],
    ],
  ])("refuses %s and leaves nothing open", async (_name, target, invocations, expectedBlockers) => {
    const ctx = await setup();
    for (const argv of invocations) {
      const result = expectCliRefused(await ctx.as(argv));
      expect(json(result).blockers).toMatchObject(expectedBlockers);
    }
    expect(await ctx[target]()).toEqual([]);
  });
});

describe("--browser-session", () => {
  test("a crew's open session is found, normalized, and preserved across link/session reruns", async () => {
    const { as, asks, crewWithSession } = await setup();
    const crew = crewWithSession();
    expect((await as(access(BS, SESSION.toUpperCase()))).exitCode).toBe(0);
    expect(await asks()).toMatchObject([{ browser: browserRef(crew) }]);
    expect(json(await as(access("--url", LIN))).results[0]).toMatchObject({ replaces: "a1" });
    const both = [{ link: { url: LIN }, browser: browserRef(crew) }];
    expect(await asks()).toMatchObject(both);
    expect(json(await as(access(BS, SESSION))).results[0]?.state).toBe("exists");
    expect(await asks()).toMatchObject(both);
  });

  test("an unknown, malformed, foreign-owned, or stopped session is refused with its fix", async () => {
    const { host, captainId, as, asks, crewWithSession } = await setup();
    crewWithSession("stopped");
    const foreign = "11111111-1111-4111-8111-111111111111";
    host.addThread({ id: "thr_crewx", parentThreadId: captainId, status: "idle" });
    host.browserSessions.set("thr_crewx", [browserSession("thr_elsewhere", "ready", foreign)]);
    expect(json(await as(access(BS, SESSION))).blockers?.[0]).toEqual({
      reason: `browser session ${SESSION} has stopped`,
      fix: "have its thread open a new session and pass the new id",
    });
    for (const [id, reason] of [
      ["00000000-0000-4000-8000-000000000000", "no open browser session"],
      [foreign, `no open browser session ${foreign}`],
      ["abc", "is not a browser-automation session id"],
    ] as const)
      expect(json(await as(access(BS, id))).blockers?.[0]?.reason).toContain(reason);
    expect(await asks()).toEqual([]);
  });

  test("a blocker note takes a session, and a rerun naming only a session keeps its link", async () => {
    const { as, notes, crewWithSession } = await setup();
    const crew = crewWithSession();
    const post = (title: string, ...extra: string[]) =>
      as(["post", title, "--kind", "blocker", ...extra, "--json"]);
    await post("Sign in to expo.dev", "--url", EXPO);
    expect(json(await post("Sign in to expo.dev", BS, SESSION)).results[0]?.state).toBe("updated");
    expect(await notes()).toMatchObject([
      { link: { url: EXPO }, browser: { sessionId: SESSION, threadId: crew } },
    ]);
    const sessionOnly = await post("Sign in to expo.dev in the crew's browser", BS, SESSION);
    expect(sessionOnly.exitCode).toBe(0);
    expect(await notes()).toContainEqual(
      expect.objectContaining({ browser: expect.objectContaining({ threadId: crew }) }),
    );
  });
});

describe("secret and sudo forms on the banner", () => {
  const VALUE = "s3cr3t-VALUE-never-shown";
  const PASSWORD = "hunter2-never-shown";
  const EXPECTED_SECRET = {
    names: ["LINEAR_API_KEY"],
    purpose: "Linear API access for the issue sync",
    path: "/repo/.env",
    // Every field counts, the one with a bad name too: a secret step binds only one.
    count: 2,
  };
  /** A pending `bb secret request` form, with a value planted where Captain must not look. */
  const secretForm = (tid: string, id: string, status = "pending") =>
    secretInteraction(tid, id, {
      status,
      data: {
        purpose: "Linear API access for the issue sync",
        destination: { kind: "dotenv", path: "/repo/.env" },
        fields: [
          { name: "LINEAR_API_KEY", description: "Personal key", value: VALUE },
          { name: "not a name; DROP", description: null },
        ],
        values: { LINEAR_API_KEY: VALUE },
      },
      resolution: { kind: "plugin_submitted", description: { payload: { values: { X: VALUE } } } },
    });
  const sudoForm = (tid: string, id: string) =>
    secretInteraction(tid, id, {
      rendererId: "sudo-request",
      title: "Run with sudo",
      data: {
        argv: ["systemctl", "restart", "caddy"],
        cwd: "/repo",
        host: "Dev PC",
        purpose: "Reload the proxy\u202E with the new route",
        cacheMinutes: 5,
        password: PASSWORD,
      },
      resolution: { kind: "plugin_submitted", description: { payload: { password: PASSWORD } } },
    });

  test.each([
    ["active", "pint_crew"],
    ["idle", "pint_idle_crew"],
  ] as const)(
    "an %s crew thread's pending secret form shows its names and purpose, and never the value",
    async (status, id) => {
      const { captainId, crew, dispatchedCrew } = await setup();
      const crewId = await dispatchedCrew(status, { interactions: (tid) => [secretForm(tid, id)] });
      const items = await crew();
      expect(items).toMatchObject([
        {
          kind: "blocked",
          key: `blocked:${id}`,
          threadId: crewId,
          task: TASK,
          role: "Implement",
          secret: EXPECTED_SECRET,
        },
      ]);
      expect(JSON.stringify(items)).not.toContain(VALUE);
      expect(captainId).not.toBe(crewId);
    },
  );

  test("the Captain's own pending secret form shows while active or during a steps ask, and other/idle prompts add no row", async () => {
    const { host, captainId, crew, openSteps } = await setup();
    host.updateThread(captainId, { status: "active" });
    host.interactions.set(captainId, [secretForm(captainId, "pint_own")]);
    expect(await crew()).toMatchObject([
      {
        kind: "blocked",
        key: "blocked:pint_own",
        threadId: captainId,
        role: "Captain",
        secret: EXPECTED_SECRET,
      },
    ]);
    for (const form of [secretForm(captainId, "pint_own", "resolved"), userQuestion(captainId)]) {
      host.interactions.set(captainId, [form]);
      expect(await crew()).toEqual([]);
    }
    host.updateThread(captainId, { status: "idle" });
    host.interactions.set(captainId, [secretForm(captainId, "pint_bg")]);
    expect(await crew()).toEqual([]);
    await openSteps("Store the Linear key", [
      { title: "Paste the key", action: { kind: "secret", name: "LINEAR_API_KEY", env: ".env" } },
    ]);
    expect(await crew()).toMatchObject([{ key: "blocked:pint_bg", role: "Captain" }]);
  });

  test("no secret value reaches Captain's storage or any RPC payload", async () => {
    const { host, captainId, as, crew, asks, notes } = await setup();
    host.updateThread(captainId, { status: "active" });
    host.interactions.set(captainId, [secretForm(captainId, "pint_own")]);
    await as(access("--url", LIN));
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
    expectNoLeakedSecret(host, VALUE);
  });

  test("expectNoLeakedSecret fails on leaks in db.name or -wal/-shm sidecars and errors on missing primary or non-ENOENT sidecar", async () => {
    const { host } = await setup();
    const secret = "sk_live_helper_leak_sentinel";
    expectNoLeakedSecret(host, secret);
    const db = host.bb.storage.database();
    db.exec("CREATE TABLE leak_probe (val TEXT)");
    // Split the sentinel across a 4KB SQLite overflow page so the raw-file scan alone misses it.
    db.prepare("INSERT INTO leak_probe (val) VALUES (?)").run(
      `${"a".repeat(461)}${secret}${"b".repeat(4039)}`,
    );
    expect(() => expectNoLeakedSecret(host, secret)).toThrow(secret);

    const dir = join(host.root, "custom-db");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "custom.sqlite");
    const fakeHost = {
      root: host.root,
      bb: {
        storage: {
          database: () => ({ name: dbPath, exec() {}, prepare: () => ({ all: () => [] }) }),
        },
      },
      sent: [],
      logs: () => [],
    } as unknown as CaptainHost;

    // Missing primary db.name file must fail rather than be ignored.
    expect(() => expectNoLeakedSecret(fakeHost, secret)).toThrow(/ENOENT/u);
    // Primary file clean and optional -wal/-shm absent passes.
    writeFileSync(dbPath, "clean");
    expectNoLeakedSecret(fakeHost, secret);
    // Leak in db.name, -wal, or -shm must fail.
    for (const suffix of ["", "-wal", "-shm"] as const) {
      writeFileSync(dbPath, suffix === "" ? `prefix ${secret} suffix` : "clean");
      if (suffix) writeFileSync(`${dbPath}${suffix}`, `sidecar ${secret}`);
      expect(() => expectNoLeakedSecret(fakeHost, secret)).toThrow(secret);
      if (suffix) rmSync(`${dbPath}${suffix}`);
    }
    writeFileSync(dbPath, "clean");
    // Non-ENOENT errors on optional sidecars (e.g. EISDIR) must be rethrown.
    mkdirSync(`${dbPath}-wal`);
    expect(() => expectNoLeakedSecret(fakeHost, secret)).toThrow(/EISDIR/u);
  });

  test("a crew's and the Captain's own sudo approvals show the command, never the password", async () => {
    const { host, captainId, crew, dispatchedCrew } = await setup();
    const crewId = await dispatchedCrew("active", {
      interactions: (id) => [sudoForm(id, "pint_sudo_crew")],
    });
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

describe("browser sessions found on their own and reads", () => {
  test("a blocked crew row offers only its own session, and needsYou reads no sessions while crew does", async () => {
    const { host, captainId, crew, dispatchedCrew } = await setup();
    const crewId = await dispatchedCrew("active", {
      interactions: (id) => [userQuestion(id)],
      sessions: (id) => [browserSession(id)],
    });
    let reads = 0;
    const get = host.browserSessions.get.bind(host.browserSessions);
    host.browserSessions.get = (key: string) => ((reads += 1), get(key));
    expect(await host.callRpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 1 });
    expect(reads).toBe(0);
    expect(await crew()).toMatchObject([{ key: "blocked:int_q", browser: browserRef(crewId) }]);
    expect(reads).toBe(1);
    host.browserSessions.set(crewId, [browserSession("thr_elsewhere")]);
    expect(await crew()).toEqual([expect.not.objectContaining({ browser: expect.anything() })]);
  });

  test("task access asks follow their crew's live/replaced session; steps asks ask for none", async () => {
    const { host, as, crewSessions, dispatchedCrew, openSteps } = await setup();
    const crewId = await dispatchedCrew("idle", { sessions: (id) => [browserSession(id)] });
    await openSteps(
      "Approve the Linear app",
      [{ title: "Approve the app", action: { kind: "confirm" } }],
      "--task",
      TASK,
      "--json",
    );
    expect(await crewSessions()).toBeUndefined();

    await as(access("--task", TASK));
    expect(await crewSessions()).toMatchObject([{ task: TASK, browser: browserRef(crewId) }]);
    host.browserSessions.set(crewId, [browserSession(crewId, "closed")]);
    expect(await crewSessions()).toBeUndefined();

    host.browserSessions.set(crewId, [browserSession(crewId)]);
    await as(access("--task", TASK, BS, SESSION));
    // Still open: nothing to replace.
    expect(await crewSessions()).toBeUndefined();
    const NEW = "1f8e1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
    host.browserSessions.set(crewId, [
      browserSession(crewId, "closed"),
      browserSession(crewId, "ready", NEW),
    ]);
    expect(await crewSessions()).toMatchObject([
      { task: TASK, browser: browserRef(crewId, NEW), replaces: [SESSION] },
    ]);
  });
});

describe("tables from before BBP-210", () => {
  test.each([
    [
      "an old notes table gains the link columns once, keeping its rows",
      "notes",
      "CREATE TABLE notes (id TEXT PRIMARY KEY, captain_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('answer', 'result', 'blocker')), task_key TEXT, text TEXT NOT NULL, detail TEXT NOT NULL, posted_at INTEGER NOT NULL, message_seq INTEGER, seen_at INTEGER, dismissed_at INTEGER, dismissed_by TEXT CHECK (dismissed_by IN ('user', 'captain'))); INSERT INTO notes (id, captain_id, kind, text, detail, posted_at) VALUES ('n1', 'thr_c', 'blocker', 'Old', 'd', 1)",
      (db: Database.Database) => {
        const storage = { database: () => db } as never;
        const notes = openNotes({ storage });
        openNotes({ storage });
        expect(notes.note("n1")).toMatchObject({ text: "Old", link: null, browser: null });
      },
      expect.arrayContaining(["link_url", "link_label", "link_bb_browser", "browser_session"]),
    ],
    [
      "an old asks table gains the link columns once",
      "asks",
      "CREATE TABLE asks (id TEXT PRIMARY KEY); CREATE TABLE pending_adoptions (thread_id TEXT PRIMARY KEY, captain_id TEXT, task_key TEXT, task_id TEXT); CREATE TABLE crew_roles (thread_id TEXT PRIMARY KEY, attached_at INTEGER)",
      (db: Database.Database) => {
        ensureUnnumberedTables(db as never);
        ensureUnnumberedTables(db as never);
      },
      "id link_url link_label link_bb_browser browser_session option_details feedback steps step_progress dismissed_at".split(
        " ",
      ),
    ],
  ])("%s", (_name, table, ddl, migrate, columns) => {
    const db = new Database(":memory:");
    db.exec(ddl);
    migrate(db);
    const cols = db
      .prepare<[], { name: string }>(`PRAGMA table_info(${table})`)
      .all()
      .map((c) => c.name);
    expect(cols).toEqual(columns);
  });
});

describe("Ask crew to reopen", () => {
  async function withEnded() {
    const ctx = await setup();
    const crewId = ctx.crewWithSession("closed", "thr_crewreopen");
    const reopen = (
      input: Record<string, string> = {},
      caller?: Parameters<CaptainHost["callRpc"]>[2],
    ) =>
      ctx.host.callRpc(
        "reopenBrowser",
        { captainId: ctx.captainId, threadId: crewId, sessionId: SESSION, ...input },
        caller,
      );
    return {
      ...ctx,
      crewId,
      reopen,
      steers: (id = crewId) => sentTo(ctx.host, id),
    };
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

  test("refuses non-user callers, non-crew threads, unknown Captains, and live/missing sessions", async () => {
    const { host, captainId, crewId, reopen, steers } = await withEnded();
    const other = await newCaptain(host, ["--name", "Other", "--repo", "bb-plugins"]);
    expect(captainId).not.toBe(other);
    host.addThread({ id: "thr_otherchild", parentThreadId: other, status: "idle" });
    host.addThread({ id: "thr_stranger", status: "idle" });
    for (const caller of [
      PLUGIN_CALLER,
      { experimental_caller: { kind: "agent", pluginId: "x" } },
    ] as const)
      await expect(reopen({}, caller as never)).rejects.toThrow(
        "only the user can ask crew to reopen",
      );
    for (const threadId of ["thr_otherchild", "thr_stranger"]) {
      host.browserSessions.set(threadId, [browserSession(threadId, "closed")]);
      await expect(reopen({ threadId })).rejects.toThrow("is not a crew thread of this Captain");
      expect(steers(threadId)).toEqual([]);
    }
    await expect(reopen({ captainId: "thr_notacaptain" })).rejects.toThrow("is not a Captain");
    for (const [sessions, error] of [
      [[browserSession(crewId, "ready")], "is still open"],
      [[browserSession("thr_elsewhere", "closed")], `holds no browser session ${SESSION}`],
      [[], `holds no browser session ${SESSION}`],
    ] as const) {
      host.browserSessions.set(crewId, [...sessions]);
      await expect(reopen()).rejects.toThrow(error);
    }
    expect(steers()).toEqual([]);
  });
});

describe("the crew watch's view of the Captain", () => {
  const bbWith = (status: string, pending: string[]) =>
    ({
      sdk: {
        threads: {
          get: async () => ({ status }),
          interactions: { list: async () => pending.map((id) => ({ id, status: "pending" })) },
        },
      },
    }) as never;

  test("is empty while the Captain is idle, so its turns raise no crew event", async () => {
    const signal = new AbortController().signal;
    for (const [status, pending, shape] of [
      ["idle", [], ""],
      ["error", [], ""],
      ["active", [], ""],
      ["active", ["i1", "i2"], "i1+i2"],
    ] as const)
      expect(await ownPendingShape(bbWith(status, [...pending]), "thr_c", signal)).toBe(shape);
  });
});

test("native banner RPC carries issue UUIDs for access asks, blocker notes and crew sessions across renames and shared prefixes", async () => {
  const { host, captainId, as, rpc, v2, store } = await v2Session({ extraTeam: "BBP" });
  const other = v2.teams[1]!;
  v2.tasks.push({
    ...v2.tasks[0]!,
    id: uuid(42),
    teamId: other.teamId,
    organizationId: other.organizationId,
  });
  const expected = [];
  for (const n of [3, 42]) {
    const [id, threadId] = [uuid(n), "thr_browser" + n];
    host.addThread({ id: threadId, parentThreadId: captainId, status: "idle" });
    seedCrewRole(store, captainId, { threadId, rung: null, attachedAt: 1 });
    seedIssueThread(store, captainId, {
      threadId,
      taskId: id,
      taskKey: "BBP-3",
      presetName: null,
      liveStatus: "idle",
      attachedAt: 1,
      updatedAt: 1,
    });
    v2.links.push({ ...v2.links[0]!, id: uuid(n + 100), taskId: id, threadId, liveStatus: "idle" });
    host.browserSessions.set(threadId, [browserSession(threadId, "ready", uuid(n + 200))]);
    expectCliOk(await as(n === 3 ? access("--issue", id) : blocker("--issue", id)));
    expected.push({ task: "BBP-3", issueId: id, browser: browserRef(threadId, uuid(n + 200)) });
  }
  expect(await rpc("asks", { captainId })).toMatchObject({
    items: [{ task: "BBP-3", issueId: uuid(3) }],
  });
  expect(await rpc("notes", { captainId })).toMatchObject({
    items: [{ task: "BBP-3", issueId: uuid(42) }],
  });
  const sessions = async () => (await rpc<{ sessions: unknown[] }>("crew", { captainId })).sessions;
  expect(await sessions()).toEqual(expect.arrayContaining(expected));
  v2.teams[0]!.key = "NEW";
  v2.tasks[0]!.key = "NEW-3";
  expected[0]!.task = "NEW-3";
  expect(await sessions()).toEqual(expect.arrayContaining(expected));
});

test("Needs you folds a plain blocker into the decision but keeps an actionable session separate", async () => {
  const { host, captainId, as, dispatch, dispatchedCrew } = await setup();
  const id = await dispatchedCrew("idle", { sessions: () => [] });
  const count = () => host.callRpc("needsYou", { keys: [captainId] });
  expectCliOk(
    await as([
      "ask",
      "Decide?",
      "--task",
      TASK,
      "--option",
      "A",
      "--option",
      "B",
      "--detail",
      "Why.",
    ]),
  );
  expectCliOk(await as(blocker("--task", TASK)));
  expect(await count()).toEqual({ [captainId]: 1 });
  host.browserSessions.set(id, [browserSession(id)]);
  // The count reads this task's crew alone: not a paused thread, nor one whose blocker stands by itself.
  await dispatch(OTHER);
  const paused = "thr_paused";
  host.addThread({
    id: paused,
    parentThreadId: captainId,
    status: "active",
    hasPendingInteraction: true,
  });
  host.interactions.set(paused, [userQuestion(paused)]);
  expectCliOk(await as(blocker("--task", OTHER)));
  const reads: string[] = [];
  const get = host.browserSessions.get.bind(host.browserSessions);
  host.browserSessions.get = (key: string) => (reads.push(key), get(key));
  expect(await count()).toEqual({ [captainId]: 4 });
  expect(reads).toEqual([id]);
  expectCliOk(
    await as([
      "ask",
      "Another?",
      "--task",
      TASK,
      "--option",
      "A",
      "--option",
      "B",
      "--detail",
      "Why.",
    ]),
  );
  expect(await count()).toEqual({ [captainId]: 5 });
});
