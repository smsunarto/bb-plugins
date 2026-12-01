// The colours a tag or project may have: the theme tokens new ones are given in turn (TAG_COLORS). The server refuses any
// other value, so a stored colour can only ever name a theme colour, never a URL or image for CSS to load.
import { TAG_COLORS } from "./edits";

const PALETTE = new Set<string>(TAG_COLORS);

export const isPaletteColor = (color: string): boolean => PALETTE.has(color);
