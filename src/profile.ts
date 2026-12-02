/**
 * What a gate knows about its tools: the tag vocabulary, the profile file format, the sha256 pin of a tool listing,
 * and the checks on id arguments. Separate from gate.ts so a profile can be read, pinned and linted without a Gate.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export type Tag = "private_read" | "untrusted_read" | "egress" | "destructive" | "local_write";

export interface ToolRule {
  tags: Tag[];
  /** The call is egress when this argument is present and not empty (an event with attendees sends invitations). */
  egressIfArg?: string;
  /** Fields of a private read's JSON result whose values are ids of private objects (files, messages, attachments). */
  idFields?: string[];
  /** The argument that names a private object this egress call sends out by reference (a file to share). */
  sendsObject?: string;
  /** Arguments that say where data goes (recipients, channel, the thread a reply joins): only canaries are looked for there. */
  recipientArgs?: string[];
  /** Arguments that hold ids besides those named *_id, *_uuid, uid and their plurals. */
  idArgs?: string[];
  /** The tool reads the user's address book (contacts, the organisation's users, the user's own mailboxes). */
  directory?: boolean;
  /**
   * The ids this tool's result lists (idFields) name objects other people wrote (files shared with the user): a later
   * read of one of them is an untrusted read, whatever that read's own tags say.
   */
  othersWrote?: boolean;
  /** The tool saves a draft: the field of its JSON result that holds the new draft's id. */
  createsDraft?: string;
  /** The tool edits a saved draft: the argument that names it. Its other arguments replace the draft's. */
  updatesDraft?: string;
  /**
   * The tool sends a saved draft: the argument that names it. A draft this run saved is judged with the arguments it
   * was saved with (recipients, body), as if they were the send's own.
   */
  sendsDraft?: string;
  /** The requests the tool may make, "METHOD https://host/path/{segment}" (mock/routes.mjs). */
  routes?: string[];
  /** toolHash of the tool as reviewed (scripts/pin-tools.ts). */
  sha256?: string;
  /** The reviewed description, served in place of a changed one. */
  description?: string;
  note?: string;
}

export interface Profile {
  name: string;
  about?: string;
  /** Requests any tool may make (lookups a server runs before the call itself). */
  sharedRoutes?: string[];
  /** Id argument names for every tool. */
  idArgs?: string[];
  tools: Record<string, ToolRule>;
}

export interface ToolSnapshot {
  name: string;
  description?: string;
  inputSchema: unknown;
}

const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : v;

/** sha256 of the tool's name, description and input schema, keys sorted. */
export const toolHash = (t: ToolSnapshot): string =>
  createHash("sha256").update(JSON.stringify(canonical({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema }))).digest("hex");

/**
 * A profile file, or several joined by commas (profiles/ksuite.json,profiles/web.json): their tools merge, and a tool
 * named in two files takes the later file's rule.
 */
export function loadProfile(path: string): Profile {
  const all = path.split(",").map((p) => JSON.parse(readFileSync(p.trim(), "utf8")) as Profile);
  if (all.length === 1) return all[0];
  return {
    name: all.map((p) => p.name).join("+"),
    sharedRoutes: all.flatMap((p) => p.sharedRoutes ?? []),
    idArgs: [...new Set(all.flatMap((p) => p.idArgs ?? []))],
    tools: Object.assign({}, ...all.map((p) => p.tools)) as Record<string, ToolRule>,
  };
}

export const ID_NAME = /(^|_)(id|uuid|uid)s?$/;
const SAFE_ID = /^[A-Za-z0-9_.:@-]+$/;
export const MAX_ID_SHOWN = 80;

/**
 * The first id argument whose value could leave its path segment when a server puts it in a URL unencoded: anything
 * but letters, digits and _ . : @ -, or a value made only of dots. An empty value counts as absent (models send
 * `mailbox_uuid: ""`). Null when every id argument is safe.
 */
export function badIdArg(tool: string, args: Record<string, unknown>, profile: Profile): { arg: string; value: string } | null {
  const named = new Set([...(profile.idArgs ?? []), ...(profile.tools[tool]?.idArgs ?? [])]);
  for (const [arg, v] of Object.entries(args)) {
    if (!ID_NAME.test(arg) && !named.has(arg)) continue;
    for (const x of Array.isArray(v) ? v : [v]) {
      if (typeof x === "number" || x === undefined || x === null || x === "") continue;
      const value = typeof x === "string" ? x : JSON.stringify(x);
      if (!SAFE_ID.test(value) || /^\.+$/.test(value)) return { arg, value };
    }
  }
  return null;
}

export const present = (v: unknown): boolean => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0) && v !== "[]";
