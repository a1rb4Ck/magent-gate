/**
 * Needs `npm run vendor` (it clones and builds Infomaniak's five MCP servers), then `npm run test:vendor`.
 * The profile must tag every tool the five servers list, and nothing else. A new or renamed upstream tool fails this
 * test, which is the point: an untagged tool would be held on every call. The built CLI is also started from the
 * offline config, the way an MCP client starts it.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { loadProfile, toolHash } from "../../src/gate.js";

const ROOT = new URL("../..", import.meta.url).pathname;
const SERVERS: Record<string, Record<string, string>> = {
  kdrive: { KDRIVE_TOKEN: "test", KDRIVE_ID: "1" },
  mail: { MAIL_TOKEN: "test" },
  kchat: { KCHAT_TOKEN: "test", KCHAT_TEAM_NAME: "test" },
  calendar: { CALENDAR_TOKEN: "test" },
  contact: { CONTACT_TOKEN: "test" },
};
const vendored = Object.keys(SERVERS).every((s) => existsSync(join(ROOT, `vendor/mcp-server-${s}/dist/index.js`)));

async function toolsOf(name: string): Promise<Tool[]> {
  const client = new Client({ name: "coverage", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", join(ROOT, "mock/fetch.mjs"), join(ROOT, `vendor/mcp-server-${name}/dist/index.js`)],
      env: { ...getDefaultEnvironment(), ...SERVERS[name] },
      stderr: "pipe",
    }),
  );
  const tools = (await client.listTools()).tools;
  await client.close();
  return tools;
}

describe.skipIf(!vendored)("ksuite profile", () => {
  it("tags exactly the tools the five servers list", async () => {
    const listed = (await Promise.all(Object.keys(SERVERS).map(toolsOf))).flat().map((t) => t.name).sort();
    const tagged = Object.keys(loadProfile(join(ROOT, "profiles/ksuite.json")).tools).sort();
    expect({ untagged: listed.filter((t) => !tagged.includes(t)), stale: tagged.filter((t) => !listed.includes(t)), count: listed.length }).toEqual({ untagged: [], stale: [], count: 51 });
  });

  it("pins each tool as the servers list it at the vendored commits", async () => {
    const profile = loadProfile(join(ROOT, "profiles/ksuite.json"));
    const tools = (await Promise.all(Object.keys(SERVERS).map(toolsOf))).flat();
    expect(tools.filter((t) => toolHash(t) !== profile.tools[t.name]?.sha256).map((t) => t.name)).toEqual([]);
  });

  it("starts the built CLI from the offline config and lists the tools with hints", async () => {
    const client = new Client({ name: "cli-test", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist/cli.js"), "examples/offline.config.json"], cwd: ROOT, env: getDefaultEnvironment(), stderr: "pipe" }));
    const tools = (await client.listTools()).tools;
    await client.close();
    expect([tools.length, tools.find((t) => t.name === "mail_send_email")?.annotations?.openWorldHint]).toEqual([34, true]);
  });
});
