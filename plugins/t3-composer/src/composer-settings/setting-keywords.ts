import type {
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
  ComposerMention,
  ComposerSelection,
} from "@get-bb/plugin-sdk/app";

// Typing an exact setting keyword such as `#opus`, `#high`, `#full`, `#bb-plugins`, `#dev-pc`
// or its short form `#dpc` and then a space sets that picker and removes the keyword. Other `#`
// words stay as typed.

type PermissionMode = NonNullable<ComposerSelection["permissionMode"]>;

const PERMISSION_KEYWORDS: Record<string, PermissionMode> = {
  auto: "auto",
  approve: "auto",
  full: "full",
  edits: "accept-edits",
};

/** A project or machine a `#` word can name. */
export interface KeywordPlace {
  id: string;
  name: string;
}

export interface KeywordMachine extends KeywordPlace {
  /** Whether the machine is connected; an offline one is named but refused. */
  connected: boolean;
}

/**
 * What a word is matched against. A list left undefined has not loaded, or its last read failed;
 * a word that a list still unloaded could claim is no keyword yet, so it stays in the text.
 */
export interface KeywordSources {
  /** Reasoning level ids the listed providers offer, such as `low` or `xhigh`. */
  reasoningLevels?: ReadonlySet<string>;
  /** Starred models, with their display names once BB has listed them. */
  starredModels?: readonly { providerId: string; model: string; label?: string }[];
  /** The projects the new-thread project picker offers. */
  projects?: readonly KeywordPlace[];
  /** The machines the new-thread machine picker lists, offline ones included. */
  machines?: readonly KeywordMachine[];
  /** Whether this composer can change its project and machine: a new thread's can. */
  placementEditable?: boolean;
}

/**
 * What a keyword asks for: picker values, a machine to resolve to an environment, or an error.
 * `place` marks a project or machine request, whose word stays in the draft until it lands.
 */
export type KeywordRequest =
  | { selection: ComposerSelection; place?: true }
  | { machine: KeywordMachine; place: true }
  | { error: string; place?: true };

export interface KeywordMatch {
  word: string;
  /** The keyword's range in the draft, `#` included. */
  from: number;
  to: number;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}.]+/u)
    .filter(Boolean);
}

/** A number such as `#5` is an issue or a version, never a setting. */
function hasLetter(word: string) {
  return /\p{L}/u.test(word);
}

/** Starred models named by `word`: by their full id, else by one word of their id or display name. */
function starredModelsNamed(word: string, starred: NonNullable<KeywordSources["starredModels"]>) {
  const exact = starred.filter((entry) => entry.model.toLowerCase() === word);
  return exact.length > 0
    ? exact
    : starred.filter((entry) => words(`${entry.model} ${entry.label ?? ""}`).includes(word));
}

/**
 * The one model every other match is a version of or built on, as `fusion-claude-opus-5-5-medium`
 * is on `claude-opus-5-6`: with every version read as `#`, its id's words run inside each of
 * their ids. Of several versions the newest wins, and of one model under several providers the
 * first starred. Ids decide, not display names, so the answer is the same before and after BB
 * lists the models.
 */
function baseModel<Model extends { model: string }>(models: readonly Model[]) {
  const ids = models.map((entry) => {
    // `-claude-opus-5-6-`, without a release date, which is no version.
    const id = `-${words(entry.model).join("-").replaceAll(".", "-")}-`;
    return id.replace(/-\d{4}-?\d\d-?\d\d(?=-)/g, "");
  });
  const families = ids.map((id) => id.replace(/\d+(-\d+)*(?=-)/g, "#"));
  let newest = -1;
  families.forEach((family, index) => {
    if (!families.every((other) => other.includes(family))) return;
    if (newest < 0 || ids[index].localeCompare(ids[newest], "en", { numeric: true }) > 0) {
      newest = index;
    }
  });
  return models[newest];
}

/**
 * Projects or machines named by `word`: an exact id or name wins outright, so `#bb` picks a
 * project named `bb` beside `bb-plugins`; otherwise every one with `word` as a word of its name.
 */
function placesNamed<Place extends KeywordPlace>(word: string, places: readonly Place[]) {
  if (!hasLetter(word)) return [];
  const exact = places.filter(
    (place) => place.id.toLowerCase() === word || place.name.toLowerCase() === word,
  );
  return exact.length > 0 ? exact : places.filter((place) => words(place.name).includes(word));
}

/**
 * The short form of a machine's name: the first letter of each word but the last, then the whole
 * last word, as `dpc` is for `Dev PC`. A name of one word has none; `Scott's` is one word.
 */
function shortForm(name: string) {
  const parts = words(name.replace(/['’]/g, ""));
  const last = parts.pop();
  return parts.length > 0 ? parts.map((part) => [...part][0]).join("") + last : null;
}

/** At most three names, so an error stays one short line. */
function someNames(places: readonly { name: string }[]) {
  const names = places.slice(0, 3).map((place) => place.name);
  return places.length > 3 ? `${names.join(", ")}, …` : names.join(", ");
}

/** What a project or machine keyword asks for, once neither kind is ambiguous. */
function placeRequest(
  word: string,
  projects: readonly KeywordPlace[],
  machines: readonly KeywordMachine[],
  editable: boolean,
): KeywordRequest | null {
  if (projects.length > 0 && machines.length > 0) {
    return {
      error: `#${word} names both a project and a machine: ${someNames([...projects, ...machines])}.`,
      place: true,
    };
  }
  const kind = projects.length > 0 ? "project" : "machine";
  const places = projects.length > 0 ? projects : machines;
  if (places.length === 0) return null;
  if (places.length > 1)
    return { error: `#${word} matches more than one ${kind}: ${someNames(places)}.`, place: true };
  if (!editable) return { error: `Only a new thread can change its ${kind}.`, place: true };
  if (projects.length > 0) return { selection: { projectId: projects[0].id }, place: true };
  const machine = machines[0];
  return machine.connected
    ? { machine, place: true }
    : { error: `${machine.name} is offline.`, place: true };
}

/**
 * What a keyword sets, or null when it names no setting: a permission mode, then a reasoning
 * level, then a starred model, then a project or a machine. Several starred models may match
 * when all are versions of one model or built on it; its newest version is set. A word is
 * decided only once every list that comes before its match has loaded, so a list still loading
 * never lets a later kind claim a word an earlier one would have, and a project or machine name
 * never changes what an existing keyword does. A machine's short form counts only for a word
 * that nothing else claims.
 */
export function keywordSelection(word: string, sources: KeywordSources): KeywordRequest | null {
  const keyword = word.toLowerCase();
  if (Object.hasOwn(PERMISSION_KEYWORDS, keyword)) {
    return { selection: { permissionMode: PERMISSION_KEYWORDS[keyword] } };
  }
  // A number such as `#5` is an issue or a version, never a setting.
  if (!hasLetter(keyword)) return null;
  if (!sources.reasoningLevels) return null;
  if (sources.reasoningLevels.has(keyword)) return { selection: { reasoningLevel: keyword } };
  if (!sources.starredModels) return null;
  const models = starredModelsNamed(keyword, sources.starredModels);
  if (models.length > 0) {
    const model = baseModel(models);
    if (!model) {
      const names = new Map(models.map((entry) => [entry.model, entry.label ?? entry.model]));
      const named = [...names.values()].map((name) => ({ name }));
      return { error: `#${word} matches more than one starred model: ${someNames(named)}.` };
    }
    return { selection: { providerId: model.providerId, model: model.model } };
  }
  if (!sources.projects || !sources.machines) return null;
  const projects = placesNamed(keyword, sources.projects);
  const machines = placesNamed(keyword, sources.machines);
  return placeRequest(
    word,
    projects,
    projects.length + machines.length > 0
      ? machines
      : sources.machines.filter((machine) => shortForm(machine.name) === keyword),
    sources.placementEditable ?? false,
  );
}

/**
 * `#word` tokens finished by whitespace, outside other mentions, that name a setting. A
 * keyword at the end of the draft is still being typed, so it waits for its space.
 */
export function findKeywords(
  draft: ComposerDraftSnapshot,
  sources: KeywordSources,
): KeywordMatch[] {
  return keywordTokens(draft).filter(({ word }) => keywordSelection(word, sources) !== null);
}

/** Every finished `#word` token outside other mentions, whether or not it names a setting. */
export function keywordTokens(
  draft: ComposerDraftSnapshot,
  window: { from: number; to: number } = { from: 0, to: draft.text.length },
): KeywordMatch[] {
  const tokens: KeywordMatch[] = [];
  // `window.from` sits at the start of the text or just after whitespace, so `^` there is a
  // word boundary as it is at the start of the draft.
  const text = draft.text.slice(window.from, window.to);
  for (const match of text.matchAll(/(^|\s)#([\p{L}\p{N}][\p{L}\p{N}._-]*)(?=\s)/gu)) {
    const from = window.from + (match.index ?? 0) + match[1].length;
    const to = from + 1 + match[2].length;
    const insideMention = draft.mentions.some((mention) => from < mention.to && to > mention.from);
    if (!insideMention) tokens.push({ word: match[2], from, to });
  }
  return tokens;
}

/**
 * The `#word` tokens this edit finished, in draft order: those the text changed inside, or
 * whose closing whitespace it typed. Tokens the edit left alone, such as a word kept as text
 * earlier, are not finished again by typing elsewhere.
 */
export function completedKeywords(previous: string, draft: ComposerDraftSnapshot): KeywordMatch[] {
  const next = draft.text;
  // Most drafts have no `#` at all, and nothing can finish in them.
  if (previous === next || !next.includes("#")) return [];
  const { start, end } = changedSpan(previous, next);
  // A token has no whitespace in it, so only the words the span touches can have finished:
  // tokenize from the whitespace before the span to the whitespace after it, not the draft.
  let from = start;
  while (from > 0 && !/\s/u.test(next[from - 1])) from -= 1;
  let to = end;
  while (to < next.length && !/\s/u.test(next[to])) to += 1;
  return keywordTokens(draft, { from, to: Math.min(to + 1, next.length) }).filter((token) =>
    start < end ? token.from < end && start <= token.to : token.from < start && start <= token.to,
  );
}

/**
 * Where `next` differs from `previous`: from `start`, up to `previousEnd` in `previous` and `end`
 * in `next`; `start === end` when the edit only deleted. Typing at the end and deleting from
 * it, the usual edits, compare natively.
 */
function changedSpan(previous: string, next: string) {
  if (next.length > previous.length && next.startsWith(previous)) {
    return { start: previous.length, previousEnd: previous.length, end: next.length };
  }
  if (previous.length > next.length && previous.startsWith(next)) {
    return { start: next.length, previousEnd: previous.length, end: next.length };
  }
  const shortest = Math.min(previous.length, next.length);
  let start = 0;
  while (start < shortest && previous[start] === next[start]) start += 1;
  let tail = 0;
  while (tail < shortest - start && previous.at(-1 - tail) === next.at(-1 - tail)) tail += 1;
  return { start, previousEnd: previous.length - tail, end: next.length - tail };
}

/** Text the keyboard put in, and where in the text before the edit. */
export interface TypedInput {
  text: string;
  start: () => number;
}

/**
 * Which characters of `next` the person typed, as `1` or `0` for each, after the edit from
 * `previous`. `before` is the same for `previous`, and `input` is what they typed, if they did.
 */
export function spliceTyped(
  before: string,
  previous: string,
  next: string,
  input: TypedInput | null,
) {
  const { start, previousEnd, end } = changedSpan(previous, next);
  const splice = (at: number, mark: "0" | "1") =>
    before.slice(0, at) + mark.repeat(end - start) + before.slice(at + previousEnd - start);
  // Text put in beside the same text may stand in several places: a `#` before a `#`, say.
  if (input && start > 0 && start === previousEnd && next[start - 1] === next[end - 1]) {
    const at = input.start();
    const isThere = previous.slice(0, at) + input.text + previous.slice(at) === next;
    return isThere ? splice(at, "1") : splice(start, "0");
  }
  // An edit may do more than put the text in, as when a typed `> ` turns lines into a quote.
  return splice(start, input?.text.includes(next.slice(start, end)) ? "1" : "0");
}

/**
 * Where one occurrence of a token is after the edit from `previous` to `next`: moved along when
 * the edit was before it, unchanged when after it, and null when the edit touched it. A pure
 * insertion or deletion may line up in several places, as deleting `#web ` before `#dev-pc`
 * also reads as deleting `web #`; it counts as before the occurrence if any of them is.
 */
export function followEdit(
  occurrence: KeywordMatch,
  previous: string,
  next: string,
): KeywordMatch | null {
  if (previous === next) return occurrence;
  const span = changedSpan(previous, next);
  // The span as far right as it lines up: an edit wholly after the occurrence leaves it be.
  if (span.start > occurrence.to) return occurrence;
  let { start, previousEnd, end } = span;
  // Slide a pure insertion or deletion left while it still lines up.
  const deleted = start === end;
  const inserted = start === previousEnd;
  if (deleted || inserted) {
    const text = deleted ? previous : next;
    const last = deleted ? previousEnd : end;
    let shift = 0;
    while (start - shift > 0 && previousEnd - shift > occurrence.from) {
      if (text[start - shift - 1] !== text[last - shift - 1]) break;
      shift += 1;
    }
    start -= shift;
    previousEnd -= shift;
    end -= shift;
  }
  if (previousEnd > occurrence.from) return null;
  const moved = end - previousEnd;
  return { ...occurrence, from: occurrence.from + moved, to: occurrence.to + moved };
}

/** Whether `occurrence` is still that whole `#word` token in the draft, outside any mention. */
export function standsAt(draft: ComposerDraftSnapshot, { word, from, to }: KeywordMatch) {
  const { text } = draft;
  return (
    text.slice(from, to) === `#${word}` &&
    (from === 0 || /\s/u.test(text[from - 1])) &&
    (to === text.length || /\s/u.test(text[to])) &&
    !draft.mentions.some((mention) => from < mention.to && to > mention.from)
  );
}

/**
 * The draft without these ranges. Each range takes one following space with it, so the words
 * around it keep a single space; mentions shift with the text.
 */
export function withoutRanges(
  draft: ComposerDraftSnapshot,
  ranges: readonly Pick<KeywordMatch, "from" | "to">[],
): ComposerDraftReplacement {
  return cutKeywords(draft, ranges).next;
}

export function cutKeywords(
  draft: ComposerDraftSnapshot,
  ranges: readonly Pick<KeywordMatch, "from" | "to">[],
) {
  const cuts = ranges
    .map(({ from, to }) => ({ from, to: draft.text[to] === " " ? to + 1 : to }))
    .sort((left, right) => left.from - right.from);
  const removed = (position: number) =>
    cuts.reduce((total, cut) => total + (cut.to <= position ? cut.to - cut.from : 0), 0);

  /** The same cuts in a string as long as the draft's text. */
  function cut(text: string) {
    let kept = "";
    let position = 0;
    for (const { from, to } of cuts) {
      kept += text.slice(position, from);
      position = to;
    }
    return kept + text.slice(position);
  }
  const mentions: ComposerMention[] = draft.mentions.map((mention) => {
    const shift = removed(mention.from);
    return shift === 0
      ? mention
      : { ...mention, from: mention.from - shift, to: mention.to - shift };
  });
  function move(match: KeywordMatch) {
    const by = removed(match.from);
    return { ...match, from: match.from - by, to: match.to - by };
  }
  return { next: { text: cut(draft.text), mentions }, move, cut };
}
