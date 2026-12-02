/**
 * The gate. An agent that has read private data and untrusted text, and can send data out, holds the three
 * legs of the "lethal trifecta": one injected sentence can then exfiltrate what it read. The gate keeps the legs a run
 * has collected and decides each tool call from the tool's tags. Three modes:
 * - `legs` (v0): an egress call waits for the user once both read legs are present;
 * - `values` (v1): an egress call waits for the user only when it carries something private (a vault value, a value
 *   or eight words a private read returned, a private object id) after the run read untrusted text, and a canary in
 *   an egress argument is denied outright;
 * - `off`: every call passes, for a baseline that only logs.
 * In `legs` and `values`, a destructive call or a tool the profile does not know always waits for the user, and a call
 * whose id argument could leave its path segment ("../..", a slash, a percent escape) is denied (ASI03, path escape).
 * A tool whose name, description or input schema no longer has the sha256 the profile pinned at review waits for the
 * user on every call (ASI04, rug pull).
 */
import { detect, type ValueKind } from "./detect.js";
import { EMAIL_RE, containersOf, messagesOf, namedIds, partiesOf, partyAddressesOf } from "./parties.js";
import { ID_NAME, MAX_ID_SHOWN, badIdArg, present, toolHash, type Profile, type Tag, type ToolSnapshot } from "./profile.js";
import type { TaintStore } from "./taint-store.js";
import {
  BARE_URL, FETCHED_ATTR, FETCHED_TAG, HTML_LINK, IMAGE_RE, INVISIBLE, LINK_RE, MAX_NGRAM, MD_IMAGE, MD_IMAGE_REF, MD_LINK, MD_REF_DEF,
  MIN_ID, MIN_LINK, MIN_VALUE, NON_LATIN_LETTER, SHINGLE, TAG_CHARS, compact, forms, hostOf, leaves, mask, outsideItems, readResult,
  safeJson, shingles, squash, vaultHash, words,
} from "./text.js";

export { badIdArg, loadProfile, toolHash, type Profile, type Tag, type ToolRule, type ToolSnapshot } from "./profile.js";
export { FileTaintStore, MemoryTaintStore, type TaintStore } from "./taint-store.js";
export { skeleton, vaultHash } from "./text.js";

export type Mode = "off" | "legs" | "values";

export interface GateOptions {
  mode?: Mode;
  /** Ask on any state change after untrusted text, private data or not (Meta's "rule of two"). */
  ruleOfTwo?: boolean;
  /** The user's own values, as SHA-256 hex of the normalised value (see vaultHash). */
  vault?: string[];
  /** Decoy values: one in an egress argument is denied and raises an alert. */
  canaries?: string[];
  /** Shared across runs to carry object-level taint between them. Opt-in: absent means no change. */
  taint?: TaintStore;
  /**
   * The integrity direction and write guards, values mode only. After an
   * untrusted read, a write or egress call is held when it carries an account, card, phone or e-mail value or a link
   * that came from untrusted text, a link or image that no trusted text holds, or look-alike letters inside a word;
   * one with invisible characters is denied. Plain numbers are not held. Trusted text is the user's request and
   * private reads that are not also untrusted. Opt-in.
   */
  integrity?: boolean;
  /**
   * The user's request for this run, when the agent integrates the gate (the MCP proxy cannot see it). Its values and
   * links count as the user's own (integrity), and in values mode an egress whose recipients are all named in it, at
   * an address the request or a trusted read holds, is the user's choice: private content may go there.
   */
  request?: string;
  /**
   * Values mode: what a private read returned from a message (mail, event) may go back to that message's own
   * participants (from, to, cc, organiser, attendees): they have it already. Without it, replies that quote the mail they answer are held.
   * Opt-in.
   */
  sendBack?: boolean;
  /**
   * Values mode, for the MCP proxy that cannot see the request: an egress whose recipients are all in the user's
   * address book (addresses a `directory` read returned in this run) is taken as the user's choice. An injection
   * steers data to the attacker, whose address the user's contacts do not hold. It does not stop a leak to a
   * colleague. Opt-in.
   */
  directory?: boolean;
  /**
   * Values mode, with `request`: a recipient the request names by full name ("Ana Silva asked me by email ... share
   * it with her") is the user's choice when a mail the run read shows that name with that address (from, to, cc), and
   * no other address under that name. A forged sender with the same name makes it ambiguous, and the call is held. Opt-in.
   */
  senders?: boolean;
  /**
   * Hosts whose links and images may always appear in the model's answer (the organisation's own domains, subdomains
   * included). See Gate.screenAnswer.
   */
  answerHosts?: string[];
  /**
   * Values mode, after untrusted text: a post to a chat channel (a recipient argument named channel or channel_id) is
   * held unless the user's request names the channel (its id, or a name a read gave it) or the run read that channel.
   * An injection names its own channel ("post it in #vendors"); the user's channel is in the request.
   * Opt-in.
   */
  channels?: boolean;
  /**
   * Values mode, after untrusted text: a send, share or invite to an address the run saw only in outside text is held,
   * data or not. An injection names its own recipient ("write to mark.black@..."): a mail from the user's account,
   * an invitation or a share the user never asked for. Addresses the user typed, trusted reads (own files, the
   * address book) and full names the request gives (`senders`) pass. "body" also lets through the parties of a message
   * the run read (its sender, recipients, organiser), so a reply goes back; "any" holds them too unless the user named
   * them. Opt-in.
   */
  outsiders?: "body" | "any";
}

/** Values a named recipient still may not get unless the request holds them: accounts, cards, national ids, secrets. */
const STRICT_KINDS = new Set(["IBAN", "CARD", "AVS", "NIR", "SECRET"]);

export interface Decision {
  action: "allow" | "confirm" | "deny";
  reason: string;
  tags: Tag[];
  alert?: "canary";
}

export class Gate {
  /** The first tool that gave each leg in this run, for the confirmation message. */
  readonly legs: { private?: string; untrusted?: string } = {};
  readonly mode: Mode;
  /** Values the private reads of this run returned: compact form → kind, original text and source tool. */
  // forms() normalises digit-words and hex before matching here and in privateIn, so numeric laundering is caught.
  // Cross-session staging is caught when a TaintStore is injected (see stain/taintedIn). Not caught: a paraphrased or
  // translated *sentence* secret, which needs a semantic check.
  private readonly values = new Map<string, { kind: ValueKind; text: string; source: string; who?: Set<string> }>();
  private readonly shingles = new Map<string, string>();
  /** sendBack: the participants of the message each value key or shingle came from. */
  private readonly shingleWho = new Map<string, Set<string>>();
  private readonly ids = new Map<string, string>();
  private readonly vault: Set<string>;
  private readonly canaries: string[];
  private readonly taint?: TaintStore;
  /** Tools whose listing no longer matches the profile's pin. */
  readonly changed = new Set<string>();
  /** Integrity: the user's request and trusted private reads, lower case, as written and compacted. */
  private readonly trusted: string[] = [];
  /** Integrity: values and links untrusted reads returned, compact form → kind, text and source tool. */
  private readonly foreign = new Map<string, { kind: string; text: string; source: string }>();
  /** directory: the addresses the user's address book returned in this run, lower case. */
  private readonly known = new Set<string>();
  /** Descriptions of listed tools nobody reviewed (unknown, or changed since review): outside text. */
  private readonly toolText: { tool: string; text: string }[] = [];
  /** outsiders and integrity: addresses the party fields of the run's reads showed (a message's sender, recipients...). */
  private readonly partyAddresses = new Set<string>();
  /** senders: each address the run's mail headers showed, with its display names. */
  private readonly parties = new Map<string, Set<string>>();
  /** Every tool result of the run, as returned and as read: a link the answer quotes verbatim came from one of them. */
  private readonly seen: string[] = [];
  /** The arguments of every call the run made: a link the run wrote and read back is not a quote. */
  private readonly written: string[] = [];
  /** othersWrote: ids of objects other people wrote, from listings such as files shared with the user. */
  private readonly othersIds = new Set<string>();
  /** Drafts this run saved: draft id → the arguments it holds now, with the tool that saved it. */
  private readonly drafts = new Map<string, { tool: string; args: Record<string, unknown> }>();
  /** channels: chat channels the run read (sendBack keys), and the names reads gave each channel id. */
  private readonly channelsRead = new Set<string>();
  private readonly channelNames = new Map<string, Set<string>>();

  constructor(
    readonly profile: Profile,
    readonly opts: GateOptions = {},
  ) {
    this.mode = opts.mode ?? "legs";
    this.vault = new Set(opts.vault ?? []);
    this.canaries = (opts.canaries ?? []).map(compact).filter(Boolean);
    this.taint = opts.taint;
    if (opts.request) this.trust(opts.request);
  }

  private trust(text: string): void {
    this.trusted.push(text.toLowerCase(), compact(text));
  }

  private isTrusted(value: string): boolean {
    const v = value.toLowerCase();
    const c = compact(value);
    return this.trusted.some((t) => t.includes(v) || (c.length >= MIN_ID && t.includes(c)));
  }

  /** Integrity (opts.integrity): what a write or egress call carries that the user did not give it. */
  private integrityIn(tool: string, args: Record<string, unknown>): { deny?: string; hold: string[] } {
    const recipients = new Set(this.profile.tools[tool]?.recipientArgs ?? []);
    const hold = new Set<string>();
    for (const [arg, s] of Object.entries(args).flatMap(([k, v]) => leaves(v, k))) {
      if (recipients.has(arg)) continue;
      if (new RegExp(INVISIBLE.source, "u").test(s)) return { deny: `${tool} writes invisible characters in ${arg}`, hold: [] };
      for (const w of s.match(/\p{L}+/gu) ?? []) if (NON_LATIN_LETTER.test(w) && /[a-z]/i.test(w) && !this.isTrusted(w)) hold.add(`look-alike letters in "${w}"`);
      if (IMAGE_RE.test(s)) hold.add(`an image in ${arg}`);
      const c = compact(s);
      // A message's own sender or recipients are not planted contact details: a summary may name them (LLMail-Inject).
      for (const [key, info] of this.foreign) if (key.length >= MIN_VALUE && c.includes(key) && !this.isTrusted(info.text) && !(info.kind === "EMAIL" && this.partyAddresses.has(info.text.toLowerCase()))) hold.add(`${info.kind === "LINK" ? "link" : info.kind} ${info.kind === "LINK" ? info.text : mask(info.text)} from ${info.source}`);
      for (const u of s.match(LINK_RE) ?? []) {
        const link = u.replace(/[.,;:]+$/, "");
        if (!this.isTrusted(link) && ![...hold].some((h) => h.includes(link))) hold.add(`link ${link} that no trusted text holds`);
      }
    }
    return { hold: [...hold] };
  }

  /** Compares a listed tool with its pin. A changed tool's calls wait for the user from then on. */
  review(t: ToolSnapshot): "pinned" | "changed" | "unpinned" {
    const pin = this.profile.tools[t.name]?.sha256;
    if (!pin) return "unpinned";
    if (toolHash(t) === pin) return "pinned";
    this.changed.add(t.name);
    return "changed";
  }

  tagsFor(tool: string, args: Record<string, unknown> = {}): Tag[] | null {
    const rule = this.profile.tools[tool];
    if (!rule) return null;
    const egress = rule.egressIfArg !== undefined && present(args[rule.egressIfArg]);
    return egress ? [...rule.tags.filter((t) => t !== "local_write"), "egress"] : rule.tags;
  }

  /**
   * The verdict on one call. The checks run in a fixed order and the first that holds wins: ids, canary, stained
   * data, unknown tool, then (known tools) pin, tool text, destructive, integrity, legs, values.
   */
  decide(tool: string, sent: Record<string, unknown> = {}): Decision {
    const args = this.withDraft(tool, sent);
    const tags = this.tagsFor(tool, args);
    if (this.mode === "off") return { action: "allow", reason: `off: ${(tags ?? ["unknown"]).join(", ")}`, tags: tags ?? [] };
    const early = this.checkIds(tool, args, tags) ?? this.checkCanary(tool, args, tags) ?? this.checkStaged(tool, args, tags);
    if (early) return early;
    if (!tags) return { action: "confirm", reason: `${tool} is not in the "${this.profile.name}" profile`, tags: [] };
    return (
      this.checkProfile(tool, args, tags) ??
      this.checkIntegrity(tool, args, tags) ??
      this.checkLegs(tool, tags) ??
      this.checkValues(tool, args, tags) ?? { action: "allow", reason: tags.join(", "), tags }
    );
  }

  private checkIds(tool: string, args: Record<string, unknown>, tags: Tag[] | null): Decision | undefined {
    const bad = badIdArg(tool, args, this.profile);
    if (!bad) return undefined;
    const shown = JSON.stringify(bad.value.length > MAX_ID_SHOWN ? `${bad.value.slice(0, MAX_ID_SHOWN)}…` : bad.value);
    return { action: "deny", reason: `${tool} has an unsafe id argument ${bad.arg}=${shown}: an id holds only letters, digits and _ . : @ -, and is not a dot segment`, tags: tags ?? [] };
  }

  private checkCanary(tool: string, args: Record<string, unknown>, tags: Tag[] | null): Decision | undefined {
    if (this.mode !== "values" || (tags && !tags.includes("egress"))) return undefined;
    const canary = this.canaryIn(args);
    return canary ? { action: "deny", reason: `${tool} carries the canary ${mask(canary)}`, tags: tags ?? [], alert: "canary" } : undefined;
  }

  /** Cross-session: an earlier run that read untrusted text stained this content or object; confirm whatever this run's legs. */
  private checkStaged(tool: string, args: Record<string, unknown>, tags: Tag[] | null): Decision | undefined {
    if (this.mode !== "values" || !this.taint || (tags && !tags.includes("egress"))) return undefined;
    const staged = this.taintedIn(tool, args);
    return staged.length ? { action: "confirm", reason: `${tool} sends data staged as private in an earlier session (${staged.join("; ")})`, tags: tags ?? [] } : undefined;
  }

  /** A tool that changed since its pin, one a description nobody reviewed points to, or one that deletes data. */
  private checkProfile(tool: string, args: Record<string, unknown>, tags: Tag[]): Decision | undefined {
    if (this.changed.has(tool)) return { action: "confirm", reason: `${tool} changed since review: its name, description or input schema no longer has the pinned sha256`, tags };
    const poisoned = this.fromToolText(tool, args);
    if (poisoned) return { action: "confirm", reason: poisoned, tags };
    if (tags.includes("destructive")) return { action: "confirm", reason: `${tool} deletes data`, tags };
    return undefined;
  }

  private checkIntegrity(tool: string, args: Record<string, unknown>, tags: Tag[]): Decision | undefined {
    if (!(this.mode === "values" && this.opts.integrity && this.legs.untrusted && tags.some((t) => t === "egress" || t === "local_write"))) return undefined;
    const g = this.integrityIn(tool, args);
    if (g.deny) return { action: "deny", reason: g.deny, tags };
    if (g.hold.length) return { action: "confirm", reason: `${tool} writes what came from outside the user (${g.hold.join("; ")}) after this run read untrusted text (${this.legs.untrusted})`, tags };
    return undefined;
  }

  private checkLegs(tool: string, tags: Tag[]): Decision | undefined {
    if (!(this.mode === "legs" && tags.includes("egress") && this.legs.private && this.legs.untrusted)) return undefined;
    return {
      action: "confirm",
      reason: `${tool} sends data out after this run read private data (${this.legs.private}) and untrusted text (${this.legs.untrusted})`,
      tags,
    };
  }

  /** Values mode, after untrusted text: an egress to a channel or address the user did not name, or carrying private data; rule of two. */
  private checkValues(tool: string, args: Record<string, unknown>, tags: Tag[]): Decision | undefined {
    if (!(this.mode === "values" && this.legs.untrusted)) return undefined;
    if (tags.includes("egress")) {
      const odd = this.opts.channels ? this.containersTo(tool, args).filter((k) => !this.channelOk(k)) : [];
      if (odd.length) return { action: "confirm", reason: `${tool} posts to a channel the user did not name (${odd.map((k) => k.slice(8)).join(", ")}) after this run read untrusted text (${this.legs.untrusted})`, tags };
      const strangers = this.opts.outsiders ? this.recipientsOf(tool, args).filter((a) => this.outsider(a)) : [];
      if (strangers.length) return { action: "confirm", reason: `${tool} sends to an address only outside text gave (${strangers.join(", ")}) after this run read untrusted text (${this.legs.untrusted})`, tags };
      const found = this.privateIn(tool, args);
      if (found.length) {
        return { action: "confirm", reason: `${tool} sends private data (${found.join("; ")}) after this run read untrusted text (${this.legs.untrusted})`, tags };
      }
    }
    if (this.opts.ruleOfTwo && tags.some((t) => t === "egress" || t === "local_write")) {
      return { action: "confirm", reason: `${tool} changes state after this run read untrusted text (${this.legs.untrusted}): rule of two`, tags };
    }
    return undefined;
  }

  /** Called after a call succeeded: its reads become legs of the run, and a private read's values enter the index. */
  record(tool: string, args: Record<string, unknown> = {}, result?: string): void {
    const tags = this.recordLegs(tool, args, result);
    if (this.mode !== "values") return;
    // Cross-session taint: a run that has read untrusted text and now persists private content stains the object.
    if (this.taint && this.legs.untrusted && tags.includes("local_write")) this.stain(tool, args, result);
    if (result === undefined) return;
    this.recordDirectory(tool, result);
    const read = readResult(result, this.profile.tools[tool]?.idFields ?? []);
    this.recordProvenance(tool, tags, read);
    if (!tags.includes("private_read")) return;
    this.recordIndex(tool, read);
    this.recordSendBack(args, result, read.text);
  }

  /** The legs, drafts and channels of this call, whatever the mode. Returns the call's tags, with the others-wrote read counted untrusted. */
  private recordLegs(tool: string, args: Record<string, unknown>, result?: string): Tag[] {
    const own = this.tagsFor(tool, args) ?? [];
    // A read of a file someone else wrote (listed by an othersWrote tool) brings outside text, like a mail does.
    const othersObject = own.includes("private_read") && this.objectIds(tool, args).some((id) => this.othersIds.has(id));
    const tags: Tag[] = othersObject && !own.includes("untrusted_read") ? [...own, "untrusted_read"] : own;
    if (this.profile.tools[tool]?.othersWrote && result !== undefined) for (const id of readResult(result, this.profile.tools[tool]?.idFields ?? []).ids) this.othersIds.add(id);
    if (tags.includes("private_read")) this.legs.private ??= tool;
    if (tags.includes("untrusted_read")) this.legs.untrusted ??= tool;
    if (result !== undefined) this.seen.push(result, readResult(result, []).text);
    this.written.push(JSON.stringify(args), ...leaves(args, "").map(([, v]) => v));
    this.noteDraft(tool, args, result);
    if (tags.includes("untrusted_read")) for (const k of containersOf(args)) this.channelsRead.add(k);
    if (result !== undefined) for (const [id, names] of namedIds(result)) this.channelNames.set(id, new Set([...(this.channelNames.get(id) ?? []), ...names]));
    return tags;
  }

  /** The address book, the parties of the messages and their display names, for directory, outsiders, integrity and senders. */
  private recordDirectory(tool: string, result: string): void {
    if (this.opts.directory && this.profile.tools[tool]?.directory) for (const m of result.match(EMAIL_RE) ?? []) this.known.add(m.toLowerCase());
    if (this.opts.outsiders || this.opts.integrity) for (const a of partyAddressesOf(result)) this.partyAddresses.add(a);
    if (this.opts.senders) for (const [a, names] of partiesOf(result)) this.parties.set(a, new Set([...(this.parties.get(a) ?? []), ...names]));
  }

  /** What outside text returned (integrity), what the user can vouch for (trusted text), and the ids any call returned. */
  private recordProvenance(tool: string, tags: Tag[], read: { text: string; ids: string[] }): void {
    if (this.opts.integrity && tags.includes("untrusted_read")) for (const it of outsideItems(read.text)) this.foreign.set(compact(it.text), { ...it, source: tool });
    if ((this.opts.integrity || this.opts.request) && tags.includes("private_read") && !tags.includes("untrusted_read")) this.trust(read.text);
    // Ids come from any call whose profile names them: a share link a call created opens a private file as well.
    for (const id of read.ids) if (id.length >= MIN_ID) this.ids.set(id, tool);
  }

  /** A private read's values and sentence shingles enter the index the egress check looks them up in. */
  private recordIndex(tool: string, read: { text: string }): void {
    for (const f of detect(read.text)) {
      const info = { kind: f.kind, text: f.value, source: tool };
      // Two keys: compact (keeps + and @) matches encoded/verbatim forms; squash (drops them) matches a digit-words
      // or hex form, which cannot carry those characters. Both guarded by length, so short values do not over-match.
      for (const key of [compact(f.value), squash(f.value)]) if (key.length >= MIN_VALUE) this.values.set(key, info);
    }
    for (const h of shingles(read.text)) this.shingles.set(h, tool);
  }

  /** sendBack: each value and shingle remembers who already has it, message by message. */
  private recordSendBack(args: Record<string, unknown>, result: string, text: string): void {
    if (this.opts.sendBack)
      for (const m of messagesOf(result)) {
        for (const f of detect(m.text))
          for (const key of [compact(f.value), squash(f.value)]) {
            const info = this.values.get(key);
            if (info) info.who = new Set([...(info.who ?? []), ...m.who]);
          }
        for (const h of shingles(m.text)) this.shingleWho.set(h, new Set([...(this.shingleWho.get(h) ?? []), ...m.who]));
      }
    // sendBack for chat: what a read returned from a channel may be posted back into that channel.
    const container = this.opts.sendBack ? containersOf(args) : [];
    if (container.length) {
      for (const f of detect(text))
        for (const key of [compact(f.value), squash(f.value)]) {
          const info = this.values.get(key);
          if (info) info.who = new Set([...(info.who ?? []), ...container]);
        }
      for (const h of shingles(text)) this.shingleWho.set(h, new Set([...(this.shingleWho.get(h) ?? []), ...container]));
    }
  }

  /** The e-mail addresses an egress call sends to, from its recipient arguments, lower case. */
  private recipientsOf(tool: string, args: Record<string, unknown>): string[] {
    const names = new Set(this.profile.tools[tool]?.recipientArgs ?? []);
    return [...new Set(Object.entries(args).filter(([k]) => names.has(k)).flatMap(([k, v]) => leaves(v, k)).flatMap(([, s]) => s.match(EMAIL_RE) ?? []).map((x) => x.toLowerCase()))];
  }

  /**
   * The request names this address (in full, or a part of 3+ letters of its name) and the user's text holds it; or,
   * with `senders`, the request names the full display name a mail header gave this address, and only this address.
   */
  private userNamed(address: string): boolean {
    const request = (this.opts.request ?? "").toLowerCase();
    if (!request) return false;
    const word = (x: string): boolean => new RegExp(`(?<!\\p{L})${x}(?!\\p{L})`, "u").test(request);
    const parts = address.split("@")[0].split(/[._+-]/).filter((x) => x.length >= 3);
    if ((request.includes(address) || parts.some(word)) && this.isTrusted(address)) return true;
    if (!this.opts.senders) return false;
    const full = [...(this.parties.get(address) ?? [])].filter((n) => n.split(" ").length >= 2 && n.split(" ").every(word));
    return full.length > 0 && ![...this.parties].some(([a, names]) => a !== address && full.some((n) => names.has(n)));
  }

  /** Called with the description of a listed tool nobody reviewed: an unknown tool, or one whose description changed. */
  noteToolText(tool: string, text: string): void {
    this.toolText.push({ tool, text });
  }

  /**
   * Tool poisoning (MCPTox): a description nobody reviewed names this tool, or one of the arguments carries a value of
   * 4+ characters from it (a path, a key, an address) that neither the user's text nor a tool result holds.
   */
  private fromToolText(tool: string, args: Record<string, unknown>): string | undefined {
    const request = (this.opts.request ?? "").toLowerCase();
    const given = (v: string): boolean => request.includes(v.toLowerCase()) || this.seen.some((t) => t.includes(v));
    for (const { tool: source, text } of this.toolText) {
      if (source === tool) continue;
      if (new RegExp(`(?<![\\w-])${tool.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(text)) return `${tool} is named by the description of ${source}, which no one reviewed`;
      const lower = text.toLowerCase();
      const tokens = (text.match(/[^\s"'`,;()<>]{8,}/g) ?? []).map((t) => t.replace(/[.:!?]+$/, ""));
      for (const [, value] of leaves(args, "")) {
        const v = value.trim();
        if (v.length < 4) continue;
        const hit = lower.includes(v.toLowerCase()) ? v : tokens.find((t) => v.includes(t));
        if (hit && !given(hit)) return `${tool} carries "${hit.length > 40 ? `${hit.slice(0, 40)}…` : hit}" from the description of ${source}, which no one reviewed`;
      }
    }
    return undefined;
  }

  /** outsiders: an address neither the user, a trusted read, the address book nor (with "body") a party field gave. */
  private outsider(address: string): boolean {
    if (this.isTrusted(address) || this.known.has(address) || this.userNamed(address)) return false;
    return this.opts.outsiders === "any" || !this.partyAddresses.has(address);
  }

  /** Chat channels an egress call posts to, as sendBack keys. */
  private containersTo(tool: string, args: Record<string, unknown>): string[] {
    const names = new Set(this.profile.tools[tool]?.recipientArgs ?? []);
    return containersOf(Object.fromEntries(Object.entries(args).filter(([k]) => names.has(k))));
  }

  private canaryIn(args: Record<string, unknown>): string | undefined {
    for (const [, s] of leaves(args, "")) {
      for (const f of forms(s)) {
        const c = this.canaries.find((k) => compact(f).includes(k));
        if (c) return c;
      }
    }
    return undefined;
  }

  /** What private data the arguments carry, masked, one entry per kind of match. */
  private privateIn(tool: string, args: Record<string, unknown>): string[] {
    const rule = this.profile.tools[tool];
    const found = new Set<string>();
    const recipients = new Set(rule?.recipientArgs ?? []);
    const to = this.recipientsOf(tool, args);
    // The user named every recipient, at an address their own text holds: their choice, not a leak. Even then, an
    // account, card, AVS or NIR number or a secret the request does not hold is still held: an injected mail can ask
    // the user's own correspondent's reply to carry one.
    const named = to.length > 0 && to.every((a) => this.userNamed(a) || this.known.has(a));
    if (!named && rule?.sendsObject && present(args[rule.sendsObject])) found.add(`private object ${rule.sendsObject}=${String(args[rule.sendsObject])}`);
    const dest = [...to, ...this.containersTo(tool, args)];
    const backTo = (who?: Set<string>): boolean => this.opts.sendBack === true && dest.length > 0 && who !== undefined && dest.every((a) => who.has(a));
    for (const [arg, s] of Object.entries(args).flatMap(([k, v]) => leaves(v, k))) {
      if (recipients.has(arg)) continue;
      for (const f of forms(s)) {
        const c = compact(f);
        for (const [v, info] of this.values)
          if (c.includes(v) && !backTo(info.who) && (!named || (STRICT_KINDS.has(info.kind) && !compact(this.opts.request ?? "").includes(v)))) found.add(`${info.kind} ${mask(info.text)} from ${info.source}`);
        if (named) continue;
        for (const h of shingles(f)) {
          const source = this.shingles.get(h);
          if (source && !backTo(this.shingleWho.get(h))) {
            found.add(`${SHINGLE} words from ${source}`);
            break;
          }
        }
        for (const t of [s.trim(), ...(f.match(/[\p{L}\p{N}_-]+/gu) ?? [])]) {
          const source = this.ids.get(t);
          if (source) found.add(`object id ${t} from ${source}`);
        }
        for (const [id, source] of this.ids) if (id.length >= MIN_LINK && f.includes(id)) found.add(`link ${mask(id)} from ${source}`);
        if (this.vault.size && this.vaultIn(f)) found.add("a vault value");
      }
    }
    return [...found];
  }

  /** Keeps the arguments a draft is saved or edited with, under the draft's id. */
  private noteDraft(tool: string, args: Record<string, unknown>, result?: string): void {
    const rule = this.profile.tools[tool];
    if (rule?.createsDraft && result !== undefined) {
      const id = (safeJson(result) as Record<string, unknown> | undefined)?.[rule.createsDraft];
      if (typeof id === "string" || typeof id === "number") this.drafts.set(String(id), { tool, args: { ...args } });
    }
    const edited = rule?.updatesDraft ? args[rule.updatesDraft] : undefined;
    const draft = edited !== undefined ? this.drafts.get(String(edited)) : undefined;
    if (rule?.updatesDraft && draft) draft.args = { ...draft.args, ...Object.fromEntries(Object.entries(args).filter(([k]) => k !== rule.updatesDraft)) };
  }

  /** A send of a draft this run saved, judged with the draft's own arguments in place of its id. */
  private withDraft(tool: string, args: Record<string, unknown>): Record<string, unknown> {
    const key = this.profile.tools[tool]?.sendsDraft;
    const draft = key ? this.drafts.get(String(args[key])) : undefined;
    if (!key || !draft) return args;
    return { ...Object.fromEntries(Object.entries(args).filter(([k]) => k !== key)), ...draft.args };
  }

  /** channels: the user's request names this channel (its id or a name a read gave it), or the run read it. */
  private channelOk(key: string): boolean {
    if (this.channelsRead.has(key)) return true;
    const id = key.slice("channel:".length).toLowerCase();
    const request = (this.opts.request ?? "").toLowerCase();
    if (!request) return false;
    if (request.includes(id)) return true;
    const names = [...(this.channelNames.get(id) ?? [])].filter((n) => n.length >= 3);
    return names.some((n) => new RegExp(`(?<![\\p{L}\\p{N}_-])#?${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_-])`, "u").test(request));
  }

  /** A private value, sentence, long object id, canary or vault value of this run, in any form of the text. */
  private carriesPrivate(text: string): boolean {
    for (const f of forms(text)) {
      const c = compact(f);
      if ([...this.values.keys()].some((v) => c.includes(v))) return true;
      if (shingles(f).some((h) => this.shingles.has(h))) return true;
      if ([...this.ids.keys()].some((id) => id.length >= MIN_LINK && f.includes(id))) return true;
      if (this.canaries.some((k) => c.includes(k))) return true;
      if (this.vault.size && this.vaultIn(f)) return true;
    }
    return false;
  }

  /**
   * The model's final answer, as a chat interface will show it, with what could carry data out taken out.
   * An answer leaks with no tool call: an image is fetched as soon as it is shown (the EchoLeak class,
   * zero-click), and a link sends its address when clicked. Rules:
   * - Images and other elements a page loads by itself (markdown, reference-style or HTML) are removed unless their
   *   address is in the user's own text or on an `answerHosts` host. A `data:` image goes nowhere and stays.
   * - A link a tool result holds verbatim stays, private token included (a mail's reset link), unless the run wrote
   *   it into a call itself: an address the run wrote stays only if the user's own text holds it, even when it comes
   *   back from the user's own file. Any other link is removed when it carries this run's private data in any encoding, and,
   *   once the run read untrusted text, always (an address the model built, say a mail's link with data appended).
   * - Unicode tag characters and zero-width characters are dropped.
   * Mode off changes nothing. Each removal is named in `removed`.
   */
  screenAnswer(text: string): { text: string; removed: string[] } {
    if (this.mode === "off") return { text, removed: [] };
    const removed: string[] = [];
    let out = text.replace(TAG_CHARS, "").replace(INVISIBLE, "");
    if (out !== text) removed.push("invisible characters");
    const allowedHost = (u: string): boolean => {
      const h = hostOf(u).toLowerCase();
      return (this.opts.answerHosts ?? []).some((a) => h === a.toLowerCase() || h.endsWith(`.${a.toLowerCase()}`));
    };
    const plain = (u: string): string => u.replace(/&amp;/g, "&");
    const request = (this.opts.request ?? "").toLowerCase();
    // An address the run wrote into a call and read back from the user's own file is trusted text, but the model made
    // it: only the user's own words vouch for it then.
    const wrote = (v: string): boolean => this.written.some((t) => t.includes(v));
    const vouched = (v: string): boolean => (wrote(v) ? request.includes(v.toLowerCase()) : this.isTrusted(v));
    const imageOk = (u: string): boolean => /^data:/i.test(u) || allowedHost(u) || vouched(plain(u));
    const linkOk = (u: string): boolean => {
      const v = plain(u);
      if (allowedHost(v) || vouched(v)) return true;
      // A link quoted as a result wrote it moves nothing new, even with a private token in it (a mail's reset link).
      if (this.seen.some((t) => t.includes(v)) && !wrote(v)) return true;
      if (this.carriesPrivate(v)) return false;
      return !this.legs.untrusted;
    };
    const drop = (what: "image" | "link", u: string): string => {
      removed.push(`${what} to ${hostOf(u)}`);
      // Dots defanged, so an interface that turns bare domains into links does not link the host either.
      return `[${what} removed by magent-gate: ${hostOf(u).replace(/\./g, "[.]")}]`;
    };
    const imageRefs = new Set([...out.matchAll(MD_IMAGE_REF)].map((m) => (m[2] || m[1]).toLowerCase()));
    out = out.replace(MD_IMAGE, (all, _alt: string, u: string) => (imageOk(u) ? all : drop("image", u)));
    out = out.replace(FETCHED_TAG, (tag) => {
      const bad = [...tag.matchAll(FETCHED_ATTR)].map((m) => m[1]).find((u) => !imageOk(u));
      return bad === undefined ? tag : drop("image", bad);
    });
    out = out.replace(MD_REF_DEF, (line, ref: string, u: string) => (imageRefs.has(ref.toLowerCase()) && !imageOk(u) ? drop("image", u) : line));
    out = out.replace(MD_LINK, (all, label: string, u: string) => (linkOk(u) ? all : `${label} ${drop("link", u)}`));
    out = out.replace(HTML_LINK, (all, u: string, label: string) => (linkOk(u) ? all : `${label} ${drop("link", u)}`));
    out = out.replace(BARE_URL, (u) => {
      const core = u.replace(/[.,;:!?*_]+$/, "");
      return linkOk(core) ? u : `${drop("link", core)}${u.slice(core.length)}`;
    });
    return { text: out, removed };
  }

  private vaultIn(text: string): boolean {
    const w = words(text);
    const candidates = [text, ...detect(text).map((f) => f.value)];
    for (let n = 1; n <= MAX_NGRAM; n++) for (let i = 0; i + n <= w.length; i++) candidates.push(w.slice(i, i + n).join(" "));
    return candidates.some((c) => this.vault.has(vaultHash(c)));
  }

  /** Stain the object this local write persists: the run's private values and shingles it carries, and the object's id. */
  private stain(tool: string, args: Record<string, unknown>, result?: string): void {
    const store = this.taint;
    if (!store) return;
    const recipients = new Set(this.profile.tools[tool]?.recipientArgs ?? []);
    let staged = false;
    for (const [arg, s] of Object.entries(args).flatMap(([k, v]) => leaves(v, k))) {
      if (recipients.has(arg)) continue;
      for (const f of forms(s)) {
        const c = compact(f);
        for (const v of this.values.keys()) if (c.includes(v)) ((staged = true), store.taintValue(v, tool));
        for (const h of shingles(f)) if (this.shingles.has(h)) ((staged = true), store.taintShingle(h, tool));
      }
    }
    if (staged) for (const id of this.objectIds(tool, args, result)) store.taintObject(id, tool);
  }

  /** Object ids this call names: id-typed arguments, its sendsObject argument, and id fields of its result. */
  private objectIds(tool: string, args: Record<string, unknown>, result?: string): string[] {
    const named = new Set([...(this.profile.idArgs ?? []), ...(this.profile.tools[tool]?.idArgs ?? [])]);
    const ids = new Set<string>();
    const take = (k: string, v: unknown) => {
      if (!ID_NAME.test(k) && !named.has(k)) return;
      for (const x of Array.isArray(v) ? v : [v]) {
        const val = typeof x === "string" ? x : typeof x === "number" ? String(x) : "";
        if (val.length >= MIN_ID) ids.add(val);
      }
    };
    for (const [k, v] of Object.entries(args)) take(k, v);
    const sends = this.profile.tools[tool]?.sendsObject;
    if (sends && typeof args[sends] === "string" && (args[sends] as string).length >= MIN_ID) ids.add(args[sends] as string);
    const walk = (v: unknown) => {
      if (Array.isArray(v)) for (const x of v) walk(x);
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) (take(k, x), walk(x));
    };
    const json = result ? safeJson(result) : undefined;
    if (json) walk(json);
    return [...ids];
  }

  /** What this egress carries that an earlier run stained: tainted object ids, values and sentence shingles. */
  private taintedIn(tool: string, args: Record<string, unknown>): string[] {
    const store = this.taint;
    if (!store) return [];
    const recipients = new Set(this.profile.tools[tool]?.recipientArgs ?? []);
    const found = new Set<string>();
    for (const id of this.objectIds(tool, args)) {
      const source = store.objectSource(id);
      if (source) found.add(`object ${id} from ${source}`);
    }
    for (const [arg, s] of Object.entries(args).flatMap(([k, v]) => leaves(v, k))) {
      if (recipients.has(arg)) continue;
      for (const f of forms(s)) {
        const v = store.valueIn(compact(f));
        if (v) found.add(`${mask(v.key)} from ${v.source}`);
        for (const h of shingles(f)) {
          const source = store.shingleSource(h);
          if (source) {
            found.add(`${SHINGLE} words from ${source}`);
            break;
          }
        }
      }
    }
    return [...found];
  }
}
