import { experimental_copyToClipboard } from "@get-bb/plugin-sdk/app";

/** Read and start the host write during the click. Each caller owns its feedback. */
export async function copyText(read: () => string): Promise<boolean> {
  try {
    return await experimental_copyToClipboard({ text: read() });
  } catch {
    // A missing runtime can throw before BB returns its usual boolean result.
    return false;
  }
}
