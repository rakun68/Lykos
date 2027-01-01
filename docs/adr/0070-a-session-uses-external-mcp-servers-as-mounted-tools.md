# A session uses external MCP servers as mounted tools

Decided on 2027-01-01. Until then Lykos was an MCP server and not an MCP client: a session could not use a tool that
only an MCP server offers ([issue 120](https://github.com/rakun68/Lykos/issues/120)).

## The decision

**1. Servers are declared in `config.yaml`, under `mcp_servers:`.** An entry has the shape other MCP clients use, so it
can be pasted. There is no second file and no import of other programs' files: one setting has one place, and `/mcp`
names it.

**2. Their tools are mounted, never resident.** Resident tools ride every request; mounted ones are reached through
`tool_search` and `tool_call`. A server connects late, fails, or changes its tools while a session
runs. Declared tools would change the request each time and lose the cached prefix. The head holds one line for each
enabled server, from the config alone.

**3. The engine's MCP extension does the protocol, and the hub owns it.** Transports, reconnecting, OAuth and results
come from the engine. Lykos hands it a small object of its own in place of an engine session, so one set of connections
serves a session and all its subagents, and a tool never reaches the engine without Lykos's gate around it.

**4. Every call is asked about, by exact name.** What a server says of its own tools ("read only") is its claim, so it
does not lower the risk. "Always" remembers one tool, never a whole server.

**5. Only a stored trust decision starts a project's servers.** This holds in every session, interactive ones too.
`--trust-workspace` passes the trust gate for one run and does not trust the project's own programs, as for `lsp`.

## What it rules out

- A session under `containment: required` still runs its stdio servers on the host. Containment is for the session's
  commands.
- An SSE server is refused, from a config or from an ACP client. The stdio and HTTP servers an ACP client passes with
  `session/new` are connected for that session, with no stored trust: they are the person's own.
- A read-only session starts no server.
