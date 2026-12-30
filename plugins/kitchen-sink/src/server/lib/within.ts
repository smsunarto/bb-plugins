/** What `work` gives, or `fallback` after `ms`. From then on `late` tells the work so. */
export function within<T, F>(
  ms: number,
  work: (late: () => boolean) => Promise<T>,
  fallback: F,
): Promise<T | F> {
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<F>((resolve) => {
    timer = setTimeout(() => {
      late = true;
      resolve(fallback);
    }, ms);
  });
  return Promise.race([work(() => late), limit]).finally(() => clearTimeout(timer));
}
