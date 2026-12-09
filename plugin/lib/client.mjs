// Config, local state and the HTTP client used by the plugin's hook.
// The plugin reads two variables from Claude Code's settings: CLAUDEQL_URL and CLAUDEQL_TOKEN.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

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

export function config() {
  // The tool's process may not get Claude Code's settings env: read the same two keys from the settings file then.
  const file = readJsonFile(process.env.CLAUDEQL_SETTINGS ?? path.join(os.homedir(), '.claude', 'settings.json'), {})?.env ?? {};
  const get = (k) => process.env[`CLAUDEQL_${k}`] || file[`CLAUDEQL_${k}`] || '';
  const url = get('URL').replace(/\/+$/, '');
  const token = get('TOKEN');
  const server = get('MCP_NAME') || 'claudeql';
  return url && token ? { url, token, server } : null;
}

export async function call(cfg, method, route, body, timeoutMs = 4000) {
  const res = await fetch(`${cfg.url}${route}`, {
    method,
    headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { status: res.status });
  return data;
}

/** Sends one task's answers, and any an earlier offline run left in the queue. Each task is sent on its own. */
export async function sendAnswers(cfg, payload) {
  const queued = fs.existsSync(QUEUE) ? fs.readFileSync(QUEUE, 'utf8').split('\n').filter(Boolean).slice(-200) : [];
  const all = [...queued.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean), payload];
  const left = [];
  for (const p of all) {
    try {
      await call(cfg, 'POST', '/api/v1/answers', p);
    } catch (e) {
      if (e.status === 401 || e.status === 400) continue; // retrying won't help
      left.push(p);
    }
  }
  fs.mkdirSync(HOME, { recursive: true });
  if (left.length) fs.writeFileSync(QUEUE, `${left.map((p) => JSON.stringify(p)).join('\n')}\n`);
  else fs.rmSync(QUEUE, { force: true });
  return all.length - left.length;
}
