// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/seed.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Loads yoji's sample week (yoji's convex/seed.ts) into a Workspace through its RPC, for side-by-side checks against
// yoji's own seeded build. Calendar sessions become days, since Workspace has none. Point it at a test instance's
// bb CLI, never live's:
//
//   bun plugins/scott-workspace/scripts/seed.ts ~/.bb-test/instances/<name>/bb
//
// It adds tasks; run it on an empty Workspace (a fresh test instance) for the numbers to match yoji's.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { todayKey, fromKey, weekday } from "../src/shared/time";
import type { Status } from "../src/shared/types";

interface Opts {
  status?: Status;
  priority?: number;
  tags?: string[];
  length?: number;
  day?: string;
  due?: string;
  link?: string;
  notes?: string;
  checklist?: { text: string; done: boolean }[];
}

const bb = process.argv[2];
if (!bb) throw new Error("usage: bun scripts/seed.ts <test instance bb CLI>");
if (!bb.includes("/.bb-test/"))
  throw new Error(`refusing to seed through ${bb}: pass a test instance's bb CLI`);
const dir = mkdtempSync(
  join(process.env.BB_THREAD_STORAGE ?? process.env.TMPDIR ?? tmpdir(), "ws-seed-"),
);

function T(title: string, o: Opts = {}): void {
  const op = {
    kind: "createTask",
    task: {
      title,
      status: o.status ?? "todo",
      priority: o.priority ?? 0,
      tags: o.tags ?? [],
      length: o.length ?? 60,
      notes: o.notes ?? "",
      link: o.link ?? "",
      ...(o.checklist ? { checklist: o.checklist } : {}),
    },
    ...(o.day ? { day: o.day } : {}),
  };
  const id = call({ op }).taskId;
  // yoji's createTask takes no deadline (quick add turns one into the day); its seed wrote it straight to the table.
  if (o.due && id) call({ op: { kind: "updateTask", id, patch: { due: o.due } } });
}

function call(input: unknown): { taskId?: string } {
  const file = join(dir, "op.json");
  writeFileSync(file, JSON.stringify(input));
  const out = execFileSync(
    bb,
    ["plugin", "rpc", "call", "scott-workspace", "run", "--input-file", file, "--json"],
    {
      encoding: "utf8",
    },
  );
  const answer = JSON.parse(out) as { taskId?: string; result?: { taskId?: string } };
  return answer.result ?? answer;
}

const today = todayKey();
const wd = (n: number) => weekday(n, fromKey(today));
const [p1, p2, p3, p4, td, n1, n3, n4] = [
  wd(-1),
  wd(-2),
  wd(-3),
  wd(-4),
  today,
  wd(1),
  wd(3),
  wd(4),
];

try {
  T("Pricing hero layout", { status: "done", tags: ["website"], day: p4, priority: 2 });
  T("Plan comparison table", { status: "done", tags: ["website"], day: p4 });
  T("OG images for launch week", { status: "done", tags: ["social"], day: p4 });
  T("Docs sidebar icons", { status: "done", tags: ["docs"], day: p3, length: 90 });
  T("Logo lockup variants", { status: "done", tags: ["brand"], day: p3 });
  T("Brand color tokens audit", {
    status: "review",
    tags: ["brand"],
    day: p3,
    notes: "Shared in #design. Waiting on feedback before the token rename.",
  });
  T("Blog cover template", { tags: ["social"], day: p2, length: 90, priority: 3 });
  T("Dashboard empty states feedback", { status: "done", tags: ["website"], day: p2 });
  T("Nav redesign explorations", { status: "done", tags: ["website"], day: p1, length: 90 });
  T("Footer link cleanup", { tags: ["website"], day: p1, length: 30 });
  T("Mobile menu states", { status: "done", tags: ["website"], day: p1 });
  T("Export launch assets for X", { status: "done", tags: ["social"], day: p1, length: 30 });
  T("Docs code block styles", { status: "done", tags: ["docs"], day: td, length: 90 });
  T("Pricing FAQ accordion", {
    status: "progress",
    tags: ["website"],
    day: td,
    priority: 2,
    link: "https://www.figma.com/design/pricing-v3",
    notes: "Match the plan cards. Keep motion under 200ms.",
    checklist: [
      { text: "Collapsed and expanded states", done: true },
      { text: "Mobile spacing", done: false },
      { text: "Hand off to eng", done: false },
    ],
  });
  T("Hover states for plan cards", { tags: ["website"], day: td, length: 45, priority: 3 });
  T("Slack emoji pack", { tags: ["brand"], day: td, priority: 4 });
  T("Send weekly design update", { day: td, length: 15 });
  T("Launch week landing page", {
    tags: ["website"],
    day: n1,
    length: 150,
    priority: 1,
    due: n3,
    link: "https://www.figma.com/design/launch-week",
  });
  T("Review case study drafts", { tags: ["social"], day: n1, length: 30 });
  T("Social templates for case studies", { tags: ["social"], length: 120, priority: 2, due: n4 });
  T("Careers page photography direction", { tags: ["brand"], priority: 3 });
  T("Update favicon set", { tags: ["website"], length: 30, priority: 4 });
  T("Explore 3D hero illustration", { status: "backlog", tags: ["website"], length: 120 });
  T("Icon set v2", { status: "backlog", tags: ["brand"], length: 240 });
  T("Dark mode for docs", { status: "backlog", tags: ["docs"], length: 180 });
  T("Halloween banner", { status: "canceled", tags: ["social"] });
  console.log("seeded 26 tasks");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
