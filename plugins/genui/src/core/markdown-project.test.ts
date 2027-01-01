import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentDetail, EnvironmentInfo } from "./components/manage/environments";
import { projectRequests, toMarkdown } from "./markdown";
import { markdownWithProject, roots } from "./markdown-test-helpers";
import type { ProjectResult } from "./components/project/project";

const NOW = Date.UTC(2026, 9, 10, 12);

describe("toMarkdown: project components", () => {
  it("collects one read per distinct request, nested ones included, and none for unreadable props", () => {
    expect(
      projectRequests(
        roots(
          `Card("x", [Changes(), Changes(), Changes("uncommitted", ["src"]), Tabs(["a"], [Threads()]), Changes("main")])`,
        ),
      ),
    ).toEqual([
      { kind: "changes", target: { kind: "branch" }, paths: null },
      { kind: "changes", target: { kind: "uncommitted" }, paths: ["src"] },
      { kind: "threads", ids: null },
    ]);
  });

  it("says where the data is when nothing was read, and why props are unusable", () => {
    expect(toMarkdown(roots(`Changes()`))).toBe(
      "_The changes in this thread's checkout: open the reply in BB to see them._",
    );
    expect(toMarkdown(roots(`Changes("HEAD~1")`))).toBe(
      '_(error: Changes target must be omitted, "uncommitted" or a commit sha, not "HEAD~1")_',
    );
  });

  it("renders Changes as a table of files with counts, binary files without counts", () => {
    const text = markdownWithProject(`Changes(paths: ["src"])`, () => ({
      ok: true,
      scope: { kind: "branch", branch: "feat/x", head: null, base: "main", onBase: false },
      files: [
        {
          path: "src/a.ts",
          previousPath: null,
          kind: "modified",
          additions: 3,
          deletions: 1,
          untracked: false,
          diff: "inline",
        },
        {
          path: "src/b|c.ts",
          previousPath: "old/b.ts",
          kind: "renamed",
          additions: 0,
          deletions: 2,
          untracked: false,
          diff: "on-demand",
        },
        {
          path: "src/logo.png",
          previousPath: null,
          kind: "added",
          additions: 0,
          deletions: 0,
          untracked: true,
          diff: "binary",
        },
      ],
      totalFiles: 9,
      filter: ["src"],
      listTruncated: false,
      patches: [],
      livePatches: true,
      takenAt: NOW,
      stored: false,
    }));
    expect(text)
      .toBe(`**Changes** · feat/x vs main, incl. uncommitted · 3 files, +3 −3 · paths: src (3 of 9 files)

| File | Change | + | − |
| --- | --- | --- | --- |
| \`src/a.ts\` | Modified | +3 | −1 |
| \`src/b\\|c.ts\` (from \`old/b.ts\`) | Renamed | +0 | −2 |
| \`src/logo.png\` | Added, untracked, binary | — | — |`);
  });

  it("renders Commits newest first up to the limit, with ahead and behind", () => {
    const commit = (n: number) => ({
      sha: `${n}`.repeat(40),
      shortSha: `${n}`.repeat(7),
      subject: `Change ${n}`,
      author: "Ana",
      authoredAt: NOW - n * 3_600_000,
    });
    const text = markdownWithProject(`Commits(2)`, () => ({
      ok: true,
      branch: "feat/x",
      checkout: "branch",
      head: "1111111",
      base: "main",
      onBase: false,
      ahead: 3,
      behind: 4,
      commits: [commit(1), commit(2), commit(3)],
      commitsTruncated: false,
      takenAt: NOW,
      stored: true,
    }));
    expect(text).toBe(`**Commits** · feat/x · 3 ahead, 4 behind main

- \`1111111\` Change 1 — Ana, 1 h ago
- \`2222222\` Change 2 — Ana, 2 h ago

_… and 1 more commit_`);
  });

  it("renders Threads as a list with status, agent, activity and another project's name; unknown ids say so", () => {
    const text = markdownWithProject(`Threads(["thr_aaaa1", "thr_other"])`, () => ({
      ok: true,
      mode: "ids",
      threads: [
        {
          found: true,
          id: "thr_aaaa1",
          title: "Build G",
          status: "active",
          needsInput: false,
          archived: false,
          provider: { id: "claude-code", name: "Claude Code", logoUrl: null },
          project: { id: "proj_engine", name: "world-engine" },
          model: "opus",
          reasoning: null,
          updatedAt: NOW - 5 * 60_000,
          lastMessage: null,
          pending: null,
          runningWorkers: 0,
        },
        { found: false, id: "thr_other" },
      ],
      truncated: false,
      fetchedAt: NOW,
    }));
    expect(text).toBe(`**Threads**

- **Build G** (@thread:thr_aaaa1) · in world-engine — Running · Claude Code, opus · 5 min ago
- \`thr_other\` — not found`);
  });

  it("renders a thread's pending question, its latest message and an idle parent waiting on its workers", () => {
    const base = {
      found: true,
      archived: false,
      provider: { id: "claude-code", name: "Claude Code", logoUrl: null },
      project: null,
      model: "opus",
      reasoning: "high",
      updatedAt: NOW - 2 * 60_000,
      lastMessage: null,
      pending: null,
      runningWorkers: 0,
    } as const;
    const text = markdownWithProject(`Threads(["thr_lane01", "thr_parent1"])`, () => ({
      ok: true,
      mode: "ids",
      threads: [
        {
          ...base,
          id: "thr_lane01",
          title: "Lane 2",
          status: "active",
          needsInput: true,
          pending: {
            kind: "question",
            action: "Answer a question",
            text: "Ship *both* lanes?",
            code: false,
            options: ["Yes", "No"],
            more: 1,
            since: NOW,
          },
          lastMessage: { text: "## Done\n\nBuilt `app` on **main**.", truncated: false },
        },
        {
          ...base,
          id: "thr_parent1",
          title: "Orchestrator",
          status: "idle",
          needsInput: false,
          runningWorkers: 3,
        },
      ],
      truncated: false,
      fetchedAt: NOW,
    }));
    expect(text).toBe(`**Threads**

- **Lane 2** (@thread:thr_lane01) — Needs input · Claude Code, opus, high reasoning · 2 min ago
  - Needs you: Answer a question: Ship \\*both\\* lanes? (Yes / No) · 1 more waiting
  - Latest message: Done Built app on main.
- **Orchestrator** (@thread:thr_parent1) — Waiting on 3 running workers · Claude Code, opus, high reasoning · 2 min ago`);
  });
});

const MINUTE = 60_000;

function environment(id: string, overrides: Partial<EnvironmentInfo>): EnvironmentInfo {
  return {
    id,
    name: null,
    kind: "worktree",
    provider: "project-checkout",
    path: `/work/${id}`,
    branch: null,
    defaultBranch: "main",
    base: "main",
    git: true,
    life: "ready",
    current: false,
    threads: [],
    threadCounts: { total: 0, live: 0, running: 0, needsInput: 0 },
    activeAt: null,
    updatedAt: NOW - 600 * MINUTE,
    detail: null,
    ...overrides,
  };
}

function detail(id: string, rest: Pick<EnvironmentDetail, "checkout" | "pull">): EnvironmentDetail {
  return { ok: true, id, ...rest, threadIds: [], fetchedAt: NOW };
}

/** The orbit-web project as BB answered on 2026-10-10: the checkout, a worktree with a PR, a worktree whose folder is gone, one without threads. */
const VIEW: ProjectResult = {
  ok: true,
  fetchedAt: NOW,
  threadsTruncated: false,
  environments: [
    environment("env_nhx5reduyi", {
      kind: "checkout",
      path: "/Users/me/Projects/orbit-web",
      branch: "main",
      current: true,
      threads: [
        {
          id: "thr_q4m8x2kd7a",
          title: "Sketch the team’s onboarding checklist",
          status: "active",
          needsInput: false,
          archived: false,
          subthread: false,
          activeAt: NOW - 4 * MINUTE,
        },
        {
          id: "thr_7wb3n5ty2e",
          title: "Speed up the pricing page on mobile",
          status: "idle",
          needsInput: false,
          archived: false,
          subthread: false,
          activeAt: NOW - 90 * MINUTE,
        },
        {
          id: "thr_h2c6v9pz4r",
          title: "Fix *the* header",
          status: "idle",
          needsInput: true,
          archived: false,
          subthread: true,
          activeAt: NOW - 95 * MINUTE,
        },
        {
          id: "thr_old0000a",
          title: "Old work",
          status: "idle",
          needsInput: false,
          archived: false,
          subthread: false,
          activeAt: NOW - 99 * MINUTE,
        },
      ],
      threadCounts: { total: 10, live: 9, running: 1, needsInput: 1 },
      activeAt: NOW - 4 * MINUTE,
      detail: detail("env_nhx5reduyi", {
        checkout: {
          ok: true,
          branch: "main",
          checkout: "branch",
          head: "82af8f0",
          defaultBranch: "main",
          base: "main",
          onBase: true,
          ahead: null,
          behind: null,
          uncommitted: { files: 0, additions: 0, deletions: 0, complete: true },
        },
        pull: null,
      }),
    }),
    environment("env_mv63yx3dqw", {
      branch: "feat/403-offline-search",
      base: "release-1.5",
      threads: [
        {
          id: "thr_n5j1u8fw3m",
          title: "Continue Orbit issue #404",
          status: "idle",
          needsInput: false,
          archived: false,
          subthread: false,
          activeAt: NOW - 60 * MINUTE,
        },
      ],
      threadCounts: { total: 1, live: 1, running: 0, needsInput: 0 },
      activeAt: NOW - 60 * MINUTE,
      detail: detail("env_mv63yx3dqw", {
        checkout: {
          ok: true,
          branch: "feat/403-offline-search",
          checkout: "branch",
          head: "1a2b3c4",
          defaultBranch: "release-1.5",
          base: "release-1.5",
          onBase: false,
          ahead: 32,
          behind: 1,
          uncommitted: { files: 40, additions: 2782, deletions: 312, complete: true },
        },
        pull: {
          ok: true,
          pullRequest: {
            number: 424,
            title: "Offline search index",
            url: "https://github.com/acme/orbit/pull/424",
            state: "draft",
          },
          line: "Checks failing",
          tone: "error",
          forge: { state: "read", at: NOW - 60 * MINUTE },
        },
      }),
    }),
    environment("env_rsrp3q7w77", {
      branch: "wt/flowers-day",
      threads: [
        {
          id: "thr_flowers0",
          title: "Execute task instructions",
          status: "idle",
          needsInput: false,
          archived: false,
          subthread: true,
          activeAt: NOW - 18 * 24 * 60 * MINUTE,
        },
      ],
      threadCounts: { total: 1, live: 1, running: 0, needsInput: 0 },
      activeAt: NOW - 18 * 24 * 60 * MINUTE,
      detail: detail("env_rsrp3q7w77", {
        checkout: {
          ok: false,
          reason: "missing",
          message: "Workspace folder is gone",
          path: "/Users/me/Projects/orbit-web-wt/flowers-day",
        },
        pull: null,
      }),
    }),
    environment("env_bkjcvn6mvp", { branch: "wt/copy" }),
  ],
};

describe("toMarkdown: Environments", () => {
  it("asks for one environments read", () => {
    expect(projectRequests(roots(`Card("x", [Environments(), Environments()])`))).toEqual([
      { kind: "environments" },
    ]);
  });

  it("says where the data is without an answer, and why when BB failed", () => {
    expect(toMarkdown(roots(`Environments()`))).toBe(
      "_This project's environments, their threads and changes: open the reply in BB to see them._",
    );
    expect(
      markdownWithProject(`Environments()`, {
        ok: false,
        reason: "not-found",
        message: "BB has no such thread",
      }),
    ).toBe("**Environments** · _BB has no such thread_");
  });

  it("lists the environments with live threads, their git line and threads, and counts the rest", () => {
    expect(markdownWithProject(`Environments()`, VIEW)).toBe(
      [
        "**Environments** · 3 with live threads of 4 · 1 running",
        "",
        [
          "- **main** (Project checkout · orbit-web, this thread) · clean · default branch · 1 running · 1 needs input · 9 live · 1 archived · 4 min ago",
          "  - Sketch the team’s onboarding checklist — Running",
          "  - Speed up the pricing page on mobile — Idle",
          "  - ↳ Fix \\*the\\* header — Needs input",
          "- **feat/403-offline-search** (Worktree) · 40 files +2,782 −312 uncommitted · 32 ahead, 1 behind release-1.5 · PR [#424](https://github.com/acme/orbit/pull/424) Draft, checks failing, read 1 h ago · 1 live · 1 h ago",
          "  - Continue Orbit issue #404 — Idle",
          "- **wt/flowers-day** (Worktree) · _Workspace folder is gone_ (`/Users/me/Projects/orbit-web-wt/flowers-day`) · 1 live · Sep 22",
          "  - ↳ Execute task instructions — Idle",
        ].join("\n"),
        "",
        "_… and 1 more environment without live threads_",
      ].join("\n"),
    );
  });

  it("lists every environment when none has a live thread", () => {
    const idle: ProjectResult = {
      ok: true,
      fetchedAt: NOW,
      threadsTruncated: false,
      environments: [environment("env_bkjcvn6mvp", { branch: "wt/copy", life: "retiring" })],
    };
    expect(markdownWithProject(`Environments()`, idle)).toBe(
      "**Environments** · 1\n\n- **wt/copy** (Worktree, Being removed) · No threads",
    );
    expect(
      markdownWithProject(`Environments()`, {
        ok: true,
        fetchedAt: NOW,
        threadsTruncated: false,
        environments: [],
      }),
    ).toBe("**Environments** · none in this project");
  });
});
