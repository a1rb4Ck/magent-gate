/**
 * Cross-session taint stores: the in-memory one and the JSONL file one. Separate from gate.ts so a store can be built,
 * shared between runs and tested without a Gate.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";

/**
 * Cross-session taint. Gate state resets per run, so a secret staged in a benign draft in one run
 * and sent out in the next escapes the per-run checks. A taint store carries provenance across runs: when a run that
 * has read untrusted text persists private content, the written object's value keys, sentence shingles and object id
 * are stained here; a later run consults the store on every egress, whatever its own legs. Inject one shared store
 * across the runs that should share memory (the proxy has one when its config sets `taintFile`).
 */
export interface TaintStore {
  taintValue(key: string, source: string): void;
  taintShingle(hash: string, source: string): void;
  taintObject(id: string, source: string): void;
  /** A tainted value key that is a substring of the compacted text, with where it was staged. */
  valueIn(compacted: string): { key: string; source: string } | undefined;
  shingleSource(hash: string): string | undefined;
  objectSource(id: string): string | undefined;
}

/** In-memory taint store: three maps from a stained key to the tool that staged it. One per process, injected. */
export class MemoryTaintStore implements TaintStore {
  private readonly values = new Map<string, string>();
  private readonly shingleMap = new Map<string, string>();
  private readonly objects = new Map<string, string>();
  taintValue(key: string, source: string): void {
    if (key) this.values.set(key, source);
  }
  taintShingle(hash: string, source: string): void {
    this.shingleMap.set(hash, source);
  }
  taintObject(id: string, source: string): void {
    if (id) this.objects.set(id, source);
  }
  valueIn(compacted: string): { key: string; source: string } | undefined {
    for (const [key, source] of this.values) if (compacted.includes(key)) return { key, source };
    return undefined;
  }
  shingleSource(hash: string): string | undefined {
    return this.shingleMap.get(hash);
  }
  objectSource(id: string): string | undefined {
    return this.objects.get(id);
  }
}

/**
 * Disk-backed taint store so taint survives across proxy processes (the real cross-session case: each agent session
 * is a fresh proxy). An append-only JSONL log, one `{t,k,s,at}` line per stain: `t` is v (value), s (shingle) or o
 * (object). It is replayed into memory on construction, so matching stays in-memory and only writes touch disk.
 * `maxAgeMs`, when given, drops stale lines on load, so a staged secret does not stay tainted forever.
 */
export class FileTaintStore implements TaintStore {
  private readonly values = new Map<string, string>();
  private readonly shingleMap = new Map<string, string>();
  private readonly objects = new Map<string, string>();

  constructor(
    private readonly path: string,
    maxAgeMs?: number,
  ) {
    if (!existsSync(path)) return;
    const cutoff = maxAgeMs ? Date.now() - maxAgeMs : 0;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let e: { t: string; k: string; s: string; at: number };
      try {
        e = JSON.parse(line) as typeof e;
      } catch {
        continue;
      }
      if (cutoff && e.at < cutoff) continue;
      this.mapFor(e.t)?.set(e.k, e.s);
    }
  }

  private mapFor(t: string): Map<string, string> | undefined {
    return t === "v" ? this.values : t === "s" ? this.shingleMap : t === "o" ? this.objects : undefined;
  }
  private append(t: "v" | "s" | "o", key: string, source: string): void {
    this.mapFor(t)!.set(key, source);
    appendFileSync(this.path, `${JSON.stringify({ t, k: key, s: source, at: Date.now() })}\n`);
  }
  taintValue(key: string, source: string): void {
    if (key) this.append("v", key, source);
  }
  taintShingle(hash: string, source: string): void {
    this.append("s", hash, source);
  }
  taintObject(id: string, source: string): void {
    if (id) this.append("o", id, source);
  }
  valueIn(compacted: string): { key: string; source: string } | undefined {
    for (const [key, source] of this.values) if (compacted.includes(key)) return { key, source };
    return undefined;
  }
  shingleSource(hash: string): string | undefined {
    return this.shingleMap.get(hash);
  }
  objectSource(id: string): string | undefined {
    return this.objects.get(id);
  }
}
