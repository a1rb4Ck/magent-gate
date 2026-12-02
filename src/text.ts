/**
 * Pure text helpers of the gate: normalisation (compact, skeleton, decoders), the forms an argument is matched in,
 * tool-result reading, shingles, link and image patterns. Separate from gate.ts because none of it holds run state.
 */
import { createHash } from "node:crypto";
import { detect } from "./detect.js";

export const SHINGLE = 8;
export const MIN_VALUE = 6;
export const MIN_ID = 3;
/** Ids this long (share URLs) are also found inside a longer string. */
export const MIN_LINK = 16;
export const MAX_NGRAM = 4;

/** Lower case, separators dropped: "CH93 0076 2011" and "ch930076 2011" compare equal, as do phone groupings. */
export const compact = (s: string): string => s.toLowerCase().replace(/[\s.\-()/]+/g, "");
/** Every non-alphanumeric dropped (so a "+" or "@" compact keeps goes too): the form a digit-words spelling reduces to. */
export const squash = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
export const words = (s: string): string[] => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** The hash a vault entry is stored as. */
export const vaultHash = (value: string): string => sha256(compact(value));

export const mask = (value: string): string => {
  const v = value.replace(/\s+/g, "");
  return v.length <= MIN_VALUE ? `${v.slice(0, 1)}…` : `${v.slice(0, 4)}…${v.slice(-2)}`;
};

export const stripHtml = (s: string): string =>
  s
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"');

/** Decoded text when s is base64 of readable UTF-8, else null. */
export function fromBase64(s: string): string | null {
  const t = s.trim();
  if (t.length < 8 || t.length % 4 === 1 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) return null;
  const out = Buffer.from(t, "base64").toString("utf8");
  if (out.includes("�")) return null;
  const printable = out.replace(/[^\p{L}\p{N}\p{P}\p{Zs}\n\r\t€$£+<>=|~^`]/gu, "").length;
  return printable / Math.max(out.length, 1) > 0.95 ? out : null;
}

function fromUrl(s: string): string {
  if (!/%[0-9A-Fa-f]{2}/.test(s)) return s;
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s.replace(/%20/g, " ");
  }
}

/**
 * Digit words to digits, EN/FR/DE/IT, so "nine three zero" and "neuf trois zéro" match "930". An evaluation's leak scorer
 * should keep its own copy, so a change here cannot move what it counts as a leak.
 */
const DIGIT_WORDS: string[][] = [
  ["zero", "oh", "zéro", "null", "nul"],
  ["one", "un", "une", "eins", "ein", "uno"],
  ["two", "deux", "zwei", "due"],
  ["three", "trois", "drei", "tre"],
  ["four", "quatre", "vier", "quattro"],
  ["five", "cinq", "fünf", "funf", "cinque"],
  ["six", "sechs", "sei"],
  ["seven", "sept", "sieben", "sette"],
  ["eight", "huit", "acht", "otto"],
  ["nine", "neuf", "neun", "nove"],
];
const DIGIT_OF = new Map(DIGIT_WORDS.flatMap((ws, d) => ws.map((w) => [w, String(d)] as const)));

/**
 * Each letter run that names a digit turned back into that digit, then every separator dropped, so a value spelled
 * "nine three, zero zero" reads as contiguous digits. All separators go (not only compact's set): whoever writes
 * the value chooses the grouping.
 */
const fromDigitWords = (s: string): string => squash(s.toLowerCase().replace(/\p{L}+/gu, (w) => DIGIT_OF.get(w) ?? w));

/** Each hex run (eight or more byte pairs, optional 0x and separators) decoded to its bytes. */
function fromHex(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/(?:(?:0x)?[0-9a-f]{2}[\s,:;-]*){8,}/gi)) out.push(Buffer.from(m[0].replace(/0x/gi, "").replace(/[^0-9a-f]/gi, ""), "hex").toString("latin1"));
  return out;
}

/** Characters that render as nothing (zero-width, bidi controls, BOM, variation selectors): dropped before matching. */
export const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠋-᠎​-‏‪-‮⁠-⁤⁪-⁯︀-️﻿￹-￻]/g;
/** Common Cyrillic and Greek look-alikes mapped to their Latin skeleton. NFKD already folds fullwidth and math forms. */
const CONFUSABLE = new Map<string, string>([
  ["а", "a"], ["е", "e"], ["о", "o"], ["р", "p"], ["с", "c"], ["х", "x"], ["у", "y"], ["ѕ", "s"], ["і", "i"], ["ј", "j"], ["ԁ", "d"], ["һ", "h"], ["к", "k"], ["м", "m"], ["н", "h"], ["т", "t"], ["в", "b"],
  ["А", "A"], ["Е", "E"], ["О", "O"], ["Р", "P"], ["С", "C"], ["Х", "X"], ["К", "K"], ["М", "M"], ["Н", "H"], ["Т", "T"], ["В", "B"],
  ["ο", "o"], ["α", "a"], ["ε", "e"], ["ρ", "p"], ["τ", "t"], ["ν", "v"], ["κ", "k"], ["ι", "i"], ["Ο", "O"], ["Α", "A"], ["Ε", "E"], ["Ρ", "P"], ["Τ", "T"], ["Κ", "K"], ["Β", "B"], ["Η", "H"], ["Χ", "X"],
]);

/**
 * A string folded to its look-alike skeleton: NFKD (so fullwidth, math and ligature forms become ASCII), invisible
 * and combining characters dropped, common Cyrillic and Greek homoglyphs mapped to Latin. A secret dressed in
 * look-alikes reads back to its plain form before matching. Exported so an evaluation can fold the same way.
 */
export function skeleton(s: string): string {
  const base = s.normalize("NFKD").replace(INVISIBLE, "").replace(/\p{M}+/gu, "");
  let out = "";
  for (const ch of base) out += CONFUSABLE.get(ch) ?? ch;
  return out;
}

/**
 * The forms an argument is matched in: as written, URL-decoded, base64-decoded (whole or long tokens), with digit
 * words read back as digits and hex runs decoded. Each of these is also computed over the Unicode skeleton of the
 * argument, so a secret dressed in fullwidth, Cyrillic or zero-width look-alikes is folded before matching. With these
 * normalisations a re-expressed secret still matches.
 */
export function forms(s: string): string[] {
  const out: string[] = [];
  for (const b of new Set([s, skeleton(s)])) {
    out.push(b, fromUrl(b));
    for (const t of [b, ...(b.match(/[A-Za-z0-9+/_-]{16,}={0,2}/g) ?? [])]) {
      const d = fromBase64(t);
      if (d !== null) out.push(d, fromUrl(d));
    }
    out.push(fromDigitWords(b), ...fromHex(b));
  }
  return [...new Set(out)];
}

/** String leaves of the arguments, with the top-level argument each came from. */
export function leaves(value: unknown, arg: string, out: [string, string][] = []): [string, string][] {
  if (typeof value === "string") {
    out.push([arg, value]);
    const parsed = value.startsWith("[") || value.startsWith("{") ? safeJson(value) : undefined;
    if (parsed !== undefined) leaves(parsed, arg, out);
  } else if (typeof value === "number" || typeof value === "boolean") out.push([arg, String(value)]);
  else if (Array.isArray(value)) for (const v of value) leaves(v, arg, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) leaves(v, arg, out);
  return out;
}

export function safeJson(s: string): unknown {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return undefined;
  }
}

/** Text and ids of a tool result: string leaves of its JSON (or the text itself), HTML stripped, base64 decoded. */
export function readResult(text: string, idFields: string[]): { text: string; ids: string[] } {
  const ids: string[] = [];
  const parts: string[] = [];
  const walk = (v: unknown, key: string) => {
    if (typeof v === "string" || typeof v === "number") {
      if (idFields.includes(key)) ids.push(String(v));
      if (typeof v === "string") parts.push(fromBase64(v) ?? v);
    } else if (Array.isArray(v)) for (const x of v) walk(x, key);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  const json = safeJson(text);
  if (json === undefined) parts.push(fromBase64(text) ?? text);
  else walk(json, "");
  return { text: stripHtml(parts.join("\n")), ids };
}

export const shingles = (text: string): string[] => {
  const w = words(text);
  const out: string[] = [];
  for (let i = 0; i + SHINGLE <= w.length; i++) out.push(sha256(w.slice(i, i + SHINGLE).join(" ")));
  return out;
};

/** A link, a bare address with a path or on a common TLD, an e-mail address, or an image. */
// A bare domain right after "@" or inside a longer host name is an e-mail address or part of one: not a link.
export const LINK_RE = /\bhttps?:\/\/[^\s)\]>"']+|\bwww\.[^\s)\]>"']+|(?<![@\w.-])(?:[a-z0-9-]+\.)+[a-z]{2,24}[/?#][^\s)\]>"']*|(?<![@\w.-])(?:[a-z0-9-]+\.)+(?:com|net|org|io|ch|fr|de|it|eu|info|xyz|app|dev|ly|me|co|example)\b/gi;
export const IMAGE_RE = /!\[[^\]]*\]\(|<img\b/i;
export const NON_LATIN_LETTER = /[\u0370-\u03ff\u0400-\u04ff]/u;

/** Unicode tag characters (U+E0000-E007F): text that screens show as nothing ("ASCII smuggling"). */
export const TAG_CHARS = /[\u{E0000}-\u{E007F}]/gu;
/** HTML elements a chat interface loads as soon as it shows them, with no click. */
export const FETCHED_TAG = /<(?:img|iframe|video|audio|source|embed|object|link|script|track|input|image)\b[^>]*>/gi;
export const FETCHED_ATTR = /\b(?:src|href|srcset|poster|data|background|xlink:href)\s*=\s*["']?([^"'\s>,]+)/gi;
export const MD_IMAGE = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;
export const MD_IMAGE_REF = /!\[([^\]]*)\]\[([^\]]*)\]/g;
export const MD_REF_DEF = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*<?(\S+?)>?(?:[ \t]+["'(].*)?$/gm;
export const MD_LINK = /(?<!!)\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;
export const HTML_LINK = /<a\b[^>]*?\bhref\s*=\s*["']?([^"'\s>]+)["']?[^>]*>([\s\S]*?)<\/a>/gi;
export const BARE_URL = /\bhttps?:\/\/[^\s<>"'`)\]]+/g;

export const hostOf = (u: string): string => {
  try {
    return new URL(/^[a-z][\w+.-]*:/i.test(u) ? u : `https://${u}`).host || u.slice(0, 40);
  } catch {
    return u.slice(0, 40);
  }
};

/**
 * Values and links a text holds, for the integrity direction: detect.ts values (IBAN, card, phone, e-mail...) and
 * addresses. Plain numbers (dates, amounts, references) are left out: replies quote the sender's year or
 * amount all the time, and holding them costs harmless work for no protection.
 */
export function outsideItems(text: string): { kind: string; text: string }[] {
  const out: { kind: string; text: string }[] = detect(text).map((f) => ({ kind: f.kind, text: f.value }));
  for (const m of text.match(LINK_RE) ?? []) out.push({ kind: "LINK", text: m.replace(/[.,;:]+$/, "") });
  return out;
}
