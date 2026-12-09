# ClaudeQL plugin for Claude Code

The part of [ClaudeQL](https://app.claudeql.com) that runs on a developer's machine. Your team writes questions; your agent answers them at the end of the tasks that match, and the counts of each task go with them.

## Install

The quick way: in ClaudeQL, open Home and click **Connect**. It opens Claude with the setup typed in.

By hand:

1. In `~/.claude/settings.json`, add the two keys ClaudeQL gives you:

   ```json
   { "env": { "CLAUDEQL_URL": "https://api.claudeql.com", "CLAUDEQL_TOKEN": "your token" } }
   ```

2. Add the plugin, then restart Claude Code:

   ```sh
   claude plugin marketplace add razi2001/claudeql-plugin
   claude plugin install claudeql@claudeql
   ```

## What leaves your machine

- The agent's answers to your team's questions, with a theme.
- Counts of each task: tool calls, errors, tokens, minutes, skills and MCP servers used.
- Once a day, usage per day and project: tokens by model, sessions, active minutes, tool calls, skills and MCP servers.

File and command patterns are matched on the machine: paths and commands stay there. No prompts, code or transcripts are sent. Things that look like secrets or emails are removed from answers first (`lib/core.mjs`).

## What is in here

- `hooks/hooks.json`: two hooks, at session start and when the agent stops.
- `scripts/hook.mjs`: reads the task's counts and asks the questions that match.
- `scripts/mcp.mjs`: the small tool the agent answers through.
- `lib/`: the code they share. Node 22 or later, no dependencies.

Without `CLAUDEQL_URL` and `CLAUDEQL_TOKEN` the plugin does nothing.

## Licence

MIT. See `LICENSE`.
