// Local (bb-plugins): a question written as a Decision: read as a Radio in its
// own Form, which a Form around it takes over as one of its fields.
import { isNode, isPlainObject } from "../../kit/fields";
import type { CallExpr, Expr } from "../../language/ast";
import { initialFor } from "../../language/declarations";
import type { Pos } from "../../language/diagnostics";
import { isText } from "../../language/kinds";
import { rewriteCall, type Rewriting } from "../../language/slips";
import type { UiNode, Value } from "../../language/types";

const OPTION_VALUE_KEYS: ReadonlySet<string> = new Set(["label", "title", "name", "value"]);
const OPTION_DETAIL_KEYS: ReadonlySet<string> = new Set(["description", "detail"]);

/**
 * Local (bb-plugins): an option of a question written for Decision, as a
 * Radio option: text as is, `{label, description}` as `{value, detail}`.
 * Undefined for anything else (scores, pros, a computed item).
 */
function radioOption(item: Expr): Expr | undefined {
  if (isText(item)) return item;
  if (item.type !== "object") return undefined;
  if (
    !item.entries.every(
      (entry) => OPTION_VALUE_KEYS.has(entry.key) || OPTION_DETAIL_KEYS.has(entry.key),
    )
  )
    return undefined;
  const values = item.entries.filter((entry) => OPTION_VALUE_KEYS.has(entry.key));
  const details = item.entries.filter((entry) => OPTION_DETAIL_KEYS.has(entry.key));
  const [value] = values;
  const [detail] = details;
  if (value === undefined || values.length > 1 || !isText(value.value)) return undefined;
  if (detail !== undefined && (details.length > 1 || !isText(detail.value))) return undefined;
  const entries: { key: string; value: Expr; pos: Pos }[] = [
    { key: "value", value: value.value, pos: value.pos },
  ];
  if (detail !== undefined) entries.push({ key: "detail", value: detail.value, pos: detail.pos });
  return { type: "object", entries, pos: item.pos };
}

/**
 * Local (bb-plugins): `Decision("Question?", [{label, description}, …])`
 * or `Decision({question, options})`: a question, not the options-against-
 * criteria table `Decision(options, criteria)` draws. With no criteria
 * and every option a text or a {label, description} object, the call
 * becomes `Card(null, [Form([Radio($decision, [{value, detail}, …],
 * label: question)])])`, so the pick reaches the user's message
 * as "Question? answer"; a Form it is inside takes the Radio as its own
 * field when it evaluates. Anything else keeps its errors.
 */
export function decisionQuestion(
  expr: CallExpr,
  { declared, diagnostics, questions }: Rewriting,
): void {
  if (expr.named.length > 0) return;
  let question: Expr | undefined;
  let options: Expr | undefined;
  const [first, second] = expr.args;
  if (expr.args.length === 2 && isText(first)) {
    question = first;
    options = second;
  } else if (expr.args.length === 1 && first.type === "object") {
    if (!first.entries.every((entry) => entry.key === "question" || entry.key === "options"))
      return;
    question = first.entries.find((entry) => entry.key === "question")?.value;
    options = first.entries.find((entry) => entry.key === "options")?.value;
  }
  if (
    question === undefined ||
    !isText(question) ||
    options?.type !== "list" ||
    options.items.length === 0
  )
    return;
  const items: Expr[] = [];
  for (const item of options.items) {
    const option = radioOption(item);
    if (option === undefined) return;
    items.push(option);
  }
  const name = declared.freshState("Decision", expr.pos, initialFor("scalar", expr.pos));
  const radio: Expr = {
    type: "call",
    name: "Radio",
    args: [
      { type: "state", name, pos: question.pos },
      { type: "list", items, pos: options.pos },
    ],
    named: [{ name: "label", value: question, pos: question.pos }],
    pos: question.pos,
  };
  // Card, Form and Radio each keep a distinct position, so their node keys differ.
  const form: Expr = {
    type: "call",
    name: "Form",
    args: [{ type: "list", items: [radio], pos: options.pos }],
    named: [],
    pos: options.pos,
  };
  rewriteCall(expr, {
    name: "Card",
    args: [
      { type: "literal", value: null, pos: expr.pos },
      { type: "list", items: [form], pos: options.pos },
    ],
  });
  questions.add(expr);
  diagnostics.report(
    expr.pos,
    `\`Decision\` scores options against criteria; with none it is a question, so it became a Radio bound to \`$${name}\`. Write a question as \`Radio($pick, [{value, detail}], label: "Question?")\` in a Form`,
    "warning",
  );
}

/**
 * The questions of one evaluation. `made` hears of every node; `asFields`
 * gives a Form its children with each question's Card, at any depth, replaced
 * by that question's own fields, so the Form asks it once and sends the answer
 * once. Only nodes that reach a question are walked, each once, so data shared
 * between nodes stays shared.
 */
export class Questions {
  /** Nodes made from a question's Card. */
  private readonly cards = new WeakSet<UiNode>();
  /** Nodes whose props reach a question's Card outside a Form. */
  private readonly holders = new WeakSet<UiNode>();
  private readonly reached = new WeakMap<object, boolean>();
  private readonly liftedNodes = new WeakMap<UiNode, readonly UiNode[]>();
  private readonly liftedValues = new WeakMap<object, Value>();

  constructor(private readonly calls: ReadonlySet<Expr>) {}

  made(call: CallExpr, node: UiNode): void {
    if (this.calls.has(call)) this.cards.add(node);
    else if (node.type !== "Form" && Object.values(node.props).some((value) => this.reaches(value)))
      this.holders.add(node);
  }

  asFields(value: Value): Value {
    if (!this.reaches(value)) return value;
    if (isNode(value)) return this.lift(value)[0] ?? value;
    if (!Array.isArray(value) && !isPlainObject(value)) return value;
    const known = this.liftedValues.get(value);
    if (known !== undefined) return known;
    // Arrays keep their nesting; a question in one is spread into its fields.
    const lifted: Value = Array.isArray(value)
      ? value.flatMap((item): Value[] =>
          isNode(item) ? [...this.lift(item)] : [this.asFields(item)],
        )
      : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.asFields(item)]));
    this.liftedValues.set(value, lifted);
    return lifted;
  }

  /** Whether `value` holds a question's Card, or a node that does, without looking inside nodes. */
  private reaches(value: Value): boolean {
    if (isNode(value)) return this.cards.has(value) || this.holders.has(value);
    if (!Array.isArray(value) && !isPlainObject(value)) return false;
    const known = this.reached.get(value);
    if (known !== undefined) return known;
    const found = (Array.isArray(value) ? value : Object.values(value)).some((item) =>
      this.reaches(item),
    );
    this.reached.set(value, found);
    return found;
  }

  private lift(node: UiNode): readonly UiNode[] {
    if (this.cards.has(node)) {
      const form = (node.props as { children?: readonly UiNode[] }).children?.[0];
      return form?.type === "Form" ? form.props.children : [node];
    }
    if (!this.holders.has(node)) return [node];
    const known = this.liftedNodes.get(node);
    if (known !== undefined) return known;
    const props = Object.fromEntries(
      Object.entries(node.props as Record<string, Value>).map(([name, value]) => [
        name,
        this.asFields(value),
      ]),
    );
    const result = [{ ...node, props } as UiNode];
    this.liftedNodes.set(node, result);
    return result;
  }
}
