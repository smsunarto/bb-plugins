import { promisify } from "node:util";
import { brotliDecompress } from "node:zlib";

// Unmodified @videojs/html browser module. See ../README.md for the input and packing command.
export const VIDEO_PLAYER_VERSION = "10.1.0";
export const VIDEO_PLAYER_ENTRY_HASH = "1f050a1ce98aa573d00672e0103769fd202b50cd5c485e2255643228777aee7b";
export const VIDEO_PLAYER_ETAG = '"ce9c657ac38829dda218150ec1173edf"';
const BROTLI_ETAG = '"49a515f393a7a300f8c91b14110c0a6e"';

const decompress = promisify(brotliDecompress);
let pending: ReturnType<typeof decompress> | undefined;

/** Let the browser decompress when it accepts Brotli at full weight. Keep
 * only concurrent identity reads together, never a second resident copy. */
export async function videoPlayerResponse(request: Request): Promise<Response> {
  const compressed = request.headers.get("accept-encoding")?.split(",")
    .some((part) => /^br(?:\s*;\s*q=1(?:\.0{0,3})?)?$/i.test(part.trim()));
  const etag = compressed ? BROTLI_ETAG : VIDEO_PLAYER_ETAG;
  const headers = { etag, "cache-control": "no-cache", vary: "Accept-Encoding" };
  if (request.headers.get("if-none-match") === etag)
    return new Response(null, { status: 304, headers });

  const { default: bytes } = await import("./player.js.br", { with: { type: "bytes" } });
  const body = compressed ? bytes : await (pending ??= decompress(bytes).finally(() => {
    pending = undefined;
  }));
  return new Response(body, {
    headers: {
      ...headers,
      "content-type": "text/javascript; charset=utf-8",
      ...(compressed ? { "content-encoding": "br" } : {}),
    },
  });
}
