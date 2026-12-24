// Usage per day, read from the transcripts Claude Code keeps on this machine.
// Only counts and names come out: tokens by model, sessions, minutes, tool calls, skills and MCP servers.
// Never a prompt, a path or a command.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { hourWrites, EDIT_TOOLS, COMMAND_TOOLS, mcpServer, contextServer, typedSkills, stopCounter, refusedResult, ownTool, SCHEDULED, CONTINUED, neutralTool, takesOver, holdKind, light, personPrompt, ownSkill } from './core.mjs';
import { sideFolder } from './project.mjs';

const CHUNK = 4 * 1024 * 1024;
/** Two lines of one session further apart than this are not counted as active time. */
const IDLE_MS = 5 * 60000;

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
  // A line of a shape nobody expected costs itself only, not the file.
  const one = (l) => { try { fn(l); } catch {} };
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
      for (const l of lines) one(l);
    }
    if (rest) one(rest);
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


// ---------- what fills the context window ----------
// Claude Code writes into a session's transcript what it puts before the conversation: the system prompt and every tool
// it sends (api-request-shape), the skills it lists, each MCP server's instructions, the names of the tools it defers,
// the agents it lists, and the CLAUDE.md files it loads. Only sizes and names come out of here, never their text.

/** About how many tokens a text or a schema takes: a quarter of its characters. */
export const tokenGuess = (v) => Math.round((typeof v === 'string' ? v : JSON.stringify(v ?? '')).length / 4);
/** The parts of the context, in the order a page shows them. */
export const CONTEXT_PARTS = ['system', 'tools', 'mcp_tools', 'deferred', 'mcp_instructions', 'skills', 'agents', 'memory'];
const serverOfTool = (name) => (typeof name === 'string' && name.startsWith('mcp__') ? contextServer(name.split('__')[1]) : null);

function newContext() {
  return { parts: Object.fromEntries(CONTEXT_PARTS.map((k) => [k, 0])), servers: new Map(), skills: new Map(), memory: new Map(), seen: new Set(), shaped: false, requests: 0, start: 0, calls: new Map(), uses: new Map() };
}
const ctxServer = (c, name) => { let x = c.servers.get(name); if (!x) c.servers.set(name, x = { tokens: 0, tools: 0 }); return x; };
/**
 * The scheduled tasks of the desktop app on this machine: one folder each, under ~/.claude/scheduled-tasks, named in its SKILL.md.
 * Names only. null when the folder is missing, so nothing is sent and nothing is removed.
 */
export function scheduledTasks(dir = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'scheduled-tasks')) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    let name = e.name;
    try {
      const head = fs.readFileSync(path.join(dir, e.name, 'SKILL.md'), 'utf8').slice(0, 2000);
      name = head.match(/^---[\s\S]*?^name:\s*(.+?)\s*$/m)?.[1]?.replace(/^["']|["']$/g, '') || name;
    } catch { continue; }
    out.push({ name: name.slice(0, 80) });
  }
  return out.slice(0, 200);
}

/** Counts a thing once per session: a compaction or a resume lists it again. */
const once = (c, key) => (c.seen.has(key) ? false : (c.seen.add(key), true));

/** Reads one line that says what Claude Code put in the context. */
function contextLine(c, o) {
  if (o.type === 'api-request-shape') {
    // The first request of the session: the system prompt and the tools sent whole. Deferred ones only have a name.
    if (c.shaped || !o.shape) return;
    c.shaped = true;
    c.parts.system += tokenGuess((o.shape.system ?? []).map((x) => x?.text ?? '').join(''));
    for (const t of Array.isArray(o.shape.tools) ? o.shape.tools : []) {
      if (!t || t.defer_loading || !once(c, `t:${t.name}`)) continue;
      const n = tokenGuess(t);
      const server = serverOfTool(t.name);
      if (server) { c.parts.mcp_tools += n; const x = ctxServer(c, server); x.tokens += n; x.tools++; } else c.parts.tools += n;
    }
    return;
  }
  const a = o.attachment;
  if (!a || typeof a !== 'object') return;
  if (a.type === 'deferred_tools_delta') {
    const names = Array.isArray(a.addedNames) ? a.addedNames : [];
    names.forEach((name, i) => {
      if (typeof name !== 'string' || !once(c, `d:${name}`)) return;
      const n = tokenGuess(`${a.addedLines?.[i] ?? name}\n`);
      c.parts.deferred += n;
      const server = serverOfTool(name);
      if (server) { const x = ctxServer(c, server); x.tokens += n; x.tools++; }
    });
  } else if (a.type === 'mcp_instructions_delta') {
    (Array.isArray(a.addedNames) ? a.addedNames : []).forEach((raw, i) => {
      const server = contextServer(String(raw));
      if (!server || !once(c, `i:${server}`)) return;
      const n = tokenGuess(a.addedBlocks?.[i] ?? a.addedServerInstructions?.[i] ?? '');
      c.parts.mcp_instructions += n;
      ctxServer(c, server).tokens += n;
    });
  } else if (a.type === 'skill_listing' && typeof a.content === 'string') {
    // One entry per skill, "- name: what it is for". A name can hold a colon ("ops:deploy"), so an entry is found by its name.
    const lines = a.content.split(/\n(?=- )/);
    const entry = (name) => lines.find((l) => l.startsWith(`- ${name}:`)) ?? `- ${name}`;
    const names = Array.isArray(a.names) ? a.names : lines.map((l) => /^- (.+?):\s/.exec(l)?.[1]).filter(Boolean);
    for (const raw of names) {
      const name = String(raw).slice(0, 80);
      if (!name || !once(c, `s:${name}`)) continue;
      const n = tokenGuess(`${entry(name)}\n`);
      c.parts.skills += n;
      c.skills.set(name, (c.skills.get(name) ?? 0) + n);
    }
  } else if (a.type === 'agent_listing_delta') {
    (Array.isArray(a.addedTypes) ? a.addedTypes : []).forEach((type, i) => { if (once(c, `a:${type}`)) c.parts.agents += tokenGuess(a.addedLines?.[i] ?? type); });
  } else if (a.type === 'instructions') {
    for (const f of Array.isArray(a.files) ? a.files : []) {
      if (!f || !once(c, `m:${f.path}`)) continue;
      const n = tokenGuess(f.content ?? '');
      c.parts.memory += n;
      // Its kind and file name, never the folder: "Project: CLAUDE.md", "AutoMem: MEMORY.md".
      const label = `${String(f.type ?? 'File').slice(0, 20)}: ${path.basename(String(f.path ?? '')).slice(0, 60) || 'file'}`;
      c.memory.set(label, (c.memory.get(label) ?? 0) + n);
    }
  }
}

/**
 * A skill's name as it was listed: a call may leave out the plugin's prefix ("deploy" for "ops:deploy").
 * Only when one listed skill has that name: with two, the bare name says nothing about which.
 */
function listedName(listed, name) {
  if (listed.has(name) || name.includes(':')) return name;
  const hits = [...listed.keys()].filter((k) => k.endsWith(`:${name}`));
  return hits.length === 1 ? hits[0] : name;
}

/**
 * How many tokens one estimated token is: a quarter of the characters falls short of what the model counts. The measured
 * first request of each session that sent its whole shape holds every part, so the median of measured over estimated,
 * over those sessions, sets the scale. Between 1 and 3; 1 when no session can tell.
 */
export function contextScale(contexts) {
  const ratios = contexts.filter((c) => c.shaped && c.start > 0).map((c) => c.start / Object.values(c.parts).reduce((a, n) => a + n, 0)).filter(Number.isFinite).sort((a, b) => a - b);
  if (!ratios.length) return 1;
  return Math.min(3, Math.max(1, ratios[Math.floor(ratios.length / 2)]));
}

/** Adds one session's context to its row: { sessions, requests, start, scale, parts, servers, skills, memory }, each with tokens and reads (tokens times requests). */
function addContext(r, c, scale = 1) {
  const x = r.context ??= { sessions: 0, requests: 0, start: 0, scale, parts: {}, servers: {}, skills: {}, memory: {} };
  x.sessions++;
  x.requests += c.requests;
  x.start += c.start;
  const add = (into, name, tokens, extra = {}) => {
    const t = into[name] ??= { sessions: 0, tokens: 0, reads: 0 };
    const n = Math.round(tokens * scale);
    t.sessions++; t.tokens += n; t.reads += n * c.requests;
    // A server's tools are a count, the same in every session: the most seen. Uses add up.
    for (const [k, v] of Object.entries(extra)) t[k] = k === 'tools' ? Math.max(t[k] ?? 0, v) : (t[k] ?? 0) + v;
  };
  for (const k of CONTEXT_PARTS) if (c.parts[k]) add(x.parts, k, c.parts[k]);
  for (const [name, s] of c.servers) add(x.servers, name, s.tokens, { tools: s.tools, calls: c.calls.get(name) ?? 0 });
  for (const [name, n] of c.skills) add(x.skills, name, n, { uses: c.uses.get(name) ?? 0 });
  for (const [name, n] of c.memory) add(x.memory, name, n);
}

/**
 * Reads the transcripts and returns { rows, runs }.
 *
 * rows: one per day and project since `sinceMs`:
 * { day, project, sessions, minutes, tool_calls, edits, commands, errors, context (see addContext), models: { name: { in, out, cr, cw, w1 } } (w1: the part of cw written for an hour), skills: { name: uses }, mcps: { name: uses }, mcp_tools: { connector: [a few tool names] },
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
    if (!s) sessions.set(id, s = { id, runs: [], cur: null, step: null, sticky: false, pending: null, turn: null, skillsThisTurn: 0, callsThisTurn: 0, timeline: [], routine: null, ticks: new Map(), parts: new Map(), inScope: false, ctx: newContext(), first: null, startAt: Infinity, tools: new Set(), own: new Set(), stops: new Map(), project: null });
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
  // Then the oldest first: a fork's file starts with copies of the lines of the session it came from, and that one is
  // read before it, whatever their ids. So each copied line counts with the session that wrote it.
  const age = new Map(files.map((f) => { try { const s = fs.statSync(f); return [f, s.birthtimeMs || s.mtimeMs]; } catch { return [f, 0]; } }));
  const ordered = [...files].sort((a, b) => Number(a.includes(SUB)) - Number(b.includes(SUB)) || age.get(a) - age.get(b));
  for (const file of ordered) {
    // A line that names no session is of the one the file is named after: never the file's path.
    const sid = path.basename(file, '.jsonl');
    // A sub-agent has a context of its own: what fills a session's is read from the session's file.
    const main = !file.includes(SUB);
    // A forked session's file starts with copies of the earlier session's lines, which keep their times. A line written
    // well before the file was made is such a copy: it was counted with the session it came from.
    let born = 0;
    try { born = fs.statSync(file).birthtimeMs || 0; } catch {}
    eachLine(file, (line) => {
      let o = null;
      if (main && (line.includes('"type":"attachment"') || line.includes('"type":"api-request-shape"'))) {
        try { o = JSON.parse(line); } catch { return; }
        if (o.type === 'attachment' || o.type === 'api-request-shape') { contextLine(session(o.sessionId ?? sid).ctx, o); return; }
      }
      if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) return;
      if (!o) { try { o = JSON.parse(line); } catch { return; } }
      // The line's own type decides: a tool call can hold "type":"user" in what it was given.
      const isUser = o.type === 'user';
      if (!isUser && o.type !== 'assistant') return;
      const at = Date.parse(o.timestamp);
      if (!at) return;
      if (o.uuid) { if (lines.has(o.uuid)) return; lines.add(o.uuid); }
      const scope = at >= sinceMs;
      const s = session(o.sessionId ?? sid);
      // A copy from before the days being sent: the session it came from sent it, and its run, then. It still says
      // when this session began, for its context.
      if (born && at < born - 60000 && !scope) { if (!(o.isSidechain || o.agentId)) s.first ??= '-'; return; }
      // The project is that of the session's first folder: an agent that goes into a subfolder, or into another one, still
      // works for it. The app's side notes run in a folder of their own, which is no project.
      if (!s.project && typeof o.cwd === 'string' && o.cwd && !sideFolder(o.cwd)) {
        if (!projects.has(o.cwd)) projects.set(o.cwd, projectOf(o.cwd) || 'unknown');
        s.project = projects.get(o.cwd);
      }
      const project = s.project ?? 'unknown';
      const side = Boolean(o.isSidechain || o.agentId);
      if (!side && !s.cur) { newRun(s, null, at, project); mark(s, at); }
      const ctx = side ? where(s, at, project) : { run: s.cur, step: s.step };
      let run = ctx.run;
      if (at < run.start) run.start = at;
      if (at > run.end) run.end = at;
      if (side && o.agentId) run.agents.add(o.agentId);

      const day = dayOf(at);
      const key = `${day}|${project}`;
      // A session's context counts once, on the day and project it started in, when that day is one being sent.
      if (!side && !s.first) s.first = scope ? key : '-';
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
      const who = side ? o.agentId ?? 'side' : '';
      let stops = s.stops.get(who);
      if (!stops) s.stops.set(who, stops = stopCounter());
      if (isUser) {
        const text = textOf(content);
        if (!side) {
          if (o.isCompactSummary || text.trimStart().startsWith(CONTINUED)) run.compactions++;
          if (personPrompt(o, content, text)) {
            stops.goesOn();
            // A new prompt from the person ends the step of the turn before. The run goes on, unless a light skill held it.
            if (light(s.cur.skill)) { s.step = null; s.sticky = false; run = newRun(s, null, at, project); mark(s, at); }
            run.turns++;
            s.turn = { start: at, turns: 1, tool_calls: 0, edits: 0, commands: 0, errors: 0, interrupts: 0, models: {} };
            s.skillsThisTurn = 0;
            s.callsThisTurn = 0;
            if (s.step && !s.sticky) { s.step = null; mark(s, at); }
          }
          if (!s.routine) { const m = SCHEDULED.exec(text); if (m) s.routine = m[1].trim().slice(0, 80); }
          for (const typed of typedSkills(text)) {
            const name = listedName(s.ctx.skills, typed.slice(0, 80));
            s.ctx.uses.set(name, (s.ctx.uses.get(name) ?? 0) + 1);
            if (ownSkill(name)) continue; // asking ClaudeQL is not the team's work
            if (r) bump(r.skills, name);
            called(s, name, at, project, true);
          }
        }
        const t = side ? null : s.turn;
        const results = Array.isArray(content) ? content.filter((c) => c?.type === 'tool_result') : [];
        if (stops.line(text, results)) { run.interrupts++; if (t) t.interrupts++; }
        if (results.length) {
          for (const c of results) {
            if (!side && s.pending && c.tool_use_id === s.pending.id) {
              if (at - s.pending.at > FORK_MS) { s.step = s.pending.before.step; s.sticky = s.pending.before.sticky; mark(s, at); }
              s.pending = null;
            }
            if (!c.is_error || refusedResult(c) || s.own.has(c.tool_use_id)) continue;
            run.errors++;
            if (t) t.errors++;
            if (r) { r.errors++; h.errors++; }
          }
        }
        return;
      }
      stops.goesOn();
      const u = o.message?.usage;
      const id = o.message?.id;
      const model = typeof o.message?.model === 'string' && !o.message.model.startsWith('<') ? o.message.model.slice(0, 60) : null;
      if (u && model && !(id && counted.has(id))) {
        if (id) counted.add(id);
        if (at < s.startAt) s.startAt = at;
        if (!side) {
          s.ctx.requests++;
          // What the first request read: the context before any work.
          if (!s.ctx.start) s.ctx.start = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        }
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
        // A forked sub-agent starts with a copy of its parent's call, under a new line: a call counts once.
        if (c.id) { if (s.tools.has(c.id)) continue; s.tools.add(c.id); }
        const skillName = c.name === 'Skill' && typeof c.input?.skill === 'string' ? listedName(s.ctx.skills, c.input.skill.slice(0, 80)) : null;
        const loaded = serverOfTool(c.name);
        if (loaded) s.ctx.calls.set(loaded, (s.ctx.calls.get(loaded) ?? 0) + 1);
        if (skillName) s.ctx.uses.set(skillName, (s.ctx.uses.get(skillName) ?? 0) + 1);
        // Answering ClaudeQL is not the team's work: its tokens are counted, the call and its errors are not.
        if (ownTool(c.name)) { s.own.add(c.id); continue; }
        // A skill call that opens a run is counted after the run exists. ClaudeQL's own skills are not the team's work.
        const own = ownSkill(skillName);
        const opening = !side && skillName && !own;
        if (opening) called(s, skillName, at, project, false, c.id);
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
          if (skillName && !own) {
            if (r) bump(r.skills, skillName);
            if (side) bump(cur.steps, skillName);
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

  // What each routine used: the sessions it started, whole. A run counts once, on the day its first line is in. When that
  // day is before the days being sent, it was counted by an earlier send: its later days add minutes and tokens, no run.
  for (const s of sessions.values()) {
    const name = routine ?? s.routine;
    if (!name) continue;
    const startDay = Number.isFinite(s.startAt) ? `${dayOf(s.startAt)}|` : null;
    let first = true;
    for (const p of [...s.parts.values()].sort((a, b) => a.key.localeCompare(b.key))) {
      const rr = (rows.get(p.key).routines ??= {})[name] ??= { runs: 0, ms: 0, models: {} };
      if (first && startDay && p.key.startsWith(startDay)) { first = false; rr.runs += 1; }
      rr.ms += p.ms;
      for (const [model, m] of Object.entries(p.models)) {
        const t = rr.models[model] ??= { in: 0, out: 0, cr: 0, cw: 0, w1: 0 };
        for (const k of ['in', 'out', 'cr', 'cw', 'w1']) t[k] += m[k];
      }
    }
  }
  for (const r of rows.values()) for (const rr of Object.values(r.routines ?? {})) { rr.minutes = Math.round(rr.ms / 60000); delete rr.ms; }

  // What filled each session's context, on the row of the day it started.
  // Each session's own scale: a day's rows depend on that day's lines only, not on what else one send happened to read.
  for (const s of sessions.values()) {
    const scale = contextScale([s.ctx]);
    const c = s.ctx;
    const r = s.first && s.first !== '-' ? rows.get(s.first) : null;
    if (!r || !c.seen.size) continue;
    const uses = new Map();
    for (const [name, n] of c.uses) { const k = listedName(c.skills, name); uses.set(k, (uses.get(k) ?? 0) + n); }
    c.uses = uses;
    addContext(r, c, scale);
  }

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
