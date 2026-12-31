import { useInsertionEffect, useRef } from "react";

/**
 * The value of the last render that was committed, for code that runs later, such as a handler the
 * editor keeps. It is current before any layout effect of that render runs.
 */
export function useLatest<Value>(value: Value): { readonly current: Value } {
  const latest = useRef(value);
  useInsertionEffect(() => {
    latest.current = value;
  });
  return latest;
}
