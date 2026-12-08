import { execFile } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { dshHomePath } from './agy-local-storage.js';

const exec = promisify(execFile);
const LOCAL_BYPASS = 'localhost,127.0.0.1,::1';
const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];
const GOOGLE_PROXY_TARGET = 'https://daily-cloudcode-pa.googleapis.com';
const INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
// Route keys are process-local, never persisted, and cannot be used to test guesses for a proxy password offline.
const fingerprintKey = randomBytes(32);
const fingerprintOf = value => createHmac('sha256', fingerprintKey).update(JSON.stringify(value)).digest('hex');
const proxyFile = parent => dshHomePath(parent, 'plugins', 'subscriptions', 'proxy.json');
const inheritedProxy = (parent, key) => parent[key] || parent[key.toLowerCase()];

/** Copy only the effective child proxy variables and fingerprint that exact launch snapshot. */
export function agyProxySnapshot(resolved) {
  const env = Object.fromEntries(PROXY_KEYS.flatMap(key => typeof resolved[key] === 'string' ? [[key, resolved[key]]] : []));
  return { env, fingerprint: fingerprintOf(env) };
}

function proxyUrl(value) {
  if (!value?.trim()) return;
  const input = value.trim();
  const url = new URL(input.includes('://') ? input : `http://${input}`);
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol) || !url.hostname
    || !['', '/'].includes(url.pathname) || url.search || url.hash) throw new Error('Invalid proxy URL');
  return url.href.replace(/\/$/u, '');
}

async function subscriptionProxy(parent, signal) {
  try {
    const text = await readFile(proxyFile(parent), { encoding: 'utf8', signal });
    const saved = JSON.parse(text.replace(/^\uFEFF/u, ''));
    // This is the subscription plugin's on-disk record, not the redacted settings RPC view.
    if (saved?.enabled !== true || typeof saved.url !== 'string') return;
    const url = new URL(saved.url.trim());
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol) || !url.hostname) return;
    if (typeof saved.username === 'string') url.username = saved.username.trim();
    if (typeof saved.password === 'string') url.password = saved.password;
    url.pathname = '/';
    url.search = url.hash = '';
    const bypass = Array.isArray(saved.bypass) ? saved.bypass.flatMap(raw => {
      if (typeof raw !== 'string') return [];
      let host = raw.trim().toLowerCase();
      if (host.includes('://')) {
        try { host = new URL(host).hostname; } catch { return []; }
      }
      // Match upstream host/suffix semantics without importing an accidental NO_PROXY wildcard.
      host = host.replace(/:\d+$/u, '');
      return host && host !== '*' && !/[\s,]/u.test(host) ? [host] : [];
    }) : [];
    return { url: url.href.slice(0, -1), bypass: [...new Set(bypass)] };
  } catch { signal?.throwIfAborted(); /* Keep automatic fallback for an unavailable config. */ }
}

const systemRoot = parent => parent.SystemRoot ?? parent.SYSTEMROOT ?? parent.WINDIR;

async function windowsProxySettings(system, run, signal) {
  const reg = join(system, 'System32', 'reg.exe');
  const query = async (...args) => {
    try { return (await run(reg, ['query', ...args], { windowsHide: true, timeout: 2000, signal })).stdout; }
    catch { return ''; } // A current-user key or optional connection value can be absent.
  };
  const [settings, connections] = await Promise.all([
    query(INTERNET_SETTINGS), query(`${INTERNET_SETTINGS}\\Connections`, '/v', 'DefaultConnectionSettings'),
  ]);
  if (!settings) return;
  const values = new Map(Array.from(settings.matchAll(/^\s+(ProxyEnable|ProxyServer|ProxyOverride|AutoConfigURL|AutoDetect)[ \t]+REG_\w+[ \t]+([^\r\n]*)$/gimu),
    ([, key, value]) => [key.toLowerCase(), value.trim()]));
  // The 32-bit flags start at byte 8: 0x04 = PAC and 0x08 = auto-detect (WPAD).
  const flags = /DefaultConnectionSettings[ \t]+REG_BINARY[ \t]+[\da-f]{16}([\da-f]{2})/iu.exec(connections)?.[1];
  return { enabled: Number(values.get('proxyenable')) === 1, server: values.get('proxyserver'),
    bypass: values.get('proxyoverride'), pac: values.get('autoconfigurl'), auto: Boolean(parseInt(flags, 16) & 12) || Number(values.get('autodetect')) === 1 };
}

// For conventional WinInet static settings, resolve only the HTTPS destination
// the old Windows resolver used. Keep that resolver for dynamic or nonstandard settings.
function staticWindowsProxy({ server, bypass }) {
  const host = new URL(GOOGLE_PROXY_TARGET).hostname;
  for (const item of (bypass ?? '').split(';')) {
    const rule = item.trim().toLowerCase();
    if (!rule || rule === '<local>') continue; // the destination is never a short name
    const match = /^(?:(https?):\/\/)?([a-z0-9.*_-]+)(?::(\d+))?$/u.exec(rule);
    if (!match) return null;
    const [, scheme, pattern, port] = match;
    if ((!scheme || scheme === 'https') && (!port || port === '443')
      && new RegExp(`^${pattern.replaceAll('.', '\\.').replaceAll('*', '.*')}$`, 'u').test(host)) return undefined;
  }
  if (!server) return undefined;
  const endpoint = server.includes('=') ? /(?:^|;)\s*https\s*=\s*([^;]+)/iu.exec(server)?.[1] : server;
  if (!endpoint) return undefined;
  try { return proxyUrl(endpoint); } catch { return null; }
}

export async function windowsProxy(parent, run = exec, signal) {
  const system = systemRoot(parent);
  if (process.platform !== 'win32' || !system) return;
  const settings = await windowsProxySettings(system, run, signal);
  signal?.throwIfAborted();
  if (settings && !settings.pac && !settings.auto) {
    if (!settings.enabled) return;
    const resolved = staticWindowsProxy(settings);
    if (resolved !== null) return resolved;
  }
  // PAC/WPAD may fetch configuration. Only actual launches may ask Windows
  // to resolve it; the recovery monitor never invokes this resolver.
  try {
    const { stdout } = await run(join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-Command',
      `$u=[uri]'${GOOGLE_PROXY_TARGET}'; $p=[Net.WebRequest]::GetSystemWebProxy().GetProxy($u); if ($p -and $p -ne $u) { $p.AbsoluteUri }`,
    ], { windowsHide: true, timeout: 4000, signal });
    return stdout.trim() || undefined;
  } catch { signal?.throwIfAborted(); return undefined; }
}

/** Local change witness only. Do not read proxy.json contents or evaluate a PAC here. */
export async function agyRecoveryFingerprint(configured, parent, signal) {
  signal?.throwIfAborted();
  const config = configured?.trim().toLowerCase();
  const interfaces = Object.entries(os.networkInterfaces()).flatMap(([name, addresses]) => addresses
    .filter(address => !address.internal && address.family === 'IPv4').map(({ address }) => `${name}\0${address}`)).sort();
  if (configured !== undefined && config !== 'auto') return fingerprintOf([configured, interfaces]);
  const env = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY'].map(key => inheritedProxy(parent, key));
  const system = systemRoot(parent);
  const [saved, windows] = await Promise.all([
    stat(proxyFile(parent), { bigint: true }).then(info => [info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String), error => error.code),
    process.platform === 'win32' && system && !env.slice(0, 3).some(Boolean) ? windowsProxySettings(system, exec, signal) : undefined,
  ]);
  signal?.throwIfAborted();
  return fingerprintOf([env, saved, windows, interfaces]);
}

/** Child-only environment: explicit override, then saved subscription settings, env and Windows. */
export async function agyProxyEnv(configured, parent = process.env, discover = windowsProxy, signal) {
  const env = key => inheritedProxy(parent, key);
  try {
    signal?.throwIfAborted();
    const config = configured?.trim();
    if (configured !== undefined && (!config || config.toLowerCase() === 'direct')) return {};
    let https, http, bypass;
    if (config && config.toLowerCase() !== 'auto') https = http = proxyUrl(config);
    else {
      const saved = await subscriptionProxy(parent, signal);
      if (saved) {
        https = http = saved.url;
        bypass = saved.bypass.join(',');
      } else {
        https = proxyUrl(env('HTTPS_PROXY') || env('ALL_PROXY') || env('HTTP_PROXY'));
        http = proxyUrl(env('HTTP_PROXY') || env('ALL_PROXY') || env('HTTPS_PROXY'));
        if (!https && !http) https = http = proxyUrl(await discover(parent, undefined, signal));
        bypass = env('NO_PROXY');
      }
    }
    return https || http ? {
      ...(https ? { HTTPS_PROXY: https } : {}), ...(http ? { HTTP_PROXY: http } : {}),
      NO_PROXY: [LOCAL_BYPASS, bypass].filter(Boolean).join(','),
    } : {};
  } catch {
    signal?.throwIfAborted();
    throw Object.assign(new Error('Invalid Antigravity proxy configuration.'), { code: 'invalid-proxy' });
  }
}
