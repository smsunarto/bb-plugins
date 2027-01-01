// The component catalog: the only components a UI spec may use, declared in
// components/<group>/catalog.ts. The validator checks specs against it, the
// renderer draws it, and the agent instructions are generated from it, so all
// three stay in lockstep.
import { AGENT } from "./components/agent/catalog";
import { CONTENT } from "./components/content/catalog";
import { DATA } from "./components/data/catalog";
import { DEV } from "./components/dev/catalog";
import { EVIDENCE } from "./components/evidence/catalog";
import { INPUTS } from "./components/inputs/catalog";
import { LAYOUT } from "./components/layout/catalog";
import { MANAGE } from "./components/manage/catalog";
import { MEDIA } from "./components/media/catalog";
import { PROJECT } from "./components/project/catalog";
import type { CatalogComponentSpec, ComponentSpec } from "./components/spec";
import { WIDGETS } from "./components/widgets/catalog";

/** Every component, by group: the order the reference and the gallery list them in. */
export const COMPONENTS = {
  ...LAYOUT,
  ...CONTENT,
  ...DATA,
  ...INPUTS,
  ...WIDGETS,
  ...MEDIA,
  ...PROJECT,
  ...DEV,
  ...MANAGE,
  ...EVIDENCE,
  ...AGENT,
} as const satisfies Record<string, CatalogComponentSpec>;

export type ComponentName = keyof typeof COMPONENTS;

/** Look up a component's catalog metadata by name, ignoring inherited properties. */
export function componentSpec(name: string): CatalogComponentSpec | undefined {
  return Object.hasOwn(COMPONENTS, name) ? COMPONENTS[name as ComponentName] : undefined;
}

/** Local (bb-plugins): the components prompts, examples and the gallery teach: all but the retired ones. */
export const TAUGHT_COMPONENTS: readonly ComponentName[] = (
  Object.keys(COMPONENTS) as ComponentName[]
).filter((name) => (COMPONENTS[name] as CatalogComponentSpec).retired !== true);

/** `Name(a, b?, $state, kind:x|y?)`: how the reference and the gallery write a component's or action's call. */
export function callSignature(name: string, spec: ComponentSpec): string {
  const params = spec.params
    .filter((param) => param.legacy !== true && param.unlisted !== true)
    .map((param) => {
      let base = param.kind === "binding" ? `$${param.name}` : param.name;
      // Tones are listed once in the reference header; other enums inline their values.
      if (param.kind === "enum" && param.name !== "tone") {
        base += `:${param.values?.join("|")}`;
      }
      return param.optional ? `${base}?` : base;
    });
  return `${name}(${params.join(", ")})`;
}

/** `Sig: summary`, as the reference lists a component. */
export function componentSignature(name: ComponentName): string {
  const spec: ComponentSpec = COMPONENTS[name];
  const sig = callSignature(name, spec);
  return spec.summary === undefined ? sig : `${sig}: ${spec.summary}`;
}
