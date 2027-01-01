import type { Expr } from "../../language/ast";
import { rewriteCall, type Slip } from "../../language/slips";
import type { GroupRules } from "../rules";

/**
 * Tabs as tab cards: `Tabs([{title: "…", children: […]}, …])` — the model
 * wraps each tab in an object instead of the parallel `labels` and
 * `children` lists the component takes. When every item is exactly a title
 * plus a list of children, the call is split into those two lists as a
 * warning; anything else — extra keys, non-object items, a second argument —
 * keeps its errors, since the layout would then be a guess.
 */
const tabCards: Slip = ({ expr, slots, sig }, { diagnostics }) => {
  const [cards] = expr.args;
  if (cards?.type !== "list" || expr.args.length !== 1 || expr.named.length > 0) return;
  const titles: Expr[] = [];
  const panels: Expr[] = [];
  for (const card of cards.items) {
    if (card.type !== "object" || card.entries.length !== 2) return;
    const title = card.entries.find(
      ({ key, value }) =>
        (key === "title" || key === "label") &&
        (value.type === "literal" || value.type === "template"),
    );
    const children = card.entries.find(
      ({ key, value }) => key === "children" && value.type === "list",
    );
    if (title === undefined || children === undefined) return;
    titles.push(title.value);
    panels.push(children.value);
  }
  const args: Expr[] = [titles, panels].map((items) => ({ type: "list", items, pos: cards.pos }));
  [slots[0], slots[1]] = args;
  rewriteCall(expr, { args });
  diagnostics.report(
    expr.pos,
    `\`Tabs\` got its tabs as one list of {title, children}; split them into parallel labels and children: ${sig}`,
    "warning",
  );
};

export const LAYOUT_RULES: GroupRules = {
  Tabs: { slip: tabCards },
};
