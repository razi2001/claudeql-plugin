// The project a working folder belongs to: the name of its repository, or of the folder.
// The hook and the usage reader both ask here, so one piece of work has one project name in every table.
// Names are kept in ~/.claudeql/projects.json: a folder that is gone later, such as a worktree, keeps the name it had,
// and a scan does not ask git about every folder again.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HOME, readJsonFile, writeJsonFile } from './client.mjs';

const FILE = path.join(HOME, 'projects.json');
/** A name is asked from git again after this long, in case the folder got a remote or a new one. */
const FRESH_MS = 7 * 86400000;
/** A worktree Claude Code made: <repository>/.claude/worktrees/<name>, and anything under it. */
const WORKTREE = /^(.+?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+/;

/** The desktop app's side notes run in a folder of their own, side-session-notes/local_<uuid>: not a project. */
const SIDE = /[\\/]side-session-notes([\\/]|$)|(^|[\\/])local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[\\/]?$/i;
export const sideFolder = (cwd) => typeof cwd === 'string' && SIDE.test(cwd);

function fromGit(cwd) {
  try {
    const url = execFileSync('git', ['-C', cwd, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
    return url.replace(/\.git$/, '').split(/[/:]/).filter(Boolean).pop() || null;
  } catch { return null; }
}

/**
 * Returns { projectOf, save }. projectOf(cwd): the project's name, or null with no folder. save(): writes the names learned.
 * A worktree under .claude/worktrees is named after the repository it was cut from, whether or not it is still on disk.
 */
export function projectNames({ file = FILE, now = Date.now(), git = fromGit, exists = fs.existsSync } = {}) {
  const cache = readJsonFile(file, {}) ?? {};
  let dirty = false;
  const lookup = (dir) => {
    const hit = cache[dir];
    const there = exists(dir);
    if (hit?.name && (!there || now - (hit.at ?? 0) < FRESH_MS)) return hit.name;
    // A folder that is gone has nothing to ask git: the name it had, or its own.
    if (!there) return path.basename(dir);
    const name = git(dir) ?? path.basename(dir);
    cache[dir] = { name, at: now };
    dirty = true;
    return name;
  };
  return {
    projectOf(cwd) {
      if (!cwd || typeof cwd !== 'string' || sideFolder(cwd)) return null;
      const wt = WORKTREE.exec(cwd);
      return lookup(wt ? wt[1] : cwd) || null;
    },
    save() {
      if (!dirty) return;
      // Another session may have learned names meanwhile: keep them.
      try { writeJsonFile(file, { ...(readJsonFile(file, {}) ?? {}), ...cache }); } catch {}
      dirty = false;
    },
  };
}
