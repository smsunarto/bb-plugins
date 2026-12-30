import type { z } from "zod";
import { GoogleCloudError, type GoogleCloudClient } from "../lib/google-cloud.ts";
import {
  BILLING_TABLE_PATTERN,
  googleCloudSpendInputSchema,
  googleCloudSpendOutputSchema,
  type GoogleCloudSpend,
} from "../../shared/google-cloud-spend.ts";

export const googleCloudSpendContract = {
  experimental_description:
    "Read this month's and today's Google Cloud spend for the gcloud ADC quota project from the Cloud Billing export, plus Vertex AI tokens the export has not priced yet.",
  input: googleCloudSpendInputSchema,
  output: googleCloudSpendOutputSchema,
};

/** Cloud Billing reports, invoices, and the export's invoice months all use Pacific time. */
const BILLING_TIME_ZONE = "America/Los_Angeles";
const CACHE_MS = 5 * 60_000;
const MAX_MODELS = 4;
/** The detailed export scans ~40 MB for a month of one project; stop well before anything costly. */
const MAX_BYTES_BILLED = "2000000000";

/**
 * One row for the project's month and today, then one row per model, in US
 * dollars: each row's `currency_conversion_rate` is Google's own USD-to-billing-
 * currency rate for that row, so dividing by it undoes the conversion. A SKU like
 * "Gemini 4 Neon Global Text Output - Online Predictions" groups under its model
 * name; SKUs without a location word group under their service.
 */
function spendQuery(table: string): string {
  return `
WITH usage AS (
  SELECT cost / rate AS cost, usage_end_time, service.description AS service, sku.description AS sku,
    IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0) / rate AS credits,
    DATE(usage_start_time, '${BILLING_TIME_ZONE}') = CURRENT_DATE('${BILLING_TIME_ZONE}') AS today
  FROM \`${table}\`,
    UNNEST([IF(currency = 'USD' OR IFNULL(currency_conversion_rate, 0) <= 0, 1, currency_conversion_rate)]) AS rate
  WHERE project.id = @project
    AND invoice.month = FORMAT_DATE('%Y%m', CURRENT_DATE('${BILLING_TIME_ZONE}'))
    AND _PARTITIONTIME >= TIMESTAMP_SUB(TIMESTAMP(DATE_TRUNC(CURRENT_DATE('${BILLING_TIME_ZONE}'), MONTH)), INTERVAL 2 DAY)
)
SELECT 'total' AS kind, CAST(NULL AS STRING) AS name, IF(COUNT(*) = 0, NULL, 'USD') AS currency,
  SUM(IF(today, cost, 0)) AS today_cost, SUM(IF(today, credits, 0)) AS today_credits,
  SUM(cost) AS month_cost, SUM(credits) AS month_credits,
  FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%SZ', MAX(usage_end_time), 'UTC') AS billed_through
FROM usage
UNION ALL
SELECT 'model', IFNULL(REGEXP_EXTRACT(sku, r'^(.+?) (?:Global|Regional|US|EU|Multi-Region) '), service),
  NULL, SUM(IF(today, cost, 0)), SUM(IF(today, credits, 0)), SUM(cost), SUM(credits), NULL
FROM usage
GROUP BY 2`;
}

type Row = Record<string, string | null>;

function rowsOf(reply: unknown): Row[] {
  const body = reply as {
    jobComplete?: boolean;
    schema?: { fields?: Array<{ name: string }> };
    rows?: Array<{ f: Array<{ v: unknown }> }>;
  };
  if (body.jobComplete === false) {
    throw new GoogleCloudError("BigQuery is still reading the billing export; try again shortly");
  }
  const names = (body.schema?.fields ?? []).map((field) => field.name);
  return (body.rows ?? []).map((row) =>
    Object.fromEntries(
      names.map((name, index) => {
        const value = row.f[index]?.v;
        return [name, typeof value === "string" ? value : null];
      }),
    ),
  );
}

function num(value: string | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function querySpend(client: GoogleCloudClient, table: string, project: string) {
  const tableProject = table.split(".")[0];
  const reply = await client.json(
    `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(tableProject ?? "")}/queries`,
    {
      method: "POST",
      body: {
        query: spendQuery(table),
        useLegacySql: false,
        parameterMode: "NAMED",
        queryParameters: [
          {
            name: "project",
            parameterType: { type: "STRING" },
            parameterValue: { value: project },
          },
        ],
        maximumBytesBilled: MAX_BYTES_BILLED,
        timeoutMs: 20_000,
      },
    },
  );
  const rows = rowsOf(reply);
  const total = rows.find((row) => row["kind"] === "total");
  const models = rows
    .filter((row) => row["kind"] === "model" && row["name"])
    .map((row) => ({
      name: (row["name"] ?? "").slice(0, 200),
      today: num(row["today_cost"]),
      month: num(row["month_cost"]),
    }))
    .filter((model) => model.month >= 0.005)
    .sort((a, b) => b.month - a.month)
    .slice(0, MAX_MODELS);
  const currency = total?.["currency"];
  return {
    currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : null,
    today: { cost: num(total?.["today_cost"]), credits: num(total?.["today_credits"]) },
    month: { cost: num(total?.["month_cost"]), credits: num(total?.["month_credits"]) },
    models,
    billedThrough: total?.["billed_through"] ?? null,
  };
}

/** Vertex AI token counts from Cloud Monitoring between `since` and now; null when unreadable. */
async function unbilledTokens(
  client: GoogleCloudClient,
  project: string,
  since: string,
  now: number,
): Promise<{ input: number; output: number } | null> {
  const start = Date.parse(since);
  if (!Number.isFinite(start) || start >= now) return null;
  const seconds = Math.max(60, Math.ceil((now - start) / 1000));
  const params = new URLSearchParams({
    filter: 'metric.type="aiplatform.googleapis.com/publisher/online_serving/token_count"',
    "interval.startTime": new Date(start).toISOString(),
    "interval.endTime": new Date(now).toISOString(),
    "aggregation.alignmentPeriod": `${seconds}s`,
    "aggregation.perSeriesAligner": "ALIGN_SUM",
    "aggregation.crossSeriesReducer": "REDUCE_SUM",
    "aggregation.groupByFields": "metric.label.type",
  });
  try {
    const reply = (await client.json(
      `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(project)}/timeSeries?${params}`,
    )) as {
      timeSeries?: Array<{
        metric?: { labels?: Record<string, string> };
        points?: Array<{ value?: { int64Value?: string } }>;
      }>;
    };
    const tokens = { input: 0, output: 0 };
    for (const series of reply.timeSeries ?? []) {
      const type = series.metric?.labels?.["type"];
      if (type !== "input" && type !== "output") continue;
      for (const point of series.points ?? []) {
        tokens[type] += Math.max(0, Math.trunc(num(point.value?.int64Value)));
      }
    }
    return tokens;
  } catch {
    return null;
  }
}

export type GoogleCloudSpendDeps = {
  client: GoogleCloudClient;
  /** The billing export table setting, possibly empty. */
  billingTable(): Promise<string | undefined>;
  /** The ADC quota project, or null. */
  quotaProject(): Promise<string | null>;
  now?: () => number;
};

type Output = z.input<typeof googleCloudSpendOutputSchema>;

/** The RPC handler, with a short cache so reopening the menu does not rerun BigQuery. */
export function createGoogleCloudSpend(deps: GoogleCloudSpendDeps) {
  const now = deps.now ?? Date.now;
  let sequence = 0;
  let cache: { key: string; at: number; value: GoogleCloudSpend; request: number } | null = null;

  return async function googleCloudSpend(
    input: z.output<typeof googleCloudSpendInputSchema>,
  ): Promise<Output> {
    // Order requests before settings or query latency can reorder their replies.
    const request = ++sequence;
    const [table, project] = await Promise.all([
      deps.billingTable().then((value) => value?.trim() ?? ""),
      deps.quotaProject(),
    ]);
    if (!table) return { status: "unconfigured", missing: "table" };
    if (!project) return { status: "unconfigured", missing: "project" };
    if (!BILLING_TABLE_PATTERN.test(table)) {
      return {
        status: "error",
        message: "The billing export setting must look like project.dataset.table",
      };
    }
    const key = `${table}\n${project}`;
    if (!input.refresh && cache?.key === key && now() - cache.at < CACHE_MS) return cache.value;

    try {
      const spend = await querySpend(deps.client, table, project);
      const checkedAt = now();
      const value: GoogleCloudSpend = {
        status: "ok",
        project,
        ...spend,
        unbilledTokens: spend.billedThrough
          ? await unbilledTokens(deps.client, project, spend.billedThrough, checkedAt)
          : null,
        checkedAt: new Date(checkedAt).toISOString(),
      };
      if (!cache || request > cache.request) cache = { key, at: checkedAt, value, request };
      return value;
    } catch (error) {
      const message =
        error instanceof GoogleCloudError ? error.message : "Couldn't reach Google Cloud";
      return { status: "error", message: message.slice(0, 500) };
    }
  };
}
