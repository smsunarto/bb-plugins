/**
 * The kit's titles, labels, tabs and badges stay on one line and end in an
 * ellipsis at every width (the "UI text that is not a paragraph" rule). A
 * plugin that uses them gets that for free; this fails when a kit change drops
 * it. Rendered layout on a phone is checked by scripts/phone-layout.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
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
const { Drawer, DrawerContent, DrawerTitle } = await import("../src/drawer");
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
        <Drawer open>
          <DrawerContent aria-describedby={undefined}>
            <DrawerTitle>{`${LONG} drawer`}</DrawerTitle>
          </DrawerContent>
        </Drawer>
      </>,
    );
    for (const kind of ["alert", "empty", "label", "dialog", "confirm", "drawer"]) {
      expectTruncated(holder(`${LONG} ${kind}`));
    }
  });

  test("titles carry their full text in title", () => {
    render(
      <>
        <AlertTitle>{`${LONG} alert`}</AlertTitle>
        <EmptyTitle>{`${LONG} empty`}</EmptyTitle>
        <CardTitle>{`${LONG} card`}</CardTitle>
        <Dialog open>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>Publish from {`${LONG} host`}?</DialogTitle>
          </DialogContent>
        </Dialog>
      </>,
    );
    for (const kind of ["alert", "empty", "card"]) {
      expect(holder(`${LONG} ${kind}`).closest("[title]")?.getAttribute("title")).toBe(
        `${LONG} ${kind}`,
      );
    }
    expect(document.querySelector("h2")?.getAttribute("title")).toBe(`Publish from ${LONG} host?`);
  });

  test("a text-only label is an inline-block that ends in an ellipsis", () => {
    render(<Label>{`${LONG} text`}</Label>);
    const label = document.querySelector("label")!;
    // An inline box ignores overflow, so it would run past its parent with no ellipsis.
    expect(label.className.split(/\s+/)).toEqual(
      expect.arrayContaining([
        "inline-block",
        "max-w-full",
        "overflow-x-clip",
        "text-ellipsis",
        "whitespace-nowrap",
      ]),
    );
    expect(label.title).toBe(`${LONG} text`);
  });

  test("a label holding a control is a flex row whose text truncates and whose control's ring stays whole", () => {
    // The default composition, with no layout classes from the caller.
    render(
      <Label>
        <input type="checkbox" aria-label="Ready" />
        {`${LONG} switch`}
      </Label>,
    );
    const label = document.querySelector("label")!;
    const control = "has-[button,input,select,textarea]";
    for (const rule of ["inline-flex", "items-center", "overflow-x-visible"]) {
      expect(label.className).toContain(`${control}:${rule}`);
    }
    expect(label.className).toContain("max-w-full");
    // A flex label can't put an ellipsis on its own text, so the text gets a span that can.
    const text = holder(`${LONG} switch`);
    expect(text.tagName).toBe("SPAN");
    expectTruncated(text);
    expect(label.title).toBe(`${LONG} switch`);
  });

  test("asChild passes its one element through as the label", () => {
    render(
      <Label asChild>
        <label htmlFor="ready">Ready to ship</label>
      </Label>,
    );
    const labels = document.querySelectorAll("label");
    expect(labels).toHaveLength(1);
    expect(labels[0]!.htmlFor).toBe("ready");
    expect(labels[0]!.textContent).toBe("Ready to ship");
    expect(labels[0]!.className).toContain("overflow-x-clip");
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

  test("a badge keeps adjacent text such as +{count} in one span", () => {
    const count = 2;
    render(<Badge>+{count}</Badge>);
    expect(holder("+2").tagName).toBe("SPAN");
    expect(document.querySelectorAll('[data-slot="single-line"]')).toHaveLength(1);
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

  test("a select's value truncates and its trigger carries the full text", () => {
    render(
      <Select>
        <SelectTrigger>
          <SelectValue placeholder={LONG} />
        </SelectTrigger>
      </Select>,
    );
    const trigger = document.querySelector("button")!;
    expect(trigger.className).toContain("[&>span]:truncate");
    expect(trigger.title).toBe(LONG);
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
