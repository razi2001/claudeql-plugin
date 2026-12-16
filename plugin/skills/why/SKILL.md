---
name: why
description: Answer a question about Claude Code usage from ClaudeQL data, in the chat, such as "which skill costs the most?", "why did my usage go up this week?", "what does the linear MCP server get used for?" or "what did the deploy campaign find?". Use when the person asks about their own or their team's cost, tokens, time, skills, MCP servers or failed tool calls, or about the results of a campaign.
---

# Answer a usage question from the data

Three rules come first.

1. **Say only what the data shows.** If the numbers do not answer the question, say "the data cannot tell us this yet". Do not guess a cause and do not rank causes by judgement.
2. **When the data cannot tell, offer a campaign.** Do not offer an unrelated fix. Follow "When the data cannot tell" below.
3. **End with the next thing to look at.** One finding the person did not ask for, or one decision they can take.

## Steps

1. **Start wide.** Run the total for the period the person asked about with the `query` tool, as in `SHOW cost, tokens, sessions LAST 7d`.
2. **Split it.** Find where it comes from: `BY project`, `BY skill`, `BY model`, `BY person`, `BY day`, `BY routine` (scheduled tasks: `SHOW cost, runs, minutes BY routine`). Split tokens by kind with `SHOW input, output, cache_read, cache_write`. Run three or four lines, not ten.
3. **Compare.** For "went up" or "went down", run the same line for the period before (`BY week`, or `LAST 14d` against `LAST 7d`) and give the difference.
4. **Check the campaigns.** Call the `campaigns` tool. If a campaign watches the skill, server or project in the question, call `campaigns` with its id and use what it collected.
5. **Match the signals.** Read `signals.md`, next to this file. It maps what the numbers show to a likely cause and a fix.
6. **Answer.** Lead with the answer in one sentence, with its number. Then the two or three figures that support it. Then the fix, if a signal matched. Then what the data cannot tell, and the offer below.

If a tool says agent access is off, give the person the link from the message and stop.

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

- **Cost** is tokens at list prices unless the workspace sends Claude Code's own cost. Call it an estimate. It is one total: there is no cost per kind of token.
- **Cost of a skill** is what the model used from the skill's start to the person's next prompt. Work the skill handed to a sub-agent is not in it.
- **Seconds** is working time in a skill. Time spent waiting for the person is not in it.
- **Errors** are failed tool calls. They are not known per skill.
- A cost per use is `cost` divided by `uses` from the same line.

## When the data cannot tell

ClaudeQL holds counts and names only: no prompts, code, file paths or commands. It cannot say what a task was about, what filled the context, or why a use was large.

Say it in these words, or close to them: **"For now the data cannot tell us this."** Then:

1. **Offer a campaign.** Say what it would count and what it would ask the agents, in one sentence each.
2. **Ask how many runs to collect.** Propose a number and let the person change it: 20 runs for one skill or server, 50 for a whole project or team. This is the campaign's goal.
3. **On a yes, make it** with the `campaign` skill and that goal.
4. **Say what happens next.** The campaign starts paused and a person deploys it on its page. That page shows a bar that fills as runs arrive. When the bar is full, the person is told at the start of a session, and the page has an "Ask Claude" button that brings the question back here with the data.

A campaign collects from the runs after it is deployed. It never reaches runs that already happened.

- **The question is about a past period.** Say that a campaign will not explain it. The only record of past work is the Claude Code transcripts on the person's own machine: offer to read those, if you can read files here. Offer the campaign for the same question about later runs.
- **Do not replace the answer with a chore.** If the question was "why is this expensive" and the data cannot tell, the offer is the campaign. Do not offer to edit the person's files as the next step.

## Reading a campaign's results

Call `campaigns` with the campaign's id.

- If it is below its goal, say how many runs it has and how many it needs, give the early figures as early, and stop there.
- If it has reached its goal, give the finding: the median and the top 10% of each measure, the rate of each yes/no question, the themes of each text question with their counts, and two or three answers quoted as written.
- Then give one decision: what to change in the skill, the server or the way of working. Name the file or the setting when the answers point to one.
- Offer to keep the campaign running to see whether the change worked. The figures include the period before, so a second read shows the difference.
