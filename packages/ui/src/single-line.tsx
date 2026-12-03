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
