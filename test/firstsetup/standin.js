'use strict';
// What is outside when the first setup is tested: Hetzner's API and the internet's DNS, played from the file
// FIRSTSETUP_STATE. Loaded into hostctl with NODE_OPTIONS=--require. (`node --test` also runs this file,
// which then does nothing.)
//
// The domain in it is in use already, at another company: a website and mail. switched: true is the moment
// its nameservers have been changed at the registrar.
const fs = require('node:fs');

const FILE = process.env.FIRSTSETUP_STATE;
if (FILE) {
  const load = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const save = (s) => fs.writeFileSync(FILE, JSON.stringify(s, null, 1));
  const NS = ['hydrogen.ns.hetzner.com.', 'oxygen.ns.hetzner.com.', 'helium.ns.hetzner.de.'];

  // --- the API ---
  const real = globalThis.fetch;
  const answer = (status, body) => new Response(JSON.stringify(body), { status });
  const refuse = (status, code) => answer(status, { error: { code, message: code } });
  globalThis.fetch = async (url, { method = 'GET', headers = {}, body } = {}) => {
    const u = new URL(url);
    if (u.host !== 'api.hetzner.cloud') return real(url, { method, headers, body });
    const s = load();
    const [, , a, id, b, name, type, , action] = decodeURIComponent(u.pathname).split('/');
    const given = body ? JSON.parse(body) : {};
    const token = headers.Authorization.replace('Bearer ', '');
    if (![s.token, s.readOnlyToken, s.dnsToken].includes(token)) return refuse(401, 'unauthorized');
    // Two projects: the server's, and one that holds only zones.
    if (method === 'POST' && a === 'zones' && given.name && token !== s.dnsToken) throw new Error('a zone in the server\'s project');
    if (a !== 'zones' && id && token === s.dnsToken) throw new Error('the DNS token used for the server');
    // As Hetzner says it (seen 2026-12-23).
    if (method !== 'GET' && token === s.readOnlyToken) return answer(401, { error: { code: 'unauthorized', message: 'not allowed because token is readonly' } });
    const done = (more) => { save(s); return answer(201, { action: { id: 1, status: 'success', command: 'x' }, ...more }); };
    const server = s.servers.find((x) => String(x.id) === id);
    if (a === 'servers') {
      if (!id) return answer(200, { servers: token === s.dnsToken ? [] : s.servers });
      if (!server) return refuse(404, 'not_found');
      if (method === 'GET') return answer(200, { server });
      if (method === 'PUT') { Object.assign(server, given); return done({ server }); }
      if (name === 'enable_backup') server.backup_window = '22-02';
      if (name === 'change_protection') server.protection = given;
      return done();
    }
    if (a === 'firewalls') {
      if (method === 'GET') return answer(200, { firewalls: s.firewalls.filter((f) => f.name === u.searchParams.get('name')) });
      s.firewalls.push({ id: s.firewalls.length + 1, name: given.name, rules: given.rules, applied_to: given.apply_to });
      return done({ actions: [] });
    }
    if (a === 'zones') {
      if (!id && method === 'GET') return answer(200, { zones: s.zones });
      if (!id) {
        if (!given.name) return refuse(422, 'invalid_input');
        s.zones.push({ name: given.name, mode: 'primary', ttl: given.ttl, rrsets: [], authoritative_nameservers: { assigned: NS } });
        return done();
      }
      const zone = s.zones.find((z) => z.name === id);
      if (!zone) return refuse(404, 'not_found');
      if (!b) return answer(200, { zone });
      if (b === 'rrsets' && method === 'GET') return answer(200, { rrsets: zone.rrsets, meta: { pagination: { next_page: null } } });
      if (b === 'rrsets' && !name) { zone.rrsets.push({ ttl: null, ...given }); return done(); }
      if (b === 'rrsets' && action === 'set_records') { zone.rrsets.find((r) => r.name === name && r.type === type).records = given.records; return done(); }
    }
    throw new Error(`the stand-in doesn't know ${method} ${u.pathname}`);
  };

  // --- DNS ---
  // lib/dnswire.js, whichever copy of sitekeeper runs: the new folder has its own.
  const Module = require('node:module');
  const loadModule = Module._load;
  Module._load = function (request, parent, isMain) {
    const m = loadModule.call(this, request, parent, isMain);
    return /(^|\/)dnswire(\.js)?$/.test(request) ? Object.assign(m, played) : m;
  };
  const played = {};
  played.query = async (name, type) => {
    const s = load();
    const q = name.toLowerCase().replace(/\.$/, '');
    const sets = s.switched ? s.zones.flatMap((z) => z.rrsets.map((r) => ({ name: r.name === '@' ? z.name : `${r.name}.${z.name}`, type: r.type, values: r.records.map((x) => x.value) }))) : s.before;
    const out = [];
    for (let at = q; at;) {
      const cname = sets.find((r) => r.name === at && r.type === 'CNAME');
      for (const r of sets.filter((x) => x.name === at && x.type === type)) out.push(...r.values.map((value) => ({ name: `${at}.`, type, ttl: 300, value })));
      if (!cname || type === 'CNAME') break;
      out.push({ name: `${at}.`, type: 'CNAME', ttl: 300, value: cname.values[0] });
      at = cname.values[0].replace(/\.$/, '');
    }
    return { rcode: 'NOERROR', authoritative: false, truncated: false, answer: out, authority: [], additional: [] };
  };
  played.delegation = async () => ({ server: 'registry', rcode: 'NOERROR', nameservers: load().switched ? NS : ['ns1.old-host.example.', 'ns2.old-host.example.'], ds: [] });

  // --- visitors --- (only where there is no real Caddy to ask)
  if (process.env.FIRSTSETUP_HTTPS === 'pretend') {
    const { EventEmitter } = require('node:events');
    require('node:https').get = (options, cb) => {
      const req = new EventEmitter();
      setImmediate(() => { const res = new EventEmitter(); res.statusCode = 200; res.resume = () => setImmediate(() => res.emit('end')); cb(res); });
      return req;
    };
  }
}
