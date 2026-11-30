import { Alert, AlertDescription, AlertTitle } from "@bb-plugins/ui/alert";
import type { ReactNode } from "react";

/** Absolute paths in a block reason, so they render as code like the folder path elsewhere. */
const PATH = /(\/[\w.@~+-]+(?:\/[\w.@~+-]+)+\/?)/g;

/** A block reason with its absolute paths set as code. */
export function BlockReasonText({ text }: { text: string }) {
  return <>{withCode(text)}</>;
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
        <code className="font-mono break-all">{path}</code>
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
    <Alert variant="destructive" role="alert" data-blocked-alert="">
      <AlertTitle>
        {readOnly
          ? "Read-only: edits, publishing, and mirror sync are blocked"
          : "Publishing and mirror sync are blocked"}
      </AlertTitle>
      <AlertDescription className="min-w-0 break-words">
        <p>{withCode(what)}</p>
        {rest !== "" && (
          <details className="min-w-0">
            <summary className="cursor-pointer max-md:min-h-11 max-md:py-3">How to fix it</summary>
            <p className="mt-1">{withCode(rest)}</p>
          </details>
        )}
      </AlertDescription>
    </Alert>
  );
}
