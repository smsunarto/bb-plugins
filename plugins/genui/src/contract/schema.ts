// Ties a zod schema to the type core/ declares for the same value, so a field
// added to one and not the other fails to compile instead of being refused or
// lost on the wire.
import * as z from "zod";

type Mutable<T> = T extends string | number | boolean | null | undefined
  ? T
  : T extends readonly (infer Item)[]
    ? Mutable<Item>[]
    : { -readonly [Key in keyof T]: Mutable<T[Key]> };

type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/** `schemaFor<T>()(schema)`: `schema`, typed as `T`; the two may differ only in `readonly`. */
export const schemaFor =
  <T>() =>
  <S extends z.ZodType>(
    schema: Same<Mutable<z.output<S>>, Mutable<T>> extends true ? S : never,
  ): z.ZodType<T, T> =>
    schema as unknown as z.ZodType<T, T>;
