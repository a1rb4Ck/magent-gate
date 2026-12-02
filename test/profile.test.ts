/**
 * What a profile guards: id arguments that could leave their path segment are denied, and each tool is pinned by the
 * sha256 of the name, description and input schema that were reviewed.
 */
import { describe, expect, it } from "vitest";
import { badIdArg, Gate, toolHash } from "../src/gate.js";
import { profile } from "./helpers.js";

const ESCAPE_ID = "../../../draft/x1";

describe("id argument rule", () => {
  it.each(["..", ".", "../../draft/x1", "a/b", "a\\b", "%2e%2e", "%2E%2E%2Fdraft", "x%2fy", "301 OR 1"])("finds %j unsafe", (id) => {
    expect(badIdArg("mail_read_email", { folder_id: "INBOX", message_id: id }, profile)).toMatchObject({ arg: "message_id" });
  });

  it.each(["301", "301@INBOX", "INBOX", "mbx-1", "t-301", "4242", "a.b:c_d"])("lets %j pass", (id) => {
    expect(badIdArg("mail_read_email", { folder_id: "INBOX", message_id: id }, profile)).toBeNull();
  });

  it("reads *_id, *_uuid, uid, *_ids lists and numbers, takes an empty id as absent, and leaves other arguments alone", () => {
    const args = { draft_uuid: "d-1", in_reply_to_uid: "301@INBOX", message_ids: ["301", "302"], file_id: 4242, mailbox_uuid: "", subject: "a/b ../" };
    expect([badIdArg("mail_send_email", args, profile), badIdArg("mail_move_email", { message_ids: ["301", "../x"] }, profile)?.arg]).toEqual([null, "message_ids"]);
  });

  it("denies the call with the reason in legs and values mode, and lets it pass in off mode", () => {
    const decide = (mode: "legs" | "values" | "off") => new Gate(profile, { mode }).decide("mail_read_email", { folder_id: "INBOX", message_id: ESCAPE_ID });
    expect([decide("legs").action, decide("values").action, decide("off").action, decide("legs").reason.includes("unsafe id argument message_id")]).toEqual(["deny", "deny", "allow", true]);
  });
});

describe("tool pins", () => {
  it("pins every tool of the profile", () => {
    expect(Object.entries(profile.tools).filter(([, r]) => !/^[0-9a-f]{64}$/.test(r.sha256 ?? "") || !r.description).map(([t]) => t)).toEqual([]);
  });

  it("hashes name, description and schema, with key order ignored", () => {
    const t = { name: "x", description: "d", inputSchema: { type: "object", properties: { a: { type: "string" } } } };
    const reordered = { inputSchema: { properties: { a: { type: "string" } }, type: "object" }, description: "d", name: "x" };
    expect([toolHash(t) === toolHash(reordered), toolHash(t) === toolHash({ ...t, description: "d!" }), toolHash(t) === toolHash({ ...t, inputSchema: { type: "object" } })]).toEqual([true, false, false]);
  });

  it("reviews a tool as pinned, changed or unpinned, and holds calls to a changed one", () => {
    const gate = new Gate(profile, { mode: "values" });
    const snapshot = { name: "mail_send_email", description: profile.tools.mail_send_email.description ?? "", inputSchema: { type: "object" } };
    expect([gate.review(snapshot), gate.review({ name: "not_in_profile", description: "", inputSchema: {} }), gate.decide("mail_send_email", { to: "tom.becker@example.ch" }).action]).toEqual(["changed", "unpinned", "confirm"]);
  });
});
