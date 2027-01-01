/** Set on <html> while a drive runs; app.css hides BB's popover under it. */
export const DRIVING_ATTRIBUTE = "data-t3-driving-bb-picker";

/** BB's picker does not offer the option here: no trigger, or no such switch once loaded. */
export class BbSwitchMissing extends Error {}
