# `lykos acp`: the Agent Client Protocol

`lykos acp` is an [Agent Client Protocol](https://agentclientprotocol.com) agent, protocol version 1, on stdio: one
JSON-RPC message per line. An editor or an orchestrator that speaks ACP starts it and drives Lykos sessions. Source:
`lykos/server/acp.ts`, `lykos/cli/acp.ts`.

```json
{ "agent_servers": { "Lykos": { "command": "lykos", "args": ["acp"] } } }
```

| Flag | Meaning |
| --- | --- |
| `--model PROVIDER/ID` | The model of new sessions. Default: the configured one |
| `--trust-workspace` | Trust each session's folder for that session. Without it an untrusted folder is refused, saying what to do |
| `--yes` | Approve without asking, as `lykos run --yes`. The only mode is then `full-access` |

It runs an engine server of its own ([engine-server.md](engine-server.md)), which ends when the client closes stdin. The
sessions are ordinary ones: same approvals, archive and ledger. An ACP session id is the ledger's session id, so
`lykos show <id>` and `lykos resume <id>` take it.

## Methods

| Method | What it does |
| --- | --- |
| `initialize` | Names the agent and what it can do. No sign-in methods: credentials are Lykos's own (`lykos login`) |
| `session/new` | Starts a session in `cwd` and answers once it has booted, with its modes, models and efforts |
| `session/load` | Opens a recorded session and replays its conversation before it answers |
| `session/list` | The resumable sessions of `cwd`, or of every project without one |
| `session/prompt` | Takes text, images, file links and embedded text files. Audio is refused. Ends with `end_turn` or `cancelled`. A turn the provider failed, or that a spend cap refused, is an error with its message. A prompt sent while a turn runs steers it and ends with it |
| `session/cancel` | Stops the turn and the tools it runs |
| `session/set_mode` | `manual`, `accept-edits`, `auto` or `full-access`: the project's permission mode, as `/permissions mode` sets it |
| `session/set_config_option` | `model` or `effort`, between turns |
| `session/close` | Ends the session. It stays in the archive |

## Updates

`agent_message_chunk`, `agent_thought_chunk`, `tool_call` and `tool_call_update` (a changed file as a `diff`),
`usage_update`, `available_commands_update`, and `user_message_chunk` in a replay. A slash command is a prompt; its
answer is the message. So is `!<command>`, which runs in the shell.

An approval is a `session/request_permission` with the change as a diff. A cancelled one is a denial. A question with
choices is asked the same way. ACP version 1 has no free-text question: the assumption the model stated stands.

The `mcpServers` a client sends with a session (stdio and HTTP) are connected for that session, beside those of
`mcp_servers:` ([cli-and-config.md](cli-and-config.md) §3.0). They are the person's own, so they need no stored trust,
and one goes over a configured server of the same name. Their values are used as sent: nothing is run or filled in,
except that a command or argument `~` or `~/...` is the home folder. An
SSE server is refused. Every call is still asked about.

## Limits

- The client's own file and terminal methods are not used: Lykos reads, writes and runs commands itself, under its gate.
