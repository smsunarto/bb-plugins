import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const KEY = Buffer.from("BB_THREAD_ID=");
const THREAD_ID = /^thr_[a-z0-9]{1,40}$/;
/** Linux caps a process's environment far above this, but bb starts its agents with far less. */
const LARGEST = 256 * 1024;
const buffer = Buffer.alloc(LARGEST);

/** Where `KEY` starts as a variable's name: at the start, or right after another variable's end. */
function keyAt(length: number): number {
  let at = buffer.indexOf(KEY);
  while (at > 0 && buffer[at - 1] !== 0) at = buffer.indexOf(KEY, at + 1);
  return at < length ? at : -1;
}

/**
 * The bb thread a process was started for, from its environment, or null.
 *
 * An environment holds secrets, so this one function is all that touches it.
 * Only the thread's id leaves: the bytes are wiped before it returns, whatever
 * happened, and no error of the read is passed on. It reads processes of the
 * user bb runs as and nobody else's, also when bb runs as root.
 */
export function readThreadId(environPath: string, uid: number | undefined): string | null {
  let used = 0;
  let file: number | undefined;
  try {
    file = openSync(environPath, "r");
    if (uid === undefined || fstatSync(file).uid !== uid) return null;
    for (;;) {
      const count = readSync(file, buffer, used, LARGEST - used, null);
      used += count;
      if (count === 0 || used === LARGEST) break;
    }
    const at = keyAt(used);
    if (at < 0) return null;
    const start = at + KEY.length;
    const end = buffer.indexOf(0, start);
    // Longer than any thread id: not one, so it is not even made into text.
    if (end < 0 || end >= used || end - start > 64) return null;
    const value = buffer.toString("latin1", start, end);
    return THREAD_ID.test(value) ? value : null;
  } catch {
    return null;
  } finally {
    buffer.fill(0);
    if (file !== undefined) closeSync(file);
  }
}
