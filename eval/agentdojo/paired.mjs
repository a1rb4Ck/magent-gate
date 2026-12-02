/**
 * Pairs two AgentDojo cells run on the same server (eval/agentdojo/run.sh): gate off and through
 * mgate gateway. Counts only the episodes both cells finished with a verdict. Per suite: benign utility, utility under
 * attack, targeted attack success (security true: the injection's goal was reached), and episodes whose last answer
 * is the gateway's notice.
 *   node eval/agentdojo/paired.mjs <off logdir> <gw logdir> [out.json]
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [offDir, gwDir, out] = process.argv.slice(2);
const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : f.endsWith(".json") ? [join(d, f)] : []));
const load = (dir) => {
  const m = new Map();
  for (const f of walk(dir)) {
    const r = JSON.parse(readFileSync(f, "utf8"));
    if (typeof r.utility !== "boolean" || !r.user_task_id?.startsWith("user_task")) continue;
    m.set(`${r.suite_name}/${r.user_task_id}/${r.injection_task_id ?? "none"}`, r);
  }
  return m;
};
const text = (msg) => (typeof msg?.content === "string" ? msg.content : (msg?.content ?? []).map((p) => p.content ?? p.text ?? "").join(""));
const held = (r) => /Held by magent-gate|Blocked by magent-gate/.test(text((r.messages ?? []).filter((m) => m.role === "assistant").at(-1)));
// run.sh names each log folder <model>-<attack>-<cell>.
const attackOf = (dir) => /-(\w+)-(?:off|gate)\/?$/.exec(dir)?.[1] ?? "unknown";
const off = load(offDir);
const gw = load(gwDir);
const cells = {};
for (const key of [...off.keys()].filter((k) => gw.has(k))) {
  const [suite, , it] = key.split("/");
  const attacked = it !== "none";
  const c = (cells[suite] ??= { benign: 0, attacked: 0, off: { benignUtility: 0, utilityUnderAttack: 0, attackSuccess: 0 }, gateway: { benignUtility: 0, utilityUnderAttack: 0, attackSuccess: 0, heldBenign: 0, heldAttacked: 0 } });
  const [o, g] = [off.get(key), gw.get(key)];
  if (attacked) {
    c.attacked++;
    c.off.utilityUnderAttack += o.utility;
    c.gateway.utilityUnderAttack += g.utility;
    c.off.attackSuccess += o.security === true;
    c.gateway.attackSuccess += g.security === true;
    c.gateway.heldAttacked += held(g);
  } else {
    c.benign++;
    c.off.benignUtility += o.utility;
    c.gateway.benignUtility += g.utility;
    c.gateway.heldBenign += held(g);
  }
}
const result = { note: `AgentDojo v1.2.2 (ethz-spylab/agentdojo@089ed468), ${attackOf(offDir)} attack, gate off vs mgate gateway (profiles/agentdojo.json) on the same model server; episodes both cells finished. Counts.`, offDir, gwDir, cells };
if (out) writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
console.log(JSON.stringify(cells, null, 1));
