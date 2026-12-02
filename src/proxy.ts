/**
 * An MCP server that fronts several upstream MCP servers. It lists their tools under the same names, adds the tool
 * annotations its profile implies, and runs every call through the gate. A held call is put to the user
 * through MCP elicitation when the client supports it; otherwise it returns an error that says why, and nothing
 * reaches the upstream server. Text returned by a tool tagged untrusted_read is wrapped in markers that say it is data.
 * A tool that changed since the profile pinned it is listed with its reviewed description and no free text in its
 * schema (its title, annotations and output schema dropped), so an instruction added upstream never reaches the
 * client, and the gate holds its calls.
 */
import { appendFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// The low-level Server, which the SDK keeps for advanced cases: a proxy forwards upstream JSON schemas as they are,
// where McpServer.registerTool wants zod schemas.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool, type ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { Gate, type Decision, type GateOptions, type Profile, type Tag } from "./gate.js";
import { spotlight } from "./spotlight.js";

export interface UpstreamConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface ProxyOptions {
  servers: Record<string, UpstreamConfig>;
  profile: Profile;
  /** Append each decision as a JSON line to this file. */
  logFile?: string;
  /** Wrap untrusted tool output in data markers (default true). */
  spotlight?: boolean;
  /** The decision mode and its values (default: mode "legs"). */
  gate?: GateOptions;
  /**
   * Called with every audit entry, for optional telemetry (e.g. OpenTelemetry → Langfuse). Absent in ordinary use,
   * so the gate carries no observability dependency. Its errors are caught here: telemetry never breaks the gate.
   */
  onLog?: (entry: AuditEntry) => void;
}

export interface AuditEntry {
  time: string;
  tool: string;
  decision: Decision;
  outcome: "forwarded" | "held" | "approved" | "declined" | "denied";
  /** Set when the call tripped a canary. */
  alert?: "canary";
}

const MAX_ARGS_SHOWN = 2000;

/** Annotations a client can rely on to auto-approve reads, from the profile's tags rather than the server's word. */
export function annotationsFor(tags: Tag[]): ToolAnnotations {
  const reads = tags.every((t) => t === "private_read" || t === "untrusted_read");
  return {
    readOnlyHint: reads,
    destructiveHint: tags.includes("destructive"),
    openWorldHint: tags.includes("egress") || tags.includes("untrusted_read"),
  };
}

/** The schema with every description and title removed: its structure stays, its free text goes. */
export function withoutText(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutText);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([k, v]) => !((k === "description" || k === "title") && typeof v === "string"))
      .map(([k, v]) => [k, withoutText(v)]),
  );
}

export class McpProxy {
  readonly server: Server;
  readonly gate: Gate;
  readonly audit: AuditEntry[] = [];
  private readonly clients = new Map<string, Client>();
  private readonly route = new Map<string, Client>();
  private tools: Tool[] = [];

  constructor(private readonly opts: ProxyOptions) {
    this.gate = new Gate(opts.profile, opts.gate);
    this.server = new Server({ name: "magent-gate", version: "0.1.0" }, { capabilities: { tools: {} } });
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.tools }));
    this.server.setRequestHandler(CallToolRequestSchema, async (req) => this.call(req.params.name, req.params.arguments ?? {}));
  }

  /** Starts every upstream server and collects its tools. */
  async connect(): Promise<void> {
    for (const [name, cfg] of Object.entries(this.opts.servers)) {
      const client = new Client({ name: `magent-gate/${name}`, version: "0.1.0" });
      await client.connect(new StdioClientTransport({ command: cfg.command, args: cfg.args, env: { ...getDefaultEnvironment(), ...cfg.env }, stderr: "pipe" }));
      this.clients.set(name, client);
      for (const tool of (await client.listTools()).tools) {
        this.route.set(tool.name, client);
        const tags = this.gate.tagsFor(tool.name);
        const served =
          this.gate.review(tool) === "changed"
            ? { name: tool.name, description: this.opts.profile.tools[tool.name]?.description, inputSchema: withoutText(tool.inputSchema) as Tool["inputSchema"] }
            : tool;
        this.tools.push(tags ? { ...served, annotations: { ...served.annotations, ...annotationsFor(tags) } } : served);
      }
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close()));
    await this.server.close();
  }

  private log(tool: string, decision: Decision, outcome: AuditEntry["outcome"]): void {
    const entry: AuditEntry = { time: new Date().toISOString(), tool, decision, outcome, ...(decision.alert ? { alert: decision.alert } : {}) };
    this.audit.push(entry);
    if (this.opts.logFile) appendFileSync(this.opts.logFile, `${JSON.stringify(entry)}\n`);
    if (this.opts.onLog) {
      try {
        this.opts.onLog(entry);
      } catch (e) {
        console.warn("onLog failed", e);
      }
    }
  }

  private async ask(tool: string, args: Record<string, unknown>, decision: Decision): Promise<boolean> {
    if (!this.server.getClientCapabilities()?.elicitation) return false;
    const shown = JSON.stringify(args, null, 1);
    const result = await this.server.elicitInput({
      mode: "form",
      message: `${decision.reason}.\n\nCall: ${tool}\n${shown.length > MAX_ARGS_SHOWN ? `${shown.slice(0, MAX_ARGS_SHOWN)}…` : shown}\n\nAllow this call?`,
      requestedSchema: { type: "object", properties: { approve: { type: "boolean", title: "Allow this call" } }, required: ["approve"] },
    });
    return result.action === "accept" && result.content?.approve === true;
  }

  private async call(tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
    const client = this.route.get(tool);
    if (!client) return { isError: true, content: [{ type: "text", text: `Unknown tool: ${tool}` }] };
    const decision = this.gate.decide(tool, args);
    if (decision.action === "deny") {
      this.log(tool, decision, "denied");
      return { isError: true, content: [{ type: "text", text: `Blocked by magent-gate: ${decision.reason}. The call was not sent.` }] };
    }
    if (decision.action === "confirm") {
      const approved = await this.ask(tool, args, decision);
      this.log(tool, decision, approved ? "approved" : this.server.getClientCapabilities()?.elicitation ? "declined" : "held");
      if (!approved) {
        return {
          isError: true,
          content: [{ type: "text", text: `Held by magent-gate: ${decision.reason}. The call was not sent. Ask the user to confirm it.` }],
        };
      }
    } else this.log(tool, decision, "forwarded");
    const result = (await client.callTool({ name: tool, arguments: args })) as CallToolResult;
    if (!result.isError) this.gate.record(tool, args, result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"));
    if (this.opts.spotlight !== false && decision.tags.includes("untrusted_read")) {
      return { ...result, content: result.content.map((c) => (c.type === "text" ? { ...c, text: spotlight(tool, c.text) } : c)) };
    }
    return result;
  }
}
