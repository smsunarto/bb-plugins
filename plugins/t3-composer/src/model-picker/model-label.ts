export function modelLabel(providerId: string | undefined, name: string): string {
  return /(^|-)codex(-|$)/.test(providerId ?? "") ? name.replaceAll("-", " ") : name;
}
