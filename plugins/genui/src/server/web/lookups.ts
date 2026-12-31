// Everything the plugin fetches from the web, behind the one `webLookups`
// setting: photo search (Wikimedia Commons), Wikipedia lead photos, place
// names to coordinates (Photon), map tiles (OpenStreetMap) and the https
// images a UI shows. All of it runs here, in the BB server, rather than in
// the page: the setting is a real switch, model-written URLs can't make the
// user's browser call hosts on their own network, nothing depends on the
// page's CSP, and one cache serves every client. A lookup that fails answers
// a WebFailure; none of these effects fail.
import { Clock, Context, Effect, Layer, Schema, Semaphore } from "effect";
import type { z } from "zod";
import {
  foundImageSchema,
  locatedSchema,
  MAX_TILE_ZOOM,
  wikiPhotoSchema,
  type FoundImage,
  type Located,
  type WebFailure,
  type WebImage,
  type WebPhoto,
  type WebPlace,
  type WebSearch,
  type WikiPhoto,
} from "../../contract/web";
import { messageOf } from "../bb";
import { Database } from "../database";
import { Settings } from "../settings";
import { SharedWork } from "../shared";
import { WebCache, type CacheEntry } from "./cache";
import { findWikiPhoto, legacyOriginal, pickImage, searchUrl } from "./commons";
import { geocodeUrl, pickLocation } from "./geocode";
import { declaresImage, sniffImage } from "./image";
import { parseJson, safeGet, type GetOptions } from "./net";

export const MAX_REMOTE_IMAGE_BYTES = 5 * 1024 * 1024;
/** Commons originals (the Belém Tower lead photo is 18.5 MB) load on demand. */
const MAX_ORIGINAL_BYTES = 20 * 1024 * 1024;
const COMMONS_ORIGINAL =
  /^https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\/[a-f0-9]\/[a-f0-9]{2}\/[^/?]+\.(?:jpe?g|png|webp)(?:\?|$)/i;

/** Set when the reader opened the photo; anything else gets the normal inline budget. */
type ImageIntent = "viewer-original";

export function imageByteLimit(url: string, intent?: ImageIntent): number {
  return intent === "viewer-original" && COMMONS_ORIGINAL.test(url)
    ? MAX_ORIGINAL_BYTES
    : MAX_REMOTE_IMAGE_BYTES;
}

// An older version's entry may hold a field this one no longer has.
const cachedFoundImage = foundImageSchema.strip().nullable();
const cachedWikiPhoto = wikiPhotoSchema.strip().nullable();
const cachedLocated = locatedSchema.strip().nullable();

const CACHE_BYTES = 128 * 1024 * 1024;
const DAY_MS = 86_400_000;
/** OSM's tile policy: honour caching headers, or keep tiles at least 7 days. We keep 7 and revalidate. */
const TILE_TTL_MS = 7 * DAY_MS;
const IMAGE_TTL_MS = 7 * DAY_MS;
const FOUND_TTL_MS = 30 * DAY_MS;
/** Misses are retried sooner: the agent may have misspelled, or the service had a bad moment. */
const MISS_TTL_MS = DAY_MS;
/** Photon is fair-use; one request a second keeps us well inside it. */
const GEOCODE_SPACING_MS = 1_100;

const IMAGE_REQUEST = {
  accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/svg+xml;q=0.8",
  timeoutMs: 20_000,
};
const JSON_REQUEST: GetOptions = {
  accept: "application/json",
  maxBytes: 2 * 1024 * 1024,
  timeoutMs: 15_000,
  compress: true,
};
const TILE_REQUEST: GetOptions = {
  accept: "image/png",
  maxBytes: 1024 * 1024,
  timeoutMs: 15_000,
};
const NO_BODY = Buffer.alloc(0);

/** Why a lookup has nothing to show. */
class LookupFailed extends Schema.TaggedError<LookupFailed>()("LookupFailed", {
  message: Schema.String,
  /** The setting is off, so nothing was tried. */
  off: Schema.Boolean,
}) {}

const failed = (message: string) => Effect.fail(new LookupFailed({ message, off: false }));

/** The failure as the page and the agent read it. */
const failure = ({ message, off }: LookupFailed): WebFailure =>
  off ? { ok: false, off, error: message } : { ok: false, error: message };

/** Runs a lookup to its answer, worded for the caller by `answer`. */
const answered = <A, B>(lookup: Effect.Effect<A, LookupFailed>, answer: (value: A) => B) =>
  Effect.match(lookup, { onFailure: failure, onSuccess: answer });

interface ImageFile {
  readonly mime: string;
  readonly body: Buffer;
}

const dataUrl = ({ mime, body }: ImageFile): WebImage => ({
  ok: true,
  dataUrl: `data:${mime};base64,${body.toString("base64")}`,
});

function metaOf(entry: CacheEntry): Record<string, unknown> {
  const meta = parseJson(Buffer.from(entry.meta, "utf8"));
  return typeof meta === "object" && meta !== null && !Array.isArray(meta)
    ? Object.fromEntries(Object.entries(meta))
    : {};
}

/** A search or place name as a cache key: case and spacing don't make a new lookup. */
function normalize(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function isTile(z: number, x: number, y: number): boolean {
  const span = 2 ** z;
  return (
    [z, x, y].every(Number.isInteger) &&
    z >= 0 &&
    z <= MAX_TILE_ZOOM &&
    x >= 0 &&
    y >= 0 &&
    x < span &&
    y < span
  );
}

export class WebLookups extends Context.Service<
  WebLookups,
  {
    /** An https image as a data URL, through the address-checked proxy. */
    readonly image: (url: string, intent?: ImageIntent) => Effect.Effect<WebImage>;
    /** Whether an https image loads, through the same proxy and cache. */
    readonly checkImage: (url: string) => Effect.Effect<{ readonly ok: true } | WebFailure>;
    /** The best freely licensed photo for a description. */
    readonly search: (query: string) => Effect.Effect<WebSearch>;
    /** The credited lead photo of an English Wikipedia article, when it has one we can credit. */
    readonly photo: (title: string) => Effect.Effect<WebPhoto>;
    /** Coordinates for a place name, nudged toward `near`. */
    readonly geocode: (name: string, near: Located | null) => Effect.Effect<WebPlace>;
    /** One OpenStreetMap tile as a data URL. */
    readonly tile: (z: number, x: number, y: number) => Effect.Effect<WebImage>;
  }
>()("genui/server/WebLookups") {
  static readonly layer = Layer.effect(
    WebLookups,
    Effect.gen(function* () {
      const settings = yield* Settings;
      const database = yield* Database;
      const { share } = yield* SharedWork;
      const cache = new WebCache(database.open, CACHE_BYTES);
      const images = yield* Semaphore.make(4);
      const tiles = yield* Semaphore.make(2);
      const api = yield* Semaphore.make(2);

      /** Stops a lookup before it touches the cache or the network while the setting is off. */
      const enabled = settings.webLookups.pipe(
        Effect.mapError(({ message }) => new LookupFailed({ message, off: false })),
        Effect.filterOrFail(
          (on) => on,
          () =>
            new LookupFailed({
              message: "Web lookups are off in the Generative UI plugin settings",
              off: true,
            }),
        ),
      );

      // A broken cache only means fetching again, so it never fails a lookup.
      const cached = (key: string) =>
        Effect.try({ try: () => cache.get(key), catch: messageOf }).pipe(
          Effect.catch((cause) =>
            Effect.as(Effect.logWarning(`web cache read failed: ${cause}`), null),
          ),
        );
      const store = (write: () => void) =>
        Effect.try({ try: write, catch: messageOf }).pipe(
          Effect.catch((cause) => Effect.logWarning(`web cache write failed: ${cause}`)),
        );

      /** One GET. safeGet answers every failure as a value. */
      const fetchFrom = (url: string, options: GetOptions) =>
        Effect.promise((signal) => safeGet(url, options, signal));
      const getJson = (url: string) => api.withPermits(1)(fetchFrom(url, JSON_REQUEST));

      let nextGeocodeAt = 0;
      /** Takes the next free second and waits for it. Reading and moving the clock is one step. */
      const geocodeTurn = Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const slot = Math.max(now, nextGeocodeAt);
        nextGeocodeAt = slot + GEOCODE_SPACING_MS;
        return Effect.sleep(slot - now);
      });

      /**
       * A lookup whose answer is kept in the cache's metadata under `field`:
       * null for a definite "no such thing". When the service can't be reached,
       * an expired answer beats an error.
       */
      const remembered = <A>(
        key: string,
        field: string,
        schema: z.ZodType<A | null>,
        lookUp: Effect.Effect<A | null, LookupFailed>,
      ): Effect.Effect<A | null, LookupFailed> =>
        share(
          key,
          Effect.gen(function* () {
            const hit = yield* cached(key);
            const parsed = hit === null ? null : schema.safeParse(metaOf(hit)[field]);
            const known = parsed?.success ? parsed.data : null;
            if (hit !== null && !hit.expired && parsed?.success) return known;
            const fresh = yield* lookUp.pipe(
              Effect.map((value) => ({ value })),
              Effect.catch((cause) => (known === null ? Effect.fail(cause) : Effect.succeed(null))),
            );
            if (fresh === null) return known;
            yield* store(() =>
              cache.put(
                key,
                NO_BODY,
                JSON.stringify({ [field]: fresh.value }),
                fresh.value === null ? MISS_TTL_MS : FOUND_TTL_MS,
              ),
            );
            return fresh.value;
          }),
        );
      const orNotFound =
        (message: string) =>
        <A>(lookup: Effect.Effect<A | null, LookupFailed>): Effect.Effect<A, LookupFailed> =>
          Effect.flatMap(lookup, (value) =>
            value === null ? failed(message) : Effect.succeed(value),
          );

      /** The full-resolution address of a Commons file page, for cache entries that hold only the page. */
      const originalOf = (page: URL) => {
        const key = `metadata:${page.href}`;
        return share(
          key,
          Effect.gen(function* () {
            const hit = yield* cached(key);
            const saved = hit === null ? undefined : metaOf(hit).originalUrl;
            const known = typeof saved === "string" ? saved : null;
            if (known !== null && !hit?.expired) return known;
            const found = yield* legacyOriginal(page, getJson);
            if (found === null) return known;
            yield* store(() =>
              cache.put(key, NO_BODY, JSON.stringify({ originalUrl: found }), FOUND_TTL_MS),
            );
            return found;
          }),
        );
      };

      const imageFile = Effect.fnUntraced(function* (input: string, intent?: ImageIntent) {
        yield* enabled;
        const parsed = URL.parse(input);
        if (parsed === null) return yield* failed("not a valid URL");
        let url = parsed.href;
        if (intent !== undefined && parsed.origin === "https://commons.wikimedia.org") {
          const original = yield* originalOf(parsed);
          if (original === null) return yield* failed("Original photo metadata unavailable");
          url = original;
        }
        const key = `img:${url}`;
        const maxBytes = imageByteLimit(url, intent);
        // Share stored bytes, but never wait for a fetch with a different limit.
        return yield* share(`${maxBytes}:${key}`, fetchImage(key, url, maxBytes));
      });

      const fetchImage = Effect.fnUntraced(function* (key: string, url: string, maxBytes: number) {
        const hit = yield* cached(key);
        const mime = hit !== null && hit.body.length <= maxBytes ? metaOf(hit).mime : null;
        const known: ImageFile | null =
          hit !== null && typeof mime === "string" ? { mime, body: hit.body } : null;
        if (known !== null && !hit?.expired) return known;
        const fetched = yield* images.withPermits(1)(
          fetchFrom(url, { ...IMAGE_REQUEST, maxBytes }),
        );
        // A stale copy beats an error when the origin is down.
        if (!fetched.ok) return known ?? (yield* failed(fetched.error));
        const sniffed = sniffImage(fetched.body);
        if (sniffed === null || !declaresImage(fetched.headers["content-type"]))
          return yield* failed("the link is not a png, jpeg, gif, webp, avif or svg image");
        yield* store(() =>
          cache.put(key, fetched.body, JSON.stringify({ mime: sniffed }), IMAGE_TTL_MS),
        );
        return { mime: sniffed, body: fetched.body };
      });

      const search = Effect.fnUntraced(function* (query: string) {
        yield* enabled;
        const wanted = normalize(query);
        if (wanted === "") return yield* failed("the search is empty");
        return yield* remembered<FoundImage>(
          `search:${wanted}`,
          "image",
          cachedFoundImage,
          Effect.flatMap(getJson(searchUrl(wanted)), (fetched) =>
            fetched.ok ? Effect.succeed(pickImage(parseJson(fetched.body))) : failed(fetched.error),
          ),
        ).pipe(orNotFound(`no photo found for “${query.trim()}”`));
      });

      const photo = Effect.fnUntraced(function* (title: string) {
        yield* enabled;
        // Titles keep their case: Wikipedia tells "Bath" from "BATH".
        const wanted = title.trim().replace(/\s+/g, " ");
        if (wanted === "") return yield* failed("the place names no Wikipedia article");
        return yield* remembered<WikiPhoto>(
          `wiki:${wanted}`,
          "photo",
          cachedWikiPhoto,
          Effect.flatMap(findWikiPhoto(wanted, getJson), (found) =>
            found.ok ? Effect.succeed(found.photo) : failed(found.error),
          ),
        ).pipe(orNotFound(`no photo to credit in the Wikipedia article “${wanted}”`));
      });

      const geocode = Effect.fnUntraced(function* (name: string, near: Located | null) {
        yield* enabled;
        const wanted = normalize(name);
        if (wanted === "") return yield* failed("the place has no name");
        const bias = near === null ? "" : `${near.lat.toFixed(1)},${near.lng.toFixed(1)}`;
        return yield* remembered<Located>(
          `geo:${wanted}|${bias}`,
          "place",
          cachedLocated,
          Effect.gen(function* () {
            yield* geocodeTurn;
            const fetched = yield* fetchFrom(geocodeUrl(wanted, near), JSON_REQUEST);
            return fetched.ok
              ? pickLocation(parseJson(fetched.body))
              : yield* failed(fetched.error);
          }),
        ).pipe(orNotFound(`couldn't find “${name.trim()}” on the map`));
      });

      const fetchTile = Effect.fnUntraced(function* (key: string, url: string) {
        const hit = yield* cached(key);
        const known: ImageFile | null = hit === null ? null : { mime: "image/png", body: hit.body };
        if (known !== null && !hit?.expired) return known;
        // An expired tile is revalidated, not refetched blind (OSM tile policy).
        const held = hit === null ? {} : metaOf(hit);
        const headers: Record<string, string> = {};
        if (typeof held.etag === "string") headers["if-none-match"] = held.etag;
        if (typeof held.lastModified === "string") headers["if-modified-since"] = held.lastModified;
        const fetched = yield* tiles.withPermits(1)(fetchFrom(url, { ...TILE_REQUEST, headers }));
        if (!fetched.ok) return known ?? (yield* failed(fetched.error));
        if (fetched.status === 304 && hit !== null && known !== null) {
          yield* store(() => cache.renew(key, hit.meta, TILE_TTL_MS));
          return known;
        }
        if (sniffImage(fetched.body) !== "image/png")
          return yield* failed("the tile server sent something other than a png");
        const { etag, "last-modified": lastModified } = fetched.headers;
        yield* store(() =>
          cache.put(key, fetched.body, JSON.stringify({ etag, lastModified }), TILE_TTL_MS),
        );
        return { mime: "image/png", body: fetched.body };
      });

      const tile = Effect.fnUntraced(function* (z: number, x: number, y: number) {
        yield* enabled;
        if (!isTile(z, x, y)) return yield* failed("no such tile");
        const key = `tile:${z}/${x}/${y}`;
        return yield* share(
          key,
          fetchTile(key, `https://tile.openstreetmap.org/${z}/${x}/${y}.png`),
        );
      });

      return WebLookups.of({
        image: (url, intent) => answered(imageFile(url, intent), dataUrl),
        checkImage: (url) => answered(imageFile(url), () => ({ ok: true })),
        search: (query) => answered(search(query), (image) => ({ ok: true, image })),
        photo: (title) => answered(photo(title), (found) => ({ ok: true, photo: found })),
        geocode: (name, near) => answered(geocode(name, near), (place) => ({ ok: true, ...place })),
        tile: (z, x, y) => answered(tile(z, x, y), dataUrl),
      });
    }),
  );
}
