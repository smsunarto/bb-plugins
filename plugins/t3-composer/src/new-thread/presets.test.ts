// @vitest-environment jsdom
import { expect, it } from "vitest";
import { defaults, presetSelection, readPresets, remember, remembered } from "./presets";

const code = defaults[0]!;
const targets = { projects: [{ id: code.projectId! }], hosts: [{ id: code.hostId! }] };
it("applies the destination and keeps unspecified execution choices", () => {
  const current = {
    providerId: "codex",
    model: "chosen",
    reasoningLevel: "high",
    permissionMode: "auto",
  } as const;
  expect(presetSelection(code, current, targets)).toEqual({
    ...current,
    projectId: code.projectId,
    environment: {
      type: "provider",
      environmentProviderId: "project-checkout",
      machine: { type: "existing", hostId: code.hostId },
      inputs: null,
    },
  });
  expect(
    presetSelection(
      { ...defaults[1]!, model: "other", reasoningLevel: "low", permissionMode: "full" },
      current,
      targets,
    ),
  ).toMatchObject({
    projectId: "proj_personal",
    model: "other",
    reasoningLevel: "low",
    permissionMode: "full",
  });
});
it("keeps the current destination if either resource disappears and allows retry", () => {
  expect(presetSelection(code, {}, { ...targets, projects: [] })).toEqual({});
  expect(presetSelection(code, {}, { ...targets, hosts: [] })).toEqual({});
  expect(presetSelection(code, {}, targets).projectId).toBe(code.projectId);
});
it("remembers by id across settings edits and tolerates invalid JSON", () => {
  remember(code);
  const edited = readPresets(JSON.stringify([...defaults.slice(1), { ...code, label: "Build" }]));
  expect(remembered(edited)?.label).toBe("Build");
  expect(remembered(edited.slice(0, 2))).toBeUndefined();
  expect(readPresets("{")).toEqual(defaults);
  localStorage.clear();
});
it("host-only and provider-only overrides preserve the other field", () => {
  const current = presetSelection(code, {}, targets);
  const onSecond = { ...code, environmentProviderId: undefined, hostId: "second" };
  const other = { ...code, hostId: undefined, environmentProviderId: "other" };
  const both = { ...targets, hosts: [...targets.hosts, { id: "second" }] };
  expect(presetSelection(onSecond, current, both).environment).toMatchObject({
    machine: { hostId: "second" },
    environmentProviderId: code.environmentProviderId,
  });
  expect(presetSelection(other, current, both).environment).toMatchObject({
    machine: { hostId: code.hostId },
    environmentProviderId: "other",
  });
});
