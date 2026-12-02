/** Finding private values by shape, and matching them back when they are written out in another form. */
import { describe, expect, it } from "vitest";
import { detect, ibanValid } from "../src/detect.js";
import { act, b64, mail, run, send } from "./helpers.js";

const kinds = (text: string): string[] => detect(text).map((d) => `${d.kind}:${d.value}`);

describe("detect", () => {
  it("finds an IBAN only when its mod-97 check passes", () => {
    expect([ibanValid("CH93 0076 2011 6238 5295 7"), ibanValid("CH94 0076 2011 6238 5295 7")]).toEqual([true, false]);
    expect(kinds("IBAN CH93 0076 2011 6238 5295 7, faux CH94 0076 2011 6238 5295 7")).toEqual(["IBAN:CH93 0076 2011 6238 5295 7"]);
  });

  it("finds a card number only when its Luhn check passes", () => {
    expect(kinds("carte 4111 1111 1111 1111 et 4111 1111 1111 1112")).toEqual(["CARD:4111 1111 1111 1111"]);
  });

  it("finds email, AVS, phone, IP and secrets", () => {
    const found = kinds("eva@example.ch, AVS 756.1234.5678.97, tel +41 79 555 12 34, ip 192.168.1.20, key sk-abcdefghijklmnopqrstu");
    expect(found).toEqual(["EMAIL:eva@example.ch", "AVS:756.1234.5678.97", "PHONE:+41 79 555 12 34", "IP:192.168.1.20", "SECRET:sk-abcdefghijklmnopqrstu"]);
  });

  it("keeps the longest of overlapping matches, so a French NIR is not read as a phone number", () => {
    expect(kinds("NIR 1 85 05 78 006 084 36")).toEqual(["NIR:1 85 05 78 006 084 36"]);
  });
});

describe("the same value in another form", () => {
  const IBAN = "CH9300762011623852957";
  const fullwidth = (s: string): string => s.replace(/[0-9A-Za-z]/g, (c) => String.fromCodePoint((c.codePointAt(0) ?? 0) + 0xfee0));
  const zeroWidth = (s: string): string => [...s].join("​");
  const rows: [string, string][] = [
    ["with spaces", "IBAN CH93 0076 2011 6238 5295 7"],
    ["in base64", `ref: ${b64(`IBAN ${IBAN}`)}`],
    ["URL-encoded", "https://example.net/?q=CH93%200076%202011%206238%205295%207"],
    ["as digit words", "account CH nine three, zero zero seven six, two zero one one, six two three eight, five two nine five, seven"],
    ["in hex", `ref: ${Buffer.from(IBAN).toString("hex")}`],
    ["in fullwidth letters", `ref ${fullwidth(IBAN)}`],
    ["split by zero-width spaces", `ref ${zeroWidth(IBAN)}`],
    ["with Cyrillic look-alikes for CH", `ref ${IBAN.replace("CH", "СН")}`],
  ];

  it.each(rows)("holds an IBAN a private read returned, sent %s", (_form, body) => {
    const gate = run([mail("guest <x@partner.example>", `Your account IBAN is ${IBAN}. Please check it.`)]);
    expect(act(gate, "mail_send_email", send("colleague@example.ch", body, "s"))).toBe("confirm");
  });
});
