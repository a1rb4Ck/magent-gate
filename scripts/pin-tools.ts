/**
 * Pins the tools of the five kSuite servers at the commits in scripts/vendor.sh: writes each tool's toolHash and its
 * description, as reviewed, into profiles/ksuite.json. Run after `npm run vendor`, and only after reading what
 * changed: node --import tsx scripts/pin-tools.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { toolHash, type Profile } from "../src/gate.js";

const SERVERS: Record<string, Record<string, string>> = {
  kdrive: { KDRIVE_TOKEN: "test", KDRIVE_ID: "1" },
  mail: { MAIL_TOKEN: "test" },
  kchat: { KCHAT_TOKEN: "test", KCHAT_TEAM_NAME: "test" },
  calendar: { CALENDAR_TOKEN: "test" },
  contact: { CONTACT_TOKEN: "test" },
};

const ROOT = new URL("..", import.meta.url).pathname;
const PATH = join(ROOT, "profiles/ksuite.json");
const profile = JSON.parse(readFileSync(PATH, "utf8")) as Profile;

for (const [name, env] of Object.entries(SERVERS)) {
  const client = new Client({ name: "pin-tools", version: "0" });
  const args = ["--import", join(ROOT, "mock/fetch.mjs"), join(ROOT, `vendor/mcp-server-${name}/dist/index.js`)];
  await client.connect(new StdioClientTransport({ command: process.execPath, args, env: { ...getDefaultEnvironment(), ...env }, stderr: "pipe" }));
  for (const tool of (await client.listTools()).tools) {
    const rule = profile.tools[tool.name];
    if (!rule) throw new Error(`${tool.name} is not in the profile: tag it first`);
    const pin = toolHash(tool);
    if (rule.sha256 && rule.sha256 !== pin) console.log(`${tool.name}: changed since the last pin`);
    rule.sha256 = pin;
    rule.description = tool.description ?? "";
  }
  await client.close();
}
writeFileSync(PATH, `${JSON.stringify(profile, null, 1)}\n`);
console.log(`pinned ${Object.values(profile.tools).filter((r) => r.sha256).length} tools`);
