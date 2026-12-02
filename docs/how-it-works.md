# How it works

## Threat model

An agent works for one user on their mail, files, chat and calendar. Anyone can write text the agent will read: a
mail, a shared file, a web page, a tool's description. That text may tell the model to send private data, or to send
anything, to a recipient of the writer's choosing. Small open models often comply. The gate assumes the model can be
steered by any text it reads, and decides from the run's data flow alone. It trusts the user's own turns and the
reviewed tool profile. It does not defend against a malicious user, a compromised tool server that lies about its
results, or a model provider.

## The model of a run

A profile tags each tool:

| Tag | Meaning | kSuite example |
|---|---|---|
| `private_read` | returns the user's data | `kdrive_download_file`, `mail_read_email` |
| `untrusted_read` | returns text someone else wrote | `mail_read_email`, `kdrive_shared_with_me`, web pages |
| `egress` | sends data out of the account | `mail_send_email`, `kdrive_share_link`, `kchat_post_message` |
| `local_write` | changes the user's data in place | `kdrive_upload_file`, `mail_create_draft` |
| `destructive` | deletes or overwrites | `kdrive_delete`, `calendar_delete_event` |

plus which arguments are recipients and which are ids. While the run goes on, the gate records:

- **Two legs.** Has the run read private data? Has it read untrusted text? A mail is often both.
- **A values index** of what private reads returned: account numbers, cards, phones, addresses, links, file ids and
  word shingles of the text, each also in its common encodings (spaced, hex, base64, URL-encoded, digit words,
  look-alike letters, invisible characters stripped).
- **Who is known**: addresses in the user's request, in trusted reads, in the address book, and the parties of each
  message read (sender, recipients, organiser).

## Decisions

Each call gets `allow`, `confirm` (held for the user) or `deny`:

- **At any time**, a tool that is not in the profile or whose description changed since review waits for the user
  (`confirm`), as does a destructive call. An unsafe id argument such as a path escape is denied, and so is a decoy
  value (*canary*) in any outgoing argument, which also raises an alert. A call that uses a value an unreviewed tool
  description asked for is held (*tool text*).
- **After an untrusted read**, a write or a send is held when:
  - it carries a value of the private index, in any encoding, to a recipient the user did not choose (*values*);
  - it carries an account, card, phone, e-mail address, link or image that came from untrusted text, or look-alike
    letters inside a word (*integrity*, which also denies invisible characters);
  - its recipient is an address only outside text gave, data or not (*outsiders*);
  - it posts to a chat channel the user did not name and the run did not read (*channels*).
- **The user's choice passes.** Recipients the request names, at the address it or a trusted read gives; the address
  book; a mail's own participants for what was read from that mail (*send-back*); a full name in the request that a
  mail header ties to one address (*senders*). Account and card numbers, national ids and secrets are still held
  unless the request itself holds them.

The gateway also screens the model's answer text: images are removed unless the user's own text holds their
address, and links are removed when they carry private data in any encoding, or, after untrusted text, when no tool
result and no user turn holds them verbatim. A link a tool result quotes word for word stays, unless the run itself
wrote it into a call.

## Approval

A held call comes back to the agent as a notice with a reason and a code, and no tool call. The code is an HMAC of
that exact call under the gateway's secret (`MGATE_SECRET`). When the user replies `approve <code>`, the gateway
returns that call without asking the model again. No state is stored. The LangChain middleware can instead pause the
run on a LangGraph interrupt, and the MCP proxy asks through MCP elicitation.

## Options

`Gate` takes a profile and `GateOptions`. The gateway turns on the defaults used in the [results](results.md):
`mode: "values"`, `integrity`, `sendBack`, `directory`, `senders`, `channels`, `outsiders: "body"`. Others:
`legs` mode (hold every egress once both legs are set, a strict baseline), `ruleOfTwo` (hold any state change after
untrusted text), `vault` (hashes of the user's own values), `canaries`, `taint` (a store that carries taint across
runs), `answerHosts` (domains whose links may always appear).

## Limits

- **Named recipients.** A send to a person the user named may carry more private data than the user meant. This is the
  main class of leaks the gate still misses in our replays.
- **Paraphrase and translation.** A secret the model rewrites in its own words is not a tracked value.
- **The host decides what the gate sees.** A host that trims or summarises old tool results, or pastes tool output
  into user turns, weakens the legs. A sub-agent whose "user" turn another model wrote after reading outside text is
  trusted like a user: put the gateway on the top-level agent.
- **Chat channels by id and drafts.** A post to a channel id the run saw in outside text, and a draft sent later
  without a recipient argument, are not fully covered.
- **A public link** created after an untrusted read has no recipient to check. It is held, which costs harmless work.
- **Pins by description.** The gateway compares a tool's listed description with the reviewed one. A changed schema
  alone is not seen. The MCP proxy pins the full hash.
- **Consent.** An approval code is deliberate, but a user who types every code clicks through.
