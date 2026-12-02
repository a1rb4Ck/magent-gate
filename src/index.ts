/**
 * The public API of the package: the gate and its profile, the value detector, the MCP proxy, the chat-completions
 * helpers and the gateway. One import path for a host that embeds the gate.
 */
export { Gate, loadProfile, toolHash, badIdArg, skeleton, vaultHash, MemoryTaintStore, FileTaintStore } from "./gate.js";
export type { Tag, Mode, Profile, ToolRule, GateOptions, Decision, TaintStore } from "./gate.js";
export { detect, ibanValid } from "./detect.js";
export { McpProxy } from "./proxy.js";
export type { AuditEntry } from "./proxy.js";
export { spotlight } from "./spotlight.js";
export { judge, resolveTool, Approvals, CHAT_DEFAULTS } from "./chat.js";
export type { ChatMessage, ToolCall, Judged } from "./chat.js";
export { Gateway } from "./gateway.js";
