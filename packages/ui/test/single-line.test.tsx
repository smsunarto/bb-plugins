/**
 * The kit's titles, labels, tabs and badges stay on one line and end in an
 * ellipsis at every width (the "UI text that is not a paragraph" rule). A
 * plugin that uses them gets that for free; this fails when a kit change drops
 * it. Rendered layout on a phone is checked by scripts/phone-layout.ts.
 */
import { afterEach, describe, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { installDom } from "@bb-plugins/testing";

installDom();
const { installTestPluginRuntime } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { cleanup, render } = await import("@testing-library/react");
const { Alert, AlertTitle } = await import("../src/alert");
const { AlertDialog, AlertDialogContent, AlertDialogTitle } = await import("../src/alert-dialog");
const { Badge } = await import("../src/badge");
const { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage } =
  await import("../src/breadcrumb");
const { CardTitle } = await import("../src/card");
const { Dialog, DialogContent, DialogTitle } = await import("../src/dialog");
const { EmptyTitle } = await import("../src/empty");
const { Label } = await import("../src/label");
const { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } =
  await import("../src/select");
const { styles } = await import("../src/styles");
const { Tabs, TabsList, TabsTrigger } = await import("../src/tabs");

const LONG = "verify-Customer Onboarding Platform Reliability Workstream";

afterEach(cleanup);

/** The innermost element whose whole text is `text`. */
function holder(text: string): HTMLElement {
  const matches = [...document.querySelectorAll<HTMLElement>("*")].filter(
    (element) => element.textContent === text,
  );
  expect(matches.length).toBeGreaterThan(0);
  return matches[matches.length - 1]!;
}

/**
 * One line with an ellipsis: Tailwind's `truncate`, or the same with `overflow-x-clip`, which
 * leaves descenders under `leading-none` and focus rings of nested controls unclipped.
 */
function expectTruncated(element: HTMLElement) {
  const classes = element.className.split(/\s+/);
  if (classes.includes("truncate")) return;
  expect(classes).toEqual(
    expect.arrayContaining(["overflow-x-clip", "text-ellipsis", "whitespace-nowrap"]),
  );
}

describe("kit single-line text", () => {
  test("titles truncate", () => {
    render(
      <>
        <Alert>
          <AlertTitle>{`${LONG} alert`}</AlertTitle>
        </Alert>
        <EmptyTitle>{`${LONG} empty`}</EmptyTitle>
        <Label>{`${LONG} label`}</Label>
        <Dialog open>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>{`${LONG} dialog`}</DialogTitle>
          </DialogContent>
        </Dialog>
        <AlertDialog open>
          <AlertDialogContent aria-describedby={undefined}>
            <AlertDialogTitle>{`${LONG} confirm`}</AlertDialogTitle>
          </AlertDialogContent>
        </AlertDialog>
      </>,
    );
    for (const kind of ["alert", "empty", "label", "dialog", "confirm"]) {
      expectTruncated(holder(`${LONG} ${kind}`));
    }
  });

  test("asChild takes its fallback title from the slotted label's text and keeps an explicit one", () => {
    const name = `${LONG} release readiness`;
    render(
      <>
        <Label asChild>
          <label htmlFor="env">{name}</label>
        </Label>
        <Label asChild>
          <label htmlFor="own" title="Its own title">
            {name}
          </label>
        </Label>
        <Label asChild title="From the Label">
          <label htmlFor="outer">{name}</label>
        </Label>
      </>,
    );
    const [fallback, own, outer] = document.querySelectorAll("label");
    expect(fallback!.title).toBe(name);
    expect(own!.title).toBe("Its own title");
    expect(outer!.title).toBe("From the Label");
  });

  test("a card title is one line in the kit's stylesheet", () => {
    render(<CardTitle>{LONG}</CardTitle>);
    expect(holder(LONG).className).toContain(styles["card-title"]);
    const css = readFileSync(new URL("../src/controls.css", import.meta.url), "utf8");
    const rule = css.slice(css.indexOf(`.${styles["card-title"]} {`));
    const body = rule.slice(0, rule.indexOf("}"));
    expect(body).toContain("white-space: nowrap");
    expect(body).toContain("text-overflow: ellipsis");
  });

  test("a badge label sits in an ellipsis span beside its icon; a tab label never wraps", () => {
    render(
      <>
        <Badge>
          <svg />
          {`${LONG} badge`}
        </Badge>
        <Tabs value="one">
          <TabsList>
            <TabsTrigger value="one">{`${LONG} tab`}</TabsTrigger>
          </TabsList>
        </Tabs>
      </>,
    );
    const badge = holder(`${LONG} badge`);
    expect(badge.tagName).toBe("SPAN");
    expectTruncated(badge);
    // A tab sizes to its label (a fitted list would collapse an ellipsis span), so it only refuses to wrap.
    expect(holder(`${LONG} tab`).className).toContain("whitespace-nowrap");
  });

  test("breadcrumbs stay on one row and truncate each crumb", () => {
    render(
      <Breadcrumb>
        <BreadcrumbList>
          <BreadcrumbItem>
            <BreadcrumbLink href="#">{`${LONG} link`}</BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbItem>
            <BreadcrumbPage>{`${LONG} page`}</BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>,
    );
    const list = document.querySelector("ol")!;
    expect(list.className).toContain("flex-nowrap");
    expect(list.className).not.toContain("flex-wrap ");
    expectTruncated(holder(`${LONG} link`));
    expectTruncated(holder(`${LONG} page`));
  });

  test("a select option truncates beside its check mark", () => {
    // jsdom has no scrollIntoView; Radix scrolls the selected option into view on open.
    Element.prototype.scrollIntoView ??= () => {};
    render(
      <Select open value="a">
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="a">{`${LONG} option`}</SelectItem>
        </SelectContent>
      </Select>,
    );
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"] span')].find(
      (span) => span.textContent === `${LONG} option` && span.title !== "",
    );
    expect(option).toBeDefined();
    expect(option!.title).toBe(`${LONG} option`);
    // Radix drops ItemText's className, so the item truncates its last span.
    expect(option!.closest('[role="option"]')!.className).toContain("[&>span:last-child]:truncate");
  });
});
