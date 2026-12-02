const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * A ULID from Web Crypto, for ids a client chooses before the server writes the row: activity
 * lines it shows at once and then matches to the server's own.
 */
export function createClientUlid(now = Date.now()): string {
  const random = crypto.getRandomValues(new Uint8Array(10));
  let value = BigInt(now);
  for (const byte of random) value = (value << 8n) | BigInt(byte);
  let id = "";
  for (let index = 0; index < 26; index += 1) {
    id = ULID_ALPHABET[Number(value & 31n)] + id;
    value >>= 5n;
  }
  return id;
}
