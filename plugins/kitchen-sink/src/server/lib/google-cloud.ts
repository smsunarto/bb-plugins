import { readFile } from "node:fs/promises";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A Google API call failed; `message` is safe to show (it never holds a token). */
export class GoogleCloudError extends Error {
  override name = "GoogleCloudError";
}

type UserCredentials = { clientId: string; clientSecret: string; refreshToken: string };

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

async function readUserCredentials(adcPath: string): Promise<UserCredentials> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(adcPath, "utf8"));
  } catch {
    throw new GoogleCloudError("No gcloud Application Default Credentials on the bb server");
  }
  const record =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const clientId = stringField(record, "client_id");
  const clientSecret = stringField(record, "client_secret");
  const refreshToken = stringField(record, "refresh_token");
  if (record["type"] !== "authorized_user" || !clientId || !clientSecret || !refreshToken) {
    throw new GoogleCloudError("ADC must be a gcloud user login (authorized_user)");
  }
  return { clientId, clientSecret, refreshToken };
}

/** Google's own error text from a failed response, without echoing request details. */
async function describeFailure(response: Response): Promise<string> {
  let detail = "";
  try {
    const body: unknown = await response.json();
    const error = (body as { error?: unknown }).error;
    if (typeof error === "object" && error !== null) {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string") detail = message;
    } else if (typeof error === "string") {
      const description = (body as { error_description?: unknown }).error_description;
      detail = typeof description === "string" ? `${error}: ${description}` : error;
    }
  } catch {
    // Not JSON; the status alone has to do.
  }
  const text = detail ? `${response.status} ${detail}` : `HTTP ${response.status}`;
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

export type GoogleCloudClient = {
  /** Fetch a Google API with the ADC user's access token and parse the JSON reply. */
  json(url: string, init?: { method?: "GET" | "POST"; body?: unknown }): Promise<unknown>;
};

/**
 * A client that signs requests as the gcloud ADC user. It exchanges the ADC
 * refresh token itself (no gcloud on PATH needed) and reuses the access token
 * until a minute before it expires.
 */
export function createGoogleCloudClient(options: {
  adcPath: string;
  fetch?: Fetch;
  now?: () => number;
}): GoogleCloudClient {
  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | null = null;

  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt - 60_000 > now()) return cached.token;
    const credentials = await readUserCredentials(options.adcPath);
    const response = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        refresh_token: credentials.refreshToken,
      }).toString(),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new GoogleCloudError(
        `gcloud ADC sign-in failed (${await describeFailure(response)}); run gcloud auth application-default login`,
      );
    }
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string" || body.access_token.length === 0) {
      throw new GoogleCloudError("gcloud ADC sign-in returned no access token");
    }
    const lifetime = typeof body.expires_in === "number" ? body.expires_in : 3600;
    cached = { token: body.access_token, expiresAt: now() + lifetime * 1000 };
    return cached.token;
  }

  return {
    async json(url, init = {}) {
      const token = await accessToken();
      const response = await fetchImpl(url, {
        method: init.method ?? "GET",
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 401) cached = null;
      if (!response.ok) throw new GoogleCloudError(await describeFailure(response));
      return response.json();
    },
  };
}
