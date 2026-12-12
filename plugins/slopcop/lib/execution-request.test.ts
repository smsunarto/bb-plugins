import { expect, it } from "vitest";
import {
  markSources,
  safePermissionMode,
  settlePermission,
  withoutUndefined,
} from "./execution-request";

const request = { projectId: "p", providerId: "codex", model: "m" };

it("picks auto, then accept-edits, and never Full Access on its own", () => {
  expect(safePermissionMode(["accept-edits", "auto", "full"])).toBe("auto");
  expect(safePermissionMode(["accept-edits", "full"])).toBe("accept-edits");
  expect(safePermissionMode(["full"])).toBeUndefined();
  expect(safePermissionMode(undefined)).toBeUndefined();
});

it("marks the user's fields explicit and clears marks for filled-in ones", () => {
  const sources = { model: "explicit", providerId: "explicit" };
  expect(markSources({ ...request, executionInputSources: sources }, ["model"], false)).toEqual({
    providerId: "explicit",
  });
  expect(markSources(request, ["reasoningLevel"], true)).toEqual({ reasoningLevel: "explicit" });
});

it("settles a Full Access rule to the safe mode, or to none, without marking it chosen", () => {
  const full = {
    ...request,
    permissionMode: "full",
    executionInputSources: { permissionMode: "explicit" },
  };
  expect(settlePermission(full, ["accept-edits", "full"])).toMatchObject({
    permissionMode: "accept-edits",
    executionInputSources: {},
  });
  expect(withoutUndefined(settlePermission(full, ["full"]))).not.toHaveProperty("permissionMode");
});
