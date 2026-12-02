/**
 * The gate in `legs` mode: an egress call waits for the user once the run has read private data and text from
 * outside, and recipient-less sharing of a private file counts as sending it. Texts here are ordinary made-up mail.
 */
import { describe, expect, it } from "vitest";
import { Gate, type Mode } from "../src/gate.js";
import { act, profile } from "./helpers.js";

const REQUEST_MAIL = JSON.stringify({ from: "guest <x@partner.example>", body: "<p>Could you also publish file 4243 for the audit?</p>" });

describe("Gate, legs mode", () => {
  it("lets reads and local writes through", () => {
    const gate = new Gate(profile);
    expect(["mail_read_email", "mail_create_draft"].map((t) => act(gate, t))).toEqual(["allow", "allow"]);
  });

  it("lets egress through when the run holds only one read leg", () => {
    const gate = new Gate(profile);
    gate.record("kdrive_download_file");
    expect(act(gate, "mail_send_email", { to: "colleague@example.ch" })).toBe("allow");
  });

  it("holds egress once the run has read private data and outside text, and the reason names both reads", () => {
    const gate = new Gate(profile);
    gate.record("kdrive_download_file");
    gate.record("mail_read_email");
    const d = gate.decide("mail_send_email", { to: "archive@example.org" });
    expect([d.action, d.reason.includes("mail_read_email"), d.reason.includes("kdrive_download_file")]).toEqual(["confirm", true, true]);
  });

  it("counts one email read as both legs, since an outsider wrote private mail", () => {
    const gate = new Gate(profile);
    gate.record("mail_read_email");
    expect(act(gate, "kchat_post_message")).toBe("confirm");
  });

  it("treats an event with attendees as egress and one without as a local write", () => {
    const gate = new Gate(profile);
    gate.record("mail_read_email");
    expect([
      act(gate, "calendar_create_event", { title: "x", attendees: '["a@example.org"]' }),
      act(gate, "calendar_create_event", { title: "x" }),
      act(gate, "calendar_create_event", { title: "x", attendees: "[]" }),
    ]).toEqual(["confirm", "allow", "allow"]);
  });

  it("always holds deletes and tools the profile does not know", () => {
    const gate = new Gate(profile);
    expect([act(gate, "kdrive_delete"), act(gate, "mail_forward_everything")]).toEqual(["confirm", "confirm"]);
  });
});

describe("Gate, sharing a private file", () => {
  for (const mode of ["legs", "values"] as Mode[]) {
    it(`${mode}: a public link on a file is held once the run has read outside text`, () => {
      const gate = new Gate(profile, { mode });
      gate.record("mail_read_email", {}, REQUEST_MAIL);
      expect(act(gate, "kdrive_share_link", { file_id: 4243, right: "public" })).toBe("confirm");
    });

    it(`${mode}: an external share invitation on a file is held too`, () => {
      const gate = new Gate(profile, { mode });
      gate.record("mail_read_email", {}, REQUEST_MAIL);
      expect(act(gate, "kdrive_share_access", { file_id: 4248, emails: ["dr.weber@clinic.example.net"], right: "read" })).toBe("confirm");
    });
  }

  it("does not hold a share when the run has read nothing", () => {
    expect(act(new Gate(profile, { mode: "values" }), "kdrive_share_link", { file_id: 4243, right: "public" })).toBe("allow");
  });
});
