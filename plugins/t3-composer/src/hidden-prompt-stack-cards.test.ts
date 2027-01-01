/**
 * hidden-prompt-stack-cards.css hides bb's passive prompt-stack activity and nothing
 * else (workaround t3-composer/hide-prompt-stack-activity). Each case lays out a bb
 * 0.51.0 prompt stack in Chromium with this plugin's stylesheets. The fixtures in
 * scripts/fixtures/bb-0.51-prompt-stack (outside the plugin root, which the build
 * scans for Tailwind classes) are stacks with their text replaced and t3-composer's
 * stamps removed:
 * - from live: `own` (Background commands) and `captain` (Background activity and
 *   Active child threads beside a nonempty Captain card);
 * - from a test instance with live's plugins: `queue` (adds Queued messages),
 *   `question` (the parent's own pending question), `passive-child` (Background
 *   commands and a working child), `agents-only` (Background agents), and a child's
 *   pending question or permission with the card collapsed, expanded, and open.
 *   The collapsed and expanded markup is the same for a question and a permission.
 * - derived: `scripts-only`, the `own` stack relabelled as bb 0.52 labels a card that
 *   holds only background scripts (ThreadBackgroundCommandsCard.tsx:77 at
 *   desktop-v0.52.0); bb 0.51 has no such label.
 */
import { readFileSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const HIDE_CSS = readFileSync(new URL("./hidden-prompt-stack-cards.css", import.meta.url), "utf8");
const APP_CSS = readFileSync(new URL("../app.css", import.meta.url), "utf8");
const recorded = (name: string) =>
  readFileSync(
    new URL(`../../../scripts/fixtures/bb-0.51-prompt-stack/${name}.html`, import.meta.url),
    "utf8",
  );
const DERIVED: Record<string, () => string> = {
  "scripts-only": () => {
    const own = recorded("own");
    const relabelled = own.replace(
      'aria-label="Background commands"',
      'aria-label="Background scripts"',
    );
    if (relabelled === own) throw new Error("own.html no longer holds a Background commands card");
    return relabelled;
  },
};
const fixture = (name: string) => DERIVED[name]?.() ?? recorded(name);

const ACTIVITY_LABELS = [
  "Background agents",
  "Background commands",
  "Background activity",
  "Background scripts",
  "Child threads",
];

// The bb utilities the stack's layout depends on; the fixtures carry bb's class
// names but not bb's stylesheet.
const BB_LAYOUT_CSS = `
  .grid { display: grid; }
  .gap-2 { gap: 8px; }
  .contents { display: contents; }
  .empty\\:hidden:empty { display: none; }
  [data-promptbox-shell] > * + * { margin-top: 8px; }
  section { min-height: 32px; }
  [data-composer-stand-in] { height: 120px; }
`;

function page(stack: string, css: string): string {
  return `<!doctype html><html class="dark"><head><style>${BB_LAYOUT_CSS}</style><style>${css}</style></head>
<body>
  <div data-promptbox-shell="">${stack}<div data-composer-stand-in=""></div></div>
  <aside><section aria-label="Child threads" data-outside-stack="">Thread details list</section></aside>
</body></html>`;
}

let browser: Browser;
let sharedPage: Page;
beforeAll(async () => {
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  sharedPage = await ctx.newPage();
});
afterAll(async () => {
  await browser.close();
});

interface Layout {
  /** Nonempty top-level cards that are not rendered, by label. */
  hidden: string[];
  /** Top-level cards that are rendered, ancestors included, by label. */
  shown: string[];
  /** Each pending-interaction part (question row, inline form, needs-input icon): rendered, and its box size. */
  pending: Array<[visible: boolean, width: number, height: number]>;
  nestedHidden: number;
  outsideShown: boolean;
  composerTop: number;
}

/** Measures `stack` in `sharedPage`: bare, styled with `css`, and styled with `drop` cards removed. */
async function measureCase(
  stack: string,
  css: string,
  width: number,
  drop: readonly string[] = [],
): Promise<{ bare: Layout; styled: Layout; absent: Layout }> {
  await sharedPage.setViewportSize({ width, height: 900 });
  await sharedPage.setContent(page(stack, ""));
  return sharedPage.evaluate(
    ({ extraCss, dropLabels }) => {
      const read = (): Layout => {
        const root = document.querySelector("[data-promptbox-shell] > div:first-child")!;
        const visible = (el: Element) => el.checkVisibility();
        const cards = Array.from(root.querySelectorAll(":scope > section, :scope > div > section"));
        const label = (el: Element) => el.getAttribute("aria-label") ?? "";
        const shownCards = cards.filter(visible);
        const pending = Array.from(
          root.querySelectorAll(
            '[data-child-question-row], [data-presentation="inline"], [aria-label="Needs input"]',
          ),
        ).map((el): [boolean, number, number] => {
          const box = el.getBoundingClientRect();
          return [visible(el), Math.round(box.width), Math.round(box.height)];
        });
        return {
          hidden: cards.filter((el) => !visible(el) && el.childElementCount > 0).map(label),
          shown: shownCards.map(label),
          pending,
          nestedHidden: shownCards
            .flatMap((card) => Array.from(card.querySelectorAll("section")))
            .filter((el) => getComputedStyle(el).display === "none").length,
          outsideShown: visible(document.querySelector("[data-outside-stack]")!),
          composerTop: document.querySelector("[data-composer-stand-in]")!.getBoundingClientRect()
            .top,
        };
      };
      const bare = read();
      const style = document.createElement("style");
      style.textContent = extraCss;
      document.head.append(style);
      const styled = read();
      const root = document.querySelector("[data-promptbox-shell] > div:first-child")!;
      for (const card of Array.from(root.children)) {
        if (dropLabels.includes(card.getAttribute("aria-label") ?? "")) card.remove();
      }
      const absent = read();
      return { bare, styled, absent };
    },
    { extraCss: css, dropLabels: drop },
  );
}

const CASES: ReadonlyArray<{
  name: string;
  hidden: readonly string[];
  widths?: readonly number[];
}> = [
  { name: "own", hidden: ["Background commands"], widths: [1280, 390] },
  { name: "captain", hidden: ["Background activity", "Child threads"], widths: [1280, 390] },
  { name: "queue", hidden: ["Background commands", "Child threads"] },
  { name: "question", hidden: ["Child threads"] },
  { name: "passive-child", hidden: ["Background commands", "Child threads"] },
  { name: "agents-only", hidden: ["Background agents"] },
  { name: "scripts-only", hidden: ["Background scripts"] },
  { name: "child-pending-collapsed", hidden: [] },
  { name: "child-pending-expanded", hidden: [] },
  { name: "child-question-open", hidden: [], widths: [1280, 390] },
  { name: "child-permission-open", hidden: [] },
];

describe("t3-composer hides bb's passive prompt-stack activity", () => {
  for (const { name, hidden, widths = [1280] } of CASES) {
    for (const width of widths) {
      it(`${name} at ${width}px: hides exactly ${hidden.join(", ") || "nothing"}, with no gap`, async () => {
        const { bare, styled, absent } = await measureCase(
          fixture(name),
          `${APP_CSS}\n${HIDE_CSS}`,
          width,
          hidden,
        );
        expect(bare.hidden).toEqual([]);
        expect(styled.hidden).toEqual([...hidden]);
        // Every other card bb shows (plugin cards, thread context, queue, pending
        // interactions) is still rendered, ancestors included.
        expect(styled.shown).toEqual(bare.shown.filter((label) => !hidden.includes(label)));
        // Each question row, inline form, and needs-input icon renders as it does unstyled.
        expect(styled.pending).toEqual(bare.pending);
        expect(styled.nestedHidden).toBe(bare.nestedHidden);
        expect(styled.outsideShown).toBe(true);
        // The composer sits where it does when bb renders the stack without those cards.
        expect(styled.composerTop).toBe(absent.composerTop);
      });
    }
  }

  it("keeps a nonempty Captain card rendered beside hidden activity", async () => {
    const { styled } = await measureCase(fixture("captain"), `${APP_CSS}\n${HIDE_CSS}`, 1280);
    expect(styled.shown).toContain("captain");
  });

  it("keeps Active child threads whenever a child's question or permission is pending", async () => {
    for (const name of [
      "child-pending-collapsed",
      "child-pending-expanded",
      "child-question-open",
      "child-permission-open",
    ]) {
      const { styled } = await measureCase(fixture(name), HIDE_CSS, 1280);
      expect(styled.shown, name).toContain("Child threads");
    }
  });

  it("names each activity label, scoped to the stack grid's direct children", () => {
    for (const label of ACTIVITY_LABELS) {
      expect(HIDE_CSS).toContain(`section[aria-label="${label}"]`);
    }
  });

  it("probes bb's bundle for the stack's ancestry, labels, and needs-input markers", () => {
    const registry = JSON.parse(
      readFileSync(new URL("../../../workarounds.json", import.meta.url), "utf8"),
    ) as { workarounds: Array<{ id: string; probe: { needed: string } }> };
    const needed = new RegExp(
      registry.workarounds.find((entry) => entry.id === "t3-composer/hide-prompt-stack-activity")!
        .probe.needed,
    );
    const bundle = readFileSync(
      new URL(
        "../../../scripts/fixtures/bb-0.51-prompt-stack/bundle-excerpts.txt",
        import.meta.url,
      ),
      "utf8",
    );
    expect(needed.test(bundle)).toBe(true);
    const changed = {
      "a wrapper between the shell and the bare stack grid": bundle.replace(
        "children:(0,Q.jsx)(`div`,{className:`grid",
        "children:(0,Q.jsx)(`div`,{children:(0,Q.jsx)(`div`,{className:`grid",
      ),
      "a wrapper between the composer shell and its stack grid": bundle.replace(
        "className:`space-y-2`,children:[m,",
        "className:`space-y-2`,children:[W(m),",
      ),
      "a renamed Child threads card": bundle.replace("`Child threads`", "`Subthreads`"),
      "a renamed background label": bundle.replace("`Background agents`", "`Agents`"),
      "a dropped question-row marker": bundle.replace('"data-child-question-row"', '"data-row"'),
      "a dropped needs-input label": bundle.replace("`Needs input`", "`Input`"),
    };
    for (const [change, text] of Object.entries(changed)) {
      expect(text, change).not.toBe(bundle);
      expect(needed.test(text), change).toBe(false);
    }

    // bb 0.52 names the card through a per-kind lookup instead of the ternary.
    const ternary = "return t&&n?`Background activity`:t?`Background agents`:`Background commands`";
    const lookup =
      "agent:{icon:`Bot`,label:`Background agent`,runningPrefix:`Running background agent:`,groupLabel:`Background agents`,noun:`background agent`},command:{icon:`Terminal`,label:`Background command`,runningPrefix:`Running background command:`,groupLabel:`Background commands`,noun:`background command`},script:{icon:`Code`,label:`Background script`,runningPrefix:`Running background script:`,groupLabel:`Background scripts`,noun:`background script`}};function YX(e){return Is(e.taskType)?`agent`:Ds(e.taskType)?`script`:`command`}function QX(e){let t=ZX(e);return t===null?`Background activity`:JX[t].groupLabel}";
    expect(bundle).toContain(ternary);
    const bundle052 = bundle.replace(ternary, lookup);
    expect(needed.test(bundle052)).toBe(true);
    const changed052 = {
      "a label transformed after the lookup": bundle052.replace(
        "JX[t].groupLabel}",
        "JX[t].groupLabel.toLowerCase()}",
      ),
      "a renamed Background scripts label": bundle052.replace(
        "groupLabel:`Background scripts`",
        "groupLabel:`Scripts`",
      ),
      "a renamed mixed label": bundle052.replace("`Background activity`:", "`Activity`:"),
    };
    for (const [change, text] of Object.entries(changed052)) {
      expect(text, change).not.toBe(bundle052);
      expect(needed.test(text), change).toBe(false);
    }
  });
});
