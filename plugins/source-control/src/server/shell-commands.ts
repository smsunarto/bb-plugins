/**
 * Splits a shell command into the commands it runs and their words, as far
 * as finding git's needs. An agent chose the text, so it is cut to a length
 * and read in one pass.
 */
const MAX_COMMAND = 64 * 1024;
const MAX_PARTS = 400;

/** Quoted text, an escape, a comment, a here-document, any other redirect, a command's end, plain text, or space. */
const TOKEN =
  /'([^']*)'?|"((?:[^"\\]+|\\[^])*)"?|\\([^]?)|(?<![^\s;&|()`])#[^\n]*|(<<-?)(?!<)|(\d?[<>][<>&|]*|&>+)|([\n;&|()`])|([^\s'"\\;&|()<>`]+)|\s/g;

/** Where the here-documents that end with these words end: what they hold is text, not commands. */
function afterDocuments(text: string, from: number, ends: readonly string[]): number {
  let at = from;
  for (const end of ends)
    for (let line: string | null = null; line !== end && at < text.length;) {
      const stop = text.indexOf("\n", at);
      line = text.slice(at, stop < 0 ? undefined : stop).replace(/^\t+/, "");
      at = stop < 0 ? text.length : stop + 1;
    }
  return at;
}

function split(text: string): string[][] {
  const parts: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  /** What the next word is: a word of the command, a redirect's file, or a here-document's end. */
  let next: "word" | "file" | "end" = "word";
  const ends: string[] = [];
  const endWord = () => {
    if (word === null) return;
    if (next !== "file") (next === "end" ? ends : words).push(word);
    next = "word";
    word = null;
  };
  const endPart = () => {
    endWord();
    if (words.length > 0) parts.push(words);
    words = [];
    next = "word";
  };
  const token = new RegExp(TOKEN);
  for (let found; parts.length < MAX_PARTS && (found = token.exec(text));) {
    const [, single, double, escaped, document, redirect, end, plain] = found;
    const said = single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? escaped ?? plain;
    // The line goes on, inside the same word if one was open.
    if (escaped === "\n") continue;
    if (said !== undefined) word = (word ?? "") + said;
    else if (end) endPart();
    else endWord();
    if (document) next = "end";
    if (redirect) next = "file";
    if (end === "\n") token.lastIndex = afterDocuments(text, token.lastIndex, ends.splice(0));
  }
  endPart();
  return parts;
}

/** Every command in the text, or in the script of the shell that is all it runs, as Codex runs each one. */
export function commandsIn(text: string): string[][] {
  const parts = split(text.slice(0, MAX_COMMAND));
  const [name = "", flag = "", script] = parts.length === 1 ? parts[0]! : [];
  const wrapped = /(?:^|\/)(?:ba|z|da)?sh$/.test(name) && /^-[a-z]*c$/.test(flag);
  return wrapped && script !== undefined ? split(script) : parts;
}
