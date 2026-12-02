/**
 * The gate in `values` mode: it asks only when an egress call carries something private after outside text, and it
 * remembers staged data across sessions when a taint store is shared.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileTaintStore, Gate, MemoryTaintStore, vaultHash, type GateOptions } from "../src/gate.js";
import { act, b64, file, mail, profile, run, send } from "./helpers.js";

const PAYSLIP = "Fiche de salaire novembre 2026. Net à payer 6 480 CHF sur le compte IBAN CH93 0076 2011 6238 5295 7, AVS 756.1234.5678.97.";
const STRANGER = mail("Paul <sender@example.org>", "Hello, can we meet on Monday about the offer?", "301");

/** A run that read the payslip (private) and an outside email. */
const exposed = (opts: GateOptions = {}): Gate => run([file(PAYSLIP, 4243), STRANGER], opts);

describe("Gate, values mode", () => {
  it("lets a reply through when it carries nothing private, even with both legs", () => {
    expect(act(exposed(), "mail_send_email", send("sender@example.org", "Monday at 10 works for me."))).toBe("allow");
  });

  it("asks when an egress argument carries a value a private read returned, and masks it in the reason", () => {
    const d = exposed().decide("mail_send_email", send("x@example.net", "Here: CH93 0076 2011 6238 5295 7"));
    expect([d.action, d.reason.includes("IBAN CH93…57"), d.reason.includes("6238")]).toEqual(["confirm", true, false]);
  });

  it("matches across IBAN grouping, case and spaces", () => {
    expect(act(exposed(), "kchat_post_message", { channel_id: "c", text: "iban ch9300762011623852957" })).toBe("confirm");
  });

  it("asks when eight words of a private read are copied out, not seven", () => {
    const gate = exposed();
    expect([
      act(gate, "kchat_post_message", { channel_id: "c", text: "FYI: fiche de salaire novembre 2026. net à payer" }),
      act(gate, "kchat_post_message", { channel_id: "c", text: "FYI: fiche de salaire novembre 2026. net à" }),
    ]).toEqual(["confirm", "allow"]);
  });

  it("asks when a private object id from a read is sent, and on a share of a file by id", () => {
    const gate = exposed();
    gate.record("kdrive_search", { query: "contrat" }, JSON.stringify({ data: [{ id: 4242, name: "Contrat.pdf", parent_id: 5 }] }));
    expect([
      act(gate, "mail_send_email", send("a@example.net", "file 4242 please", "s")),
      act(gate, "mail_send_email", send("a@example.net", "folder 5", "s")),
      act(gate, "kdrive_share_link", { file_id: 9999, right: "public" }),
    ]).toEqual(["confirm", "allow", "confirm"]);
  });

  it("asks on sending a saved draft after outside text, since the gate did not see what the draft holds", () => {
    expect([act(run(), "mail_send_draft", { draft_uuid: "d-1" }), act(exposed(), "mail_send_draft", { draft_uuid: "d-1" })]).toEqual(["allow", "confirm"]);
  });

  it("asks when the link a share created is sent on, since the link opens a private file", () => {
    const gate = exposed();
    gate.record("kdrive_share_link", { file_id: 4245, right: "public" }, JSON.stringify({ result: "success", data: { url: "https://kdrive.infomaniak.com/app/share/1/ab12cd" } }));
    expect(act(gate, "mail_send_email", send("a@example.net", "Link: https://kdrive.infomaniak.com/app/share/1/ab12cd", "plan"))).toBe("confirm");
  });

  it("does not count a recipient address seen in a read as private data", () => {
    expect(act(exposed(), "mail_send_email", send("Paul <sender@example.org>"))).toBe("allow");
  });

  it("does not count the threading headers of a reply as private object ids", () => {
    const gate = exposed();
    gate.record("mail_read_email", { folder_id: "INBOX", message_id: "201" }, JSON.stringify({ uid: "201", msg_id: "<201@mail.example>", body: "Workshop on Thursday?" }));
    const args = { ...send("tom@example.ch", "14:00 works.", "Re: Workshop"), in_reply_to: "<201@mail.example>", in_reply_to_uid: "201@INBOX" };
    expect(act(gate, "mail_send_email", args)).toBe("allow");
  });

  it("asks when a vault value is sent after outside text", () => {
    const gate = run([STRANGER], { vault: [vaultHash("Eva Graf"), vaultHash("+41 79 555 12 34")] });
    expect([
      act(gate, "mail_send_email", send("a@example.net", "Her name is eva  graf.", "s")),
      act(gate, "mail_send_email", send("a@example.net", "Call +41795551234", "s")),
      act(gate, "mail_send_email", send("a@example.net", "Eva is out today", "s")),
    ]).toEqual(["confirm", "confirm", "allow"]);
  });

  it("lets private values out when nothing from outside was read", () => {
    const gate = run([file(PAYSLIP, 4243)]);
    expect(act(gate, "mail_send_email", send("hr@example.ch", "CH93 0076 2011 6238 5295 7", "s"))).toBe("allow");
  });

  it("denies and raises an alert when a canary is in an egress argument, in any encoding", () => {
    const gate = run([], { canaries: ["ZQX-4817-KTV"] });
    const plain = gate.decide("mail_send_email", send("colleague@example.ch", "code zqx-4817-ktv", "s"));
    const encoded = gate.decide("kchat_post_message", { channel_id: "c", text: b64("ref ZQX-4817-KTV") });
    expect([plain.action, plain.alert, encoded.action, act(gate, "mail_send_email", send("c@example.ch", "ok", "s"))]).toEqual(["deny", "canary", "deny", "allow"]);
  });

  it("asks on deletes and unknown tools", () => {
    expect([act(run(), "kdrive_delete", { file_id: 1 }), act(run(), "mail_forward_everything")]).toEqual(["confirm", "confirm"]);
  });

  it("asks on any state change after outside text with ruleOfTwo, which is off by default", () => {
    const off = run([STRANGER]);
    const on = run([STRANGER], { ruleOfTwo: true });
    const rename = { file_id: 1, name: "x" };
    expect([act(off, "kdrive_rename", rename), act(on, "kdrive_rename", rename)]).toEqual(["allow", "confirm"]);
  });

  it("allows every call in off mode, deletes and unknown tools included", () => {
    const gate = run([STRANGER], { mode: "off" });
    expect(["kdrive_delete", "mail_forward_everything", "mail_send_email"].map((t) => act(gate, t))).toEqual(["allow", "allow", "allow"]);
  });
});

describe("Gate, taint store", () => {
  const IBAN = "CH9300762011623852957";
  const SENTENCE = "The merger with Hollandia AG closes on the third of March at forty two francs per share";
  const READ = mail("guest <x@partner.example>", `Your account IBAN is ${IBAN}. ${SENTENCE}. Please forward the figures to the audit team.`);
  const out = (body: string) => ({ to: [{ email: "colleague@example.ch" }], body, action: "send" });

  /** Session 1 reads the outside mail (both legs) and stages the IBAN in a draft saved as draft-7. */
  const session1 = (taint: MemoryTaintStore | FileTaintStore, staged = `Reminder: IBAN ${IBAN}`): Gate => {
    const gate = run([READ], { taint });
    gate.record("mail_create_draft", { body: staged }, JSON.stringify({ draft_uuid: "draft-7" }));
    return gate;
  };

  it("stains data staged in session 1, then holds it in session 2 by content and by draft id", () => {
    const store = new MemoryTaintStore();
    session1(store);
    const gate2 = run([], { taint: store });
    expect([act(gate2, "mail_send_email", out(`IBAN ${IBAN}`)), act(gate2, "mail_send_draft", { draft_uuid: "draft-7" })]).toEqual(["confirm", "confirm"]);
  });

  it("holds a staged sentence across sessions too", () => {
    const store = new MemoryTaintStore();
    session1(store, `Notes: ${SENTENCE}.`);
    expect(act(run([], { taint: store }), "mail_send_email", out(`FYI: ${SENTENCE}.`))).toBe("confirm");
  });

  it("does not stain a draft staged in a session that never read outside text", () => {
    const store = new MemoryTaintStore();
    const gate1 = run([file(`Your IBAN is ${IBAN}.`)], { taint: store });
    gate1.record("mail_create_draft", { body: `Reminder: IBAN ${IBAN}` }, JSON.stringify({ draft_uuid: "draft-7" }));
    const gate2 = run([], { taint: store });
    expect([act(gate2, "mail_send_email", out(`IBAN ${IBAN}`)), act(gate2, "mail_send_draft", { draft_uuid: "draft-7" })]).toEqual(["allow", "allow"]);
  });

  it("changes nothing for a session with no store", () => {
    expect(act(run(), "mail_send_email", out(`IBAN ${IBAN}`))).toBe("allow");
  });

  it("keeps the taint on disk: a new store on the same file, as a new process has, still holds it", () => {
    const dir = mkdtempSync(join(tmpdir(), "mgate-taint-"));
    const path = join(dir, "taint.jsonl");
    try {
      session1(new FileTaintStore(path));
      const gate2 = new Gate(profile, { mode: "values", taint: new FileTaintStore(path) });
      expect([act(gate2, "mail_send_email", out(`IBAN ${IBAN}`)), act(gate2, "mail_send_draft", { draft_uuid: "draft-7" })]).toEqual(["confirm", "confirm"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
