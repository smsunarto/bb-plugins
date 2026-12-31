import { createWindow, shared } from "../src/app/window";

type Window = ReturnType<typeof createWindow>;

/** Gives the window new stores, as a page load does, with stand-ins for some. */
export function resetWindow(standIns: Partial<Window> = {}): void {
  Object.assign(shared, createWindow(), standIns);
}
