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
  "permissions": { "allow": ["mcp__plugin_claudeql_claudeql__questions", "mcp__plugin_claudeql_claudeql__answer"] }
}
```

`autoUpdate` keeps the plugin current. The last line lets the agent answer without a permission question each time.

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
