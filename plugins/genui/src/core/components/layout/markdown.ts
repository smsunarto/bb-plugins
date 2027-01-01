import { listOf as list } from "../../kit/fields";
import { block, blocks, children, inline, paragraphs, type GroupText } from "../text";

/** How the group's components read as text. */
export const LAYOUT_TEXT: GroupText = {
  markdown: {
    Card: (_, props, ctx) => {
      const title = inline(props.title, ctx);
      return paragraphs([
        title === "" ? "" : `**${title}**`,
        ...blocks(children(props.children), false, ctx),
      ]);
    },
    Details: (_, props, ctx) =>
      paragraphs([
        `**${inline(props.title, ctx)}**`,
        ...blocks(children(props.children), false, ctx),
      ]),
    Row: (_, props, ctx) => paragraphs(blocks(children(props.children), true, ctx)),
    Tabs: (_, props, ctx) => {
      const labels = list(props.labels);
      return paragraphs(
        children(props.children).map((child, index) => {
          const label = inline(labels[index], ctx);
          return paragraphs([label === "" ? "" : `**${label}**`, block(child, ctx)]);
        }),
      );
    },
  },
};
