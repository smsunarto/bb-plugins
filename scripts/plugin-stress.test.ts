import { expect, test } from "vite-plus/test";
import { catalogListing } from "../plugins/agent-instructions/src/contract/catalog";
import { storedAnnotationSchema } from "../plugins/agentation/lib/afs";
import { ruleSchema } from "../plugins/slopcop/lib/types";
import { hostRowsSchema } from "../plugins/source-control/src/core/review";
import { stressData } from "./plugin-stress";

test("fixture data fits the plugins' real read contracts and pagination limits", () => {
  const data = stressData("huge", Date.now());
  expect(catalogListing.parse(data.catalog).docs).toHaveLength(1000);
  expect(ruleSchema.array().parse(data.rules)).toHaveLength(1000);
  expect(data.runs).toHaveLength(50);
  expect(storedAnnotationSchema.array().parse(data.annotations)).toHaveLength(1000);
  const rows = Object.values(data.byHost).flatMap(
    (value) => hostRowsSchema.parse(value).read?.rows ?? [],
  );
  expect(new Set(rows.map((row) => row.key)).size).toBe(1000);
});
