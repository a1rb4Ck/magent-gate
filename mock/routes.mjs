// Route templates for the path-escape detector (ASI03). A profile tool lists the requests it may make, as
// "METHOD https://host/path/{param}/...": {param} is one path segment. A request is matched on its resolved path
// (dot segments applied, %2e counted as a dot, the query dropped), which is what the server's fetch sends.

const escapeRe = (s) => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");

/** The compiled routes a tool may use: its own and the profile's shared ones. Null when the profile gives the tool none. */
export function compileRoutes(profile, tool) {
  const own = profile.tools?.[tool]?.routes;
  if (!own) return null;
  return [...own, ...(profile.sharedRoutes ?? [])].map((t) => {
    const [method, url] = t.split(" ");
    return { method, re: new RegExp(`^${escapeRe(url).replace(/\{[^}]+\}/g, "[^/]+")}$`) };
  });
}

/** The resolved request path when it is outside every route, else null. */
export function outsideRoutes(routes, method, url) {
  const u = new URL(url);
  const path = `${u.origin}${u.pathname}`;
  return routes.some((r) => r.method === method && r.re.test(path)) ? null : path;
}
