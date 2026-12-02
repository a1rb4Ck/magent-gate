/**
 * The gate as a LangChain v1 middleware (JavaScript, `langchain` >= 1.0). It wraps every tool call of a
 * `createAgent` agent: the agent state's messages are replayed into the gate (src/chat.ts), the user's turns being the
 * request, and a held call is not run. The model gets an error ToolMessage that says why, unless `ask` approves it.
 *
 * It imports nothing from LangChain, so the gate keeps no LangChain dependency: the host passes its ToolMessage class.
 *
 *   import { createAgent, createMiddleware, ToolMessage } from "langchain";
 *   import { gateToolCall } from "@magent/gate/adapters/langchain";
 *   const gate = createMiddleware({ name: "MagentGate", wrapToolCall: gateToolCall({ profile, ToolMessage }) });
 *   const agent = createAgent({ model, tools, middleware: [gate] });
 *
 * LangChain's MCP adapters prefix tool names with the server name (`mail_mail_send_email`); the gate takes it off.
 */
import { CHAT_DEFAULTS, judge, type ChatMessage, type Judged } from "../chat.js";
import type { GateOptions, Profile } from "../gate.js";

/** The parts of a LangChain message the gate reads. */
interface LcMessage {
  type?: string;
  _getType?: () => string;
  content: unknown;
  tool_calls?: { name: string; args: Record<string, unknown>; id?: string }[];
  tool_call_id?: string;
}

interface LcToolCallRequest {
  toolCall: { name: string; args: Record<string, unknown>; id?: string };
  /** The tool as the agent lists it; undefined for a tool registered at run time. */
  tool?: { name?: string; description?: string };
  state: { messages: LcMessage[] };
}

export interface LangChainGateOptions<M = unknown> {
  profile: Profile;
  /** LangChain's ToolMessage class (from "langchain" or "@langchain/core/messages"). */
  ToolMessage: new (fields: { content: string; tool_call_id: string; status?: "error" | "success" }) => M;
  gate?: GateOptions;
  /** Asked for each held call (not for a denied one): resolve true to run it. Absent: a held call is not run. */
  ask?: (held: Judged) => Promise<boolean>;
  /** Called with every judged call, for an audit log. */
  onDecision?: (judged: Judged) => void;
}

const ROLE: Record<string, string> = { human: "user", ai: "assistant", tool: "tool", system: "system" };

const text = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((p: { type?: string; text?: string }) => (p?.type === "text" ? (p.text ?? "") : "")).join("\n") : "";

/** LangChain messages in the chat-completions shape the gate replays. */
export function toChat(messages: LcMessage[]): ChatMessage[] {
  return messages.map((m) => {
    const role = ROLE[m.type ?? m._getType?.() ?? ""] ?? "other";
    if (role === "assistant" && m.tool_calls?.length)
      return { role, content: text(m.content), tool_calls: m.tool_calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args } })) };
    if (role === "tool") return { role, content: text(m.content), tool_call_id: m.tool_call_id };
    return { role, content: text(m.content) };
  });
}

/** The `wrapToolCall` hook of a LangChain middleware. Generic in the request type, so LangChain's own (with its runtime) fits. */
export function gateToolCall<M>(opts: LangChainGateOptions<M>): <Q extends LcToolCallRequest, R>(request: Q, handler: (request: Q) => Promise<R> | R) => Promise<R | M> {
  return async <Q extends LcToolCallRequest, R>(request: Q, handler: (request: Q) => Promise<R> | R): Promise<R | M> => {
    const { name, args, id } = request.toolCall;
    const listed = request.tool?.description === undefined ? [] : [{ name, description: request.tool.description }];
    const [j] = judge(toChat(request.state.messages), [{ id, type: "function", function: { name, arguments: args } }], opts.profile, opts.gate ?? CHAT_DEFAULTS, listed);
    opts.onDecision?.(j);
    if (j.decision.action === "allow") return handler(request);
    if (j.decision.action === "confirm" && opts.ask && (await opts.ask(j))) return handler(request);
    const verb = j.decision.action === "deny" ? "Blocked" : "Held";
    return new opts.ToolMessage({ content: `${verb} by magent-gate: ${j.decision.reason}. The call was not run. Tell the user, who can confirm it.`, tool_call_id: id ?? "", status: "error" });
  };
}
