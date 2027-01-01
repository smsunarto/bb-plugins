import { DATA_RULES } from "./components/data/rules";
import { INPUTS_RULES } from "./components/inputs/rules";
import { LAYOUT_RULES } from "./components/layout/rules";
import { MANAGE_RULES } from "./components/manage/rules";
import { MEDIA_RULES } from "./components/media/rules";
import type { ComponentRules } from "./components/rules";

/** A Map, so spec-controlled names like `constructor` never hit Object.prototype. */
const RULES: ReadonlyMap<string, ComponentRules> = new Map(
  [LAYOUT_RULES, DATA_RULES, INPUTS_RULES, MEDIA_RULES, MANAGE_RULES].flatMap((rules) =>
    Object.entries(rules),
  ),
);

/** What `name` does beyond its catalog params; undefined for a component that does nothing more. */
export function rulesOf(name: string): ComponentRules | undefined {
  return RULES.get(name);
}
