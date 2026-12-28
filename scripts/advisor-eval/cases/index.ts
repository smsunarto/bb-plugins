import { finished } from "./finished.ts";
import { reading } from "./reading.ts";
import { working } from "./working.ts";

export const cases = [...finished, ...working, ...reading];
