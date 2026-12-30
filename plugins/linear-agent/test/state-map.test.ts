import { expect, test } from "vite-plus/test";
import { stateMap } from "../src/server/state-map.ts";

const teamId = crypto.randomUUID();
const canceled = {
  id: "00000000-0000-4000-8000-000000000002",
  name: "Canceled",
  type: "canceled",
  position: 7,
  color: "gray",
};
const duplicate = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Duplicate",
  type: "duplicate",
  position: 6,
  color: "gray",
};
const workflow = (
  [
    ["Backlog", "backlog"],
    ["Triage", "triage"],
    ["Todo", "unstarted"],
    ["In Progress", "started"],
    ["In Review", "started"],
    ["Done", "completed"],
  ] as const
).map(([name, type], position) => ({
  id: crypto.randomUUID(),
  name,
  type,
  position,
  color: "blue",
}));

test.each([
  [6, duplicate.id],
  [7, duplicate.id],
  [8, canceled.id],
] as const)(
  "Duplicate maps to canceled at position %i, with UUID breaking ties",
  (position, expected) => {
    const map = stateMap(teamId, [...workflow, canceled, { ...duplicate, position }], "");
    expect(map?.states.find((s) => s.id === duplicate.id)?.status).toBe("canceled");
    expect(map?.destinations.canceled).toBe(expected);
  },
);

test("a team override can move Duplicate out of canceled", () => {
  const config = JSON.stringify({ [teamId]: { [duplicate.id]: "done" } });
  const map = stateMap(teamId, [...workflow, canceled, duplicate], config);
  expect(map?.states.find((s) => s.id === duplicate.id)?.status).toBe("done");
  expect(map?.destinations.canceled).toBe(canceled.id);
});
