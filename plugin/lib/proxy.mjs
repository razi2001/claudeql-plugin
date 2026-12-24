// Behind a company proxy: Node's fetch reads HTTPS_PROXY and HTTP_PROXY only when it is told to. Without a proxy nothing here runs.
import http from 'node:http';
import { spawnSync } from 'node:child_process';

const KEYS = ['https_proxy', 'http_proxy'];
/** An address Node takes, or null: "proxy.corp:8080" gets its http://, and one it cannot read would stop the script at its start. */
function address(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  try { const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`); return /^https?:$/.test(u.protocol) && u.hostname ? u.href.replace(/\/$/, '') : null; } catch { return null; }
}
/** The proxy settings of this process, as Node takes them, or null when there is no proxy. This computer itself is never behind it. */
export function proxyEnv(env = process.env) {
  const out = {};
  for (const k of KEYS) { const v = address(env[k] ?? env[k.toUpperCase()]); if (v) out[k] = v; }
  if (!Object.keys(out).length) return null;
  return { ...out, no_proxy: [env.no_proxy ?? env.NO_PROXY, 'localhost', '127.0.0.1', '[::1]'].filter(Boolean).join(',') };
}

/** Sends this script's calls through the proxy, if there is one. A Node that only does so from its start runs the script once more, in its place. */
export function useProxy() {
  const proxy = proxyEnv();
  if (!proxy || process.env.CLAUDEQL_PROXIED) return;
  if (http.setGlobalProxyFromEnv) { try { http.setGlobalProxyFromEnv(proxy); } catch {} return; }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 21) || major === 23) return; // no way to: the calls go out directly, as before
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|no)_proxy$/i.test(k)));
  const r = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit', windowsHide: true, env: { ...env, ...proxy, NODE_USE_ENV_PROXY: '1', CLAUDEQL_PROXIED: '1' } });
  process.exit(r.status ?? 0);
}
