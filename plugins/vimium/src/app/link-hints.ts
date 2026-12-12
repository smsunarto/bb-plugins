// @smsunarto/bb-plugin-vimium — Vimium-style `f` link hints over the bb app shell.
//
// One content script, one capture-phase keydown listener, one state machine:
// idle until bb runs the Show hints command (bound to a plain `f`, which
// defers to an editable target) or `Cmd+Shift+F` lands anywhere, then a
// marker per visible clickable element until the typed characters pick one —
// or Escape, Backspace past the start, a non-hint key, a scroll, a resize, or
// a blur exits. Built-in composer controls keep pinned single-character labels
// and sidebar thread rows count 1-9; everything else gets two-character labels.
// The conversation timeline is a quiet zone: it rerenders and auto-scrolls
// itself while an agent streams, so nothing inside it gets a hint and its own
// scrolling never dismisses one — only a scroll that moves a hinted target
// does. A hint that lands on a dropdown trigger re-prompts once the popup
// appears (except project, machine, and model pickers), with hints scoped to
// its options and labels ordered for the home row; the scoped prompt follows
// the popup — exiting when it is dismissed, re-prompting when a pick leaves it
// open, and handing focus back to the composer when a pick from one of the
// composer's own dropdowns closes it. Native input autofocus is preserved.
// `Cmd+Shift+F` always means the whole screen: it replaces a scoped prompt,
// and first closes any open popup layer, which would otherwise aria-hide the
// rest of the page. In idle mode `j`, `k`, and `J` scroll the conversation a
// step down, a step up, and to the bottom. The other single keys are bb
// commands (see VIMIUM_COMMANDS): bb dispatches them and calls back into
// runVimiumCommand. The transitions and predicates are pure functions so they
// test without a DOM; only mounting, marker drawing, and activation touch one.

import type {
  PluginContentScriptContext,
  PluginContentScriptDisposer,
} from "@get-bb/plugin-sdk/app";
import {
  SCROLL_STEP_PX,
  adjacentThreadIndex,
  directShortcutFor,
  isTypingKey,
  scrollAmountFor,
  threadIdFromPath,
  type DirectShortcut,
  type ScrollMotion,
} from "./direct-shortcuts.ts";
import { runProviderShortcut, type ProviderShortcut } from "./provider-shortcuts.ts";
import { createScroller, type Scroller } from "./scroller.ts";
import { mountArchiveUndo } from "./archive-undo.ts";
import { placeMarkers } from "./marker-placement.ts";
import {
  RESERVED_CONTROLS,
  reservedControl,
  matchesReservedControl,
  assignScopedLabels,
  assignTopLevelLabels,
  type ScopedFact,
  type ScopedKind,
  type TopLevelFact,
} from "./hint-labels.ts";

type HintMode =
  | { kind: "idle" }
  | {
      kind: "active";
      hints: readonly Hint[];
      typed: string;
      /** The popup a scoped reprompt is pinned to; null for a whole-screen prompt. */
      scopeRoot: HTMLElement | null;
      /** True when picking from this scope should hand focus back to the composer. */
      refocusComposer: boolean;
      /** The label policy retained while a popup changes its contents. */
      scopeKind: ScopedKind;
    };

interface Hint {
  readonly label: string;
  readonly target: HTMLElement;
  readonly marker: HTMLElement;
}

const MODIFIER_KEYS = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Fn",
  "FnLock",
  "Hyper",
  "Meta",
  "NumLock",
  "ScrollLock",
  "Shift",
  "Super",
  "Symbol",
  "SymbolLock",
]);

export type ActiveTransition =
  | { kind: "ignore" }
  | { kind: "exit" }
  | { kind: "retype"; typed: string }
  | { kind: "activate"; label: string };

/**
 * What one keydown does to active hint mode. The labels themselves define
 * the valid characters — letters, digits, and reserved mnemonics alike — so
 * any key that cannot extend the typed prefix toward a label exits.
 */
export function activeTransition(
  labels: readonly string[],
  typed: string,
  key: string,
): ActiveTransition {
  if (MODIFIER_KEYS.has(key)) return { kind: "ignore" };
  if (key === "Escape") return { kind: "exit" };
  if (key === "Backspace") return { kind: "retype", typed: typed.slice(0, -1) };
  const char = key.length === 1 ? key.toLowerCase() : "";
  if (char === "") return { kind: "exit" };
  const next = typed + char;
  const matching = labels.filter((label) => label.startsWith(next));
  if (matching.length === 0) return { kind: "exit" };
  const exact = matching.find((label) => label === next);
  if (exact !== undefined) return { kind: "activate", label: exact };
  return { kind: "retype", typed: next };
}

/**
 * True for `Cmd+Shift+F`, which opens hints from anywhere and, while a scoped
 * reprompt is up, replaces it with a whole-screen prompt. Matched by code,
 * since shift changes the reported key. It stays Vimium's own key rather than
 * a bb command: bb dispatches commands after the page's own listeners, and
 * Agentation claims the same chord there first.
 */
export function isForceChord(
  key: Pick<KeyboardEvent, "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): boolean {
  return key.metaKey && key.shiftKey && !key.ctrlKey && !key.altKey && key.code === "KeyF";
}

/** The element facts the editable-target decision reads. */
export interface EditableProbe {
  readonly tagName: string;
  readonly isContentEditable: boolean;
  getAttribute(name: string): string | null;
  closest(selectors: string): unknown;
}

/** True when typing belongs to the element, so `f` must reach it. */
export function isEditableProbe(probe: EditableProbe): boolean {
  const tag = probe.tagName.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (probe.isContentEditable) return true;
  if (probe.getAttribute("role") === "textbox") return true;
  if (probe.closest('[contenteditable]:not([contenteditable="false"])')) return true;
  if (probe.closest('[role="textbox"]')) return true;
  return false;
}

/** The element facts the dropdown-trigger decision reads. */
export interface DropdownProbe {
  readonly tagName: string;
  getAttribute(name: string): string | null;
}

/**
 * True when activating the element opens an in-page popup worth reprompting
 * into. `dialog` counts because bb's model selector is a popover dialog full
 * of plain buttons. A native select renders its options in the OS picker,
 * outside the DOM, so it is not one.
 */
export function opensDropdown(probe: DropdownProbe): boolean {
  if (probe.tagName.toUpperCase() === "SELECT") return false;
  const haspopup = probe.getAttribute("aria-haspopup");
  if (haspopup === "menu" || haspopup === "listbox" || haspopup === "dialog") return true;
  if (haspopup === "true") return true;
  return probe.getAttribute("role") === "combobox";
}

/** The element facts the candidate decision reads, gathered off the DOM. */
export interface CandidateView {
  readonly clickableBeyondTabindex: boolean;
  readonly tabindex: string | null;
  readonly disabled: boolean;
  readonly insideAriaHidden: boolean;
  /** Inside an inert subtree, such as the closed compact sidebar drawer bb keeps mounted. */
  readonly insideInert: boolean;
  readonly insideQuietZone: boolean;
  readonly blockedByActiveAgent: boolean;
  readonly rect: { top: number; left: number; width: number; height: number };
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly display: string;
  readonly visibility: string;
  /**
   * Element.checkVisibility(), which sees ancestor opacity the computed
   * display/visibility strings miss; null where the API does not exist.
   */
  readonly visibleToUser: boolean | null;
}

/** True when the element deserves a hint marker. */
export function isViableCandidate(view: CandidateView): boolean {
  if (view.tabindex === "-1" && !view.clickableBeyondTabindex) return false;
  if (
    view.disabled ||
    view.insideAriaHidden ||
    view.insideInert ||
    view.insideQuietZone ||
    view.blockedByActiveAgent
  ) {
    return false;
  }
  if (view.rect.width <= 0 || view.rect.height <= 0) return false;
  if (view.rect.top + view.rect.height <= 0 || view.rect.left + view.rect.width <= 0) return false;
  if (view.rect.top >= view.viewportHeight || view.rect.left >= view.viewportWidth) return false;
  if (view.display === "none" || view.visibility !== "visible") return false;
  if (view.visibleToUser === false) return false;
  return true;
}

const CLICKABLE_SELECTORS = [
  "a[href]",
  "button",
  'input:not([type="hidden"])',
  "textarea",
  "select",
  "summary",
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[contenteditable="true"]',
  '[role="textbox"]',
  "[onclick]",
] as const;
const CANDIDATE_SELECTOR = [...CLICKABLE_SELECTORS, "[tabindex]"].join(", ");
const NON_TABINDEX_SELECTOR = CLICKABLE_SELECTORS.join(", ");
// bb core's test for an open modal (AppCommandProvider): bb keeps some closed panels mounted
// as inert aria-modal dialogs, such as the compact sidebar and panel shelf below 768px.
const OPEN_MODAL_SELECTOR =
  '[aria-modal="true"]:not([inert]):not([inert] *):not([data-state="closed"])';

// Hint-free regions. The conversation timeline rerenders and auto-scrolls
// while an agent streams, so its hints would be stale the moment they drew,
// and its per-message action bars are the bulk of a busy screen's clutter.
// Pierre's per-line action buttons ride the same exclusion. The context-window
// tracker is informational rather than navigation. closest() matches the
// element itself, so these selectors exclude each control proper.
const QUIET_ZONE_SELECTOR =
  '[data-timeline-row-list], [data-timeline-file-diff], [data-utility-button], [aria-label^="Context window "]';

// Radix layers that trap focus and aria-hide the rest of the page while open.
const OPEN_LAYER_SELECTOR =
  '[role="dialog"][data-bb-portaled-overlay], [role="menu"], [role="listbox"]';

// Covers bb's own thread links and any sidebar honoring bb's thread-shortcut
// contract (gtd-sidebar rows are `href="#"` anchors carrying the data attribute).
const THREAD_ROW_SELECTOR = 'a[href*="/threads/"], [data-sidebar-thread-shortcut-target]';
const WINDOWED_THREAD_SELECTOR = "[data-sidebar-windowed-nav]";
// Hidden rows the sidebar lists in its More popover. BB's own previous/next
// commands skip them, so stepping does too.
const THREAD_OVERFLOW_SELECTOR = "[data-sidebar-overflow='true']";

/** BB's own navigation, for destinations with no link on screen to click. */
export interface BbNavigation {
  /** Opens a windowed-out sidebar row. */
  readonly openThread: (threadId: string) => void;
  readonly openCheatsheet: () => void;
}

let bbNavigation: BbNavigation | null = null;

// The mounted content script's action runner, for the bb commands app.tsx
// registers. Null until the script mounts and after it is disposed.
let commandRunner: ((action: DirectShortcut) => boolean) | null = null;

/**
 * True when a vimium bb command may run. bb calls this before listing the
 * palette and before dispatching a keydown; during a keydown, `window.event`
 * is that keydown. bb gives plugin commands no editable-focus guard, so turn
 * down a bare key typed into a text field, leaving it to the field. An open
 * project, machine, or model picker keeps every key for its own search.
 */
export function vimiumCommandAvailable(): boolean {
  if (commandRunner === null) return false;
  const event = window.event;
  if (!(event instanceof KeyboardEvent) || event.type !== "keydown") return true;
  const typing = isTypingKey({
    key: event.key,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    editableTarget: isEditableEvent(event),
  });
  return !typing && nativePickerPopups().length === 0;
}

/** Runs a vimium bb command's action through the mounted content script. */
export function runVimiumCommand(action: DirectShortcut): void {
  commandRunner?.(action);
}

/** The app overlay supplies BB's navigation while it is mounted. */
export function setBbNavigation(navigation: BbNavigation | null): void {
  bbNavigation = navigation;
}

// gtd-sidebar parks a settle button beside each inbox row's anchor. It only
// shows on hover, but a dispatched pointer press reaches it either way.
const SETTLE_BUTTON_SELECTOR = 'button[aria-label="Settle"]';

// The conversation's top-level row list. Its scroller is a plain Tailwind
// `overflow-y-auto` div with no data attribute, found by walking up from here.
const CONVERSATION_LIST_SELECTOR = '[data-timeline-row-list="top-level"]';

const COMPOSER_SELECTOR = "[data-app-composer]";
const COMPOSER_TEXTBOX_SELECTOR = '[data-app-composer] [role="textbox"]';

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/**
 * True when the key belongs to a text field. A window listener sees events
 * from inside a shadow root (Agentation's annotation popup, for one)
 * retargeted to the host, so read the original target from the composed path.
 */
function isEditableEvent(event: Event): boolean {
  return isEditableTarget(event.composedPath()[0] ?? event.target);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return isEditableProbe({
    tagName: target.tagName,
    isContentEditable: target instanceof HTMLElement && target.isContentEditable,
    getAttribute: (name) => target.getAttribute(name),
    closest: (selectors) => target.closest(selectors),
  });
}

function findActivePrimaryComposer(): HTMLElement | null {
  for (const composer of document.querySelectorAll<HTMLElement>(
    '[data-app-composer-role="primary"]',
  )) {
    if (composer.querySelector('button[aria-label="Stop run"]') !== null) return composer;
  }
  return null;
}

function isBlockedByActiveAgent(element: Element, activeComposer: HTMLElement | null): boolean {
  if (activeComposer === null) return false;
  if (element.matches('button[aria-label="Scroll to latest event"]')) return true;

  const footer = activeComposer.querySelector<HTMLElement>("[data-follow-up-composer-footer]");
  return footer?.firstElementChild?.contains(element) === true;
}

function candidateView(element: Element, activeComposer: HTMLElement | null): CandidateView {
  const style = window.getComputedStyle(element);
  const rect = element.getBoundingClientRect();
  return {
    clickableBeyondTabindex: element.matches(NON_TABINDEX_SELECTOR),
    tabindex: element.getAttribute("tabindex"),
    disabled:
      element.matches(":disabled") ||
      element.hasAttribute("disabled") ||
      element.getAttribute("aria-disabled") === "true",
    insideAriaHidden: element.closest('[aria-hidden="true"]') !== null,
    insideInert: element.closest("[inert]") !== null,
    insideQuietZone: element.closest(QUIET_ZONE_SELECTOR) !== null,
    blockedByActiveAgent: isBlockedByActiveAgent(element, activeComposer),
    rect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    display: style.display,
    visibility: style.visibility,
    visibleToUser:
      typeof element.checkVisibility === "function"
        ? element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        : null,
  };
}

interface ThreadRow {
  readonly id: string;
  readonly element: HTMLElement | null;
}

/**
 * The thread id a sidebar row opens: bb's own rows and gtd-sidebar rows carry
 * it as a data attribute, and older bb rows only in their href.
 */
function threadRowId(element: HTMLElement): string | null {
  const dataId = element.getAttribute("data-sidebar-thread-id");
  if (dataId) return dataId;
  const href = element.getAttribute("href");
  return href === null ? null : threadIdFromPath(href);
}

/**
 * Rendered sidebar thread rows in list order, one per thread. Rows scrolled
 * out of the sidebar's viewport still count, as they do for bb's own
 * previous/next commands; rows in a collapsed shelf, a hidden layer, or the
 * sidebar's overflow popover do not.
 */
function collectThreadRows(): ThreadRow[] {
  const rows: ThreadRow[] = [];
  const seen = new Set<string>();
  const add = (id: string, element: HTMLElement | null): void => {
    if (seen.has(id)) return;
    seen.add(id);
    rows.push({ id, element });
  };
  for (const element of document.querySelectorAll<HTMLElement>(
    `${THREAD_ROW_SELECTOR}, ${WINDOWED_THREAD_SELECTOR}`,
  )) {
    if (isHiddenThreadRow(element)) continue;
    if (element.matches(WINDOWED_THREAD_SELECTOR)) {
      for (const id of windowedThreadIds(element)) add(id, null);
      continue;
    }
    const id = threadRowId(element);
    if (id !== null) add(id, element);
  }
  return rows;
}

/** True for a rendered row in a collapsed shelf, a hidden layer, or the overflow popover. */
function isHiddenThreadRow(element: HTMLElement): boolean {
  if (element.closest('[aria-hidden="true"]') !== null) return true;
  if (element.closest(THREAD_OVERFLOW_SELECTOR) !== null) return true;
  return typeof element.checkVisibility === "function" && !element.checkVisibility();
}

/**
 * The thread ids a windowed-nav placeholder lists. BB 0.43.4 keeps the list
 * order in a placeholder while distant rows are unmounted. Each entry is a
 * thread:project pair.
 */
function windowedThreadIds(placeholder: HTMLElement): string[] {
  const encoded = placeholder.getAttribute("data-sidebar-windowed-nav") ?? "";
  const ids: string[] = [];
  for (const pair of encoded.split(" ")) {
    const separator = pair.indexOf(":");
    if (separator <= 0 || separator === pair.length - 1) continue;
    ids.push(pair.slice(0, separator));
  }
  return ids;
}

function threadRowToSettle(activeId: string): ThreadRow | undefined {
  const rows = collectThreadRows();
  // The route identifies the primary pane, which can be the focused
  // child's parent. Sidebar rows publish focus from BB's split SDK.
  // If that pane's row is collapsed, never fall back to the route.
  const splitRows = rows.filter((candidate) =>
    candidate.element?.closest("[data-sidebar-thread-focused]"),
  );
  const row =
    splitRows.length > 0
      ? splitRows.find((candidate) =>
          candidate.element?.closest('[data-sidebar-thread-focused="true"]'),
        )
      : rows.find((candidate) => candidate.id === activeId);
  return row;
}

function findControl(selector: string): HTMLElement | null {
  const activeComposer = findActivePrimaryComposer();
  const control = RESERVED_CONTROLS.find((entry) => entry.selector === selector);
  const candidates =
    control && "fallback" in control ? `${selector}, ${control.fallback.selector}` : selector;
  for (const element of document.querySelectorAll<HTMLElement>(candidates)) {
    if (control && !matchesReservedControl(element, control)) continue;
    // A direct key names its control, so one in the closed compact drawer still runs;
    // only hint markers, which point at what is on screen, skip inert subtrees.
    const view = { ...candidateView(element, activeComposer), insideInert: false };
    if (isViableCandidate(view)) return element;
  }
  return null;
}

/** Whether the user asked for reduced motion. jsdom has no matchMedia. */
function prefersReducedMotion(): boolean {
  if (typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** The nearest scrolling ancestor of the conversation's row list, or null. */
function findConversationScrollArea(): HTMLElement | null {
  const list = document.querySelector<HTMLElement>(CONVERSATION_LIST_SELECTOR);
  for (let element = list?.parentElement; element; element = element.parentElement) {
    const overflowY = window.getComputedStyle(element).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return element;
  }
  return null;
}

function collectTargets(scope: ParentNode): HTMLElement[] {
  const targets: HTMLElement[] = [];
  const activeComposer = findActivePrimaryComposer();
  for (const element of scope.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR)) {
    if (element.matches('[role="radiogroup"]')) continue;
    if (isViableCandidate(candidateView(element, activeComposer))) targets.push(element);
  }
  return targets;
}

function topLevelFact(element: HTMLElement): TopLevelFact {
  const reserved = RESERVED_CONTROLS.find((control) => matchesReservedControl(element, control));
  return {
    reservedChar: reserved?.char ?? null,
    isThreadRow: element.matches(THREAD_ROW_SELECTOR),
  };
}

function dropdownScopeKind(trigger: HTMLElement): ScopedKind {
  if (trigger.matches('[data-app-composer] button[aria-label^="Permission mode"]')) {
    return "permission";
  }
  return "generic";
}

function scopedFact(kind: ScopedKind, element: HTMLElement): ScopedFact {
  if (kind === "permission") {
    return { role: isTextEntry(element) ? "other" : "permission" };
  }
  return { role: "other" };
}

/** Resolve only the native pickers whose options intentionally have no hints. */
const NATIVE_PICKER_CONTROLS = RESERVED_CONTROLS.filter((control) => "nativePicker" in control);

function nativePickerPopups(): HTMLElement[] {
  return NATIVE_PICKER_CONTROLS.flatMap((control) =>
    Array.from(document.querySelectorAll<HTMLElement>(control.selector)).flatMap((trigger) => {
      const id = trigger.getAttribute("aria-controls");
      const popup = id ? document.getElementById(id) : null;
      return popup && popup.getAttribute("data-state") !== "closed" ? [popup] : [];
    }),
  );
}

const modalOpen = (): boolean => document.querySelector(OPEN_MODAL_SELECTOR) !== null;

/**
 * Whether Escape is for something over the composer rather than the start of a sequence: an
 * open native picker, or an open modal dialog (a plugin's editor, bb's lightbox), whose Escape
 * steps back inside it and whose next letter is its own shortcut. A composer inside the modal
 * (source-control's Fix dialog) still takes the sequence; one behind it does not.
 */
function escapeBelongsElsewhere(target: Element | null): boolean {
  const modalOwnsKeys =
    modalOpen() && target?.closest(COMPOSER_SELECTOR)?.closest(OPEN_MODAL_SELECTOR) == null;
  return modalOwnsKeys || nativePickerPopups().length > 0;
}

/**
 * Runs a provider shortcut from an Escape sequence. It changes the page's composer, which an open
 * modal covers, so it waits for the modal to close.
 */
function runPageShortcut(action: ProviderShortcut): boolean {
  return !modalOpen() && runProviderShortcut(action);
}

function findPopupRoot(trigger: HTMLElement): HTMLElement | null {
  const id = trigger.getAttribute("aria-controls");
  const controlled = id ? document.getElementById(id) : null;
  if (controlled) return controlled;
  const popups = document.querySelectorAll<HTMLElement>('[role="menu"], [role="listbox"]');
  return popups.item(popups.length - 1);
}

function createMarker(): HTMLElement {
  const marker = document.createElement("div");
  marker.className = "vimium-hint-marker";
  return marker;
}

/**
 * Positions every marker in one pass: read the target rects, the safe-area insets
 * (the layer pads itself by them), and the marker sizes together, then write. A
 * marker never sits under the notch or home indicator or on top of another.
 */
function positionMarkers(layer: HTMLElement, hints: readonly Hint[]): void {
  const style = window.getComputedStyle(layer);
  const bounds = {
    left: Number.parseFloat(style.paddingLeft) || 0,
    top: Number.parseFloat(style.paddingTop) || 0,
    right: window.innerWidth - (Number.parseFloat(style.paddingRight) || 0),
    bottom: window.innerHeight - (Number.parseFloat(style.paddingBottom) || 0),
  };
  const boxes = hints.map((hint) => {
    const rect = hint.target.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      width: hint.marker.offsetWidth,
      height: hint.marker.offsetHeight,
      pinned: hint.label.length === 1,
    };
  });
  const placements = placeMarkers(boxes, bounds);
  for (const [index, hint] of hints.entries()) {
    const placement = placements[index];
    if (!placement) continue;
    hint.marker.style.left = `${placement.left}px`;
    hint.marker.style.top = `${placement.top}px`;
  }
}

function renderMarker(hint: Hint, typedCount: number): void {
  const typedSpan = document.createElement("span");
  typedSpan.className = "vimium-hint-typed";
  typedSpan.textContent = hint.label.slice(0, typedCount);
  const restSpan = document.createElement("span");
  restSpan.textContent = hint.label.slice(typedCount);
  hint.marker.replaceChildren(typedSpan, restSpan);
}

function isTextEntry(target: HTMLElement): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target.isContentEditable) return true;
  if (target.getAttribute("role") === "textbox") return true;
  if (target instanceof HTMLInputElement) return !NON_TEXT_INPUT_TYPES.has(target.type);
  return false;
}

function activate(target: HTMLElement): void {
  if (isTextEntry(target)) {
    target.focus();
    return;
  }
  if (typeof target.focus === "function") target.focus({ preventScroll: true });
  const rect = target.getBoundingClientRect();
  const init: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
    button: 0,
    detail: 1,
  };
  // The leading pointermove matters: Radix ignores an item's pointerup until
  // the pointer has moved after the gesture that opened its popup.
  const sequence = ["pointermove", "pointerdown", "mousedown", "pointerup", "mouseup", "click"];
  for (const type of sequence) {
    const event =
      type.startsWith("pointer") && typeof PointerEvent === "function"
        ? new PointerEvent(type, { ...init, pointerId: 1, isPrimary: true, pointerType: "mouse" })
        : new MouseEvent(type, init);
    target.dispatchEvent(event);
  }
}

interface PollOptions {
  readonly signal: AbortSignal;
  readonly intervalMs: number;
  /** Delay before the first attempt; defaults to intervalMs. */
  readonly initialDelayMs?: number;
  readonly maxAttempts?: number;
  /** Run the first attempt synchronously. */
  readonly immediate?: boolean;
  /** One attempt; return true when polling should stop. */
  readonly step: (attempt: number) => boolean;
  /** Runs once when maxAttempts pass without step returning true. */
  readonly onExhausted?: () => void;
}

/**
 * Retries `step` on a timer until it returns true, the attempts run out, the
 * signal aborts, or the returned cancel function runs. Popups portal in and
 * animate after a click, so most follow-ups poll briefly rather than observe.
 */
function pollUntil({
  signal,
  intervalMs,
  initialDelayMs = intervalMs,
  maxAttempts = Number.POSITIVE_INFINITY,
  immediate = false,
  step,
  onExhausted,
}: PollOptions): () => void {
  let timer: number | null = null;
  let cancelled = false;
  let attempt = 0;

  const cancel = (): void => {
    cancelled = true;
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  const tick = (): void => {
    timer = null;
    if (cancelled || signal.aborted) return;
    attempt += 1;
    if (step(attempt)) return;
    if (attempt >= maxAttempts) {
      onExhausted?.();
      return;
    }
    timer = window.setTimeout(tick, intervalMs);
  };

  if (immediate) tick();
  else timer = window.setTimeout(tick, initialDelayMs);
  return cancel;
}

type ActiveMode = Extract<HintMode, { kind: "active" }>;

/** The mutable state one mounted content script shares across its handlers. */
interface LinkHintsState {
  readonly signal: AbortSignal;
  readonly scroller: Scroller;
  readonly archiveUndo: ReturnType<typeof mountArchiveUndo>;
  mode: HintMode;
  container: HTMLElement | null;
  /** Stops the scoped prompt's popup watch; null for a whole-screen prompt. */
  cancelPopupWatch: (() => void) | null;
  /** True while dispatchEscape's own synthetic Escape is in flight. */
  dismissingLayer: boolean;
  /** Until this time, the next key may complete an Escape sequence. */
  escapePrefixUntil: number;
  /** The held key of the last Escape sequence, so its repeats are swallowed. */
  sequenceKey: string | null;
  /** Disarms the guard that keeps a newly opened thread's composer from taking focus. */
  cancelComposerGuard: (() => void) | null;
}

// The keys that may sit between Escape and a sequence key without breaking it.
const SEQUENCE_MODIFIER_KEYS = new Set(["Shift", "Control", "Meta", "Alt"]);

// What the key after Escape runs.
const SEQUENCE_ACTIONS = new Map<string, "agentation" | ProviderShortcut>([
  ["a", "agentation"],
  ["m", "provider"],
  ["r", "reasoning"],
  [";", "speed"],
]);

function isPlainSearchKey(event: KeyboardEvent): boolean {
  return event.key === "s" && !event.shiftKey && !hasCommandModifier(event);
}

function hasCommandModifier(event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey">): boolean {
  return event.ctrlKey || event.metaKey || event.altKey;
}

/** Claims a keydown from the page and from every later listener. */
function swallow(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function exit(state: LinkHintsState): void {
  state.cancelPopupWatch?.();
  state.cancelPopupWatch = null;
  state.mode = { kind: "idle" };
  state.container?.remove();
  state.container = null;
}

function exitIfActive(state: LinkHintsState): void {
  if (state.mode.kind === "active") exit(state);
}

function show(
  state: LinkHintsState,
  targets: readonly HTMLElement[],
  labels: readonly string[],
  scopeRoot: HTMLElement | null,
  refocusComposer: boolean,
  scopeKind: ScopedKind,
): void {
  state.escapePrefixUntil = 0;
  const layer = document.createElement("div");
  layer.className = "vimium-hint-layer";
  layer.setAttribute("data-vimium-hints", "");
  // The labels are keyboard targets drawn over the page, not page content.
  layer.setAttribute("aria-hidden", "true");
  const hints = targets.map((target, index): Hint => {
    const hint: Hint = { label: labels[index] ?? "", target, marker: createMarker() };
    renderMarker(hint, 0);
    layer.appendChild(hint.marker);
    return hint;
  });
  document.body.appendChild(layer);
  positionMarkers(layer, hints);
  state.container = layer;
  state.mode = { kind: "active", hints, typed: "", scopeRoot, refocusComposer, scopeKind };
  if (scopeRoot !== null) watchPopup(state, scopeRoot);
}

function enterTopLevel(state: LinkHintsState): boolean {
  const targets = collectTargets(document);
  if (targets.length === 0) return false;
  show(state, targets, assignTopLevelLabels(targets.map(topLevelFact)), null, false, "generic");
  return true;
}

function enterScoped(
  state: LinkHintsState,
  root: HTMLElement,
  refocusComposer: boolean,
  scopeKind: ScopedKind,
): boolean {
  const targets = collectTargets(root);
  if (targets.length === 0) return false;
  const labels = assignScopedLabels(
    scopeKind,
    targets.map((target) => scopedFact(scopeKind, target)),
  );
  show(state, targets, labels, root, refocusComposer, scopeKind);
  return true;
}

// The force chord means the whole screen, but an open popup layer aria-hides
// everything outside itself, so a prompt over one would only find its own
// controls. Radix layers dismiss on a document-level Escape; send one, wait
// for the layers to unmount, then prompt. With no layer open this stays
// synchronous. If a layer refuses to close, prompt anyway.
function enterTopLevelDismissing(state: LinkHintsState): boolean {
  const layers = [...document.querySelectorAll<HTMLElement>(OPEN_LAYER_SELECTOR)];
  if (layers.length === 0) return enterTopLevel(state);
  dispatchEscape(state);
  pollUntil({
    signal: state.signal,
    intervalMs: 60,
    maxAttempts: 8,
    step: (attempt) => {
      if (state.mode.kind !== "idle") return true;
      if (!layers.some((layer) => layer.isConnected)) {
        enterTopLevel(state);
        return true;
      }
      if (attempt % 3 === 0) dispatchEscape(state);
      return false;
    },
    onExhausted: () => {
      if (state.mode.kind === "idle") enterTopLevel(state);
    },
  });
  return true;
}

function dispatchEscape(state: LinkHintsState): void {
  state.dismissingLayer = true;
  document.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
  state.dismissingLayer = false;
}

// A click outside or an app-level Escape unmounts the popup without any key
// reaching the hint listener, so a scoped prompt has to see the removal
// itself.
function watchPopup(state: LinkHintsState, root: HTMLElement): void {
  state.cancelPopupWatch = pollUntil({
    signal: state.signal,
    intervalMs: 100,
    step: () => {
      if (root.isConnected) return false;
      exitIfActive(state);
      return true;
    },
  });
}

const PALETTE_POLL_INTERVAL_MS = 60;
const PALETTE_LOAD_DEADLINE_MS = 10_000;

/**
 * The one Search threads request waiting on the Quick palette. A repeated `s`
 * joins it until its deadline; any other key, a dismissal, or another palette
 * cancels it, so a late drill-in never lands in a palette the user asked for.
 */
let pendingThreadSearch: {
  readonly signal: AbortSignal;
  readonly startedAt: number;
  readonly cancel: () => void;
} | null = null;

function cancelThreadSearch(): void {
  const pending = pendingThreadSearch;
  pendingThreadSearch = null;
  pending?.cancel();
}

function openThreadSearch(state: LinkHintsState): boolean {
  const control = findControl(reservedControl("search").selector);
  if (control) {
    cancelThreadSearch();
    activate(control);
    return true;
  }
  if (
    pendingThreadSearch !== null &&
    !pendingThreadSearch.signal.aborted &&
    Date.now() - pendingThreadSearch.startedAt < PALETTE_LOAD_DEADLINE_MS
  ) {
    return true;
  }
  cancelThreadSearch();

  // A custom sidebar can omit BB's search button. The SDK exposes no app
  // command dispatcher, so use the user's Quick palette shortcut and select
  // its host-owned Search threads action once the palette mounts.
  const mac = /Mac|iPhone|iPad/u.test(navigator.platform);
  const target = document.activeElement ?? document.body;
  const opened = !target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "k",
      code: "KeyK",
      metaKey: mac,
      ctrlKey: !mac,
      bubbles: true,
      cancelable: true,
    }),
  );
  if (!opened) return false;

  // bb loads the palette's dialog and then its body as separate chunks on
  // first use (#9247). A cold load can take seconds, while the body chunk's
  // placeholder already shows the search field, so wait for the option itself,
  // in the dialog this request opened. The deadline is wall-clock time, so a
  // timer that fires late after a stall still expires.
  const startedAt = Date.now();
  let dialog: Element | null = null;
  const settle = (): true => {
    if (pendingThreadSearch === request) pendingThreadSearch = null;
    return true;
  };
  const request = {
    signal: state.signal,
    startedAt,
    cancel: pollUntil({
      signal: state.signal,
      intervalMs: PALETTE_POLL_INTERVAL_MS,
      initialDelayMs: 0,
      maxAttempts: Math.ceil(PALETTE_LOAD_DEADLINE_MS / PALETTE_POLL_INTERVAL_MS) + 1,
      step: () => {
        if (Date.now() - startedAt >= PALETTE_LOAD_DEADLINE_MS) return settle();
        const palette = findPaletteSearchThreadsOption();
        if (palette.kind === "closed") return dialog === null ? false : settle();
        dialog ??= palette.dialog;
        if (palette.dialog !== dialog) return settle();
        if (palette.kind === "loading") return false;
        if (palette.kind === "ready") activate(palette.option);
        return settle();
      },
      onExhausted: settle,
    }),
  };
  pendingThreadSearch = request;
  return true;
}

type PaletteSearchThreads =
  | { readonly kind: "closed" }
  | { readonly kind: "typing" | "loading"; readonly dialog: Element }
  | { readonly kind: "ready"; readonly dialog: Element; readonly option: HTMLElement };

/**
 * The Quick palette's state for a Search threads drill-in: "closed" while no
 * palette in commands mode is open, "typing" when the user already typed a
 * query, which leaves the palette alone, "loading" while it shows no drill-in
 * yet, and "ready" with the drill-in option.
 */
function findPaletteSearchThreadsOption(): PaletteSearchThreads {
  const input = document.querySelector<HTMLInputElement>(
    '[role="dialog"] input[aria-label="Search commands"]',
  );
  if (!input) return { kind: "closed" };
  const dialog = input.closest('[role="dialog"]') ?? input;
  if (input.value !== "") return { kind: "typing", dialog };
  const option = [
    ...dialog.querySelectorAll<HTMLElement>('[role="option"][data-palette-action-kind="drill-in"]'),
  ].find((candidate) => candidate.textContent?.trim().startsWith("Search threads"));
  return option ? { kind: "ready", dialog, option } : { kind: "loading", dialog };
}

function focusComposer(): boolean {
  const textbox = document.querySelector<HTMLElement>(COMPOSER_TEXTBOX_SELECTOR);
  if (textbox === null) return false;
  textbox.focus();
  return true;
}

function openCheatsheet(): boolean {
  if (bbNavigation === null) return false;
  bbNavigation.openCheatsheet();
  return true;
}

function pressControl(state: LinkHintsState, selector: string): boolean {
  const control = findControl(selector);
  if (control === null) return false;
  activate(control);
  if (!isTextEntry(control) && opensDropdown(control)) scheduleReprompt(state, control);
  return true;
}

/** How long after opening a thread its composer's autofocus is undone. */
const COMPOSER_GUARD_MS = 1000;

/**
 * Opens a thread without handing the keyboard to its composer. bb focuses a newly
 * opened thread's composer, so a second `]` would type into that thread's draft.
 * When the user started outside a text field, the first composer focus within a
 * second is undone. The next key or pointer press disarms the guard, so `]` then
 * `i` still focuses the composer.
 */
function withComposerGuard(state: LinkHintsState, open: () => boolean): boolean {
  state.cancelComposerGuard?.();
  const active = document.activeElement;
  const startedInField = active instanceof HTMLElement && isTextEntry(active);
  const opened = open();
  if (!opened || startedInField) return opened;
  const onFocusIn = (event: FocusEvent): void => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.closest(COMPOSER_SELECTOR) === null) return;
    if (!isTextEntry(target)) return;
    target.blur();
    cancel();
  };
  const timer = window.setTimeout(() => cancel(), COMPOSER_GUARD_MS);
  const cancel = (): void => {
    window.clearTimeout(timer);
    window.removeEventListener("focusin", onFocusIn, true);
    window.removeEventListener("pointerdown", cancel, true);
    state.signal.removeEventListener("abort", cancel);
    if (state.cancelComposerGuard === cancel) state.cancelComposerGuard = null;
  };
  window.addEventListener("focusin", onFocusIn, true);
  window.addEventListener("pointerdown", cancel, true);
  state.signal.addEventListener("abort", cancel, { once: true });
  state.cancelComposerGuard = cancel;
  return true;
}

function stepThread(step: -1 | 1): boolean {
  const rows = collectThreadRows();
  const index = adjacentThreadIndex(
    rows.map((row) => row.id),
    threadIdFromPath(window.location.pathname),
    step,
  );
  const row = index === null ? undefined : rows[index];
  if (row === undefined) return false;
  if (row.element) {
    activate(row.element);
    return true;
  }
  if (bbNavigation === null) return false;
  bbNavigation.openThread(row.id);
  return true;
}

function settleActiveThread(): boolean {
  const activeId = threadIdFromPath(window.location.pathname);
  if (activeId === null) return false;
  const row = threadRowToSettle(activeId);
  const settle = row?.element?.parentElement?.querySelector<HTMLElement>(SETTLE_BUTTON_SELECTOR);
  if (!settle) return false;
  activate(settle);
  return true;
}

/** Vimium's own cheatsheet page, which `j`/`k` scroll when no conversation is open. */
const CHEATSHEET_SCROLLER_SELECTOR = "[data-vimium-cheatsheet]";

function scrollConversation(scroller: Scroller, motion: ScrollMotion): boolean {
  const area =
    findConversationScrollArea() ??
    document.querySelector<HTMLElement>(CHEATSHEET_SCROLLER_SELECTOR);
  if (area === null) return false;
  if (motion !== "bottom") {
    // bb's bottom-anchored scroll body only treats a scroll as the user
    // leaving the bottom when it saw recent wheel, touch, pointer, or
    // arrow-key intent; without one a `k` during a streaming reply snaps
    // back to the bottom on the next chunk. A synthetic wheel is exactly
    // how bb classifies a mouse wheel. `J` needs none: landing on the
    // max scrollTop makes bb's own handler re-attach to the bottom.
    area.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: motion === "down" ? SCROLL_STEP_PX : -SCROLL_STEP_PX,
        bubbles: true,
      }),
    );
  }
  const amount = scrollAmountFor(motion, {
    scrollTop: area.scrollTop,
    scrollHeight: area.scrollHeight,
    clientHeight: area.clientHeight,
  });
  if (amount !== 0) {
    if (prefersReducedMotion()) area.scrollBy({ top: amount, behavior: "instant" });
    else scroller.scrollBy(area, amount, motion !== "bottom");
  }
  return true;
}

// A direct key does what its hint would: press the control, and follow a
// dropdown into a scoped prompt so the pick is one more key away. True when
// the key did something, so the caller knows whether to swallow it.
function runDirectShortcut(state: LinkHintsState, shortcut: DirectShortcut): boolean {
  switch (shortcut.kind) {
    case "hints":
      return state.mode.kind === "idle" && enterTopLevel(state);
    case "model-selection":
      return runProviderShortcut(shortcut.action);
    case "undo-archive":
      return state.archiveUndo.undoLatest();
    case "focus-composer":
      return focusComposer();
    case "thread-search":
      return openThreadSearch(state);
    case "cheatsheet":
      return openCheatsheet();
    case "control":
      return pressControl(state, shortcut.selector);
    case "thread-step":
      return withComposerGuard(state, () => stepThread(shortcut.step));
    case "settle-thread":
      return settleActiveThread();
    case "scroll":
      return scrollConversation(state.scroller, shortcut.motion);
  }
}

function applyTyped(state: LinkHintsState, typed: string): void {
  if (state.mode.kind !== "active") return;
  state.mode = { ...state.mode, typed };
  for (const hint of state.mode.hints) {
    const matches = hint.label.startsWith(typed);
    hint.marker.style.display = matches ? "" : "none";
    if (matches) renderMarker(hint, typed.length);
  }
}

// Agentation's sidebar footer action. bb keys the footer item by plugin and action id,
// which survive a relabel; the button's name has changed more than once.
const AGENTATION_LAUNCHER_SELECTOR =
  '[data-footer-item="plugin:agentation/toggle-toolbar"] [data-sidebar="menu-button"]';

function openAgentation(state: LinkHintsState): boolean {
  const toolbar = document
    .querySelector("agentation-toolbar")
    ?.shadowRoot?.querySelector<HTMLElement>("[data-agentation-toolbar]");
  if (toolbar && toolbar.style.display !== "none") return true;
  return pressControl(state, AGENTATION_LAUNCHER_SELECTOR);
}

/** True when the key may start or finish an Escape sequence: not in a terminal or a non-composer field. */
function acceptsEscapeSequence(event: KeyboardEvent, target: Element | null): boolean {
  return (
    !target?.closest(".xterm") &&
    (!isEditableEvent(event) || target?.closest(COMPOSER_SELECTOR) !== null)
  );
}

/** True for a bare Escape that arms the sequence prefix. */
function startsEscapeSequence(
  state: LinkHintsState,
  event: KeyboardEvent,
  acceptsSequence: boolean,
  target: Element | null,
): boolean {
  return (
    !state.dismissingLayer &&
    acceptsSequence &&
    state.mode.kind === "idle" &&
    event.key === "Escape" &&
    !hasCommandModifier(event) &&
    !event.repeat &&
    // Last: this scans the document, and every other key fails a test above.
    !escapeBelongsElsewhere(target)
  );
}

/** Runs the action of a bare sequence key; true when it did something. */
function runSequenceAction(state: LinkHintsState, event: KeyboardEvent): boolean {
  const action = SEQUENCE_ACTIONS.get(event.key);
  if (action === undefined || hasCommandModifier(event) || event.repeat) return false;
  return action === "agentation" ? openAgentation(state) : runPageShortcut(action);
}

/**
 * Tracks Escape sequences: Escape, then a, m, r, or `;` within 1.5s. True when
 * the keydown ran a sequence action or repeats its held key, and was swallowed.
 */
function consumeEscapeSequence(
  state: LinkHintsState,
  event: KeyboardEvent,
  target: Element | null,
): boolean {
  const acceptsSequence = acceptsEscapeSequence(event, target);
  if (!acceptsSequence) state.escapePrefixUntil = 0;
  if (acceptsSequence && event.repeat && event.key === state.sequenceKey) {
    swallow(event);
    return true;
  }
  if (!event.repeat) state.sequenceKey = null;
  if (startsEscapeSequence(state, event, acceptsSequence, target)) {
    state.escapePrefixUntil = Date.now() + 1500;
    return false;
  }
  if (SEQUENCE_MODIFIER_KEYS.has(event.key)) return false;
  const prefixed = Date.now() < state.escapePrefixUntil;
  state.escapePrefixUntil = 0;
  if (!acceptsSequence || !prefixed || !runSequenceAction(state, event)) return false;
  state.sequenceKey = event.key;
  exitIfActive(state);
  swallow(event);
  return true;
}

function onIdleKeydown(state: LinkHintsState, event: KeyboardEvent): void {
  // Idle, Vimium's own keys are the scroll keys; bb dispatches the rest.
  const shortcut = directShortcutFor({
    key: event.key,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    editableTarget: isEditableEvent(event),
  });
  // An open native picker keeps every key. Finding one scans the document, so look only for
  // a key Vimium would otherwise act on: typing in the composer never is one.
  if (shortcut === null || nativePickerPopups().length > 0) return;
  // A scroll with no conversation to move leaves the key to bb.
  if (!runDirectShortcut(state, shortcut)) return;
  swallow(event);
}

function onActiveKeydown(state: LinkHintsState, mode: ActiveMode, event: KeyboardEvent): void {
  if (hasCommandModifier(event)) {
    // Any other chord belongs to the browser or to bb; exit without swallowing it.
    exit(state);
    return;
  }
  const action = activeTransition(
    mode.hints.map((hint) => hint.label),
    mode.typed,
    event.key,
  );
  if (action.kind === "ignore") return;
  swallow(event);
  if (action.kind === "exit") {
    exit(state);
    return;
  }
  if (action.kind === "retype") {
    applyTyped(state, action.typed);
    return;
  }
  pickHint(state, mode, action.label);
}

/** Activates the hint the typed label names, then follows any dropdown or scope it leaves open. */
function pickHint(state: LinkHintsState, mode: ActiveMode, label: string): void {
  const chosen = mode.hints.find((hint) => hint.label === label);
  const { scopeRoot, refocusComposer, scopeKind } = mode;
  exit(state);
  if (!chosen) return;
  if (chosen.target.matches(THREAD_ROW_SELECTOR)) {
    withComposerGuard(state, () => {
      activate(chosen.target);
      return true;
    });
    return;
  }
  activate(chosen.target);
  if (isTextEntry(chosen.target)) return;
  if (opensDropdown(chosen.target)) {
    scheduleReprompt(state, chosen.target);
    return;
  }
  if (scopeRoot !== null) afterScopedPick(state, scopeRoot, refocusComposer, scopeKind);
}

function onKeydown(state: LinkHintsState, event: KeyboardEvent): void {
  const originalTarget = event.composedPath()[0] ?? event.target;
  const target = originalTarget instanceof Element ? originalTarget : document.activeElement;
  // Any key but another plain `s`, which joins it, is newer than a Search
  // threads drill-in still waiting on the palette. Vimium's own Ctrl+K goes out
  // before its request is stored.
  if (pendingThreadSearch !== null && !isPlainSearchKey(event)) cancelThreadSearch();
  // A key after a thread step is the user's own next move; their composer focus stands.
  // A lone modifier is not a move yet.
  if (!SEQUENCE_MODIFIER_KEYS.has(event.key)) state.cancelComposerGuard?.();
  if (consumeEscapeSequence(state, event, target)) return;
  state.scroller.noteKeydown({ code: event.code, repeat: event.repeat });
  if (isForceChord(event)) {
    exit(state);
    if (enterTopLevelDismissing(state)) swallow(event);
    return;
  }
  const mode = state.mode;
  if (mode.kind === "idle") onIdleKeydown(state, event);
  else onActiveKeydown(state, mode, event);
}

// The popup portals in and animates open after the click, so poll briefly
// and reprompt with hints scoped to it once it holds viable options.
function scheduleReprompt(state: LinkHintsState, trigger: HTMLElement): void {
  if (NATIVE_PICKER_CONTROLS.some((control) => trigger.matches(control.selector))) return;
  const refocusComposer = trigger.closest(COMPOSER_SELECTOR) !== null;
  const scopeKind = dropdownScopeKind(trigger);
  // The popup scales and slides in after it mounts. Markers measured mid-animation
  // land between items, so wait until two polls agree on its box, up to ~250ms.
  let lastBox: string | null = null;
  let settlingPolls = 0;
  pollUntil({
    signal: state.signal,
    intervalMs: 60,
    maxAttempts: 14,
    step: () => {
      if (state.mode.kind !== "idle") return true;
      const root = findPopupRoot(trigger);
      if (!root) return false;
      const rect = root.getBoundingClientRect();
      const box = `${rect.left},${rect.top},${rect.width},${rect.height}`;
      const moving = box !== lastBox && settlingPolls < 4;
      lastBox = box;
      settlingPolls += 1;
      if (moving) return false;
      return enterScoped(state, root, refocusComposer, scopeKind);
    },
  });
}

// A pick from a popup either closes it or leaves it open. Follow the popup —
// once it closes, hand focus back to the composer when the trigger came from
// there; while it stays open, re-prompt scoped to it.
function afterScopedPick(
  state: LinkHintsState,
  popup: HTMLElement,
  refocusComposer: boolean,
  scopeKind: ScopedKind,
): void {
  pollUntil({
    signal: state.signal,
    intervalMs: 80,
    maxAttempts: 6,
    step: () => {
      if (state.mode.kind !== "idle") return true;
      if (popup.isConnected) return false;
      if (refocusComposer) assertComposerFocus(state);
      return true;
    },
    onExhausted: () => {
      if (state.mode.kind === "idle") enterScoped(state, popup, refocusComposer, scopeKind);
    },
  });
}

// Radix hands focus back to the trigger as its popup closes, so a single
// focus() would be stolen right back; restate the composer's claim for a
// few ticks.
function assertComposerFocus(state: LinkHintsState): void {
  pollUntil({
    signal: state.signal,
    intervalMs: 80,
    maxAttempts: 6,
    immediate: true,
    step: () => {
      const textbox = document.querySelector<HTMLElement>(COMPOSER_TEXTBOX_SELECTOR);
      if (!textbox) return true;
      if (document.activeElement !== textbox) textbox.focus();
      return false;
    },
  });
}

function onKeyup(state: LinkHintsState, event: KeyboardEvent): void {
  if (state.sequenceKey === event.key) state.sequenceKey = null;
  state.scroller.noteKeyup(event.code);
}

function onBlur(state: LinkHintsState): void {
  state.escapePrefixUntil = 0;
  state.sequenceKey = null;
  state.scroller.cancel();
  exitIfActive(state);
}

// Markers are pinned to rects measured at entry, so a scroll that moves a
// hinted target makes them stale — but the timeline's streaming auto-scroll
// moves no hint (it is a quiet zone) and must not dismiss the prompt. A
// window scroll reaches here with the document as target and always exits.
function onScroll(state: LinkHintsState, event: Event): void {
  if (state.mode.kind !== "active") return;
  const scrolled = event.target;
  if (
    scrolled instanceof Element &&
    !state.mode.hints.some((hint) => scrolled.contains(hint.target))
  ) {
    return;
  }
  exit(state);
}

export function mountLinkHints(context: PluginContentScriptContext): PluginContentScriptDisposer {
  const state: LinkHintsState = {
    signal: context.signal,
    scroller: createScroller(),
    archiveUndo: mountArchiveUndo(),
    mode: { kind: "idle" },
    container: null,
    cancelPopupWatch: null,
    dismissingLayer: false,
    escapePrefixUntil: 0,
    sequenceKey: null,
    cancelComposerGuard: null,
  };
  const runner = (shortcut: DirectShortcut): boolean => runDirectShortcut(state, shortcut);
  const { signal } = context;
  const cleanup = (): void => {
    if (commandRunner === runner) commandRunner = null;
    if (pendingThreadSearch?.signal === signal) cancelThreadSearch();
    state.archiveUndo.dispose();
    exit(state);
  };
  commandRunner = runner;
  signal.addEventListener("abort", cleanup, { once: true });
  window.addEventListener("keydown", (event) => onKeydown(state, event), { capture: true, signal });
  window.addEventListener(
    "click",
    () => {
      state.escapePrefixUntil = 0;
    },
    { capture: true, signal },
  );
  window.addEventListener("keyup", (event) => onKeyup(state, event), { capture: true, signal });
  window.addEventListener("scroll", (event) => onScroll(state, event), { capture: true, signal });
  window.addEventListener("resize", () => exitIfActive(state), { signal });
  window.addEventListener("blur", () => onBlur(state), { signal });

  return cleanup;
}
