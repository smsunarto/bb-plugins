/**
 * Dev-only data for a disposable test-instance.ts browser. Start from one of
 * the routes below in an agent-browser session, then run
 *   bun scripts/plugin-stress.ts --session <id>
 * Choose a dataset in the footer. Reload preserves ?data=worst etc. Stop with
 * Ctrl+C and reload to use real data. Nothing here is imported by a plugin.
 */
import { SHARED, assertReservation, dirs } from "./test-instance";
import { chromium, type Page } from "playwright";
import { z } from "zod";
import type { CatalogListing } from "../plugins/agent-instructions/src/catalog/contract";
import type { StoredAnnotation } from "../plugins/agentation/lib/afs";
import type { ReadyOverview } from "../plugins/dotfiles/src/app/host-picker";
import type { Item } from "../plugins/inbox/src/server";
import type { Rule, Run } from "../plugins/slopcop/lib/types";
import { makeChangeRow, makeHostRows, makeKey } from "../plugins/source-control/test/builders";
import { browser } from "./cdp";

const datasets = {
  demo: "Demo data",
  worst: "Worst case",
  empty: "Empty",
  one: "One",
  huge: "1,000 rows",
};
type Dataset = keyof typeof datasets;
const sizes: Record<Dataset, number> = { demo: 3, worst: 12, empty: 0, one: 1, huge: 1000 };
const project = "northwind-industries-holdings/enterprise-notification-preferences";
const title = "Benachrichtigungseinstellungen für internationale Arbeitsbereiche";
const names = [
  title,
  "Jo",
  "Đặng Thị Ngọc Hân",
  "王秀英",
  "نور الهدى عبد الرحمن",
  "J",
  "👩🏽‍💻 Priya",
  "Aleksandra Wiśniewska-Kowalczyk",
  "Jo",
  "Desktop & mobile <preview>",
  "Paramètres de confidentialité et de sécurité",
  "O’Brien",
];
const examples = ["Settings", "Billing", "Onboarding"];
const annotationStates = ["pending", "acknowledged", "resolved", "dismissed"] as const;
const detail =
  "Review bartholomew.fitzgerald@northwind-industries-holdings.example.com before rollout.";
const path =
  "packages/enterprise-notifications/preferences/Benachrichtigungseinstellungen.integration.test.ts";
const day = 86_400_000;

/** Use the same data for a list, its previews and the selected item. */
export function stressData(dataset: Dataset, now: number) {
  const worst = dataset === "worst" || dataset === "huge";
  const items = Array.from({ length: sizes[dataset] }, (_, index) => {
    const number = 1284 + index;
    const name = worst ? names[index % names.length]! : examples[index % examples.length]!;
    const repo = worst && index % 3 === 0 ? project : "example/site";
    const subject = dataset === "huge" ? `${name} #${number}` : name;
    const time = now - ([0, 0.01, 12, 334, 1095, -3][index] ?? index) * day;
    const text = worst && index % 3 === 0 ? detail : "Check the new layout.";
    return { index, number, subject, repo, time, text };
  });

  const mail: Item[] = items.map(({ number, subject, repo, text, time }) => ({
    id: `${number}:${new Date(time).toISOString()}`,
    sender: repo.split("/")[0]!,
    place: `${repo} #${number}`,
    title: subject,
    target: `https://github.com/${repo}/pull/${number}`,
    body: text,
    time,
  }));
  const annotations: StoredAnnotation[] = items.map(({ number, subject, index, text, time }) => ({
    id: `annotation-${number}`,
    sessionId: "verify-annotations",
    seq: number,
    status: worst ? annotationStates[index % annotationStates.length]! : "pending",
    kind: "feedback",
    timestamp: time,
    createdAt: new Date(time).toISOString(),
    updatedAt: new Date(time).toISOString(),
    resolution: null,
    x: 24,
    y: 48,
    element: `button "${subject}"`,
    elementPath: "main > nav > button",
    comment: text,
    bb: {
      route: "/settings",
      pluginId: null,
      surface: null,
      projectId: null,
      threadId: null,
      routeLabel: subject,
    },
    thread:
      index === 0 && worst ? [{ id: "reply", role: "human", content: path, timestamp: time }] : [],
    ...(index === 0 && worst ? { severity: "blocking", intent: "change", sourceFile: path } : {}),
  }));
  const rules: (Rule & { dangerous: boolean })[] = items.map(
    ({ number, subject, repo, text, time }) => ({
      id: `rule-${number}`,
      name: subject,
      repo,
      enabled: false,
      mode: "shadow",
      triggers: ["ready_for_review", "new_commits"],
      commentKeywords: [],
      conditions: [],
      authorTrust: "past_contributors",
      requesterTrust: "org_members",
      commentTriggerEnabledAt: null,
      prompt: text,
      request: null,
      dedupe: "once_per_head_sha",
      reviewStrategy: "update",
      visibility: "hidden",
      createdAt: time,
      updatedAt: time,
      dangerous: false,
    }),
  );
  // The Activity page requests at most 50 runs, even with 1,000 rules.
  const runs: Run[] = items.slice(0, 50).map(({ number, repo, subject, index, time }) => ({
    id: `run-${number}`,
    ruleId: rules[index]!.id,
    ruleName: subject,
    repo,
    targetKind: "pull_request",
    prNumber: number,
    prTitle: subject,
    prAuthor: index ? "jo" : "aleksandra-wisniewska-kowalczyk",
    headSha: number.toString(16).padStart(40, "0"),
    trigger: "new_commits",
    triggerEventId: null,
    status: index % 2 ? "skipped" : "shadowed",
    mode: "shadow",
    detail: null,
    threadId: null,
    commentCount: index,
    startedAt: time - 1000,
    finishedAt: time,
  }));
  const catalog: CatalogListing = {
    revision: 1,
    sourcePath: worst
      ? "/workspaces/northwind-industries-holdings/shared/agent-instructions"
      : "/workspace/instructions",
    conflicts: [],
    unreadable: [],
    deleted: [],
    published: null,
    skills: [],
    docs: items.map(({ subject, number, index }) => ({
      id: `doc-${number}`,
      name: subject,
      enabled: index % 3 !== 2,
      characters: index ? 1 : 1284,
      sha256: number.toString(16).padStart(64, "0"),
    })),
  };
  const hosts = [
    {
      hostId: "test-linux",
      name: worst ? "Northwind International Design Studio • Ubuntu" : "Linux",
    },
  ];
  // The read contract caps each host at 500 changes.
  if (items.length > 500) hosts.push({ hostId: "test-mac", name: "MacBook Pro" });
  const byHost = Object.fromEntries(
    hosts.map(({ hostId }, i) => {
      const rows = items
        .slice(i * 500, (i + 1) * 500)
        .map(({ number, subject, repo, time, index }) => {
          const branch = `feature/mobile-${number}`;
          return makeChangeRow({
            key: makeKey(branch, repo, "example"),
            branch,
            repo,
            title: subject,
            hostId,
            number,
            author: worst && index === 0 ? "aleksandra-wisniewska-kowalczyk" : "jo",
            mine: index % 2 === 0,
            asked: index % 2 === 1,
            line: index % 2 === 0 ? "Checks pending" : "Review requested",
            updatedAt: new Date(time).toISOString(),
          });
        });
      return [hostId, makeHostRows(rows, now)];
    }),
  );
  const host = { id: "test-linux", name: hosts[0]!.name };
  const files = items.map(({ index, number }) => {
    const name =
      worst && index === 0 ? "customer-feedback-from-enterprise-onboarding" : `review-${number}`;
    return {
      title: name,
      path: `.dotfiles/.agents/skills/${name}/SKILL.md`,
      removeSkillName: name,
      exists: true,
      dirty: worst && index === 0,
    };
  });
  const overview: ReadyOverview = {
    state: "ready",
    host,
    repoPath: worst
      ? "/workspaces/northwind-industries-holdings/developer-experience/dotfiles"
      : "/workspace/dotfiles",
    branch: worst ? "scott/benachrichtigungseinstellungen-for-international-teams" : "main",
    gitEntries: files
      .filter((file) => file.dirty)
      .map((file) => ({ path: file.path, status: "M" })),
    groups: [{ id: "skills", title: "Skills", files }],
  };
  return { mail, annotations, rules, runs, catalog, hosts, byHost, overview };
}

const filter = z.object({ statuses: z.array(z.string()).nullable() });
const history = z.object({ target: z.string() });
const previews = z.object({ targets: z.array(z.string()) });

function response(data: ReturnType<typeof stressData>, method: string, input: unknown) {
  switch (method) {
    case "inbox/rpc/list":
      return data.mail;
    case "inbox/rpc/previews": {
      const requested = new Set(previews.parse(input).targets);
      return data.mail
        .filter((row) => requested.has(row.target))
        .map(({ target, sender, body }) => ({ target, sender, body }));
    }
    case "inbox/rpc/history": {
      const { target } = history.parse(input);
      return {
        messages: data.mail
          .filter((row) => row.target === target)
          .map(({ body, sender, time }) => ({ body, sender, time })),
        partial: false,
      };
    }
    case "agentation/rpc/listAnnotations": {
      const { statuses } = filter.parse(input);
      return {
        annotations: data.annotations.filter((a) => !statuses || statuses.includes(a.status)),
        routings: {},
      };
    }
    case "agent-instructions/rpc/catalog":
      return data.catalog;
    case "dotfiles/rpc/hosts":
      return {
        hosts: [{ ...data.overview.host, connected: true }],
        selectedHostId: data.overview.host.id,
      };
    case "dotfiles/rpc/overview":
      return data.overview;
    case "source-control/rpc/pageSources":
      return { hosts: data.hosts, accounts: [] };
    case "source-control/rpc/hostChanges": {
      const { keys } = z.object({ keys: z.array(z.string()) }).parse(input);
      return Object.fromEntries(keys.map((key) => [key, data.byHost[key]]));
    }
    case "slopcop/rpc/listRules":
      return { rules: data.rules };
    case "slopcop/rpc/listRuns":
      return { runs: data.runs };
    default:
      throw new Error(`No fixture for ${method}`);
  }
}

const reads =
  /^\/api\/v1\/plugins\/(inbox\/rpc\/(list|history|previews)|slopcop\/rpc\/list(Rules|Runs)|agent-instructions\/rpc\/catalog|agentation\/rpc\/listAnnotations|source-control\/rpc\/(pageSources|hostChanges)|dotfiles\/rpc\/(hosts|overview))$/;
const surface =
  /^\/plugins\/(inbox\/inbox|agentation\/annotations|agent-instructions\/instructions|slopcop\/slopcop|source-control\/source-control|dotfiles\/dotfiles)\/?$/;

export async function installStressData(page: Page, origin: string, showToggle = true) {
  const seed = Date.now();
  let current: { key: Dataset; data: ReturnType<typeof stressData> } | undefined;
  await page.route(
    (url) => url.origin === origin && reads.test(url.pathname),
    async (route) => {
      const url = new URL(page.url());
      const request = route.request();
      const method = new URL(request.url()).pathname.slice("/api/v1/plugins/".length);
      if (
        url.origin !== origin ||
        !surface.test(url.pathname) ||
        method.split("/")[0] !== url.pathname.split("/")[2]
      )
        return route.fallback();
      const key = z
        .enum(["demo", "worst", "empty", "one", "huge"])
        .catch("demo")
        .parse(url.searchParams.get("data"));
      if (current?.key !== key) current = { key, data: stressData(key, seed) };
      const result = response(current.data, method, request.postDataJSON());
      await route.fulfill({ json: { ok: true, result } });
    },
  );
  if (!showToggle) return;
  await page.addInitScript(
    ({ origin: base, modes, paths }) => {
      if (
        window.top !== window ||
        location.origin !== base ||
        !new RegExp(paths).test(location.pathname)
      )
        return;
      document.addEventListener(
        "DOMContentLoaded",
        () => {
          const nav = document.createElement("nav");
          nav.ariaLabel = "Preview data";
          nav.style.cssText =
            "position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom,0px) + 6px);display:flex;align-items:center;max-width:calc(100% - 8px);overflow-x:auto;scrollbar-width:none;z-index:2147483646;border-radius:24px;padding:2px;background:#ddd;color:#222;font:11px system-ui;white-space:nowrap";
          const url = new URL(location.href);
          const selected = url.searchParams.get("data") ?? "demo";
          for (const [value, label] of Object.entries(modes)) {
            const a = document.createElement("a");
            a.textContent = label;
            url.searchParams.set("data", value);
            a.href = url.href;
            a.style.cssText =
              "display:grid;place-items:center;min-width:44px;height:44px;padding-inline:5px;border-radius:22px;color:inherit";
            if (value === selected) {
              a.ariaCurrent = "page";
              a.style.background = "white";
            }
            nav.append(a);
          }
          document.body.append(nav);
        },
        { once: true },
      );
    },
    { origin, modes: datasets, paths: surface.source },
  );
}

if (import.meta.main) {
  const [, , flag, session] = process.argv;
  const id = process.env.BB_THREAD_ID;
  if (!id || flag !== "--session" || !session)
    throw new Error("Usage inside BB: bun scripts/plugin-stress.ts --session <id>");
  const state = await Bun.file(dirs(SHARED).state).json();
  const reservation = z
    .object({
      owner: z.literal(id),
      serverPort: z.number().int(),
      checkout: z.string(),
      expiresAt: z.string(),
    })
    .parse(state);
  assertReservation(reservation, id, process.cwd(), "sync");
  const { serverPort } = reservation;
  const origin = `http://127.0.0.1:${serverPort}`;
  const cdp = await chromium.connectOverCDP(browser(session, "get", "cdp-url"), {
    noDefaults: true,
  });
  const page = cdp
    .contexts()
    .flatMap((c) => c.pages())
    .find((p) => p.url() === browser(session, "get", "url"));
  if (!page || new URL(page.url()).origin !== origin)
    throw new Error("Open the isolated BB test instance first");
  await installStressData(page, origin);
  await page.goto(origin + "/plugins/inbox/inbox?data=demo");
  console.log(
    "Previewing Inbox, Agentation, Agent Instructions, Dotfiles, Source Control and SlopCop. Ctrl+C to disconnect.",
  );
  await page.waitForEvent("close", { timeout: 0 });
  await cdp.close();
}
