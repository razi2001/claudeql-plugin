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
import { config, cloudCopyOnMachine, call, targetOf, sendAnswers, replayAnswers, readJsonFile, writeJsonFile, STATE_DIR, HOME,
  backingOff, noteFailure, mayNotice, setupProblem } from '../lib/client.mjs';
import { readTranscript, lastStop, lastPrompt, activeMs, matchRules, stopReason, parseAnswers, holdKind, light } from '../lib/core.mjs';
import { openTicket, readTicket, closeTicket, cleanTickets } from '../lib/tickets.mjs';
import { keepTask, dropTask, replayTasks } from '../lib/outbox.mjs';
import { projectNames } from '../lib/project.mjs';
import { routineByPrompt, readCloudSetupAt } from '../lib/routines.mjs';

// hooks.json gives the hook 10 seconds. Everything is done, and its answer written, this long after it started.
const DEADLINE = Date.now() + 8500;
const left = () => DEADLINE - Date.now();
/** A cloud run's machine is gone when the run ends: its usage is sent before the hook returns. */
const CLOUD = Boolean(process.env.CLAUDEQL_ROUTINE) || process.env.CLAUDE_CODE_REMOTE === 'true';
/** A run of claude -p or of the Agent SDK: a script reads its last reply, so its stop is never held. Cloud routines still are. */
const HEADLESS = /^sdk-/.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? '') && !CLOUD;
/** This plugin's name: claudeql, or claudeql-cloud for the cloud copy. Its skills are named after it. */
const PLUGIN = readJsonFile(fileURLToPath(new URL('../.claude-plugin/plugin.json', import.meta.url)), {})?.name ?? 'claudeql';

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
const RULES = path.join(HOME, 'rules.json');
const RULES_MS = 10 * 60000;
/** The file and command rules of a project, kept for ten minutes per server and project: a stop does not wait for them each time. */
async function rulesOf(cfg, to, project) {
  const key = `${to}|${project ?? ''}`;
  const cache = readJsonFile(RULES, {}) ?? {};
  const hit = cache[key];
  if (hit && Date.now() - hit.at < RULES_MS && Array.isArray(hit.rules)) return hit.rules;
  if (left() < 4300) return hit?.rules ?? [];
  try {
    const { rules = [] } = (await call(cfg, 'GET', `/api/v1/rules?${new URLSearchParams({ project: project ?? '' })}`, null, Math.min(2500, left() - 4000))) ?? {};
    const fresh = Object.fromEntries(Object.entries(readJsonFile(RULES, {}) ?? {}).filter(([, v]) => Date.now() - (v?.at ?? 0) < RULES_MS));
    try { writeJsonFile(RULES, { ...fresh, [key]: { at: Date.now(), rules } }); } catch {}
    return rules;
  } catch (e) { noteFailure(to, e); return hit?.rules ?? []; }
}

async function sendTask(cfg, project, read, session, asked, task, ask) {
  const to = targetOf(cfg);
  const away = backingOff(to);
  let matched = [];
  if ((read.files.length || read.commandLines.length) && !away) matched = matchRules(await rulesOf(cfg, to, project), read);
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
  const kept = keepTask(to, task, q);
  // A server that did not answer a moment ago is left alone: the record waits for a later hook.
  if (away) return null;
  try {
    const data = await call(cfg, 'GET', `/api/v1/questions?${q}${ask ? '' : '&ask=0'}`, null, Math.min(3000, left() - 800));
    dropTask(kept);
    return data;
  } catch (e) {
    noteFailure(to, e);
    if ([400, 401, 403].includes(e.status)) dropTask(kept); // sending it again will not help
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
 * What they did is the task's: tokens, tool calls, failed calls, active time, and what they edited, ran and used, so a task
 * whose work was done by sub-agents is asked about and measured as one whose agent did it.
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
    read.edits += sub.edits;
    read.commands += sub.commands;
    read.retries = Math.max(read.retries, sub.retries);
    read.skills = [...new Set([...read.skills, ...sub.skills])];
    read.mcps = [...new Set([...read.mcps, ...sub.mcps])];
    // Matched to rules on this machine only, never sent.
    read.files = [...new Set([...read.files, ...sub.files])];
    read.commandLines = [...new Set([...read.commandLines, ...sub.commandLines])];
    for (const t of sub.ticks) ticks.add(t);
    for (const [model, m] of Object.entries(sub.models)) {
      const t = read.models[model] ??= { in: 0, out: 0, cr: 0, cw: 0, w1: 0 };
      for (const k of ['in', 'out', 'cr', 'cw', 'w1']) t[k] = (t[k] ?? 0) + (m[k] ?? 0);
    }
  }
  read.work = read.edits + read.commands + read.skills.length + read.mcps.length + read.interrupts;
}
// Active time, as a task counts it. A session an older version began has none: the time from its first line to its last.
const sessionMinutes = (s) => (s.activeMs != null ? Math.round(s.activeMs / 60000) : s.first && s.last ? Math.round((s.last - s.first) / 60000) : 0);
const newSession = () => ({ edits: 0, commands: 0, errors: 0, interrupts: 0, tokens: 0, toolCalls: 0, activeMs: 0, retries: 0, skills: [], mcps: [], matched: [], first: null, last: null });

/**
 * One Stop of a session at a time: two copies of the plugin in one session (an old setup and the cloud copy) would
 * otherwise each write its state over the other's. Returns a function that lets it go, or null when another holds it.
 */
async function lockSession(file) {
  const lock = file.replace(/\.json$/, '.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const until = Date.now() + 2000;
  for (;;) {
    try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); return () => { try { fs.rmSync(lock, { force: true }); } catch {} }; } catch {}
    // A lock left by a hook that was stopped is taken away: no hook lives longer than ten seconds.
    try { if (Date.now() - fs.statSync(lock).mtimeMs > 15000) { fs.rmSync(lock, { force: true }); continue; } } catch { continue; }
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function stop(input, cfg) {
  if (!input.session_id || !input.transcript_path) return null;
  const sid = input.session_id;
  const file = path.join(STATE_DIR, `${sid.replace(/[^\w-]/g, '')}.json`);
  const release = await lockSession(file);
  if (!release) return null;
  try { return await stopLocked(input, cfg, file); } finally { release(); }
}

async function stopLocked(input, cfg, file) {
  const sid = input.session_id;
  const to = targetOf(cfg);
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
    // A session that never stopped under this plugin, such as one from before it was installed: the task is the last prompt and what followed.
    const start = mark?.offset ?? (had ? 0 : lastPrompt(input.transcript_path, sid));
    state.offset = start;
    if (mark) since = mark.at;
    if (!had && start > 0) {
      // The session so far, for its totals and for which run this is. None of it is counted as a task.
      const before = readTranscript(input.transcript_path, 0, undefined, { session: sid, until: start });
      addTurn(state.session, before);
      state.turn = before.turn;
      if (!mark) since = before.last ?? 0;
      // Tasks 1, 2, 3... of this session are on the server already: these get names of their own.
      if (mark) state.base = `r${Date.now().toString(36)}-`;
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
  state.at = Date.now();

  let ask = !input.stop_hook_active && Boolean(read.work) && !HEADLESS;
  if (state.pending) {
    // The turn right after ours: the agent answered. Never ask again from here.
    const { ticket } = state.pending;
    delete state.pending;
    writeJsonFile(file, state);
    const t = readTicket(ticket);
    closeTicket(ticket);
    const away = backingOff(to);
    // If the tool was not used, the reply may hold an answer block. They are written down before they are sent.
    if (input.stop_hook_active && t && !t.answered) {
      const answers = parseAnswers(input.last_assistant_message ?? read.lastText, t.questions.map((q) => q.id), t.questions.map((q) => q.kind));
      if (answers?.length) {
        const r = await sendAnswers(cfg, { task_id: t.taskId, project: t.project, agent: 'claude-code', at: new Date().toISOString(), answers }, { deadline: away ? 0 : DEADLINE - 3000 });
        if (r.error) noteFailure(to, r.error);
      }
    }
    // Answering is not work. A turn that did more than answer, such as edits made after the stop or the person's next
    // prompt after an Esc, is a task of its own, never asked about. A turn that only answered is what asking cost.
    if (!(read.edits + read.commands + read.skills.length + read.mcps.length)) {
      if (t && read.tokens && !away && left() > 700) {
        await call(cfg, 'POST', '/api/v1/asked', { task_id: t.taskId, tokens: read.tokens, models: modelList(read.models) }, Math.min(2500, left() - 400)).catch((e) => noteFailure(to, e));
      }
      return null;
    }
    ask = false;
  }
  // A cloud run with no CLAUDEQL_ROUTINE: its opening prompt says which routine it is, once per session.
  if (CLOUD && !ROUTINE && !state.session.routine && !state.session.named && read.opening && left() > 4000 && !backingOff(to)) {
    state.session.named = true;
    read.routine ??= await routineByPrompt(cfg, call, read.opening, Math.min(1500, left() - 3000));
  }
  addTurn(state.session, read);
  state.session.run = `${sid}:${state.session.runs ?? 0}`;

  // Every stop that used tokens is a task, asked about or not. A stop another hook held is not asked about again,
  // and neither is a turn that changed nothing.
  if (!read.tokens && !read.work) { writeJsonFile(file, state); return null; }
  state.tasks += 1;
  const taskId = `${sid}:${state.base ?? ''}${state.tasks}`;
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
/** In a cloud run the hook waits for it, with the time it has left once its own calls are done. The script sends at most every two minutes, and always at the session's end. */
function sendUsageNow(force = false) {
  const ms = left() - 600;
  if (!CLOUD || ms < 1500) return;
  try {
    spawnSync(process.execPath, [USAGE], { stdio: 'ignore', timeout: ms, windowsHide: true,
      env: { ...process.env, CLAUDEQL_USAGE_BUDGET_MS: String(ms - 400), ...(force ? { CLAUDEQL_USAGE_FORCE: '1' } : {}) } });
  } catch {}
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Campaigns that reached their goal since the last session. The server names each one once, and only to a machine with agent access. */
async function readyNote(cfg, notices) {
  try {
    const { ready } = await call(cfg, 'POST', '/api/v1/ready', {}, 1500);
    if (!ready?.length) return null;
    const names = ready.map((c) => `"${c.name}" (${plural(c.collected, 'task')}, id ${c.id})`).join(', ');
    return {
      systemMessage: `ClaudeQL: ${ready.length === 1 ? 'a campaign has' : 'campaigns have'} enough data: ${ready.map((c) => c.name).join(', ')}. Ask /${PLUGIN}:why about ${ready.length === 1 ? 'it' : 'them'}.`,
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `ClaudeQL: these campaigns reached their goal and have not been read yet: ${names}. If the person asks about their Claude Code usage or about one of them, read its results with the claudeql campaigns tool (pass the id). Do not bring it up in the middle of unrelated work.` },
    };
  } catch (e) {
    noteFailure(targetOf(cfg), e);
    if (e.status === 401) notices.push(['refused', 'ClaudeQL: the token was refused. Make a new one in Settings > Machines and set it as CLAUDEQL_TOKEN.']);
    // A URL with a wrong path gets a 404 for a route every ClaudeQL server has.
    else if (e.status === 'bad-reply' || e.status === 404) notices.push(['bad-reply', `ClaudeQL: ${cfg.url} does not answer as ClaudeQL does. Check CLAUDEQL_URL.`]);
    return null;
  }
}

/** When 0.18.3 was released: a cloud copy saved before it never updates, and prints a setup line on machines. */
const CLOUD_COPY_FIXED = Date.parse('2026-12-20T13:35:05Z');

/** Setup notices show at the start of a session only, at most once a day: never at resume, compact or clear. */
function noticeOut(out, notices, input) {
  const startup = !input.source || input.source === 'startup';
  const lines = notices.filter(([key, , opts]) => startup && mayNotice(key, opts)).map(([, line]) => line);
  if (!lines.length) return out;
  return { ...(out ?? {}), systemMessage: [...lines, ...(out?.systemMessage ? [out.systemMessage] : [])].join('\n') };
}

async function sessionStart(cfg, input) {
  const notices = [];
  if (!cfg) {
    // The cloud copy on a machine has nothing to do and nothing to ask for: the machine's own plugin counts the session.
    if (cloudCopyOnMachine()) return null;
    notices.push(setupProblem() === 'bad-url'
      ? ['setup-bad-url', 'ClaudeQL: CLAUDEQL_URL must start with https:// (or http://). Fix it in your Claude Code settings.']
      : ['setup-missing', 'ClaudeQL: set CLAUDEQL_URL and CLAUDEQL_TOKEN in your Claude Code settings.']);
    return noticeOut(null, notices, input);
  }
  cleanTickets();
  sendUsage();
  try {
    const cutoff = Date.now() - 14 * 86400000;
    for (const f of fs.readdirSync(STATE_DIR)) {
      const p = path.join(STATE_DIR, f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true });
    }
  } catch {}
  if (!CLOUD) {
    const setupAt = readCloudSetupAt(HOME);
    if (setupAt && Date.parse(setupAt) < CLOUD_COPY_FIXED) notices.push(['cloud-copy', 'ClaudeQL: your cloud copy is out of date. Ask Claude to run the cloud setup again.', { version: setupAt }]);
  }
  const to = targetOf(cfg);
  if (backingOff(to)) return noticeOut(null, notices, input);
  // A scheduled routine or a script has nobody to read the note: asking would use up the one time this person is told.
  const note = HEADLESS || ROUTINE ? null : await readyNote(cfg, notices);
  // Tasks and answers an earlier hook could not send.
  if (!backingOff(to)) {
    await replayAnswers(cfg, to, () => left() - (CLOUD ? 5000 : 3000)).catch(() => {});
    await replayTasks(cfg, to, () => left() - (CLOUD ? 4000 : 1500), { onError: (e) => noteFailure(to, e) }).catch(() => {});
  }
  return noticeOut(note, notices, input);
}

try {
  const input = await readStdin();
  const cfg = config();
  let out = null;
  if (input.hook_event_name === 'SessionStart') out = await sessionStart(cfg, input);
  else if (input.hook_event_name === 'Stop' && cfg) {
    sendUsage();
    const to = targetOf(cfg);
    if (!backingOff(to)) {
      // Tasks and answers an earlier hook could not send go first, while this stop's own calls still have their time.
      await replayAnswers(cfg, to, () => left() - 6500).catch(() => {});
      await replayTasks(cfg, to, () => left() - 5500, { onError: (e) => noteFailure(to, e) }).catch(() => {});
    }
    out = await stop(input, cfg);
  }
  // The end of a cloud session: what is left of its usage goes now, as its machine goes away.
  if (cfg) sendUsageNow(input.hook_event_name === 'SessionEnd');
  if (out) process.stdout.write(JSON.stringify(out));
} catch (e) {
  if (process.env.CLAUDEQL_DEBUG) console.error(e);
}
process.exit(0);
