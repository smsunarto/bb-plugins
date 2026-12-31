// The plugin's settings, defined once, in the order bb's settings page lists them.
import { Context, Effect, Layer } from "effect";
import {
  MOTION_SETTINGS,
  SELECTION_SETTINGS,
  UI_REPAIR_SETTINGS,
  WEB_SETTINGS,
} from "../contract/settings";
import { attempt, Bb, type CallFailed } from "./bb";

export class Settings extends Context.Service<
  Settings,
  {
    /** Whether the plugin may fetch from the web. */
    readonly webLookups: Effect.Effect<boolean, CallFailed>;
    /** `webLookups` as last read, for the agent configuration, which can't wait. */
    readonly webLookupsNow: () => boolean;
    readonly shareSelections: Effect.Effect<boolean, CallFailed>;
    readonly onShareSelections: (changed: (on: boolean) => void) => void;
    readonly uiRepair: Effect.Effect<boolean, CallFailed>;
  }
>()("genui/server/Settings") {
  static readonly layer = Layer.effect(
    Settings,
    Effect.gen(function* () {
      const bb = yield* Bb;
      const web = bb.settings.define(WEB_SETTINGS);
      // Only the page reads this one.
      bb.settings.define(MOTION_SETTINGS);
      const selections = bb.settings.define(SELECTION_SETTINGS);
      const repair = bb.settings.define(UI_REPAIR_SETTINGS);

      let webNow: boolean = WEB_SETTINGS.webLookups.default;
      web.onChange((next) => {
        webNow = next.webLookups;
      });
      yield* attempt(() => web.get()).pipe(
        Effect.tap(({ webLookups }) => Effect.sync(() => (webNow = webLookups))),
        Effect.ignore({ log: "Warn", message: "could not read the webLookups setting" }),
        Effect.forkScoped,
      );

      return Settings.of({
        webLookups: attempt(() => web.get()).pipe(Effect.map((values) => values.webLookups)),
        webLookupsNow: () => webNow,
        shareSelections: attempt(() => selections.get()).pipe(
          Effect.map((values) => values.shareSelections),
        ),
        onShareSelections: (changed) =>
          selections.onChange(({ shareSelections }) => changed(shareSelections)),
        uiRepair: attempt(() => repair.get()).pipe(Effect.map((values) => values.uiRepair)),
      });
    }),
  );
}
