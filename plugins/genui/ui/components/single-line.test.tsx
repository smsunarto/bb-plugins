// @vitest-environment jsdom
/**
 * Names stay on one line at any length and end in "…", with the full text in
 * `title` (the "UI text that is not a paragraph" rule): a table status, a tab,
 * a field's caption. Rendered layout on a phone is checked by scripts/phone-layout.ts.
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InTableContext, UiRuntimeContext, type UiRuntime } from "../runtime";
import { EvidenceLink } from "./Acceptance";
import { Badge } from "./display";
import { CAPTION_LINE } from "./inputs";
import { Heading } from "./kit";
import { Tabs } from "./layout";
import { EvidenceItem } from "./Provenance";

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_Icon: ({ name }: { name: string }) => <i data-icon={name} />,
  // BB draws links; here a link is a plain anchor that keeps its title.
  UrlLink: ({
    href,
    title,
    className,
    children,
  }: {
    href: string;
    title?: string;
    className?: string;
    children: ReactNode;
  }) => (
    <a href={href} title={title} className={className}>
      {children}
    </a>
  ),
  useSettings: () => ({ values: undefined, isLoading: true }),
}));

const LONG = "Waiting for customer onboarding release verification";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const runtime: UiRuntime = {
  setValue() {},
  run: async () => {},
  openFile: null,
  loadImage: null,
  holdHeight: () => () => {},
  readText: null,
  loadVideo: null,
  superseded: false,
  threadId: null,
  blockKey: null,
};

function render(element: ReactNode): void {
  act(() => root.render(<UiRuntimeContext value={runtime}>{element}</UiRuntimeContext>));
}

/** The innermost element whose whole text is `text`. */
function holder(text: string): HTMLElement {
  const matches = [...container.querySelectorAll<HTMLElement>("*")].filter(
    (element) => element.textContent === text,
  );
  expect(matches.length).toBeGreaterThan(0);
  return matches[matches.length - 1]!;
}

describe("one-line names", () => {
  it("a table status of any length truncates within a capped width", () => {
    render(
      <InTableContext value={true}>
        <Badge props={{ text: LONG, tone: "warn" }} />
        <Badge props={{ text: "1-2 days" }} />
      </InTableContext>,
    );
    for (const text of [LONG, "1-2 days"]) {
      const label = holder(text);
      expect(label.className.split(/\s+/)).toEqual(
        expect.arrayContaining(["block", "truncate", "max-w-48"]),
      );
      expect(label.title).toBe(text);
    }
  });

  it("each tab is capped and its label truncates, with the full name in title", () => {
    render(<Tabs props={{ labels: [`${LONG} project`, "Escalations"], children: [] }} />);
    const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(tabs).toHaveLength(2);
    expect(tabs[0]!.className).toContain("max-w-48");
    expect(tabs[0]!.title).toBe(`${LONG} project`);
    expect(holder(`${LONG} project`).className).toContain("truncate");
  });

  it("a field caption is one line that ends in an ellipsis", () => {
    expect(CAPTION_LINE.split(/\s+/)).toEqual(
      expect.arrayContaining(["block", "min-w-0", "max-w-full", "truncate"]),
    );
  });

  it("a heading's status line stays on one line; explanatory meta wraps", () => {
    render(
      <>
        <Heading title="Sizes" meta="75 · 88% of src · 2 items" />
        <Heading
          title="Context"
          metaProse
          meta="a change under 1% or within the spread counts as noise"
        />
      </>,
    );
    const status = holder("75 · 88% of src · 2 items");
    expect(status.className).toContain("truncate");
    expect(status.title).toBe("75 · 88% of src · 2 items");
    const prose = holder("a change under 1% or within the spread counts as noise");
    expect(prose.className).not.toContain("truncate");
    expect(prose.hasAttribute("title")).toBe(false);
  });

  it("a labelled Acceptance link titles its label line with the label and the link with the full URL", () => {
    const url = "https://example.com/build?revision=42";
    render(<EvidenceLink item={{ kind: "url", url, label: `${LONG} build log` }} />);
    expect(holder(`${LONG} build log`).title).toBe(`${LONG} build log`);
    const host = holder("example.com/build");
    expect(host.hasAttribute("title")).toBe(false);
    expect(host.closest("[title]")?.getAttribute("title")).toBe(url);
  });

  it("a labelled Provenance link's tooltip holds both the label and the full URL", () => {
    const url = "https://example.com/build?revision=42";
    render(<EvidenceItem evidence={{ kind: "url", url, label: `${LONG} build log` }} order={0} />);
    expect(holder(`${LONG} build log`).title).toBe(`${LONG} build log\n${url}`);
  });
});
