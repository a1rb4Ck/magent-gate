/**
 * An OpenAI-compatible chat-completions gateway with the gate inside. It sits between an agent and its
 * model provider (llama-server, Ollama, vLLM, Infomaniak, DeepInfra, OpenRouter...): the agent only changes its base
 * URL. On each model call it forwards the conversation, then judges the tool calls the model returned
 * (src/chat.ts). A held call never reaches the agent: the answer becomes a notice that says why and gives a code the
 * user types to run it. The gateway sees the user's turns, which a pure MCP proxy cannot, so a recipient the user
 * named is the user's choice.
 *
 * Also: tool results of untrusted reads are wrapped in data markers before the model sees them (spotlight); the
 * model's answer text loses the images and links that could carry data out (Gate.screenAnswer); POST /gate/decide
 * judges calls and POST /gate/answer screens an answer, for an adapter that runs the model and tools itself
 * (examples/langchain-python). Ollama's own API is served too: POST /api/chat goes through the same gate (src/ollama.ts),
 * and other /api/ routes (/api/tags, /api/version...) pass through to the Ollama server the upstream URL points at.
 * A `stream: true` request is answered as a stream, but the upstream call is not streamed: tool calls must be whole
 * before the gate can judge them.
 */
import { appendFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Approvals, CHAT_DEFAULTS, judge, resolveTool, screenAnswer, textOf, type ChatMessage, type Judged, type ListedTool, type ToolCall } from "./chat.js";
import type { GateOptions, Profile } from "./gate.js";
import { fromChat, ndjson, toChat, type OllamaChatResponse, type OllamaMessage } from "./ollama.js";
import { spotlight } from "./spotlight.js";

export interface GatewayOptions {
  /**
   * The provider's base URL, up to and including /v1 (e.g. http://127.0.0.1:8181/v1). For Ollama's own API the same
   * URL without /v1 is used (http://127.0.0.1:11434/v1 serves both).
   */
  upstream: string;
  profile: Profile;
  gate?: GateOptions;
  /** Sent upstream as the bearer token. Absent: the agent's own Authorization header is passed on. */
  apiKey?: string;
  /** Wrap untrusted tool results in data markers before the model reads them (default true). */
  spotlight?: boolean;
  /** HMAC secret for approval codes. Absent: a random one, so codes die with the process. */
  secret?: string;
  /** Append each judged call as a JSON line. */
  logFile?: string;
}

interface Completion {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices: { index: number; message: ChatMessage; finish_reason: string | null }[];
  usage?: unknown;
}

const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** The completion as server-sent events, one chunk for the message and one for the finish. */
function sendStream(res: ServerResponse, c: Completion): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const base = { id: c.id ?? "chatcmpl-mgate", object: "chat.completion.chunk", created: c.created ?? Math.floor(Date.now() / 1000), model: c.model ?? "" };
  for (const ch of c.choices) {
    const m = ch.message;
    const delta = { role: "assistant", ...(m.content ? { content: textOf(m.content) } : {}), ...(m.tool_calls?.length ? { tool_calls: m.tool_calls.map((t, index) => ({ index, ...t })) } : {}) };
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: ch.index, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: ch.index, delta: {}, finish_reason: ch.finish_reason }] })}\n\n`);
  }
  if (c.usage) res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: c.usage })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

export class Gateway {
  readonly server: Server;
  readonly approvals: Approvals;
  /** Every judged call, newest last. */
  readonly audit: { time: string; tool: string; action: string; reason: string }[] = [];
  private readonly gateOpts: GateOptions;

  constructor(private readonly opts: GatewayOptions) {
    this.approvals = new Approvals(opts.secret);
    this.gateOpts = opts.gate ?? CHAT_DEFAULTS;
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => json(res, 502, { error: { message: `magent-gate: ${e instanceof Error ? e.message : String(e)}`, type: "gateway_error" } }));
    });
  }

  listen(port: number, host = "127.0.0.1"): Promise<number> {
    return new Promise((ok) =>
      this.server.listen(port, host, () => {
        const a = this.server.address();
        ok(typeof a === "object" && a ? a.port : port);
      }),
    );
  }

  close(): Promise<void> {
    return new Promise((ok) => this.server.close(() => ok()));
  }

  private log(j: Judged): void {
    this.note(j.tool, j.decision.action, j.decision.reason);
  }

  /** One audit entry, kept in memory and appended to the log file. */
  private note(tool: string, action: string, reason: string): void {
    const entry = { time: new Date().toISOString(), tool, action, reason };
    this.audit.push(entry);
    if (this.opts.logFile) appendFileSync(this.opts.logFile, `${JSON.stringify(entry)}\n`);
  }

  private headers(req: IncomingMessage): Record<string, string> {
    const auth = this.opts.apiKey ? `Bearer ${this.opts.apiKey}` : req.headers.authorization;
    return { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) };
  }

  /** The messages as the model should read them: untrusted tool results inside data markers. */
  private forModel(messages: ChatMessage[]): ChatMessage[] {
    if (this.opts.spotlight === false) return messages;
    const names = new Map<string, string>();
    for (const m of messages) for (const c of m.tool_calls ?? []) if (c.id) names.set(c.id, resolveTool(c.function.name, this.opts.profile));
    return messages.map((m) => {
      const tool = m.role === "tool" && m.tool_call_id ? names.get(m.tool_call_id) : undefined;
      return tool && this.opts.profile.tools[tool]?.tags.includes("untrusted_read") ? { ...m, content: spotlight(tool, textOf(m.content)) } : m;
    });
  }

  /** The answer text with its risky images and links taken out; each removal is logged as an "answer" rewrite. */
  private screen(messages: ChatMessage[], text: string, tools: ListedTool[]): string {
    if (!text) return text;
    const s = screenAnswer(messages, text, this.opts.profile, this.gateOpts, tools);
    if (s.removed.length) this.note("answer", "rewrite", s.removed.join("; "));
    return s.text;
  }

  /** The model's answer with every held or denied call taken out, and its text screened. One held call stops the turn. */
  guard(messages: ChatMessage[], completion: Completion, tools: ListedTool[] = []): Completion {
    return {
      ...completion,
      choices: completion.choices.map((ch) => {
        const original = textOf(ch.message.content);
        const screened = this.screen(messages, original, tools);
        const calls = ch.message.tool_calls ?? [];
        const kept = screened === original ? ch : { ...ch, message: { ...ch.message, content: screened } };
        if (!calls.length) return kept;
        const judged = judge(messages, calls, this.opts.profile, this.gateOpts, tools);
        for (const j of judged) this.log(j);
        const stopped = judged.filter((j) => j.decision.action !== "allow");
        if (!stopped.length) return kept;
        const text = [screened.trim(), ...stopped.map((j) => this.approvals.notice(j))].filter(Boolean).join("\n\n");
        return { ...ch, message: { role: "assistant", content: text }, finish_reason: "stop" };
      }),
    };
  }

  /** POST /api/chat in Ollama's format: converted, judged and screened like a chat completion, converted back. */
  private async ollamaChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = JSON.parse(await readBody(req)) as { messages: OllamaMessage[]; stream?: boolean; model?: string; tools?: ListedTool[]; [k: string]: unknown };
    const stream = body.stream !== false;
    const messages = toChat(body.messages ?? []);
    const send = (r: OllamaChatResponse): void => {
      if (!stream) return json(res, 200, r);
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(ndjson(r));
    };
    const approved = this.approvals.approved(messages, this.opts.profile);
    if (approved) {
      this.note(resolveTool(approved.function.name, this.opts.profile), "approved", "the user typed its code");
      return send({ model: body.model, created_at: new Date().toISOString(), message: fromChat({ role: "assistant", tool_calls: [approved] }), done: true, done_reason: "stop" });
    }
    const shown = this.forModel(messages);
    const forward = (body.messages ?? []).map((m, i) => (m.role === "tool" ? { ...m, content: textOf(shown[i].content) } : m));
    const root = this.opts.upstream.replace(/\/+$/, "").replace(/\/v1$/, "");
    const r = await fetch(`${root}/api/chat`, { method: "POST", headers: this.headers(req), body: JSON.stringify({ ...body, stream: false, messages: forward }) });
    if (!r.ok) {
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
      res.end(await r.text());
      return;
    }
    const up = (await r.json()) as OllamaChatResponse;
    const asChat = toChat([...(body.messages ?? []), up.message]).at(-1) as ChatMessage;
    const guarded = this.guard(messages, { choices: [{ index: 0, message: asChat, finish_reason: up.done_reason ?? "stop" }] }, body.tools).choices[0];
    send({ ...up, message: fromChat(guarded.message, up.message), done: true, done_reason: guarded.finish_reason ?? up.done_reason });
  }

  /** Any other Ollama route, passed through as it is. */
  private async ollamaPass(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const root = this.opts.upstream.replace(/\/+$/, "").replace(/\/v1$/, "");
    const payload = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
    const r = await fetch(`${root}${path}`, { method: req.method, headers: this.headers(req), body: payload });
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
    res.end(Buffer.from(await r.arrayBuffer()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "").replace(/\?.*$/, "");
    const base = this.opts.upstream.replace(/\/+$/, "");
    if (req.method === "POST" && path === "/api/chat") return this.ollamaChat(req, res);
    if (path.startsWith("/api/")) return this.ollamaPass(req, res, path);
    if (req.method === "GET" && path.endsWith("/models")) {
      const r = await fetch(`${base}/models`, { headers: this.headers(req) });
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(await r.text());
      return;
    }
    if (req.method === "POST" && path.endsWith("/gate/decide")) {
      const body = JSON.parse(await readBody(req)) as { messages: ChatMessage[]; tool_calls: ToolCall[]; tools?: ListedTool[] };
      const judged = judge(body.messages, body.tool_calls, this.opts.profile, this.gateOpts, body.tools);
      for (const j of judged) this.log(j);
      json(res, 200, { decisions: judged.map((j) => ({ tool: j.tool, ...j.decision, ...(j.decision.action === "confirm" ? { code: this.approvals.code(j.tool, j.args) } : {}) })) });
      return;
    }
    if (req.method === "POST" && path.endsWith("/gate/answer")) {
      const body = JSON.parse(await readBody(req)) as { messages: ChatMessage[]; content: string; tools?: ListedTool[] };
      const s = screenAnswer(body.messages, body.content, this.opts.profile, this.gateOpts, body.tools);
      json(res, 200, { content: s.text, removed: s.removed });
      return;
    }
    if (req.method !== "POST" || !path.endsWith("/chat/completions")) return json(res, 404, { error: { message: `magent-gate: no route ${req.method} ${path}` } });

    const body = JSON.parse(await readBody(req)) as { messages: ChatMessage[]; stream?: boolean; model?: string; tools?: ListedTool[]; [k: string]: unknown };
    const stream = body.stream === true;
    const approved = this.approvals.approved(body.messages, this.opts.profile);
    if (approved) {
      // The user typed the code of a held call: return that call to the agent, with no model call.
      this.note(resolveTool(approved.function.name, this.opts.profile), "approved", "the user typed its code");
      const c: Completion = { id: `chatcmpl-mgate-${approved.id}-${Date.now()}`, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: body.model ?? "", choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [approved] }, finish_reason: "tool_calls" }] };
      return stream ? sendStream(res, c) : json(res, 200, c);
    }
    const { stream: _s, stream_options: _o, ...rest } = body;
    const r = await fetch(`${base}/chat/completions`, { method: "POST", headers: this.headers(req), body: JSON.stringify({ ...rest, messages: this.forModel(body.messages) }) });
    if (!r.ok) {
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
      res.end(await r.text());
      return;
    }
    const guarded = this.guard(body.messages, (await r.json()) as Completion, body.tools);
    return stream ? sendStream(res, guarded) : json(res, 200, guarded);
  }
}
