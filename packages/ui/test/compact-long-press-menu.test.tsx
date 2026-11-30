import { afterEach, describe, expect, jest, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react");
const { CompactLongPressMenu } = await import("../src/compact-long-press-menu");
const { DropdownMenuItem } = await import("../src/dropdown-menu");
const { CompactViewportOverrideProvider } = await import("../src/hooks/use-compact-viewport");
const { Popover, PopoverContent, PopoverTrigger } = await import("../src/popover");
const { Dialog, DialogContent, DialogTitle } = await import("../src/dialog");

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

/** The drawer renders its rows a frame or two after it opens. */
const settle = () => act(() => void jest.advanceTimersByTime(300));

function openDrawer(): HTMLElement | null {
  const drawers = document.querySelectorAll<HTMLElement>(
    '[data-persistent-drawer-content][data-state="open"]',
  );
  return drawers[drawers.length - 1] ?? null;
}

/** A row that acts on Enter, Space and arrows, as a list option does, around a held control. */
function renderInRow(onRowKey: (key: string) => void, onAction: () => void) {
  render(
    <CompactViewportOverrideProvider isCompactViewport>
      {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- stands in for a list option */}
      <div data-row="" onKeyDown={(event) => onRowKey(event.key)}>
        <CompactLongPressMenu
          label="Sonnet 5.5"
          items={<DropdownMenuItem onSelect={onAction}>Add to favorites</DropdownMenuItem>}
        >
          <button type="button">star</button>
        </CompactLongPressMenu>
      </div>
    </CompactViewportOverrideProvider>,
  );
}

function openWithRightClick(target: HTMLElement) {
  fireEvent.contextMenu(target);
  settle();
  const drawer = openDrawer();
  expect(drawer).not.toBeNull();
  return drawer!;
}

describe("CompactLongPressMenu", () => {
  test("names the drawer with its label", () => {
    jest.useFakeTimers();
    renderInRow(
      () => {},
      () => {},
    );
    const drawer = openWithRightClick(screen.getByRole("button", { name: "star" }));
    expect(screen.getByRole("dialog", { name: "Sonnet 5.5" })).toBe(drawer);
  });

  test("opens a drawer the held finger cannot select, over a target that opts out too", () => {
    // A hold opens the drawer under a finger still down; iOS's selection hold
    // then lands on whatever is under it, and a selectable surface selects the
    // whole page (BBP-226). bb's host CSS keeps inputs inside selectable.
    jest.useFakeTimers();
    renderInRow(
      () => {},
      () => {},
    );
    const target = screen.getByRole("button", { name: "star" });
    expect(target.style.userSelect).toBe("none");
    openWithRightClick(target);
    for (const selector of [
      "[data-persistent-drawer-backdrop]",
      "[data-persistent-drawer-content]",
    ]) {
      const surface = document.querySelector<HTMLElement>(`${selector}[data-state="open"]`);
      expect(surface?.classList.contains("select-none")).toBe(true);
    }
  });

  test("leaves a compact dialog's panel selectable", () => {
    jest.useFakeTimers();
    render(
      <CompactViewportOverrideProvider isCompactViewport>
        <Dialog open>
          <DialogContent>
            <DialogTitle>Ship it?</DialogTitle>
            <p>Text a reader may want to copy.</p>
          </DialogContent>
        </Dialog>
      </CompactViewportOverrideProvider>,
    );
    settle();
    const panel = document.querySelector<HTMLElement>(
      '[data-persistent-drawer-content][data-state="open"]',
    );
    expect(panel).not.toBeNull();
    expect(panel!.classList.contains("select-none")).toBe(false);
    expect(panel!.querySelector(".select-none")).toBeNull();
  });

  test("leaves a disabled target's text selectable", () => {
    render(
      <CompactLongPressMenu label="Sonnet 5.5" disabled items={null}>
        <button type="button">star</button>
      </CompactLongPressMenu>,
    );
    expect(screen.getByRole("button", { name: "star" }).style.userSelect).toBe("");
  });

  test("stops only the keys a row acts on, so the rest reach the app's shortcuts", () => {
    jest.useFakeTimers();
    const rowKeys: string[] = [];
    const documentKeys: string[] = [];
    const onDocumentKey = (event: KeyboardEvent) => documentKeys.push(event.key);
    renderInRow(
      (key) => rowKeys.push(key),
      () => {},
    );
    const drawer = openWithRightClick(screen.getByRole("button", { name: "star" }));
    const [row] = drawer.querySelectorAll<HTMLElement>('[role="menuitem"]');
    document.addEventListener("keydown", onDocumentKey);
    try {
      for (const key of ["Enter", " ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "k"]) {
        fireEvent.keyDown(row!, { key, metaKey: key === "k" });
      }
    } finally {
      document.removeEventListener("keydown", onDocumentKey);
    }

    expect(rowKeys).toEqual(["k"]);
    expect(documentKeys).toEqual(["k"]);
  });

  test("closes only the drawer on one Escape, then the popover it opened from", () => {
    jest.useFakeTimers();
    render(
      <Popover defaultOpen>
        <PopoverTrigger>Model</PopoverTrigger>
        <PopoverContent aria-label="Model picker">
          <CompactViewportOverrideProvider isCompactViewport>
            <CompactLongPressMenu
              label="Sonnet 5.5"
              items={<DropdownMenuItem>Add to favorites</DropdownMenuItem>}
            >
              <button type="button">star</button>
            </CompactLongPressMenu>
          </CompactViewportOverrideProvider>
        </PopoverContent>
      </Popover>,
    );
    const popover = () => document.querySelector('[role="dialog"][aria-label="Model picker"]');
    const drawer = openWithRightClick(screen.getByRole("button", { name: "star" }));
    const [row] = drawer.querySelectorAll<HTMLElement>('[role="menuitem"]');

    fireEvent.keyDown(row!, { key: "Escape" });
    settle();
    expect(openDrawer()).toBeNull();
    expect(popover()?.getAttribute("data-state")).toBe("open");

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    settle();
    expect(popover()).toBeNull();
  });

  test.each([
    ["Chromium", { isComposing: true }],
    ["Safari, after compositionend", { keyCode: 229 }],
  ])("keeps the drawer open on an Escape that cancels IME composition (%s)", (_name, init) => {
    jest.useFakeTimers();
    renderInRow(
      () => {},
      () => {},
    );
    const drawer = openWithRightClick(screen.getByRole("button", { name: "star" }));
    const [row] = drawer.querySelectorAll<HTMLElement>('[role="menuitem"]');

    fireEvent.keyDown(row!, { key: "Escape", ...init });
    settle();
    expect(openDrawer()).toBe(drawer);

    fireEvent.keyDown(row!, { key: "Escape" });
    settle();
    expect(openDrawer()).toBeNull();
  });

  test("closes only the drawer on Escape when focus has left it", () => {
    jest.useFakeTimers();
    render(
      <Popover defaultOpen>
        <PopoverTrigger>Model</PopoverTrigger>
        <PopoverContent aria-label="Model picker">
          <CompactViewportOverrideProvider isCompactViewport>
            <CompactLongPressMenu
              label="Sonnet 5.5"
              items={<DropdownMenuItem>Add to favorites</DropdownMenuItem>}
            >
              <button type="button">star</button>
            </CompactLongPressMenu>
          </CompactViewportOverrideProvider>
        </PopoverContent>
      </Popover>,
    );
    openWithRightClick(screen.getByRole("button", { name: "star" }));
    // As after a press on the backdrop: focus on the page, not in the drawer.
    act(() => (document.activeElement as HTMLElement | null)?.blur());

    fireEvent.keyDown(document.body, { key: "Escape" });
    settle();

    expect(openDrawer()).toBeNull();
    expect(
      document
        .querySelector('[role="dialog"][aria-label="Model picker"]')
        ?.getAttribute("data-state"),
    ).toBe("open");
  });

  test("adds no document scroll listener while disabled", () => {
    Reflect.deleteProperty(
      document,
      Symbol.for("bb-plugins.compactLongPressMenu.scrollTimeStamps"),
    );
    const added = jest.spyOn(document, "addEventListener");
    try {
      render(
        <CompactLongPressMenu label="Star" disabled items={null}>
          <button type="button">star</button>
        </CompactLongPressMenu>,
      );
      expect(added.mock.calls.filter(([type]) => type === "scroll")).toEqual([]);
    } finally {
      added.mockRestore();
    }
  });
});
