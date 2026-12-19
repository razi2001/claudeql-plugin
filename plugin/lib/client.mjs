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
const QUEUE = path.join(HOME, 'queue.jsonl');

export function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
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

export function config() {
  const copy = readJsonFile(process.env.CLAUDEQL_CLOUD_FILE ?? CLOUD_FILE, null);
  if (copy && process.env.CLAUDE_CODE_REMOTE !== 'true') return null;
  // The tool's process may not get Claude Code's settings env: read the same two keys from the settings file then.
  const file = { ...(readJsonFile(process.env.CLAUDEQL_SETTINGS ?? path.join(os.homedir(), '.claude', 'settings.json'), {})?.env ?? {}),
    ...(copy ? { CLAUDEQL_URL: copy.url, CLAUDEQL_TOKEN: copy.token } : {}) };
  const get = (k) => process.env[`CLAUDEQL_${k}`] || file[`CLAUDEQL_${k}`] || '';
  const url = get('URL').replace(/\/+$/, '');
  const token = get('TOKEN');
  const server = get('MCP_NAME') || 'claudeql';
  return url && token ? { url, token, server } : null;
}

/** A short name for one server and token: what was sent to one is not what another has. */
export const targetOf = (cfg) => crypto.createHash('sha256').update(`${cfg.url}\n${cfg.token}`).digest('hex').slice(0, 16);

/** gzip: the body goes compressed, for one that is too large as it is. An error carries the HTTP status, or none when the server was not reached. */
export async function call(cfg, method, route, body, timeoutMs = 4000, { gzip = false } = {}) {
  const res = await fetch(`${cfg.url}${route}`, {
    method,
    headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', ...(gzip && body ? { 'content-encoding': 'gzip' } : {}) },
    body: body ? (gzip ? zlib.gzipSync(JSON.stringify(body)) : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { status: res.status });
  return data;
}

/**
 * Sends one task's answers, and any an earlier offline run left in the queue. Each task is sent on its own.
 * The new answers are written to the queue before anything is sent, and sent first: a hook that runs out of time loses none.
 * deadline: a time after which nothing more is tried; what is left stays queued.
 */
export async function sendAnswers(cfg, payload, { deadline = Infinity } = {}) {
  const queued = fs.existsSync(QUEUE) ? fs.readFileSync(QUEUE, 'utf8').split('\n').filter(Boolean).slice(-200) : [];
  const all = [payload, ...queued.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)];
  fs.mkdirSync(HOME, { recursive: true });
  fs.appendFileSync(QUEUE, `${JSON.stringify(payload)}\n`);
  const left = [];
  for (const p of all) {
    const ms = Math.min(4000, deadline - Date.now());
    if (ms < 300) { left.push(p); continue; }
    try {
      await call(cfg, 'POST', '/api/v1/answers', p, ms);
    } catch (e) {
      if (e.status === 401 || e.status === 400) continue; // retrying won't help
      left.push(p);
    }
  }
  if (left.length) fs.writeFileSync(QUEUE, `${left.map((p) => JSON.stringify(p)).join('\n')}\n`);
  else fs.rmSync(QUEUE, { force: true });
  return all.length - left.length;
}
