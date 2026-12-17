// Tasks on their way to the server. A task's record is written to ~/.claudeql/tasks/ before it is sent and taken away once
// the server has it, so a server that is slow or away, or a hook that runs out of time, loses none: the next hook sends it.
// A task sent again is only recorded. Its questions are not asked: the turn they were about is over.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, call, readJsonFile, writeJsonFile } from './client.mjs';

const DIR = path.join(HOME, 'tasks');
/** A record younger than this may still be on its way, from a hook that is running. */
const IN_FLIGHT_MS = 30000;
const KEEP_MS = 14 * 86400000;
const nameOf = (taskId) => `${String(taskId).replace(/[^\w.-]/g, '_').slice(0, 150)}.json`;

/** Writes a task down before it is sent. to: the server and token it is for; query: what the questions route is given. */
export function keepTask(to, taskId, query) {
  const file = path.join(DIR, nameOf(taskId));
  try { fs.mkdirSync(DIR, { recursive: true }); writeJsonFile(file, { to, at: new Date().toISOString(), q: query }); } catch { return null; }
  return file;
}

/** The server has it, or will never take it. */
export function dropTask(file) {
  try { if (file) fs.rmSync(file, { force: true }); } catch {}
}

/**
 * Sends the tasks an earlier hook could not, oldest first, until the time is up or the server does not answer.
 * left(): the milliseconds this may still take. Returns how many were sent.
 */
export async function replayTasks(cfg, to, left, { each = 1500, now = Date.now() } = {}) {
  let names;
  try { names = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')); } catch { return 0; }
  const files = [];
  for (const name of names) {
    const file = path.join(DIR, name);
    try {
      const age = now - fs.statSync(file).mtimeMs;
      if (age > KEEP_MS) fs.rmSync(file, { force: true });
      else if (age > IN_FLIGHT_MS) files.push({ file, age });
    } catch {}
  }
  let sent = 0;
  for (const { file } of files.sort((a, b) => b.age - a.age)) {
    const ms = Math.min(each, left());
    if (ms < 400) break;
    const t = readJsonFile(file, null);
    if (!t?.q || t.to !== to) continue; // for another server or token: it waits for a hook of that one
    try {
      await call(cfg, 'GET', `/api/v1/questions?${t.q}&ask=0&replay=1&at=${encodeURIComponent(t.at ?? '')}`, null, ms);
    } catch (e) {
      if (![400, 401, 403, 404].includes(e.status)) break; // the server is away: the rest waits too
    }
    dropTask(file);
    sent++;
  }
  return sent;
}
