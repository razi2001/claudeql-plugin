// Config, local state and the HTTP client used by the plugin's hook.
// The plugin reads two variables from Claude Code's settings: CLAUDEQL_URL and CLAUDEQL_TOKEN.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const HOME = process.env.CLAUDEQL_HOME ?? path.join(os.homedir(), '.claudeql');
export const STATE_DIR = path.join(HOME, 'sessions');

/** The text of a file without its byte order mark: Claude Code reads a settings file that starts with one. */
export const readText = (file) => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
export function readJsonFile(file, fallback) {
  try { return JSON.parse(readText(file)); } catch { return fallback; }
}
export function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

/**
 * The cloud copy: a private copy of this plugin on the person's claude.ai account, which every cloud session loads.
 * It holds its server and token in cloud.json, as a cloud environment has no settings of the person's. It works in the cloud
 * only: on a machine, where claude.ai can install the same copy, the machine's own plugin counts the sessions.
 */
export const CLOUD_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cloud.json');

/** True for the cloud copy loaded on a machine: it stays silent there, as the machine's own plugin does the work. */
export function cloudCopyOnMachine() {
  return !!readJsonFile(process.env.CLAUDEQL_CLOUD_FILE ?? CLOUD_FILE, null) && process.env.CLAUDE_CODE_REMOTE !== 'true';
}

/** Where Claude Code's own settings may be: its config folder when one is set, then the usual one. */
export const settingsFiles = () => (process.env.CLAUDEQL_SETTINGS ? [process.env.CLAUDEQL_SETTINGS]
  : [...new Set([process.env.CLAUDE_CONFIG_DIR, path.join(os.homedir(), '.claude')].filter(Boolean).map((d) => path.join(d, 'settings.json')))]);
/** The server and token of Claude Code's settings: its env first, then the first settings file that has them. */
function settingsEnv() {
  // The tool's process may not get Claude Code's settings env: read the same keys from the settings file then.
  const file = settingsFiles().map((f) => readJsonFile(f, {})?.env).find((e) => e?.CLAUDEQL_URL || e?.CLAUDEQL_TOKEN) ?? {};
  return (k) => process.env[`CLAUDEQL_${k}`] || file[`CLAUDEQL_${k}`] || '';
}
const VALID_URL = /^https?:\/\/[^\s/]+/i;
function build(get) {
  const url = String(get('URL')).trim().replace(/\/+$/, '');
  const token = String(get('TOKEN')).trim();
  const server = get('MCP_NAME') || 'claudeql';
  return url && token && VALID_URL.test(url) ? { url, token, server } : null;
}

export function config() {
  const copy = readJsonFile(process.env.CLAUDEQL_CLOUD_FILE ?? CLOUD_FILE, null);
  if (copy && process.env.CLAUDE_CODE_REMOTE !== 'true') return null;
  const get = settingsEnv();
  // The cloud copy's own server and token come first: the cloud environment has no settings of the person's.
  return build(copy ? (k) => (k === 'URL' ? copy.url : k === 'TOKEN' ? copy.token : '') || get(k) : get);
}

/** This machine's own server and token, never the cloud copy's: for the cloud copy's tool when a machine still calls it. */
export const machineConfig = () => build(settingsEnv());

/** Why there is no config: 'missing' (nothing set) or 'bad-url' (a URL that does not start with http:// or https://). */
export function setupProblem() {
  const get = settingsEnv();
  const url = String(get('URL')).trim();
  if (!url || !get('TOKEN')) return 'missing';
  return VALID_URL.test(url) ? null : 'bad-url';
}

/** A short name for one server and token: what was sent to one is not what another has. */
export const targetOf = (cfg) => crypto.createHash('sha256').update(`${cfg.url}\n${cfg.token}`).digest('hex').slice(0, 16);

/** Refusals that are about the size or the shape of what was sent, whoever says so: a server, or a gateway before it. */
export const TOO_LARGE = [413, 414, 422, 431];
/** The address to set instead, when CLAUDEQL_URL answers with a redirect. */
function redirectedTo(cfg, route, location) {
  try {
    const u = new URL(location, `${cfg.url}${route}`);
    const at = route.split('?')[0];
    return `${u.origin}${u.pathname.endsWith(at) ? u.pathname.slice(0, -at.length) : ''}`;
  } catch { return null; }
}
/**
 * gzip: the body goes compressed, for one that is too large as it is.
 * An error carries the HTTP status; network: true when the server was not reached or did not answer in time;
 * status 'bad-reply' when something that is not ClaudeQL answered: an HTML page, a cut-off body, a redirect, or a refusal
 * without ClaudeQL's own { error }, such as the 403 of a company proxy. Only ClaudeQL itself can refuse a task.
 */
export async function call(cfg, method, route, body, timeoutMs = 4000, { gzip = false } = {}) {
  let res;
  let raw;
  try {
    res = await fetch(`${cfg.url}${route}`, {
      method,
      // A redirect to another origin would drop the token, and turn a POST into a GET.
      redirect: 'manual',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...(gzip && body ? { 'content-encoding': 'gzip' } : {}) },
      body: body ? (gzip ? zlib.gzipSync(JSON.stringify(body)) : JSON.stringify(body)) : undefined,
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    });
    raw = await res.text();
  } catch (e) {
    throw Object.assign(new Error(`ClaudeQL could not be reached at ${cfg.url}`), { network: true, cause: e });
  }
  let data = null;
  try { data = JSON.parse(raw); } catch {}
  const isObject = data && typeof data === 'object' && !Array.isArray(data);
  const notOurs = () => new Error(`${cfg.url} did not answer as ClaudeQL does: check CLAUDEQL_URL`);
  if (res.status >= 300 && res.status < 400) {
    const to = redirectedTo(cfg, route, res.headers.get('location') ?? '');
    throw Object.assign(to ? new Error(`CLAUDEQL_URL redirects to ${to}: use that address`) : notOurs(), { status: 'bad-reply', redirect: to });
  }
  if (!res.ok) {
    const said = isObject && typeof data.error === 'string' && data.error;
    if (!said && res.status < 500 && !TOO_LARGE.includes(res.status)) throw Object.assign(notOurs(), { status: 'bad-reply' });
    throw Object.assign(new Error(said || `HTTP ${res.status}`), { status: res.status });
  }
  if (!isObject) throw Object.assign(notOurs(), { status: 'bad-reply' });
  noteContact(targetOf(cfg));
  return data;
}

// ---------- answers on their way ----------
// Each task's answers are written to ~/.claudeql/answers/<task>.json, with the server and token they are for, before they
// are sent, and removed once the server has them. Any hook or tool of the same server sends what an earlier one could not.
const ANSWERS = path.join(HOME, 'answers');
const LEGACY_QUEUE = path.join(HOME, 'queue.jsonl');
const answerFile = (taskId) => path.join(ANSWERS, `${String(taskId).replace(/[^\w.-]/g, '_').slice(0, 150)}.json`);
/** Answers that cannot be sent are dropped after this long. */
const ANSWERS_KEEP_MS = 14 * 86400000;

/** Writes one task's answers down. Answers already waiting for the same task are kept, the new ones replacing the same questions. */
function keepAnswers(to, payload) {
  const file = answerFile(payload.task_id);
  const old = readJsonFile(file, null);
  const merged = old?.to === to && Array.isArray(old.payload?.answers)
    ? { ...payload, answers: [...old.payload.answers.filter((a) => !payload.answers.some((b) => b.question_id === a.question_id)), ...payload.answers] }
    : payload;
  writeJsonFile(file, { to, at: new Date().toISOString(), payload: merged });
  return { file, payload: merged };
}

/** An older plugin kept answers in one queue.jsonl with no server: they go to the one set now, once. */
function migrateQueue(to) {
  let text;
  try { text = fs.readFileSync(LEGACY_QUEUE, 'utf8'); } catch { return; }
  for (const l of text.split('\n').filter(Boolean).slice(-200)) {
    try { const p = JSON.parse(l); if (p?.task_id && Array.isArray(p.answers)) keepAnswers(to, p); } catch {}
  }
  fs.rmSync(LEGACY_QUEUE, { force: true });
}

/** Sends one file of answers. Returns the server's reply, or throws as call() does. The file goes once the server has it or will never take it. */
async function sendFile(cfg, file, payload, ms) {
  try {
    const res = await call(cfg, 'POST', '/api/v1/answers', payload, ms);
    fs.rmSync(file, { force: true });
    return res;
  } catch (e) {
    if ([400, 401, 403].includes(e.status)) fs.rmSync(file, { force: true }); // sending it again will not help
    throw e;
  }
}

/**
 * Sends one task's answers. They are written down first: a hook or a tool that runs out of time loses none.
 * Returns { sent: true, saved, dropped: [{ question_id, reason }] } when the server has them, or { sent: false, queued, error }.
 */
export async function sendAnswers(cfg, payload, { deadline = Infinity } = {}) {
  const to = targetOf(cfg);
  let kept;
  try { kept = keepAnswers(to, payload); } catch (e) { kept = null; }
  const ms = Math.min(4000, deadline - Date.now());
  if (ms < 300) return { sent: false, queued: Boolean(kept), error: null };
  try {
    const res = kept ? await sendFile(cfg, kept.file, kept.payload, ms) : await call(cfg, 'POST', '/api/v1/answers', payload, ms);
    return { sent: true, saved: res.saved, dropped: Array.isArray(res.dropped) ? res.dropped : [] };
  } catch (e) {
    const queued = Boolean(kept) && fs.existsSync(kept.file);
    return { sent: false, queued, error: e };
  }
}

/**
 * Sends the answers earlier hooks or tools could not, for this server and token, until the time is up or the server does
 * not answer. left(): the milliseconds this may still take. Returns how many were sent.
 */
export async function replayAnswers(cfg, to, left, { now = Date.now() } = {}) {
  try { migrateQueue(to); } catch {}
  let names;
  try { names = fs.readdirSync(ANSWERS).filter((f) => f.endsWith('.json')); } catch { return 0; }
  let sent = 0;
  for (const name of names) {
    const file = path.join(ANSWERS, name);
    const a = readJsonFile(file, null);
    if (!a?.payload) { try { if (now - fs.statSync(file).mtimeMs > 60000) fs.rmSync(file, { force: true }); } catch {} continue; }
    if (now - Date.parse(a.at ?? 0) > ANSWERS_KEEP_MS) { fs.rmSync(file, { force: true }); continue; }
    if (a.to !== to) continue; // for another server or token: it waits for a hook of that one
    const ms = Math.min(2000, left());
    if (ms < 400) break;
    try { await sendFile(cfg, file, a.payload, ms); sent++; } catch (e) {
      if (stopsRound(e)) break;
    }
  }
  return sent;
}

// ---------- a server that does not answer ----------
// After a timeout or a network error, the hooks leave the server alone for a while: a session never waits for it at every stop.
const BACKOFF = path.join(HOME, 'backoff.json');
export const BACKOFF_MS = 10 * 60000;
/** True when `at` was less than `ms` ago. A time ahead of now is from a clock that was wrong: it holds nothing back. */
export const within = (at, ms, now = Date.now()) => Number.isFinite(at) && now >= at && now - at < ms;
/** True while the hooks leave this server and token alone. */
export const backingOff = (to, now = Date.now()) => { const b = readJsonFile(BACKOFF, null); return b?.to === to && within(b.until - BACKOFF_MS, BACKOFF_MS, now); };
/** Called with an error of call(): a server that was not reached, or did not answer in time, is left alone for a while. */
export function noteFailure(to, e) {
  if (!e?.network) return;
  const b = readJsonFile(BACKOFF, null);
  // since: the first failure of this row, until the server answers again.
  try { writeJsonFile(BACKOFF, { to, until: Date.now() + BACKOFF_MS, since: b?.to === to && b.since <= Date.now() ? b.since : Date.now() }); } catch {}
}
/** The server answered: it is not away. A pause that runs goes on, as a slow server answers too. */
function noteContact(to) {
  const b = readJsonFile(BACKOFF, null);
  if (b?.to === to && b.since) { try { writeJsonFile(BACKOFF, { to, until: b.until }); } catch {} }
}
/** Since when this server was not reached, when that is a day or more ago; else null. */
export function awaySince(to, now = Date.now()) {
  const b = readJsonFile(BACKOFF, null);
  return b?.to === to && b.since && now - b.since >= 86400000 ? b.since : null;
}
/** An error that says nothing about the one thing sent: the server is away, busy, or not ClaudeQL. The rest waits for a later hook. */
export const stopsRound = (e) => Boolean(e?.network) || e?.status === 'bad-reply' || e?.status >= 500 || [404, 408, 425, 429].includes(e?.status);

// ---------- notices ----------
const NOTICES = path.join(HOME, 'notice.json');
/**
 * True when the notice `key` may be shown now, and notes that it was: at most once every `every` milliseconds, or once
 * for each value of `version`.
 */
export function mayNotice(key, { every = 86400000, version = null, now = Date.now() } = {}) {
  const seen = readJsonFile(NOTICES, {}) ?? {};
  const last = seen[key];
  if (last && (version != null ? last.version === version : within(last.at ?? 0, every, now))) return false;
  try { writeJsonFile(NOTICES, { ...seen, [key]: { at: now, ...(version != null ? { version } : {}) } }); } catch { return false; }
  return true;
}
