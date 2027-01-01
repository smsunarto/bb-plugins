import { afterEach, describe, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { cleanup } = await import("@testing-library/react");
const { splitTitleScope } = await import("../src/scope-chip");

afterEach(cleanup);

describe("splitTitleScope", () => {
  test.each([
    "Fix array[0]",
    "Fix [Scope] later",
    "🚀 [Scope] Title",
    "[] Title",
    "[ ] Title",
    "[Scope Title",
    "Scope] Title",
    "[Scope]",
    "[Scope]  ",
    "[[Scope]] Title",
    "",
  ])("%p is plain text", (title) => {
    expect(splitTitleScope(title)).toBeNull();
  });
});
