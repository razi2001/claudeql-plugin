#!/usr/bin/env node
// Sends this machine's usage per day. The hook starts it in the background at session start and at the end of a task,
// so a session never waits for it. The first time it sends the last 30 days. After that, at most every ten minutes:
// today, the days since the last send, and the day
// before, which was not over when it was sent. A new server or token starts over, so a machine that moves to another
// workspace sends its 30 days there too. Any failure ends quietly, and is tried again after ten minutes.
// What it keeps in ~/.claudeql: machine (this machine's id, written before the first scan), usage.json (what was sent, per
// server and token), usage.lock (one sender at a time) and projects.json (the project of each working folder).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { config, call, targetOf, readJsonFile, writeJsonFile, HOME } from '../lib/client.mjs';
import { transcriptsRoot, listTranscripts, collectUsage, connectorNames, dayOf, dayStart, scheduledTasks } from '../lib/usage.mjs';
import { projectNames } from '../lib/project.mjs';
import { readTranscript } from '../lib/core.mjs';
import { routineByPrompt, readCloudRoutines, readCloudSetupAt } from '../lib/routines.mjs';

const FILE = path.join(HOME, 'usage.json');
const MACHINE = path.join(HOME, 'machine');
const LOCK = path.join(HOME, 'usage.lock');
const DAYS = 30;
const EVERY = 600000;
/** A cloud session sends more often, as its machine goes away, but not at every turn: the end of the session sends it all. */
const EVERY_SHORT = 120000;
// What a send holds. A machine that last sent an older shape sends its 30 days again, so the new parts reach the days already sent.
// 6: a routine's run counts on its first day, forked and side-note lines are the session's, context scale per session. The
// server replaces the days a higher shape sends, even with fewer tokens.
const SHAPE = 6;
// A cloud session lives in a machine that is thrown away after the run: it sends every time, and only its own days.
const ROUTINE = (process.env.CLAUDEQL_ROUTINE ?? '').trim().slice(0, 80) || null;
const SHORT_LIVED = Boolean(ROUTINE) || process.env.CLAUDEQL_SHORT_LIVED === '1' || process.env.CLAUDE_CODE_REMOTE === 'true';
// The hook that waits for this script says how long it has.
const DEADLINE = Number(process.env.CLAUDEQL_USAGE_BUDGET_MS) > 0 ? Date.now() + Number(process.env.CLAUDEQL_USAGE_BUDGET_MS) : Infinity;
/** What the server takes in one call. */
const MAX_ROWS = 3000;
const MAX_RUNS = Number(process.env.CLAUDEQL_MAX_RUNS) || 1500;
/** A lock older than this was left by a sender that died. */
const STALE_MS = 10 * 60000;
/** A token the server refused is tried again after this long: reading a month of transcripts at every stop helps nobody. */
const REFUSED_MS = 6 * 3600000;

/**
 * This machine's id. It is written before anything is read, so two senders that start together share one.
 * A new one is made from the machine, the person, their home folder and the transcripts read: a reinstall that loses ~/.claudeql gets the same
 * id back, so its 30 days replace what the server has instead of being stored twice.
 */
function derivedMachineId() {
  let user = process.env.USER ?? process.env.USERNAME ?? '';
  try { user = os.userInfo().username; } catch {}
  // The transcripts it reads, too: two Claude Code config folders of one person are two machines.
  return crypto.createHash('sha256').update(`${os.hostname()}\n${user}\n${os.homedir()}\n${path.resolve(transcriptsRoot())}`).digest('hex').slice(0, 32);
}
function machineId(saved) {
  try { const id = fs.readFileSync(MACHINE, 'utf8').trim(); if (id) return id; } catch {}
  const id = typeof saved.machine === 'string' && saved.machine ? saved.machine : derivedMachineId();
  fs.mkdirSync(HOME, { recursive: true });
  try { fs.writeFileSync(MACHINE, id, { flag: 'wx' }); return id; } catch { return fs.readFileSync(MACHINE, 'utf8').trim() || id; }
}

/** One sender at a time. Returns false when another one is at work. wait: how long to wait for it to finish, when this send has to happen. */
async function lock(wait = 0) {
  fs.mkdirSync(HOME, { recursive: true });
  const until = Math.min(Date.now() + wait, DEADLINE - 2000);
  for (let stale = 0; ;) {
    try { fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' }); return true; } catch {}
    try {
      const pid = Number(fs.readFileSync(LOCK, 'utf8'));
      let alive = true;
      try { process.kill(pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
      // A lock a dead sender left is taken away, a few times at most: another sender may be doing the same.
      if ((!alive || Date.now() - fs.statSync(LOCK).mtimeMs >= STALE_MS) && stale++ < 3) { fs.rmSync(LOCK, { force: true }); continue; }
    } catch { /* it was given back just now */ }
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** What was sent where: { machine, targets: { <server and token>: { sentDay, sentAt, shape, failedAt } } }. An older file held one target. */
function readState() {
  const saved = readJsonFile(FILE, {}) ?? {};
  const targets = saved.targets && typeof saved.targets === 'object' ? saved.targets
    : saved.to ? { [saved.to]: { sentDay: saved.sentDay, sentAt: saved.sentAt, shape: saved.shape } } : {};
  return { saved, targets };
}

let locked = false;
try {
  const cfg = config();
  const to = cfg ? targetOf(cfg) : null;
  const now = Date.now();
  const today = dayOf(now);
  const force = Boolean(process.env.CLAUDEQL_USAGE_FORCE);
  const every = SHORT_LIVED ? EVERY_SHORT : EVERY;
  // Sent somewhere else before: the day it was sent does not count here. Each server and token has its own state.
  const due = () => {
    const { saved, targets } = readState();
    const t = targets[to] ?? {};
    const state = t.shape === SHAPE ? t : {};
    // A send that failed, such as with a revoked token, is not tried again at every stop.
    const wait = !force && now - (t.failedAt ?? 0) < (t.refused ? REFUSED_MS : every);
    return { saved, targets, state, go: !wait && (state.sentDay !== today || now - (state.sentAt ?? 0) >= every || force) };
  };
  if (cfg && due().go && (locked = await lock(force || SHORT_LIVED ? 5000 : 0))) {
    // Another sender may have finished while this one waited for its turn.
    const { saved, targets, state, go } = due();
    // A cloud session that is resumed in a new machine keeps its id, so what it sends again replaces what it sent.
    const cloud = SHORT_LIVED && process.env.CLAUDE_CODE_REMOTE_SESSION_ID ? `c-${crypto.createHash('sha256').update(process.env.CLAUDE_CODE_REMOTE_SESSION_ID).digest('hex').slice(0, 32)}` : null;
    const machine = cloud ?? machineId(saved);
    const keep = (t) => writeJsonFile(FILE, { machine, targets: { ...readState().targets, [to]: t } });
    if (go) {
      try {
        const oldest = dayStart(now, DAYS - 1);
        const sent = state.sentDay ? new Date(`${state.sentDay}T00:00:00`).getTime() : NaN;
        const from = SHORT_LIVED ? dayStart(now, 1) : Number.isFinite(sent) ? Math.max(oldest, dayStart(sent, 1)) : oldest;
        const names0 = projectNames();
        const files = listTranscripts(transcriptsRoot(), from);
        // A cloud run with no CLAUDEQL_ROUTINE is named by its opening prompt.
        const named = cloud && !ROUTINE ? await routineByPrompt(cfg, call, files.map((f) => readTranscript(f, 0).opening).find(Boolean), 3000) : null;
        const { rows, runs } = collectUsage(files, from, names0.projectOf, { routine: ROUTINE ?? named });
        // A cloud run names its claude.ai session, so the person who ran it can open it from ClaudeQL.
        if (cloud) for (const r of runs) r.remote = process.env.CLAUDE_CODE_REMOTE_SESSION_ID;
        names0.save();
        // This machine's scheduled tasks, by name, so each shows before its first run. A cloud machine has none.
        if (!cloud) {
          const tasks = scheduledTasks(path.join(path.dirname(transcriptsRoot()), 'scheduled-tasks'));
          if (tasks) await call(cfg, 'POST', '/api/v1/routines', { kind: 'scheduled', routines: tasks }, 8000).catch(() => {});
          const clouds = readCloudRoutines(HOME);
          if (clouds) await call(cfg, 'POST', '/api/v1/routines', { kind: 'cloud', routines: clouds, setupAt: readCloudSetupAt(HOME) }, 8000).catch(() => {});
        }
        const fromDay = dayOf(from);
        // Only the names of connectors that were used, or that sat in a session's context.
        const used = new Set(rows.flatMap((r) => [...Object.keys(r.mcps), ...Object.keys(r.context?.servers ?? {})]));
        const names = connectorNames(new Set([...used].filter((k) => k.startsWith('connector-'))));
        /**
         * One call. The server replaces the days it gets rows for, so rows are only ever split between days.
         * Too many rows, or too large: half the days at a time; one day that is too large goes compressed.
         * The server says how many rows it kept: fewer than were sent is a failure, not a success.
         */
        const post = async (a, b, list, runList) => {
          const days = [...new Set(list.map((r) => r.day))].sort();
          const halves = async () => {
            const mid = days[Math.floor(days.length / 2)];
            await post(a, b, list.filter((r) => r.day < mid), runList);
            await post(a, b, list.filter((r) => r.day >= mid), []);
          };
          if (list.length > MAX_ROWS && days.length > 1) return halves();
          // tz: this machine's minutes ahead of UTC, so the server can put what Claude Code's telemetry reports on the machine's day.
          const body = { machine, shape: SHAPE, from: a, to: b, tz: -new Date().getTimezoneOffset(), mcp_names: names, rows: list, runs: runList };
          const ms = () => Math.min(30000, DEADLINE - Date.now());
          let res;
          try {
            res = await call(cfg, 'POST', '/api/v1/usage', body, ms());
          } catch (e) {
            if (e.status !== 413) throw e;
            if (days.length > 1) return halves();
            res = await call(cfg, 'POST', '/api/v1/usage', body, ms(), { gzip: true });
          }
          if (Number.isFinite(res?.saved) && res.saved !== list.length) throw new Error(`the server kept ${res.saved} of ${list.length} rows`);
        };
        // A session's runs go in one call, whole: the server replaces a session's runs with what a call holds.
        // The call is the one of the week its first run started in; one that started before the first week goes with the first.
        const clamp = (d) => (d < fromDay ? fromDay : d > today ? today : d);
        const bySession = new Map();
        for (const r of runs) bySession.set(r.session, [...(bySession.get(r.session) ?? []), r]);
        const sessions = [...bySession.values()].map((list) => ({ day: list.map((r) => clamp(r.day)).sort()[0], list }));
        // A week per call, so a heavy month stays under the server's size limit.
        for (let start = from; dayOf(start) <= today; start = dayStart(start + 36 * 3600000, -6)) {
          const a = dayOf(start);
          const end = dayOf(dayStart(start + 12 * 3600000, -6));
          const b = end > today ? today : end;
          const slices = [[]];
          for (const s of sessions.filter((x) => x.day >= a && x.day <= b)) {
            if (slices.at(-1).length && slices.at(-1).length + s.list.length > MAX_RUNS) slices.push([]);
            slices.at(-1).push(...s.list);
          }
          const mine = rows.filter((r) => r.day >= a && r.day <= b);
          // A week with nothing in it is not sent, but for the last one: the server learns the machine is alive.
          if (!mine.length && !slices[0].length && b !== today) continue;
          for (let i = 0; i < slices.length; i++) await post(a, b, i ? [] : mine, slices[i]);
        }
        keep({ sentDay: today, sentAt: now, shape: SHAPE });
      } catch (e) {
        keep({ ...state, failedAt: now, refused: e?.status === 401 || e?.status === 403 });
        throw e;
      }
    }
  }
} catch (e) {
  if (process.env.CLAUDEQL_DEBUG) console.error(e);
}
if (locked) { try { fs.rmSync(LOCK, { force: true }); } catch {} }
process.exit(0);
