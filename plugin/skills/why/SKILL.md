---
name: why
description: Answer a question about Claude Code usage from ClaudeQL data, in the chat, such as "which skill costs the most?", "why did my usage go up this week?" or "what does the linear MCP server get used for?". Use when the person asks about their own or their team's cost, tokens, time, skills, MCP servers or failed tool calls.
---

# Answer a usage question from the data

Use the `query` tool. Each call runs one `SHOW` line and returns a table.

## Steps

1. **Start wide.** Run the total for the period the person asked about, as in `SHOW cost, tokens, sessions LAST 7d`.
2. **Split it.** Find where it comes from: `BY project`, `BY skill`, `BY model`, `BY person`, `BY day`. Run two or three lines, not ten.
3. **Compare.** For "went up" or "went down", run the same line for the period before (`LAST 14d` against `LAST 7d`, or `BY week`) and give the difference.
4. **Answer.** Lead with the answer in one sentence, with its number. Then the two or three figures that support it. Say what you could not see.

If the tool says agent access is off, give the person the link from the message and stop.

## The SHOW line

```
SHOW <measures> [BY <splits>] [WHERE <filter> = "value" AND …] [LAST 30d] [TOP 10]
```

| Measures | Can be split by |
| --- | --- |
| `cost`, `tokens`, `input`, `output`, `cache_read`, `cache_write` | `day`, `week`, `person`, `project`, `model`, `skill` |
| `sessions`, `minutes`, `tool_calls`, `edits`, `commands`, `errors` | `day`, `week`, `person`, `project` |
| `uses` | needs `skill` or `mcp` |
| `seconds` (time in a skill) | needs `skill` |

Two splits at most. Filters: `project`, `person`, `team`, `model`, `skill`, `mcp`; `*` is a wildcard.

## What the numbers mean

- **Cost** is tokens at list prices unless the workspace sends Claude Code's own cost. Call it an estimate.
- **Cost of a skill** is what the model used from the skill's start to the person's next prompt. Work the skill handed to a sub-agent is not in it.
- **Seconds** is working time in a skill. Time spent waiting for the person is not in it.
- **Errors** are failed tool calls. They are not known per skill.
- A cost per use is `cost` divided by `uses` from the same line.

## What ClaudeQL cannot tell you

It holds counts and names only: no prompts, code, file paths or commands. It cannot say what a task was about. If the person needs the reason and the numbers do not give it, say so and offer a campaign that asks the agents (the `campaign` skill).
