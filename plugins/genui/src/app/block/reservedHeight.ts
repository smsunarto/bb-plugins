// Each rendered UI's height as it last settled, per block and width, kept in
// localStorage. When a thread opens on a fresh page (the app started, the
// plugin reloaded), a block holds that height while the files it reads, its
// images and BB's answers arrive, so the reply is laid out at its final size
// at once instead of growing under the reader. Within a page, useLoadedData's
// cache already renders remounted blocks complete.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const STORAGE_KEY = "bb.genui.heights";
/** Blocks remembered, most recently settled kept. */
export const MAX_BLOCKS = 400;
/** Widths this close lay a block out alike. */
const WIDTH_TOLERANCE = 4;
/** A reservation the content hasn't filled by then is dropped: it is shorter now. */
const RESERVE_MS = 4000;
const PERSIST_MS = 500;

/** `[width, height]` in CSS px. */
type Entry = readonly [number, number];

/** What the store remembers, oldest first; `read` validates a stored copy. */
export class HeightStore {
  private readonly entries = new Map<string, Entry>();

  constructor(readonly max = MAX_BLOCKS) {}

  /** The height `key` settled at, when it was laid out at about `width`; any width when `width` is null. */
  get(key: string, width: number | null = null): number | null {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    return width === null || Math.abs(entry[0] - width) <= WIDTH_TOLERANCE ? entry[1] : null;
  }

  /** The `[width, height]` stored for `key`. */
  entry(key: string): Entry | null {
    return this.entries.get(key) ?? null;
  }

  set(key: string, width: number, height: number): void {
    this.entries.delete(key);
    this.entries.set(key, [Math.round(width), Math.round(height)]);
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
  }

  /** Drops every key starting with `prefix`; whether any was there. */
  forget(prefix: string): boolean {
    const keys = [...this.entries.keys()].filter((key) => key.startsWith(prefix));
    for (const key of keys) this.entries.delete(key);
    return keys.length > 0;
  }

  serialize(): string {
    return JSON.stringify([...this.entries]);
  }

  /** Entries from `serialize`; anything malformed is skipped. */
  static read(raw: string | null, max = MAX_BLOCKS): HeightStore {
    const store = new HeightStore(max);
    let parsed: unknown = null;
    try {
      parsed = raw === null ? null : JSON.parse(raw);
    } catch {
      // A damaged copy is an empty one.
    }
    if (!Array.isArray(parsed)) return store;
    for (const item of parsed) {
      if (!Array.isArray(item) || typeof item[0] !== "string" || !Array.isArray(item[1])) continue;
      const [width, height] = item[1] as unknown[];
      if (typeof width === "number" && typeof height === "number" && width > 0 && height > 0)
        store.set(item[0], width, height);
    }
    return store;
  }
}

/** A store kept in localStorage under `storageKey`: read on first use, written at most every PERSIST_MS. */
export function persistedCache<T>(
  storageKey: string,
  read: (raw: string | null) => T,
  serialize: (value: T) => string,
) {
  let shared: T | null = null;
  let timer: number | undefined;
  const store = (): T => {
    if (shared === null) {
      let raw: string | null = null;
      try {
        raw = localStorage.getItem(storageKey);
      } catch {
        // Storage unavailable: nothing is remembered across pages.
      }
      shared = read(raw);
    }
    return shared;
  };
  return {
    store,
    /** Writes the store out after its next changes. */
    save(): void {
      timer ??= window.setTimeout(() => {
        timer = undefined;
        try {
          localStorage.setItem(storageKey, serialize(store()));
        } catch {
          // Storage full or unavailable: the sizes hold for this page only.
        }
      }, PERSIST_MS);
    },
  };
}

/** A HeightStore kept in localStorage under `storageKey`: read on first use, written at most every PERSIST_MS. */
export function persistedStore(storageKey: string, max = MAX_BLOCKS) {
  return persistedCache(
    storageKey,
    (raw) => HeightStore.read(raw, max),
    (store) => store.serialize(),
  );
}

const blocks = persistedStore(STORAGE_KEY);
const heights = blocks.store;

/** Records the height block `key` settled at, laid out at `width`; written to localStorage shortly after. */
export function rememberHeight(key: string, width: number, height: number): void {
  const store = heights();
  if (store.get(key, width) === Math.round(height)) return;
  store.set(key, width, height);
  blocks.save();
}

/**
 * Holds `height` for block `key` at `width` for this page when nothing is
 * remembered for it there, without writing it out: a size known in advance
 * (the gallery's measured examples) that the block's own measurement replaces.
 */
export function seedHeight(key: string, width: number, height: number): void {
  const store = heights();
  if (store.get(key, width) === null && height > 0) store.set(key, width, height);
}

/** Forgets the heights of every block whose key starts with `prefix`. */
export function forgetHeights(prefix: string): void {
  if (heights().forget(prefix)) blocks.save();
}

/** The cold loader and the mounted renderer must reserve the same block. */
export function fenceStateKey(messageId: string, language: string, index: number): string {
  return `bb.genui.state:${messageId}#${language}#${index}`;
}

/** Names the message too, so a fork's copy of a `::ui` line, or the same line in a later reply, answers for itself. */
export function directiveStateKey(messageId: string, id: string): string {
  return `bb.genui.state:${messageId}#${id}`;
}

/** A UI of the show_ui pilot keeps the key its answers were saved under. */
export function pilotStateKey(id: string): string {
  return `bb.genui.state:${id}`;
}

/** Until a `::ui` line's UI is read, either kind may be behind it. */
export function directiveLoadingHeight(messageId: string, id: string): number {
  return storedHeight(directiveStateKey(messageId, id)) ?? loadingHeight(pilotStateKey(id), "ui");
}

export function loadingHeight(key: string, language: string): number {
  return storedHeight(key) ?? (language === "app" ? 160 : 112);
}

/** The height block `key` last settled at, laid out at about `width`; at any width when `width` is null. */
export function storedHeight(key: string, width: number | null = null): number | null {
  return heights().get(key, width);
}

/**
 * For a block keyed `key` whose files or images are `loading`: `content` goes on the
 * element wrapping what it renders (its natural height is what is remembered)
 * and `minHeight` on that element's parent. The reservation ends once the
 * content reaches it, or after RESERVE_MS with nothing left loading. While
 * the block is `provisional` (BB hasn't said yet whether its choices stay),
 * no height is remembered, but the reservation still ends as usual. With
 * `untilTouched` (the gallery's examples, which hold no reader state across
 * pages), once the reader presses, clicks or types in `content` it keeps no
 * height for the rest of this mount: an expanded Details is the reader's
 * state, not the size the example next opens at. A chat block keeps
 * remembering, so a press while it loads (selecting text, starting a scroll)
 * doesn't lose the height it settles at.
 */
export function useReservedHeight(
  key: string,
  loading: boolean,
  provisional = false,
  untilTouched = false,
) {
  const [reservation, setReservation] = useState(() => ({ key, height: heights().get(key) }));
  if (reservation.key !== key) setReservation({ key, height: heights().get(key) });
  const reserve = reservation.key === key ? reservation.height : heights().get(key);
  const setReserve = useCallback(
    (height: number | null) => {
      setReservation((previous) =>
        previous.key === key && previous.height === height ? previous : { key, height },
      );
    },
    [key],
  );
  const reserved = useRef(reserve);
  const unsettled = useRef(loading || provisional);
  // The block the reader last pressed or typed in, by key.
  const touched = useRef<string | null>(null);
  // The latest values for the observer's callback, set before it can next run.
  useLayoutEffect(() => {
    reserved.current = reserve;
    unsettled.current = loading || provisional;
  });
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const content = useCallback((element: HTMLDivElement | null) => setNode(element), []);
  const measured = useRef<{
    node: HTMLDivElement;
    key: string;
    width: number;
    height: number;
  } | null>(null);
  const settle = useCallback(
    (width: number, height: number) => {
      if (width <= 0 || height <= 0) return;
      // A reservation from another width must not suppress the new measurement.
      const held = heights().get(key, width) === null ? null : reserved.current;
      if (held === null || height >= held - 1) setReserve(null);
      if (!unsettled.current && touched.current !== key && (held === null || height >= held - 1))
        rememberHeight(key, width, height);
    },
    [key, setReserve],
  );

  useLayoutEffect(() => {
    measured.current = null;
    if (node === null) return;
    let disposed = false;
    const observer = new ResizeObserver(([entry]) => {
      if (disposed || entry === undefined) return;
      const box = entry.borderBoxSize?.[0];
      const width = box?.inlineSize ?? entry.contentRect.width;
      const height = box?.blockSize ?? entry.contentRect.height;
      measured.current = { node, key, width, height };
      settle(width, height);
    });
    observer.observe(node, { box: "border-box" });
    const touch = () => {
      touched.current = key;
    };
    // A click alone too: a screen reader activates a control with a click and no pointer.
    const touches = untilTouched ? (["pointerdown", "keydown", "click"] as const) : [];
    for (const type of touches) node.addEventListener(type, touch, { capture: true });
    return () => {
      disposed = true;
      observer.disconnect();
      for (const type of touches) node.removeEventListener(type, touch, { capture: true });
    };
  }, [node, key, settle, untilTouched]);

  // Loading can finish without a resize; reuse the current node's last observation.
  const settled = !loading && !provisional;
  useEffect(() => {
    const size = measured.current;
    if (settled && size !== null && size.node === node && size.key === key)
      settle(size.width, size.height);
  }, [settled, node, key, settle]);

  useEffect(() => {
    if (reserve === null || loading || node === null) return;
    const timer = window.setTimeout(() => {
      const size = measured.current;
      setReserve(null);
      if (
        !unsettled.current &&
        touched.current !== key &&
        size?.node === node &&
        size.key === key &&
        size.width > 0 &&
        size.height > 0
      ) {
        rememberHeight(key, size.width, size.height);
      }
    }, RESERVE_MS);
    return () => clearTimeout(timer);
  }, [reserve, loading, node, key, setReserve]);

  return { content, minHeight: reserve ?? undefined };
}
