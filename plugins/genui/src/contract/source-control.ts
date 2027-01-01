// Local (bb-plugins): a mirror of the Source Control calls GenUI uses (plugin
// id "source-control"). `statusForThread` is each thread's Change as a small
// row, keyed by thread id. Watching it from the app makes Source Control read
// a thread it hasn't read lately. `refreshThread` reads a thread's checkout and
// pull request now and resolves once its row is current; an older Source
// Control may not have it. Rows are parsed leniently in core/components/project/sourceControl.ts,
// so this mirror checks nothing and pulls no zod into the app bundle.
import { defineRpcContract, type StandardSchemaV1 } from "@get-bb/plugin-sdk";
import { threadTag } from "../core/components/project/sourceControl";

/** Passes the value through; core/components/project/sourceControl.ts parses what it reads. */
function unchecked<T>(): StandardSchemaV1<T, T> {
  return {
    "~standard": { version: 1, vendor: "genui", validate: (value) => ({ value: value as T }) },
  };
}

export const sourceControlContract = defineRpcContract({
  statusForThread: {
    input: unchecked<{ keys: string[] }>(),
    output: unchecked<Record<string, unknown>>(),
    keyTags: (key: string) => [threadTag(key)],
  },
  refreshThread: {
    input: unchecked<{ threadId: string; reprobe: boolean }>(),
    output: unchecked<unknown>(),
  },
});
