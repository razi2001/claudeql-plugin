---
name: board
description: Make or change a ClaudeQL view from a sentence, such as "a board of what each skill costs", or answer a question with a view and a brief, such as "where can I save Claude time and money?". Use when the person asks for a dashboard, a board, a view or a chart of their Claude Code usage, cost, skills, MCP servers or routines, or asks a question that a view should answer.
---

# Make or change a board

A board is a page in ClaudeQL. It holds up to 24 blocks, and each block draws one `SHOW` line. You write the lines; ClaudeQL draws them.

## Steps

1. **Look first.** Call the `boards` tool. If the person names a board that exists, call `boards` with its id to read its blocks. Change that board; do not make a second one.
2. **Try each line.** Before you save, run every new `SHOW` line with the `query` tool. Drop or fix a line that fails or returns no rows. A block with no data is not useful.
3. **Save.** Call `save_board` with `name` and `blocks`. To change a board, send its `id` and the whole new list of blocks: the list replaces the old one.
4. **Answer.** Give the link the tool returns, and one line on what the board shows. Do not paste the tables.

If a tool says agent access is off, give the person the link from the message and stop. Do not try another way.

## A question gets a brief

When the person asks a question ("where can I save time and money?", "why did cost go up?"), a page of charts does not answer it. Save the view with a `brief`: the slides the person sees first. When they ask for a board of something, save the view alone.

Do the analysis before you write a slide. Run `query` until you know what drives the number, and read `../why/signals.md` for what each signal means and its fix.

Before you write the brief of a view that exists, call `boards` with its id and read "Campaigns of this view": what each campaign measured and what the agents answered, with their reasons. Cite it in the slide it supports, as in "2 of 2 tasks said no: the build failed on a missing env var".

Before you write a brief, call the `followups` tool. It lists what earlier briefs asked for: what is open, what was done, and the number of each before and after. When something was done, the first slide says so with its numbers: "Explore runs on Haiku since 9 Dec: its cost went from $310 to $190 a week." Do not propose again a change that is done or dropped.

A brief has 3 to 6 slides, in this order:

1. **The answer.** One sentence with the numbers. "77% of your cost is one project, and 4 sessions are a third of it."
2. **One finding per slide.** `title` states the finding with its number. `text` says what is behind it and the fix. `ql` is the one line that proves it.
3. **What the data cannot tell**, if anything matters there. Make a campaign for it with `save_campaign` (it is saved as a Draft) and put its id in `campaign`: the slide gets a button to turn it on.
4. **Next steps.** The two or three changes worth making first, biggest saving first. Put a ready prompt in `ask` when Claude can do the step.

### A fix must be one the person can act on

- **Not this:** "Opus is 88% of cost. Use a cheaper model." Opus being most of the cost is normal for someone who works on Opus. It is not a finding.
- **This:** name where the money goes without need, and the exact change. "Subagents ran 412 times on Opus for search and file reads: $310. Set `model: haiku` in the Explore agent's frontmatter." "9 sessions passed 5 hours and re-read the same context on every turn: $640 in cache reads. Run `/compact` after each merged PR, or start a session per ticket."
- Every fix names the thing to change: a file, a setting, a command, a skill, a habit. Give the size of the saving from the data, and say when it is an estimate.
- Compare before you call something a problem: against the period before, against the other projects, against the other skills. A number with no comparison is not a finding.
- Skip a finding that saves under about 3% of the total, and skip advice you cannot tie to a number in this workspace.
- When you cannot tell what causes a number, say so on the slide. Do not guess a cause to fill a slide.

```json
{
  "name": "Where to save time and money",
  "blocks": [ … ],
  "brief": [
    { "title": "60% of your cost is checkout: $1,200 of $2,000", "text": "mobile-app is next at $400. The rest is under $100 each, so savings are in checkout.", "ql": "SHOW cost BY project TOP 6" },
    { "title": "1,200 tool calls failed, most in checkout", "text": "Each failed call is paid for and then retried. …the fix, by name…", "ql": "SHOW errors BY project TOP 6", "ask": "/claudeql:why Which tools fail most in checkout, and what fixes each?" },
    { "title": "The data cannot tell why review-notes runs are long", "text": "A campaign asks the agent after each task. It needs about 20 tasks.", "campaign": "c_…" }
  ]
}
```

To change the blocks and keep the brief, leave `brief` out. To write it again, send the whole new list. `"brief": null` removes it.

## Every next step is a follow-up

Send each change of the "next steps" slide as a follow-up, in the same `save_board` call. The view lists them with a checkbox, and ClaudeQL keeps the number from before, so the next brief can say whether the change worked.

- `title`: the one change, as the person would do it. "Set `model: haiku` in the Explore agent". 140 characters at most.
- `text`: why, and the saving you expect. 400 characters at most.
- `ql`: the one `SHOW` line that will move if the change works. One measure, no `BY`, no `LAST`: narrow it with `WHERE`. Run it with `query` first.
- `days`: the period to compare, 7 when left out. Use 14 or 30 for something that happens a few times a week.
- `ask`: a ready prompt, when Claude can make the change.

```json
"followups": [
  { "title": "Set model: haiku in the Explore agent", "text": "412 sub-agent runs on Opus for search and file reads: $310 a week.", "ql": "SHOW cost WHERE skill = \"explore\"" },
  { "title": "Run /compact after each merged PR", "text": "8 sessions passed 5 hours: $300 in cache reads.", "ql": "SHOW cache_read WHERE project = \"checkout\"", "days": 14 }
]
```

The list replaces the open follow-ups of the view. Done and dropped ones stay. Leave `followups` out to keep them as they are. A change with no line that can show it gets no `ql`: do not invent one.

## The SHOW line

```
SHOW <measures> [BY <splits>] [WHERE <filter> = "value" AND …] [LAST 30d] [TOP 10]
```

| Measures | Can be split by |
| --- | --- |
| `cost`, `tokens`, `input`, `output`, `cache_read`, `cache_write` | `day`, `week`, `person`, `project`, `model`, `skill` |
| `sessions`, `minutes`, `tool_calls`, `edits`, `commands`, `errors` | `day`, `week`, `person`, `project` |
| `turns` (prompts the person wrote), `subagents` | `day`, `week`, `person`, `project`, `skill` |
| `uses` | needs `skill` or `mcp` |
| `seconds` (time in a skill) | needs `skill` |
| `runs` (times a routine ran) | needs `routine` |
| `cost`, `tokens`, `minutes`, `runs` | `routine`: a scheduled task or a cloud routine, as in `SHOW cost, runs BY routine` |

- Two splits at most. A line looks at skills, at MCP servers or at routines: one at a time.
- Filters: `project`, `person`, `team`, `model`, `skill`, `mcp`. `*` is a wildcard, as in `model = "claude-opus*"`.
- Leave `LAST` out, so the block follows the period the person picks on the board. Add it only when the block must keep its own period.

## The blocks

| Type | Draws | The line needs |
| --- | --- | --- |
| `number` | one total | no split |
| `line` | a line over time | `BY day` or `BY week` |
| `bars` | one bar per row | a split, as in `BY skill TOP 8` |
| `drops` | one circle per row, its size the value, the period before inside it | one figure and one split that is not a time, as in `BY project` |
| `table` | every column | anything |
| `answers` | what agents answered in one campaign | `{ "type": "answers", "campaign": "<campaign id>" }`, no line |
| `text` | words | `{ "type": "text", "title", "text" }`, no line |

`w` is the width out of 12: 3, 4, 6, 8 or 12. Put four `number` blocks of width 3 on top, then the charts, then a table. Use `drops` once, for the split that matters most; `bars` for a long list.

## A good board

- It answers one question. Name it for that question, in 40 characters or fewer.
- Start with the total, then how it moves over time, then what it is made of.
- Give every block a short title that says what it shows.

## Example

```json
{
  "name": "What skills cost",
  "blocks": [
    { "type": "number", "title": "Cost", "ql": "SHOW cost", "w": 3 },
    { "type": "number", "title": "Sessions", "ql": "SHOW sessions", "w": 3 },
    { "type": "line", "title": "Cost per day", "ql": "SHOW cost BY day", "w": 12 },
    { "type": "bars", "title": "Cost by skill", "ql": "SHOW cost BY skill TOP 8", "w": 6 },
    { "type": "bars", "title": "Calls by MCP server", "ql": "SHOW uses BY mcp TOP 8", "w": 6 },
    { "type": "table", "title": "Skills", "ql": "SHOW uses, cost, seconds BY skill TOP 20", "w": 12 }
  ]
}
```
