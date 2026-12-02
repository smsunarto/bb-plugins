import { describe, expect, it } from "vitest";
import type { Label } from "../shared/contract.js";
import { labelLookup, labelsAreFresh, taskLabels } from "./task-labels.js";

const PROJECT = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const BUG = "01HZZZZZZZZZZZZZZZZZZZZZL1";
const UI = "01HZZZZZZZZZZZZZZZZZZZZZL2";

function listed(id: string, name: string): Label {
  return { id, projectId: PROJECT, name, color: "red" };
}

const task = {
  labelIds: [BUG, UI],
  labels: [{ id: BUG, name: "bug", color: "red" }],
};

describe("a task's chip labels", () => {
  it("draws from the names the task brought while the list is only a snapshot", () => {
    const snapshot = labelLookup([listed(BUG, "old name"), listed(UI, "ui")], false);
    // The task's own name wins over the older snapshot; a label it lacks comes from the list.
    expect(taskLabels(task, snapshot).map(({ name }) => name)).toEqual(["bug", "ui"]);
  });

  it("takes the server's list once it has answered, so a rename or delete shows at once", () => {
    const fresh = labelLookup([listed(BUG, "defect"), listed(UI, "ui")], true);
    expect(taskLabels(task, fresh).map(({ name }) => name)).toEqual(["defect", "ui"]);
    const deleted = labelLookup([listed(UI, "ui")], true);
    expect(taskLabels(task, deleted).map(({ name }) => name)).toEqual(["ui"]);
  });

  it("draws the task's names with no list at all, and skips a label neither knows", () => {
    expect(taskLabels(task, labelLookup(undefined, false)).map(({ name }) => name)).toEqual([
      "bug",
    ]);
  });

  it("calls a list fresh only once the server has answered it", () => {
    expect(labelsAreFresh({ data: undefined, dataUpdatedAt: 0 })).toBe(false);
    expect(labelsAreFresh({ data: [], dataUpdatedAt: 0 })).toBe(false);
    expect(labelsAreFresh({ data: [], dataUpdatedAt: 1 })).toBe(true);
  });
});
