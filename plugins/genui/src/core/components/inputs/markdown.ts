import { isBinding, isFiniteNumber as finite, listOf as list } from "../../kit/fields";
import type { ComponentNode, UiNode, Value } from "../../language/types";
import {
  buttonLabel,
  field,
  fields,
  inline,
  labelled,
  labelledLines,
  paragraphs,
  table,
  type GroupText,
  type MarkdownContext,
} from "../text";
import { cardOptions, followUpPrompts, sameColor, tableColumns } from "./choose-logic";

function choiceSelectMarkdown(
  node: UiNode,
  props: Readonly<Record<string, Value>>,
  ctx: MarkdownContext,
): string {
  const { label, value } = field(node, ctx);
  return labelled(
    label,
    `${inline(value, ctx) || "—"} (${list(props.options)
      .map((o) => inline(o, ctx))
      .join(", ")})`,
  );
}

/** How the group's components read as text, and what they show that has to be fetched or checked. */
export const INPUTS_TEXT: GroupText = {
  markdown: {
    Slider: (node, props, ctx) => {
      const { label, value } = field(node, ctx);
      return labelled(
        label,
        `${inline(value, ctx) || "—"} (${inline(props.min, ctx)}–${inline(props.max, ctx)})`,
      );
    },
    Toggle: (node, _, ctx) => {
      const { label, value } = field(node, ctx);
      return labelled(label, value === true ? "on" : "off");
    },
    Choice: choiceSelectMarkdown,
    Select: choiceSelectMarkdown,
    Radio: (node, props, ctx) => {
      const { label, value } = field(node, ctx);
      const options = list(props.options).map((item) => {
        const option = fields(item, "value");
        const picked = value !== null && option.value === value;
        const detail = inline(option.detail, ctx);
        return `- ${picked ? "◉" : "○"} ${inline(option.label ?? option.value, ctx)}${detail === "" ? "" : ` — ${detail}`}`;
      });
      return labelledLines(label, options);
    },
    Checklist: (node, props, ctx) => {
      const { label, value } = field(node, ctx);
      const picked = list(value);
      const items = list(props.options).map(
        (option) => `- [${picked.includes(option) ? "x" : " "}] ${inline(option, ctx)}`,
      );
      return [label === "" ? "" : `${label}:`, ...items].filter((line) => line !== "").join("\n");
    },
    ListEditor: (node, _, ctx) => {
      const { label, value } = field(node, ctx);
      return labelledLines(
        label,
        list(value).map((item) => `- ${inline(item, ctx)}`),
      );
    },
    Rating: (node, props, ctx) => {
      const { label, value } = field(node, ctx);
      const max = finite(props.max) ? Math.min(10, Math.max(1, Math.round(props.max))) : 5;
      const stars = finite(value) ? Math.min(max, Math.max(0, Math.round(value))) : 0;
      return labelled(label, `${"★".repeat(stars)}${"☆".repeat(max - stars)} (${stars}/${max})`);
    },
    Button: (node, _, ctx) => `Options: ${buttonLabel(node as ComponentNode<"Button">, ctx)}`,
    OptionCards: (node, props, ctx) => {
      const { label, value } = field(node, ctx);
      const multiple = Array.isArray(value);
      const options = cardOptions(list(props.options)).map((option) => {
        const picked = multiple ? list(value).includes(option.value) : option.value === value;
        const marker = multiple ? `[${picked ? "x" : " "}]` : picked ? "◉" : "○";
        return `- ${marker} ${option.title}${option.detail === null ? "" : ` — ${option.detail}`}`;
      });
      return labelledLines(label, options);
    },
    Swatches: (node, props, ctx) => {
      const bound = isBinding(props.value);
      const { label, value } = field(node, ctx);
      const colors = list(props.colors).flatMap((item) => {
        const color = fields(item, "value");
        const css = inline(color.value, ctx).trim();
        if (css === "") return [];
        const name = inline(color.name, ctx).trim();
        const marker = !bound ? "" : sameColor(value, css) ? "◉ " : "○ ";
        return [`- ${marker}${name === "" ? "" : `${name} `}\`${css}\``];
      });
      return labelledLines(label, colors);
    },
    EditableTable: (node, props, ctx) => {
      const { label, value } = field(node, ctx);
      const columns = tableColumns(props.columns, []);
      const rows = list(value).map((item) => {
        const row = fields(item, "");
        return columns.map(({ key }) => {
          const cellVal = Object.hasOwn(row, key) ? row[key] : null;
          return typeof cellVal === "boolean" ? (cellVal ? "✓" : "✗") : cellVal;
        });
      });
      return paragraphs([
        label === "" ? "" : `${label}:`,
        rows.length === 0
          ? "—"
          : table(
              columns.map((c) => c.label),
              rows,
              ctx,
            ),
      ]);
    },
    FollowUps: (_, props) => {
      const prompts = followUpPrompts(props.prompts);
      return prompts.length === 0
        ? ""
        : ["Follow-ups:", ...prompts.map((prompt) => `- ${prompt}`)].join("\n");
    },
  },
  shows: {
    OptionCards: {
      images: ({ options }) => list(options).map((item) => fields(item, "value").image),
    },
  },
};
