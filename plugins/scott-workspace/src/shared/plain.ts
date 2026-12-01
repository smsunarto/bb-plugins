/**
 * bb's RPC refuses any input or result holding `undefined`, where yoji's Convex dropped such fields. Both sides send
 * values through this JSON round trip, which drops them the same way.
 */
export const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
