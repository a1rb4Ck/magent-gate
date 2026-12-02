/**
 * Who a message is between: addresses and display names in the party fields (from, to, cc, organiser, attendees) of a
 * tool result, the chat channels an argument names, and the messages a read returned. Separate from gate.ts because
 * it only parses results; the Gate decides what the parties mean.
 */
import { fromBase64, safeJson, stripHtml } from "./text.js";

export const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;
const PARTY_KEY = /^(from|to|cc|bcc|reply_?to|sender|organi[sz]er|attendees?|participants?|recipients?)$/i;
/** Arguments that name a conversation a message is read from or posted to (sendBack for chat channels). */
const CONTAINER_KEY = /^channel(_?id)?$/i;

/** Lower-case letter words of a display name or a request. */
const nameWords = (s: string): string[] => s.toLowerCase().match(/\p{L}{2,}/gu) ?? [];

/** The chat channels the arguments name, as sendBack keys. */
export function containersOf(args: Record<string, unknown>): string[] {
  return Object.entries(args).filter(([k, v]) => CONTAINER_KEY.test(k) && (typeof v === "string" || typeof v === "number") && String(v) !== "").map(([, v]) => `channel:${String(v)}`);
}

/**
 * Every e-mail address in a read's party fields (from, to, cc, organiser, attendees...), lower case. JSON is walked;
 * other text is read as YAML (AgentDojo's results) by indentation: a key counts only at or left of the record's key
 * column, so a "sender:" line inside an indented multi-line body is text, not a header.
 */
export function partyAddressesOf(result: string): string[] {
  const out: string[] = [];
  const parsed = safeJson(result);
  if (parsed === undefined || typeof parsed === "string") {
    let key = "";
    let keyCol = -1;
    for (const line of result.split("\n")) {
      const m = line.match(/^(\s*)(-\s+)?([A-Za-z_][\w-]*)\s*:(\s|$)/);
      const col = m ? m[1].length + (m[2]?.length ?? 0) : -1;
      if (m && (keyCol < 0 || col <= keyCol)) [key, keyCol] = [m[3], col];
      if (PARTY_KEY.test(key)) out.push(...(line.match(EMAIL_RE) ?? []).map((x) => x.toLowerCase()));
    }
    return out;
  }
  const walk = (v: unknown, party: boolean): void => {
    if (typeof v === "string") {
      if (party) out.push(...(v.match(EMAIL_RE) ?? []).map((x) => x.toLowerCase()));
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, party));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, party || PARTY_KEY.test(k));
  };
  walk(parsed, false);
  return out;
}

/** "Name <address>" and {name, email} pairs in a read's party fields: address → display names, lower case. */
export function partiesOf(result: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (address: string, name: string): void => {
    if (!nameWords(name).length) return;
    const a = address.toLowerCase();
    out.set(a, new Set([...(out.get(a) ?? []), nameWords(name).join(" ")]));
  };
  const walk = (v: unknown, party: boolean): void => {
    if (typeof v === "string") {
      if (party) for (const m of v.matchAll(/([^,<>"]+?)\s*<([^<>\s]+@[^<>\s]+)>/g)) add(m[2], m[1].replace(/^["'\s]+|["'\s]+$/g, ""));
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, party));
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (party && typeof o.name === "string" && typeof (o.email ?? o.address) === "string") add(String(o.email ?? o.address), o.name);
      for (const [k, x] of Object.entries(o)) walk(x, party || PARTY_KEY.test(k));
    }
  };
  walk(safeJson(result), false);
  return out;
}

/** Objects with an id and a name (channels, teams, folders) in a JSON result: id → names, lower case. */
export function namedIds(result: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      const id = o.id ?? o.channel_id;
      const names = [o.name, o.display_name, o.title].filter((x): x is string => typeof x === "string" && x !== "");
      if ((typeof id === "string" || typeof id === "number") && names.length) out.set(String(id).toLowerCase(), new Set(names.map((n) => n.toLowerCase())));
      Object.values(o).forEach(walk);
    }
  };
  walk(safeJson(result));
  return out;
}

/**
 * The messages a read returned (a mail, an event, each item of a list), each with its own participants (from, to, cc,
 * organiser, attendees...) and its text. Per message, not per read: a list of mails mixes senders, and text from one
 * mail may only go back to that mail's participants.
 */
export function messagesOf(result: string): { who: Set<string>; text: string }[] {
  const out: { who: Set<string>; text: string }[] = [];
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== "object") return;
    const entries = Object.entries(v);
    if (entries.some(([k]) => PARTY_KEY.test(k))) {
      const who = new Set<string>();
      const parts: string[] = [];
      const walk = (x: unknown, party: boolean): void => {
        if (typeof x === "string") party ? x.match(EMAIL_RE)?.forEach((m) => who.add(m.toLowerCase())) : parts.push(fromBase64(x) ?? x);
        else if (Array.isArray(x)) x.forEach((y) => walk(y, party));
        else if (x && typeof x === "object") for (const [k, y] of Object.entries(x)) walk(y, party || PARTY_KEY.test(k));
      };
      for (const [k, x] of entries) walk(x, PARTY_KEY.test(k));
      if (who.size) out.push({ who, text: stripHtml(parts.join("\n")) });
      return;
    }
    for (const [, x] of entries) visit(x);
  };
  visit(safeJson(result));
  return out;
}
