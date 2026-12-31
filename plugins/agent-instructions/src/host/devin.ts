import { linkDevin, type DevinPublishInput } from "../files/devin-links.ts";

const running = new Map<string, Promise<unknown>>();

/** Links one Devin config directory, after any run on it that is still going. */
export async function publishDevin(input: DevinPublishInput) {
  const key = input.devinDir ?? "";
  const run = Promise.resolve(running.get(key)).then(() => linkDevin(input));
  const ended = run.then(
    () => undefined,
    () => undefined,
  );
  running.set(key, ended);
  try {
    return await run;
  } finally {
    if (running.get(key) === ended) running.delete(key);
  }
}
