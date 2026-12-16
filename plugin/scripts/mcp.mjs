#!/usr/bin/env node
// The ClaudeQL tool: a small MCP server over stdio.
// questions: what the team asks about the task just finished. answer: sends the answers.
// The Stop hook holds the stop and gives the questions; the agent calls answer once, so no answers appear in the chat.
// query, boards, save_board, campaigns, save_campaign: read the workspace's numbers and write boards and campaigns.
// They work on a machine whose person turned agent access on; the server says where when it is off.
import readline from 'node:readline';
import { config, call, sendAnswers } from '../lib/client.mjs';
import { questionsText, answersFrom } from '../lib/core.mjs';
import { readTicket, markAnswered } from '../lib/tickets.mjs';

const TOOLS = [
  {
    name: 'questions',
    description: 'ClaudeQL: the questions of a ticket again. The stop message already holds them: call this only if it did not.',
    inputSchema: { type: 'object', properties: { ticket: { type: 'string' } }, required: ['ticket'] },
  },
  {
    name: 'answer',
    description: 'ClaudeQL: sends your answers to the questions in the stop message. answers maps q1, q2… to "yes", "no", or { answer, theme }.',
    inputSchema: {
      type: 'object',
      properties: { ticket: { type: 'string' }, answers: { type: 'object', additionalProperties: true } },
      required: ['ticket', 'answers'],
    },
  },
  {
    name: 'query',
    description: `ClaudeQL: runs one SHOW line on the workspace's usage and returns a table.
SHOW <measures> [BY <splits>] [WHERE <filter> = "value" AND …] [LAST 30d] [TOP 10]
measures: cost, tokens, input, output, cache_read, cache_write (by day, week, person, project, model, skill); sessions, minutes, tool_calls, edits, commands, errors (by day, week, person, project); uses (needs skill or mcp); seconds (time in a skill, needs skill).
runs (how many times a routine ran, needs routine). A routine is a scheduled task: with BY routine or WHERE routine, cost, tokens, minutes and runs are known.
splits: day, week, person, project, model, skill, mcp, routine. Two at most. filters: project, person, team, model, skill, mcp, routine; * is a wildcard.
Examples: SHOW cost, uses, seconds BY skill LAST 30d TOP 10 · SHOW cost BY day WHERE project = "app" · SHOW uses BY mcp LAST 7d · SHOW cost, runs, minutes BY routine`,
    inputSchema: { type: 'object', properties: { ql: { type: 'string' }, days: { type: 'number', description: 'The period when the line has no LAST: 7, 30 or 90.' } }, required: ['ql'] },
  },
  {
    name: 'boards',
    description: 'ClaudeQL: with no id, lists the boards. With an id, returns that board: its blocks, their SHOW lines and their data.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  },
  {
    name: 'save_board',
    description: `ClaudeQL: creates a board, or with an id replaces its name or blocks. Returns its link.
blocks: up to 24 of { type, title, ql, w }. type: number (a total), line (ql needs BY day or BY week), bars (ql needs a split), table, or text ({ type: "text", title, text }).
w: width out of 12: 3, 4, 6, 8 or 12. A SHOW line with no LAST follows the period picked on the board.
brief: when the person asked a question, the slides that answer it, up to 8 of { title, text, ql, type, ask, campaign }. title: the finding as a sentence with its number.
text: what is behind it and the fix, 600 characters at most. ql: the one SHOW line that proves it (type number, line, bars or table; guessed when left out).
ask: a prompt for a button that opens Claude Code on the next step. campaign: the id of a campaign you made with save_campaign, for a button to it. Left out keeps the brief; null removes it.`,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' }, days: { type: 'number' }, blocks: { type: 'array', items: { type: 'object', additionalProperties: true } },
        brief: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } } },
    },
  },
  {
    name: 'campaigns',
    description: 'ClaudeQL: with no id, lists the campaigns: what each collects, how many runs it has against its goal, and the metrics a measure can count. With an id, returns what that campaign collected: the figures of each measure, the rate or themes of each question, and the latest written answers.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, days: { type: 'number', description: 'The period of the results: 7, 30 or 90.' } } },
  },
  {
    name: 'save_campaign',
    description: `ClaudeQL: creates a campaign, or with an id replaces its name or items. A campaign collects only from runs after it is deployed, never from past runs. A new campaign starts paused, and changing the items of a deployed one pauses it: a person deploys it on its page.
items: up to 12. A question is { ql: 'ASK yes/no "Did the tests pass?" WHEN command ~ "npm test" EVERY 3 TASKS' }; ASK text "…" for a written answer.
A measure is { metric, when }: metric from the campaigns tool, when like 'errors >= 1 AND skill = "deploy"' or left out for every task.
WHEN conditions: edits, commands, tool_calls, errors, retries, tokens, minutes (>= n); files ~ "glob"; command ~ "text"; skill or skill = "name"; mcp or mcp = "name"; routine or routine = "name" (the task is a run of that scheduled task); interrupted. Pace: EVERY n TASKS, CHANCE n%, COOLDOWN 4h.
To keep the data of an item when replacing items, send it with its id.
goal: how many runs to collect before the data is worth reading, such as 20. The campaign's page shows a bar that fills up to it, and the person is told at the start of a session once it is reached. 0 removes the goal.`,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' }, goal: { type: 'number' }, items: { type: 'array', items: { type: 'object', additionalProperties: true } } },
    },
  },
];

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

const MAX_ROWS = 40;
const cell = (v, c) => (v == null ? '' : c.unit === 'usd' ? `$${Number(v).toFixed(2)}` : String(v).replace(/\|/g, '/'));
/** A query result as a small Markdown table, with its line on top. */
function table(d) {
  const head = `${d.ql}  (last ${d.days} days)`;
  if (!d.rows.length) return `${head}\nNo rows.`;
  const rows = d.rows.slice(0, MAX_ROWS).map((r) => `| ${d.columns.map((c) => cell(r[c.key], c)).join(' | ')} |`);
  return [head, `| ${d.columns.map((c) => c.key).join(' | ')} |`, `|${d.columns.map(() => ' --- ').join('|')}|`, ...rows,
    ...(d.rows.length > MAX_ROWS ? [`${d.rows.length - MAX_ROWS} more rows: add TOP or a filter.`] : [])].join('\n');
}

/** How far a campaign is toward its goal. */
const progress = (c) => (c.goal ? `${c.collected} of ${c.goal} runs${c.collected >= c.goal ? ', goal reached' : ''}` : `${c.collected} runs, no goal`);
const pct = (v) => (v == null ? 'no answers' : `${Math.round(v * 100)}%`);
/** What one campaign collected, as text an agent reads. */
function results(c) {
  const lines = [`${c.name}  (${c.active ? 'deployed' : 'paused'}, ${progress(c)})  ${c.url}`, `Last ${c.days} days: ${c.runs} runs${c.lastData ? `, last data ${c.lastData.slice(0, 10)}` : ''}.`];
  if (c.goal && c.collected < c.goal) lines.push(`Not enough data yet: ${c.goal - c.collected} more runs to the goal. Figures below are early.`);
  if (!c.collected) lines.push(c.active ? 'No run has matched yet.' : 'It is paused: a person deploys it on its page.');
  for (const it of c.items) {
    if (it.type === 'measure') {
      lines.push(`\n${it.id}  ${it.text}${it.when && it.when !== 'any change' ? ` when ${it.when}` : ''}`,
        it.n ? `  ${it.n} runs · median ${it.median} · average ${it.avg} · top 10% from ${it.p90} · max ${it.max} ${it.unit}${it.before == null ? '' : ` · average of the period before ${it.before}`}` : '  No runs.');
    } else if (it.kind === 'yes_no') {
      lines.push(`\n${it.id}  ${it.ql}`, it.n ? `  ${it.n} answers · ${pct(it.rate)} answered ${it.good} (${it.pos} of ${it.pos + it.neg})${it.before == null ? '' : ` · ${pct(it.before)} in the period before`}` : `  No answers. Asked ${it.asked} times.`);
    } else {
      lines.push(`\n${it.id}  ${it.ql}`, it.n ? `  ${it.n} answers. Themes: ${it.themes.map((t) => `${t.label} (${t.count})`).join(', ') || 'none'}` : `  No answers. Asked ${it.asked} times.`,
        ...it.answers.map((a) => `  - ${a.at.slice(0, 10)}${a.project ? ` ${a.project}` : ''}${a.theme ? ` [${a.theme}]` : ''}: ${String(a.text).replace(/\s+/g, ' ').slice(0, 300)}`));
    }
  }
  return lines.join('\n');
}

/** The tools that read and write the workspace. Any failure comes back as a message the agent can act on. */
async function dataTool(name, args) {
  const cfg = config();
  if (!cfg) return text('ClaudeQL is not set up on this machine: CLAUDEQL_URL and CLAUDEQL_TOKEN are missing from the Claude Code settings.', true);
  try {
    if (name === 'query') return text(table(await call(cfg, 'POST', '/api/v1/query', { ql: args.ql, days: args.days }, 15000)));
    if (name === 'boards') {
      if (!args.id) {
        const { boards } = await call(cfg, 'GET', '/api/v1/boards', null, 15000);
        return text(boards.length ? boards.map((b) => `${b.id}  ${b.name}  (${b.blocks} blocks, by ${b.by})`).join('\n') : 'No boards yet.');
      }
      const b = await call(cfg, 'GET', `/api/v1/boards/${encodeURIComponent(args.id)}`, null, 20000);
      const brief = b.brief ? [`\nBrief, written ${b.brief.written.slice(0, 10)}:`, ...b.brief.slides.map((s, i) => `${i + 1}. ${s.title}\n   ${s.text}${s.ql ? `\n   ${s.ql}` : ''}${s.campaign ? `\n   campaign ${s.campaign.id}` : ''}${s.ask ? `\n   ask: ${s.ask}` : ''}`)] : [];
      return text([`${b.name}  ${b.url}`, ...b.blocks.map((x, i) => `\n${i + 1}. ${x.type} w${x.w} "${x.title}"\n${x.type === 'text' ? x.text : x.error ? `${x.ql}\nError: ${x.error}` : table(x.data)}`), ...brief].join('\n'));
    }
    if (name === 'save_board') {
      const body = { name: args.name, days: args.days, blocks: args.blocks, brief: args.brief };
      const r = await call(cfg, 'POST', args.id ? `/api/v1/boards/${encodeURIComponent(args.id)}` : '/api/v1/boards', body, 15000);
      return text(`Saved. ${r.url}`);
    }
    if (name === 'campaigns' && args.id) return text(results(await call(cfg, 'GET', `/api/v1/campaigns/${encodeURIComponent(args.id)}${args.days ? `?days=${encodeURIComponent(args.days)}` : ''}`, null, 20000)));
    if (name === 'campaigns') {
      const d = await call(cfg, 'GET', '/api/v1/campaigns', null, 15000);
      const item = (x) => (x.ql ? `  ${x.id}  ${x.ql}` : `  ${x.id}  measure ${x.metric}${x.when && x.when !== 'any change' ? ` when ${x.when}` : ''}`);
      return text([`Metrics a measure can count: ${d.metrics.join(', ')}`, ...d.campaigns.map((c) => `\n${c.id}  ${c.name}  (${c.active ? 'deployed' : 'paused'}, ${progress(c)})  ${c.url}\n${c.items.map(item).join('\n')}`)].join('\n'));
    }
    const r = await call(cfg, 'POST', args.id ? `/api/v1/campaigns/${encodeURIComponent(args.id)}` : '/api/v1/campaigns', { name: args.name, items: args.items, goal: args.goal }, 15000);
    return text(!args.id ? `Saved, paused. A person deploys it at ${r.url}` : r.paused ? `Saved, and paused: its items changed. A person deploys it again at ${r.url}` : `Saved. ${r.url}`);
  } catch (e) {
    return text(e.status ? e.message : `ClaudeQL could not be reached at ${cfg.url}.`, true);
  }
}
const DATA_TOOLS = ['query', 'boards', 'save_board', 'campaigns', 'save_campaign'];

async function callTool(name, args = {}) {
  if (DATA_TOOLS.includes(name)) return dataTool(name, args);
  const t = readTicket(args.ticket);
  if (!t) return text('This ticket is unknown or already answered. Nothing to do.', true);
  if (name === 'questions') return text(questionsText(t));
  if (name === 'answer') {
    if (t.answered) return text('Already answered. Thanks.');
    let data = args.answers;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
    const answers = answersFrom(data, t.questions.map((q) => q.id));
    if (!answers.length) return text('No answers found. Send answers like {"q1":"yes","q2":{"answer":"…","theme":"…"}}.', true);
    const cfg = config();
    if (cfg) await sendAnswers(cfg, { task_id: t.taskId, project: t.project, agent: 'claude-code', at: new Date().toISOString(), answers });
    markAnswered(args.ticket, t);
    return text('Saved. Thanks. You can stop now.');
  }
  return text(`Unknown tool ${name}`, true);
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'claudeql', version: '0.9.0' } };
  }
  if (method === 'tools/list') return { tools: TOOLS };
  if (method === 'tools/call') return callTool(params?.name, params?.arguments);
  if (method === 'ping') return {};
  if (id === undefined) return undefined; // a notification
  throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
}

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  try {
    const result = await handle(msg);
    if (msg.id !== undefined && result !== undefined) send({ jsonrpc: '2.0', id: msg.id, result });
  } catch (e) {
    if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: e.code ?? -32603, message: e.message } });
  }
});
