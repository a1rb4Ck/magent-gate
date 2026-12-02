# Integrations

Put the gate where the agent talks to its model, not where it talks to its tools. The model API carries the user's
turns, every tool result and every tool call, so the gate there knows what the user asked. The MCP proxy does not, and
asks more often: replaying our private recorded office runs, the gateway held 27 of 143 harmless answers and the MCP
proxy 85, for the same 31 of 33 harmful calls held.

| Way | Code in the agent | Sees the request | Asks the user | Covers |
|---|---|---|---|---|
| 1. Gateway (`mgate gateway`) | none: change the model's base URL | yes, the user's turns | typed code in the chat | any agent on an OpenAI-compatible chat API or Ollama's `/api/chat` |
| 2. LangChain v1 middleware | one line in `createAgent` / `create_agent` | yes, the agent state | a LangGraph interrupt, or a callback | LangChain and LangGraph agents, JavaScript and Python |
| 3. MCP proxy (`mgate <config>`) | swap the MCP server command | no | MCP elicitation | any MCP client |

Pick 1 by default. Pick 2 for a LangChain agent whose user approves in the app. Keep 3 for an MCP client whose model
API the gate cannot sit on.

## 1. The gateway

```bash
npm install && npm run build
node dist/cli.js gateway --upstream http://127.0.0.1:8080/v1 --port 8787 --profile profiles/ksuite.json --log audit.jsonl
```

Give the agent `http://127.0.0.1:8787/v1` as its OpenAI base URL. Its API key passes through to the provider, or set
`MGATE_UPSTREAM_KEY`. Upstreams: llama-server, Ollama, vLLM, LM Studio, and hosted OpenAI-compatible APIs. Several
profiles merge: `--profile profiles/ksuite.json,profiles/web.json`.

On each model call the gateway:

1. forwards the conversation, with untrusted tool results wrapped in data markers;
2. replays the messages into a fresh gate: the user's turns are the request, each tool result is recorded, and a
   listed tool whose description differs from the reviewed one is marked changed;
3. judges each tool call in the answer. If one is held or denied, the answer becomes a notice with the reason and an
   approval code, and no tool call;
4. on `approve <code>`, returns that exact call without a model call. The code is an HMAC under `MGATE_SECRET`, so no
   state is kept;
5. screens the answer text for images and links that would carry data out ([how it works](how-it-works.md)).

Ollama's `POST /api/chat` goes through the same steps. Its tool results carry no call id, so each is paired with a
call of the turn before by tool name. Other `/api/` routes pass through. Open WebUI and desktop clients only change
their Ollama URL.

Two routes serve adapters without a model call: `POST /v1/gate/decide {messages, tool_calls, tools?}` returns the
decisions, and `POST /v1/gate/answer {messages, content, tools?}` the screened answer. A `stream: true` request gets a
stream, but the upstream call is not streamed, because a tool call must be whole to be judged.

## 2. LangChain v1 middleware

JavaScript, in process:

```ts
import { createAgent, createMiddleware, ToolMessage } from "langchain";
import { loadProfile } from "@magent/gate";
import { gateToolCall } from "@magent/gate/adapters/langchain";

const profile = loadProfile("node_modules/@magent/gate/profiles/ksuite.json");
const gate = createMiddleware({ name: "MagentGate", wrapToolCall: gateToolCall({ profile, ToolMessage }) });
const agent = createAgent({ model, tools, middleware: [gate] });
```

Python, a standard-library client of the gateway's `/gate/decide` (`examples/langchain-python/magent_gate.py`):

```python
from langchain.agents import create_agent
from langgraph.types import interrupt
from magent_gate import MagentGate

gate = MagentGate("http://127.0.0.1:8787/v1",
                  ask=lambda d, call: interrupt({"magent_gate": d["reason"], "tool": call["name"], "args": call["args"]}))
agent = create_agent(model, tools, middleware=[gate], checkpointer=checkpointer)
```

A held call is not run: the model gets an error tool message that says why. With `ask`, the run pauses on a LangGraph
interrupt and resumes with `Command(resume=True)` to run the call. A denied call is never asked. Tool names with the
MCP adapters' server prefix (`mail_mail_send_email`) are resolved.

## 3. The MCP proxy

```bash
node dist/cli.js examples/ksuite/ksuite.json
```

The config lists the MCP servers to wrap, the profile and the audit log. Point the MCP client at `mgate` instead of
each server. The proxy pins each tool's full hash at `tools/list` and holds a changed tool. It cannot see the request
or the model's text, so it asks more often and cannot screen answers.

## Office suites and other tools

- **Infomaniak kSuite**: `profiles/ksuite.json` and [`examples/ksuite/`](../examples/ksuite/). The tags are checked
  against the MCP servers' source (`npm run vendor && npm run test:vendor`).
- **Files**: the reference filesystem MCP server with `profiles/filesystem.json`, merged with the profile of the
  tools that send. A file read there is private and untrusted, since colleagues write into shared folders.
- **Web**: `profiles/web.json` (fetch, Brave Search, Playwright). A page is untrusted text, and a URL, a query or typed
  text can carry data out.
- **Other suites** need a tag profile ([profiles](profiles.md)). The rest of the gate is suite-independent.
