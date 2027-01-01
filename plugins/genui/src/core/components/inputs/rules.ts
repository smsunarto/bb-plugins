import { finite, isObject, listOf as list } from "../../kit/fields";
import type { CallExpr, Expr } from "../../language/ast";
import { initialFor } from "../../language/declarations";
import { isText } from "../../language/kinds";
import { isStartingValue, rewriteCall, type Rewriting, type Slip } from "../../language/slips";
import type { Value } from "../../language/types";
import type { GroupRules, ProbeHandler } from "../rules";

/** Rating's star count when the spec gives none. */
export const RATING_MAX_DEFAULT = 5;

/**
 * Local (bb-plugins): `Form("Question?", [fields])` gives Form a title it
 * does not take; it becomes `Card("Question?", [Form([fields])])`.
 */
function titledForm(expr: CallExpr, { diagnostics }: Rewriting): void {
  const [title, fields] = expr.args;
  if (expr.args.length !== 2 || expr.named.length > 0) return;
  if (!isText(title) || fields.type !== "list") return;
  // The inner Form takes the fields list's position, so its node key differs from the Card's.
  const form: Expr = { type: "call", name: "Form", args: [fields], named: [], pos: fields.pos };
  rewriteCall(expr, {
    name: "Card",
    args: [title, { type: "list", items: [form], pos: fields.pos }],
  });
  diagnostics.report(
    expr.pos,
    '`Form` takes only its fields; put the question in a Card around it, as in `Card("Question?", [Form([...])])`. Wrapped it for you',
    "warning",
  );
}

/**
 * Local (bb-plugins): `Select("Region", ["eu", "us"])` (text that is not an
 * option) and `Select("region", "Region", ["eu", "us"])` (a field name, a
 * label, the options): the label stands where the `$state` goes. Both
 * become `Select($state, options, label: "Region")`, with the field name as
 * the state's name when given. Text that is one of the options stays its
 * starting value (literalBindings in language/slips.ts).
 */
const selectLabel: Slip = ({ expr, spec, slots, sig }, { declared, diagnostics }) => {
  if (expr.named.length > 0) return;
  const [first, second, third] = expr.args;
  let state: string;
  let label: Expr;
  let options: Expr;
  if (
    expr.args.length === 3 &&
    first.type === "literal" &&
    typeof first.value === "string" &&
    first.value.trim() !== "" &&
    isText(second) &&
    third.type === "list"
  ) {
    state = declared.fieldState(first.value.trim(), expr.name);
    if (!declared.states.has(state))
      declared.addState({ name: state, value: initialFor("scalar", first.pos), pos: first.pos });
    label = second;
    options = third;
  } else if (
    expr.args.length === 2 &&
    isText(first) &&
    second.type === "list" &&
    !isStartingValue(spec, slots, first)
  ) {
    state = declared.freshState(expr.name, first.pos, initialFor("scalar", first.pos));
    label = first;
    options = second;
  } else {
    return;
  }
  const binding: Expr = { type: "state", name: state, pos: first.pos };
  slots.splice(0, 3, binding, options, label);
  rewriteCall(expr, {
    args: [binding, options],
    named: [{ name: "label", value: label, pos: label.pos }],
  });
  diagnostics.report(
    expr.pos,
    `\`Select\` got its label where its \`$state\` goes; bound the pick to \`$${state}\` and made the text its label: ${sig}`,
    "warning",
  );
};

/** An option is its own value, or an object's `value`. */
function optionValue(option: Value): Value {
  return isObject(option) && "value" in option
    ? ((option.value as Value | undefined) ?? null)
    : option;
}

const pickEach =
  (options: "options" | "colors"): ProbeHandler =>
  ({ props, $, to }) =>
    list(props[options])
      .map(optionValue)
      .map((value) => to(value, `picking ${show(value)} for ${$}`));

const removeRows: ProbeHandler = ({ $, to }) => [to([], `removing every row of ${$}`)];

/** A probe's value as its description quotes it. */
export function show(value: Value): string {
  const text = JSON.stringify(value) ?? "null";
  return text.length > 40 ? `${text.slice(0, 37)}...` : text;
}

export const INPUTS_RULES: GroupRules = {
  Form: { recast: titledForm },
  Slider: {
    probes: ({ props, to }) => {
      const min = finite(props.min) ?? 0;
      return [to(min), to(Math.max(min, finite(props.max) ?? 100))];
    },
  },
  Stepper: {
    probes: ({ props, to }) =>
      [finite(props.min), finite(props.max)].filter((end) => end !== null).map((end) => to(end)),
  },
  Rating: {
    probes: ({ props, to }) => [
      to(0),
      to(Math.max(1, Math.round(finite(props.max) ?? RATING_MAX_DEFAULT))),
    ],
  },
  Toggle: { probes: ({ current, to }) => [to(current !== true)] },
  Choice: { probes: pickEach("options") },
  Radio: { probes: pickEach("options") },
  Select: { slip: selectLabel, probes: pickEach("options") },
  Swatches: { probes: pickEach("colors") },
  OptionCards: {
    probes: (input) => {
      const { props, current, $, to } = input;
      if (!Array.isArray(current)) return pickEach("options")(input);
      const values = list(props.options).map(optionValue);
      return [to([], `clearing ${$}`), to(values, `picking every option for ${$}`)];
    },
  },
  Checklist: {
    probes: ({ props, $, to }) => [
      to([], `clearing ${$}`),
      to(list(props.options).map(optionValue), `checking every option for ${$}`),
    ],
  },
  ListEditor: { probes: removeRows },
  EditableTable: { probes: removeRows },
};
