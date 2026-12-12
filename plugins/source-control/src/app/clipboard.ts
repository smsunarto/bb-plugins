import { experimental_copyToClipboard as copyToClipboard } from "@get-bb/plugin-sdk/app";

/** BB reports failed writes as false. Treat an unavailable or throwing runtime the same way. */
export async function copyText(text: string): Promise<boolean> {
  try {
    return await copyToClipboard({ text });
  } catch {
    return false;
  }
}
