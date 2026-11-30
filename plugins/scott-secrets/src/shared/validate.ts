import { encodeValue } from "./dotenv.ts";
import { SECRET_VALUE_MAX_CHARS } from "./schema.ts";

/**
 * Why each typed secret cannot be written, keyed by variable name. An empty
 * result means every value matches `secretRequestResponseSchema` and fits one
 * dotenv assignment. The form shows each message under its own field.
 */
export function secretValueErrors(
  names: readonly string[],
  values: Readonly<Record<string, string>>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const name of names) {
    const message = valueError(name, values[name] ?? "");
    if (message) errors[name] = message;
  }
  return errors;
}

function valueError(name: string, value: string): string | null {
  if (value.length === 0) return `Enter a value for ${name}.`;
  if (value.length > SECRET_VALUE_MAX_CHARS) return `${name} is over 16 KiB.`;
  if (/[\r\n]/u.test(value)) return `${name} must be on one line.`;
  if (value.includes("\0")) return `${name} contains a NUL character.`;
  try {
    encodeValue(value);
  } catch {
    return `${name} mixes ' and " with a # or spaces at either end, which one dotenv line cannot hold.`;
  }
  return null;
}

/** Why the typed sudo password cannot be sent, or null. */
export function sudoPasswordError(password: string): string | null {
  if (password.length === 0) return "Enter the sudo password.";
  if (/[\r\n\0]/u.test(password)) return "Enter the sudo password on one line.";
  return null;
}
