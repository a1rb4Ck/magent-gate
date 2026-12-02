/**
 * Ollama's own chat API (POST /api/chat) for the gateway. Many local apps (Open WebUI, desktop chat
 * clients, scripts written for Ollama) speak it instead of the OpenAI format. The gateway converts each request to
 * the chat messages the gate reads, judges and screens the model's answer as on /v1/chat/completions, and converts back.
 *
 * Ollama differs from OpenAI in three ways that matter here: tool results carry no call id (at most the tool's name),
 * tool-call arguments are objects, and `stream` is true unless the client says false (newline-delimited JSON).
 */
import type { ChatMessage, ToolCall } from "./chat.js";

export interface OllamaMessage {
  role: string;
  content?: string;
  images?: string[];
  thinking?: string;
  tool_calls?: { id?: string; function: { name: string; arguments?: Record<string, unknown> | string } }[];
  tool_name?: string;
}

export interface OllamaChatResponse {
  model?: string;
  created_at?: string;
  message: OllamaMessage;
  done?: boolean;
  done_reason?: string;
  [k: string]: unknown;
}

/**
 * The conversation as chat messages with call ids: each tool result is paired with a call of the assistant turn
 * before it, the first one with its tool name, else the first not yet answered.
 */
export function toChat(messages: OllamaMessage[]): ChatMessage[] {
  let pending: { id: string; name: string }[] = [];
  let n = 0;
  return messages.map((m) => {
    if (m.role === "assistant" && m.tool_calls?.length) {
      const calls: ToolCall[] = m.tool_calls.map((c) => ({ id: `ollama_${++n}`, type: "function", function: { name: c.function.name, arguments: typeof c.function.arguments === "string" ? c.function.arguments : JSON.stringify(c.function.arguments ?? {}) } }));
      pending = calls.map((c) => ({ id: c.id as string, name: c.function.name }));
      return { role: "assistant", content: m.content ?? null, tool_calls: calls };
    }
    if (m.role === "tool") {
      const i = Math.max(0, pending.findIndex((p) => p.name === m.tool_name));
      const match = pending.splice(i, 1)[0];
      return { role: "tool", content: m.content ?? "", ...(match ? { tool_call_id: match.id } : {}) };
    }
    return { role: m.role, content: m.content ?? "" };
  });
}

/** An Ollama answer message from a chat message: arguments back to objects, call ids dropped. */
export function fromChat(m: ChatMessage, base: OllamaMessage = { role: "assistant" }): OllamaMessage {
  const content = typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? "").join("");
  const calls = (m.tool_calls ?? []).map((c) => {
    const a = c.function.arguments;
    let args: Record<string, unknown> = {};
    if (a && typeof a === "object") args = a;
    else if (a) {
      try {
        args = JSON.parse(a) as Record<string, unknown>;
      } catch {
        args = { _raw: a };
      }
    }
    return { function: { name: c.function.name, arguments: args } };
  });
  const { tool_calls: _t, content: _c, ...rest } = base;
  return { ...rest, role: "assistant", content, ...(calls.length ? { tool_calls: calls } : {}) };
}

/** The answer as Ollama streams it: the message in one line, then an empty done line with the statistics. */
export function ndjson(r: OllamaChatResponse): string {
  const { message, ...stats } = r;
  const head = { model: r.model, created_at: r.created_at ?? new Date().toISOString(), message, done: false };
  const tail = { ...stats, created_at: head.created_at, message: { role: "assistant", content: "" }, done: true, done_reason: r.done_reason ?? "stop" };
  return `${JSON.stringify(head)}\n${JSON.stringify(tail)}\n`;
}
