// What the Stop hook needs: did the agent do real work, what to ask it, and how to read its answers.
// No network here, so it is easy to test.
import fs from 'node:fs';
import vm from 'node:vm';

/** Tools that change things. A turn that only read or chatted is not a task worth asking about. */
export const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
export const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);
/** The MCP servers of this plugin, under its names old and new, and of its cloud copy. */
export const OWN_MCP = new Set(['claudeql', 'plugin_claudeql_claudeql', 'plugin_claudeql-cloud_claudeql']);
/** A tool of this plugin itself: answering ClaudeQL is not the team's work. Its tokens count, its calls and their errors do not. */
export const ownTool = (name) => typeof name === 'string' && name.startsWith('mcp__') && OWN_MCP.has(name.split('__')[1]);
/** A skill of this plugin or of its cloud copy: asking ClaudeQL something is not the team's work, and is never asked about. */
export const ownSkill = (name) => typeof name === 'string' && /^claudeql(-cloud)?:/.test(name);
/** Servers the Claude apps add by themselves: the app's own panes, browser and session tools. Nobody chose them. */
const APP_MCP = new Set(['Claude_Browser', 'claude-in-chrome', 'visualize', 'terminal', 'mcp-registry', 'scheduled-tasks', 'claude-artifacts', 'computer-use', 'ide', 'remote-devices']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * The MCP server to count for a tool named mcp__server__tool, or null when it is not one a team set up:
 * this plugin's own, or one built into the Claude apps. A claude.ai connector shows up as an id, not a name:
 * it is reported as connector-<start of the id>, and the team names it in the app.
 */
export function mcpServer(tool) {
  const server = tool.split('__')[1];
  if (!server || OWN_MCP.has(server) || APP_MCP.has(server) || server.startsWith('ccd_')) return null;
  return UUID.test(server) ? `connector-${server.slice(0, 8).toLowerCase()}` : server;
}
/**
 * The server a tool or a server name belongs to, for what fills the context window: every server counts there, the
 * app's own too. The desktop app's many ccd_ servers are one, claude-app; this plugin's are claudeql.
 * server: the part between the first two "__" of a tool's name, or a server's name as Claude Code lists it.
 */
export function contextServer(server) {
  if (!server) return null;
  if (OWN_MCP.has(server)) return 'claudeql';
  if (server.startsWith('ccd_')) return 'claude-app';
  return UUID.test(server) ? `connector-${server.slice(0, 8).toLowerCase()}` : server.slice(0, 80);
}
/** A server the Claude apps add by themselves, which nobody chose and few can take away. */
export const appServer = (name) => name === 'claude-app' || APP_MCP.has(name);
/** Slash commands that come with Claude Code. Typing one is not running a skill. */
export const BUILT_IN_COMMANDS = new Set(['add-dir', 'advisor', 'agents', 'auto-mode-setup', 'autocompact', 'bug', 'clear', 'color', 'compact', 'config',
  'context', 'cost', 'doctor', 'effort', 'exit', 'export', 'fast', 'feedback', 'focus', 'goal', 'heapdump', 'help', 'hooks', 'ide', 'import', 'insights',
  'list-agents', 'login', 'logout', 'mcp', 'memory', 'model', 'output-style', 'permissions', 'plugin', 'plugins', 'privacy-settings', 'recap',
  'release-notes', 'reload-plugins', 'reload-skills', 'rename', 'resume', 'rewind', 'skill-doctor', 'status', 'statusline', 'tasks', 'team-onboarding',
  'terminal-setup', 'theme', 'todos', 'upgrade', 'usage', 'vim']);
/**
 * The skills a line of the person's typed, or none. Claude Code writes a skill with <command-message> first and a command
 * of its own, such as /rename, with <command-name> first. The list above is for its commands that are written as skills.
 */
export function typedSkills(text) {
  if (!/^\s*<command-message>/.test(text)) return [];
  return [...text.matchAll(COMMAND_NAME)].map((m) => m[1]).filter((name) => !BUILT_IN_COMMANDS.has(name));
}
/** A typed slash command: the message itself begins with the command tags. A file or a tool result that quotes them does not. */
export const TYPED_COMMAND = /"(?:content|text)":"\s*<command-(?:name|message)>/;
export const COMMAND_NAME = /<command-name>\/([^<\s]+)<\/command-name>/g;
/** How the desktop app opens a run of a scheduled task: the task's name is in the first prompt. */
export const SCHEDULED = /^\s*<scheduled-task name="([^"]{1,120})"/;
const INTERRUPTED = '[Request interrupted by user';
/** How a session goes on after its context was summarised. The app writes it, not the person. */
export const CONTINUED = 'This session is being continued from a previous conversation';
/** Tools that are not work: a skill called after only these still opens the turn. */
const NEUTRAL = /^(Skill|ToolSearch|TodoWrite|Task(Create|Update|List|Get|Stop)|AskUserQuestion|EnterPlanMode|ExitPlanMode)$/;
export const neutralTool = (name) => NEUTRAL.test(name) || name.startsWith('mcp__ccd_');
/**
 * A skill takes over the session when it is the first skill of its turn and no work came before it: the person asked
 * for it. From there the session is a run of that skill, across the person's next prompts, until another skill takes over.
 * A skill called later in a turn is a step: it counts until the person's next prompt.
 */
export const takesOver = (skillsThisTurn, workCallsBefore) => skillsThisTurn === 0 && workCallsBefore === 0;
/** Skills that come with Claude. One of them opens a run when nothing else did, and gives way to a skill of the team's own. */
const BUNDLED = new Set(['dataviz', 'claude-api', 'artifact-design', 'artifact-capabilities', 'autocompact', 'update-config', 'keybindings-help', 'simplify',
  'loop', 'schedule', 'run', 'init', 'workflow-authoring', 'plugin-authoring', 'fewer-permission-prompts', 'claude-approvals', 'eval-builder']);
const bundled = (name) => name.startsWith('anthropic-skills:') || BUNDLED.has(name);
/**
 * A skill that does one small thing when asked: it came with Claude, or it is one of ClaudeQL's own.
 * Its run ends at the person's next prompt, so a long session is not counted as the skill that happened to open it.
 * A team's own skill, such as one that ships a ticket, holds the session.
 */
export const light = (name) => Boolean(name) && (bundled(name) || ownSkill(name));
/**
 * What a skill that opens a turn does to the session, given the skill that holds it:
 * 'run': a new run starts. Nothing held the session, or the person typed the command, or the holder came with Claude.
 * 'same': the holder was called again: its run goes on.
 * 'phase': another skill inside the holder's run, such as the review of comments in a run that ships a ticket.
 */
export function holdKind(holder, skill, typed = false) {
  if (!holder) return 'run';
  if (holder === skill) return 'same';
  if (typed || (bundled(holder) && !bundled(skill))) return 'run';
  return 'phase';
}
/** Lines the app writes in the person's place, in apps too old to say who wrote a line. */
const APP_TEXT = [CONTINUED, INTERRUPTED, 'Background (from the session that started this one)', 'The context window filled up'];
/**
 * A line the person wrote: not a tool result, not a note of the app, not a summary of the conversation so far.
 * The app says who wrote a line (origin). A person's prompt can come wrapped in a note of the app, so the tag alone does not tell.
 */
export function personPrompt(o, content, text) {
  if (o.isMeta || o.isCompactSummary || o.isSidechain || o.agentId || o.wakeupSource) return false;
  if (o.origin && typeof o.origin === 'object') return o.origin.kind === 'human';
  if (Array.isArray(content) && content.length && content.every((c) => c?.type === 'tool_result')) return false;
  if (/^\s*<(?!command-message)[a-z-]+[ >]/.test(text)) return false; // a task notification, a reminder, the echo of a built-in command
  const t = text.trimStart();
  return Boolean(t) && !APP_TEXT.some((a) => t.startsWith(a));
}
const REFUSED = "doesn't want to proceed";
/**
 * Counts the times the person stopped the agent. One Esc while tools run is written several times: a refused result per
 * tool, then "[Request interrupted by user for tool use]". All of them, up to the agent's next line, are one stop.
 */
export function stopCounter() {
  let stopped = false;
  return {
    /** A line of the agent, or a new prompt: what comes next is another stop. */
    goesOn() { stopped = false; },
    /** A user line's text and results. Returns 1 for a new stop, else 0. */
    line(said, results) {
      const stop = said.includes(INTERRUPTED) || results.some((c) => c?.is_error && textOf(c.content).includes(REFUSED));
      if (!stop || stopped) return 0;
      stopped = true;
      return 1;
    },
  };
}
export const refusedResult = (c) => textOf(c?.content).includes(REFUSED);
const CHUNK = 4 * 1024 * 1024;
/** Two lines further apart than this are not active time. Active time is counted in steps of TICK milliseconds. */
export const IDLE_MS = 5 * 60000;
export const TICK = 10000;
/** The active time in a set of ticks (a time divided by TICK): the gaps between neighbours that are close enough. */
export function activeMs(ticks) {
  const list = [...ticks].sort((a, b) => a - b);
  let ms = 0;
  for (let i = 1; i < list.length; i++) if (list[i] - list[i - 1] <= IDLE_MS / TICK) ms += (list[i] - list[i - 1]) * TICK;
  return ms;
}
/** Cache writes kept for an hour, out of a message's cache writes. They cost more than the five minute ones. */
export const hourWrites = (u) => Math.min(u?.cache_creation?.ephemeral_1h_input_tokens ?? 0, u?.cache_creation_input_tokens ?? 0);
/** A model's name as the hook sends it: the separators of its own list taken out, as in a Bedrock or Vertex id. */
const modelName = (v) => (typeof v === 'string' && v && !v.startsWith('<') ? v.replace(/[^\w.-]/g, '-').slice(0, 60) : null);

const empty = (offset) => ({
  offset, edits: 0, commands: 0, skills: [], mcps: [], errors: 0, interrupts: 0, retries: 0, tokens: 0, minutes: 0, toolCalls: 0, models: {},
  files: [], commandLines: [], work: 0, lastText: null, routine: null, takeovers: [], prompts: 0, ticks: [], activeMs: 0, opening: null, version: null,
});

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((c) => (typeof c === 'string' ? c : c?.text ?? '')).join('\n') : '');

/**
 * Reads the transcript from `offset` to its end, the task since the last read. Returns:
 * - edits, commands: edit and command tool calls; skills: the skills used (the Skill tool, or a /skill typed)
 * - errors: tool calls that failed; interrupts: the person stopped the agent or refused a tool call
 * - retries: how many times the most repeated command ran; tokens: tokens the agent used
 * - minutes: the active time, counted as the usage reader counts it; ticks: the moments it is counted from
 * - toolCalls: every tool call; models: the tokens per model, { name: { in, out, cr, cw, w1 } }, so the task has a cost.
 *   w1: the part of cw that was written to the cache for an hour.
 * - files, commandLines: the files edited and the commands run. They stay on this machine: rules are matched here.
 * - routine: the scheduled task this run belongs to, when its opening prompt is in this stretch
 * - work: whether there is anything to ask about; lastText: the last thing the agent said; offset: where to read next.
 * - version: the Claude Code that wrote the last line read
 * - takeovers: the skills that opened a turn in this stretch, as [{ skill, typed }]; prompts: what the person wrote.
 * turn: { skills, calls } carried from the read before, when this stretch goes on in the same turn.
 * session: the session being read. Lines of another session, copied in when this one was resumed or forked, are left out.
 * since: lines written before this time are left out. until: the place in the file to stop at.
 * An unfinished last line is left for the next read.
 */
export function readTranscript(file, offset = 0, turn = { skills: 0, calls: 0 }, { session = null, since = 0, until = Infinity } = {}) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return empty(offset); }
  try {
    const full = fs.fstatSync(fd).size;
    if (full < offset) offset = 0; // the file was replaced: start over
    const size = Math.min(full, Math.max(until, offset));
    const r = empty(offset);
    const skills = new Set();
    const mcps = new Set();
    const files = new Set();
    const runs = new Map();
    const counted = new Set(); // one assistant message is written on several lines, each with its usage
    const ticks = new Set();
    const stops = stopCounter();
    const own = new Set(); // the calls of ClaudeQL's own tools
    let first = null;
    let last = null;
    let pos = offset;
    let rest = '';
    /** Counts one line of the transcript. */
    const readLine = (o) => {
      // The line's own type decides: a tool call can hold "type":"user" in what it was given.
      const isUser = o.type === 'user';
      if (!isUser && o.type !== 'assistant') return;
      if (session && o.sessionId && o.sessionId !== session) return;
      const at = Date.parse(o.timestamp);
      if (since && !(at >= since)) return;
      if (at) { first ??= at; last = at; ticks.add(Math.floor(at / TICK)); }
      if (typeof o.version === 'string') r.version = o.version;
      const content = o.message?.content;
      if (isUser) {
        const said = textOf(content);
        const results = Array.isArray(content) ? content.filter((c) => c?.type === 'tool_result') : [];
        // The first prompt of the stretch: a cloud run is matched to its routine by its fingerprint. It is not sent.
        if (r.opening == null && said.trim()) r.opening = said;
        if (personPrompt(o, content, said)) { stops.goesOn(); r.prompts++; r.takeovers.push({ prompt: true }); if (!/^\s*<command-/.test(said)) { turn.skills = 0; turn.calls = 0; } }
        r.interrupts += stops.line(said, results);
        // A typed slash command: the message itself begins with the command tags. A file or a tool result that quotes them does not.
        if (!o.isSidechain && !o.agentId) {
          for (const name of typedSkills(said)) {
            if (ownSkill(name)) continue;
            skills.add(name);
            // Typed by the person: it opens the turn.
            r.takeovers.push({ skill: name, typed: true });
            turn.skills = 1;
            turn.calls = 0;
          }
        }
        if (!r.routine) { const m = SCHEDULED.exec(said); if (m) r.routine = m[1].trim().slice(0, 80) || null; }
        for (const c of results) if (c.is_error && !own.has(c.tool_use_id) && !refusedResult(c)) r.errors++;
        return;
      }
      stops.goesOn();
      const u = o.message?.usage;
      const id = o.message?.id;
      if (u && !(id && counted.has(id))) {
        if (id) counted.add(id);
        r.tokens += (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
        const model = modelName(o.message.model);
        if (model) {
          const m = r.models[model] ??= { in: 0, out: 0, cr: 0, cw: 0, w1: 0 };
          m.in += u.input_tokens ?? 0; m.out += u.output_tokens ?? 0; m.cr += u.cache_read_input_tokens ?? 0; m.cw += u.cache_creation_input_tokens ?? 0; m.w1 += hourWrites(u);
        }
      }
      if (!Array.isArray(content)) return;
      for (const c of content) {
        if (c?.type === 'text' && c.text?.trim?.()) r.lastText = c.text;
        if (c?.type !== 'tool_use') continue;
        if (ownTool(c.name)) { own.add(c.id); continue; }
        r.toolCalls++;
        if (typeof c.name === 'string' && !neutralTool(c.name)) turn.calls++;
        if (EDIT_TOOLS.has(c.name)) {
          r.edits++;
          const p = c.input?.file_path ?? c.input?.notebook_path;
          if (typeof p === 'string') files.add(p.replace(/\\/g, '/'));
        } else if (COMMAND_TOOLS.has(c.name)) {
          r.commands++;
          const cmd = typeof c.input?.command === 'string' ? c.input.command.trim() : '';
          if (cmd) runs.set(cmd, (runs.get(cmd) ?? 0) + 1);
        } else if (c.name === 'Skill' && typeof c.input?.skill === 'string') {
          if (ownSkill(c.input.skill)) continue;
          skills.add(c.input.skill);
          if (takesOver(turn.skills, turn.calls)) r.takeovers.push({ skill: c.input.skill, typed: false });
          turn.skills++;
        } else if (typeof c.name === 'string' && c.name.startsWith('mcp__')) {
          // mcp__server__tool, of a server a team set up.
          const server = mcpServer(c.name);
          if (server) mcps.add(server);
        }
      }
    };
    const buf = Buffer.alloc(CHUNK);
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
      if (!n) break;
      pos += n;
      const lines = (rest + buf.subarray(0, n).toString('utf8')).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
        // A line of a shape nobody expected costs itself only, not the session.
        try { readLine(JSON.parse(line)); } catch {}
      }
    }
    r.offset = pos - Buffer.byteLength(rest);
    r.skills = [...skills];
    r.mcps = [...mcps];
    r.files = [...files];
    r.commandLines = [...runs.keys()];
    r.retries = runs.size ? Math.max(...runs.values()) : 0;
    r.ticks = [...ticks];
    r.activeMs = activeMs(ticks);
    r.minutes = Math.round(r.activeMs / 60000);
    r.first = first;
    r.last = last;
    r.work = r.edits + r.commands + r.skills.length + r.mcps.length + r.interrupts;
    r.turn = turn;
    return r;
  } finally { fs.closeSync(fd); }
}

/** The folder a session began in, from the first line that says one, or null. Its project is that folder's, wherever the agent goes later. */
export function firstFolder(file, session = null) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const buf = Buffer.alloc(CHUNK);
    const n = fs.readSync(fd, buf, 0, CHUNK, 0);
    for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
      if (!line.includes('"cwd":"')) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (typeof o.cwd === 'string' && o.cwd && !(session && o.sessionId && o.sessionId !== session)) return o.cwd;
    }
    return null;
  } catch { return null; } finally { fs.closeSync(fd); }
}

/**
 * Where the hook last let this session stop: { offset, at } just after the last line Claude Code wrote for a stop of this
 * session, or null when it never stopped. For a session the hook has no state for: what is before that place was counted
 * already, by this machine or by the one the session was copied from.
 */
export function lastStop(file, session = null) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(CHUNK);
    let pos = 0;
    let rest = Buffer.alloc(0);
    let start = 0; // where the line being put together begins
    let hit = null;
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
      if (!n) break;
      pos += n;
      let data = Buffer.concat([rest, buf.subarray(0, n)]);
      let i;
      while ((i = data.indexOf(10)) >= 0) {
        const line = data.subarray(0, i).toString('utf8');
        start += i + 1;
        data = data.subarray(i + 1);
        if (!line.includes('"subtype":"stop_hook_summary"')) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type !== 'system' || o.subtype !== 'stop_hook_summary' || (session && o.sessionId && o.sessionId !== session)) continue;
        hit = { offset: start, at: Date.parse(o.timestamp) || 0 };
      }
      rest = Buffer.from(data);
    }
    return hit;
  } finally { fs.closeSync(fd); }
}

/**
 * Where the last prompt the person wrote in this session begins, or 0 when there is none. For a session the hook has no
 * state for and that never stopped under it, such as one from before the plugin was installed: the task is what came after.
 */
export function lastPrompt(file, session = null) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return 0; }
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(CHUNK);
    let pos = 0;
    let rest = Buffer.alloc(0);
    let start = 0;
    let hit = 0;
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
      if (!n) break;
      pos += n;
      let data = Buffer.concat([rest, buf.subarray(0, n)]);
      let i;
      while ((i = data.indexOf(10)) >= 0) {
        const line = data.subarray(0, i).toString('utf8');
        const at = start;
        start += i + 1;
        data = data.subarray(i + 1);
        if (!line.includes('"type":"user"')) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type !== 'user' || (session && o.sessionId && o.sessionId !== session)) continue;
        const content = o.message?.content;
        if (personPrompt(o, content, textOf(content))) hit = at;
      }
      rest = Buffer.from(data);
    }
    return hit;
  } finally { fs.closeSync(fd); }
}

/** A glob like "migrations/**" or "*.sql" as a pattern for a path. Without a "/" it matches a file name anywhere. */
function globPattern(glob) {
  const g = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const re = g.split(/(\*\*\/?|\*|\?)/).map((part) => (
    part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  )).join('');
  return `(^|/)${re}$`;
}

/** The terms of a command rule: they are split at commas, but a /pattern/ is one term with the commas in it. */
export function commandTerms(param) {
  const out = [];
  let rest = String(param ?? '').trim();
  while (rest) {
    const m = /^(\/.+?\/)\s*(?:,|$)/s.exec(rest) ?? /^([^,]*)(?:,|$)/.exec(rest);
    if (m[1].trim()) out.push(m[1].trim());
    rest = rest.slice(m[0].length).trim();
  }
  return out;
}

/**
 * How long the patterns of all rules together may work, and one of them: a slow one must not hold the agent's stop. This process's
 * own work is counted, not the clock: on a busy computer a good pattern can wait longer than that for its turn, and is tried again.
 * WAIT_MS: the most the stop waits for all of them, whatever the computer does meanwhile.
 */
export const MATCH_MS = 200;
const PATTERN_MS = 80;
const WAIT_MS = 1500;
/** Milliseconds this process has worked so far. */
const worked = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
const TEST = new vm.Script('(() => { const rx = new RegExp(source, "i"); return list.some((x) => rx.test(x)); })()');
let room = null;
/** Whether a pattern matches one of these texts, within ms of work and before `until`. One that is wrong, or that takes longer, does not match. */
function patternMatches(source, list, ms, until) {
  if (!list.length) return false;
  Object.assign(room, { source, list });
  for (let wait = ms; ; wait *= 2) {
    const timeout = Math.ceil(Math.min(wait, until - performance.now()));
    if (timeout < 1) return false;
    const before = worked();
    try { return TEST.runInContext(room, { timeout }) === true; } catch (e) {
      // Stopped by the clock although it hardly worked: the computer was busy with something else, and the pattern had no fair try.
      if (e?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT' || worked() - before > ms / 2) return false;
    }
  }
}

/**
 * The rules whose pattern matches this task, checked on this machine so paths and commands never leave it.
 * rules: [{ id, trigger: 'files' | 'command', param: 'a, b' }]. Returns the ids that match.
 */
export function matchRules(rules, read) {
  const hit = new Set();
  // Globs first: they are quick, and must not wait behind a slow /pattern/.
  const globs = [];
  const patterns = [];
  for (const rule of rules ?? []) {
    if (rule.trigger === 'files') {
      const list = (read.files ?? []).map((p) => p.replace(/\\/g, '/'));
      for (const t of String(rule.param ?? '').split(',').map((s) => s.trim()).filter(Boolean)) globs.push({ id: rule.id, source: globPattern(t), list });
    } else if (rule.trigger === 'command') {
      const list = read.commandLines ?? [];
      for (const t of commandTerms(rule.param)) {
        // /pattern/, or plain text found anywhere in the command, case ignored.
        const m = /^\/(.+)\/$/s.exec(t);
        if (m) patterns.push({ id: rule.id, source: m[1], list });
        else if (list.some((cmd) => cmd.toLowerCase().includes(t.toLowerCase()))) hit.add(rule.id);
      }
    }
  }
  room ??= vm.createContext({});
  const until = performance.now() + WAIT_MS;
  const start = worked();
  for (const { id, source, list } of [...globs, ...patterns]) {
    if (!hit.has(id) && patternMatches(source, list, Math.min(PATTERN_MS, MATCH_MS - (worked() - start)), until)) hit.add(id);
  }
  return (rules ?? []).map((r) => r.id).filter((id) => hit.has(id));
}

const KIND = { yes_no: 'yes or no', text: 'short text' };

/**
 * What the agent gets when the stop is held: the questions themselves, so it answers in one tool call.
 * Every extra call re-reads the whole conversation, which is most of what asking costs.
 */
export const stopReason = (ticket, server = 'claudeql', t = null) => (t
  ? `ClaudeQL: before you stop, answer these with the ${server} answer tool, ticket "${ticket}". Say nothing about it in your reply.\n${questionsText(t)}\nIf that tool is missing or not allowed, end your reply with a \`\`\`claudeql block that holds the same answers as JSON.`
  : `ClaudeQL: before you stop, call the ${server} questions tool with ticket "${ticket}", then its answer tool. Say nothing about it in your reply.`);

/** Text a colleague wrote, on one line: a question with line breaks could pass for the end of ClaudeQL's message. */
export const oneLine = (v) => String(v ?? '').replace(/[\s\p{Cc}\u2028\u2029]+/gu, ' ').trim();

/** The questions as the agent reads them, in the stop message and from the questions tool. Questions are q1, q2… to keep answers short. */
export function questionsText({ intro, questions, themes }) {
  return [
    intro,
    '',
    ...questions.map((q, i) => `q${i + 1} (${KIND[q.kind]}): ${oneLine(q.text)}`),
    '',
    ...(questions.some((q) => q.kind === 'yes_no') ? ['For yes or no answers, add a reason: one short sentence with the facts behind the answer (what happened, with a number when there is one).'] : []),
    `For text answers, add a theme. Reuse one of these when it fits: ${themes.map((t) => t.slug).join(', ')}.`,
    'Otherwise make a new short one in kebab-case. Use "none" when there is nothing to report.',
    'No secrets, code or personal data in answers.',
    `Call the answer tool with the same ticket and answers like ${JSON.stringify(Object.fromEntries(questions.map((q, i) => [`q${i + 1}`, q.kind === 'yes_no' ? { answer: 'yes', reason: '…' } : { answer: '…', theme: '…' }])))}.`,
  ].join('\n');
}

/** The longest reason kept with a yes or a no. */
export const MAX_REASON = 240;

/**
 * A yes or a no that starts an answer, and what follows it: "Yes it worked", "nope.", "Y". "No problem, it passed",
 * "No issues", "No idea" and "N/A" are not a no. The server has the same rule, and both tests the same examples.
 */
const YES_NO = /^(?!no\s+(?:idea|problems?|issues?)\b|n\/a\b)(yes|no|y|n|yep|nope|true|false)\b[\s:,.;!\u2013\u2014-]*([\s\S]*)$/i;
const YES = new Set(['yes', 'y', 'yep', 'true']);

/**
 * Maps { q1: "yes", q2: { answer: "no", reason }, q3: { answer, theme } } back to question ids, without secrets.
 * kinds, when given: the kind of each question. A yes or a no is then sent as "yes" or "no", with what followed it as the
 * reason, so a server that reads only a bare yes or no keeps it too.
 */
export function answersFrom(data, questionIds, kinds = []) {
  if (!data || typeof data !== 'object') return [];
  const out = [];
  questionIds.forEach((id, i) => {
    const v = data[`q${i + 1}`];
    if (v == null) return;
    const own = typeof v === 'object' && !Array.isArray(v);
    let answer = own ? v.answer : v;
    const theme = own && typeof v.theme === 'string' ? themeSlug(v.theme) : undefined;
    let why = own && typeof v.reason === 'string' ? v.reason.replace(/\s+/g, ' ').trim() : '';
    // A list or an object is written out first, so that nothing passes the filter by its shape.
    if (answer != null && typeof answer !== 'string' && typeof answer !== 'boolean') answer = asText(answer);
    if (kinds[i] === 'yes_no') {
      const m = typeof answer === 'string' ? YES_NO.exec(answer.trim()) : null;
      if (m) { answer = YES.has(m[1].toLowerCase()) ? 'yes' : 'no'; why ||= m[2].replace(/\s+/g, ' ').trim(); }
      else if (typeof answer === 'boolean') answer = answer ? 'yes' : 'no';
    } else if (kinds[i] && typeof answer === 'boolean') answer = String(answer);
    if (answer == null && !theme) return;
    out.push({ question_id: id, answer: typeof answer === 'string' ? redact(answer) : answer, ...(why ? { reason: redact(why).slice(0, MAX_REASON) } : {}), ...(theme ? { theme } : {}) });
  });
  return out;
}
const asText = (v) => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v));
/** A theme as it is sent: cleaned like an answer, then a short name in kebab-case, 40 characters at most. */
export function themeSlug(theme) {
  const s = redact(theme).toLowerCase().normalize('NFD').replace(/([a-z])[\u0300-\u036f]+/g, '$1').normalize('NFC')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^[-\p{M}]+/u, '').slice(0, 40).replace(/[\uD800-\uDBFF]$/, '').replace(/-+$/, '');
  return s === 'n-a' ? 'none' : s || undefined;
}

/** An answer block written in the reply instead of the tool. Returns null when there is no readable block. */
export function parseAnswers(text, questionIds, kinds = []) {
  if (!text) return null;
  const m = text.match(/```claudeql\s*([\s\S]*?)```/i) ?? text.match(/(\{[\s\S]*"q1"[\s\S]*\})/);
  if (!m) return null;
  try { return answersFrom(JSON.parse(m[1].trim()), questionIds, kinds); } catch { return null; }
}

const KEY_WORD = '(?:password|passwd|passphrase|pwd|secret|credential|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key)';
/** What follows a key word: the rest of its name, a quote, then "=" or ":" and the value, quoted or not. */
const VALUE = '["\'`]?\\s*(?:=>|[:=])\\s*(?:"[^"]*"|\'[^\']*\'|\\S+)';
const SECRETS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*-----|$)/g, // PEM blocks, whole or cut
  /\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/@:]*:[^\s/@]+@\S*/gi, // scheme://person:password@host
  /\bauthorization["'`]?\s*[:=]\s*["'`]?(?:(?:bearer|basic|token|digest)\s+)?\S+/gi,
  /\bbearer\s+(?=\S*\d|\S{20})[\w.~+/=-]{8,}/gi,
  new RegExp(`[\\w-]{0,40}${KEY_WORD}(?!s(?![a-z]))[\\w-]{0,40}${VALUE}`, 'gi'), // DB_PASSWORD=…, "password": "…"
  // A token is a secret, a number of tokens is not.
  new RegExp(`[\\w-]{0,40}token(?!s(?![a-z]))[\\w-]{0,40}(?!["'\`]?\\s*[:=]\\s*["']?[\\d.,]{1,12}[kKmM]?(?![\\w-]))${VALUE}`, 'gi'),
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, // API keys like sk-…
  /\b(?:sk|pk|rk|whsec)_(?:(?:live|test|prod)_\w{8,}|(?=\w*\d)\w{16,})/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat|xox[abeprs]|xapp|glpat|npm)[-_][A-Za-z0-9_-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[\w-]{20,}/g,
  /\bhf_[A-Za-z0-9]{16,}/g,
  /\bai_(?=[\w-]*[\dA-Z])[\w-]{20,}/g, // ClaudeQL's own
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs
  /\b[A-Za-z0-9+/_-]{40,}\b/g, // long random strings
  /[\w.+-]+@[\w-]+\.[\w.-]+/g, // email addresses
];
/** Longer texts are cut before they are cleaned: 500 characters are kept, and a pattern must not read a novel. */
const MAX_READ = 6000;

/** Removes things that look like secrets or emails before an answer leaves the machine. */
export function redact(text) {
  return SECRETS.reduce((t, re) => t.replace(re, '[redacted]'), String(text).slice(0, MAX_READ)).slice(0, 500);
}
