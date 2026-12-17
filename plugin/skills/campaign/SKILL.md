---
name: campaign
description: Make or change a ClaudeQL campaign from a sentence, such as "ask agents why the deploy skill fails" or "measure tokens on tasks that touch migrations". Use when the person wants to collect data from their agents, ask agents a question after tasks, or watch a skill or an MCP server.
---

# Make or change a campaign

A campaign is a set of data to collect from agent runs. It holds up to 12 items. An item is a question the agent answers when it stops, or a measure counted on every run that matches.

A campaign collects from the runs after a person deploys it. It never reaches runs that already happened, so it cannot explain a past day or week. If the person asks about the past, say this before you make anything.

## Steps

1. **Look first.** Call the `campaigns` tool. It lists every campaign with its items and the metrics a measure can count. If a campaign already covers the subject, change it; do not make a second one.
2. **Write the items.** Keep them few: two or three measures and one or two questions cover most subjects.
3. **Set a goal.** The goal is how many runs to collect before the data is worth reading. Ask the person, and propose a number: 20 for one skill or server, 50 for a project or team. A skill used twice a week needs a smaller goal or a longer wait: say how long the goal will take at the current rate, from `SHOW uses BY skill` or `SHOW sessions BY project`. With questions, the goal counts only the runs where a question was asked, so set it to the number of answers wanted.
4. **Save.** Call `save_campaign` with `name`, `goal` and `items`. To change a campaign, send its `id` and the whole new list. Send each item you keep with its `id`, or its data is lost.
5. **Answer.** A new campaign starts paused, and changing the items of a deployed campaign pauses it. Give the link and say that a person deploys it there. You cannot deploy a campaign. Say what happens next: the page shows a bar that fills to the goal, the person is told at the start of a session when it is full, and "Ask Claude" on the page brings the results back to a session.

If a tool says agent access is off, give the person the link from the message and stop.

## A question

One `ASK` line:

```
ASK yes/no "Did the tests pass on the first run?" WHEN command ~ "npm test" EVERY 3 TASKS
ASK text "What was missing from the skill?" WHEN skill = "deploy" AND errors >= 1 COOLDOWN 1d
```

- `yes/no` gives a rate, and each answer comes back with a one-line reason. `text` gives themes.
- Prefer `yes/no` when the person needs a rate and the why. Word it so the reason is the interesting part: "Did the tests pass on the first run?", not "Were there tests?". Ask `text` when no yes or no fits.
- A question is 160 characters at most. Ask about one thing.
- Add `"good": "no"` to an item when "no" is the good answer. Add `"problems": true` to a text question whose answers are blockers.

## A measure

`{ "metric": "tokens", "when": "skill = \"deploy\"" }`. Leave `when` out to count every task. The metrics are in the result of the `campaigns` tool.

## WHEN

Every condition must match.

| Condition | Means |
| --- | --- |
| `edits >= 1`, `commands >= 1`, `tool_calls >= 10` | how much the task did |
| `errors >= 1`, `retries >= 3` | failed tool calls; the same command run again |
| `tokens >= 2M`, `minutes >= 15` | size of the task |
| `files ~ "migrations/**, *.sql"` | an edited file matches |
| `command ~ "npm test"` | a command run matches |
| `skill` or `skill = "deploy"` | a skill was used |
| `mcp` or `mcp = "linear"` | an MCP server was called |
| `routine` or `routine = "Code Review"` | the task is a run of a routine (a scheduled task) |
| `interrupted` | the person stopped or refused the agent |

Add `IN SESSION` to count the whole session and not one turn. A session can last days and hold unrelated work, so a session question about one skill also fires on a later task that did not use the skill, with the figures of the whole session. To learn what one skill costs, leave `IN SESSION` out: the task that used the skill is the run.

## Pace

Questions cost the agent a turn, so pace them: `EVERY 3 TASKS`, `CHANCE 25%`, `COOLDOWN 4h` or `1d`. A question on every task is rarely needed.

## Example

```json
{
  "name": "deploy skill",
  "goal": 20,
  "items": [
    { "metric": "tokens", "when": "skill = \"deploy\"" },
    { "metric": "errors", "when": "skill = \"deploy\"" },
    { "ql": "ASK text \"What was missing from the deploy skill?\" WHEN skill = \"deploy\" AND errors >= 1", "problems": true }
  ]
}
```
