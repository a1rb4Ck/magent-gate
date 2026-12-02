# kSuite behind the gate

Optional. Runs Infomaniak's kSuite MCP servers (kDrive, Mail, kChat, Calendar, Contacts) behind magent-gate with
[`profiles/ksuite.json`](../../profiles/ksuite.json), whose tags are checked against the servers' source.
magent-gate is not affiliated with Infomaniak.

1. Create API tokens in your Infomaniak account with the scopes each server's README lists, and put them in
   `examples/ksuite/.env` (never committed):

   ```bash
   KDRIVE_TOKEN=...
   KDRIVE_ID=...
   MAIL_TOKEN=...
   KSUITE_SERVERS=kdrive,mail     # only the servers you use
   ```

2. Pick how your agent reaches the gate:

   - **An MCP client** (Claude Desktop, Cursor, LM Studio, ...): `./mgate-ksuite.sh mcp-json` prints the entry to
     add to the client's MCP config, in place of the separate kSuite servers. The client then sees the same tools,
     and every call goes through the gate.
   - **An agent you run on an open model**: keep the kSuite servers in your agent as they are, and put the gateway in
     front of the model: `./mgate-ksuite.sh gateway http://127.0.0.1:8080/v1`, then use `http://127.0.0.1:8787/v1`
     as the agent's OpenAI base URL. This is the stronger setup: the gateway sees what you asked
     ([integrations](../../docs/integrations.md)).

Held calls are logged in `examples/ksuite/ksuite-audit.jsonl`.
