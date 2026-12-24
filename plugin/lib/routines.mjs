// Cloud routines: which one a cloud run belongs to, with no setting in its environment.
// When the person sets ClaudeQL up, Claude lists their cloud routines in ~/.claudeql/routines.json with each one's prompt.
// The plugin keeps only a fingerprint of the prompt: it rewrites the file without the prompt and sends the fingerprint.
// A cloud run hashes its own opening prompt the same way and asks the server whose it is.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { targetOf, readJsonFile } from './client.mjs';

/** A prompt's fingerprint: spaces folded, so a copy that wraps lines differently matches. Never the text. */
export function promptFp(text) {
  // claude.ai adds notes to the prompt of a run, such as when it fired: they are not the routine's prompt.
  const t = String(text ?? '').replace(/<system-reminder>[\s\S]*?(<\/system-reminder>|$)/g, ' ').replace(/\s+/g, ' ').trim();
  return t ? crypto.createHash('sha256').update(t).digest('hex').slice(0, 32) : null;
}

const FP_RE = /^[a-f0-9]{32}$/;
const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);

/** One routine as it is kept and sent: names and settings, and a fingerprint in place of the prompt. */
export function routineEntry(r) {
  const name = str(r?.name, 80);
  if (!name) return null;
  const fp = r.prompt != null ? promptFp(r.prompt) : FP_RE.test(r.fp ?? '') ? r.fp : null;
  return {
    name, schedule: str(r.schedule, 80), enabled: typeof r.enabled === 'boolean' ? r.enabled : null,
    id: str(r.id, 80), last_run_at: str(r.last_run_at, 40), fp,
  };
}

/**
 * The cloud routines of ~/.claudeql/routines.json, or null when there is no such file.
 * A file that still holds prompts is written again with their fingerprints only.
 */
export function readCloudRoutines(home) {
  const file = path.join(home, 'routines.json');
  let data;
  data = readJsonFile(file, null);
  const raw = Array.isArray(data) ? data : Array.isArray(data?.cloud) ? data.cloud : null;
  if (!raw) return null;
  const list = raw.map(routineEntry).filter(Boolean).slice(0, 200);
  if (raw.some((r) => r && r.prompt != null)) writeCloudRoutines(home, list);
  return list;
}

/** The folder scripts/cloud-copy.mjs makes the cloud copy in. */
export const copyFolder = (home) => path.join(home, 'cloud-plugin');
/** The server and token inside a cloud copy, as targetOf names them, or null. */
export function copyTarget(folder) {
  const c = readJsonFile(path.join(folder, 'cloud.json'), null);
  return c?.url && c.token ? targetOf(c) : null;
}
/**
 * The cloud copy of the plugin on claude.ai: { at, to, version }. at: when it was saved there (ISO, from routines.json), or null.
 * to: the server and token it was made with, as targetOf names them; null when nothing says. version: the plugin it is a copy of, or null.
 */
export function readCloudSetup(home) {
  const saved = readJsonFile(path.join(home, 'routines.json'), null);
  const at = saved?.cloudSetupAt;
  return {
    at: typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString() : null,
    to: typeof saved?.cloudSetupTo === 'string' ? saved.cloudSetupTo : copyTarget(copyFolder(home)),
    version: readJsonFile(path.join(copyFolder(home), '.claude-plugin', 'plugin.json'), null)?.version ?? null,
  };
}
/** When the cloud copy was saved, for the server and token `to`: null for a copy that still sends to another one. */
export function cloudSetupAt(home, to) {
  const s = readCloudSetup(home);
  return s.at && (!s.to || s.to === to) ? s.at : null;
}
/**
 * A new cloud copy was made for `to`. The date of the last save stays only when that one was made for the same server and token:
 * otherwise the copy on claude.ai still sends elsewhere, until the new one is saved.
 */
export function noteCloudCopy(home, before, to) {
  const file = path.join(home, 'routines.json');
  const saved = readJsonFile(file, null);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
  const was = typeof saved.cloudSetupTo === 'string' ? saved.cloudSetupTo : before;
  const { cloudSetupAt: at, ...rest } = saved;
  writeWhole(file, { ...rest, ...(at && (!was || was === to) ? { cloudSetupAt: at } : {}), cloudSetupTo: to });
}
function writeWhole(file, value) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

/** Keeps a list of cloud routines on this machine, with no prompt in it. What is known of the cloud copy stays. */
export function writeCloudRoutines(home, list) {
  try {
    fs.mkdirSync(home, { recursive: true });
    const { at, to } = readCloudSetup(home);
    writeWhole(path.join(home, 'routines.json'), { cloud: list.map(routineEntry).filter(Boolean), ...(at ? { cloudSetupAt: at, ...(to ? { cloudSetupTo: to } : {}) } : {}) });
  } catch {}
}

/** The name of the routine a cloud run belongs to, from its opening prompt, or null. */
export async function routineByPrompt(cfg, call, text, timeoutMs) {
  const fp = promptFp(text);
  if (!fp || !cfg || timeoutMs < 300) return null;
  try { return (await call(cfg, 'GET', `/api/v1/routines/name?fp=${fp}`, null, timeoutMs))?.name ?? null; } catch { return null; }
}
