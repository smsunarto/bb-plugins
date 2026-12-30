import { afterEach, describe, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { installTestPluginRuntime } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { cleanup, createEvent, fireEvent, render, screen } = await import("@testing-library/react");
const { CompactViewportOverrideProvider } = await import("../src/hooks/use-compact-viewport");
const {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} = await import("../src/dropdown-menu");
const { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } =
  await import("../src/select");

afterEach(cleanup);

// A tap focuses the row it hits, and a menu that stays open (Tasks → Edit labels) keeps that focus.
// A fill on :focus would stay on the tapped row, so rows fill on keyboard focus and on a hovering
// pointer only, in compact sheets and in desktop Radix menus alike.
function expectKeyboardFocusOnly(rows: Element[]) {
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    const classes = row.className.split(/\s+/);
    expect(classes.filter((name) => name.startsWith("focus:"))).toEqual([]);
    expect(classes.some((name) => name.startsWith("focus-visible:bg-"))).toBe(true);
  }
}

describe("compact menu rows", () => {
  test("compact items forward DOM props and respect click cancellation before selection", () => {
    const calls: string[] = [];
    render(
      <CompactViewportOverrideProvider isCompactViewport>
        <DropdownMenu open>
          <DropdownMenuTrigger>Labels</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem
              data-testid="rename"
              aria-label="Rename label"
              onClick={(e) => {
                calls.push("click");
                if (e.ctrlKey) e.preventDefault();
              }}
              onSelect={() => calls.push("select")}
            >
              Rename
            </DropdownMenuItem>
            <DropdownMenuItem disabled onClick={() => calls.push("disabled")}>
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </CompactViewportOverrideProvider>,
    );
    const item = screen.getByRole("menuitem", { name: "Rename label" });
    expect(item.dataset.testid).toBe("rename");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    fireEvent.click(item, { ctrlKey: true });
    expect(calls).toEqual(["click"]);
    fireEvent.click(item);
    expect(calls).toEqual(["click", "click", "select"]);
  });

  test("dropdown items, checkbox items, radio items and destructive items fill on keyboard focus only", () => {
    render(
      <CompactViewportOverrideProvider isCompactViewport>
        <DropdownMenu open>
          <DropdownMenuTrigger>Labels</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Rename</DropdownMenuItem>
            <DropdownMenuItem variant="destructive">Delete</DropdownMenuItem>
            <DropdownMenuCheckboxItem checked>Bug</DropdownMenuCheckboxItem>
            <DropdownMenuRadioGroup value="a">
              <DropdownMenuRadioItem value="a">A</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </CompactViewportOverrideProvider>,
    );
    expectKeyboardFocusOnly(
      Array.from(
        document.querySelectorAll(
          '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
        ),
      ),
    );
  });

  test("a compact destructive item keeps its warning ink on hover and keyboard focus, and fills on neither at rest", () => {
    render(
      <CompactViewportOverrideProvider isCompactViewport>
        <DropdownMenu open>
          <DropdownMenuTrigger>Pull request</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem variant="destructive">Close pull request</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </CompactViewportOverrideProvider>,
    );
    const classes = screen
      .getByRole("menuitem", { name: "Close pull request" })
      .className.split(/\s+/);
    expect(classes).toEqual(
      expect.arrayContaining([
        "text-destructive",
        "hover:text-destructive",
        "focus-visible:text-destructive",
        "hover:bg-destructive/15",
        "focus-visible:bg-destructive/15",
      ]),
    );
    // The neutral row's ink and fill are merged away; nothing paints on a bare focus or a press.
    expect(
      classes.filter(
        (name) =>
          /^(hover|focus-visible):(text-foreground|bg-state-hover)$/.test(name) ||
          /^(focus|active):/.test(name) ||
          name.startsWith("bg-"),
      ),
    ).toEqual([]);
  });

  test("desktop menu items fill on keyboard focus or mouse hover, never after a tap", () => {
    render(
      <CompactViewportOverrideProvider isCompactViewport={false}>
        <DropdownMenu open>
          <DropdownMenuTrigger>Labels</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Rename</DropdownMenuItem>
            <DropdownMenuItem variant="destructive">Delete</DropdownMenuItem>
            <DropdownMenuCheckboxItem checked>Bug</DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem checked={false}>Design</DropdownMenuCheckboxItem>
            <DropdownMenuRadioGroup value="a">
              <DropdownMenuRadioItem value="a">A</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </CompactViewportOverrideProvider>,
    );
    const rows = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
      ),
    );
    expectKeyboardFocusOnly(rows);
    const [bug, design] = rows.filter((row) => row.getAttribute("role") === "menuitemcheckbox");
    // jsdom's pointer events carry no pointerType, so set it on the event.
    const enter = (row: HTMLElement, pointerType: string) => {
      const event = createEvent.pointerOver(row); // React derives onPointerEnter from pointerover.
      Object.defineProperty(event, "pointerType", { value: pointerType });
      fireEvent(row, event);
    };
    enter(bug!, "touch");
    expect(bug!.hasAttribute("data-last-hovered")).toBe(false);
    enter(design!, "mouse");
    expect(design!.hasAttribute("data-last-hovered")).toBe(true);
  });

  test("select options fill on keyboard focus only", () => {
    render(
      <CompactViewportOverrideProvider isCompactViewport>
        <Select open value="a">
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="a">A</SelectItem>
            <SelectItem value="b">B</SelectItem>
          </SelectContent>
        </Select>
      </CompactViewportOverrideProvider>,
    );
    expectKeyboardFocusOnly(Array.from(document.querySelectorAll('[role="option"]')));
  });
});
