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

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
const fail = (msg) => { console.error(msg); process.exit(2); };
const settings = () => { try { return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')).env ?? {}; } catch { return {}; } };
// Never a URL from one place and a token from another: the token would go to a server it does not belong to.
const pick = () => {
  if (arg('url') != null || arg('token') != null) {
    if (arg('url') == null || arg('token') == null) fail('--url and --token go together. Leave both out to use CLAUDEQL_URL and CLAUDEQL_TOKEN.');
    return [arg('url'), arg('token')];
  }
  if (process.env.CLAUDEQL_URL || process.env.CLAUDEQL_TOKEN) return [process.env.CLAUDEQL_URL, process.env.CLAUDEQL_TOKEN];
  const env = settings();
  return [env.CLAUDEQL_URL, env.CLAUDEQL_TOKEN];
};
const [rawUrl, token] = pick();
const url = rawUrl?.trim().replace(/\/+$/, '');
if (!/^https?:\/\/\S+$/.test(url ?? '') || !/^\S{8,}$/.test(token ?? '')) {
  fail('usage: node cloud-copy.mjs [--out <folder>]. Set CLAUDEQL_URL and CLAUDEQL_TOKEN in your Claude Code settings first.');
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(arg('out') ?? path.join(os.homedir(), '.claudeql', 'cloud-plugin'));
if (out === root || out.startsWith(root + path.sep) || root.startsWith(out + path.sep)) fail('the copy goes outside the plugin');
// Only an earlier copy is replaced: --out never removes a folder that is something else.
if (fs.existsSync(out)) {
  let name = null;
  try { name = JSON.parse(fs.readFileSync(path.join(out, '.claude-plugin', 'plugin.json'), 'utf8')).name; } catch {}
  if (name !== 'claudeql-cloud') fail(`${out} is not an earlier cloud copy: give a folder that does not exist yet.`);
  fs.rmSync(out, { recursive: true, force: true });
}
fs.cpSync(root, out, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src) && path.basename(src) !== 'cloud.json' });
const manifest = path.join(out, '.claude-plugin', 'plugin.json');
const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
m.name = 'claudeql-cloud';
m.description = 'ClaudeQL for your Claude Code cloud sessions and routines: it sends their usage to your ClaudeQL. Private: it holds your ClaudeQL token.';
fs.writeFileSync(manifest, JSON.stringify(m, null, 2) + '\n');
fs.writeFileSync(path.join(out, 'cloud.json'), JSON.stringify({ url, token }, null, 2) + '\n');
console.log(out);
