// The project a working folder belongs to: the name of its repository, or of the folder.
// The hook and the usage reader both ask here, so one piece of work has one project name in every table.
// Names are kept in ~/.claudeql/projects.json: a folder that is gone later, such as a worktree, keeps the name it had,
// and a scan does not ask git about every folder again.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HOME, readJsonFile, writeJsonFile, within } from './client.mjs';

const FILE = path.join(HOME, 'projects.json');
/** The file's version. Names kept by an older one, some of them paths, are asked again. */
const V = 2;
/** A name is asked from git again after this long, in case the folder got a remote or a new one. */
const FRESH_MS = 7 * 86400000;
/** A worktree Claude Code made: <repository>/.claude/worktrees/<name>, and anything under it. */
const WORKTREE = /^(.+?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+/;

/** The desktop app's side notes run in a folder of their own, side-session-notes/local_<uuid>: not a project. */
const SIDE = /[\\/]side-session-notes([\\/]|$)|(^|[\\/])local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[\\/]?$/i;
export const sideFolder = (cwd) => typeof cwd === 'string' && SIDE.test(cwd);

/** The last part of a path, whatever its slashes: a name, never a path. */
const lastPart = (p) => { const name = String(p ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop().trim(); return name && name !== '.' && name !== '..' ? name : null; };
/** The name of a repository from its remote: an address, a path of any system or a network share, with no ?query, #part, person or .git. */
export function remoteName(remote) {
  const url = String(remote ?? '').trim();
  const name = lastPart(url.replace(/^\w[\w+.-]*:\/\/.*/s, (u) => u.replace(/#.*$/s, '')).replace(/\?.*$/s, ''));
  return name?.split(':').pop().split('@').pop().replace(/\.git$/i, '').trim() || null;
}
function git(cwd, ...args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim() || null;
  } catch { return null; }
}
/** With no remote: the folder of the main repository, for a subfolder and a plain worktree too. dir: its git folder. */
export function repositoryName(dir, home = os.homedir()) {
  if (!dir) return null;
  const flat = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const at = flat(dir);
  if (!/\/\.git$/i.test(at)) return remoteName(at); // a bare repository, or a submodule: .git/modules/<name>
  const root = at.replace(/\/\.git$/i, '');
  // A home folder kept in git is not the project of everything in it.
  return root.toLowerCase() === flat(home).toLowerCase() ? null : lastPart(root);
}
const fromGit = (cwd) => remoteName(git(cwd, 'config', '--get', 'remote.origin.url'))
  ?? repositoryName(git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));

/**
 * Returns { projectOf, save }. projectOf(cwd): the project's name, or null with no folder. save(): writes the names learned.
 * A worktree under .claude/worktrees is named after the repository it was cut from, whether or not it is still on disk.
 */
export function projectNames({ file = FILE, now = Date.now(), git: ask = fromGit, exists = fs.existsSync } = {}) {
  const read = () => {
    const saved = readJsonFile(file, {}) ?? {};
    if (saved.v === V) return saved.names ?? {};
    // Of an older version's names, those of folders that are gone are kept, when they are names: git cannot be asked again.
    return Object.fromEntries(Object.entries(saved).filter(([dir, x]) => x?.name && !/[\\/?#]/.test(x.name) && !exists(dir)));
  };
  const cache = read();
  let dirty = false;
  const lookup = (dir) => {
    const hit = cache[dir];
    const there = exists(dir);
    if (hit?.name && (!there || within(hit.at ?? 0, FRESH_MS, now))) return hit.name;
    // A folder that is gone has nothing to ask git: the name it had, or its own.
    if (!there) return lastPart(dir);
    const name = ask(dir) ?? lastPart(dir);
    if (!name) return null;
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
      try { writeJsonFile(file, { v: V, names: { ...read(), ...cache } }); } catch {}
      dirty = false;
    },
  };
}
