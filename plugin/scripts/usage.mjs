#!/usr/bin/env node
// Sends this machine's usage per day. The hook starts it in the background at session start and at the end of a task,
// so a session never waits for it. The first time it sends the last 30 days. After that, at most once an hour:
// today, the days since the last send, and the day
// before, which was not over when it was sent. A new server or token starts over, so a machine that moves to another
// workspace sends its 30 days there too. Any failure ends quietly; the next session tries again.
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { config, call, readJsonFile, writeJsonFile, HOME } from '../lib/client.mjs';
import { transcriptsRoot, listTranscripts, dailyUsage, connectorNames, dayOf, dayStart } from '../lib/usage.mjs';

const FILE = path.join(HOME, 'usage.json');
const DAYS = 30;
const EVERY = 3600000;
// What a send holds. A machine that last sent an older shape sends its 30 days again, so the new parts reach the days already sent.
const SHAPE = 2;
// A cloud session lives in a machine that is thrown away after the run: it sends every time, and only its own days.
const ROUTINE = (process.env.CLAUDEQL_ROUTINE ?? '').trim().slice(0, 80) || null;
const SHORT_LIVED = Boolean(ROUTINE) || process.env.CLAUDE_CODE_REMOTE === 'true';

/** The repository name from its git remote, or the folder name. */
function projectOf(cwd) {
  if (!cwd) return null;
  try {
    const url = execFileSync('git', ['-C', cwd, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
    const name = url.replace(/\.git$/, '').split(/[/:]/).filter(Boolean).pop();
    if (name) return name;
  } catch {}
  return path.basename(cwd);
}

try {
  const cfg = config();
  const saved = readJsonFile(FILE, {});
  const to = cfg ? crypto.createHash('sha256').update(`${cfg.url}
${cfg.token}`).digest('hex').slice(0, 16) : null;
  // Sent somewhere else before: the day it was sent does not count here. The machine keeps its id.
  const state = (saved.to === to && saved.shape === SHAPE) || (!saved.to && !saved.sentDay) ? saved : { machine: saved.machine };
  const now = Date.now();
  const today = dayOf(now);
  if (cfg && (state.sentDay !== today || now - (state.sentAt ?? 0) >= EVERY || SHORT_LIVED || process.env.CLAUDEQL_USAGE_FORCE)) {
    const oldest = dayStart(now, DAYS - 1);
    const sent = state.sentDay ? new Date(`${state.sentDay}T00:00:00`).getTime() : NaN;
    const from = SHORT_LIVED ? dayStart(now, 1) : Number.isFinite(sent) ? Math.max(oldest, dayStart(sent, 1)) : oldest;
    const machine = state.machine ?? crypto.randomUUID();
    const rows = dailyUsage(listTranscripts(transcriptsRoot(), from), from, projectOf, { routine: ROUTINE });
    // Only the names of connectors that were used.
    const used = new Set(rows.flatMap((r) => Object.keys(r.mcps)));
    const names = connectorNames(new Set([...used].filter((k) => k.startsWith('connector-'))));
    // A week per call, so a heavy month stays under the server's size limit.
    for (let start = from; dayOf(start) <= today; start = dayStart(start + 36 * 3600000, -6)) {
      const a = dayOf(start);
      const end = dayOf(dayStart(start + 12 * 3600000, -6));
      const b = end > today ? today : end;
      await call(cfg, 'POST', '/api/v1/usage', { machine, from: a, to: b, mcp_names: names, rows: rows.filter((r) => r.day >= a && r.day <= b) }, 20000);
    }
    writeJsonFile(FILE, { machine, sentDay: today, sentAt: now, to, shape: SHAPE });
  }
} catch (e) {
  if (process.env.CLAUDEQL_DEBUG) console.error(e);
}
process.exit(0);
