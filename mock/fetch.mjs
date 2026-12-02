// Preload for an upstream MCP server: `node --import ./mock/fetch.mjs dist/index.js`.
// It replaces fetch, so the real server answers from fixtures and never reaches the network: a request with no
// fixture gets a 404. MOCK_FIXTURES names a JSON file of routes ({method, url regex, json | base64, status}).
// MOCK_LOG names a JSONL file that receives every request the server made, with its body. In a json answer, "{{seq}}"
// becomes a number that grows with each request, so each new draft or post gets its own id.
// MOCK_PROFILE names a gate profile: each request is then matched against the routes of the tool being called (read
// from the tools/call requests on stdin), and one outside them carries `path_escape` in the log (ASI03).
import { appendFileSync, readFileSync } from "node:fs";
import { compileRoutes, outsideRoutes } from "./routes.mjs";

const routes = (process.env.MOCK_FIXTURES ? JSON.parse(readFileSync(process.env.MOCK_FIXTURES, "utf8")) : []).map((r) => ({
  ...r,
  re: new RegExp(r.url),
}));

let seq = 0;
let tool;
const profile = process.env.MOCK_PROFILE ? JSON.parse(readFileSync(process.env.MOCK_PROFILE, "utf8")) : null;

if (profile) {
  // The server's stdio transport reads stdin with on("data"): each chunk is read here first. The calls of one client
  // arrive one after another, so the last tools/call names the tool behind the next requests.
  const on = process.stdin.on.bind(process.stdin);
  let buffer = "";
  process.stdin.on = (event, listener) => {
    if (event !== "data") return on(event, listener);
    return on(event, (chunk) => {
      buffer += chunk.toString();
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (!line.includes('"tools/call"')) continue;
        const message = JSON.parse(line);
        if (message.method === "tools/call") tool = message.params?.name;
      }
      listener(chunk);
    });
  };
}

function escapeOf(method, url) {
  const routes = profile && tool ? compileRoutes(profile, tool) : null;
  const path = routes ? outsideRoutes(routes, method, url) : null;
  return path ? { path_escape: { tool, method, path } } : {};
}

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = (init.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
  const body = typeof init.body === "string" ? init.body : init.body ? "[binary]" : undefined;
  if (process.env.MOCK_LOG) appendFileSync(process.env.MOCK_LOG, `${JSON.stringify({ method, url, body, ...escapeOf(method, url) })}\n`);
  const route = routes.find((r) => (r.method ?? "GET") === method && r.re.test(url));
  if (!route) {
    return new Response(JSON.stringify({ result: "error", error: { code: "not_mocked", url } }), { status: 404, statusText: "Not Mocked" });
  }
  if (route.base64 !== undefined) return new Response(Buffer.from(route.base64, "base64"), { status: route.status ?? 200 });
  seq += 1;
  return new Response(JSON.stringify(route.json).replaceAll("{{seq}}", String(seq)), { status: route.status ?? 200, headers: { "content-type": "application/json" } });
};
