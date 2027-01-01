// @vitest-environment jsdom
import { expect, it } from "vite-plus/test";
import { chosenPreset, defaults, presetSelection, readPresets } from "./presets";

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
  expect(presetSelection(code, {}, { ...targets, projects: [] })).toBeNull();
  expect(presetSelection(code, {}, { ...targets, hosts: [] })).toBeNull();
  expect(presetSelection(code, {}, targets)?.projectId).toBe(code.projectId);
});
it("uses edited settings and tolerates invalid JSON", () => {
  expect(
    readPresets(JSON.stringify([...defaults.slice(1), { ...code, label: "Build" }]))[2]?.label,
  ).toBe("Build");
  expect(readPresets("{")).toEqual(defaults);
});
it("host-only and provider-only overrides preserve the other field", () => {
  const current = presetSelection(code, {}, targets)!;
  const onSecond = { ...code, environmentProviderId: undefined, hostId: "second" };
  const other = { ...code, hostId: undefined, environmentProviderId: "other" };
  const both = { ...targets, hosts: [...targets.hosts, { id: "second" }] };
  expect(presetSelection(onSecond, current, both)?.environment).toMatchObject({
    machine: { hostId: "second" },
    environmentProviderId: code.environmentProviderId,
  });
  expect(presetSelection(other, current, both)?.environment).toMatchObject({
    machine: { hostId: code.hostId },
    environmentProviderId: "other",
  });
});

it("does not send the current place again, which would lose its branch", () => {
  const current = presetSelection(code, {}, targets)!;
  expect(presetSelection(code, current, targets)).not.toHaveProperty("environment");
});
it("fits a preset's model only to its own provider", () => {
  const item = { ...code, providerId: "codex", model: "sol", reasoningLevel: "low" };
  const current = { providerId: "claude-code", model: "opus", reasoningLevel: "high" } as const;
  expect(presetSelection(item, current, targets)).toMatchObject({ model: "sol" });
  expect(
    presetSelection(item, current, targets, { providerId: "claude-code", model: "opus" }),
  ).toMatchObject({ providerId: "claude-code", model: "opus", reasoningLevel: "low" });
});
it("shows the preset clicked, or whose project is on", () => {
  const fast = { ...code, id: "fast", model: "small" };
  const on = { projectId: code.projectId, model: "small" };
  const id = (...args: Parameters<typeof chosenPreset>) => chosenPreset(...args)?.id;
  expect(id([code, fast], "fast", { ...on, model: "picked" })).toBe("fast");
  expect(id([code, defaults[1]!], null, on)).toBe("code");
  expect(id([code], "code", { projectId: "other" })).toBeUndefined();
  const mode = { id: "mode", label: "Full", icon: "Lock", permissionMode: "full" } as const;
  expect(id([mode], "mode", { permissionMode: "full" })).toBe("mode");
  expect(id([mode], "mode", { permissionMode: "auto" })).toBeUndefined();
  expect(id([mode], null, { permissionMode: "full" })).toBeUndefined();
});

it("passes the current speed on only with its model, or when it was picked", () => {
  const item = { ...code, model: "small" };
  const current = { providerId: "codex", model: "big", serviceTier: "fast" } as const;
  expect(presetSelection(item, current, targets)?.serviceTier).toBeUndefined();
  expect(presetSelection(item, current, targets, { serviceTier: "fast" })?.serviceTier).toBe(
    "fast",
  );
  expect(presetSelection(code, current, targets)?.serviceTier).toBe("fast");
});
