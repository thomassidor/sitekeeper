'use strict';
// Minimal client for cPanel's UAPI (written against Nordicway's), used only to export what lives there.
// Auth: an API token, sent as "Authorization: cpanel <user>:<token>".

class CpanelError extends Error {}

function client({ host, user, token } = {}, { fetchImpl = globalThis.fetch } = {}) {
  if (!host || !user || !token) throw new Error('CPANEL_HOST, CPANEL_USER and CPANEL_TOKEN must be set in .env');
  const base = /^https?:\/\//.test(host) ? host.replace(/\/+$/, '') : `https://${host.includes(':') ? host : `${host}:2083`}`;

  // UAPI: GET /execute/<Module>/<function>?args. Returns `data`, or throws with cPanel's own errors.
  async function uapi(module, fn, args = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(args)) {
      for (const one of [].concat(v)) qs.append(k, String(one));
    }
    const url = `${base}/execute/${module}/${fn}${qs.size ? `?${qs}` : ''}`;
    const res = await fetchImpl(url, { headers: { Authorization: `cpanel ${user}:${token}` } });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new CpanelError(`${module}/${fn} -> HTTP ${res.status}, not JSON (wrong host, user or token?)`);
    }
    if (!res.ok || json.status === 0 || json.errors?.length) {
      throw new CpanelError(`${module}/${fn} -> ${(json.errors || [`HTTP ${res.status}`]).join('; ')}`);
    }
    return json.data;
  }

  // cPanel API 2, only for what UAPI lacks (cron jobs). GET /json-api/cpanel?...
  async function api2(module, fn, args = {}) {
    const qs = new URLSearchParams({ cpanel_jsonapi_user: user, cpanel_jsonapi_apiversion: '2', cpanel_jsonapi_module: module, cpanel_jsonapi_func: fn, ...args });
    const res = await fetchImpl(`${base}/json-api/cpanel?${qs}`, { headers: { Authorization: `cpanel ${user}:${token}` } });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new CpanelError(`API2 ${module}::${fn} -> HTTP ${res.status}, not JSON`);
    }
    const r = json.cpanelresult;
    if (!res.ok || !r || r.error || r.event?.result === 0) throw new CpanelError(`API2 ${module}::${fn} -> ${r?.error || `HTTP ${res.status}`}`);
    return r.data;
  }

  return { uapi, api2, base };
}

// The client for CPANEL_HOST, CPANEL_USER and CPANEL_TOKEN in .env.
const configured = (env = process.env) => !!(env.CPANEL_HOST && env.CPANEL_USER && env.CPANEL_TOKEN);
const fromEnv = (env = process.env) => client({ host: env.CPANEL_HOST, user: env.CPANEL_USER, token: env.CPANEL_TOKEN });

module.exports = { client, configured, fromEnv };
