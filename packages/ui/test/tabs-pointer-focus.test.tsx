import { afterEach, describe, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { installTestPluginRuntime } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react");
const { Tabs, TabsList, TabsTrigger } = await import("../src/tabs");

afterEach(cleanup);

// Radix focuses a tab from script on mousedown, which Chrome counts as :focus-visible, so the
// keyboard ring showed on a click. The ring skips a trigger a pointer pressed, until a key or blur.
describe("tab trigger focus ring", () => {
  test("draws the ring for keyboard focus only", () => {
    render(
      <Tabs defaultValue="rules">
        <TabsList>
          <TabsTrigger value="rules">Rules</TabsTrigger>
          <TabsTrigger value="activity">Activity</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    const activity = screen.getByRole("tab", { name: "Activity" });
    const classes = activity.className.split(/\s+/);
    expect(classes.filter((name) => name.startsWith("focus-visible:ring"))).toEqual([]);
    expect(classes).toContain("focus-visible:not-data-[pointer-focus]:ring-2");

    fireEvent.pointerDown(activity);
    expect(activity.hasAttribute("data-pointer-focus")).toBe(true);
    fireEvent.keyDown(activity, { key: "ArrowLeft" });
    expect(activity.hasAttribute("data-pointer-focus")).toBe(false);

    fireEvent.pointerDown(activity);
    fireEvent.blur(activity);
    expect(activity.hasAttribute("data-pointer-focus")).toBe(false);
  });
});
