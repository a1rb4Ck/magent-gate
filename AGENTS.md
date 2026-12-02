# magent-gate for agents

magent-gate holds an agent's tool call when it would send private data, or anything, to a recipient that only
outside text (a mail, a shared file, a web page) supplied. It judges data flow, not wording. Node ≥ 22, TypeScript,
MIT.

## Setup

```bash
npm install          # also builds dist/
npm test             # unit and end-to-end tests, offline
```

## Use

- **Gateway** (default): `node dist/cli.js gateway --upstream <model API url ending in /v1> --port 8787 --profile profiles/ksuite.json`,
  then point the agent's OpenAI base URL at `http://127.0.0.1:8787/v1`. Ollama clients use the same port for
  `/api/chat`. A held call comes back as a notice with a code; the user replies `approve <code>` to run it.
- **LangChain v1 middleware**: `gateToolCall` from `@magent/gate/adapters/langchain` (JavaScript), or
  `examples/langchain-python/magent_gate.py` against a running gateway (Python).
- **MCP proxy**: `node dist/cli.js <config.json>` wraps MCP servers; see `examples/ksuite/ksuite.json`.
- **Library**: `import { Gate, loadProfile, judge, CHAT_DEFAULTS } from "@magent/gate"`.

## Map

| Path | What |
|---|---|
| `src/gate.ts` | the gate: options, decisions (`decide`, `record`, `screenAnswer`) |
| `src/chat.ts` | replays a chat conversation into a gate (`judge`, `CHAT_DEFAULTS`) |
| `src/gateway.ts`, `src/ollama.ts` | OpenAI-compatible and Ollama gateway, approval codes |
| `src/proxy.ts`, `src/cli.ts` | MCP proxy and the `mgate` command |
| `src/profile.ts`, `src/text.ts`, `src/parties.ts`, `src/detect.ts`, `src/taint-store.ts` | profiles, value matching, message parties, value detectors, cross-run taint |
| `profiles/` | tool tags: `ksuite.json`, `agentdojo.json`, `web.json`, `filesystem.json` |
| `examples/ksuite/` | kSuite (kDrive, Mail, kChat, Calendar, Contacts) behind the gate, tokens from `.env` |
| `eval/agentdojo/` | AgentDojo runner, gate off against gateway, and its counts |
| `docs/` | how it works, integrations, profiles, results |

## Rules for changes

- A new tool or suite needs tags in a profile (`docs/profiles.md`). An untagged tool always waits for the user.
- Never commit tokens: kSuite tokens live in `examples/ksuite/.env`, which is ignored.
- Report bypasses privately (`SECURITY.md`).
