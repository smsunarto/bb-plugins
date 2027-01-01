import { useCallback, type RefObject } from "react";

function assign<T>(element: T | null, refs: readonly RefObject<T | null>[]): void {
  for (const ref of refs) ref.current = element;
}

/** One ref callback for an element two hooks each want a ref to. */
export function useMergedRefs<T>(
  first: RefObject<T | null>,
  second: RefObject<T | null>,
): (element: T | null) => void {
  return useCallback((element) => assign(element, [first, second]), [first, second]);
}
