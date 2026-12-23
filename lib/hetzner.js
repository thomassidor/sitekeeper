'use strict';
// Minimal client for Hetzner's DNS API (part of the Cloud API).
// Endpoints follow the official hcloud Python client v2.28; see CLAUDE.md.

const BASE = 'https://api.hetzner.cloud/v1';

class HetznerError extends Error {
  constructor(status, body, method, path) {
    const msg = body?.error?.message || JSON.stringify(body);
    // A read-only token's write gets a 401 "not allowed because token is readonly" (seen 2026-12-23), not a 403.
    const readOnly = method !== 'GET' && /read.?only/i.test(`${body?.error?.code} ${msg}`);
    super(`${method} ${path} -> ${status}: ${msg}${readOnly ? ' (this needs a token that can write)' : ''}`);
    this.status = status;
    this.readOnly = readOnly;
  }
}

function client(token, { fetchImpl = globalThis.fetch } = {}) {
  if (!token) throw new Error('Missing Hetzner API token (check .env)');

  async function request(method, path, body) {
    const res = await fetchImpl(BASE + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : {};
    if (!res.ok) throw new HetznerError(res.status, json, method, path);
    return json;
  }

  // "@" (the apex) stays as it is: the API answers 404 for "%40" (seen 2026-12-10). "@" is allowed in a path.
  const enc = (s) => encodeURIComponent(s).replace(/%40/g, '@');
  const rr = (zone, name, type) => `/zones/${enc(zone)}/rrsets/${enc(name)}/${enc(type)}`;

  return {
    request,

    // Can the token write? Asks for a zone without a name, which Hetzner can't make: a token that can
    // write gets "invalid" (422), a read-only one is told that it is. Any other answer comes back as text.
    async canWrite() {
      try {
        await request('POST', '/zones', {});
      } catch (e) {
        if (e.status === 422) return true;
        if (e.readOnly) return false;
        return e.message;
      }
      return 'the request went through';
    },

    async getZone(zone) {
      try {
        return (await request('GET', `/zones/${enc(zone)}`)).zone;
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    createZone(name, { ttl } = {}) {
      const body = { name, mode: 'primary' };
      if (ttl) body.ttl = ttl;
      return request('POST', '/zones', body);
    },

    // The zone's default TTL, for the record sets without one of their own.
    changeZoneTTL(zone, ttl) {
      return request('POST', `/zones/${enc(zone)}/actions/change_ttl`, { ttl });
    },

    async listRRSets(zone) {
      const out = [];
      for (let page = 1; page; ) {
        const res = await request('GET', `/zones/${enc(zone)}/rrsets?page=${page}&per_page=50`);
        out.push(...(res.rrsets || []));
        page = res.meta?.pagination?.next_page || null;
      }
      return out;
    },

    createRRSet(zone, { name, type, ttl, values }) {
      const body = { name, type, records: values.map((value) => ({ value })) };
      if (ttl) body.ttl = ttl;
      return request('POST', `/zones/${enc(zone)}/rrsets`, body);
    },

    setRecords(zone, name, type, values) {
      return request('POST', `${rr(zone, name, type)}/actions/set_records`, {
        records: values.map((value) => ({ value })),
      });
    },

    changeTTL(zone, name, type, ttl) {
      return request('POST', `${rr(zone, name, type)}/actions/change_ttl`, { ttl });
    },

    deleteRRSet(zone, name, type) {
      return request('DELETE', rr(zone, name, type));
    },
  };
}

// A project's name, as zone files and server.yaml give it: it has to fit in its token's variable name.
const PROJECT = /^[A-Za-z0-9_]+$/;

// The client for a project's token (HETZNER_TOKEN_<PROJECT> in .env).
function forProject(project) {
  const name = `HETZNER_TOKEN_${String(project).toUpperCase()}`;
  if (!process.env[name]) throw new Error(`${name} is not set in .env (hostctl setup asks for it)`);
  return client(process.env[name]);
}

module.exports = { client, forProject, PROJECT };
