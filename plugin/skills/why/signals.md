# Signals: what the numbers point to, and the fix

Use this table after you have the numbers. Each row is a signal you can see with `SHOW`, its likely cause, and the fix to propose. A row is a lead, not a proof: say "this points to", and name the check that would confirm it.

Sources are Claude Code's own docs unless a row says "community", which means one author's data.

## Contents

- Cache and long sessions
- Models and effort
- Skills
- MCP servers
- Work pattern
- Sub-agents and background work
- Reference figures
- Tools the person can run themselves

## Cache and long sessions

| Signal | Likely cause | Fix to propose |
| --- | --- | --- |
| `cache_read` is most of the tokens, and `minutes` per session is high | The whole history is sent again on every request and every tool round | `/clear` between unrelated tasks; `/compact` at a task break |
| `cache_write` stays high day after day | Something at the start of the context keeps changing | Run `/usage` and read its prompt cache line, which names the cause |
| `cache_write` is high on days with few `sessions` but many `minutes` | The cache ran out during pauses: 5 minutes on an API key, 1 hour for the main conversation on a subscription | Compact before a break, or set the cache lifetime to 1 hour |
| Two or more models on one project and day, with high `cache_write` | Each model has its own cache; a skill that sets a model counts as a switch | Pick the model at the start of a session; give other-model work to a sub-agent |
| `input` per session is high from the first day of a project | A large `CLAUDE.md` or memory index loads into every session | Keep each `CLAUDE.md` under 200 lines; move procedures into skills |
| The `context` tool shows the start of the context above 100k tokens, with many requests per session | Every request reads the whole start again: its cost grows with the requests, not the work | Cut the largest parts it lists first; each 10k tokens cut saves 10k times every request |
| The `context` tool lists many skills that `never ran` | Each skill's name and description is in every session | Remove the skills nobody runs, or shorten their descriptions to one line |

## Models and effort

| Signal | Likely cause | Fix to propose |
| --- | --- | --- |
| The largest model carries most of the `cost` on a project with few `edits` | Light, well-scoped work on the most expensive model | A smaller model for that project; a small model for simple sub-agents |
| `output` is high where `edits` and `commands` are low | Thinking is billed as output | A lower effort level for that kind of work |

## Skills

| Signal | Likely cause | Fix to propose |
| --- | --- | --- |
| A skill's `cost` divided by `uses` is far above the others | Its body stays in context every turn, or it runs long | Shorten the body, move detail to reference files, or run it in a forked context |
| A skill's `seconds` per use is high but its cost per use is not | It waits on slow commands, not on the model | Look at the commands it runs, not at its text |
| A skill has many `uses` and each is cheap, but the total is large | It is called more often than needed | Check what calls it; tighten its description so it triggers less |
| A skill has a high cost and no campaign watches it | Nobody knows why | A campaign on that skill, with a goal |

Skill text limits from the docs: a description of at most 1,024 characters that says what the skill does and when to use it; a body under 500 lines; reference files one level deep. After a compaction only the first 5,000 tokens of a skill are kept, so its key rules go at the top.

## MCP servers

| Signal | Likely cause | Fix to propose |
| --- | --- | --- |
| A server has few `uses` in the period | Its tool list still loads into context | Turn it off in `/mcp` for the projects that do not use it |
| The `context` tool lists a server as `unused` or `rare` | Its tools, deferred names and instructions are read again at every request of every session | Turn it off where nobody calls it, or enable it only in the projects that do, in that project's `.claude/settings.json` |
| A server has very many `uses` on one project | Large or repeated results | Filter or page results in the server; a result warns at 10,000 tokens and is cut at 25,000 by default |
| Many servers are connected | Tool definitions take space before any work | Keep tool search on, so definitions load when needed |

ClaudeQL knows the calls to a server, not their cost. Say so when you use these rows.

## Work pattern

| Signal | Likely cause | Fix to propose |
| --- | --- | --- |
| Many `tool_calls` and few `edits` on a project | Vague requests cause broad scanning | Specific prompts; plan mode; a code-intelligence plugin |
| Many `commands` per session | Large command output fills the context | A hook that trims output, or a sub-agent for the noisy step |
| `errors` are high on a project | Failed tool calls, often the same call tried again | A campaign that asks which call failed and why. Community data, no official figure |
| `minutes` per session keeps growing week over week | Sessions are not cleared | The cache rows above |

## Sub-agents and background work

A sub-agent's work is not in a skill's cost in ClaudeQL. If a skill hands work to sub-agents, its real cost is higher than the figure. Each sub-agent sends its own requests with its own cache; a cheaper model and short returned summaries cut that. Scheduled loops and background check-ins send the full context each time, so cost on days with almost no `minutes` points to them.

## Reference figures

- Cache writes cost 1.25 times base input for a 5-minute cache and 2 times for a 1-hour cache. Cache reads cost about 0.1 times.
- Anthropic's own average is about $13 per developer per active day, and under $30 for 90% of users. Use it to say whether a person is high or normal.
- Community, one author, 66 sessions: about 60% of spend was cache read, 25% cache write, 15% output, and a few long sessions made most of the bill.
- Community, one author: compact after about 20 turns.

## Tools the person can run themselves

ClaudeQL cannot see inside a session. For that, point to Claude Code's own commands: `/usage` (share per skill, sub-agent, plugin and MCP server, with the cache line), `/context` (what fills the context now), `/doctor` and `/skill-doctor`. For local history across sessions, `ccusage` (MIT) reads the transcripts on the machine.
