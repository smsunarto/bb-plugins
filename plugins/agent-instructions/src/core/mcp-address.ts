/** MCP server addresses: which are the same server, and how one is shown without its secrets. */

export const isWebAddress = (url: string): boolean =>
  ["http:", "https:"].includes(URL.parse(url)?.protocol ?? "");

/** One address for the same server however it is written. */
export const sameAddress = (url: string): string => URL.parse(url)?.href.replace(/\/$/, "") ?? url;

const looksSecret = (segment: string) =>
  /^(?:sk|rk|pk|ghp|gho|xox|eyJ)[-_]?/.test(segment)
    ? segment.length > 12
    : segment.length >= 24 && /\d/.test(segment) && /[a-z]/i.test(segment);

/** An address safe to show: no user, query or fragment, and no path part that looks like a key. */
export function displayAddress(url: string): string {
  const parsed = URL.parse(url);
  if (parsed === null) return "Address bb can't read";
  const path = parsed.pathname
    .split("/")
    .map((segment) => (looksSecret(segment) ? "…" : segment))
    .join("/");
  return `${parsed.protocol}//${parsed.host}${path === "/" ? "" : path}`;
}

/** The program alone: any argument can hold a key, and no rule tells which. */
export const displayCommand = ({ command, args }: { command: string; args: string[] }): string =>
  args.length === 0 ? command : `${command} …`;
