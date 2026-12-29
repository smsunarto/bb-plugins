/**
 * Splits a shell command into the commands it runs and their words, in one
 * pass: an agent chose the text, so none of it may be slow to read, however
 * long or odd it is.
 */

/** Past these a command is generated text, not one an agent wrote to do its work. */
const MAX_COMMAND = 256 * 1024;
const MAX_PARTS = 400;
const MAX_WORDS = 400;
const MAX_DOCUMENTS = 50;
/** `bash -c` inside `bash -c`, as a sandbox wraps an agent's own. */
const MAX_NESTING = 3;

/** One command of a line. `maybe`: an `||` beside it, so the line can succeed without it. */
type Part = { words: string[]; maybe: boolean };

const PLAIN = /[^\s'"\\;&|()<>`$]+/y;
const IN_DOUBLE_QUOTES = /[^"\\]+/y;

/** How an agent writes a long message: `"$(cat <<'EOF'`, whose text holds quotes of its own. */
const QUOTED_DOCUMENT = /\$\(\s{0,9}cat\s{1,9}<<-?\s{0,9}['"\\]?(\w{1,99})['"]?[ \t]{0,9}\n/y;

const runAt = (pattern: RegExp, text: string, at: number): string => {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? "";
};

/** Splits a command as a POSIX shell does, as far as finding git's words needs. */
class Splitter {
  readonly parts: Part[] = [];
  /** The first line written in each here-document. */
  readonly documents: string[] = [];
  private readonly text: string;
  private at = 0;
  private words: string[] = [];
  private word: string | null = null;
  /** The next word names a redirection's file. */
  private redirected = false;
  private maybe = false;
  /** A document that never ended was looked for to the end of the text: no other is. */
  private unended = false;
  private waiting: { end: string; indented: boolean }[] = [];

  constructor(text: string) {
    this.text = text;
  }

  split(): this {
    while (this.at < this.text.length && this.parts.length < MAX_PARTS) this.step();
    this.endPart(0);
    return this;
  }

  private add(text: string, length = text.length) {
    this.word = (this.word ?? "") + text;
    this.at += length;
  }

  private endWord() {
    if (this.word === null) return;
    if (this.redirected) this.redirected = false;
    else if (this.words.length < MAX_WORDS) this.words.push(this.word);
    this.word = null;
  }

  /** Ends the command at an operator this long; `either` when it is an `||`. */
  private endPart(length: number, either = false) {
    this.endWord();
    if (this.words.length > 0) this.parts.push({ words: this.words, maybe: this.maybe || either });
    this.words = [];
    this.redirected = false;
    this.maybe = either;
    this.at += length;
  }

  /** What each character that is not part of a plain word does. White space ends a word. */
  private readonly steps: Record<string, () => void> = {
    "'": () => {
      const end = this.text.indexOf("'", this.at + 1);
      const quoted = this.text.slice(this.at + 1, end < 0 ? undefined : end);
      this.add(quoted, quoted.length + 2);
    },
    '"': () => this.doubleQuotes(),
    "\\": () => {
      const next = this.text[this.at + 1] ?? "";
      this.add(next === "\n" ? "" : next, 2);
    },
    // `$'x'` and `$"x"` are quotes too.
    $: () => this.add(/['"]/.test(this.text[this.at + 1] ?? "") ? "" : "$", 1),
    "\n": () => {
      this.endPart(1);
      this.skipDocuments();
    },
    "<": () => this.redirect(),
    ">": () => this.redirect(),
    "&": () => {
      const next = this.text[this.at + 1];
      if (next === ">") this.redirect();
      else this.endPart(next === "&" ? 2 : 1);
    },
    "|": () => {
      const either = this.text[this.at + 1] === "|";
      this.endPart(either ? 2 : 1, either);
    },
    ";": () => this.endPart(1),
    "(": () => this.endPart(1),
    ")": () => this.endPart(1),
    "`": () => this.endPart(1),
  };

  private step() {
    const plain = runAt(PLAIN, this.text, this.at);
    const comment = this.word === null && plain[0] === "#";
    if (comment) {
      const line = this.text.indexOf("\n", this.at);
      this.at = line < 0 ? this.text.length : line;
    } else if (plain) this.add(plain);
    else {
      const special = this.steps[this.text[this.at]!];
      if (special) return special();
      this.endWord();
      this.at++;
    }
  }

  /** Takes a quoted document whole, so a quote in its text does not end the word. */
  private quotedDocument() {
    QUOTED_DOCUMENT.lastIndex = this.at;
    const opening = this.unended ? null : QUOTED_DOCUMENT.exec(this.text);
    if (!opening) return;
    const end = this.text.indexOf(`\n${opening[1]}\n`, this.at + opening[0].length - 1);
    if (end < 0) this.unended = true;
    else this.add(this.text.slice(this.at, end));
  }

  private doubleQuotes() {
    this.add("", 1);
    this.quotedDocument();
    while (this.at < this.text.length && this.text[this.at] !== '"') {
      const run = runAt(IN_DOUBLE_QUOTES, this.text, this.at);
      if (run) {
        this.add(run);
        continue;
      }
      const escaped = this.text[this.at + 1] ?? "";
      this.add('"\\$`'.includes(escaped) ? escaped : escaped === "\n" ? "" : `\\${escaped}`, 2);
    }
    this.at++;
  }

  private redirect() {
    // `2>`: the number is no word.
    if (this.word !== null && /^\d$/.test(this.word)) this.word = null;
    this.endWord();
    const { text } = this;
    if (text.startsWith("<<", this.at) && text[this.at + 2] !== "<") return this.openDocument();
    while (this.at < text.length && "<>&|".includes(text[this.at]!)) this.at++;
    this.redirected = true;
  }

  private openDocument() {
    const { text } = this;
    this.at += 2;
    const indented = text[this.at] === "-";
    if (indented) this.at++;
    while (text[this.at] === " " || text[this.at] === "\t") this.at++;
    const quote = text[this.at];
    const quoted = quote === "'" || quote === '"';
    const from = quoted ? this.at + 1 : text[this.at] === "\\" ? this.at + 1 : this.at;
    const close = quoted ? text.indexOf(quote, from) : -1;
    const end = close >= 0 ? text.slice(from, close) : runAt(PLAIN, text, from);
    this.at = from + end.length + (close >= 0 ? 1 : 0);
    if (end) this.waiting.push({ end, indented });
  }

  /** What a here-document holds is text, not commands. */
  private skipDocuments() {
    for (const { end, indented } of this.waiting.splice(0)) {
      const first = this.skipDocument(end, indented);
      if (first && this.documents.length < MAX_DOCUMENTS) this.documents.push(first);
    }
  }

  /** Passes one here-document, returning its first line with anything on it. */
  private skipDocument(end: string, indented: boolean): string {
    let first = "";
    while (this.at < this.text.length) {
      const stop = this.text.indexOf("\n", this.at);
      const line = this.text.slice(this.at, stop < 0 ? undefined : stop);
      this.at = stop < 0 ? this.text.length : stop + 1;
      if ((indented ? line.replace(/^\t+/, "") : line) === end) break;
      first ||= line.trim();
    }
    return first;
  }
}
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "fish"]);
/** Words that come before the command they run. */
const BEFORE = new Set(
  "if then elif else while until do ! { env command exec nohup time sudo".split(" "),
);
/** A command's name without its folder. */
export const program = (word: string | undefined) => word?.slice(word.lastIndexOf("/") + 1) ?? "";

/** The words from the program on, without assignments and wrappers. */
function running(words: readonly string[]): readonly string[] {
  let at = 0;
  for (; at < words.length; at++) {
    const word = words[at]!;
    if (program(word) === "timeout") {
      while (words[at + 1]?.startsWith("-")) at++;
      at++;
    } else if (!BEFORE.has(word) && !/^[A-Za-z_]\w*=/.test(word)) break;
  }
  return words.slice(at);
}

/** Every command in the text, a shell's `-c` script opened in its place. */
export function commandsIn(
  text: string,
  nesting = MAX_NESTING,
): { parts: Part[]; documents: string[] } {
  const { parts, documents } = new Splitter(text.slice(0, MAX_COMMAND)).split();
  const opened: Part[] = [];
  for (const part of parts) {
    const words = running(part.words);
    const flag = SHELLS.has(program(words[0]))
      ? words.findIndex((word) => /^-[a-z]*c$/.test(word))
      : -1;
    const script = flag > 0 ? words[flag + 1] : undefined;
    if (script === undefined || nesting === 0) {
      opened.push({ words: [...words], maybe: part.maybe });
      continue;
    }
    const inner = commandsIn(script, nesting - 1);
    documents.push(...inner.documents);
    for (const { words: own, maybe } of inner.parts)
      opened.push({ words: own, maybe: maybe || part.maybe });
  }
  return { parts: opened, documents };
}
