# ClaudeQL plugin for Claude Code

The part of [ClaudeQL](https://app.claudeql.com) that runs on a developer's machine. It sends the usage of Claude Code to your ClaudeQL, and it runs your team's campaigns: after a task that matches, your agent answers a few questions, and the counts of the task go with the answers.

## Install

The quick way: in ClaudeQL, click **Connect Claude Code** (on the first run, or in Settings, Machines). It opens Claude Code with the setup typed in. The same prompt also sets up your cloud routines (below).

By hand: merge this into `~/.claude/settings.json`, with the token ClaudeQL gives you, then restart Claude Code and open a second new session: the first one installs the plugin. It needs Node 22 or later on your PATH.

```json
{
  "env": { "CLAUDEQL_URL": "https://api.claudeql.com", "CLAUDEQL_TOKEN": "your token" },
  "extraKnownMarketplaces": { "claudeql": { "source": { "source": "github", "repo": "razi2001/claudeql-plugin" }, "autoUpdate": true } },
  "enabledPlugins": { "claudeql@claudeql": true },
  "permissions": { "allow": ["mcp__plugin_claudeql_claudeql__questions", "mcp__plugin_claudeql_claudeql__answer", "mcp__plugin_claudeql_claudeql__query", "mcp__plugin_claudeql_claudeql__runs", "mcp__plugin_claudeql_claudeql__boards", "mcp__plugin_claudeql_claudeql__campaigns", "mcp__plugin_claudeql_claudeql__followups", "mcp__plugin_claudeql_claudeql__context", "mcp__plugin_claudeql_claudeql__save_routines"] }
}
```

`autoUpdate` keeps the plugin current. The `permissions` line is optional: it lets the agent answer and read your data without a permission question each time. Saving a board or a campaign still asks.

ClaudeQL's own setup also sends Claude Code's cost counter, with seven telemetry keys. If your settings already have an `OTEL_` key, keep yours and leave those out: cost is then estimated from tokens.

Behind a proxy, set `HTTPS_PROXY` in your environment: the plugin uses it (Node 22.21 or 24, and later).

## Boards, campaigns and questions from Claude

Four skills let you work with your data from a Claude Code session:

- `/claudeql:board` makes or changes a board from a sentence, such as "a board of what each skill costs".
- `/claudeql:campaign` makes or changes a campaign. A campaign Claude makes is a Draft, and one whose questions or measures Claude changes turns Off: a person turns it on, on its page.
- `/claudeql:why` answers a question from the data in the chat, such as "which skill costs the most?". When the data cannot tell, it says so and offers a campaign.
- `/claudeql:review` looks at your usage without a precise question and comes back with three findings and a decision for each.

A campaign can have a goal: a number of tasks to collect. Its page shows a bar that fills to the goal. When it is full, you are told at the start of a session, and "Ask Claude to analyze" on the page opens Claude Code with the request typed in.

They use eight data tools of the plugin: `query`, `runs`, `boards`, `save_board`, `campaigns`, `save_campaign`, `followups` and `context`. These are off until you turn on **Agent access** for the machine, in ClaudeQL's Settings, Machines. Three more tools are always on: `questions` and `answer`, through which the agent answers your team's questions, and `save_routines`, which lists your cloud routines in ClaudeQL.

## What leaves your machine

- The agent's answers to your team's questions, with a theme.
- Counts of each task: tool calls, errors, edits, commands, prompts, sub-agent tokens, tokens per model, minutes, and the skills and MCP servers used. With them: the session id, the project (its folder name, not its path), the models, and the routine or scheduled task that ran it.
- When a task was asked questions: the tokens that answering took, so your team sees what asking costs.
- Every 10 minutes while you work, and when a session ends, usage per day, hour and project: tokens by model, sessions, active minutes, tool calls, skills, MCP servers (with the names of your claude.ai connectors) and routines. The first send covers the last 30 days.
- What fills the context window before any work: the size of each part, the names of the MCP servers and skills loaded, and the names of the CLAUDE.md and memory files (their kind and file name, never their folder or text).
- Your routines: the names of this machine's scheduled tasks and, when you set up the cloud, the name, schedule, id, state and last run of each cloud routine, with a fingerprint of its prompt (the prompt itself stays on the machine).
- In a cloud session: the id of the claude.ai session, so ClaudeQL can tell which routine ran it.

File and command patterns of a campaign are matched on the machine: paths and commands stay there. No prompts, code or transcripts are sent. Things that look like secrets or emails are removed from answers first (`lib/core.mjs`).

## What is in here

- `hooks/hooks.json`: three hooks, at session start, when the agent stops and at session end.
- `scripts/hook.mjs`: reads the task's counts and asks the questions that match.
- `scripts/usage.mjs`: sends usage per day, in the background.
- `scripts/mcp.mjs`: the tools the agent answers and reads your data through.
- `scripts/cloud-copy.mjs`: makes the cloud copy of the plugin (below).
- `skills/`: the four skills.
- `lib/`: the code they share. Node 22 or later, no dependencies.

Without `CLAUDEQL_URL` and `CLAUDEQL_TOKEN` the plugin does nothing.

## Routines

A routine is a scheduled task or a cloud routine. ClaudeQL shows what each one costs: `SHOW cost, runs, minutes BY routine`.

A campaign can watch routines too: `WHEN routine` for every routine, `WHEN routine = "Code Review"` for one.

- **Scheduled tasks of the desktop app** need nothing. They run on your machine, and the plugin reads the task's name from the run.
- **Cloud routines** run on a machine that is thrown away after the run, and cloud sessions do not load the plugins of your computer. The setup prompt handles them: Claude runs `scripts/cloud-copy.mjs`, which makes a private copy of the plugin named `claudeql-cloud` that holds your server and token, saves that copy to your claude.ai account with the SavePlugin tool (it asks you once), then lists your cloud routines in ClaudeQL. Every cloud session then loads the copy. Keep it private: it holds your token. To set up the cloud alone later, use **Set up in Claude** next to Cloud routines in Settings, Machines.

The cloud environment of a routine must reach your ClaudeQL server: with Network access set to Limited, add `api.claudeql.com` to its allowed domains.

## Remove it

Revoke the machine in ClaudeQL's Settings, Machines. It offers to clean up this computer with Claude. By hand:

1. `claude plugin uninstall claudeql@claudeql`, then `claude plugin marketplace remove claudeql`.
2. In `~/.claude/settings.json`, take out the `CLAUDEQL_` keys. If `OTEL_EXPORTER_OTLP_ENDPOINT` points at your ClaudeQL, also take out `CLAUDE_CODE_ENABLE_TELEMETRY` and the six `OTEL_` keys: uninstalling the plugin does not stop them.
3. On claude.ai, remove the plugin `claudeql-cloud`.
4. Delete the folder `~/.claudeql`.

## Licence

MIT. See `LICENSE`.
