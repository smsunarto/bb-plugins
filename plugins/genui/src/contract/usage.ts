// How often replies used each component, as the Usage page reads it.
import * as z from "zod";
import { COMPONENTS, type ComponentName } from "../core/catalog";
import type { ComponentGroup } from "../core/components/spec";
import type { Usage, UsageStats } from "../core/reply/usage";
import { schemaFor } from "./schema";

const count = z.number().int().nonnegative();

const componentName = z.string().refine((name) => Object.hasOwn(COMPONENTS, name), {
  message: "not a catalog component",
}) as unknown as z.ZodType<ComponentName, ComponentName>;

const groups: ReadonlySet<string> = new Set(
  Object.values(COMPONENTS).map((component) => component.group),
);
const componentGroup = z.string().refine((group) => groups.has(group), {
  message: "not a catalog group",
}) as unknown as z.ZodType<ComponentGroup, ComponentGroup>;

const blockCounts = { ui: count, app: count, tool: count, broken: count };

/** One thread's stored count. */
export const usageSchema = schemaFor<Usage>()(
  z.strictObject({
    ...blockCounts,
    components: z.record(z.string(), z.strictObject({ calls: count, blocks: count })),
  }),
);

export const usageStatsSchema = schemaFor<UsageStats>()(
  z.strictObject({
    report: z
      .strictObject({
        threads: count,
        threadsWithUi: count,
        blocks: z.strictObject(blockCounts),
        components: z.array(
          z.strictObject({
            name: componentName,
            group: componentGroup,
            calls: count,
            blocks: count,
            threads: count,
          }),
        ),
      })
      .nullable(),
    scan: z.strictObject({ done: count, total: count }).nullable(),
    error: z.string().nullable(),
  }),
);
