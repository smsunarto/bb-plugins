import * as React from "react";

/**
 * Wraps each run of bare string or number children in one span that ends in an
 * ellipsis, leaving elements such as icons where they are.
 *
 * A flex container cannot put an ellipsis on its own text, so a control that lays
 * out an icon beside a label (Badge) hands its children here: a label longer
 * than the control stays on one line and ends in "…". Adjacent text such as
 * `+{count}` stays in one span, so the control's gap never splits it.
 */
export function singleLine(children: React.ReactNode): React.ReactNode {
  const out: React.ReactNode[] = [];
  let run: (string | number)[] = [];
  const flush = () => {
    if (run.length === 0) return;
    out.push(
      <span key={`text-${out.length}`} data-slot="single-line" className="min-w-0 truncate">
        {run.join("")}
      </span>,
    );
    run = [];
  };
  for (const child of React.Children.toArray(children)) {
    if (typeof child === "string" || typeof child === "number") {
      run.push(child);
    } else {
      flush();
      out.push(child);
    }
  }
  flush();
  return out;
}

/** The text of a node's bare string and number children, or undefined when it has none. */
export function plainText(children: React.ReactNode): string | undefined {
  const text = React.Children.toArray(children)
    .filter((child) => typeof child === "string" || typeof child === "number")
    .join("")
    .trim();
  return text === "" ? undefined : text;
}

/**
 * A ref that keeps an element's `title` equal to its text, for a control whose
 * text another component fills in (a Select trigger shows the chosen item's
 * text). When the text ends in "…", hovering shows all of it.
 */
export function useTextTitle<T extends HTMLElement>(
  innerRef: React.RefCallback<T>,
  enabled: boolean,
): React.RefCallback<T> {
  const observer = React.useRef<MutationObserver | null>(null);
  return React.useCallback(
    (node: T | null) => {
      observer.current?.disconnect();
      observer.current = null;
      innerRef(node);
      if (node === null || !enabled) return;
      const sync = () => {
        const text = node.textContent?.trim() ?? "";
        if (text === "") node.removeAttribute("title");
        else if (node.title !== text) node.title = text;
      };
      sync();
      observer.current = new MutationObserver(sync);
      observer.current.observe(node, { childList: true, characterData: true, subtree: true });
    },
    [innerRef, enabled],
  );
}
