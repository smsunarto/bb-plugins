import { CHUNK_OF, loadChunk } from "../src/app/chunks";

/** Every component's code, for a test of what a block shows once it is here. */
export const loadComponents = () =>
  Promise.all([...new Set(Object.values(CHUNK_OF)), "app" as const].map((name) => loadChunk(name)));
