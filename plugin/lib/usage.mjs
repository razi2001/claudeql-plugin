// Usage per day, read from the transcripts Claude Code keeps on this machine.
// Only counts and names come out: tokens by model, sessions, minutes, tool calls, skills and MCP servers.
// Never a prompt, a path or a command.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EDIT_TOOLS, COMMAND_TOOLS, mcpServer, BUILT_IN_COMMANDS, COMMAND_NAME } from './core.mjs';

const CHUNK = 4 * 1024 * 1024;
/** Two lines of one session further apart than this are not counted as active time. */
const IDLE_MS = 5 * 60000;
const REFUSED = "doesn't want to proceed";
/** How the desktop app opens a run of a scheduled task: the task's name is in the first prompt. */
const SCHEDULED = /^\s*<scheduled-task name="([^"]{1,120})"/;

export const transcriptsRoot = () => process.env.CLAUDEQL_TRANSCRIPTS
  ?? path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'projects');

/** Where the Claude desktop app keeps its Code sessions, per platform. Each session file lists its connectors by id and name. */
function appSessionDirs() {
  if (process.env.CLAUDEQL_APP_SESSIONS) return [process.env.CLAUDEQL_APP_SESSIONS];
  const home = os.homedir();
  const out = [path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions'), path.join(home, '.config', 'Claude', 'claude-code-sessions')];
  if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, 'Claude', 'claude-code-sessions'));
  const local = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Claude-Data');
  try { for (const d of fs.readdirSync(local)) out.push(path.join(local, d, 'claude-code-sessions')); } catch {}
  return out;
}

/**
 * The names of this person's claude.ai connectors, as { 'connector-<start of the id>': name }.
 * A transcript only has the id; the desktop app's session files have both. Best effort: no file, no names.
 * wanted: the keys to look for. Reading stops once each has a name, newest sessions first.
 */
export function connectorNames(wanted, limit = 300) {
  const files = [];
  const walk = (dir, depth) => {
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 3) walk(full, depth + 1); } else if (/^local_.*\.json$/.test(e.name)) {
        try { files.push([fs.statSync(full).mtimeMs, full]); } catch {}
      }
    }
  };
  for (const d of appSessionDirs()) walk(d, 0);
  const names = {};
  for (const [, file] of files.sort((a, b) => b[0] - a[0]).slice(0, limit)) {
    if (![...wanted].some((k) => !names[k])) break;
    try {
      const list = JSON.parse(fs.readFileSync(file, 'utf8')).remoteMcpServersConfig;
      for (const c of Array.isArray(list) ? list : []) {
        const key = typeof c?.uuid === 'string' && `connector-${c.uuid.slice(0, 8).toLowerCase()}`;
        if (key && wanted.has(key) && typeof c.name === 'string' && c.name.trim() && !names[key]) names[key] = c.name.trim().slice(0, 40);
      }
    } catch {}
  }
  return names;
}

/** The local calendar day of a time, as YYYY-MM-DD. */
export function dayOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/** Local midnight, `back` days before the day of `ms`. */
export function dayStart(ms, back = 0) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime();
}

/** The transcript files changed since `sinceMs`, sub-agent transcripts included. */
export function listTranscripts(root, sinceMs) {
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 4) walk(p, depth + 1); continue; }
      if (!e.name.endsWith('.jsonl')) continue;
      try { if (fs.statSync(p).mtimeMs >= sinceMs) out.push(p); } catch {}
    }
  };
  walk(root, 0);
  return out;
}

function eachLine(file, fn) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return; }
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(CHUNK, Math.max(size, 1)));
    let pos = 0;
    let rest = '';
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (!n) break;
      pos += n;
      const lines = (rest + buf.subarray(0, n).toString('utf8')).split('\n');
      rest = lines.pop();
      for (const l of lines) fn(l);
    }
    if (rest) fn(rest);
  } finally { fs.closeSync(fd); }
}

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((c) => (typeof c === 'string' ? c : c?.text ?? '')).join('\n') : '');

/**
 * One row per day and project since `sinceMs`:
 * { day, project, sessions, minutes, tool_calls, edits, commands, errors, models: { name: { in, out, cr, cw } }, skills: { name: uses }, mcps: { name: uses }, mcp_tools: { connector: [a few tool names] },
 *   skill_models: { skill: { model: { in, out, cr, cw } } }, skill_seconds: { skill: seconds it ran },
 *   routines: { name: { runs, minutes, models: { model: { in, out, cr, cw } } } } }
 * projectOf turns a working folder into the project's name.
 * routine: the name of the routine every session here belongs to, for a cloud run that has no marker of its own.
 * A scheduled task of the desktop app names itself in its first prompt.
 */
export function dailyUsage(files, sinceMs, projectOf = (cwd) => (cwd ? path.basename(cwd) : null), { routine = null } = {}) {
  const rows = new Map();
  const counted = new Set(); // a resumed session repeats earlier messages: each message id counts once
  const last = new Map(); // day|project|session -> the time of its last line
  const projects = new Map();
  const running = new Map(); // session -> the skill its current turn is running
  const routineOf = new Map(); // session -> the routine that started it
  const perSession = new Map(); // day|project|session -> { key, session, ms, models }
  const part = (sk, key, session) => { let p = perSession.get(sk); if (!p) perSession.set(sk, p = { key, session, ms: 0, models: {} }); return p; };
  const bump = (o, k, n = 1) => { o[k] = (o[k] ?? 0) + n; };
  // The time a skill ran: the working time between its start and the person's next prompt. Waiting for the person is not in it.
  const spend = (r, turn, gap) => { const skill = running.get(turn); if (skill && gap) bump(r.skill_ms ??= {}, skill, gap); };
  for (const file of files) {
    eachLine(file, (line) => {
      const isUser = line.includes('"type":"user"');
      if (!isUser && !line.includes('"type":"assistant"')) return;
      let o;
      try { o = JSON.parse(line); } catch { return; }
      const at = Date.parse(o.timestamp);
      if (!at || at < sinceMs) return;
      if (!projects.has(o.cwd)) projects.set(o.cwd, projectOf(o.cwd) || 'unknown');
      const project = projects.get(o.cwd);
      const day = dayOf(at);
      const key = `${day}|${project}`;
      let r = rows.get(key);
      if (!r) rows.set(key, r = { day, project, sessions: new Set(), ms: 0, tool_calls: 0, edits: 0, commands: 0, errors: 0, models: {}, skills: {}, mcps: {} });
      const session = o.sessionId ?? file;
      r.sessions.add(session);
      const sk = `${key}|${session}`;
      const before = last.get(sk);
      const gap = before && at > before && at - before <= IDLE_MS ? at - before : 0;
      r.ms += gap;
      if (gap) part(sk, key, session).ms += gap;
      if (!before || at > before) last.set(sk, at);
      const content = o.message?.content;
      const turn = `${session}|${o.agentId ?? ''}`;
      if (isUser) {
        const text = textOf(content);
        // A new prompt from the person ends the skill of the turn before. Tool results and the app's own notes do not.
        const note = /^\s*<(?!command-)[a-z-]+[ >]/.test(text); // a task notification, a reminder: written by the app
        const prompt = !o.isMeta && !note && !(Array.isArray(content) && content.every((c) => c?.type === 'tool_result'));
        if (prompt) running.delete(turn);
        else spend(r, turn, gap);
        if (!routineOf.has(session)) { const m = SCHEDULED.exec(text); if (m) routineOf.set(session, m[1].trim().slice(0, 80)); }
        if (/^\s*<command-(?:name|message)>/.test(text)) for (const m of text.matchAll(COMMAND_NAME)) if (!BUILT_IN_COMMANDS.has(m[1])) { bump(r.skills, m[1].slice(0, 80)); running.set(turn, m[1].slice(0, 80)); }
        if (Array.isArray(content)) for (const c of content) if (c?.type === 'tool_result' && c.is_error && !textOf(c.content).includes(REFUSED)) r.errors++;
        return;
      }
      spend(r, turn, gap);
      const u = o.message?.usage;
      const id = o.message?.id;
      const model = o.message?.model;
      if (u && typeof model === 'string' && !model.startsWith('<') && !(id && counted.has(id))) {
        if (id) counted.add(id);
        const m = r.models[model.slice(0, 60)] ??= { in: 0, out: 0, cr: 0, cw: 0 };
        m.in += u.input_tokens ?? 0;
        m.out += u.output_tokens ?? 0;
        m.cr += u.cache_read_input_tokens ?? 0;
        m.cw += u.cache_creation_input_tokens ?? 0;
        const pm = part(sk, key, session).models[model.slice(0, 60)] ??= { in: 0, out: 0, cr: 0, cw: 0 };
        pm.in += u.input_tokens ?? 0;
        pm.out += u.output_tokens ?? 0;
        pm.cr += u.cache_read_input_tokens ?? 0;
        pm.cw += u.cache_creation_input_tokens ?? 0;
        // What the model used while a skill was running, from the skill's start to the person's next prompt.
        const skill = running.get(turn);
        if (skill) {
          const k = ((r.skill_models ??= {})[skill] ??= {})[model.slice(0, 60)] ??= { in: 0, out: 0, cr: 0, cw: 0 };
          k.in += u.input_tokens ?? 0;
          k.out += u.output_tokens ?? 0;
          k.cr += u.cache_read_input_tokens ?? 0;
          k.cw += u.cache_creation_input_tokens ?? 0;
        }
      }
      if (!Array.isArray(content)) return;
      for (const c of content) {
        if (c?.type !== 'tool_use' || typeof c.name !== 'string') continue;
        if (c.name.startsWith('mcp__')) {
          const server = mcpServer(c.name);
          if (!server) continue;
          bump(r.mcps, server.slice(0, 80));
          // A connector has no name: a few of its tools help the team recognise it.
          if (server.startsWith('connector-')) {
            const seen = (r.mcp_tools ??= {})[server] ??= [];
            const tool = c.name.split('__').slice(2).join('__').slice(0, 60);
            if (tool && seen.length < 4 && !seen.includes(tool)) seen.push(tool);
          }
        } else if (c.name === 'Skill') {
          if (typeof c.input?.skill === 'string') { bump(r.skills, c.input.skill.slice(0, 80)); running.set(turn, c.input.skill.slice(0, 80)); }
        } else if (EDIT_TOOLS.has(c.name)) r.edits++;
        else if (COMMAND_TOOLS.has(c.name)) r.commands++;
        r.tool_calls++;
      }
    });
  }
  // What each routine used: the sessions it started, whole. A run counts once, on its first day.
  const counted1 = new Set();
  for (const p of [...perSession.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    const name = routine ?? routineOf.get(p.session);
    if (!name) continue;
    const rr = (rows.get(p.key).routines ??= {})[name] ??= { runs: 0, ms: 0, models: {} };
    if (!counted1.has(p.session)) { counted1.add(p.session); rr.runs += 1; }
    rr.ms += p.ms;
    for (const [model, m] of Object.entries(p.models)) {
      const t = rr.models[model] ??= { in: 0, out: 0, cr: 0, cw: 0 };
      for (const k of ['in', 'out', 'cr', 'cw']) t[k] += m[k];
    }
  }
  for (const r of rows.values()) for (const rr of Object.values(r.routines ?? {})) { rr.minutes = Math.round(rr.ms / 60000); delete rr.ms; }
  return [...rows.values()].map(({ sessions, ms, skill_ms, ...r }) => ({ ...r, sessions: sessions.size, minutes: Math.round(ms / 60000),
    ...(skill_ms ? { skill_seconds: Object.fromEntries(Object.entries(skill_ms).map(([k, v]) => [k, Math.round(v / 1000)])) } : {}) }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.project.localeCompare(b.project));
}
