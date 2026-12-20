import { expect, it } from "vitest";
import { statusWord } from "./acceptance";
import { pipelineStatus } from "./pipeline";
import { health, boardStatus, readRoadmap } from "./tracking";
import { stepStatus } from "./fields";

it("recognizes work aliases without treating work as verified evidence", () => {
  for (const word of ["in_progress", "running"]) {
    expect(statusWord(word)?.status).toBe("untested");
    expect(stepStatus(word)).toBe("current");
    expect(health(word)).toBe("on-track");
    expect(boardStatus(word)).toBe("in_progress");
  }
  expect(statusWord("done")?.status).toBe("claimed");
  expect(stepStatus("passed")).toBe("done");
  expect(stepStatus("pending")).toBe("todo");
  expect(pipelineStatus("todo")?.status).toBe("queued");
  expect(health("pending")).toBe("not-started");
  expect(health("passed")).toBe("done");
  expect(boardStatus("pending")).toBe("todo");
  expect(boardStatus("passed")).toBe("done");
  const roadmap = (status: string) =>
    readRoadmap([{ name: "Build", start: "2026-01-01", end: "2026-01-02", status }], 0);
  for (const [alias, canonical] of [
    ["running", "active"],
    ["pending", "planned"],
    ["passed", "done"],
  ] as const) {
    expect(roadmap(alias)).toMatchObject({ ok: true, value: { items: [{ status: canonical }] } });
  }
});
