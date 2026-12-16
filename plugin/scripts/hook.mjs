#!/usr/bin/env node
// The plugin's one hook.
// Stop, after a turn that changed things: holds the stop once with a ticket. The agent answers through the
// ClaudeQL tool, so the chat shows one line and two folded tool calls, not the questions and answers.
// Stop, right after that: closes the ticket. An answer block written in the reply still counts.
// It never asks twice in a row. Any failure ends quietly and lets Claude stop.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config, call, sendAnswers, readJsonFile, writeJsonFile, STATE_DIR } from '../lib/client.mjs';
import { readTranscript, matchRules, stopReason, parseAnswers } from '../lib/core.mjs';
import { openTicket, readTicket, closeTicket, cleanTickets } from '../lib/tickets.mjs';

async function readStdin() {
  let s = '';
  for await (const c of process.stdin) s += c;
  try { return JSON.parse(s || '{}'); } catch { return {}; }
}

/** The repository name from its git remote, or the folder name. */
function projectOf(cwd) {
  if (!cwd) return null;
  try {
    const url = execFileSync('git', ['-C', cwd, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const name = url.replace(/\.git$/, '').split(/[/:]/).filter(Boolean).pop();
    if (name) return name;
  } catch {}
  return path.basename(cwd);
}

/**
 * The server picks this task's questions from the work done. File and command rules are matched here first, so
 * only counts and the ids of the rules that matched are sent: never a path or a command.
 * Offline or revoked: none, and the agent stops as usual.
 */
async function questionsFor(cfg, project, read, session, asked, task) {
  try {
    let matched = [];
    if (read.files.length || read.commandLines.length) {
      const { rules = [] } = (await call(cfg, 'GET', `/api/v1/rules?${new URLSearchParams({ project: project ?? '' })}`, null, 3000)) ?? {};
      matched = matchRules(rules, read);
    }
    session.matched = [...new Set([...session.matched, ...matched])].slice(-200);
    const q = new URLSearchParams({
      project: project ?? '', edits: String(read.edits), commands: String(read.commands), skills: read.skills.join(','), mcps: read.mcps.join(','),
      errors: String(read.errors), retries: String(read.retries), interrupts: String(read.interrupts),
      tokens: String(read.tokens), minutes: String(read.minutes), matched: matched.join(','),
      s_edits: String(session.edits), s_commands: String(session.commands), s_skills: session.skills.join(','), s_mcps: (session.mcps ?? []).join(','),
      s_errors: String(session.errors), s_retries: String(session.retries), s_interrupts: String(session.interrupts),
      s_tokens: String(session.tokens), s_minutes: String(sessionMinutes(session)), s_matched: session.matched.join(','),
      asked: asked.join(','), routine: session.routine ?? '',
      // One record per task: its id, and its tokens per model so the server can price it. Counts only.
      task, tool_calls: String(read.toolCalls),
      models: Object.entries(read.models).slice(0, 8).map(([name, m]) => [name, m.in, m.out, m.cr, m.cw].join(':')).join(';'),
    });
    return await call(cfg, 'GET', `/api/v1/questions?${q}`, null, 3000);
  } catch {
    return null;
  }
}

/** A cloud routine is named by its environment. A scheduled task of the desktop app names itself in its first prompt. */
const ROUTINE = process.env.CLAUDEQL_ROUTINE?.trim().slice(0, 80) || null;

/** Adds one turn to the session's running totals. */
function addTurn(s, read) {
  for (const k of ['edits', 'commands', 'errors', 'interrupts', 'tokens']) s[k] += read[k];
  s.retries = Math.max(s.retries, read.retries);
  s.skills = [...new Set([...s.skills, ...read.skills])];
  s.mcps = [...new Set([...(s.mcps ?? []), ...read.mcps])];
  s.routine ??= ROUTINE ?? read.routine ?? null;
  if (read.first) s.first ??= read.first;
  if (read.last) s.last = read.last;
}
const sessionMinutes = (s) => (s.first && s.last ? Math.round((s.last - s.first) / 60000) : 0);
const newSession = () => ({ edits: 0, commands: 0, errors: 0, interrupts: 0, tokens: 0, retries: 0, skills: [], mcps: [], matched: [], first: null, last: null });

async function stop(input, cfg) {
  if (!input.session_id || !input.transcript_path) return null;
  const file = path.join(STATE_DIR, `${input.session_id.replace(/[^\w-]/g, '')}.json`);
  const state = readJsonFile(file, { offset: 0, tasks: 0 });
  state.project ??= projectOf(input.cwd);
  const read = readTranscript(input.transcript_path, state.offset);
  state.offset = read.offset;
  state.session ??= newSession();
  state.asked ??= [];
  addTurn(state.session, read);

  if (state.pending) {
    const { ticket } = state.pending;
    delete state.pending;
    writeJsonFile(file, state);
    const t = readTicket(ticket);
    closeTicket(ticket);
    // The stop right after ours. If the tool was not used, the reply may hold an answer block. Never ask again from here.
    if (input.stop_hook_active) {
      // What answering cost: the tokens of the turn we caused, per model. Counts only.
      if (t && read.tokens) {
        await call(cfg, 'POST', '/api/v1/asked', { task_id: t.taskId, tokens: read.tokens,
          models: Object.entries(read.models).slice(0, 8).map(([name, m]) => [name, m.in, m.out, m.cr, m.cw].join(':')).join(';') }).catch(() => {});
      }
      if (t && !t.answered) {
        const answers = parseAnswers(input.last_assistant_message ?? read.lastText, t.questions.map((q) => q.id));
        if (answers?.length) await sendAnswers(cfg, { task_id: t.taskId, project: t.project, agent: 'claude-code', at: new Date().toISOString(), answers });
      }
      return null;
    }
  }
  if (input.stop_hook_active || !read.work) { writeJsonFile(file, state); return null; }

  // Every stretch of work is a task, asked about or not.
  state.tasks += 1;
  const taskId = `${input.session_id}:${state.tasks}`;
  const data = await questionsFor(cfg, state.project, read, state.session, state.asked, taskId);
  if (!data?.questions?.length) { writeJsonFile(file, state); return null; }
  state.asked = [...new Set([...state.asked, ...data.questions.map((q) => q.id)])].slice(-200);
  const asked = { intro: data.intro ?? '', questions: data.questions, themes: data.themes ?? [] };
  const ticket = openTicket({ taskId, project: state.project, ...asked });
  state.pending = { ticket };
  writeJsonFile(file, state);
  return { decision: 'block', reason: stopReason(ticket, cfg.server, asked) };
}

/** Usage per day goes out in the background: the script itself sends at most once an hour. */
function sendUsage() {
  // A cloud run's machine is gone when the run ends: send before the hook returns, within the hook's own time limit.
  if (process.env.CLAUDEQL_ROUTINE || process.env.CLAUDE_CODE_REMOTE === 'true') {
    try { spawnSync(process.execPath, [fileURLToPath(new URL('./usage.mjs', import.meta.url))], { stdio: 'ignore', timeout: 6000, windowsHide: true }); } catch {}
    return;
  }
  try { spawn(process.execPath, [fileURLToPath(new URL('./usage.mjs', import.meta.url))], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch {}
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
  return readyNote(cfg);
}

try {
  const input = await readStdin();
  const cfg = config();
  let out = null;
  if (input.hook_event_name === 'SessionStart') out = await sessionStart(cfg);
  else if (input.hook_event_name === 'Stop' && cfg) { sendUsage(); out = await stop(input, cfg); }
  if (out) process.stdout.write(JSON.stringify(out));
} catch (e) {
  if (process.env.CLAUDEQL_DEBUG) console.error(e);
}
process.exit(0);
