'use strict';
// Minimal client for cPanel's UAPI (written against Nordicway's), used only to export what lives there.
// Auth: an API token, sent as "Authorization: cpanel <user>:<token>".

class CpanelError extends Error {}

function client({ host, user, token }) {
  if (!host || !user || !token) throw new Error('CPANEL_HOST, CPANEL_USER and CPANEL_TOKEN must be set in .env');
  const base = /^https?:\/\//.test(host) ? host.replace(/\/+$/, '') : `https://${host.includes(':') ? host : `${host}:2083`}`;

  // GET <path>: { res, json }. `label` names the call in an error.
  async function get(path, label, hint = '') {
    const res = await fetch(`${base}${path}`, { headers: { Authorization: `cpanel ${user}:${token}` } });
    const text = await res.text();
    try {
      return { res, json: JSON.parse(text) };
    } catch {
      throw new CpanelError(`${label} -> HTTP ${res.status}, not JSON${hint}`);
    }
  }

  // UAPI: GET /execute/<Module>/<function>?args. Returns `data`, or throws with cPanel's own errors.
  async function uapi(module, fn, args = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(args)) {
      for (const one of [].concat(v)) qs.append(k, String(one));
    }
    const label = `${module}/${fn}`;
    const { res, json } = await get(`/execute/${label}${qs.size ? `?${qs}` : ''}`, label, ' (wrong host, user or token?)');
    if (!res.ok || json.status === 0 || json.errors?.length) {
      throw new CpanelError(`${label} -> ${(json.errors || [`HTTP ${res.status}`]).join('; ')}`);
    }
    return json.data;
  }

  // cPanel API 2, only for what UAPI lacks (cron jobs). GET /json-api/cpanel?...
  async function api2(module, fn, args = {}) {
    const qs = new URLSearchParams({ cpanel_jsonapi_user: user, cpanel_jsonapi_apiversion: '2', cpanel_jsonapi_module: module, cpanel_jsonapi_func: fn, ...args });
    const label = `API2 ${module}::${fn}`;
    const { res, json } = await get(`/json-api/cpanel?${qs}`, label);
    const r = json.cpanelresult;
    if (!res.ok || !r || r.error || r.event?.result === 0) throw new CpanelError(`${label} -> ${r?.error || `HTTP ${res.status}`}`);
    return r.data;
  }

  return { uapi, api2 };
}

// The client for CPANEL_HOST, CPANEL_USER and CPANEL_TOKEN in .env.
const configured = () => !!(process.env.CPANEL_HOST && process.env.CPANEL_USER && process.env.CPANEL_TOKEN);
const fromEnv = () => client({ host: process.env.CPANEL_HOST, user: process.env.CPANEL_USER, token: process.env.CPANEL_TOKEN });

module.exports = { configured, fromEnv };
