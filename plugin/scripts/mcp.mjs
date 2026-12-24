#!/usr/bin/env node
// The ClaudeQL tool: a small MCP server over stdio.
// questions: what the team asks about the task just finished. answer: sends the answers.
// The Stop hook holds the stop and gives the questions; the agent calls answer once, so no answers appear in the chat.
// query, runs, boards, save_board, campaigns, save_campaign, followups, context: read the workspace's numbers and write boards, campaigns, analyses and follow-ups.
// They work on a machine whose person turned agent access on; the server says where when it is off.
import readline from 'node:readline';
import { config, machineConfig, cloudCopyOnMachine, call, sendAnswers, readJsonFile, HOME } from '../lib/client.mjs';
import { routineEntry, writeCloudRoutines } from '../lib/routines.mjs';
import { questionsText, answersFrom } from '../lib/core.mjs';
import { readTicket, markAnswered } from '../lib/tickets.mjs';

/** This plugin's name and version: claudeql, or claudeql-cloud for the cloud copy. */
const MANIFEST = readJsonFile(new URL('../.claude-plugin/plugin.json', import.meta.url), {}) ?? {};
const OTHER = MANIFEST.name === 'claudeql-cloud' ? 'claudeql' : 'claudeql-cloud';

const TOOLS = [
  {
    name: 'questions',
    description: 'ClaudeQL: the questions of a ticket again. The stop message already holds them: call this only if it did not.',
    inputSchema: { type: 'object', properties: { ticket: { type: 'string' } }, required: ['ticket'] },
  },
  {
    name: 'answer',
    description: 'ClaudeQL: sends your answers to the questions in the stop message. answers maps q1, q2… to { answer: "yes" or "no", reason } for a yes or no question (one short sentence of facts; a bare "yes" or "no" still counts), or { answer, theme } for a text one.',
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
runs (how many times a routine ran, needs routine); turns (prompts the person wrote) and subagents, per run of a skill (BY skill). A routine is a scheduled task: with BY routine or WHERE routine, cost, tokens, minutes and runs are known.
splits: day, week, person, project, model, skill, mcp, routine. Two at most. filters: project, person, team, model, skill, mcp, routine; * is a wildcard.
Examples: SHOW cost, uses, seconds BY skill LAST 30d TOP 10 · SHOW cost BY day WHERE project = "app" · SHOW uses BY mcp LAST 7d · SHOW cost, runs, minutes BY routine`,
    inputSchema: { type: 'object', properties: { ql: { type: 'string' }, days: { type: 'number', description: 'The period when the line has no LAST: 7, 30 or 90.' } }, required: ['ql'] },
  },
  {
    name: 'runs',
    description: `ClaudeQL: the runs of the workspace, newest first. A run is one stretch of a session, from the moment a skill took it over to the end of the session, sub-agents included. A session with no skill is one run.
With no id: a summary line (runs, cost, median and top 10% cost of a run, median active minutes, prompts, failed calls), then one line per run: id, start (UTC), person, project, skill, active minutes, cost, tokens, prompts the person wrote, failed tool calls, sub-agents, and steps (the skills called inside, with counts).
Filters: skill ("-" for runs with no skill), project, person (a person's name, as a run shows it), routine, days (30 when left out). limit: 20 when left out, 100 at most.
With an id: that run with its models, MCP servers and turns, and what the agent answered after each turn.`,
    inputSchema: {
      type: 'object',
      properties: { skill: { type: 'string' }, project: { type: 'string' }, person: { type: 'string' }, routine: { type: 'string' }, days: { type: 'number' }, limit: { type: 'number' }, id: { type: 'string' } },
    },
  },
  {
    name: 'boards',
    description: 'ClaudeQL: with no id, lists the boards. With an id, returns that board: its blocks, their SHOW lines and their data, then the campaigns that belong to it with what they measured and what the agents answered.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  },
  {
    name: 'save_board',
    description: `ClaudeQL: creates a board, or with an id replaces its name or blocks. Returns its link.
blocks: up to 24 of { type, title, ql, w }. type: number (a total), line (ql needs BY day or BY week), bars (ql needs a split), drops (one figure and one split that is not a time), table, answers ({ type: "answers", title, campaign }), or text ({ type: "text", title, text }).
w: width out of 12: 3, 4, 6, 8 or 12. A SHOW line with no LAST follows the period picked on the board.
brief: when the person asked a question, the slides that answer it, up to 8 of { title, text, ql, type, ask, campaign }. title: the finding as a sentence with its number.
text: what is behind it and the fix, 600 characters at most. ql: the one SHOW line that proves it (type number, line, bars or table; guessed when left out).
ask: a prompt for a button that opens Claude Code on the next step. campaign: the id of a campaign you made with save_campaign, for a button to it. Left out keeps the brief; null removes it.
followups: the changes the brief asks for, up to 8 of { title, text, ql, days, ask }. title: one concrete change, 140 characters at most, as in "Set model: haiku in the Explore agent". text: 400 at most.
ql: a SHOW line with no BY that gives the one number the change should move, as in SHOW cost WHERE skill = "release-notes". Its value over the last days (7 when left out) is kept now and read again later.
The list replaces the open follow-ups of this view. Done and dropped ones stay, and a title already done or dropped is not added again. Left out keeps them.`,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' }, days: { type: 'number' }, blocks: { type: 'array', items: { type: 'object', additionalProperties: true } },
        brief: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } }, followups: { type: 'array', items: { type: 'object', additionalProperties: true } } },
    },
  },
  {
    name: 'campaigns',
    description: 'ClaudeQL: with no id, lists the campaigns: whether each is On or Off, what it collects, how many tasks it has against its goal (with questions, the tasks where one was asked), and the metrics a measure can count. With an id, returns what that campaign collected: the figures of each measure, the rate or themes of each question, and the latest written answers. Also its analysis when one was written, and how many runs came in since.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, days: { type: 'number', description: 'The period of the results: 7, 30 or 90.' } } },
  },
  {
    name: 'save_campaign',
    description: `ClaudeQL: creates a campaign, or with an id replaces its name or items. A campaign collects only from tasks after it is turned on, never from past ones. A new campaign starts as a Draft, and changing the items of one that is On turns it Off: a person turns it On on its page.
items: up to 12. A question is { ql: 'ASK yes/no "Did the tests pass?" WHEN command ~ "npm test" EVERY 3 TASKS' }; ASK text "…" for a written answer.
A measure is { metric, when }: metric from the campaigns tool, when like 'errors >= 1 AND skill = "deploy"' or left out for every task.
WHEN conditions: edits, commands, tool_calls, errors, retries, tokens, minutes (>= n); files ~ "glob"; command ~ "text"; skill or skill = "name"; mcp or mcp = "name"; routine or routine = "name" (the task is a run of that scheduled task); project = "name"; model = "name"; interrupted. Pace: EVERY n TASKS, CHANCE n%, COOLDOWN 4h.
To keep the data of an item when replacing items, send it with its id. An item left out is deleted with its answers or samples: the server refuses that unless drop is true, which only a person who asked for it should send.
goal: how many tasks to collect before the data is worth reading, such as 20. With questions, only the tasks that got an answer count, so it is the number of answers wanted. The campaign's page shows a bar that fills up to it, and the person is told at the start of a session once it is reached. 0 removes the goal.
analysis: what the collected data shows, written once the goal is reached: up to 8 slides of { title, text, ql, type, ask }, as the brief of save_board. The campaign's page shows it first. It never turns the campaign Off. null removes it.
followups: the changes the analysis asks for, up to 8 of { title, text, ql, days, ask }, as in save_board. The list replaces the open follow-ups of this campaign.`,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' }, goal: { type: 'number' }, items: { type: 'array', items: { type: 'object', additionalProperties: true } },
        analysis: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } }, followups: { type: 'array', items: { type: 'object', additionalProperties: true } }, drop: { type: 'boolean' } },
    },
  },
  {
    name: 'context',
    description: 'ClaudeQL: what fills the context window before any work, per session: its measured tokens, each part, every MCP server and skill loaded against how often it was used, the CLAUDE.md and memory files, what carrying each costs, and what to cut first. Filters: project, person, days (7, 14, 30 or 90).',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, person: { type: 'string' }, days: { type: 'number' } } },
  },
  {
    name: 'save_routines',
    description: `ClaudeQL: sends the person's cloud routines, so ClaudeQL lists every one, even one that never sent data. Read them first with the RemoteTrigger tool (action list) and send the whole list: a routine left out is removed.
Per routine: name, schedule (its cron line as claude.ai gives it), enabled, id (its trig_ id), last_run_at (when claude.ai last ran it, ISO time), and prompt (its prompt, the first event's message content). The prompt never leaves this machine: only a fingerprint of it is sent, which tells ClaudeQL which routine a cloud run belongs to.`,
    inputSchema: {
      type: 'object',
      properties: {
        routines: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, schedule: { type: 'string' }, enabled: { type: 'boolean' }, id: { type: 'string' }, last_run_at: { type: 'string' }, prompt: { type: 'string' } }, required: ['name'] } },
      },
      required: ['routines'],
    },
  },
  {
    name: 'followups',
    description: 'ClaudeQL: lists every follow-up of the views and campaigns: open, done or dropped, with the number of its SHOW line before and over the last days. A done one also has the number over the days after it was done, once they have passed. Read it before you propose changes: it says what was done and whether it worked.',
    inputSchema: { type: 'object', properties: {} },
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
const progress = (c) => (c.goal ? `${c.collected} of ${c.goal} tasks${c.collected >= c.goal ? ', goal reached' : ''}` : `${c.collected} ${c.collected === 1 ? 'task' : 'tasks'}, no goal`);
const onOff = (c) => (c.active ? 'On' : 'Off');
const pct = (v) => (v == null ? 'no answers' : `${Math.round(v * 100)}%`);
/** What one campaign collected, as text an agent reads. */
function results(c) {
  const lines = [`${c.name}  (${onOff(c)}, ${progress(c)})  ${c.url}`, `Last ${c.days} days: ${c.runs} tasks${c.lastData ? `, last data ${c.lastData.slice(0, 10)}` : ''}.`];
  if (c.analysis?.newRuns) lines.push(`${c.analysis.newRuns} new tasks since the analysis.`);
  if (c.goal && c.collected < c.goal) lines.push(`Not enough data yet: ${c.goal - c.collected} more tasks to the goal. Figures below are early.`);
  if (!c.collected) lines.push(!c.active ? 'It is not On: a person turns it On on its page.' : c.runs ? 'No question was asked yet: the goal counts the tasks where one was.' : 'No task has matched yet.');
  for (const it of c.items) {
    if (it.type === 'measure') {
      lines.push(`\n${it.id}  ${it.text}${it.when && it.when !== 'any change' ? ` when ${it.when}` : ''}`,
        it.n ? `  ${it.n} tasks · median ${it.median} · average ${it.avg} · top 10% from ${it.p90} · max ${it.max} ${it.unit}${it.before == null ? '' : ` · average of the period before ${it.before}`}` : '  No tasks.');
    } else if (it.kind === 'yes_no') {
      lines.push(`\n${it.id}  ${it.ql}`, it.n ? `  ${it.n} answers · ${pct(it.rate)} answered ${it.good} (${it.pos} of ${it.pos + it.neg})${it.before == null ? '' : ` · ${pct(it.before)} in the period before`}` : `  No answers. Asked ${it.asked} times.`,
        ...(it.reasons ?? []).map((a) => `  - ${a.at.slice(0, 10)}${a.project ? ` ${a.project}` : ''} ${a.answer}: ${String(a.reason).replace(/\s+/g, ' ')}`));
    } else {
      lines.push(`\n${it.id}  ${it.ql}`, it.n ? `  ${it.n} answers. Themes: ${it.themes.map((t) => `${t.label} (${t.count})`).join(', ') || 'none'}` : `  No answers. Asked ${it.asked} times.`,
        ...it.answers.map((a) => `  - ${a.at.slice(0, 10)}${a.project ? ` ${a.project}` : ''}${a.theme ? ` [${a.theme}]` : ''}: ${String(a.text).replace(/\s+/g, ' ').slice(0, 300)}`));
    }
  }
  if (c.analysis) lines.push(`\nAnalysis, written ${c.analysis.written.slice(0, 10)} on ${c.analysis.runs} tasks:`, ...c.analysis.slides.map(slide));
  return lines.join('\n');
}

const usd = (v) => (v == null ? 'none' : `$${Number(v).toFixed(2)}`);
const utc = (iso) => String(iso).slice(0, 16).replace('T', ' ');
const counts = (o) => Object.entries(o ?? {}).map(([k, n]) => `${k}×${n}`).join(', ') || 'none';
const RUNS_DEFAULT = 20;
const RUNS_MAX = 100;
/** One run on one line. */
const runLine = (r) => `${r.id}  ${utc(r.start)}  ${r.person.name}  ${r.project}  ${r.skill ?? '-'}${r.routine ? `  routine ${r.routine}` : ''}  ${r.minutes} min  ${usd(r.cost)}  ${r.tokens} tokens  ${r.turns} prompts  ${r.errors} failed  ${r.subagents} sub-agents  steps: ${counts(r.steps)}`;
/** A list of runs as text an agent reads: what it sums to, then its runs. */
function runsText(d, days) {
  const s = d.summary;
  const head = `Runs, last ${days} days: ${s.runs} runs · ${usd(s.cost)} · median ${usd(s.median_cost)} · top 10% from ${usd(s.p90_cost)} · median ${s.median_minutes ?? 'no'} min active · ${s.turns} prompts · ${s.errors} failed calls`;
  if (!d.runs.length) return `${head}\nNo runs.`;
  return [head, 'id  start (UTC)  person  project  skill  active  cost  tokens  prompts  failed calls  sub-agents  steps', ...d.runs.map(runLine),
    ...(d.total > d.runs.length ? [`${d.total - d.runs.length} more runs: add a filter or a limit, 100 at most.`] : [])].join('\n');
}
/** One run with its turns. */
function runText(r) {
  const models = Object.entries(r.models ?? {}).map(([m, t]) => `${m.replace(/^claude-/, '')} ${t.in + t.out + t.cr + t.cw}`).join(', ') || 'none';
  return [`${r.id}  ${r.skill ?? 'no skill'}  ${r.project}  ${r.person.name} (${r.person.id})${r.routine ? `  routine ${r.routine}` : ''}  ${utc(r.start)} to ${utc(r.end)} UTC`,
    `${usd(r.cost)} · ${r.minutes} min active · ${r.tokens} tokens, ${r.sub_tokens} of them by sub-agents · ${r.turns} prompts · ${r.tool_calls} tool calls · ${r.errors} failed · ${r.interrupts} interrupts · ${r.subagents} sub-agents · ${r.compactions} compactions`,
    `Models (tokens): ${models}`, `Steps: ${counts(r.steps)}`, `MCP servers: ${counts(r.mcps)}`,
    ...(r.tasks.length ? ['Turns:'] : ['No turn was reported for this run.']),
    ...r.tasks.flatMap((t) => [`  ${utc(t.at).slice(11)}  ${t.minutes} min  ${usd(t.cost)}  ${t.tool_calls} tool calls  ${t.errors} failed${t.skills.length ? `  skills: ${t.skills.join(', ')}` : ''}`,
      ...t.answers.map((a) => `    ${a.question} ${a.theme_label ? `[${a.theme_label}] ` : ''}${String(a.answer ?? '').replace(/\s+/g, ' ').slice(0, 300)}${a.reason ? `: ${a.reason}` : ''}`)])].join('\n');
}
/** The campaigns that belong to a view, with what each item collected: what the agents measured and answered. */
function viewCampaigns(list) {
  if (!list?.length) return [];
  const item = (it) => {
    if (it.type === 'measure') return [`  Measured  ${it.text}: ${!it.n ? 'no runs' : it.flag ? `${Math.round((it.avg ?? 0) * 100)}% of ${it.n} runs` : `median ${it.median} · p90 ${it.p90} ${it.unit} · ${it.n} runs`}`];
    const head = `  Question  ${it.text}: `;
    if (!it.answers) return [`${head}no answers, asked ${it.asked} times`];
    if (it.kind === 'yes_no') return [`${head}yes ${it.yes} · no ${it.no} (${it.good} is the good answer)`, ...it.reasons.map((r) => `    - ${r.answer}: ${r.reason}`)];
    return [`${head}${it.answers} answers. Themes: ${it.themes.map((t) => `${t.label} (${t.count})`).join(', ') || 'none'}`, ...it.latest.map((a) => `    - ${String(a.text).replace(/\s+/g, ' ')}`)];
  };
  return ['\nCampaigns of this view:', ...list.flatMap((c) => [`${c.id}  ${c.name}  (${c.status.line})  ${c.url}`, ...(c.status.runs || c.status.collected || c.status.answers ? c.items.flatMap(item) : [])])];
}
/** One slide of a brief or an analysis. */
const slide = (s, i) => `${i + 1}. ${s.title}\n   ${s.text}${s.ql ? `\n   ${s.ql}` : ''}${s.campaign ? `\n   campaign ${s.campaign.id ?? s.campaign}` : ''}${s.ask ? `\n   ask: ${s.ask}` : ''}`;
/** A follow-up's number with its unit. */
const amount = (v, unit) => (v == null ? 'no data' : unit === 'usd' ? `$${Number(v).toFixed(2)}` : `${v}${unit && unit !== 'count' ? ` ${unit}` : ''}`);
const moved = (a, b) => (a > 0 && b != null ? ` (${b > a ? '+' : b < a ? '−' : ''}${Math.abs(Math.round(((b - a) / a) * 100))}%)` : '');
/** Every follow-up as text an agent reads: what is open, what was done and what it changed. */
const tk = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n ?? 0)));
/** The context report as text an agent reads: the start, its parts, what to cut, then the servers, skills and files. */
function contextText(d) {
  if (!d.sessions) return `No session sent its context in the last ${d.days} days. It comes with plugin 0.14.0, on the next send of usage.`;
  const lines = [
    `Last ${d.days} days, ${d.sessions} sessions. Context at the start: ${tk(d.startAvg)} tokens (measured), read again at each of ${Math.round(d.requestsAvg)} requests per session. Carrying it cost ${usd(d.carried)}.`,
    '\nParts, tokens per session (estimated):', ...d.parts.map((p) => `- ${p.label}: ${tk(p.tokens)} (${Math.round(p.share * 100)}%)`),
    '\nWhat to cut, largest first:', ...(d.findings.length ? d.findings.map((f) => `- ${usd(f.cost)}  ${f.text}`) : ['- Nothing: everything loaded was used.']),
    '\n| server | status | tokens/session | tools | sessions | calls | cost |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...d.servers.slice(0, 30).map((x) => `| ${x.name} | ${x.status} | ${tk(x.tokens)} | ${x.tools} | ${x.sessions} | ${x.calls} | ${usd(x.cost)} |`),
  ];
  const unused = d.skills.filter((x) => x.status === 'unused');
  lines.push(`\nSkills: ${d.skills.length} listed, ${unused.length} never ran. Costliest to carry without running: ${unused.slice(0, 15).map((x) => `${x.name} (${tk(x.tokens)}, ${usd(x.cost)})`).join(', ') || 'none'}.`);
  lines.push(`\nCLAUDE.md and memory: ${d.memory.slice(0, 10).map((m) => `${m.name} ${tk(m.tokens)} in ${m.sessions} sessions (${usd(m.cost)})`).join('; ') || 'none'}.`);
  return lines.join('\n');
}

function followupsText(list) {
  if (!list.length) return 'No follow-ups yet.';
  const one = (f) => {
    const head = `${f.id}  ${f.title}  (${f.source} "${f.sourceName ?? f.sourceId}", ${f.state === 'open' ? `open since ${f.createdAt.slice(0, 10)}` : `${f.state} ${String(f.stateAt).slice(0, 10)}`})`;
    if (!f.ql) return head;
    const line = `  ${f.ql} · ${f.days} days: `;
    if (f.state !== 'done') return `${head}\n${line}${amount(f.baseline, f.unit)} → ${amount(f.now, f.unit)}${moved(f.baseline, f.now)}`;
    return `${head}\n${line}before ${amount(f.baseline, f.unit)}, ${f.since == null ? `after not known yet: ${f.days} days have not passed since it was done. Last ${f.days} days ${amount(f.now, f.unit)}` : `after ${amount(f.since, f.unit)}${moved(f.baseline, f.since)}`}`;
  };
  return [['open', 'Open'], ['done', 'Done'], ['dropped', 'Dropped']].flatMap(([state, label]) => {
    const rows = list.filter((f) => f.state === state);
    return rows.length ? [`${label}\n${rows.map(one).join('\n')}`] : [];
  }).join('\n\n');
}
/** What a save did to the follow-ups sent with it. */
const tracked = (r) => (r.followups ? `\n${r.followups.saved} follow-ups tracked${r.followups.skipped ? `, ${r.followups.skipped} left out: already done or dropped` : ''}.` : '');

/** The tools that read and write the workspace. Any failure comes back as a message the agent can act on. */
/** The server and token to use. The cloud copy on a machine uses the machine's own, never its cloud.json. */
const toolConfig = () => (cloudCopyOnMachine() ? machineConfig() : config());
const NOT_SET_UP = 'ClaudeQL is not set up on this machine: CLAUDEQL_URL and CLAUDEQL_TOKEN are missing from the Claude Code settings, or CLAUDEQL_URL does not start with https://.';

async function dataTool(name, args) {
  const cfg = toolConfig();
  if (!cfg) return text(cloudCopyOnMachine() ? `${NOT_SET_UP} Use the ${OTHER} tools on this machine.` : NOT_SET_UP, true);
  try {
    if (name === 'query') return text(table(await call(cfg, 'POST', '/api/v1/query', { ql: args.ql, days: args.days }, 15000)));
    if (name === 'runs') {
      if (args.id) return text(runText(await call(cfg, 'GET', `/api/v1/runs/${encodeURIComponent(args.id)}`, null, 15000)));
      const days = Number.isInteger(args.days) && args.days > 0 ? Math.min(args.days, 365) : 30;
      const limit = Math.min(RUNS_MAX, Math.max(1, Math.floor(Number(args.limit)) || RUNS_DEFAULT));
      const q = new URLSearchParams({ days: String(days), limit: String(limit) });
      for (const k of ['skill', 'project', 'person', 'routine']) if (typeof args[k] === 'string' && args[k].trim()) q.set(k, args[k].trim());
      const clamped = [...(args.days != null && args.days !== days ? [`used ${days} days`] : []), ...(args.limit != null && Number(args.limit) !== limit ? [`used a limit of ${limit}`] : [])];
      return text(`${runsText(await call(cfg, 'GET', `/api/v1/runs?${q}`, null, 15000), days)}${clamped.length ? `\n(${clamped.join(', ')}.)` : ''}`);
    }
    if (name === 'boards') {
      if (!args.id) {
        const { boards } = await call(cfg, 'GET', '/api/v1/boards', null, 15000);
        return text(boards.length ? boards.map((b) => `${b.id}  ${b.name}  (${b.blocks} blocks, by ${b.by})`).join('\n') : 'No boards yet.');
      }
      const b = await call(cfg, 'GET', `/api/v1/boards/${encodeURIComponent(args.id)}`, null, 20000);
      const brief = b.brief ? [`\nBrief, written ${b.brief.written.slice(0, 10)}:`, ...b.brief.slides.map(slide)] : [];
      return text([`${b.name}  ${b.url}`, ...b.blocks.map((x, i) => `\n${i + 1}. ${x.type} w${x.w} "${x.title}"\n${x.type === 'text' ? x.text : x.error ? `${x.ql}\nError: ${x.error}` : table(x.data)}`), ...viewCampaigns(b.campaigns), ...brief].join('\n'));
    }
    if (name === 'save_board') {
      const body = { name: args.name, days: args.days, blocks: args.blocks, brief: args.brief, followups: args.followups };
      const r = await call(cfg, 'POST', args.id ? `/api/v1/boards/${encodeURIComponent(args.id)}` : '/api/v1/boards', body, 15000);
      return text(`Saved. ${r.url}${tracked(r)}`);
    }
    if (name === 'context') {
      const q = new URLSearchParams();
      if ([7, 14, 30, 90].includes(args.days)) q.set('days', String(args.days));
      for (const k of ['project', 'person']) if (typeof args[k] === 'string' && args[k].trim()) q.set(k, args[k].trim());
      return text(contextText(await call(cfg, 'GET', `/api/v1/context?${q}`, null, 20000)));
    }
    if (name === 'save_routines') {
      // A list that is not one would remove every routine of the person: it is refused, not read as empty.
      if (!Array.isArray(args.routines)) return text('routines must be a list of { name, schedule, enabled, id, last_run_at, prompt }: nothing was saved.', true);
      const list = args.routines.map(routineEntry);
      const nameless = list.filter((r) => !r).length;
      const kept = list.filter(Boolean);
      if (nameless && !kept.length) return text(`None of the ${args.routines.length} routines has a name: nothing was saved.`, true);
      const r = await call(cfg, 'POST', '/api/v1/routines', { kind: 'cloud', routines: kept }, 15000);
      writeCloudRoutines(HOME, kept);
      return text(`Saved ${r.saved} cloud ${r.saved === 1 ? 'routine' : 'routines'}.${nameless ? ` ${nameless} left out: no name.` : ''} They show on the Routines page of ClaudeQL${r.url ? `: ${r.url}` : ''}.`);
    }
    if (name === 'followups') return text(followupsText((await call(cfg, 'GET', '/api/v1/followups', null, 15000)).followups));
    if (name === 'campaigns' && args.id) return text(results(await call(cfg, 'GET', `/api/v1/campaigns/${encodeURIComponent(args.id)}${args.days ? `?days=${encodeURIComponent(args.days)}` : ''}`, null, 20000)));
    if (name === 'campaigns') {
      const d = await call(cfg, 'GET', '/api/v1/campaigns', null, 15000);
      const item = (x) => (x.ql ? `  ${x.id}  ${x.ql}` : `  ${x.id}  measure ${x.metric}${x.when && x.when !== 'any change' ? ` when ${x.when}` : ''}`);
      return text([`Metrics a measure can count: ${d.metrics.join(', ')}`, ...d.campaigns.map((c) => `\n${c.id}  ${c.name}  (${onOff(c)}, ${progress(c)})  ${c.url}\n${c.items.map(item).join('\n')}`)].join('\n'));
    }
    const r = await call(cfg, 'POST', args.id ? `/api/v1/campaigns/${encodeURIComponent(args.id)}` : '/api/v1/campaigns', { name: args.name, items: args.items, goal: args.goal, analysis: args.analysis, followups: args.followups, ...(args.drop === true ? { drop: true } : {}) }, 15000);
    return text(`${!args.id ? `Saved as a Draft. A person turns it On at ${r.url}` : r.paused ? `Saved, and turned Off: its items changed. A person turns it On again at ${r.url}` : `Saved. ${r.url}`}${tracked(r)}`);
  } catch (e) {
    return text(e.network ? `ClaudeQL could not be reached at ${cfg.url}.` : e.message, true);
  }
}
const DATA_TOOLS = ['query', 'runs', 'boards', 'save_board', 'campaigns', 'save_campaign', 'followups', 'context', 'save_routines'];

async function callTool(name, args) {
  args ??= {};
  if (typeof args !== 'object') return text('arguments must be an object.', true);
  if (DATA_TOOLS.includes(name)) return dataTool(name, args);
  if (name !== 'questions' && name !== 'answer') return text(`Unknown tool ${name ?? '(none)'}. The tools are questions, answer, ${DATA_TOOLS.join(', ')}.`, true);
  const t = readTicket(args.ticket);
  if (!t) return text('This ticket is unknown or already answered. Nothing to do.', true);
  if (name === 'questions') return text(questionsText(t));
  if (name === 'answer') {
    if (t.answered) return text('Already answered. Thanks.');
    let data = args.answers;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
    const answers = answersFrom(data, t.questions.map((q) => q.id), t.questions.map((q) => q.kind));
    if (!answers.length) return text('No answers found. Send answers like {"q1":{"answer":"yes","reason":"…"},"q2":{"answer":"…","theme":"…"}}.', true);
    const cfg = toolConfig();
    if (!cfg) return text(cloudCopyOnMachine() ? `This copy of ClaudeQL does not send from this machine: answer with the ${OTHER} answer tool, same ticket.` : NOT_SET_UP, true);
    const r = await sendAnswers(cfg, { task_id: t.taskId, project: t.project, agent: 'claude-code', at: new Date().toISOString(), answers });
    if (r.sent && r.dropped.length) {
      // Not marked answered: the agent can send the ones that were refused again, with the same ticket.
      const n = Object.fromEntries(t.questions.map((q, i) => [q.id, `q${i + 1}`]));
      const kind = Object.fromEntries(t.questions.map((q) => [q.id, q.kind]));
      const lines = r.dropped.map((d) => `${n[d.question_id] ?? d.question_id}: ${d.reason}${kind[d.question_id] === 'yes_no' ? ' (the answer must start with yes or no)' : ''}`);
      // An answer to a question this task was not asked cannot be fixed by sending it again.
      const fixable = r.dropped.some((d) => !/unknown question|not asked/.test(d.reason ?? ''));
      if (!fixable) markAnswered(args.ticket, t);
      return text(`${r.saved ? `${r.saved} saved. ` : ''}Not saved:\n${lines.join('\n')}\n${fixable ? 'Send those again with the same ticket.' : 'You can stop now.'}`, true);
    }
    if (!r.sent && !r.queued) {
      if ([400, 401, 403].includes(r.error?.status)) { markAnswered(args.ticket, t); return text(`ClaudeQL refused the answers: ${r.error.message}. You can stop now.`, true); }
      return text(`The answers could not be saved: ${r.error?.message ?? 'no room to keep them'}.`, true);
    }
    markAnswered(args.ticket, t);
    return text(r.sent ? 'Saved. Thanks. You can stop now.' : 'Queued: ClaudeQL could not be reached, the answers will be sent later. You can stop now.');
  }
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'claudeql', version: MANIFEST.version ?? '0.0.0' } };
  }
  // The cloud copy on a machine offers nothing: the machine's own plugin has the same tools, and a second set only fills the context.
  if (method === 'tools/list') return { tools: cloudCopyOnMachine() ? [] : TOOLS };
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
