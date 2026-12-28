/** True when bb answered 404, at any level of the error's causes. */
export function isNotFound(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth++) {
    if (Reflect.get(current, "status") === 404) return true;
    current = Reflect.get(current, "cause");
  }
  return false;
}
