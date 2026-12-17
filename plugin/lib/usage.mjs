// Usage per day, read from the transcripts Claude Code keeps on this machine.
// Only counts and names come out: tokens by model, sessions, minutes, tool calls, skills and MCP servers.
// Never a prompt, a path or a command.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { hourWrites, EDIT_TOOLS, COMMAND_TOOLS, mcpServer, BUILT_IN_COMMANDS, COMMAND_NAME, SCHEDULED, CONTINUED, neutralTool, takesOver, holdKind, light, personPrompt } from './core.mjs';

const CHUNK = 4 * 1024 * 1024;
/** Two lines of one session further apart than this are not counted as active time. */
const IDLE_MS = 5 * 60000;
const REFUSED = "doesn't want to proceed";
const INTERRUPTED = '[Request interrupted by user';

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

/**
 * The transcript files of every session that changed since `sinceMs`. A session is its own file plus the files of its
 * sub-agents, in a folder named after it: when one of them changed, all are read, so a run is always counted whole.
 */
export function listTranscripts(root, sinceMs) {
  const groups = new Map(); // project folder + session -> { files, fresh }
  const walk = (dir, depth, session) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      // Depth 1 is a project folder: what is in it belongs to the session it is named after.
      const key = depth === 1 ? path.join(dir, e.name.replace(/\.jsonl$/, '')) : session;
      if (e.isDirectory()) { if (depth < 6) walk(p, depth + 1, key); continue; } // a workflow's agents sit four folders down
      if (!e.name.endsWith('.jsonl')) continue;
      let g = groups.get(key ?? p);
      if (!g) groups.set(key ?? p, g = { files: [], fresh: false });
      g.files.push(p);
      try { if (fs.statSync(p).mtimeMs >= sinceMs) g.fresh = true; } catch {}
    }
  };
  walk(root, 0, null);
  return [...groups.values()].filter((g) => g.fresh).flatMap((g) => g.files);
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

const SUB = `${path.sep}subagents${path.sep}`;
/** A skill whose call takes longer than this to return ran apart, in a fork: it ends when it returns. */
const FORK_MS = 5000;
/** Active time is counted in steps of this many milliseconds. */
const TICK = 10000;
const tokensOf = (u) => (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
const addUsage = (into, model, u) => {
  const m = into[model] ??= { in: 0, out: 0, cr: 0, cw: 0, w1: 0 };
  m.in += u.input_tokens ?? 0; m.out += u.output_tokens ?? 0; m.cr += u.cache_read_input_tokens ?? 0; m.cw += u.cache_creation_input_tokens ?? 0; m.w1 += hourWrites(u);
};

/**
 * Reads the transcripts and returns { rows, runs }.
 *
 * rows: one per day and project since `sinceMs`:
 * { day, project, sessions, minutes, tool_calls, edits, commands, errors, models: { name: { in, out, cr, cw, w1 } } (w1: the part of cw written for an hour), skills: { name: uses }, mcps: { name: uses }, mcp_tools: { connector: [a few tool names] },
 *   skill_models: { skill: { model: { in, out, cr, cw } } }, skill_seconds: { skill: seconds it ran },
 *   routines: { name: { runs, minutes, models } }, hours: { 'HH': { models, minutes, tool_calls, errors } } }
 *
 * runs: one per stretch of a session, for every session that has a line since `sinceMs`, each counted whole:
 * { id: 'session:n', session, project, skill, routine, start, end, day, minutes, turns, tool_calls, edits, commands, errors, interrupts,
 *   subagents, compactions, models, sub_tokens, steps: { skill: uses }, mcps: { name: uses } }
 * A run starts when a skill takes over the session (see takesOver) and ends when another does, or with the session.
 * What came before the first skill, or a session with none, is a run with no skill.
 *
 * What a skill used: everything in its run, its sub-agents included. A skill called as a step also counts its own turn.
 * projectOf turns a working folder into the project's name.
 * routine: the name of the routine every session here belongs to, for a cloud run that has no marker of its own.
 */
export function collectUsage(files, sinceMs, projectOf = (cwd) => (cwd ? path.basename(cwd) : null), { routine = null } = {}) {
  const rows = new Map();
  const counted = new Set(); // a resumed session repeats earlier messages: each message id counts once
  const lines = new Set(); // a forked session copies earlier lines whole: each line counts once
  const projects = new Map();
  const sessions = new Map();
  const bump = (o, k, n = 1) => { o[k] = (o[k] ?? 0) + n; };
  const session = (id) => {
    let s = sessions.get(id);
    if (!s) sessions.set(id, s = { id, runs: [], cur: null, step: null, sticky: false, pending: null, turn: null, skillsThisTurn: 0, callsThisTurn: 0, timeline: [], routine: null, ticks: new Map(), parts: new Map(), inScope: false });
    return s;
  };
  const newRun = (s, skill, at, project) => {
    const run = { n: s.runs.length, skill, project, start: at, end: at, ms: 0, turns: 0, tool_calls: 0, edits: 0, commands: 0, errors: 0, interrupts: 0,
      compactions: 0, models: {}, sub_tokens: 0, steps: {}, mcps: {}, agents: new Set() };
    s.runs.push(run);
    s.cur = run;
    return run;
  };
  const mark = (s, at) => s.timeline.push({ at, run: s.cur, step: s.step });
  /** The run and the step a moment of the session belongs to: a sub-agent's line is counted where its parent was. */
  const where = (s, at, project) => {
    const t = s.timeline;
    let lo = 0;
    let hi = t.length - 1;
    let hit = null;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (t[mid].at <= at) { hit = t[mid]; lo = mid + 1; } else hi = mid - 1; }
    if (hit) return hit;
    return { run: s.runs[0] ?? newRun(s, null, at, project), step: null };
  };
  /**
   * A skill was called on the session's own thread. One that opens the turn may start a run or a phase of the run;
   * any other is a step, counted until the next skill, the person's next prompt, or its own return when it ran in a fork.
   */
  const called = (s, name, at, project, typed, callId = null) => {
    const opens = typed ? s.skillsThisTurn === 0 : takesOver(s.skillsThisTurn, s.callsThisTurn);
    s.skillsThisTurn++;
    const kind = opens ? holdKind(s.cur.skill, name, typed) : 'step';
    const before = { step: s.step, sticky: s.sticky };
    if (kind === 'run') {
      // The turn the skill opens is its own: the prompt that asked for it, and the message that called it.
      const from = s.cur;
      const t = s.turn;
      s.step = null;
      s.sticky = false;
      const run = newRun(s, name, t?.start ?? at, project);
      if (t) {
        for (const k of ['turns', 'tool_calls', 'edits', 'commands', 'errors', 'interrupts']) { from[k] -= t[k]; run[k] += t[k]; }
        for (const [model, m] of Object.entries(t.models)) {
          const a = from.models[model];
          const b = run.models[model] ??= { in: 0, out: 0, cr: 0, cw: 0, w1: 0 };
          for (const k of ['in', 'out', 'cr', 'cw', 'w1']) { a[k] -= m[k]; b[k] += m[k]; }
          if (!(a.in + a.out + a.cr + a.cw)) delete from.models[model];
        }
        if (from.end > t.start) from.end = Math.max(from.start, t.start);
        s.turn = null;
      }
    } else if (kind === 'same') { s.step = null; s.sticky = false; } else { s.step = name; s.sticky = kind === 'phase'; bump(s.cur.steps, name); }
    s.pending = callId && kind === 'step' ? { id: callId, at, before } : null;
    mark(s, at);
  };
  const part = (s, key) => { let p = s.parts.get(key); if (!p) s.parts.set(key, p = { key, ms: 0, models: {} }); return p; };

  // A session's own file first: where its sub-agents count depends on what it was doing at the time.
  const ordered = [...files].sort((a, b) => Number(a.includes(SUB)) - Number(b.includes(SUB)));
  for (const file of ordered) {
    eachLine(file, (line) => {
      if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) return;
      let o;
      try { o = JSON.parse(line); } catch { return; }
      // The line's own type decides: a tool call can hold "type":"user" in what it was given.
      const isUser = o.type === 'user';
      if (!isUser && o.type !== 'assistant') return;
      const at = Date.parse(o.timestamp);
      if (!at) return;
      if (o.uuid) { if (lines.has(o.uuid)) return; lines.add(o.uuid); }
      const scope = at >= sinceMs;
      if (!projects.has(o.cwd)) projects.set(o.cwd, projectOf(o.cwd) || 'unknown');
      const project = projects.get(o.cwd);
      const s = session(o.sessionId ?? file);
      const side = Boolean(o.isSidechain || o.agentId);
      if (!side && !s.cur) { newRun(s, null, at, project); mark(s, at); }
      const ctx = side ? where(s, at, project) : { run: s.cur, step: s.step };
      let run = ctx.run;
      if (at < run.start) run.start = at;
      if (at > run.end) run.end = at;
      if (side && o.agentId) run.agents.add(o.agentId);

      const day = dayOf(at);
      const key = `${day}|${project}`;
      const hour = String(new Date(at).getHours()).padStart(2, '0');
      let r = null;
      let h = null;
      if (scope) {
        s.inScope = true;
        r = rows.get(key);
        if (!r) rows.set(key, r = { day, project, sessions: new Set(), ms: 0, tool_calls: 0, edits: 0, commands: 0, errors: 0, models: {}, skills: {}, mcps: {}, hours: {} });
        r.sessions.add(s.id);
        h = r.hours[hour] ??= { models: {}, ms: 0, tool_calls: 0, errors: 0 };
      }
      const tick = Math.floor(at / TICK);
      if (!s.ticks.has(tick)) s.ticks.set(tick, scope ? { key, hour } : null);

      const content = o.message?.content;
      if (isUser) {
        const text = textOf(content);
        if (!side) {
          if (o.isCompactSummary || text.trimStart().startsWith(CONTINUED)) run.compactions++;
          if (personPrompt(o, content, text)) {
            // A new prompt from the person ends the step of the turn before. The run goes on, unless a light skill held it.
            if (light(s.cur.skill)) { s.step = null; s.sticky = false; run = newRun(s, null, at, project); mark(s, at); }
            run.turns++;
            s.turn = { start: at, turns: 1, tool_calls: 0, edits: 0, commands: 0, errors: 0, interrupts: 0, models: {} };
            s.skillsThisTurn = 0;
            s.callsThisTurn = 0;
            if (s.step && !s.sticky) { s.step = null; mark(s, at); }
          }
          if (!s.routine) { const m = SCHEDULED.exec(text); if (m) s.routine = m[1].trim().slice(0, 80); }
          if (/^\s*<command-(?:name|message)>/.test(text)) {
            for (const m of text.matchAll(COMMAND_NAME)) {
              if (BUILT_IN_COMMANDS.has(m[1])) continue;
              const name = m[1].slice(0, 80);
              if (r) bump(r.skills, name);
              called(s, name, at, project, true);
            }
          }
        }
        const t = side ? null : s.turn;
        if (text.includes(INTERRUPTED)) { run.interrupts++; if (t) t.interrupts++; }
        if (Array.isArray(content)) {
          for (const c of content) {
            if (c?.type !== 'tool_result') continue;
            if (!side && s.pending && c.tool_use_id === s.pending.id) {
              if (at - s.pending.at > FORK_MS) { s.step = s.pending.before.step; s.sticky = s.pending.before.sticky; mark(s, at); }
              s.pending = null;
            }
            if (!c.is_error) continue;
            if (textOf(c.content).includes(REFUSED)) { run.interrupts++; if (t) t.interrupts++; continue; }
            run.errors++;
            if (t) t.errors++;
            if (r) { r.errors++; h.errors++; }
          }
        }
        return;
      }
      const u = o.message?.usage;
      const id = o.message?.id;
      const model = typeof o.message?.model === 'string' && !o.message.model.startsWith('<') ? o.message.model.slice(0, 60) : null;
      if (u && model && !(id && counted.has(id))) {
        if (id) counted.add(id);
        addUsage(run.models, model, u);
        if (side) run.sub_tokens += tokensOf(u); else if (s.turn) addUsage(s.turn.models, model, u);
        if (r) {
          addUsage(r.models, model, u);
          addUsage(h.models, model, u);
          addUsage(part(s, key).models, model, u);
          // What the model used in a skill's run, and in the turn of a skill called as a step.
          for (const skill of new Set([run.skill, ctx.step])) if (skill) addUsage(((r.skill_models ??= {})[skill] ??= {}), model, u);
        }
      }
      if (!Array.isArray(content)) return;
      for (const c of content) {
        if (c?.type !== 'tool_use' || typeof c.name !== 'string') continue;
        // A skill call that opens a run is counted after the run exists.
        const opening = !side && c.name === 'Skill' && typeof c.input?.skill === 'string';
        if (opening) called(s, c.input.skill.slice(0, 80), at, project, false, c.id);
        const cur = side ? run : s.cur;
        cur.tool_calls++;
        if (!side && s.turn) s.turn.tool_calls++;
        if (r) { r.tool_calls++; h.tool_calls++; }
        if (c.name.startsWith('mcp__')) {
          const server = mcpServer(c.name);
          if (server) {
            bump(cur.mcps, server.slice(0, 80));
            if (r) {
              bump(r.mcps, server.slice(0, 80));
              // A connector has no name: a few of its tools help the team recognise it.
              if (server.startsWith('connector-')) {
                const seen = (r.mcp_tools ??= {})[server] ??= [];
                const tool = c.name.split('__').slice(2).join('__').slice(0, 60);
                if (tool && seen.length < 4 && !seen.includes(tool)) seen.push(tool);
              }
            }
          }
        } else if (c.name === 'Skill') {
          if (typeof c.input?.skill === 'string') {
            const name = c.input.skill.slice(0, 80);
            if (r) bump(r.skills, name);
            if (side) bump(cur.steps, name);
          }
        } else if (EDIT_TOOLS.has(c.name)) { cur.edits++; if (!side && s.turn) s.turn.edits++; if (r) r.edits++; } else if (COMMAND_TOOLS.has(c.name)) { cur.commands++; if (!side && s.turn) s.turn.commands++; if (r) r.commands++; }
        if (!side && !neutralTool(c.name)) s.callsThisTurn++;
      }
    });
  }

  // Active time: the time between two lines of a session, its sub-agents included, when they are close enough.
  const idle = IDLE_MS / TICK;
  for (const s of sessions.values()) {
    const ticks = [...s.ticks.keys()].sort((a, b) => a - b);
    for (let i = 1; i < ticks.length; i++) {
      const gap = ticks[i] - ticks[i - 1];
      if (gap > idle) continue;
      const ms = gap * TICK;
      const ctx = where(s, ticks[i] * TICK + TICK - 1, null);
      ctx.run.ms += ms;
      const info = s.ticks.get(ticks[i]);
      if (!info) continue;
      const r = rows.get(info.key);
      r.ms += ms;
      r.hours[info.hour].ms += ms;
      part(s, info.key).ms += ms;
      for (const skill of new Set([ctx.run.skill, ctx.step])) if (skill) bump(r.skill_ms ??= {}, skill, ms);
    }
  }

  // What each routine used: the sessions it started, whole. A run counts once, on its first day.
  for (const s of sessions.values()) {
    const name = routine ?? s.routine;
    if (!name) continue;
    let first = true;
    for (const p of [...s.parts.values()].sort((a, b) => a.key.localeCompare(b.key))) {
      const rr = (rows.get(p.key).routines ??= {})[name] ??= { runs: 0, ms: 0, models: {} };
      if (first) { first = false; rr.runs += 1; }
      rr.ms += p.ms;
      for (const [model, m] of Object.entries(p.models)) {
        const t = rr.models[model] ??= { in: 0, out: 0, cr: 0, cw: 0, w1: 0 };
        for (const k of ['in', 'out', 'cr', 'cw', 'w1']) t[k] += m[k];
      }
    }
  }
  for (const r of rows.values()) for (const rr of Object.values(r.routines ?? {})) { rr.minutes = Math.round(rr.ms / 60000); delete rr.ms; }

  const runs = [];
  for (const s of sessions.values()) {
    if (!s.inScope) continue;
    for (const run of s.runs) {
      const tokens = Object.values(run.models).reduce((n, m) => n + m.in + m.out + m.cr + m.cw, 0);
      if (!tokens && !run.tool_calls) continue; // nothing happened before the first skill: the prompt that asked for it is in its run
      runs.push({
        id: `${s.id}:${run.n}`, session: s.id, project: run.project ?? 'unknown', skill: run.skill, routine: routine ?? s.routine ?? null,
        start: new Date(run.start).toISOString(), end: new Date(run.end).toISOString(), day: dayOf(run.start), minutes: Math.round(run.ms / 60000),
        turns: run.turns, tool_calls: run.tool_calls, edits: run.edits, commands: run.commands, errors: run.errors, interrupts: run.interrupts,
        subagents: run.agents.size, compactions: run.compactions, models: run.models, sub_tokens: run.sub_tokens, steps: run.steps, mcps: run.mcps,
      });
    }
  }
  runs.sort((a, b) => a.start.localeCompare(b.start));

  const out = [...rows.values()].map(({ sessions: seen, ms, skill_ms, hours, ...r }) => ({
    ...r, sessions: seen.size, minutes: Math.round(ms / 60000),
    ...(skill_ms ? { skill_seconds: Object.fromEntries(Object.entries(skill_ms).map(([k, v]) => [k, Math.round(v / 1000)])) } : {}),
    hours: Object.fromEntries(Object.entries(hours).sort().map(([k, v]) => [k, { models: v.models, minutes: Math.round(v.ms / 60000), tool_calls: v.tool_calls, errors: v.errors }])),
  })).sort((a, b) => a.day.localeCompare(b.day) || a.project.localeCompare(b.project));
  return { rows: out, runs };
}

/** The rows of collectUsage alone. */
export const dailyUsage = (...args) => collectUsage(...args).rows;
