// A stand-in for the parts of Hookdeck's API the plugin calls: GET /sources,
// GET /sources/{id}, GET /connections, GET /destinations and POST /connections, and for the
// replay of missed deliveries GET /requests, GET /requests/{id}/ignored_events
// and POST /requests/{id}/retry, over one in-memory project. Tests answer the plugin's fetch with `createProject`
// (see fixtures.ts); the plugin itself only ever calls Hookdeck's own API.

/** GET /requests over `requests`, with the filters and paging the plugin uses. */
function listRequests(requests, query) {
  const since = query.get("ingested_at[gte]") ?? "";
  const limit = Number(query.get("limit") ?? 100);
  const start = Number(query.get("next") ?? 0);
  const matching = requests
    .filter((r) => r.source_id === query.get("source_id") && r.ingested_at >= since)
    .sort((a, b) => a.ingested_at.localeCompare(b.ingested_at));
  const page = matching.slice(start, start + limit);
  const models = page.map((request) => {
    const model = Object.assign({}, request, { ignored_count: request.ignored.length });
    delete model.ignored;
    return model;
  });
  const next = start + limit < matching.length ? String(start + limit) : null;
  return { status: 200, body: { pagination: { next }, count: page.length, models } };
}

/** GET /requests/{id}/ignored_events and POST /requests/{id}/retry; null for other paths. */
function requestRoute(requests, retries, retryAnswers, method, pathname, body) {
  const match = /^\/requests\/([^/]+)\/(ignored_events|retry)$/.exec(pathname);
  const request = match && requests.find((r) => r.id === decodeURIComponent(match[1]));
  if (!request) return null;
  if (method === "GET" && match[2] === "ignored_events") {
    const models = request.ignored.map((event) =>
      Object.assign({}, event, { request_id: request.id }),
    );
    return { status: 200, body: { count: models.length, models } };
  }
  if (method === "POST" && match[2] === "retry") {
    retries.push({ requestId: request.id, webhookIds: body?.webhook_ids ?? [] });
    // As Hookdeck's RetryRequest: the events the retry created, which may be none.
    const answer = retryAnswers.shift();
    if (answer !== undefined) return { status: 200, body: answer };
    const events = (body?.webhook_ids ?? []).map((webhookId, index) => ({
      id: `evt_retry_${retries.length}_${index}`,
      webhook_id: webhookId,
    }));
    return { status: 200, body: { request: { id: request.id }, events } };
  }
  return null;
}

/**
 * One Hookdeck project. `seed` adds resources that exist before the plugin
 * runs: `{sources: [{name, config?, authenticated?}], destinations: [{name, type, config}],
 * connections: [{name, source, destination, paused_at?}]}` with names for references.
 */
export function createProject(seed = {}) {
  let next = 0;
  const id = (prefix) => `${prefix}_fake${(next += 1)}`;
  const sources = [];
  const destinations = [];
  const connections = [];
  // As Hookdeck: a Source accepts PUT, POST, PATCH and DELETE unless its config says otherwise.
  const addSource = ({ name, config, authenticated = false }) => {
    const source = {
      id: id("src"),
      name,
      url: `https://hkdk.events/fake-${name}`,
      authenticated,
      config: {
        allowed_http_methods: ["POST", "PUT", "PATCH", "DELETE"],
        custom_response: null,
        ...config,
      },
    };
    sources.push(source);
    return source;
  };
  const addDestination = (fields) => {
    const destination = { id: id("des"), ...fields };
    destinations.push(destination);
    return destination;
  };
  for (const source of seed.sources ?? []) addSource(source);
  for (const destination of seed.destinations ?? []) addDestination(destination);
  for (const { name, source, destination, paused_at = null } of seed.connections ?? []) {
    connections.push({
      id: id("web"),
      name,
      paused_at,
      source: sources.find((s) => s.name === source) ?? addSource({ name: source }),
      destination: destinations.find((d) => d.name === destination),
    });
  }

  /** `{id, source_id, ingested_at, ignored: [{webhook_id, cause}]}`; tests push to it. */
  const requests = [];
  /** Every retry the plugin asked for: `{requestId, webhookIds}`. */
  const retries = [];
  /** Bodies the next retries answer with instead of their created events, in order. */
  const retryAnswers = [];
  /** Answers this many GET /requests (or GET /sources) calls with HTTP 503 before serving them. */
  const outage = { requests: 0, sources: 0 };
  const models = (items) => ({ status: 200, body: { count: items.length, models: items } });
  const conflict = { status: 409, body: { message: "Resource already exists" } };

  function createConnection(body) {
    const source = body.source_id
      ? sources.find((s) => s.id === body.source_id)
      : (sources.find((s) => s.name === body.source.name) ?? addSource(body.source));
    const taken = connections.some((c) => c.name === body.name && c.source === source);
    const nameTaken =
      !body.destination_id && destinations.some((d) => d.name === body.destination.name);
    if (taken || nameTaken) return conflict;
    const destination = body.destination_id
      ? destinations.find((d) => d.id === body.destination_id)
      : addDestination(body.destination);
    const connection = { id: id("web"), name: body.name, source, destination, paused_at: null };
    connections.push(connection);
    return { status: 200, body: connection };
  }

  const routes = {
    "GET /sources": (query) => {
      if (outage.sources > 0) {
        outage.sources -= 1;
        return { status: 503, body: { message: "unavailable" } };
      }
      return models(sources.filter((s) => s.name === query.get("name")));
    },
    "GET /destinations": (query) =>
      models(destinations.filter((d) => d.name === query.get("name"))),
    // `name` is optional: without it, every connection of the Source.
    "GET /connections": (query) =>
      models(
        connections.filter(
          (c) =>
            (!query.has("name") || c.name === query.get("name")) &&
            c.source.id === query.get("source_id"),
        ),
      ),
    "POST /connections": (_query, body) => createConnection(body),
    "GET /requests": (query) => {
      if (outage.requests === 0) return listRequests(requests, query);
      outage.requests -= 1;
      return { status: 503, body: { message: "unavailable" } };
    },
  };

  /** Answers one request: `{status, body}`. */
  function handle(method, url, body) {
    const { pathname, searchParams } = new URL(url, "http://fake");
    const route = routes[`${method} ${pathname}`];
    if (route) return route(searchParams, body);
    const detail = method === "GET" && /^\/sources\/([^/]+)$/.exec(pathname);
    if (detail) {
      const source = sources.find((s) => s.id === decodeURIComponent(detail[1]));
      if (source) return { status: 200, body: source };
    }
    return (
      requestRoute(requests, retries, retryAnswers, method, pathname, body) ?? {
        status: 404,
        body: { message: "not found" },
      }
    );
  }

  return { handle, sources, destinations, connections, requests, retries, retryAnswers, outage };
}
