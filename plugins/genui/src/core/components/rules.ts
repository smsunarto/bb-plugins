// What a component does beyond its catalog params, declared per group in
// components/<group>/rules.ts. The language runs these where it would
// otherwise have to know a component by name.
import type { LoadedData } from "../language/data";
import type { CatalogCall, Rewriting, Slip } from "../language/slips";
import type { CallExpr } from "../language/ast";
import type { Value } from "../language/types";

/** A component's evaluated props, before its reader narrows them. */
export type Props = Readonly<Record<string, Value>>;

/** One value a reader can give a bound state, and how they get there. */
export type ProbeEntry = readonly [state: string, value: Value, describe: string];

export type ProbeHandler = (input: {
  readonly props: Props;
  /** What the bound state holds now. */
  readonly current: Value;
  /** The bound state as written, `$name`. */
  readonly $: string;
  /** A probe of the bound state, described as `setting $name to …` unless said otherwise. */
  readonly to: (value: Value, describe?: string) => ProbeEntry;
}) => readonly ProbeEntry[];

export interface ComponentRules {
  /** Rewrites a call that names this component but means another. */
  readonly recast?: (expr: CallExpr, to: Rewriting) => void;
  /** Rewrites arguments given another way, before language/slips.ts looks at them. */
  readonly slip?: Slip;
  /** Why the evaluated props can't be shown, which makes the component an Error; null when they can. */
  readonly refuses?: (props: Props) => string | null;
  /** The props the evaluator adds to the catalog's (AddedProps in language/types.ts). */
  readonly adds?: (props: Props, data: ReadonlyMap<string, LoadedData>) => Props;
  /** The answers check_ui tries, for a component that binds a state. */
  readonly probes?: ProbeHandler;
}

export type GroupRules = Readonly<Record<string, ComponentRules>>;

export type { CatalogCall, Rewriting };
