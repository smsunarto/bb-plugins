import { describe, expect, it } from "vitest";
import type { Label } from "../shared/contract.js";
import { labelLookup, taskLabels } from "./task-labels.js";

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
  // BBP-246 review: a labels list read before another client renamed or created a label is
  // older than the task that carries the new name; the task's own names win.
  it("draws the names the task brought over an older list", () => {
    const older = labelLookup([listed(BUG, "old name"), listed(UI, "ui")]);
    expect(taskLabels(task, older).map(({ name }) => name)).toEqual(["bug", "ui"]);
  });

  it("draws a label the task carries that the list does not know yet", () => {
    const beforeCreate = labelLookup([listed(UI, "ui")]);
    expect(taskLabels(task, beforeCreate).map(({ name }) => name)).toEqual(["bug", "ui"]);
  });

  it("takes a label the task does not carry yet, as after a local edit, from the list", () => {
    const lookup = labelLookup([listed(UI, "ui")]);
    expect(taskLabels({ labelIds: [UI], labels: [] }, lookup).map(({ name }) => name)).toEqual([
      "ui",
    ]);
  });

  it("draws the task's names with no list at all, and skips a label neither knows", () => {
    expect(taskLabels(task, labelLookup(undefined)).map(({ name }) => name)).toEqual(["bug"]);
  });
});
