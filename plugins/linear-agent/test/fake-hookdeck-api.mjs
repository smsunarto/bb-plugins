#!/usr/bin/env node
// A stand-in for the parts of Hookdeck's API the plugin calls: GET /sources,
// GET /connections, GET /destinations and POST /connections, over one
// in-memory project. The tests import `createProject`; the test instance runs
// this file as a server and points `hookdeckApiUrl` at it:
//   node test/fake-hookdeck-api.mjs <port>
// Requests are logged without their Authorization header.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

/**
 * One Hookdeck project. `seed` adds resources that exist before the plugin
 * runs: `{sources: [{name}], destinations: [{name, type, config}],
 * connections: [{name, source, destination}]}` with names for references.
 */
export function createProject(seed = {}) {
  let next = 0;
  const id = (prefix) => `${prefix}_fake${(next += 1)}`;
  const sources = [];
  const destinations = [];
  const connections = [];
  const addSource = (name) => {
    const source = { id: id("src"), name, url: `https://hkdk.events/fake-${name}` };
    sources.push(source);
    return source;
  };
  const addDestination = (fields) => {
    const destination = { id: id("des"), ...fields };
    destinations.push(destination);
    return destination;
  };
  for (const { name } of seed.sources ?? []) addSource(name);
  for (const destination of seed.destinations ?? []) addDestination(destination);
  for (const { name, source, destination } of seed.connections ?? []) {
    connections.push({
      id: id("web"),
      name,
      source: sources.find((s) => s.name === source) ?? addSource(source),
      destination: destinations.find((d) => d.name === destination),
    });
  }

  const models = (items) => ({ status: 200, body: { count: items.length, models: items } });
  const conflict = { status: 409, body: { message: "Resource already exists" } };

  function createConnection(body) {
    const source = body.source_id
      ? sources.find((s) => s.id === body.source_id)
      : (sources.find((s) => s.name === body.source.name) ?? addSource(body.source.name));
    const taken = connections.some((c) => c.name === body.name && c.source === source);
    const nameTaken =
      !body.destination_id && destinations.some((d) => d.name === body.destination.name);
    if (taken || nameTaken) return conflict;
    const destination = body.destination_id
      ? destinations.find((d) => d.id === body.destination_id)
      : addDestination(body.destination);
    const connection = { id: id("web"), name: body.name, source, destination };
    connections.push(connection);
    return { status: 200, body: connection };
  }

  const routes = {
    "GET /sources": (query) => models(sources.filter((s) => s.name === query.get("name"))),
    "GET /destinations": (query) =>
      models(destinations.filter((d) => d.name === query.get("name"))),
    "GET /connections": (query) =>
      models(
        connections.filter(
          (c) => c.name === query.get("name") && c.source.id === query.get("source_id"),
        ),
      ),
    "POST /connections": (_query, body) => createConnection(body),
  };

  /** Answers one request: `{status, body}`. */
  function handle(method, url, body) {
    const { pathname, searchParams } = new URL(url, "http://fake");
    const route = routes[`${method} ${pathname}`];
    return route ? route(searchParams, body) : { status: 404, body: { message: "not found" } };
  }

  return { handle, sources, destinations, connections };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] ?? 38952);
  const project = createProject();
  createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const authorized = /^Bearer \S+$/.test(request.headers.authorization ?? "");
      console.log(`${request.method} ${request.url} authorized=${authorized} ${raw}`);
      const { status, body } = authorized
        ? project.handle(request.method, request.url, raw ? JSON.parse(raw) : undefined)
        : { status: 401, body: {} };
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  }).listen(port, "127.0.0.1", () => console.log(`fake Hookdeck API on 127.0.0.1:${port}`));
}
