import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

/**
 * What a Google Cloud project spent, read from its billing account's BigQuery export.
 * Mirrored by `struct CloudSpend` in native/UsageBar.swift.
 *
 * The export lags hours to a day behind usage, so `billedThrough` says how far it got.
 * Amounts are gross cost in US dollars, converted with the export's own
 * `currency_conversion_rate`; `credits` is what credits covered, as a positive amount.
 */
export interface CloudSpend {
  project: string;
  /** `USD`, or null when the project has no billed usage in the last 7 days. */
  currency: string | null;
  today: { cost: number; credits: number };
  /** Today and the six days before it, in the server's time zone. */
  week: { cost: number; credits: number };
  /** End of the latest usage hour the export covers, epoch ms. */
  billedThrough: number | null;
  observedAt: number;
}

/** The menu's copy: the last reading, and why the newest read failed. */
export type CloudSpendView = CloudSpend & { error: string | null };

/** `project.dataset.table`, as BigQuery's console copies it. */
const TABLE = /^([a-z][a-z0-9-]{4,61}[a-z0-9])\.([A-Za-z0-9_]{1,1024})\.([A-Za-z0-9_-]{1,1024})$/;

export function parseExportTable(value: string): { project: string; path: string } | null {
  const match = TABLE.exec(value.trim());
  return match ? { project: match[1]!, path: `${match[1]}.${match[2]}.${match[3]}` } : null;
}

/** Each query bills the export's project; the partition filter keeps it to a few MB. */
const MAX_BYTES_BILLED = 1_000_000_000;
const QUERY_TIMEOUT_MS = 20_000;

function spendQuery(table: string): string {
  // The table name is validated by parseExportTable; everything else is a parameter.
  return `
SELECT
  'USD' AS currency,
  SUM(IF(day = CURRENT_DATE(@tz), cost, 0)) AS today_cost,
  SUM(IF(day = CURRENT_DATE(@tz), credits, 0)) AS today_credits,
  SUM(cost) AS week_cost,
  SUM(credits) AS week_credits,
  MAX(usage_end_time) AS billed_through
FROM (
  SELECT
    -- The export is in the billing account's currency; this rate converts it back to US dollars.
    cost / NULLIF(currency_conversion_rate, 0) AS cost,
    usage_end_time,
    DATE(usage_start_time, @tz) AS day,
    IFNULL((SELECT SUM(credit.amount) FROM UNNEST(credits) AS credit), 0)
      / NULLIF(currency_conversion_rate, 0) AS credits
  FROM \`${table}\`
  WHERE project.id = @project
    AND _PARTITIONTIME >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 10 DAY)
    AND DATE(usage_start_time, @tz) >= DATE_SUB(CURRENT_DATE(@tz), INTERVAL 6 DAY)
)
HAVING COUNT(*) > 0`;
}

const cellSchema = z.object({ v: z.string().nullable() });
const queryResponseSchema = z.object({
  jobComplete: z.boolean(),
  rows: z.array(z.object({ f: z.array(cellSchema) })).optional(),
});
const errorResponseSchema = z.object({ error: z.object({ message: z.string() }) });

const number = (cell: z.infer<typeof cellSchema> | undefined) => {
  const value = Number(cell?.v ?? 0);
  return Number.isFinite(value) ? value : 0;
};

/** One BigQuery response into spend. Credits arrive negative; the card shows them positive. */
export function parseSpendResponse(body: unknown, project: string, observedAt: number): CloudSpend {
  const parsed = queryResponseSchema.parse(body);
  if (!parsed.jobComplete) throw new Error("BigQuery did not finish the spend query in time.");
  const row = parsed.rows?.[0]?.f;
  if (!row) {
    return {
      project,
      currency: null,
      today: { cost: 0, credits: 0 },
      week: { cost: 0, credits: 0 },
      billedThrough: null,
      observedAt,
    };
  }
  // useInt64Timestamp: TIMESTAMP cells are microseconds since the epoch.
  const through = row[5]?.v == null ? null : Math.round(Number(row[5].v) / 1000);
  return {
    project,
    currency: row[0]?.v ?? null,
    today: { cost: number(row[1]), credits: Math.abs(number(row[2])) },
    week: { cost: number(row[3]), credits: Math.abs(number(row[4])) },
    billedThrough: through !== null && Number.isFinite(through) ? through : null,
    observedAt,
  };
}

/** An OAuth access token for BigQuery, from this machine's Application Default Credentials. */
export type TokenSource = (signal: AbortSignal) => Promise<string>;

const authorizedUserSchema = z.object({
  type: z.literal("authorized_user"),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  refresh_token: z.string().min(1),
});
const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});

function adcPath(env: NodeJS.ProcessEnv): string {
  if (env.GOOGLE_APPLICATION_CREDENTIALS) return env.GOOGLE_APPLICATION_CREDENTIALS;
  if (process.platform === "win32" && env.APPDATA) {
    return join(env.APPDATA, "gcloud", "application_default_credentials.json");
  }
  return join(homedir(), ".config", "gcloud", "application_default_credentials.json");
}

/**
 * User credentials from `gcloud auth application-default login` refresh directly, and
 * the token is reused until a minute before it expires. Other kinds, such as service
 * accounts, ask gcloud. Tokens are never logged or kept on disk.
 */
export function adcTokenSource(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  now = Date.now,
): TokenSource {
  let cached: { token: string; expiresAt: number } | null = null;
  return async (signal) => {
    if (cached && now() < cached.expiresAt) return cached.token;
    let credentials: z.infer<typeof authorizedUserSchema> | null = null;
    try {
      const parsed = authorizedUserSchema.safeParse(
        JSON.parse(await readFile(adcPath(env), "utf8")),
      );
      credentials = parsed.success ? parsed.data : null;
    } catch {
      credentials = null;
    }
    if (!credentials) {
      const { stdout } = await promisify(execFile)(
        "gcloud",
        ["auth", "application-default", "print-access-token"],
        { signal, timeout: QUERY_TIMEOUT_MS, env },
      );
      const token = stdout.trim();
      if (!token) throw new Error("gcloud returned no access token.");
      cached = { token, expiresAt: now() + 5 * 60_000 };
      return token;
    }
    const response = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: credentials.client_id,
        client_secret: credentials.client_secret,
        refresh_token: credentials.refresh_token,
        grant_type: "refresh_token",
      }),
      signal,
    });
    if (!response.ok) {
      throw new Error(
        `Application Default Credentials were refused (HTTP ${response.status}). Run gcloud auth application-default login.`,
      );
    }
    const token = tokenResponseSchema.parse(await response.json());
    cached = {
      token: token.access_token,
      expiresAt: now() + (token.expires_in - 60) * 1000,
    };
    return token.access_token;
  };
}

/** Read one project's spend from a billing export table. Rejects with a readable reason. */
export type CloudSpendReader = (args: {
  table: string;
  project: string;
  signal: AbortSignal;
}) => Promise<CloudSpend>;

export function createCloudSpendReader(
  token: TokenSource = adcTokenSource(),
  fetchImpl: typeof fetch = fetch,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  now = Date.now,
): CloudSpendReader {
  return async ({ table, project, signal }) => {
    const parsed = parseExportTable(table);
    if (!parsed) throw new Error("The billing export table must be project.dataset.table.");
    const response = await fetchImpl(
      `https://bigquery.googleapis.com/bigquery/v2/projects/${parsed.project}/queries`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await token(signal)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: spendQuery(parsed.path),
          useLegacySql: false,
          parameterMode: "NAMED",
          queryParameters: [
            {
              name: "project",
              parameterType: { type: "STRING" },
              parameterValue: { value: project },
            },
            { name: "tz", parameterType: { type: "STRING" }, parameterValue: { value: timeZone } },
          ],
          maximumBytesBilled: String(MAX_BYTES_BILLED),
          timeoutMs: QUERY_TIMEOUT_MS,
          formatOptions: { useInt64Timestamp: true },
        }),
        signal,
      },
    );
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = errorResponseSchema.safeParse(body);
      throw new Error(
        error.success
          ? `BigQuery: ${error.data.error.message}`
          : `BigQuery answered HTTP ${response.status}.`,
      );
    }
    return parseSpendResponse(body, project, now());
  };
}
