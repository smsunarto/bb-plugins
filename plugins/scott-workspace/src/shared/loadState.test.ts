// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/loadState.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import { loadState } from "./loadState";

describe("loadState", () => {
  it("shows a skeleton while the server is on its way", () => {
    expect(loadState(false, false)).toBe("loading");
  });

  it("replaces the skeleton with the offline state once the server is out of reach", () => {
    expect(loadState(false, true)).toBe("offline");
  });

  it("keeps data that already arrived on screen while offline", () => {
    expect(loadState(true, true)).toBe("ready");
    expect(loadState(true, false)).toBe("ready");
  });
});
