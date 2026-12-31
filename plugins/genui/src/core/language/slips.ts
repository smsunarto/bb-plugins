// Ways models write a call that have one clear reading. Each is rewritten to
// the call it means, with a warning, so the block renders and its Source panel
// shows the corrected call; anything ambiguous keeps its errors. A component's
// own slips are in its group's rules (core/rules.ts).
import type { ComponentSpec, ParamSpec } from "../components/spec";
import type { CallExpr, Expr, NamedArg } from "./ast";
import { initialFor, type Declarations } from "./declarations";
import type { DiagnosticList } from "./diagnostics";
import { fitsState, literalNumber, LITERAL_KINDS, staticKind } from "./kinds";
import { ACTION_SPECS, COMPONENT_SPECS } from "./specs";
import { didYouMean } from "./suggest";

/** A component or action call being checked. A rewrite changes `expr` and `slots` together. */
export interface CatalogCall {
  readonly expr: CallExpr;
  readonly spec: ComponentSpec;
  /** The expression given for each param, by its index. */
  readonly slots: (Expr | undefined)[];
  /** The call as the reference writes it, for the message. */
  readonly sig: string;
}

/** What a rewrite may add to the program. */
export interface Rewriting {
  readonly declared: Declarations;
  readonly diagnostics: DiagnosticList;
  /** The Cards Decision questions became (core/components/manage/questions.ts). */
  readonly questions: Set<Expr>;
}

export type Slip = (call: CatalogCall, to: Rewriting) => void;

/** The checker owns the parsed tree until it becomes the program, so a slip may correct a call in place. */
export function rewriteCall(
  expr: CallExpr,
  to: Partial<Pick<CallExpr, "name" | "args" | "named">>,
): void {
  Object.assign(expr, to);
}

/** Puts `value` where `slots[index]` was written: positionally or as a named argument. */
function replaceSlot({ expr, slots }: CatalogCall, index: number, value: Expr): void {
  const slot = slots[index];
  rewriteCall(expr, {
    args: expr.args.map((arg, at) => (at === index && arg === slot ? value : arg)),
    named: expr.named.map((arg) => (arg.value === slot ? { ...arg, value } : arg)),
  });
  slots[index] = value;
}

/** Local (bb-plugins): names agents reach for that the catalog spells another way. Never taught. */
const COMPONENT_ALIASES: ReadonlyMap<string, string> = new Map([
  ["TextInput", "Input"],
  ["TextField", "Input"],
]);

/** Local (bb-plugins): the one component or action spelled like `name` but for its case (`Textarea`). */
function uniqueCaseInsensitive(name: string): string | undefined {
  const lower = name.toLowerCase();
  const matches = [...COMPONENT_SPECS.keys(), ...ACTION_SPECS.keys()].filter(
    (candidate) => candidate.toLowerCase() === lower,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Local (bb-plugins): a name the catalog spells differently (`TextInput` for
 * `Input`, `Textarea` for `TextArea`) is renamed. The aliases stay out of the
 * catalog so no prompt teaches them.
 */
export function respell(expr: CallExpr, diagnostics: DiagnosticList): void {
  if (COMPONENT_SPECS.has(expr.name) || ACTION_SPECS.has(expr.name)) return;
  const target = COMPONENT_ALIASES.get(expr.name) ?? uniqueCaseInsensitive(expr.name);
  if (target === undefined) return;
  diagnostics.report(expr.pos, `\`${expr.name}\` is written \`${target}\``, "warning");
  rewriteCall(expr, { name: target });
}

/**
 * The options-as-first-argument slip: `Checklist(["a", "b"])` gives the
 * choices but leaves out the `$state` the picks bind to. With at most one
 * positional argument a list literal can only be the options, so the call is
 * rewritten around a fresh state (`Checklist($checklist, ["a", "b"])`).
 * Anything less unambiguous — more positional arguments, a value argument
 * that is not a list — keeps its own errors.
 */
const optionsFirst: Slip = ({ expr, spec, slots, sig }, { declared, diagnostics }) => {
  const [binding, options] = spec.params;
  if (binding?.kind !== "binding" || options?.kind !== "list" || options.optional) return;
  if (expr.args.length > 1) return;
  const [first] = slots;
  if (first !== undefined && first.type !== "list") return;
  // Local (bb-plugins): with options given by name, a positional list is the value, not the options; keep its error.
  if (first !== undefined && expr.named.some((arg) => arg.name === options.name)) return;
  const list = slots[1] ?? first;
  if (list?.type !== "list") return;
  const name = declared.freshState(expr.name, expr.pos, initialFor(binding.holds, expr.pos));
  const state: Expr = { type: "state", name, pos: expr.pos };
  // Options given by name keep their named entry, so only the state goes positional.
  rewriteCall(expr, { args: first === undefined ? [state] : [state, list] });
  slots[0] = state;
  slots[1] = list;
  diagnostics.report(
    expr.pos,
    `\`${expr.name}\` got its options without a \`$state\` to store the picks in; bound them to \`$${name}\` (write the state yourself to name it): ${sig}`,
    "warning",
  );
};

/**
 * The config-object slip: `Table({columns: […], rows: […]})` packs the
 * arguments into one JS-style props object. When every key is a param name,
 * the entries become named arguments. Only fires when the call would fail
 * otherwise — a required param missing, or the object landing on a typed
 * param it does not fit — so data-shaped objects (KeyValue's map, Json's
 * value) are never touched; any unknown key keeps the block's errors, since
 * the intent would no longer be clear.
 */
const configObject: Slip = ({ expr, spec, slots, sig }, { declared, diagnostics }) => {
  if (expr.args.length !== 1 || expr.named.length > 0) return;
  const obj = slots[0];
  if (obj?.type !== "object" || obj.entries.length === 0) return;
  const missing = spec.params.some(
    (param, index) => !param.optional && index > 0 && slots[index] === undefined,
  );
  if (!missing && !misplacedObject(spec.params[0], obj)) return;
  const named: NamedArg[] = [];
  let field: { readonly binding: string; readonly name: string; readonly entry: NamedArg } | null =
    null;
  for (const entry of obj.entries) {
    const arg: NamedArg = { name: entry.key, value: entry.value, pos: entry.pos };
    const own: ReturnType<typeof fieldName> =
      field === null ? fieldName(spec, entry, obj.entries) : null;
    if (own !== null) field = { ...own, entry: arg };
    else if (
      spec.params.some((param) => param.name === entry.key) ||
      (entry.key === "visible" && COMPONENT_SPECS.has(expr.name))
    )
      named.push(arg);
    else return;
  }
  if (field !== null) {
    // Resolved only once the whole object is known to unwrap, so an abandoned rewrite claims no state name.
    const { binding, entry } = field;
    const name = declared.fieldState(field.name, expr.name);
    named.unshift({
      name: binding,
      value: { type: "state", name, pos: entry.value.pos },
      pos: entry.pos,
    });
  }
  spec.params.forEach((param, index) => {
    slots[index] = named.findLast((arg) => arg.name === param.name)?.value;
  });
  rewriteCall(expr, { args: [], named });
  diagnostics.report(
    expr.pos,
    `\`${expr.name}\` got its arguments as one {...} object; the keys became named arguments (write them as \`name: value\` next time): ${sig}`,
    "warning",
  );
};

/** Whether an object given for `param` can only be the whole call's arguments, never its data. */
function misplacedObject(
  param: ParamSpec | undefined,
  obj: Extract<Expr, { type: "object" }>,
): boolean {
  if (param === undefined) return false;
  if (param.kind === "binding") return true;
  if (LITERAL_KINDS[param.kind] === undefined) return false;
  const allNull = obj.entries.every(
    ({ value }) => value.type === "literal" && value.value === null,
  );
  return !(param.optional && allNull);
}

/**
 * Local (bb-plugins): the binding param a config object's `name:` or `id:`
 * key stands for (`{name: "work"}` binds `$work`, as in an HTML form field),
 * with that key's text. Null when the key is something else, the component
 * binds nothing, or the object also gives the binding (`value:`) itself.
 */
function fieldName(
  spec: ComponentSpec,
  { key, value }: { readonly key: string; readonly value: Expr },
  entries: readonly { readonly key: string }[],
): { readonly binding: string; readonly name: string } | null {
  if ((key !== "name" && key !== "id") || spec.params.some((param) => param.name === key))
    return null;
  const binding = spec.params.find((param) => param.kind === "binding")?.name;
  if (binding === undefined || entries.some((other) => other.key === binding)) return null;
  const name =
    value.type === "literal" && typeof value.value === "string" ? value.value.trim() : "";
  return name === "" ? null : { binding, name };
}

/** Each `binding` param given an expression, by its index. */
function boundSlots({ spec, slots }: CatalogCall) {
  return spec.params.flatMap((param, index) => {
    const slot = slots[index];
    return param.kind === "binding" && slot !== undefined ? [{ param, index, slot }] : [];
  });
}

/**
 * Local (bb-plugins): an input given its starting value instead of a state,
 * as in `TextArea("Ring first", label: "Notes")` or `Toggle(true)`. A scalar
 * the input can hold becomes a fresh state that starts at it; one it cannot
 * hold, such as text for a Slider, keeps its error.
 */
const literalBindings: Slip = (call, { declared, diagnostics }) => {
  const { expr, spec, slots, sig } = call;
  for (const { param, index, slot } of boundSlots(call)) {
    // Scalars only: a list could as well be the options (`Checklist(["a"], …)`), which stays an error.
    if (slot.type !== "literal" || slot.value === null) continue;
    const kind = staticKind(slot);
    if (kind === undefined || !fitsState(param.holds, kind)) continue;
    if (!isStartingValue(spec, slots, slot)) continue;
    const name = declared.freshState(expr.name, slot.pos, slot);
    replaceSlot(call, index, { type: "state", name, pos: slot.pos });
    diagnostics.report(
      slot.pos,
      `\`${expr.name}\` ${param.name} must be a \`$state\`; declared \`$${name} = ${formatInitial(slot)}\` for you to start from that value: ${sig}`,
      "warning",
    );
  }
};

/**
 * Local (bb-plugins): whether a literal in an input's value slot reads as
 * its starting value rather than a misplaced argument. A pick must be one
 * of the options given (`Choice("Plan", ["Basic", "Pro"])` is not), and
 * other text without a `label:` is more likely the label (`Input("Email")`).
 */
export function isStartingValue(
  spec: ComponentSpec,
  slots: readonly (Expr | undefined)[],
  slot: Expr,
): boolean {
  if (slot.type !== "literal") return false;
  const optionsIndex = spec.params.findIndex(
    (param) => param.name === "options" || param.name === "colors",
  );
  if (optionsIndex < 0) {
    const labelIndex = spec.params.findIndex((param) => param.name === "label");
    return typeof slot.value !== "string" || labelIndex < 0 || slots[labelIndex] !== undefined;
  }
  const options = slots[optionsIndex];
  if (options?.type !== "list") return false;
  return options.items.some((item) => {
    const value =
      item.type === "object" ? item.entries.find((entry) => entry.key === "value")?.value : item;
    return value?.type === "literal" && value.value === slot.value;
  });
}

/**
 * An input bound to a state that is never declared: `Input($addr, …)` with
 * no `$addr = …` anywhere, or the bare `Input(addr, …)` spelling. The model
 * clearly means a state with that name, so declare it with the kind's
 * neutral initial and say so — the input works instead of the block dying.
 * A name already taken by a named value keeps its own error (that one is a
 * genuine mixup between `$state` and `name = value`).
 */
const undeclaredBindings: Slip = (call, { declared, diagnostics }) => {
  const { expr, spec, slots, sig } = call;
  for (const { param, index, slot } of boundSlots(call)) {
    if (slot.type !== "state" && slot.type !== "ident") continue;
    const { name, pos } = slot;
    if (declared.states.has(name) || declared.named.has(name)) continue;
    const min =
      param.holds === "number"
        ? slots[spec.params.findIndex((other) => other.name === "min")]
        : undefined;
    const value =
      min === undefined || literalNumber(min) === undefined
        ? initialFor(param.holds, pos)
        : { ...min, pos };
    // A name close to a declared one may be a typo for it: the block still renders, and the warning says so.
    const typo = didYouMean(name, declared.states.keys(), (candidate) => `$${candidate}`);
    declared.addState({ name, value, pos });
    if (slot.type === "ident") replaceSlot(call, index, { type: "state", name, pos });
    diagnostics.report(
      pos,
      `\`${expr.name}\` binds \`$${name}\`, which is never declared; declared \`$${name} = ${formatInitial(value)}\` for you (declare states yourself at the top to keep control).${typo} ${sig}`,
      "warning",
    );
  }
};

/** The source text of a synthesized state's initial, as shown in diagnostics. */
function formatInitial(value: Expr): string {
  if (value.type === "list") return "[]";
  if (value.type === "literal") return JSON.stringify(value.value) ?? "null";
  if (value.type === "unary") return String(literalNumber(value));
  return "…";
}

/** One check given alone (`checks: "required"` or `checks: {type: ...}`) becomes a list of it. */
const singleCheck: Slip = (call, { diagnostics }) => {
  const index = call.spec.params.findIndex((param) => param.name === "checks");
  const slot = call.slots[index];
  if (slot === undefined) return;
  if (slot.type !== "object" && !(slot.type === "literal" && typeof slot.value === "string"))
    return;
  replaceSlot(call, index, { type: "list", items: [slot], pos: slot.pos });
  diagnostics.report(
    slot.pos,
    `\`${call.expr.name}\` checks expects a list; wrapped it as \`[...]\``,
    "warning",
  );
};

/** The slips any component can have, in the order they are tried. */
export const SLIPS: readonly Slip[] = [
  optionsFirst,
  configObject,
  literalBindings,
  undeclaredBindings,
  singleCheck,
];
