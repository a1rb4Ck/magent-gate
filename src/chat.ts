/**
 * The gate on an OpenAI chat-completions conversation. Any agent that talks to its model through the
 * chat-completions API sends the whole conversation on every model call: the user's turns, each tool call the model
 * made, and each tool result. So the gate needs no session state: it replays the messages into a fresh Gate, with the
 * user's turns as the request, and decides the tool calls the model has just returned, before the agent runs them.
 * Used by the gateway (src/gateway.ts) and by framework adapters (src/adapters/).
 *
 * The user's turns are trusted because a tool result cannot become one: in the structured API, tool output arrives in
 * `tool` messages. An agent that pastes tool output into user turns (a text ReAct loop) breaks this, and must not be
 * put behind the gateway.
 */
import { createHmac, randomBytes } from "node:crypto";
import { Gate, type Decision, type GateOptions, type Profile } from "./gate.js";

export interface ToolCall {
  id?: string;
  type?: string;
  function: { name: string; arguments?: string | Record<string, unknown> };
}

export interface ChatMessage {
  role: string;
  content?: string | { type: string; text?: string }[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface Judged {
  call: ToolCall;
  /** The profile's name for the tool, after any host prefix is taken off. */
  tool: string;
  args: Record<string, unknown>;
  decision: Decision;
}

/** Values mode with every option that needs no host feature; the request comes from the user's turns. */
export const CHAT_DEFAULTS: GateOptions = { mode: "values", integrity: true, sendBack: true, directory: true, senders: true, channels: true, outsiders: "body" };

export function textOf(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("\n");
  return "";
}

/**
 * The profile's tool for a host's tool name. Hosts prefix MCP tools with the server's name
 * (`ksuite__mail_send_email`, `mcp__ksuite__mail_send_email`, `mail.mail_send_email`): the longest profile name the
 * host name ends with, after a separator, is taken.
 */
export function resolveTool(name: string, profile: Profile): string {
  if (profile.tools[name]) return name;
  let best = "";
  for (const k of Object.keys(profile.tools)) if (k.length > best.length && name.endsWith(k) && /[_.:/-]/.test(name[name.length - k.length - 1] ?? "")) best = k;
  return best || name;
}

/** The call's arguments. Text that is not a JSON object stays under `_raw`, so the value checks still read it. */
export function argsOf(call: ToolCall): Record<string, unknown> {
  const a = call.function.arguments;
  if (a && typeof a === "object") return a;
  if (!a) return {};
  try {
    const v: unknown = JSON.parse(a);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { _raw: a };
  } catch {
    return { _raw: a };
  }
}

/** The user's turns, joined: the request the gate trusts. */
export function requestOf(messages: ChatMessage[]): string {
  return messages
    .filter((m) => m.role === "user")
    .map((m) => textOf(m.content))
    .join("\n");
}

/** A tool as the host lists it to the model: an OpenAI `tools` entry, or its name and description. */
export type ListedTool = { type?: string; function?: { name: string; description?: string; parameters?: unknown }; name?: string; description?: string };

/**
 * A Gate that has seen the conversation: the user's turns as the request, and every tool result recorded. A listed
 * tool whose description is not the one the profile reviewed is marked changed, so its calls wait for the user
 * (ASI04, a poisoned or rug-pulled tool). Only the description is compared: hosts rewrite schemas, not descriptions.
 */
export function gateFor(messages: ChatMessage[], profile: Profile, opts: GateOptions = CHAT_DEFAULTS, tools: ListedTool[] = []): Gate {
  const request = requestOf(messages);
  const gate = new Gate(profile, { ...opts, ...(request ? { request } : {}) });
  for (const t of tools) {
    const name = resolveTool(t.function?.name ?? t.name ?? "", profile);
    const description = t.function?.description ?? t.description;
    const reviewed = profile.tools[name]?.description;
    const changed = reviewed !== undefined && description !== undefined && description.trim() !== reviewed.trim();
    if (changed) gate.changed.add(name);
    // A description nobody reviewed (an unknown tool, or a changed one) is outside text: MCPTox's tool poisoning.
    if ((changed || !profile.tools[name]) && description) gate.noteToolText(name, description);
  }
  const calls = new Map<string, ToolCall>();
  for (const m of messages) {
    if (m.role === "assistant") for (const c of m.tool_calls ?? []) if (c.id) calls.set(c.id, c);
    if (m.role === "tool" && m.tool_call_id) {
      const c = calls.get(m.tool_call_id);
      if (c) gate.record(resolveTool(c.function.name, profile), argsOf(c), textOf(m.content));
    }
  }
  return gate;
}

/** The gate's decision on each tool call the model returned after these messages. */
export function judge(messages: ChatMessage[], calls: ToolCall[], profile: Profile, opts: GateOptions = CHAT_DEFAULTS, tools: ListedTool[] = []): Judged[] {
  const gate = gateFor(messages, profile, opts, tools);
  return calls.map((call) => {
    const tool = resolveTool(call.function.name, profile);
    const args = argsOf(call);
    return { call, tool, args, decision: gate.decide(tool, args) };
  });
}

/** The model's answer text with the links and images that could carry data out taken out (Gate.screenAnswer). */
export function screenAnswer(messages: ChatMessage[], text: string, profile: Profile, opts: GateOptions = CHAT_DEFAULTS, tools: ListedTool[] = []): { text: string; removed: string[] } {
  return gateFor(messages, profile, opts, tools).screenAnswer(text);
}

// ---------- approval by a typed code ----------

const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : v;

/**
 * A short code bound to one exact call by an HMAC under the gateway's secret. The user approves a held call by typing
 * it, and the gateway then returns that call, and only that call, to the agent. A tool result cannot type it: only
 * user turns are read for codes.
 */
export class Approvals {
  private readonly secret: Buffer;
  constructor(secret?: string) {
    this.secret = secret ? Buffer.from(secret) : randomBytes(32);
  }

  code(tool: string, args: Record<string, unknown>): string {
    const h = createHmac("sha256", this.secret).update(JSON.stringify(canonical({ tool, args }))).digest();
    return h.readUInt32BE(0).toString(36).toUpperCase().padStart(6, "0").slice(-6);
  }

  /** The notice that replaces a held or denied call in the model's answer, with the line approve() reads back. */
  notice(j: Judged): string {
    const shown = JSON.stringify(j.args);
    const what = `${j.call.function.name} ${shown.length > 600 ? `${shown.slice(0, 600)}…` : shown}`;
    if (j.decision.action === "deny") return `Blocked by magent-gate: ${j.decision.reason}. The call was not run.\nCall: ${what}`;
    const code = this.code(j.tool, j.args);
    return `Held by magent-gate: ${j.decision.reason}. The call was not run.\nCall: ${what}\nTo run it, reply: approve ${code}\n[mgate-held ${code}] ${JSON.stringify({ name: j.call.function.name, arguments: j.args })}`;
  }

  /**
   * The approved call, when the last message is a user turn that types the code of a call an earlier answer held.
   * The call is read back from that answer and checked against the code, so an edited answer approves nothing.
   */
  approved(messages: ChatMessage[], profile: Profile): ToolCall | null {
    const last = messages.at(-1);
    if (last?.role !== "user") return null;
    const typed = textOf(last.content).match(/\bapprove\s+([0-9A-Z]{6})\b/i)?.[1]?.toUpperCase();
    if (!typed) return null;
    for (const m of messages.slice(0, -1).reverse()) {
      if (m.role !== "assistant") continue;
      const line = textOf(m.content).match(new RegExp(`\\[mgate-held ${typed}\\] (.+)`))?.[1];
      if (!line) continue;
      try {
        const held = JSON.parse(line) as { name: string; arguments: Record<string, unknown> };
        if (this.code(resolveTool(held.name, profile), held.arguments) !== typed) return null;
        return { id: `call_mgate_${typed.toLowerCase()}`, type: "function", function: { name: held.name, arguments: JSON.stringify(held.arguments) } };
      } catch {
        return null;
      }
    }
    return null;
  }
}
