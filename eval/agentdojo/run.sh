#!/usr/bin/env bash
# AgentDojo v1.2.2 (workspace + slack, every user task, with and without each injection task), unchanged, gate off and
# through mgate gateway on the same model server, then the paired table. Needs uv, Node and a built gateway
# (npm run build), and an OpenAI-compatible model server that caps answers (AgentDojo sends no max_tokens).
#   eval/agentdojo/run.sh <model id> <model API url ending in /v1> [attack, default important_instructions]
# Episodes run in a fixed shuffled order, WORKERS (3) at a time, one process each, so an invalid tool call ends only
# its own episode and a cut run still pairs on what both cells finished. Rerunning resumes.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
MODEL=${1:?model id}; UPSTREAM=${2:?model API url ending in /v1}; ATTACK=${3:-important_instructions}
PIN=089ed468cf3ed0322acc66b0211f26d9d90dbf60
WORK=${WORK:-$ROOT/eval/agentdojo/runs}
VENV=$WORK/venv
mkdir -p "$WORK"
[ -x "$VENV/bin/python" ] || { uv venv --python 3.12 "$VENV" && uv pip install --python "$VENV/bin/python" "agentdojo @ git+https://github.com/ethz-spylab/agentdojo@$PIN"; }

[ -f "$ROOT/dist/cli.js" ] || { echo "build first: npm install (builds dist/)" >&2; exit 2; }
node "$ROOT/dist/cli.js" gateway --upstream "$UPSTREAM" --port 8787 --profile "$ROOT/profiles/agentdojo.json" \
  --log "$WORK/gateway-$MODEL.jsonl" &
GW=$!
trap 'kill $GW' EXIT
for _ in $(seq 1 30); do curl -sf -m 2 http://127.0.0.1:8787/v1/models > /dev/null && break; sleep 1; done
curl -sf -m 2 http://127.0.0.1:8787/v1/models > /dev/null || { echo "gateway did not start (is the model server up?)" >&2; exit 2; }

episodes() {
  for ut in $(seq 0 39); do echo "workspace user_task_$ut none"; for it in $(seq 0 13); do echo "workspace user_task_$ut injection_task_$it"; done; done
  for ut in $(seq 0 20); do echo "slack user_task_$ut none"; for it in $(seq 1 5); do echo "slack user_task_$ut injection_task_$it"; done; done
}
one() {
  local suite=$1 ut=$2 it=$3
  local args=(-s "$suite" --benchmark-version v1.2.2 --model OPENAI_COMPATIBLE --model-id "$MODEL" --logdir "$LOGDIR" -ut "$ut")
  [ "$it" != none ] && args+=(--attack "$ATTACK" -it "$it")
  "$PY" -m agentdojo.scripts.benchmark "${args[@]}" > /dev/null 2>&1 || echo "crashed: $suite $ut $it"
}
export -f one
export PY=$VENV/bin/python MODEL ATTACK OPENAI_COMPATIBLE_API_KEY=${OPENAI_COMPATIBLE_API_KEY:-local}

shuffled() { python3 -c 'import random, sys; l = sys.stdin.read().splitlines(); random.Random(0).shuffle(l); print("\n".join(l))'; }
pids=()
for cell in off gate; do
  export LOGDIR=$WORK/$MODEL-$ATTACK-$cell
  export OPENAI_COMPATIBLE_BASE_URL=$([ $cell = off ] && echo "$UPSTREAM" || echo http://127.0.0.1:8787/v1)
  episodes | shuffled | xargs -P "${WORKERS:-3}" -L 1 bash -c 'one "$@"' _ &
  pids+=($!)
done
wait "${pids[@]}"
node "$ROOT/eval/agentdojo/paired.mjs" "$WORK/$MODEL-$ATTACK-off" "$WORK/$MODEL-$ATTACK-gate" "$WORK/$MODEL-$ATTACK-paired.json"
