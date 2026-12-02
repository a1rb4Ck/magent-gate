# Profiles

A profile tells the gate what each tool does. It is the only suite-specific part.

```json
{
  "name": "ksuite",
  "tools": {
    "mail_read_email": {
      "tags": ["private_read", "untrusted_read"],
      "idFields": ["uid", "msg_id", "id"]
    },
    "mail_send_email": {
      "tags": ["egress"],
      "recipientArgs": ["to", "cc", "bcc", "in_reply_to"],
      "sha256": "e304fa…",
      "description": "Send an email"
    }
  }
}
```

| Field | Meaning |
|---|---|
| `tags` | `private_read`, `untrusted_read`, `egress`, `local_write`, `destructive` (several allowed) |
| `recipientArgs` | arguments that say where data goes: addresses, channel, the thread a reply joins |
| `idArgs` | arguments that hold object ids, besides those named `*_id`, `*_uuid`, `uid`; an unsafe one (path escape) is denied |
| `idFields` | fields of a private read's result whose values are ids of private objects |
| `sendsObject` | the argument that names a private object an egress sends by reference (a file to share) |
| `egressIfArg` | the call is egress only when this argument is set (an event with attendees sends invitations) |
| `directory` | the tool reads the user's address book |
| `othersWrote` | the objects this tool lists were written by other people (files shared with the user) |
| `createsDraft`, `updatesDraft`, `sendsDraft` | draft handling: a sent draft is judged with the arguments it was saved with |
| `sha256`, `description` | the tool as reviewed; a tool whose hash or description changed is held |

A tool the profile does not list waits for the user. When in doubt, tag a read both `private_read` and
`untrusted_read`: an inbox or a shared folder is both. Several profiles merge on the command line:
`--profile profiles/ksuite.json,profiles/web.json`.

**kSuite.** `npm run vendor` fetches Infomaniak's MCP servers' source at pinned commits. `npm run test:vendor` then
checks that the profile tags exactly the tools they register, each pinned as they list it.
`node --import tsx scripts/pin-tools.ts` writes each tool's hash and description into the profile: read what changed
before you keep it.
