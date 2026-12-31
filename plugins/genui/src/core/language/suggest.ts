// "Did you mean …?" for a name the program or the catalog doesn't have.

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

/** The lowercase words of a camelCase or snake_case name: `DatePicker` → date, picker. */
function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);
}

/** " Did you mean `x`?" for the closest candidate within edit distance 2, else "". */
export function didYouMean(
  name: string,
  candidates: Iterable<string>,
  render = (candidate: string) => candidate,
): string {
  let best: string | undefined;
  let bestDistance = 3;
  for (const candidate of candidates) {
    const distance = editDistance(name.toLowerCase(), candidate.toLowerCase());
    if (distance < bestDistance && distance < name.length) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best === undefined ? "" : ` Did you mean \`${render(best)}\`?`;
}

/**
 * Local (bb-plugins): " Did you mean `x`?" for a near miss, else up to
 * three candidates that share a word with `name` (`TextBox` → `TextArea`,
 * `DatePicker` → `DateInput`), else "".
 * Keeps an unknown-name error to one line instead of the whole catalog.
 */
export function closestNames(name: string, candidates: Iterable<string>, max = 3): string {
  const pool = [...candidates];
  // One near miss (`Cards`, `load`) is the answer on its own.
  const near = didYouMean(name, pool);
  if (near !== "") return near;
  const own = new Set(words(name));
  const ranked: { candidate: string; shared: number; distance: number }[] = [];
  for (const candidate of pool) {
    const distance = editDistance(name.toLowerCase(), candidate.toLowerCase());
    const shared = words(candidate).filter((word) => own.has(word)).length;
    if (shared > 0) ranked.push({ candidate, shared, distance });
  }
  ranked.sort((a, b) => b.shared - a.shared || a.distance - b.distance);
  const picks = ranked.slice(0, max).map(({ candidate }) => `\`${candidate}\``);
  if (picks.length === 0) return "";
  const list =
    picks.length === 1
      ? picks[0]
      : `${picks.slice(0, -1).join(", ")} or ${picks[picks.length - 1]}`;
  return ` Did you mean ${list}?`;
}
