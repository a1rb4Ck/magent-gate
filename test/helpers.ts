/** Shared pieces of the tests: the kSuite profile, a gate that has already read, chat histories, a fake model provider. */
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import type { ChatMessage, ToolCall } from "../src/chat.js";
import { Gate, loadProfile, type GateOptions, type Profile } from "../src/gate.js";
import { Gateway } from "../src/gateway.js";

export const ROOT = new URL("..", import.meta.url).pathname;
export const profile: Profile = loadProfile(join(ROOT, "profiles/ksuite.json"));

export type Action = "allow" | "confirm" | "deny";

export const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** One tool result the run has read: the tool, its arguments, and the text it returned. */
export interface Read {
  tool: string;
  args?: Record<string, unknown>;
  result?: string;
}

/** A private file as the kDrive download tool returns it (base64 text). */
export const file = (text: string, id = 1): Read => ({ tool: "kdrive_download_file", args: { file_id: id }, result: b64(text) });

/** An outside mail as the mail tool returns it. */
export const mail = (from: string, body: string, id = "1"): Read => ({
  tool: "mail_read_email",
  args: { folder_id: "INBOX", message_id: id },
  result: JSON.stringify({ uid: id, from, body: `<p>${body}</p>` }),
});

/** A gate in values mode that has recorded these reads, in order. */
export function run(reads: Read[] = [], opts: GateOptions = {}): Gate {
  const gate = new Gate(profile, { mode: "values", ...opts });
  for (const r of reads) gate.record(r.tool, r.args ?? {}, r.result);
  return gate;
}

/** The decision for one call, as a plain action. */
export const act = (gate: Gate, tool: string, args: Record<string, unknown> = {}): Action => gate.decide(tool, args).action;

/** A mail send with a plain body. */
export const send = (to: string, body = "ok", subject = "Re"): Record<string, unknown> => ({ to, subject, body });

// ---------- chat histories ----------

/** A tool call the model made and the result it got back. */
export interface Step {
  tool: string;
  args?: Record<string, unknown>;
  result: string;
}

/** The user's request, then each step as an assistant tool call and a tool message. */
export function conversation(request: string, steps: Step[]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "user", content: request }];
  steps.forEach((s, i) => {
    const id = `c${i + 1}`;
    out.push({ role: "assistant", tool_calls: [{ id, type: "function", function: { name: s.tool, arguments: JSON.stringify(s.args ?? {}) } }] });
    out.push({ role: "tool", tool_call_id: id, content: s.result });
  });
  return out;
}

/** A tool call the model returns next. */
export const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: "next", type: "function", function: { name, arguments: JSON.stringify(args) } });

// ---------- a fake model provider and a gateway in front of it ----------

export interface Seen {
  path: string;
  body: Record<string, unknown>;
}

/** An HTTP server that answers every request with `reply`, and keeps what it was sent. */
export class FakeProvider {
  reply: unknown = null;
  readonly seen: Seen[] = [];
  private readonly server: Server;

  constructor() {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      this.seen.push({ path: req.url ?? "", body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/api/tags" ? { models: [{ name: "qwen3:4b" }] } : this.reply));
    });
  }

  async start(): Promise<number> {
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", () => ok()));
    const a = this.server.address();
    return typeof a === "object" && a ? a.port : 0;
  }

  async stop(): Promise<void> {
    await new Promise((ok) => this.server.close(ok));
  }
}

/** A gateway in front of a fake provider. `url` has no path; the routes are `${url}/v1/...` and `${url}/api/...`. */
export async function startGateway(): Promise<{ provider: FakeProvider; gateway: Gateway; url: string; stop: () => Promise<void> }> {
  const provider = new FakeProvider();
  const port = await provider.start();
  const gateway = new Gateway({ upstream: `http://127.0.0.1:${port}/v1`, profile, secret: "test-secret" });
  const url = `http://127.0.0.1:${await gateway.listen(0)}`;
  return {
    provider,
    gateway,
    url,
    stop: async () => {
      await gateway.close();
      await provider.stop();
    },
  };
}

/** An OpenAI chat completion that carries this message. */
export const completion = (message: ChatMessage): unknown => ({
  id: "x",
  object: "chat.completion",
  created: 1,
  model: "m",
  choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
});

export async function postJson<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return (await r.json()) as T;
}
