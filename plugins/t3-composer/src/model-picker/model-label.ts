export function modelLabel(providerId: string | undefined, name: string): string {
  return providerId === "codex" || providerId === "acp-codex" ? name.replaceAll("-", " ") : name;
}
