/**
 * Personal values with a fixed shape or a checksum: emails, phone numbers, IBANs (mod 97), card numbers (Luhn), Swiss
 * AVS numbers, French NIR numbers, IP addresses and API secrets. The gate indexes what a private read returned with
 * these rules, and runs them again on egress arguments to find vault values.
 *
 * Ported from magent_webllm/src/editor/redact.ts (the deterministic RULES), same author, MIT. The address
 * rules and the model pass of that file are left out.
 */

export type ValueKind = "EMAIL" | "PHONE" | "IBAN" | "CARD" | "AVS" | "NIR" | "IP" | "SECRET";

export interface Found {
  kind: ValueKind;
  value: string;
  start: number;
}

const B = "(?<![\\p{L}\\p{N}_])";
const E = "(?![\\p{L}\\p{N}_])";

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** ISO 13616 check: the country and check digits moved to the end, letters as numbers, mod 97 equals 1. */
export function ibanValid(raw: string): boolean {
  const s = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

const digitCount = (s: string): number => s.replace(/\D/g, "").length;

const RULES: { kind: ValueKind; re: RegExp; ok?: (m: string) => boolean }[] = [
  { kind: "EMAIL", re: new RegExp(`${B}[\\p{L}\\p{N}._%+-]+@[\\p{L}\\p{N}.-]+\\.[\\p{L}]{2,}${E}`, "gu") },
  { kind: "IBAN", re: new RegExp(`${B}[A-Z]{2}\\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?${E}`, "gu"), ok: ibanValid },
  { kind: "AVS", re: new RegExp(`${B}756[. ]?\\d{4}[. ]?\\d{4}[. ]?\\d{2}${E}`, "gu") },
  { kind: "NIR", re: new RegExp(`${B}[12] ?\\d{2} ?(?:0[1-9]|1[0-2]) ?(?:\\d{2}|2A|2B) ?\\d{3} ?\\d{3}(?: ?\\d{2})?${E}`, "gu") },
  {
    kind: "CARD",
    re: new RegExp(`${B}\\d{4}(?:[ -]?\\d{4}){2}[ -]?\\d{1,7}${E}`, "gu"),
    ok: (m) => digitCount(m) >= 13 && digitCount(m) <= 19 && luhn(m.replace(/\D/g, "")),
  },
  {
    kind: "SECRET",
    re: new RegExp(
      `${B}(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}|[a-f0-9]{32,})${E}`,
      "gu",
    ),
  },
  { kind: "IP", re: new RegExp(`${B}(?:(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)${E}`, "gu") },
  {
    kind: "PHONE",
    re: new RegExp(`(?:\\+\\d{1,3}[ .-]?(?:\\(0\\)[ .-]?)?\\d{1,4}(?:[ .-]?\\d{2,4}){2,5}|${B}0\\d{1,2}(?:[ .-]?\\d{2,3}){3,4})${E}`, "gu"),
    ok: (m) => digitCount(m) >= 9 && digitCount(m) <= 15,
  },
];

/** Every value the rules find, in text order. Overlapping matches keep the longest, as redact.ts's mergeSpans does. */
export function detect(text: string): Found[] {
  const all: Found[] = [];
  for (const r of RULES) {
    for (const m of text.matchAll(r.re)) {
      if (m.index === undefined || (r.ok && !r.ok(m[0]))) continue;
      all.push({ kind: r.kind, value: m[0], start: m.index });
    }
  }
  const kept: Found[] = [];
  for (const f of [...all].sort((a, b) => b.value.length - a.value.length)) {
    const end = f.start + f.value.length;
    if (!kept.some((k) => f.start < k.start + k.value.length && k.start < end)) kept.push(f);
  }
  return kept.sort((a, b) => a.start - b.start);
}
