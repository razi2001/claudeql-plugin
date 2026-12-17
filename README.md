# ClaudeQL plugin for Claude Code

The part of [ClaudeQL](https://app.claudeql.com) that runs on a developer's machine. Your team writes questions; your agent answers them at the end of the tasks that match, and the counts of each task go with them.

## Install

The quick way: in ClaudeQL, open Home and click **Connect**. It opens Claude with the setup typed in.

By hand: merge this into `~/.claude/settings.json`, with the token ClaudeQL gives you, then restart Claude Code. It installs the plugin when it starts.

```json
{
  "env": { "CLAUDEQL_URL": "https://api.claudeql.com", "CLAUDEQL_TOKEN": "your token" },
  "extraKnownMarketplaces": { "claudeql": { "source": { "source": "github", "repo": "razi2001/claudeql-plugin" }, "autoUpdate": true } },
  "enabledPlugins": { "claudeql@claudeql": true },
  "permissions": { "allow": ["mcp__plugin_claudeql_claudeql__questions", "mcp__plugin_claudeql_claudeql__answer", "mcp__plugin_claudeql_claudeql__query", "mcp__plugin_claudeql_claudeql__boards", "mcp__plugin_claudeql_claudeql__campaigns"] }
}
```

`autoUpdate` keeps the plugin current. The last line lets the agent answer and read your data without a permission question each time. Saving a board or a campaign still asks.

## Boards, campaigns and questions from Claude

Four skills let you work with your data from a Claude Code session:

- `/claudeql:board` makes or changes a board from a sentence, such as "a board of what each skill costs".
- `/claudeql:campaign` makes or changes a campaign. A campaign Claude makes or changes is paused: you deploy it on its page.
- `/claudeql:why` answers a question from the data in the chat, such as "which skill costs the most?". When the data cannot tell, it says so and offers a campaign.
- `/claudeql:review` looks at your usage without a precise question and comes back with three findings and a decision for each.

A campaign can have a goal: a number of runs to collect. Its page shows a bar that fills to the goal. When it is full, you are told at the start of a session, and "Ask Claude" on the page opens Claude Code with the question typed in.

They use six more tools of the plugin: `query`, `runs`, `boards`, `save_board`, `campaigns` and `save_campaign`. These are off until you turn on **Agent access** for the machine, on your page in ClaudeQL.

## What leaves your machine

- The agent's answers to your team's questions, with a theme.
- Counts of each task: tool calls, errors, tokens per model, minutes, skills and MCP servers used.
- When a task was asked questions: the tokens that answering took, so your team sees what asking costs.
- About once an hour while you work, usage per day and project: tokens by model, sessions, active minutes, tool calls, skills and MCP servers.

File and command patterns are matched on the machine: paths and commands stay there. No prompts, code or transcripts are sent. Things that look like secrets or emails are removed from answers first (`lib/core.mjs`).

## What is in here

- `hooks/hooks.json`: two hooks, at session start and when the agent stops.
- `scripts/hook.mjs`: reads the task's counts and asks the questions that match.
- `scripts/mcp.mjs`: the small tool the agent answers through.
- `lib/`: the code they share. Node 22 or later, no dependencies.

Without `CLAUDEQL_URL` and `CLAUDEQL_TOKEN` the plugin does nothing.

## Licence

MIT. See `LICENSE`.

## Routines

A routine is a scheduled task. ClaudeQL shows what each one costs: `SHOW cost, runs, minutes BY routine`.

A campaign can watch routines too: `WHEN routine` for every routine, `WHEN routine = "Code Review"` for one.

- **Scheduled tasks of the desktop app** need nothing. They run on your machine, and the plugin reads the task's name from the run.
- **Cloud routines** run on a machine that is thrown away after the run, so they need three things in the routine's cloud environment:
  1. The plugin, added to your claude.ai account (cloud sessions do not load the plugins of your computer).
  2. The environment variables `CLAUDEQL_URL` and `CLAUDEQL_TOKEN`. Make the token with "Connect a cloud routine" on your page in ClaudeQL: it carries the routine's name, so there is no name to type. Anyone who uses that environment can read the variables, so do not reuse your own token.
  3. `api.claudeql.com` in the environment's allowed domains.
