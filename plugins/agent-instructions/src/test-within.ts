/**
 * Test helper: `promise`'s outcome, or "pending" if it has not settled within
 * `ms`, so a hang fails its test fast instead of at the runner's timeout.
 */
export async function within<T>(promise: Promise<T>, ms = 1_000): Promise<T | "pending"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<"pending">((resolve) => {
    timer = setTimeout(() => resolve("pending"), ms);
  });
  return Promise.race([promise, pending]).finally(() => clearTimeout(timer));
}
