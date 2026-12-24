// Cloud routines: which one a cloud run belongs to, with no setting in its environment.
// When the person sets ClaudeQL up, Claude lists their cloud routines in ~/.claudeql/routines.json with each one's prompt.
// The plugin keeps only a fingerprint of the prompt: it rewrites the file without the prompt and sends the fingerprint.
// A cloud run hashes its own opening prompt the same way and asks the server whose it is.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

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
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const raw = Array.isArray(data) ? data : Array.isArray(data?.cloud) ? data.cloud : null;
  if (!raw) return null;
  const list = raw.map(routineEntry).filter(Boolean).slice(0, 200);
  if (raw.some((r) => r && r.prompt != null)) writeCloudRoutines(home, list, data?.cloudSetupAt);
  return list;
}

/** When the cloud copy of the plugin was saved to claude.ai, from ~/.claudeql/routines.json (ISO), or null. */
export function readCloudSetupAt(home) {
  try {
    const at = JSON.parse(fs.readFileSync(path.join(home, 'routines.json'), 'utf8'))?.cloudSetupAt;
    return typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString() : null;
  } catch { return null; }
}

/** Keeps a list of cloud routines on this machine, with no prompt in it. */
export function writeCloudRoutines(home, list, setupAt = readCloudSetupAt(home)) {
  try {
    fs.mkdirSync(home, { recursive: true });
    const file = path.join(home, 'routines.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ cloud: list.map(routineEntry).filter(Boolean), ...(setupAt ? { cloudSetupAt: setupAt } : {}) }, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  } catch {}
}

/** The name of the routine a cloud run belongs to, from its opening prompt, or null. */
export async function routineByPrompt(cfg, call, text, timeoutMs) {
  const fp = promptFp(text);
  if (!fp || !cfg || timeoutMs < 300) return null;
  try { return (await call(cfg, 'GET', `/api/v1/routines/name?fp=${fp}`, null, timeoutMs))?.name ?? null; } catch { return null; }
}
