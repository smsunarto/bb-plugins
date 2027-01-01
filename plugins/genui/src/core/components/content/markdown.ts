import { isAction, listOf as list, parseUrl as webUrl } from "../../kit/fields";
import type { Value } from "../../language/types";
import {
  TONE_DOTS,
  fields,
  inline,
  link,
  lookup,
  pairs,
  paragraphs,
  remoteImage,
  table,
  type GroupText,
  type MarkdownContext,
} from "../text";
import { domainOf } from "./references-model";

function listComponentMarkdown(items: Value | undefined, ctx: MarkdownContext): string {
  return list(items)
    .flatMap((item) => {
      const row = fields(item, "title");
      const title = inline(row.title, ctx).trim();
      if (title === "") return [];
      const dot = lookup(TONE_DOTS, inline(row.tone, ctx));
      const actions: readonly (Value | undefined)[] = Array.isArray(row.action)
        ? row.action
        : [row.action];
      const url =
        actions.flatMap((action) =>
          isAction(action) && action.type === "openUrl"
            ? [webUrl(action.url, ["http:", "https:"])]
            : [],
        )[0] ?? null;
      const tail = [inline(row.detail, ctx).trim(), inline(row.value, ctx).trim()]
        .filter((part) => part !== "")
        .join(" · ");
      return [
        `- ${dot === "" ? "" : `${dot} `}${url === null ? `**${title}**` : link(title, url)}${tail === "" ? "" : ` — ${tail}`}`,
      ];
    })
    .join("\n");
}

const ENTITY_KINDS: Record<string, string> = {
  product: "Product",
  place: "Place",
  person: "Person",
  org: "Organisation",
  link: "Link",
};

/** How the group's components read as text, and what they show that has to be fetched or checked. */
export const CONTENT_TEXT: GroupText = {
  markdown: {
    Callout: (_, props, ctx) => {
      const title = inline(props.title, ctx);
      const text = inline(props.text, ctx);
      const dot = lookup(TONE_DOTS, inline(props.tone, ctx) || "info");
      const content = title === "" ? `${dot} ${text}` : paragraphs([`${dot} **${title}**`, text]);
      return content
        .split("\n")
        .map((line) => (line === "" ? ">" : `> ${line}`))
        .join("\n");
    },
    Icon: (_, props, ctx) => lookup(TONE_DOTS, inline(props.tone, ctx)),
    Metric: (_, props, ctx) => {
      const note = inline(props.note, ctx);
      return `${inline(props.label, ctx)} **${inline(props.value, ctx)}**${note === "" ? "" : ` (${note})`}`;
    },
    Badge: (_, props, ctx) =>
      `${TONE_DOTS[inline(props.tone, ctx) || "neutral"]} ${inline(props.text, ctx)}`,
    KeyValue: (_, props, ctx) => {
      const entries = pairs(props.pairs);
      if (entries.length > 3) return table(["", ""], entries, ctx);
      return entries
        .map(([key, value]) => `**${inline(key, ctx)}:** ${inline(value, ctx)}`)
        .join("  \n");
    },
    Image: (_, props, ctx) => {
      const src = inline(props.src, ctx).trim();
      const alt = inline(props.alt, ctx).trim();
      if (/^https:\/\//i.test(src)) {
        const escapes: Record<string, string> = { " ": "%20", "(": "%28", ")": "%29" };
        return `![${alt.replace(/[[\]\\]/g, "\\$&")}](${src.replace(/[ ()]/g, (c) => escapes[c]!)})`;
      }
      return `🖼 ${alt === "" ? src : `${alt} (${src})`}`;
    },
    File: (_, props, ctx) => {
      const line = inline(props.line, ctx);
      return `\`${inline(props.path, ctx)}${line === "" ? "" : `:${line}`}\``;
    },
    Entity: (_, props, ctx) => {
      const name = inline(props.name, ctx).trim();
      const kind = inline(props.kind, ctx);
      const url = webUrl(inline(props.url, ctx), ["http:", "https:"]);
      const image = remoteImage(inline(props.image, ctx), name);
      return paragraphs([
        image ?? "",
        `**${name}**${Object.hasOwn(ENTITY_KINDS, kind) ? ` · ${ENTITY_KINDS[kind]}` : ""}`,
        inline(props.note, ctx).trim(),
        pairs(props.facts)
          .map(([key, value]) => `**${inline(key, ctx)}:** ${inline(value, ctx)}`)
          .join("  \n"),
        url === null ? "" : `🔗 ${link(domainOf(url), url)}`,
      ]);
    },
    Sources: (_, props, ctx) => {
      const items = list(props.links);
      const lines = items.flatMap((item, index) => {
        const source = fields(item, "url");
        const raw = inline(source.url, ctx).trim();
        if (raw === "" && index === items.length - 1) return [];
        const marker = `${index + 1}. `;
        const url = webUrl(raw, ["https:"]);
        if (url === null) return [`${marker}${raw || "—"} _(not an https link)_`];
        const domain = domainOf(url);
        const title = inline(source.title, ctx).trim();
        const note = inline(source.note, ctx).trim();
        const about = [title === "" ? "" : domain, note].filter((part) => part !== "").join(" · ");
        return [`${marker}${link(title || domain, url)}${about === "" ? "" : ` — ${about}`}`];
      });
      return lines.length === 0 ? "" : ["Sources:", ...lines].join("\n");
    },
    List: (_, props, ctx) => listComponentMarkdown(props.items, ctx),
  },
  shows: {
    Image: { images: ({ src }) => [src] },
    Entity: { images: ({ image }) => [image] },
  },
};
