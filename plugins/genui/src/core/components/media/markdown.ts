import { listOf as list, parseUrl as webUrl } from "../../kit/fields";
import type { Value } from "../../language/types";
import {
  fields,
  inline,
  link,
  paragraphs,
  remoteImage,
  type GroupText,
  type MarkdownContext,
  type SearchedImage,
} from "../text";
import { groupByDay, readPlaces } from "./map";
import { readVideoReview } from "./video-review";

/** A found photo as markdown, and its credit line; null when it can't be shown (no https image or source page). */
function creditedPhoto(
  found: SearchedImage | null | undefined,
  alt: string,
): { readonly image: string; readonly credit: string } | null {
  const image = found ? remoteImage(found.url, alt) : null;
  const source = found ? webUrl(found.sourceUrl, ["https:"]) : null;
  if (!found || image === null || source === null) return null;
  const credit = `${found.creator}, ${found.license}`.replace(/[*_`[\]\\]/g, "\\$&");
  return { image, credit: `_Photo: ${credit}, ${link("Wikimedia Commons", source)}_` };
}

/**
 * A searched photo, then its caption and credit on lines of their own (two
 * trailing spaces break the line). Without a result (none found, lookups off,
 * plain toMarkdown) it is named instead.
 */
function searchedImage(query: string, alt: string, caption: string, ctx: MarkdownContext): string {
  const photo = creditedPhoto(ctx.images.get(query), alt);
  if (photo === null) return `🖼 ${caption || alt}`;
  return [photo.image, caption, photo.credit].filter((line) => line !== "").join("  \n");
}

/** One Gallery item: a path, an https URL, or `{src|query, caption?}`. */
function galleryImage(item: Value, ctx: MarkdownContext): string {
  const image = fields(item, "src");
  const caption = inline(image.caption, ctx).trim();
  const src = inline(image.src, ctx).trim();
  const query = inline(image.query, ctx).trim();
  const alt = inline(image.alt, ctx).trim() || caption || query;
  if (src === "") return query === "" ? "" : searchedImage(query, alt, caption, ctx);
  const remote = remoteImage(src, alt);
  if (remote === null) return `🖼 ${caption === "" ? src : `${caption} (${src})`}`;
  return caption === "" ? remote : `${remote}  \n${caption}`;
}

/**
 * A Map as a numbered list, each place linked on OpenStreetMap (its pin, or a
 * search for its name), under a heading per day when places have days, with
 * the place's Wikipedia photo and its credit when one was found. Numbered and
 * joined in the order the map numbers them (groupByDay).
 */
function placeList(items: readonly Value[], route: boolean, ctx: MarkdownContext): string {
  const places = readPlaces(items);
  let number = 0;
  return paragraphs(
    groupByDay(places).map(({ label, places: indexes }) => {
      const day = indexes.flatMap((index) => places[index] ?? []);
      const lines = day.map(({ name, note, given, wiki }) => {
        number += 1;
        const url =
          given === null
            ? new URL(`https://www.openstreetmap.org/search?query=${encodeURIComponent(name)}`)
            : new URL(
                `https://www.openstreetmap.org/?mlat=${given.lat}&mlon=${given.lng}#map=15/${given.lat}/${given.lng}`,
              );
        const marker = `${number}. `;
        const head = `${marker}**${name}**${note === null ? "" : ` — ${note}`} · ${link("OpenStreetMap", url)}`;
        const photo = wiki === null ? null : creditedPhoto(ctx.photos.get(wiki), name);
        // Hard breaks keep the photo and its credit inside the list item, under its text.
        const indent = " ".repeat(marker.length);
        return photo === null
          ? head
          : `${head}  \n${indent}${photo.image}  \n${indent}${photo.credit}`;
      });
      const order =
        route && day.length > 1 ? `Route: ${day.map((place) => place.name).join(" → ")}` : "";
      const heading = [label === null ? "" : `**${label}**`, order]
        .filter((part) => part !== "")
        .join(" · ");
      return paragraphs([heading, lines.join("\n")]);
    }),
  );
}

/** How the group's components read as text, and what they show that has to be fetched or checked. */
export const MEDIA_TEXT: GroupText = {
  markdown: {
    ImageSearch: (_, props, ctx) => {
      const query = inline(props.query, ctx).trim();
      return searchedImage(query, inline(props.alt, ctx).trim() || query, "", ctx);
    },
    Video: (_, props, ctx) =>
      `Video: ${inline(props.caption, ctx).trim() || inline(props.src, ctx)} (${inline(props.src, ctx)}). Open in BB to play.`,
    VideoReview: (_, props) => {
      const review = readVideoReview(props.scenes, props.mode);
      if (!review.ok) return review.error;
      return paragraphs([
        "**Video review** · Open in BB to compare.",
        ...review.scenes.map((scene) => {
          const sources = scene.before
            ? `Before: \`${scene.before}\` · After: \`${scene.after}\``
            : `\`${scene.after}\``;
          const cues = scene.markers.map((m) => `${m.label} (frame ${m.frame})`).join(" · ");
          return [`**${scene.name}** · ${scene.fps} fps`, sources, cues]
            .filter(Boolean)
            .join("  \n");
        }),
      ]);
    },
    Gallery: (_, props, ctx) =>
      paragraphs(list(props.images).map((item) => galleryImage(item, ctx))),
    Map: (_, props, ctx) => placeList(list(props.places), props.route === true, ctx),
    Hotspots: (_, props, ctx) => {
      const src = inline(props.image, ctx).trim();
      const points = list(props.points).flatMap((item, index) => {
        const point = fields(item, "title");
        const title = inline(point.title, ctx).trim() || `Point ${index + 1}`;
        const body = inline(point.text, ctx).trim();
        const marker = `${index + 1}. `;
        const text = body.replace(/\n(?=[^\n])/g, `\n${" ".repeat(marker.length)}`);
        return [`${marker}**${title}**${body === "" ? "" : ` — ${text}`}`];
      });
      return paragraphs([
        remoteImage(src, "") ?? (src === "" ? "" : `🖼 ${src}`),
        points.join("\n"),
      ]);
    },
  },
  shows: {
    ImageSearch: { searches: ({ query }) => [inline(query)] },
    Video: { images: ({ poster }) => [poster], videos: ({ src }) => [String(src).trim()] },
    VideoReview: {
      videos: ({ scenes, mode }) => {
        const review = readVideoReview(scenes, mode);
        return review.ok
          ? review.scenes.flatMap(({ before, after }) => (before ? [before, after] : [after]))
          : [];
      },
    },
    Gallery: {
      images: ({ images }) => list(images).map((item) => fields(item, "src").src),
      searches: ({ images }) =>
        list(images).flatMap((item) => {
          const image = fields(item, "src");
          return inline(image.src).trim() === "" ? [inline(image.query)] : [];
        }),
    },
    Map: {
      photos: ({ places }) =>
        readPlaces(list(places)).flatMap((place) => (place?.wiki ? [place.wiki] : [])),
    },
    Hotspots: { images: ({ image }) => [image] },
  },
};
