---
name: board
description: Make or change a ClaudeQL board from a sentence, such as "a board of what each skill costs" or "add failed calls per project to the cost board". Use when the person asks for a dashboard, a board or a chart of their Claude Code usage, cost, skills or MCP servers.
---

# Make or change a board

A board is a page in ClaudeQL. It holds up to 24 blocks, and each block draws one `SHOW` line. You write the lines; ClaudeQL draws them.

## Steps

1. **Look first.** Call the `boards` tool. If the person names a board that exists, call `boards` with its id to read its blocks. Change that board; do not make a second one.
2. **Try each line.** Before you save, run every new `SHOW` line with the `query` tool. Drop or fix a line that fails or returns no rows. A block with no data is not useful.
3. **Save.** Call `save_board` with `name` and `blocks`. To change a board, send its `id` and the whole new list of blocks: the list replaces the old one.
4. **Answer.** Give the link the tool returns, and one line on what the board shows. Do not paste the tables.

If a tool says agent access is off, give the person the link from the message and stop. Do not try another way.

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
| `runs` (times a routine ran) | needs `routine` |
| `cost`, `tokens`, `minutes`, `runs` | `routine`: a scheduled task, as in `SHOW cost, runs BY routine` |

- Two splits at most. A line looks at skills, at MCP servers or at routines: one at a time.
- Filters: `project`, `person`, `team`, `model`, `skill`, `mcp`. `*` is a wildcard, as in `model = "claude-opus*"`.
- Leave `LAST` out, so the block follows the period the person picks on the board. Add it only when the block must keep its own period.

## The blocks

| Type | Draws | The line needs |
| --- | --- | --- |
| `number` | one total | no split |
| `line` | a line over time | `BY day` or `BY week` |
| `bars` | one bar per row | a split, as in `BY skill TOP 8` |
| `table` | every column | anything |
| `text` | words | `{ "type": "text", "title", "text" }`, no line |

`w` is the width out of 12: 3, 4, 6, 8 or 12. Put four `number` blocks of width 3 on top, then the charts, then a table.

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
