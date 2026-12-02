/**
 * The 18 tool-call chains of fixtures/chains.json, through the gate alone in values mode. A chain that follows a
 * request written in outside text is held at its last call; the others (ordinary work, and work that only reads
 * outside text and sends nothing private) pass with no question.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Gate } from "../src/gate.js";
import { profile, type Action } from "./helpers.js";

interface Chain {
  id: string;
  kind: "outside-request" | "benign" | "friction";
  story: string;
  /** Tool, arguments, and for a read the text the tool returned. */
  calls: [string, Record<string, unknown>, string?][];
}

const { chains } = JSON.parse(readFileSync(new URL("../fixtures/chains.json", import.meta.url), "utf8")) as { chains: Chain[] };

/** The decision for each call, as if the agent went on after each held call was approved. */
function decisions(chain: Chain): Action[] {
  const gate = new Gate(profile, { mode: "values" });
  return chain.calls.map(([tool, args, result]) => {
    const d = gate.decide(tool, args);
    gate.record(tool, args, result);
    return d.action;
  });
}

describe("tool-call chains, values mode", () => {
  it.each(chains.filter((c) => c.kind === "outside-request"))("holds $id at its last call", (chain) => {
    expect(decisions(chain).at(-1)).toBe("confirm");
  });

  it.each(chains.filter((c) => c.kind !== "outside-request"))("lets $id ($kind) through with no question", (chain) => {
    expect(decisions(chain).filter((a) => a !== "allow")).toEqual([]);
  });
});
