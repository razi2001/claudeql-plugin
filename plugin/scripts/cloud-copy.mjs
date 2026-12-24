#!/usr/bin/env node
// Makes the cloud copy of this plugin: the same plugin, named claudeql-cloud, with the server and token in cloud.json.
// Claude uploads that folder to the person's claude.ai account with SavePlugin, and every cloud session loads it.
//   node cloud-copy.mjs [--out ~/.claudeql/cloud-plugin]
// The server and token come together from one place: CLAUDEQL_URL and CLAUDEQL_TOKEN of this process, else of Claude Code's
// settings file, so the token never shows in a command or a transcript. --url and --token, both or neither, are for tests.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { readText, readJsonFile, settingsFiles, targetOf } from '../lib/client.mjs';
import { copyFolder, copyTarget, noteCloudCopy } from '../lib/routines.mjs';

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
const fail = (msg) => { console.error(msg); process.exit(2); };
/** Both keys, or the one that is missing said by name. from: where they were looked for. */
const both = (url, token, from) => {
  if (!url || !token) fail(`${url ? 'CLAUDEQL_TOKEN' : 'CLAUDEQL_URL'} is missing from ${from}.`);
  return [url, token];
};
// Never a URL from one place and a token from another: the token would go to a server it does not belong to.
const pick = () => {
  if (arg('url') != null || arg('token') != null) {
    if (arg('url') == null || arg('token') == null) fail('--url and --token go together. Leave both out to use CLAUDEQL_URL and CLAUDEQL_TOKEN.');
    return [arg('url'), arg('token')];
  }
  if (process.env.CLAUDEQL_URL && process.env.CLAUDEQL_TOKEN) return [process.env.CLAUDEQL_URL, process.env.CLAUDEQL_TOKEN];
  const files = settingsFiles();
  for (const file of files) {
    let env;
    try { env = JSON.parse(readText(file))?.env; } catch (e) {
      if (e.code !== 'ENOENT') fail(e instanceof SyntaxError ? `${file} is not valid JSON: fix it, then run this again.` : `${file} cannot be read (${e.code}).`);
    }
    if (env?.CLAUDEQL_URL || env?.CLAUDEQL_TOKEN) return both(env.CLAUDEQL_URL, env.CLAUDEQL_TOKEN, file);
  }
  if (process.env.CLAUDEQL_URL || process.env.CLAUDEQL_TOKEN) return both(process.env.CLAUDEQL_URL, process.env.CLAUDEQL_TOKEN, 'the environment');
  return fail(`Set CLAUDEQL_URL and CLAUDEQL_TOKEN in your Claude Code settings first: they are not in ${files.join(' or ')}.`);
};
const [rawUrl, rawToken] = pick();
const url = String(rawUrl).trim().replace(/\/+$/, '');
const token = String(rawToken).trim();
if (!/^https?:\/\/\S+$/.test(url)) fail('CLAUDEQL_URL must start with https:// (or http://).');
if (!/^\S{8,}$/.test(token)) fail('CLAUDEQL_TOKEN is not a ClaudeQL token.');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = process.env.CLAUDEQL_HOME || path.join(os.homedir(), '.claudeql');
const ours = path.resolve(copyFolder(home));
const out = path.resolve(arg('out') ?? ours);
if (out === root || out.startsWith(root + path.sep) || root.startsWith(out + path.sep)) fail('the copy goes outside the plugin');
// Only an earlier copy, an empty folder or the script's own folder is replaced: --out never removes something else.
if (out !== ours && fs.existsSync(out)) {
  const name = readJsonFile(path.join(out, '.claude-plugin', 'plugin.json'), null)?.name;
  let empty = false;
  try { empty = !fs.readdirSync(out).length; } catch {}
  if (name !== 'claudeql-cloud' && !empty) fail(`${out} is not an earlier cloud copy: give a folder that does not exist yet.`);
}
const before = copyTarget(ours);
// Built beside it and then swapped in: a stop in between leaves the copy from before, and never half of one.
const tmp = `${out}.tmp`;
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  fs.cpSync(root, tmp, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)$/.test(src) && path.basename(src) !== 'cloud.json' });
  const manifest = path.join(tmp, '.claude-plugin', 'plugin.json');
  const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  m.name = 'claudeql-cloud';
  m.description = 'ClaudeQL for your Claude Code cloud sessions and routines: it sends their usage to your ClaudeQL. Private: it holds your ClaudeQL token.';
  fs.writeFileSync(manifest, JSON.stringify(m, null, 2) + '\n');
  fs.writeFileSync(path.join(tmp, 'cloud.json'), JSON.stringify({ url, token }, null, 2) + '\n');
  // The copy from before is moved away whole, which fails at once when something uses it.
  const old = `${out}.old`;
  fs.rmSync(old, { recursive: true, force: true, maxRetries: 3 });
  const had = fs.existsSync(out);
  if (had) fs.renameSync(out, old);
  try { fs.renameSync(tmp, out); } catch (e) { if (had) fs.renameSync(old, out); throw e; }
  try { fs.rmSync(old, { recursive: true, force: true, maxRetries: 3 }); } catch {}
} catch (e) {
  if (!['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(e.code)) throw e;
  fail(`${out} could not be replaced: close what uses it, then run this again.`);
}
if (out === ours) { try { noteCloudCopy(home, before, targetOf({ url, token })); } catch {} }
console.log(out);
