/**
 * The accent colors projects and labels pick from. A stored color is a CSS color;
 * the CLI takes a swatch's name ("blue") and the app's picker its value.
 */
export const ACCENT_COLORS = [
  { value: "slateblue", label: "Indigo" },
  { value: "steelblue", label: "Blue" },
  { value: "lightseagreen", label: "Teal" },
  { value: "mediumseagreen", label: "Green" },
  { value: "goldenrod", label: "Yellow" },
  { value: "sandybrown", label: "Orange" },
  { value: "indianred", label: "Red" },
  { value: "palevioletred", label: "Pink" },
  { value: "mediumpurple", label: "Purple" },
  { value: "slategray", label: "Gray" },
] as const;

export const DEFAULT_ACCENT_COLOR = ACCENT_COLORS[0].value;

const ACCENT_BY_NAME = new Map<string, string>(
  ACCENT_COLORS.map(({ value, label }) => [label.toLowerCase(), value]),
);

/**
 * A swatch name ("blue", "Gray") becomes that swatch's color; any other CSS color is
 * kept. Rows written before the CLI did this hold raw names such as "blue", which
 * CSS draws as pure #0000ff, so reads apply it too.
 */
export function accentColor(color: string): string {
  return ACCENT_BY_NAME.get(color.trim().toLowerCase()) ?? color;
}
