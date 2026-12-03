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
import { InTableContext } from "../runtime";
import { Badge } from "./display";
import { CAPTION_LINE } from "./inputs";
import { Tabs } from "./layout";

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_Icon: ({ name }: { name: string }) => <i data-icon={name} />,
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

function render(element: ReactNode): void {
  act(() => root.render(element));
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
});
