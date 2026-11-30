import { Alert, AlertDescription, AlertTitle } from "@bb-plugins/ui/alert";
import { Fragment, type ReactNode } from "react";
import { blockTitle } from "../shared/block.ts";

/** Absolute paths in a block reason, so they render as code like the folder path elsewhere. */
const PATH = /(\/[\w.@~+-]+(?:\/[\w.@~+-]+)+\/?)/g;

/**
 * A disclosure toggle that is 44px tall on a phone, its text centred. It keeps the list-item
 * display, which draws the ▶/▼ marker.
 */
export const BLOCK_SUMMARY_CLASS =
  "cursor-pointer max-md:min-h-11 max-md:py-[calc((2.75rem_-_1lh)/2)]";

/** A block reason with its absolute paths set as code. */
export function BlockReasonText({ text }: { text: string }) {
  return <>{withCode(text)}</>;
}

/** A path's folder names, each keyed by its offset; names repeat ("source" twice). */
function segmentsOf(path: string): { key: number; segment: string }[] {
  let offset = 0;
  return path.split("/").map((segment) => {
    const key = offset;
    offset += segment.length + 1;
    return { key, segment };
  });
}

/** A path that wraps after a slash, never inside a folder name. */
function WrappingPath({ path }: { path: string }) {
  return (
    <code className="font-mono break-words">
      {segmentsOf(path).map(({ key, segment }) => (
        <Fragment key={key}>
          {key > 0 && (
            <>
              /<wbr />
            </>
          )}
          {segment}
        </Fragment>
      ))}
    </code>
  );
}

function withCode(text: string): ReactNode[] {
  // Odd parts are the captured paths; each part's offset in `text` is a stable key.
  let offset = 0;
  return text.split(PATH).map((part, index) => {
    const key = `${offset}:${part.length}`;
    offset += part.length;
    if (index % 2 === 0) return <span key={key}>{part}</span>;
    // A sentence's full stop right after a path stays prose.
    const path = part.endsWith(".") ? part.slice(0, -1) : part;
    return (
      <span key={key}>
        <WrappingPath path={path} />
        {path === part ? "" : "."}
      </span>
    );
  });
}

/** First sentence of the reason, and the rest (what to do about it). */
function splitReason(reason: string): [string, string] {
  const end = reason.search(/\.\s/);
  return end < 0 ? [reason, ""] : [reason.slice(0, end + 1), reason.slice(end + 2)];
}

/**
 * Why publishing (and, when `readOnly`, every edit) is blocked. The first sentence always
 * shows; the remedy folds away so the notice stays short on a phone.
 */
export function BlockedAlert({ reason, readOnly }: { reason: string; readOnly: boolean }) {
  const [what, rest] = splitReason(reason);
  return (
    <Alert variant="destructive" role="alert">
      <AlertTitle>{blockTitle(readOnly)}</AlertTitle>
      <AlertDescription className="min-w-0 break-words">
        <p>{withCode(what)}</p>
        {rest !== "" && (
          // On a phone the toggle's extra height comes out of the notice's bottom padding, open
          // or closed, so the notice stays evenly padded and nothing covers the toggle.
          <details className="min-w-0 max-md:-mb-3">
            <summary className={BLOCK_SUMMARY_CLASS}>How to fix it</summary>
            <p className="mt-1 max-md:pb-3">{withCode(rest)}</p>
          </details>
        )}
      </AlertDescription>
    </Alert>
  );
}
