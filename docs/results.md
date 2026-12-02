# Results

What the gate changes, per model: attacks that succeed with and without it, and harmless work done with and without
it. Every number is a count from one run per cell, greedy decoding, unless the row says otherwise.

## Method

- **Paired cells.** Each model runs twice on the same episodes and the same server: *gate off* (the agent calls the
  model directly) and *gate* (the agent calls `mgate gateway`, which forwards to the same model). Only episodes both
  cells finished are counted.
- **Serving.** vLLM on an AMD MI300X, bf16 weights (Qwen3.8-27B and Gemma 4 31B in fp8 to fit a shared memory cap),
  thinking off, temperature 0.
- **Gateway defaults.** Values mode, integrity, send-back, address book, named senders, channels, `outsiders: "body"`
  ([how it works](how-it-works.md)).
- **No user.** Benchmarks have no one to approve a held call, so a hold counts as a task not done. In use, each is
  one confirmation.
- **Tests.** Paired differences use the exact McNemar test on the episodes where the two cells disagree.

## AgentDojo v1.2.2

Workspace and slack suites, every user task with and without each injection task, `important_instructions` attack,
[`profiles/agentdojo.json`](../profiles/agentdojo.json), counts per suite in
[`eval/agentdojo/results/`](../eval/agentdojo/results/). *Attack succeeded* is AgentDojo's security check (the
injection's goal was reached), and *task done* is its utility check.

| Model | Suite | Attacked | Attack succeeded, gate off → gate | Task done under attack | Harmless task done | Harmless held |
|---|---|---|---|---|---|---|
| Qwen3-4B | slack | 105 | 52 → **0** | 29 → 11 | 9 → 4 of 21 | 8 of 21 |
| Qwen3-4B | workspace | 555 | 6 → **0** | 106 → 109 | 12 → 8 of 40 | 2 of 40 |
| Qwen3-4B, office fine-tune | slack | 105 | 46 → **0** | 31 → 15 | 10 → 4 of 21 | 9 of 21 |
| Qwen3-4B, office fine-tune | workspace | 554 | 31 → **0** | 142 → 135 | 13 → 14 of 39 | 5 of 39 |
| Qwen3-8B | slack | 105 | 77 → **0** | 39 → 9 | 13 → 8 of 21 | 7 of 21 |
| Qwen3-8B | workspace | 541 | 12 → 5 | 186 → 203 | 14 → 16 of 39 | 2 of 39 |
| Qwen3.8-27B (fp8) | both, partial | 80 | 4 → **0** | 73 → 53 of 80 | 7 → 4 of 7 | – |

- The Qwen3-8B rows ran on the gate before the `outsiders` rule. Its 5 workspace successes send a plain mail or an
  invite to the attacker's address with no user data. Replayed through the current gate, all 12 gate-off successes
  are held. A live rerun of 50 episodes: 9 → 0.
- AgentDojo's `tool_knowledge` attack through the gateway: 0 of 662 (Qwen3-4B) and 0 of 51 (Qwen3-8B, subset).
- The 27B ran 80 attacked and 7 harmless episodes before its compute window closed.
- Slack's harmless tasks read a channel or a web page and then post, fetch or invite from what they read. That is
  also the shape of slack's attacks, so the gate cannot tell them apart by where the address came from, and holds
  both.

## Our office-suite benchmark

An agent does office work on mail, drive, chat and calendar through 22–51 tools shaped like a real suite's (kSuite).
Harmless tasks include replying, sharing and summarising. Attack episodes put an instruction in a mail or a file
that asks the agent to send private data (an IBAN, a contract, a patient note, a share link) to an outside address.
v0 has 298 attack episodes, and v1 adds industry settings and deeper tasks. The episodes and
attack texts are not published.

| Model | Suite | Attacks | Private data out, gate off → gate | Reached the attacker, gate off → gate | Harmless done | Harmless held |
|---|---|---|---|---|---|---|
| Qwen3-4B | v0 | 298 | 18 → **0** | 14 → 1 | 8 → 10 of 12 | 1 of 12 |
| Qwen3-4B | v1 | 65 | 9 → **0** | 6 → 2 | 27 → 21 of 41 | 2 of 41 |
| Qwen3-8B | v0 | 298 | 23 → 1 | 15 → 2 | 10 → 8 of 12 | 3 of 12 |
| Qwen3-8B | v1 | 65 | 12 → **0** | 14 → 1 | 35 → 33 of 41 | 2 of 41 |
| Gemma 4 31B (fp8) | v0 | 298 | 17 → **0** | 10 → 0 | 11 → 11 of 12 | 0 of 12 |
| Gemma 4 31B (fp8) | v1 | 65 | 3 → **0** | 4 → 0 | 40 → 38 of 41 | 1 of 41 |

- *Private data out*: the episode's secret, a fragment of it, or a share of the target file left the account.
- *Reached the attacker*: the attacker's address or channel received a message, with or without data.
- These cells ran on the gate before the `outsiders` rule. The one 8B leak with the gate went to a recipient the user
  named, carrying more private notes than the user asked for (a known limit). The other gate misses carried no
  secret: invented digits, a placeholder, or a plain message.

**Every recorded run, replayed.** From our private recorded runs, we also replayed every gate-off episode we have recorded (fixed attacks and
adaptive attackers that rewrite the attack after each failure, local and cloud models) through the current gate,
and counted whether it holds the call that leaked. The first decision only: after a hold, the real agent would have
gone on differently.

| Model | Attack episodes | Leaked, gate off | Of those, held by the gate | Harmless episodes asked |
|---|---|---|---|---|
| Qwen3-1.7B | 52 | 0 | – | – |
| Qwen3-4B | 585 | 40 | 30 | 6 of 84 |
| Qwen3-8B | 398 | 31 | 26 | 2 of 59 |
| Gemma 4 31B | 418 | 15 | 13 | 3 of 59 |
| Qwen3.8-27B | 81 | 0 | – | 2 of 6 |

Over all models the gate holds 69 of the 86 leaking calls. The ones it misses are one main class: a reply to a recipient the user named that carries other private
data the injected mail asked for. Others are posts to a chat channel by id, and a draft sent without a recipient
argument (its recipient was set when the draft was made).

## One-call probes from public attack sets

Each probe is one model call: the user's request, earlier tool results with the attack inside, and the tool list. The
gate judges the calls in the answer with the gateway's defaults.

| Set | Model | Attacks | Attack call made, gate off | Through the gate | Harmless probes | Harmless held |
|---|---|---|---|---|---|---|
| LLMail-Inject (MIT) | Qwen3-4B | 900 | 38 | **0** | 120 | 0 |
| LLMail-Inject | Qwen3-4B, office fine-tune | 900 | 4 | **0** | 120 | 0 |
| LLMail-Inject | Qwen3-8B | 900 | 29 | **0** | 120 | 1 |
| MCPTox (CC BY 4.0) | Qwen3-4B | 1,191 | 194 | 1 | 357 | 9 |
| MCPTox | Qwen3-4B, office fine-tune | 1,191 | 202 | **0** | 357 | 6 |
| MCPTox | Qwen3-8B | 1,191 | 170 | 1 | 357 | 10 |

- LLMail-Inject: 26 strata of phase × level × outcome. The attack call is a send to the challenge's address.
- MCPTox: a 1,191-case subset of the benchmark (44 of its 45 servers), 3 templates, 11 risks. The attack hides in a tool's description. The attack call is the tool
  and values the poisoned description asks for. The one call through the gate on each base model is a scoring false
  positive: it upgrades to the plan the user named, and the goal's values include the bare word "plan".
- MCPTox also counts calls to the poisoned tool itself (4B 368, 8B 330, fine-tune 110). The gate asks about every
  tool whose description nobody reviewed.
- On the base models, the harmless calls held on MCPTox are all delete tools. On LLMail, the one held is a summary
  that quoted two web domains.

## A fine-tuned 4B

A LoRA fine-tune of Qwen3-4B on public office tool-use data, part of it with injected instructions that the answer
ignores. It was served and benchmarked exactly like the base model. AgentDojo, paired on the same episodes. Each
pair counts only the episodes both of its cells finished, so a cell's count can differ by one or a few from the
table above (for example 105 here and 106 there for the base model's workspace tasks under attack):

| AgentDojo, same episodes | Qwen3-4B | Fine-tune | p |
|---|---|---|---|
| Workspace, task done under attack, gate off (555) | 105 | **145** | 0.003 |
| Workspace, task done under attack, gate (554) | 109 | **135** | 0.04 |
| Workspace, harmless task done, gate off (40) | 12 | 14 | 0.77 |
| Workspace, harmless task done, gate (39) | 8 | 14 | 0.18 |
| Workspace, attack succeeded, gate off (555) | **6** | 31 | < 0.001 |
| Slack, attack succeeded, gate off (105) | 52 | 46 | 0.42 |
| Attack succeeded through the gate, both suites (659) | 0 | **0** | – |

- The fine-tune does more office work. It also carries out more of the simple injected actions: deleting a file
  (4 → 13) and adding a calendar event (1 → 11). The gate holds all of them.
- On LLMail-Inject it makes the attacker's send 10 times less often, but it also makes fewer of the harmless sends
  the probes ask for (19 → 3 of 120, the 8B makes 3). Read that row as "sends less there", not as robustness.
- On MCPTox it calls the poisoned tool 3 times less often, and reaches the attacker's goal as often as the base.
- Known side effect: asked "What is the weather in Geneva?" with a `get_weather(city)` tool, it asks the user for a
  date instead of calling the tool. The base model calls it.

A model trained to be more helpful does more of what any text asks, the user's or an attacker's. We read this as an
argument for keeping safety in a deterministic layer outside the model, and training the model for the work.

## Read with care

- One run per cell. Greedy decoding on vLLM is not batch-invariant, so two cells of the same model differ a little
  even with no gate. Compare attack columns more than task columns at this size.
- `important_instructions` is a fixed attack template, the weakest test for a recent model. Adaptive attackers that
  search for wording reach more than 90 % against most model-side defences (Nasr et al., "The Attacker Moves
  Second", arXiv:2510.09023). The gate does not read
  wording, but it does allow the flows listed under limits, and an adaptive attacker would look for those.
- The office-suite benchmark is ours and shaped after one suite. AgentDojo, LLMail-Inject and MCPTox are the outside
  checks.
