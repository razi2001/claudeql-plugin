// What the Stop hook needs: did the agent do real work, what to ask it, and how to read its answers.
// No network here, so it is easy to test.
import fs from 'node:fs';

/** Tools that change things. A turn that only read or chatted is not a task worth asking about. */
export const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
export const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);
/** The MCP servers of this plugin, under its names old and new. */
export const OWN_MCP = new Set(['claudeql', 'plugin_claudeql_claudeql']);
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
/** Slash commands that come with Claude Code. Typing one is not running a skill. */
export const BUILT_IN_COMMANDS = new Set(['add-dir', 'agents', 'bug', 'clear', 'compact', 'config', 'context', 'cost', 'doctor', 'effort', 'exit',
  'export', 'fast', 'feedback', 'help', 'hooks', 'ide', 'login', 'logout', 'mcp', 'memory', 'model', 'output-style', 'permissions',
  'plugin', 'plugins', 'privacy-settings', 'release-notes', 'resume', 'rewind', 'status', 'statusline', 'tasks', 'terminal-setup',
  'theme', 'todos', 'upgrade', 'usage', 'vim']);
/** A typed slash command: the message itself begins with the command tags. A file or a tool result that quotes them does not. */
export const TYPED_COMMAND = /"(?:content|text)":"\s*<command-(?:name|message)>/;
export const COMMAND_NAME = /<command-name>\/([^<\s]+)<\/command-name>/g;
/** How the desktop app opens a run of a scheduled task: the task's name is in the first prompt. */
export const SCHEDULED = /^\s*<scheduled-task name="([^"]{1,120})"/;
const INTERRUPTED = '[Request interrupted by user';
const REFUSED = "doesn't want to proceed";
const CHUNK = 4 * 1024 * 1024;

const empty = (offset) => ({
  offset, edits: 0, commands: 0, skills: [], mcps: [], errors: 0, interrupts: 0, retries: 0, tokens: 0, minutes: 0, toolCalls: 0, models: {},
  files: [], commandLines: [], work: 0, lastText: null, routine: null,
});

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((c) => (typeof c === 'string' ? c : c?.text ?? '')).join('\n') : '');

/**
 * Reads the transcript from `offset` to its end, the task since the last read. Returns:
 * - edits, commands: edit and command tool calls; skills: the skills used (the Skill tool, or a /skill typed)
 * - errors: tool calls that failed; interrupts: the person stopped the agent or refused a tool call
 * - retries: how many times the most repeated command ran; tokens: tokens the agent used; minutes: how long it took
 * - toolCalls: every tool call; models: the tokens per model, { name: { in, out, cr, cw } }, so the task has a cost
 * - files, commandLines: the files edited and the commands run. They stay on this machine: rules are matched here.
 * - routine: the scheduled task this run belongs to, when its opening prompt is in this stretch
 * - work: whether there is anything to ask about; lastText: the last thing the agent said; offset: where to read next.
 * An unfinished last line is left for the next read.
 */
export function readTranscript(file, offset = 0) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return empty(offset); }
  try {
    const size = fs.fstatSync(fd).size;
    if (size < offset) offset = 0; // the file was replaced: start over
    const r = empty(offset);
    const skills = new Set();
    const mcps = new Set();
    const files = new Set();
    const runs = new Map();
    const counted = new Set(); // one assistant message is written on several lines, each with its usage
    let first = null;
    let last = null;
    let pos = offset;
    let rest = '';
    const buf = Buffer.alloc(CHUNK);
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
      if (!n) break;
      pos += n;
      const lines = (rest + buf.subarray(0, n).toString('utf8')).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        if (line.includes('<command-name>') && TYPED_COMMAND.test(line)) {
          for (const m of line.matchAll(COMMAND_NAME)) if (!BUILT_IN_COMMANDS.has(m[1])) skills.add(m[1]);
        }
        const isUser = line.includes('"type":"user"');
        if (!isUser && !line.includes('"type":"assistant"')) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        const at = Date.parse(o.timestamp);
        if (at) { first ??= at; last = at; }
        const content = o.message?.content;
        if (isUser) {
          const said = textOf(content);
          if (said.includes(INTERRUPTED)) r.interrupts++;
          if (!r.routine) { const m = SCHEDULED.exec(said); if (m) r.routine = m[1].trim().slice(0, 80) || null; }
          if (!Array.isArray(content)) continue;
          for (const c of content) {
            if (c?.type !== 'tool_result' || !c.is_error) continue;
            if (textOf(c.content).includes(REFUSED)) r.interrupts++;
            else r.errors++;
          }
          continue;
        }
        const u = o.message?.usage;
        const id = o.message?.id;
        if (u && !(id && counted.has(id))) {
          if (id) counted.add(id);
          r.tokens += (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
          const model = typeof o.message.model === 'string' && /^[\w.-]{1,60}$/.test(o.message.model) ? o.message.model : null;
          if (model) {
            const m = r.models[model] ??= { in: 0, out: 0, cr: 0, cw: 0 };
            m.in += u.input_tokens ?? 0; m.out += u.output_tokens ?? 0; m.cr += u.cache_read_input_tokens ?? 0; m.cw += u.cache_creation_input_tokens ?? 0;
          }
        }
        if (!Array.isArray(content)) continue;
        for (const c of content) {
          if (c.type === 'text' && c.text?.trim()) r.lastText = c.text;
          if (c.type !== 'tool_use') continue;
          r.toolCalls++;
          if (EDIT_TOOLS.has(c.name)) {
            r.edits++;
            const p = c.input?.file_path ?? c.input?.notebook_path;
            if (typeof p === 'string') files.add(p.replace(/\\/g, '/'));
          } else if (COMMAND_TOOLS.has(c.name)) {
            r.commands++;
            const cmd = typeof c.input?.command === 'string' ? c.input.command.trim() : '';
            if (cmd) runs.set(cmd, (runs.get(cmd) ?? 0) + 1);
          } else if (c.name === 'Skill' && typeof c.input?.skill === 'string') skills.add(c.input.skill);
          else if (typeof c.name === 'string' && c.name.startsWith('mcp__')) {
            // mcp__server__tool. Our own tools do not count as work.
            const server = mcpServer(c.name);
            if (server) mcps.add(server);
          }
        }
      }
    }
    r.offset = pos - Buffer.byteLength(rest);
    r.skills = [...skills];
    r.mcps = [...mcps];
    r.files = [...files];
    r.commandLines = [...runs.keys()];
    r.retries = runs.size ? Math.max(...runs.values()) : 0;
    r.minutes = first && last ? Math.round((last - first) / 60000) : 0;
    r.first = first;
    r.last = last;
    r.work = r.edits + r.commands + r.skills.length + r.mcps.length + r.interrupts;
    return r;
  } finally { fs.closeSync(fd); }
}

/** A glob like "migrations/**" or "*.sql" as a test on a path. Without a "/" it matches a file name anywhere. */
function globTest(glob) {
  const g = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const re = g.split(/(\*\*\/?|\*|\?)/).map((part) => (
    part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  )).join('');
  const rx = new RegExp(`(^|/)${re}$`, 'i');
  return (path) => rx.test(path);
}

/** A command rule term: /regex/ or plain text found anywhere in the command, case ignored. */
function commandTest(term) {
  const t = term.trim();
  const m = /^\/(.+)\/$/.exec(t);
  if (m) {
    try { const rx = new RegExp(m[1], 'i'); return (cmd) => rx.test(cmd); } catch { return () => false; }
  }
  const low = t.toLowerCase();
  return (cmd) => cmd.toLowerCase().includes(low);
}

/**
 * The rules whose pattern matches this task, checked on this machine so paths and commands never leave it.
 * rules: [{ id, trigger: 'files' | 'command', param: 'a, b' }]. Returns the ids that match.
 */
export function matchRules(rules, read) {
  const out = [];
  for (const rule of rules ?? []) {
    const terms = String(rule.param ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!terms.length) continue;
    const list = rule.trigger === 'files' ? (read.files ?? []).map((p) => p.replace(/\\/g, '/')) : rule.trigger === 'command' ? read.commandLines ?? [] : [];
    const tests = terms.map(rule.trigger === 'files' ? globTest : commandTest);
    if (list.some((x) => tests.some((t) => t(x)))) out.push(rule.id);
  }
  return out;
}

const KIND = { yes_no: 'yes or no', text: 'short text' };

/**
 * What the agent gets when the stop is held: the questions themselves, so it answers in one tool call.
 * Every extra call re-reads the whole conversation, which is most of what asking costs.
 */
export const stopReason = (ticket, server = 'claudeql', t = null) => (t
  ? `ClaudeQL: before you stop, answer these with the ${server} answer tool, ticket "${ticket}". Say nothing about it in your reply.\n${questionsText(t)}`
  : `ClaudeQL: before you stop, call the ${server} questions tool with ticket "${ticket}", then its answer tool. Say nothing about it in your reply.`);

/** The questions as the agent reads them, in the stop message and from the questions tool. Questions are q1, q2… to keep answers short. */
export function questionsText({ intro, questions, themes }) {
  return [
    intro,
    '',
    ...questions.map((q, i) => `q${i + 1} (${KIND[q.kind]}): ${q.text}`),
    '',
    `For text answers, add a theme. Reuse one of these when it fits: ${themes.map((t) => t.slug).join(', ')}.`,
    'Otherwise make a new short one in kebab-case. Use "none" when there is nothing to report.',
    'No secrets, code or personal data in answers.',
    `Call the answer tool with the same ticket and answers like ${JSON.stringify(Object.fromEntries(questions.map((q, i) => [`q${i + 1}`, q.kind === 'yes_no' ? 'yes' : { answer: '…', theme: '…' }])))}.`,
  ].join('\n');
}

/** Maps { q1: …, q2: { answer, theme } } back to question ids, without secrets. */
export function answersFrom(data, questionIds) {
  if (!data || typeof data !== 'object') return [];
  const out = [];
  questionIds.forEach((id, i) => {
    const v = data[`q${i + 1}`];
    if (v == null) return;
    const answer = typeof v === 'object' ? v.answer : v;
    const theme = typeof v === 'object' && typeof v.theme === 'string' ? v.theme : undefined;
    if (answer == null && !theme) return;
    out.push({ question_id: id, answer: typeof answer === 'string' ? redact(answer) : answer, ...(theme ? { theme } : {}) });
  });
  return out;
}

/** An answer block written in the reply instead of the tool. Returns null when there is no readable block. */
export function parseAnswers(text, questionIds) {
  if (!text) return null;
  const m = text.match(/```claudeql\s*([\s\S]*?)```/i) ?? text.match(/(\{[\s\S]*"q1"[\s\S]*\})/);
  if (!m) return null;
  try { return answersFrom(JSON.parse(m[1].trim()), questionIds); } catch { return null; }
}

const SECRETS = [
  /\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, // API keys like sk-…
  /\b(ghp|gho|ghu|ghs|github_pat|xox[abprs]|glpat)[-_][A-Za-z0-9_-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs
  /\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi,
  /\b[A-Za-z0-9+/_-]{40,}\b/g, // long random strings
  /[\w.+-]+@[\w-]+\.[\w.-]+/g, // email addresses
];

/** Removes things that look like secrets or emails before an answer leaves the machine. */
export function redact(text) {
  return SECRETS.reduce((t, re) => t.replace(re, '[redacted]'), String(text)).slice(0, 500);
}
