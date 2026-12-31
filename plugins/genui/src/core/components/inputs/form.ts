// What a Form answers: a `Label: answer` line per field, which the answer
// sheet (app/reply/answerSheet.ts) puts in the user's message as they fill it in.
import { componentSpec } from "../../catalog";
import { fieldErrors } from "../../language/checks";
import { isBinding } from "../../kit/fields";
import { walkNodes, type ComponentNode, type UiNode, type Value } from "../../language/types";

const NUMBER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

/** A field value as message text; "" when empty. */
function answer(value: Value): string {
  if (value === null) return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return Number.isFinite(value) ? NUMBER.format(value) : "";
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value))
    return value
      .map(answer)
      .filter((item) => item !== "")
      .join(", ");
  return JSON.stringify(value);
}

/** The values a multi-select offers: Checklist scalars, or OptionCards `{value}` (its title when it has none). */
function optionValues(options: Value | undefined): Value[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((option): Value[] => {
    if (option === null) return [];
    if (typeof option !== "object") return [option];
    if (Array.isArray(option) || "kind" in option) return [];
    const record: Readonly<Record<string, Value>> = option;
    const value = record.value;
    if (value !== undefined && value !== null && typeof value !== "object") return [value];
    return typeof record.title === "string" && record.title.trim() !== "" ? [record.title] : [];
  });
}

/**
 * A multi-select's answer: what was picked, in option order, and what was
 * not, so the agent learns both: `CSV, JSON (not: XLSX, PDF)`; nothing
 * picked says so with the options; everything picked says `(all)`.
 */
function picks(picked: readonly Value[], options: readonly Value[]): string {
  const shown = (values: readonly Value[]) =>
    values
      .map(answer)
      .filter((item) => item !== "")
      .join(", ");
  if (options.length === 0) return shown(picked);
  const chosen = [
    ...options.filter((option) => picked.includes(option)),
    ...picked.filter((value) => !options.includes(value)),
  ];
  const left = options.filter((option) => !picked.includes(option));
  if (chosen.length === 0) return `none (options: ${shown(options)})`;
  if (left.length === 0) return `${shown(chosen)} (all)`;
  return `${shown(chosen)} (not: ${shown(left)})`;
}

/** A field of a Form: the state it binds, how its line reads, and any active validation errors. */
export interface FormField {
  readonly name: string;
  /** The user types into it (Input, TextArea, ListEditor, DateInput). */
  readonly typed: boolean;
  readonly line: string;
  /** Failing declarative validation messages for this field; empty when valid or unchecked. */
  readonly errors: readonly string[];
}

/** A Form's fields in document order, each with its answer line; `children` are the Form's. */
export function formFields(children: readonly UiNode[]): FormField[] {
  const fields: FormField[] = [];
  walkNodes(children, (node) => {
    const fieldKind = componentSpec(node.type)?.formField;
    const props: Readonly<Record<string, Value>> = node.props;
    const binding = props.value;
    if (fieldKind === undefined || !isBinding(binding)) return;
    const label = typeof props.label === "string" ? props.label.trim() : "";
    // An unrated Rating holds 0: no answer, not a zero.
    const given = node.type === "Rating" && binding.value === 0 ? null : binding.value;
    // A list state with options to pick from is a multi-select (Checklist, OptionCards).
    const multi =
      Array.isArray(given) && (node.type === "Checklist" || node.type === "OptionCards");
    const text = multi ? picks(given, optionValues(props.options)) : answer(given);
    const name = label || binding.name;
    // A label that is a question or ends in a colon already reads as a prompt.
    const line = `${name}${/[?:]$/.test(name) ? "" : ":"} ${text || "—"}`;
    fields.push({
      name: binding.name,
      typed: fieldKind === "typed",
      line,
      errors: fieldErrors(node),
    });
    return false;
  });
  return fields;
}

/**
 * A Form's answer: `label: value` per field inside it (label, else state
 * name; lists joined; a multi-select's picks and the rest; Yes/No; empty "—").
 */
export function formMessage(form: ComponentNode<"Form">): string {
  return formFields(form.props.children)
    .map((field) => field.line)
    .join("\n");
}
