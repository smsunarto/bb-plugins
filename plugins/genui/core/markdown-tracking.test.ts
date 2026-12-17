import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { gallery, galleryJson, markdown, markdownWithAutoLoads, markdownWithValues } from "./markdown-test-helpers";

// Board, Roadmap, and Status read today from the clock; every case runs on 2026-10-10 at noon.
function useFixedClock(): void {
  beforeAll(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 10, 12, 0));
  });
  afterAll(() => {
    vi.useRealTimers();
  });
}

describe("toMarkdown: Acceptance", () => {
  it("writes one status per criterion as a list: the verdict first, what needs the user, then each check with its note and evidence", () => {
    const out = markdown(gallery("Acceptance-checklist.ui"));
    expect(out.split("\n\n").slice(0, 2).join("\n\n")).toBe(`**Waitlist: go live** · 12 criteria · 1 optional
**Not done**: 3 of 11 required criteria proven · 2 blocked · 4 not tested · 2 only claimed

**Needs you**
- Walk the join with VoiceOver — Manual screen-reader walk of the join
- Disable the public link or set a tester limit in App Store Connect — Public TestFlight link disabled or capped
- Send counsel docs/compliance/ and the legal memo — Counsel review of consent without double opt-in
- Stay on Free and accept queued welcomes (up to about a day), or move to a Starter tier that covers the expected peak. — Launch-week mail plan`);
    expect(out).toContain(`- ✅ Rate-limit rule on /api/waitlist — Verified by agent
  Requests 11–14 in 10 s answered 429, other paths unaffected, lifted after 10 s.
  _12 quick curls from one machine · rule 3c8d09ea · 2026-10-08_
  Evidence: [Cloudflare: rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)`);
    expect(out).toContain("- 💬 Sender domain orbit.example.com authenticated — Claimed by agent (unverified), not independently checked");
    expect(out).toContain("- ⛔ Public TestFlight link disabled or capped — Blocked, needs you: Disable the public link or set a tester limit in App Store Connect");
    expect(out).toContain("- ⛔ Anonymous tracking for campaigns _(optional)_ — Blocked");
  });

  it("writes a matrix as a table of marks, a legend of the marks used, and every gap cell with its reason", () => {
    const out = markdownWithValues(`Acceptance(Load("gate.json"))`, { "gate.json": galleryJson("acceptance/coil-gate.json") });
    const [head, needs, limitations, table, legend, gaps] = out.split("\n\n");
    expect(head).toBe(`**Coil redesign gate** · 10 criteria · 1 optional · 2 conditions
**Not done**: 2 of 9 required criteria proven · 2 failing · 1 blocked · 3 not tested · 1 only claimed
_17 cells (1 not applicable): 6 proven · 2 only claimed · 4 not tested · 2 blocked · 3 failing_
⚠️ Owner reports complete, but 7 required criteria are not proven`);
    expect(needs).toBe("**Needs you**\n- Restore Rook billing — Plays a live Rook match (Source server, Published site)");
    expect(limitations?.split("\n")[0]).toBe("Limitations the owner stated:");
    expect(table?.split("\n").slice(0, 6)).toEqual([
      "| Criterion | Source server | Published site |",
      "| --- | --- | --- |",
      "| ✅ Desktop layout fits the arena | ✅ | ✅ |",
      "| ⚪ Portrait controls fit | ✅ | ⚪ |",
      "| ⚪ Landscape controls fit | ✅ | ⚪ |",
      "| ❌ Paused layout in landscape | ❌ | ⚪ |",
    ]);
    expect(legend).toBe("_✅ passed · ❌ failed · ⛔ blocked · ⚪ not tested · 💬 only claimed · ➖ not applicable_");
    expect(gaps?.split("\n")[0]).toBe("**Gaps** (12 cells)");
    expect(out).toContain(`- ❌ Paused layout in landscape · Source server — Failed
  Live landscape controls fit; the defect is the paused layout: the arena is hidden while paused.
  _Chrome mobile emulation 852×393_
  Evidence: \`data/acceptance/coil/viewport-lifecycle.json:19-22\``);
    expect(out).toContain(`- ⛔ **Plays a live Rook match** (reviewer)
  Coil's live Rook test is unproven. Rook failed before it could run, on both surfaces, for the same billing reason.
- ⛔ Plays a live Rook match · Source server — Blocked, needs you: Restore Rook billing
  Rook failed before it could run: billing is blocked.
  Evidence: “Coil's live Rook test is unproven. Rook failed before it could run.”`);
  });

  it("follows the columns param and says how many columns it left out", () => {
    const out = markdownWithValues(`Acceptance(Load("b.json"), ["Mac · Whisper", "iPhone · Whisper"])`, { "b.json": galleryJson("acceptance/orbit-baseline.json") });
    expect(out.split("\n").slice(0, 3)).toEqual([
      "**Baseline: tier × platform × engine** · 4 criteria · 2 conditions · 4 more not shown",
      "**Not done**: 0 of 4 criteria proven · 4 blocked",
      "_8 cells: 8 blocked_",
    ]);
    expect(out).toContain("| Criterion | Mac · Whisper | iPhone · Whisper |");
    expect(out).toContain("- ⛔ Tier 1 latency baseline · Mac · Whisper — Blocked (captureBlocked)\n  The capture fixture is missing, so no latency was measured.\n  _baseline wave 1_");
  });

  it("says when there is nothing, and why input is unusable", () => {
    expect(markdown(`Acceptance([])`)).toBe("**Acceptance** · no criteria yet");
    expect(markdown(`Acceptance(42)`)).toBe("_(Acceptance needs a list of criteria [{name, status}] or [{name, cells: {column: status}}])_");
    expect(markdown(`Acceptance([{name: "Builds", status: "pass"}, {name: "Ships", status: "done"}])`)).toBe(`**Acceptance** · 2 criteria
**Not proven**: 1 of 2 criteria proven · 1 only claimed

- ✅ Builds — Passed
- 💬 Ships — Claimed (done), not independently checked`);
  });
});

describe("toMarkdown: Compare", () => {
  it("lists the reference and what it is compared with, their facts, and that the pixel views need BB", () => {
    expect(markdown(gallery("Compare.ui"))).toBe(`**Image comparison** · Approved render vs This build

1. **Approved render** (reference) — \`data/compare/status-before.png\` — viewport 760 px · theme light · scale 1x · captured 2026-10-10 — Status gallery example as BB renders it
2. **This build** — \`data/compare/status-after.png\` — viewport 760 px · theme light · scale 1x · captured 2026-10-10 — The same panel after one edit

_Side by side, wipe, overlay and the pixel difference with its changed regions show in BB._`);
  });

  it("warns when the conditions differ, per compared image when there are several", () => {
    const two = markdown(gallery("Compare-conditions.ui"));
    expect(two).toContain("⚠️ Not the same conditions: theme light vs dark · scale 1x vs 2x · device stated only for Dark, 2x (Retina display)");
    const three = markdown(`Compare([
      {src: "a.png", meta: {theme: "light"}},
      {src: "b.png", label: "Phone", meta: {theme: "dark"}},
      {src: "c.png", label: "Desktop", meta: {theme: "light"}}
    ])`);
    expect(three).toContain("**Image comparison** · Reference vs Phone, Desktop");
    expect(three).toContain("⚠️ Phone: Not the same conditions: theme light vs dark");
    expect(three).not.toContain("Desktop: Not");
  });

  it("shows https images inline, escapes labels, and is honest about partial input", () => {
    const out = markdown(`Compare(["https://example.com/pen ref.png", {src: "shots/live_1.png", label: "Live *page*"}, {label: "no src"}])`);
    expect(out).toContain("1. **Reference** (reference) — ![Reference](https://example.com/pen%20ref.png)");
    expect(out).toContain("2. **Live \\*page\\*** — `shots/live_1.png`");
    expect(out).toContain("_1 entry without a src left out_");
    expect(markdown(`Compare(["only.png"])`)).toBe("**Image comparison** · only the reference so far\n\n1. **Reference** (reference) — `only.png`");
    expect(markdown(`Compare([])`)).toBe("**Image comparison** · no images");
  });
});

describe("toMarkdown: Provenance", () => {
  it("renders a wrong-branch install: the verdict and the mismatch first, then each stage with the wrong fact and both values", () => {
    const out = markdownWithAutoLoads(gallery("Provenance.ui"));
    const [head, summary, stages] = out.split("\n\n");
    expect(head).toBe("🔴 **Installed build is not the requested one**\n- expected branch feat/399 · installed main (wrong from Checkout on)");
    expect(summary).toBe("5 stages · 6m 17s · requested: branch `feat/399` ✗, device `Sam's iPhone 15 Pro` ✓");
    expect(stages).toContain("1. ⚠️ **Checkout** — 2s\n   branch `main` ✗ expected `feat/399` · sha `1a68a02` · host `build-mini`");
    expect(stages).toContain("3. ✅ **Transfer to dev-laptop** — 19s\n   digest `7c41f0d29b8e`");
    expect(stages).toContain("device `Sam's iPhone 15 Pro` ✓ · UDID `00008130-0011223344556677`");
    expect(stages).toContain("   Evidence: `data/provenance/devicectl-install.json`");
  });

  it("renders a chain that stops: unknown after the last receipt, the stages after it without one, no ✓ on a target", () => {
    const out = markdownWithAutoLoads(gallery("Provenance-no-receipt.ui"));
    expect(out.startsWith("🟠 **Unknown after Transfer to dev-laptop: no receipt**\n- device Sam's iPhone 15 Pro not confirmed: only Install on iPhone names it, without a receipt\n- No receipt: Install on iPhone (timed out) · Launch")).toBe(true);
    expect(out).toContain("requested: branch `feat/399` ✓, device `Sam's iPhone 15 Pro` (not confirmed)");
    expect(out).toContain("3. ✅ **Transfer to dev-laptop** — 21s · last receipt");
    expect(out).toContain("4. ❔ **Install on iPhone** — no receipt · timed out · 1m 01s\n   build `4712` · host `dev-laptop` · device `Sam's iPhone 15 Pro`\n");
    expect(out).toContain("   Evidence: `data/provenance/install-timeout.log`\n5. ❔ **Launch** — no receipt");
  });

  it("renders a matching deploy with its links and evidence", () => {
    const out = markdownWithAutoLoads(gallery("Provenance-deploy.ui"));
    expect(out.split("\n\n").slice(0, 2)).toEqual(["🟢 **Deployed revision matches source**\n- sha 44f1d74 at all 4 stages", "4 stages · 1m 10s (3 of 4 timed)"]);
    expect(out).toContain("4. ✅ **Probe live URL** — 1s\n   sha `44f1d74` · URL [orbit.example.com](https://orbit.example.com/) · http `200`");
    expect(out).toContain(
      "   Evidence: `data/provenance/live-probe.txt` · The live page at 393 px: `data/provenance/live-home.jpg` · [orbit.example.com/](https://orbit.example.com/)",
    );
  });

  it("renders failures, a running chain, values with backticks, and says what is wrong with unusable input", () => {
    expect(markdownWithAutoLoads(`Provenance([{name: "Build", status: "done"}, {name: "Install", status: "failed", detail: "ERROR: The developer disk image could not be mounted"}, {name: "Launch"}])`)).toBe(
      "🔴 **Install failed**\n\n3 stages · 2 with a receipt\n\n1. ✅ **Build**\n2. ❌ **Install** — failed\n   ERROR: The developer disk image could not be mounted\n3. ⚪ **Launch** — not reached",
    );
    expect(markdownWithAutoLoads(`Provenance([{name: "Deploy", status: "running", facts: {note: "a \`tick\`"}}])`)).toBe(
      "🔵 **Deploy: in progress**\n\n1 stage\n\n1. 🔄 **Deploy** — running\n   note `` a `tick` ``",
    );
    expect(markdownWithAutoLoads(`Provenance([])`)).toBe("**Provenance** · no stages yet");
    expect(markdownWithAutoLoads(`Provenance([1, 2])`)).toMatch(/^_\(Provenance needs a list of stages/);
  });
});

describe("toMarkdown: Board", () => {
  useFixedClock();
  it("lists a written board per column in workflow order, late due dates in bold", () => {
    expect(
      markdown(`Board([
  {key: "LCH-31", title: "Pricing page", status: "in_progress", priority: "high", labels: ["web"], owner: "Marta Rossi", due: "2026-10-14", agentsWorking: 2},
  {key: "LCH-25", title: "Press kit", status: "In Progress", owner: "Ana Lima", due: "2026-10-07"},
  {title: "Status page", status: "todo", url: "https://status.example.com/plan"},
  {title: "Brand refresh", status: "done", due: "2026-10-01"}
])`),
    ).toBe(`**Board** · 4 items

**Todo** (1)
- [Status page](https://status.example.com/plan)

**In progress** (2)
- \`LCH-31\` Pricing page · high · Marta Rossi · web · due Oct 14 · 🟢 2 agents working
- \`LCH-25\` Press kit · Ana Lima · **due Oct 7 (3 days late)**

**Done** (1)
- Brand refresh · due Oct 1`);
  });

  it("shows the columns asked for, empty ones too, and says what it left out", () => {
    expect(markdown(`Board([{title: "A", status: "todo"}, {title: "B", status: "blocked"}], ["Todo", "Done"])`)).toBe(`**Board** · 1 item · 1 in other columns not shown

**Todo** (1)
- A

**Done** (0)
_none_`);
  });

  it("reads bb tasks list --json with keys, priorities and sub-tasks", () => {
    const out = markdownWithValues(`Board(Load("tasks.json"))`, { "tasks.json": galleryJson("bb-tasks-orb.json") });
    expect(out.split("\n")[0]).toBe("**Tasks** · 23 tasks");
    expect(out).toContain("**Backlog** (13)");
    expect(out).toContain("**In progress** (6)");
    expect(out).toContain("**Done** (4)");
    expect(out).toMatch(/^- `ORB-9` GitHub #411 .* · high · sub-task of ORB-\d+$/m);
  });

  it("reads gh issue list --json as linked issues per state", () => {
    const out = markdownWithValues(`Board(Load("issues.json"))`, { "issues.json": galleryJson("gh-issues-nextjs.json") });
    expect(out.split("\n")[0]).toBe("**Issues** · 20 issues");
    expect(out).toContain("**Open** (16)");
    expect(out).toContain("**Closed** (4)");
    expect(out).toContain(
      "- `#99954` [Turbopack keeps unused exports of a namespace reached through another namespace (`lib.core.X`)](https://github.com/vercel/next.js/issues/99954) · Performance, Turbopack",
    );
  });

  it("folds long columns and says why an unusable input shows nothing", () => {
    const many = Array.from({ length: 23 }, (_, index) => `{title: "Task ${index + 1}", status: "todo"}`).join(", ");
    const out = markdown(`Board([${many}])`);
    expect(out).toContain("- Task 20\n_… and 3 more items_");
    expect(markdown(`Board("nope")`)).toBe("_(Board needs a list of {title, status?} items, bb tasks list --json ({tasks: […]}) or gh issue/pr list --json)_");
  });
});

describe("toMarkdown: Roadmap", () => {
  useFixedClock();
  it("lists each lane with ranges, status, progress, owners, dependencies and late items", () => {
    expect(
      markdown(`Roadmap([
  {title: "Design", start: "2026-09-21", end: "2026-10-02", lane: "Product", status: "done", owner: "Ana"},
  {title: "Build", start: "2026-10-01", days: 20, lane: "Product", progress: 40, after: "Design"},
  {title: "Press kit", start: "2026-09-28", end: "2026-10-08", lane: "Marketing", status: "active", progress: 60},
  {title: "Launch", milestone: "2026-10-28", lane: "Marketing", after: "Build"},
  {title: "Undated", lane: "Marketing"}
])`),
    ).toBe(`**Roadmap** · Sep 21 – Oct 28 · 4 items · 1 late

**Product**
- ✅ Design — Sep 21 – Oct 2 (12 days) · done · Ana
- 🔵 Build — Oct 1 – Oct 20 (20 days) · active · 40% · after Design (overlaps it)

**Marketing**
- 🔵 Press kit — Sep 28 – Oct 8 (11 days) · active · 60% · **late: ended Oct 8**
- ◆ Launch — Oct 28 (milestone) · after Build

_Left out (no usable dates): Undated (no start date (yyyy-mm-dd))_`);
  });

  it("says when nothing has usable dates", () => {
    expect(markdown(`Roadmap([{title: "Someday"}])`)).toBe("_(No roadmap item has usable dates: Someday has no start date (yyyy-mm-dd))_");
    expect(markdown(`Roadmap([])`)).toBe("**Roadmap** · no items");
  });
});

describe("toMarkdown: Status", () => {
  useFixedClock();
  it("lists items worst first with relative due dates and notes", () => {
    expect(
      markdown(`Status([
  {name: "Website", status: "on-track", progress: 70, owner: "Marta", due: "2026-10-16", note: "Pricing in review"},
  {name: "Press kit", status: "off-track", progress: 60, owner: "Ana", due: "2026-10-08", note: "Photos missing.\\nAgency deadline passed."},
  {name: "Billing", status: "done", due: "2026-10-09"},
  {name: "Onboarding", status: "at-risk", due: "2026-10-11"}
])`),
    ).toBe(`**Status** · 1 on track · 1 at risk · 1 off track · 1 done

- 🔴 **Press kit** — Off track · 60% · Ana · **2 days late**
  Photos missing.
  Agency deadline passed.
- 🟠 **Onboarding** — At risk · due tomorrow (Oct 11)
- 🟢 **Website** — On track · 70% · Marta · in 6 days (Oct 16)
  Pricing in review
- ✅ **Billing** — Done · Oct 9`);
  });

  it("keeps unknown statuses as written and reads empty input honestly", () => {
    expect(markdown(`Status([{name: "Legal", status: "pending counsel"}])`)).toBe("**Status** · 1 other\n\n- ⚪ **Legal** — pending counsel");
    expect(markdown(`Status([])`)).toBe("**Status** · nothing to report");
  });
});
