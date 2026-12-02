#!/usr/bin/env node
/**
 * mgate <config.json>                      the MCP proxy
 * mgate gateway --upstream <url/v1>         the OpenAI-compatible gateway (src/gateway.ts)
 *
 * The config names the upstream servers and the profile, as in examples/ksuite/ksuite.json. Relative paths (profile, logFile, taintFile)
 * resolve against the config file. `${VAR}` in an env value
 * is read from the environment, so tokens stay out of the file. `gate` sets the decision mode (`legs`, `values` or `off`),
 * `ruleOfTwo`, `integrity` (hold writes that carry values or links from untrusted text), the vault (SHA-256 of
 * normalised values) and canaries; `spotlight: false` turns the data markers off.
 * `taintFile` names a JSONL log that carries object-level taint across proxy processes (cross-session staging).
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { FileTaintStore, loadProfile, type GateOptions } from "./gate.js";
import { Gateway } from "./gateway.js";
import { McpProxy, type UpstreamConfig } from "./proxy.js";

interface Config {
  profile: string;
  logFile?: string;
  spotlight?: boolean;
  gate?: GateOptions;
  /** A JSONL taint log shared across runs. Relative paths resolve against the config file. */
  taintFile?: string;
  /** Drop taint older than this many milliseconds on load (default: keep all). */
  taintMaxAgeMs?: number;
  servers: Record<string, UpstreamConfig>;
}

if (process.argv[2] === "gateway") {
  const flag = (name: string): string | undefined => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const upstream = flag("upstream") ?? process.env.MGATE_UPSTREAM;
  if (!upstream) {
    console.error("usage: mgate gateway --upstream <url ending in /v1> [--profile profiles/ksuite.json] [--port 8787] [--log audit.jsonl] [--no-spotlight]");
    process.exit(2);
  }
  const profilePath = flag("profile") ?? fileURLToPath(new URL("../profiles/ksuite.json", import.meta.url));
  const gateway = new Gateway({
    upstream,
    profile: loadProfile(profilePath),
    apiKey: process.env.MGATE_UPSTREAM_KEY,
    secret: process.env.MGATE_SECRET,
    logFile: flag("log"),
    spotlight: !process.argv.includes("--no-spotlight"),
  });
  const port = await gateway.listen(Number(flag("port") ?? 8787));
  console.error(`magent-gate gateway on http://127.0.0.1:${port}/v1 -> ${upstream} (profile ${profilePath})`);
} else {
  const path = process.argv[2];
  if (!path) {
    console.error("usage: mgate <config.json> | mgate gateway --upstream <url>");
    process.exit(2);
  }
  const config = JSON.parse(readFileSync(path, "utf8")) as Config;
  const expand = (v: string): string => v.replace(/\$\{(\w+)\}/g, (_, k: string) => process.env[k] ?? "");
  for (const s of Object.values(config.servers)) s.env = Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, expand(v)]));

  const taint = config.taintFile ? new FileTaintStore(resolve(dirname(path), config.taintFile), config.taintMaxAgeMs) : undefined;
  const proxy = new McpProxy({
    servers: config.servers,
    profile: loadProfile(config.profile.split(",").map((p) => resolve(dirname(path), p.trim())).join(",")),
    logFile: config.logFile && resolve(dirname(path), config.logFile),
    spotlight: config.spotlight,
    gate: taint ? { ...config.gate, taint } : config.gate,
  });
  await proxy.connect();
  await proxy.server.connect(new StdioServerTransport());
}
