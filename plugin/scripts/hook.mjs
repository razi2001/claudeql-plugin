#!/usr/bin/env node
// The plugin's one hook.
// Stop, after a turn that changed things: holds the stop once with a ticket. The agent answers through the
// ClaudeQL tool, so the chat shows one line and two folded tool calls, not the questions and answers.
// Stop, right after that: closes the ticket. An answer block written in the reply still counts.
// It never asks twice in a row. Any failure ends quietly and lets Claude stop.
// Every stop that used tokens is a task, with questions or without. Its record is kept in ~/.claudeql/tasks until the
// server has it. Claude Code gives the hook ten seconds: every call here is given what is left of them.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config, call, targetOf, sendAnswers, readJsonFile, writeJsonFile, STATE_DIR } from '../lib/client.mjs';
import { readTranscript, lastStop, activeMs, matchRules, stopReason, parseAnswers, holdKind, light } from '../lib/core.mjs';
import { openTicket, readTicket, closeTicket, cleanTickets } from '../lib/tickets.mjs';
import { keepTask, dropTask, replayTasks } from '../lib/outbox.mjs';
import { projectNames } from '../lib/project.mjs';
import { routineByPrompt } from '../lib/routines.mjs';

// hooks.json gives the hook 10 seconds. Everything is done, and its answer written, this long after it started.
const DEADLINE = Date.now() + 8500;
const left = () => DEADLINE - Date.now();
/** A cloud run's machine is gone when the run ends: its usage is sent before the hook returns. */
const CLOUD = Boolean(process.env.CLAUDEQL_ROUTINE) || process.env.CLAUDE_CODE_REMOTE === 'true';

async function readStdin() {
  let s = '';
  for await (const c of process.stdin) s += c;
  try { return JSON.parse(s || '{}'); } catch { return {}; }
}

const modelList = (models) => Object.entries(models).slice(0, 12).map(([name, m]) => [name, m.in, m.out, m.cr, m.cw, m.w1 ?? 0].join(':')).join(';');

/**
 * Records this task on the server, which picks its questions from the work done. File and command rules are matched
 * here first, so only counts and the ids of the rules that matched are sent: never a path or a command.
 * ask: false for a turn there is nothing to ask about; it is still recorded.
 * Offline, slow or revoked: no questions, the agent stops as usual, and the record waits for the next hook.
 */
async function sendTask(cfg, project, read, session, asked, task, ask) {
  let matched = [];
  if ((read.files.length || read.commandLines.length) && left() > 4300) {
    try {
      const { rules = [] } = (await call(cfg, 'GET', `/api/v1/rules?${new URLSearchParams({ project: project ?? '' })}`, null, Math.min(2500, left() - 4000))) ?? {};
      matched = matchRules(rules, read);
    } catch {}
  }
  session.matched = [...new Set([...session.matched, ...matched])].slice(-200);
  const q = new URLSearchParams({
    // A turn inside a skill's run counts for that skill, whether or not the turn called it.
    project: project ?? '', edits: String(read.edits), commands: String(read.commands), skills: [...new Set([...read.skills, ...(session.job ? [session.job] : [])])].join(','), mcps: read.mcps.join(','),
    errors: String(read.errors), retries: String(read.retries), interrupts: String(read.interrupts),
    tokens: String(read.tokens), minutes: String(read.minutes), matched: matched.join(','),
    s_edits: String(session.edits), s_commands: String(session.commands), s_skills: session.skills.join(','), s_mcps: (session.mcps ?? []).join(','),
    s_errors: String(session.errors), s_retries: String(session.retries), s_interrupts: String(session.interrupts),
    s_tokens: String(session.tokens), s_minutes: String(sessionMinutes(session)), s_matched: session.matched.join(','), s_tool_calls: String(session.toolCalls ?? 0),
    asked: asked.join(','), routine: session.routine ?? '', run: session.run ?? '', job: session.job ?? '', prompts: String(read.prompts ?? 0), sub_tokens: String(read.subTokens ?? 0),
    // One record per task: its id, and its tokens per model so the server can price it. Counts only.
    task, tool_calls: String(read.toolCalls), models: modelList(read.models),
  }).toString();
  // Written down first: a hook that is stopped while it waits for the server has lost nothing.
  const kept = keepTask(targetOf(cfg), task, q);
  try {
    const data = await call(cfg, 'GET', `/api/v1/questions?${q}${ask ? '' : '&ask=0'}`, null, Math.min(3000, left() - 800));
    dropTask(kept);
    return data;
  } catch (e) {
    if ([400, 401, 403, 404].includes(e.status)) dropTask(kept); // sending it again will not help
    return null;
  }
}

/** A cloud routine is named by its environment. A scheduled task of the desktop app names itself in its first prompt. */
const ROUTINE = process.env.CLAUDEQL_ROUTINE?.trim().slice(0, 80) || null;

/** Adds one turn to the session's running totals. */
function addTurn(s, read) {
  for (const k of ['edits', 'commands', 'errors', 'interrupts', 'tokens']) s[k] += read[k];
  s.toolCalls = (s.toolCalls ?? 0) + read.toolCalls;
  if (s.activeMs != null) s.activeMs += read.activeMs ?? 0;
  s.retries = Math.max(s.retries, read.retries);
  s.skills = [...new Set([...s.skills, ...read.skills])];
  s.mcps = [...new Set([...(s.mcps ?? []), ...read.mcps])];
  s.routine ??= ROUTINE ?? read.routine ?? null;
  // The skill that took over the session, and which of the session's runs this is: the same count the usage reader makes.
  for (const t of read.takeovers ?? []) {
    if (t.prompt) { if (light(s.job)) { s.job = null; s.runs = (s.runs ?? 0) + 1; } } else if (holdKind(s.job ?? null, t.skill, t.typed) === 'run') { s.job = t.skill; s.runs = (s.runs ?? 0) + 1; }
  }
  if (read.first) s.first ??= read.first;
  if (read.last) s.last = read.last;
}

/** Every transcript of the session's sub-agents: next to the session's own, and one folder deeper for the agents of a workflow. */
function subagentFiles(dir, depth = 0, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < 4) subagentFiles(p, depth + 1, out); } else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}
/**
 * What the session's sub-agents used since the last read. Their transcripts are files of their own, next to the session's.
 * Tokens, tool calls, failed calls and active time are added to the task; what they edited or ran is not asked about.
 * since: for a file seen for the first time when the session was already going on, only what is after this time.
 */
function addSubagents(transcript, state, read, ticks, since) {
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  state.subs ??= {};
  read.subTokens = 0;
  for (const file of subagentFiles(dir)) {
    const name = path.relative(dir, file).split(path.sep).join('/');
    const known = state.subs[name];
    try { if (known != null && fs.statSync(file).size === known) continue; } catch { continue; }
    const sub = readTranscript(file, known ?? 0, undefined, known == null && since ? { since } : {});
    state.subs[name] = sub.offset;
    read.tokens += sub.tokens;
    read.subTokens += sub.tokens;
    read.toolCalls += sub.toolCalls;
    read.errors += sub.errors;
    for (const t of sub.ticks) ticks.add(t);
    for (const [model, m] of Object.entries(sub.models)) {
      const t = read.models[model] ??= { in: 0, out: 0, cr: 0, cw: 0, w1: 0 };
      for (const k of ['in', 'out', 'cr', 'cw', 'w1']) t[k] = (t[k] ?? 0) + (m[k] ?? 0);
    }
  }
}
// Active time, as a task counts it. A session an older version began has none: the time from its first line to its last.
const sessionMinutes = (s) => (s.activeMs != null ? Math.round(s.activeMs / 60000) : s.first && s.last ? Math.round((s.last - s.first) / 60000) : 0);
const newSession = () => ({ edits: 0, commands: 0, errors: 0, interrupts: 0, tokens: 0, toolCalls: 0, activeMs: 0, retries: 0, skills: [], mcps: [], matched: [], first: null, last: null });

async function stop(input, cfg) {
  if (!input.session_id || !input.transcript_path) return null;
  const sid = input.session_id;
  const file = path.join(STATE_DIR, `${sid.replace(/[^\w-]/g, '')}.json`);
  const had = fs.existsSync(file);
  const state = readJsonFile(file, null) ?? { offset: 0, tasks: 0 };
  if (!state.project) {
    const names = projectNames();
    state.project = names.projectOf(input.cwd);
    names.save();
  }
  state.session ??= newSession();
  state.asked ??= [];
  // A sub-agent file with no place saved is new, and read whole. But for a session that was going on before its state
  // was, only what is after the last stop is this turn's.
  let since = 0;
  let size = 0;
  try { size = fs.statSync(input.transcript_path).size; } catch {}
  if (!had || size < state.offset) {
    // No state for a session that stopped before (the state was lost, or the session was copied from another one), or
    // a transcript that was written again. What is before the last stop was counted then: this task is what came after it.
    const mark = lastStop(input.transcript_path, sid);
    state.offset = mark?.offset ?? 0;
    if (mark) since = mark.at;
    if (mark && !had) {
      // The session so far, for its totals and for which run this is. None of it is counted as a task.
      const before = readTranscript(input.transcript_path, 0, undefined, { session: sid, until: mark.offset });
      addTurn(state.session, before);
      state.turn = before.turn;
      // Tasks 1, 2, 3... of this session are on the server already: these get names of their own.
      state.base = `r${Date.now().toString(36)}-`;
    }
  } else if (state.offset > 0 && !state.subs) {
    // The state of a version that did not read sub-agents: what they did before its last stop is not this turn's.
    try { since = state.at ?? fs.statSync(file).mtimeMs; } catch {}
  }
  // Lines of another session, copied in when this one was resumed or forked, are that session's.
  const read = readTranscript(input.transcript_path, state.offset, state.turn, { session: sid });
  state.offset = read.offset;
  state.turn = read.turn;
  const ticks = new Set(read.ticks);
  addSubagents(input.transcript_path, state, read, ticks, since);
  read.activeMs = activeMs(ticks);
  read.minutes = Math.round(read.activeMs / 60000);
  // A cloud run with no CLAUDEQL_ROUTINE: its opening prompt says which routine it is, once per session.
  if (CLOUD && !ROUTINE && !state.session.routine && !state.session.named && read.opening && left() > 4000) {
    state.session.named = true;
    read.routine ??= await routineByPrompt(cfg, call, read.opening, Math.min(1500, left() - 3000));
  }
  addTurn(state.session, read);
  state.session.run = `${sid}:${state.session.runs ?? 0}`;
  state.at = Date.now();

  if (state.pending) {
    const { ticket } = state.pending;
    delete state.pending;
    writeJsonFile(file, state);
    const t = readTicket(ticket);
    closeTicket(ticket);
    // The stop right after ours. If the tool was not used, the reply may hold an answer block. Never ask again from here.
    if (input.stop_hook_active) {
      // The answers first: they are what cannot be read again. They are written down before they are sent.
      if (t && !t.answered) {
        const answers = parseAnswers(input.last_assistant_message ?? read.lastText, t.questions.map((q) => q.id));
        if (answers?.length) await sendAnswers(cfg, { task_id: t.taskId, project: t.project, agent: 'claude-code', at: new Date().toISOString(), answers }, { deadline: DEADLINE - 3000 });
      }
      // What answering cost: the tokens of the turn we caused, per model. Counts only.
      if (t && read.tokens && left() > 700) {
        await call(cfg, 'POST', '/api/v1/asked', { task_id: t.taskId, tokens: read.tokens, models: modelList(read.models) }, Math.min(2500, left() - 400)).catch(() => {});
      }
      return null;
    }
  }
  // Every stop that used tokens is a task, asked about or not. A stop another hook held is not asked about again,
  // and neither is a turn that changed nothing.
  if (!read.tokens && !read.work) { writeJsonFile(file, state); return null; }
  state.tasks += 1;
  const taskId = `${sid}:${state.base ?? ''}${state.tasks}`;
  const ask = !input.stop_hook_active && Boolean(read.work);
  writeJsonFile(file, state);
  const data = await sendTask(cfg, state.project, read, state.session, state.asked, taskId, ask);
  if (!ask || !data?.questions?.length) { writeJsonFile(file, state); return null; }
  state.asked = [...new Set([...state.asked, ...data.questions.map((q) => q.id)])].slice(-200);
  const asked = { intro: data.intro ?? '', questions: data.questions, themes: data.themes ?? [] };
  const ticket = openTicket({ taskId, project: state.project, ...asked });
  state.pending = { ticket };
  writeJsonFile(file, state);
  return { decision: 'block', reason: stopReason(ticket, cfg.server, asked) };
}

const USAGE = fileURLToPath(new URL('./usage.mjs', import.meta.url));
/** Usage per day goes out in the background: the script itself sends at most every ten minutes. */
function sendUsage() {
  if (CLOUD) return;
  try { spawn(process.execPath, [USAGE], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch {}
}
/** In a cloud run the hook waits for it, with the time it has left once its own calls are done. */
function sendUsageNow() {
  const ms = left() - 600;
  if (!CLOUD || ms < 1500) return;
  try { spawnSync(process.execPath, [USAGE], { stdio: 'ignore', timeout: ms, windowsHide: true, env: { ...process.env, CLAUDEQL_USAGE_BUDGET_MS: String(ms - 400) } }); } catch {}
}

/** Campaigns that reached their goal since the last session. The server names each one once, and only to a machine with agent access. */
async function readyNote(cfg) {
  try {
    const { ready } = await call(cfg, 'POST', '/api/v1/ready', {}, 1500);
    if (!ready?.length) return null;
    const names = ready.map((c) => `"${c.name}" (${c.collected} runs, id ${c.id})`).join(', ');
    return {
      systemMessage: `ClaudeQL: ${ready.length === 1 ? 'a campaign has' : 'campaigns have'} enough data: ${ready.map((c) => c.name).join(', ')}. Ask /claudeql:why about ${ready.length === 1 ? 'it' : 'them'}.`,
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `ClaudeQL: these campaigns reached their goal and have not been read yet: ${names}. If the person asks about their Claude Code usage or about one of them, read its results with the claudeql campaigns tool (pass the id). Do not bring it up in the middle of unrelated work.` },
    };
  } catch { return null; }
}

async function sessionStart(cfg) {
  if (!cfg) return { systemMessage: 'ClaudeQL: set CLAUDEQL_URL and CLAUDEQL_TOKEN in your Claude Code settings' };
  cleanTickets();
  sendUsage();
  try {
    const cutoff = Date.now() - 14 * 86400000;
    for (const f of fs.readdirSync(STATE_DIR)) {
      const p = path.join(STATE_DIR, f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true });
    }
  } catch {}
  const note = await readyNote(cfg);
  // Tasks an earlier hook could not send.
  await replayTasks(cfg, targetOf(cfg), () => left() - (CLOUD ? 4000 : 1500)).catch(() => {});
  return note;
}

try {
  const input = await readStdin();
  const cfg = config();
  let out = null;
  if (input.hook_event_name === 'SessionStart') out = await sessionStart(cfg);
  else if (input.hook_event_name === 'Stop' && cfg) {
    sendUsage();
    // Tasks an earlier hook could not send go first, while this stop's own calls still have their time.
    await replayTasks(cfg, targetOf(cfg), () => left() - 5500).catch(() => {});
    out = await stop(input, cfg);
  }
  if (cfg) sendUsageNow();
  if (out) process.stdout.write(JSON.stringify(out));
} catch (e) {
  if (process.env.CLAUDEQL_DEBUG) console.error(e);
}
process.exit(0);
