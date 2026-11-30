import { useSdk } from "@get-bb/plugin-sdk/app";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { ImageSourceError, loadImageBlob } from "./image-source.ts";
import {
  clampShape,
  EMPTY_HISTORY,
  historyReducer,
  markLabels,
  MAX_COMMENT_LENGTH,
  MAX_PINS,
  MAX_TEXT_LENGTH,
  moveShape,
  pinNumbers,
  pinsOf,
  resizeShape,
  type ColorId,
  type PinShape,
  type Shape,
  type Size,
  type TextShape,
} from "./model.ts";
import { shapeFor, type StageIntent, type Tool } from "./gesture.ts";
import { canvasMeasure } from "./raster.ts";
import { releaseTextBoxHistory, type TextBoxRequest } from "./TextBox.tsx";
import { isTyping } from "./typing.ts";

export type Loaded =
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly blob: Blob; readonly url: string; readonly image: Size }
  | { readonly state: "failed"; readonly message: string };

/** The image's bytes and size, read once; the read stops and the object URL is revoked on unmount. */
export function useImage(src: string): Loaded {
  const sdk = useSdk();
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    let url: string | null = null;
    // A read that outlives its image must not overwrite the next one.
    const settle = (next: Loaded) => {
      if (!controller.signal.aborted) setLoaded(next);
    };
    void (async () => {
      try {
        const blob = await loadImageBlob(src, {
          attachments: sdk.projects.attachments,
          origin: location.origin,
          signal: controller.signal,
        });
        const bitmap = await createImageBitmap(blob);
        const image = { width: bitmap.width, height: bitmap.height };
        bitmap.close();
        if (controller.signal.aborted) return;
        // `blob` is a sniffed raster (never SVG), so its object URL runs nothing.
        url = URL.createObjectURL(blob);
        settle({ state: "ready", blob, url, image });
      } catch (error) {
        const message =
          error instanceof ImageSourceError ? error.message : "Couldn't open this image";
        settle({ state: "failed", message });
      }
    })();
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [sdk, src]);
  return loaded;
}

/** A field's value while the user types, applied to the document only on commit. */
export interface Pending {
  readonly id: string;
  readonly kind: "text" | "pin";
  readonly value: string;
}

const withValue = (shape: Shape, value: string): Shape =>
  shape.kind === "text"
    ? { ...shape, text: value }
    : shape.kind === "pin"
      ? { ...shape, comment: value }
      : shape;

/**
 * The document, the selection and the drawing settings.
 *
 * Typing in a text or comment field is held in `pending` and shown at once;
 * it becomes one undo step when the field blurs or, before that, when any
 * other edit or the send starts. So nothing typed is lost to a browser that
 * keeps focus in the field when a button is pressed (WebKit) or to a press on
 * the image that unmounts the field before its blur.
 */
export function useEditor(image: Size | null) {
  const [history, dispatch] = useReducer(historyReducer, EMPTY_HISTORY);
  const [tool, setTool] = useState<Tool>("rect");
  const [color, setColor] = useState<ColorId>("red");
  const [selectedId, select] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  /** A text or pin just placed, whose field (or, on a phone, the text box) takes focus. */
  const [fresh, setFresh] = useState<string | null>(null);

  const shapes = useMemo(
    () =>
      pending === null
        ? history.present
        : history.present.map((shape) =>
            shape.id === pending.id ? withValue(shape, pending.value) : shape,
          ),
    [history.present, pending],
  );
  const selected = shapes.find((shape) => shape.id === selectedId) ?? null;

  const pinCount = pinsOf(history.present).length;
  const announcement = useAnnouncement(history.present);
  // Read by the stable callbacks below, which run in event handlers after render.
  const latest = useRef({ pending, image, color, pinCount });
  useLayoutEffect(() => {
    latest.current = { pending, image, color, pinCount };
  });

  /** A field's value as one undo step, kept inside the image; emptied text is removed. */
  const commit = useCallback((field: Pending) => {
    const { image: size } = latest.current;
    if (field.kind === "text" && !field.value.trim()) {
      dispatch({ type: "delete", id: field.id });
      return;
    }
    dispatch({
      type: "change",
      id: field.id,
      change: (shape) => {
        const next = withValue(shape, field.value);
        return size ? clampShape(next, size, canvasMeasure) : next;
      },
    });
  }, []);

  const flush = useCallback(() => {
    const field = latest.current.pending;
    if (field === null) return;
    latest.current = { ...latest.current, pending: null };
    setPending(null);
    commit(field);
  }, [commit]);

  const edit = useCallback(
    (action: Parameters<typeof dispatch>[0]) => {
      flush();
      dispatch(action);
    },
    [flush],
  );

  const onIntent = useCallback(
    (intent: StageIntent) => {
      flush();
      const { image: size, color: ink, pinCount: pins } = latest.current;
      if (intent.type === "select") return select(intent.id);
      // The mark's field takes focus, as for a mark just placed; on a phone, its text box opens.
      if (intent.type === "open") return setFresh(intent.id);
      if (!size) return;
      if (intent.type === "place" && intent.kind === "pin" && pins >= MAX_PINS) return;
      if (intent.type === "move" || intent.type === "resize") {
        dispatch({
          type: "change",
          id: intent.id,
          change: (shape) =>
            intent.type === "move"
              ? moveShape(shape, intent.by, size, canvasMeasure)
              : resizeShape(shape, intent.box, size),
          merge: intent.merge,
        });
        return;
      }
      const shape = shapeFor(intent, ink, size, crypto.randomUUID());
      if (!shape) return;
      dispatch({ type: "add", shape: clampShape(shape, size, canvasMeasure) });
      select(shape.id);
      if (shape.kind !== "rect") setFresh(shape.id);
    },
    [flush],
  );

  /** A field's new value from the text box, committed as a blur commits typing. */
  const commitValue = useCallback(
    (field: Pending) => {
      flush();
      commit(field);
    },
    [flush, commit],
  );

  const remove = useCallback(
    (id: string) => {
      flush();
      dispatch({ type: "delete", id });
      select((current) => (current === id ? null : current));
    },
    [flush],
  );

  const recolor = useCallback(
    (next: ColorId) => {
      setColor(next);
      if (selectedId === null) return;
      edit({ type: "change", id: selectedId, change: (shape) => ({ ...shape, color: next }) });
    },
    [edit, selectedId],
  );

  const chooseTool = useCallback(
    (next: Tool) => {
      flush();
      setTool(next);
    },
    [flush],
  );

  return {
    history,
    shapes,
    edit,
    flush,
    tool,
    setTool: chooseTool,
    color,
    recolor,
    selected,
    select,
    remove,
    commitValue,
    onIntent,
    pending,
    setPending,
    fresh,
    setFresh,
    pinCount,
    announcement,
  };
}

/**
 * What a screen reader hears after an edit: the mark added or removed, by any path (drawing,
 * keys, undo). Moves and typing say nothing; the user caused them and hears their own field.
 */
function useAnnouncement(shapes: readonly Shape[]): string {
  const [message, setMessage] = useState("");
  const previous = useRef(shapes);
  useEffect(() => {
    const before = previous.current;
    previous.current = shapes;
    if (before === shapes) return;
    const kept = new Set(shapes.map((shape) => shape.id));
    const had = new Set(before.map((shape) => shape.id));
    const added = shapes.filter((shape) => !had.has(shape.id));
    const removed = before.filter((shape) => !kept.has(shape.id));
    const name = (list: readonly Shape[], shape: Shape) => markLabels(list).get(shape.id);
    if (added.length === 1) setMessage(`${name(shapes, added[0]!)} added`);
    else if (removed.length === 1) setMessage(`${name(before, removed[0]!)} removed`);
    else if (added.length || removed.length) setMessage(`${shapes.length} marks`);
  }, [shapes]);
  return message;
}

export type Editor = ReturnType<typeof useEditor>;

const TOOL_KEYS: Readonly<Record<string, Tool>> = { v: "select", r: "rect", t: "text", c: "pin" };

/** What asked to discard the work, which the warning tells the user to repeat. */
export type DiscardBy = "escape" | "back" | "cancel";

/** Shortcuts outside text fields, and Escape's steps back before it discards. */
export function useEditorKeys(editor: Editor, prompt: string) {
  const { history, edit, selected, select, remove, setTool } = editor;
  /** The work Escape or back last warned about; editing again makes it a new warning. */
  const [warned, setWarned] = useState<{
    history: unknown;
    prompt: string;
    by: DiscardBy;
  } | null>(null);
  const dirty = history.present.length > 0 || prompt.trim().length > 0;
  const confirming = warned?.history === history && warned.prompt === prompt;
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.defaultPrevented || isTyping(event.target)) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    let action: (() => void) | null = null;
    if (mod && key === "z") action = () => edit({ type: event.shiftKey ? "redo" : "undo" });
    else if (mod && key === "y") action = () => edit({ type: "redo" });
    else if ((event.key === "Delete" || event.key === "Backspace") && selected)
      action = () => remove(selected.id);
    else if (!mod && !event.altKey && TOOL_KEYS[key]) action = () => setTool(TOOL_KEYS[key]!);
    if (!action) return;
    event.preventDefault();
    action();
  };
  /** Escape leaves the field, then the selection, then asks once before discarding work. */
  const onEscape = (event: KeyboardEvent) => {
    const active = document.activeElement;
    // Back to the editor, not <body>, so its shortcuts and undo keep working.
    if (isTyping(active)) (active as HTMLElement).closest<HTMLElement>('[role="dialog"]')?.focus();
    else if (selected) select(null);
    else if (dirty && !confirming) setWarned({ history, prompt, by: "escape" });
    else return;
    event.preventDefault();
  };
  /** Asks once before discarding work, as Escape does. Returns whether to stay open. */
  const askToDiscard = (by: DiscardBy) => {
    if (!dirty || confirming) return false;
    setWarned({ history, prompt, by });
    return true;
  };
  return {
    onKeyDown,
    onEscape,
    /** Back, on a phone with no text box open. */
    onBack: () => askToDiscard("back"),
    onCancel: () => askToDiscard("cancel"),
    warnedBy: confirming ? warned.by : null,
  };
}

/** How long the editor ignores taps after the text box closes: longer than a double tap. */
const TAP_SHIELD_MS = 400;

/** Opens the text box for a field, and gives focus back to `opener` when it closes. */
export type EditInTextBox = (request: TextBoxRequest, opener: HTMLElement | null) => void;

/**
 * The phone's text box: which field it edits, and the field to give focus back to. A mark just
 * placed opens it at once, as a desktop focuses the mark's field. Null `edit` off phones.
 */
export function useTextBox(editor: Editor, phone: boolean, root: RefObject<HTMLElement | null>) {
  const [opened, setOpened] = useState<TextBoxRequest | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const { fresh, setFresh, shapes, commitValue } = editor;
  useEffect(() => releaseTextBoxHistory, []);
  const placed = phone && fresh !== null ? shapes.find((shape) => shape.id === fresh) : undefined;
  const request =
    opened ??
    (placed?.kind === "text" || placed?.kind === "pin"
      ? fieldRequest(placed, pinNumbers(shapes).get(placed.id) ?? 0, commitValue, true)
      : null);

  const edit = useCallback<EditInTextBox>((next, from) => {
    opener.current = from;
    setOpened(next);
  }, []);

  /**
   * For a moment after the box closes, the editor ignores taps: a quick second tap on Done must
   * not land on whatever the editor shows under it, such as Delete or Add to composer.
   */
  const [shielded, setShielded] = useState(false);
  useEffect(() => {
    if (!shielded) return;
    const timer = setTimeout(() => setShielded(false), TAP_SHIELD_MS);
    return () => clearTimeout(timer);
  }, [shielded]);

  const close = useCallback(() => {
    setOpened(null);
    setFresh(null);
    setShielded(true);
    const from = opener.current;
    opener.current = null;
    // Back to the field that opened it, else to the editor, so its shortcuts keep working.
    requestAnimationFrame(() => {
      if (from?.isConnected) from.focus();
      else root.current?.focus();
    });
  }, [root, setFresh]);

  return { open: request !== null, request, edit: phone ? edit : null, close, shielded };
}

/** The text box request for a mark's text or comment. */
export function fieldRequest(
  shape: TextShape | PinShape,
  number: number,
  commit: (field: Pending) => void,
  placed = false,
): TextBoxRequest {
  const save = (value: string) => commit({ id: shape.id, kind: shape.kind, value });
  const at = { x: shape.x, y: shape.y };
  return shape.kind === "text"
    ? { label: "Text", value: shape.text, maxLength: MAX_TEXT_LENGTH, selectAll: placed, save, at }
    : {
        label: `Comment ${number}`,
        value: shape.comment,
        maxLength: MAX_COMMENT_LENGTH,
        placeholder: "Comment",
        save,
        at,
      };
}
