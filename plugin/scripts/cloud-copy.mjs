#!/usr/bin/env node
// Makes the cloud copy of this plugin: the same plugin, named claudeql-cloud, with the server and token in cloud.json.
// Claude uploads that folder to the person's claude.ai account with SavePlugin, and every cloud session loads it.
//   node cloud-copy.mjs [--url https://api.claudeql.com --token ai_...] [--out ~/.claudeql/cloud-plugin]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
// By default, the server and token of this machine's settings: the token never shows in a command or a transcript.
const env = (() => { try { return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')).env ?? {}; } catch { return {}; } })();
const url = (arg('url') ?? env.CLAUDEQL_URL)?.replace(/\/+$/, '');
const token = arg('token') ?? env.CLAUDEQL_TOKEN;
if (!/^https?:\/\/\S+$/.test(url ?? '') || !/^\S{8,}$/.test(token ?? '')) {
  console.error('usage: node cloud-copy.mjs --url <ClaudeQL url> --token <token> [--out <folder>]');
  process.exit(2);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(arg('out') ?? path.join(os.homedir(), '.claudeql', 'cloud-plugin'));
if (out === root || out.startsWith(root + path.sep)) { console.error('the copy goes outside the plugin'); process.exit(2); }

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(root, out, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src) && path.basename(src) !== 'cloud.json' });
const manifest = path.join(out, '.claude-plugin', 'plugin.json');
const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
m.name = 'claudeql-cloud';
m.description = 'ClaudeQL for your Claude Code cloud sessions and routines: it sends their usage to your ClaudeQL. Private: it holds your ClaudeQL token.';
fs.writeFileSync(manifest, JSON.stringify(m, null, 2) + '\n');
fs.writeFileSync(path.join(out, 'cloud.json'), JSON.stringify({ url, token }, null, 2) + '\n');
console.log(out);
