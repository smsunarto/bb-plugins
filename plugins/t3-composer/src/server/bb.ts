import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Context } from "effect";

/** bb's plugin API, for the services on the plugin's runtime. */
export class Bb extends Context.Service<Bb, BbPluginApi>()("t3-composer/server/Bb") {}
