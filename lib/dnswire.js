'use strict';
// A tiny DNS client (UDP, and TCP for an answer too big for it), for what Node's resolver can't do: DS records, non-recursive
// questions to a registry's servers, and the authority section (where a parent's delegation sits).

const dgram = require('node:dgram');
const net = require('node:net');
const { Resolver } = require('node:dns').promises;

const TYPES = { A: 1, NS: 2, CNAME: 5, SOA: 6, MX: 15, TXT: 16, AAAA: 28, SRV: 33, DS: 43, CAA: 257 };
const TYPE_NAMES = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v, k]));
const RCODES = ['NOERROR', 'FORMERR', 'SERVFAIL', 'NXDOMAIN', 'NOTIMP', 'REFUSED'];

function encodeName(name) {
  const parts = name.replace(/\.$/, '').split('.').filter(Boolean);
  const bufs = parts.map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p, 'ascii')]));
  return Buffer.concat([...bufs, Buffer.from([0])]);
}

function buildQuery(id, name, type, { recursive = true } = {}) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(recursive ? 0x0100 : 0x0000, 2); // RD bit
  header.writeUInt16BE(1, 4); // QDCOUNT
  const qtype = TYPES[type];
  if (!qtype) throw new Error(`unsupported record type ${type}`);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(1, 2); // IN
  return Buffer.concat([header, encodeName(name), tail]);
}

function readName(buf, offset) {
  const labels = [];
  let jumped = false;
  let next = offset;
  for (let guard = 0; guard < 128; guard++) {
    const len = buf[offset];
    if (len === 0) { if (!jumped) next = offset + 1; break; }
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) next = offset + 2;
      offset = buf.readUInt16BE(offset) & 0x3fff;
      jumped = true;
      continue;
    }
    labels.push(buf.toString('ascii', offset + 1, offset + 1 + len));
    offset += 1 + len;
  }
  return { name: labels.join('.').toLowerCase() + '.', next };
}

function parseRdata(buf, type, start, len) {
  const end = start + len;
  switch (TYPE_NAMES[type]) {
    case 'A': return [...buf.subarray(start, end)].join('.');
    case 'AAAA': return formatV6(buf.subarray(start, end));
    case 'NS': case 'CNAME': return readName(buf, start).name;
    case 'MX': return `${buf.readUInt16BE(start)} ${readName(buf, start + 2).name}`;
    case 'SRV': return `${buf.readUInt16BE(start)} ${buf.readUInt16BE(start + 2)} ${buf.readUInt16BE(start + 4)} ${readName(buf, start + 6).name}`;
    case 'TXT': {
      const strings = [];
      for (let o = start; o < end; ) { const l = buf[o]; strings.push(buf.toString('utf8', o + 1, o + 1 + l)); o += 1 + l; }
      return strings.map((s) => JSON.stringify(s)).join(' ');
    }
    case 'SOA': {
      const m = readName(buf, start);
      const r = readName(buf, m.next);
      return `${m.name} ${r.name} ${buf.readUInt32BE(r.next)}`;
    }
    case 'DS': return `${buf.readUInt16BE(start)} ${buf[start + 2]} ${buf[start + 3]} ${buf.toString('hex', start + 4, end).toUpperCase()}`;
    case 'CAA': {
      const tagLen = buf[start + 1];
      return `${buf[start]} ${buf.toString('ascii', start + 2, start + 2 + tagLen)} ${JSON.stringify(buf.toString('utf8', start + 2 + tagLen, end))}`;
    }
    default: return buf.toString('hex', start, end);
  }
}

function formatV6(b) {
  const g = [];
  for (let i = 0; i < 16; i += 2) g.push(b.readUInt16BE(i));
  // RFC 5952: compress the longest run of two or more zero groups.
  let best = [-1, 0];
  for (let i = 0; i < 8; ) {
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > best[1]) best = [i, j - i];
    i = j > i ? j : i + 1;
  }
  const hex = g.map((x) => x.toString(16));
  if (best[1] < 2) return hex.join(':');
  return `${hex.slice(0, best[0]).join(':')}::${hex.slice(best[0] + best[1]).join(':')}`;
}

function parseResponse(buf) {
  const flags = buf.readUInt16BE(2);
  const counts = [4, 6, 8, 10].map((o) => buf.readUInt16BE(o));
  let offset = 12;
  for (let i = 0; i < counts[0]; i++) offset = readName(buf, offset).next + 4;
  const sections = { answer: [], authority: [], additional: [] };
  const order = ['answer', 'authority', 'additional'];
  for (let s = 0; s < 3; s++) {
    for (let i = 0; i < counts[s + 1]; i++) {
      const { name, next } = readName(buf, offset);
      const type = buf.readUInt16BE(next);
      const ttl = buf.readUInt32BE(next + 4);
      const len = buf.readUInt16BE(next + 8);
      const start = next + 10;
      if (type !== 41) sections[order[s]].push({ name, type: TYPE_NAMES[type] || String(type), ttl, value: parseRdata(buf, type, start, len) });
      offset = start + len;
    }
  }
  return { rcode: RCODES[flags & 0xf] || String(flags & 0xf), authoritative: !!(flags & 0x0400), truncated: !!(flags & 0x0200), ...sections };
}

async function serverAddress(server) {
  if (net.isIP(server)) return server;
  const [ip] = await new Resolver().resolve4(server.replace(/\.$/, ''));
  return ip;
}

// One question to one server. Resolves with { rcode, authoritative, answer, authority, additional }.
// An answer that doesn't fit in a UDP packet comes back marked truncated, with records missing; it's
// asked for again over TCP, as every resolver does. UDP loses a packet now and then, so a question without
// an answer after `timeout` ms is sent again, `tries` times in all.
async function query(name, type, { server = '1.1.1.1', recursive = true, timeout = 4000, tries = 3, port = 53 } = {}) {
  const address = await serverAddress(server);
  const id = Math.floor(Math.random() * 0xffff);
  const msg = buildQuery(id, name, type, { recursive });
  const res = await askUdp(msg, id, { address, server, timeout, tries, port });
  return res.truncated ? askTcp(msg, id, { address, server, timeout, port }) : res;
}

async function askUdp(msg, id, { address, server, timeout, tries, port }) {
  const sock = dgram.createSocket(net.isIPv6(address) ? 'udp6' : 'udp4');
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      sock.on('error', reject);
      sock.on('message', (buf) => {
        if (buf.length < 12 || buf.readUInt16BE(0) !== id) return;
        try { resolve(parseResponse(buf)); } catch (e) { reject(new Error(`an answer from ${server} that isn't readable DNS (${e.message})`)); }
      });
      // The same question from the same socket, so a late answer to an earlier try counts too.
      let sent = 0;
      const send = () => {
        if (sent === tries) return reject(new Error(`no answer from ${server} (asked ${tries} times, ${timeout} ms each)`));
        sent++;
        sock.send(msg, port, address);
        timer = setTimeout(send, timeout);
      };
      send();
    });
  } finally {
    clearTimeout(timer);
    sock.close();
  }
}

// Over TCP each message has its length in front, in two bytes.
function askTcp(msg, id, { address, server, timeout, port }) {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const sock = net.connect({ host: address, port }, () => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(msg.length);
      sock.write(Buffer.concat([len, msg]));
    });
    const timer = setTimeout(() => sock.destroy(new Error(`no answer from ${server} over TCP within ${timeout} ms`)), timeout);
    sock.on('data', (d) => {
      got = Buffer.concat([got, d]);
      if (got.length < 2 || got.length < 2 + got.readUInt16BE(0)) return;
      const buf = got.subarray(2, 2 + got.readUInt16BE(0));
      try {
        if (buf.readUInt16BE(0) !== id) throw new Error('not the answer to this question');
        resolve(parseResponse(buf));
      } catch (e) { reject(new Error(`an answer from ${server} that isn't readable DNS (${e.message})`)); }
      sock.destroy();
    });
    sock.on('error', reject);
    sock.on('close', () => { clearTimeout(timer); reject(new Error(`${server} closed the TCP connection without an answer`)); });
  });
}

// What a registry server's answers about a domain's NS and DS say (lib/remotedig.js uses it too).
const delegationFrom = (server, ns, ds) => ({
  server,
  rcode: ns.rcode === 'NOERROR' ? ds.rcode : ns.rcode, // "no DS" must be an answer, not a refusal
  nameservers: [...ns.authority, ...ns.answer].filter((r) => r.type === 'NS').map((r) => r.value.toLowerCase()).sort(),
  ds: ds.answer.filter((r) => r.type === 'DS').map((r) => r.value),
});

// The parent zone's view of a domain: its delegated NS and DS records, asked of a registry server.
async function delegation(domain) {
  const tld = domain.replace(/\.$/, '').split('.').slice(1).join('.');
  const tldServers = await new Resolver().resolveNs(tld);
  let lastError;
  for (const server of tldServers) {
    try {
      const ns = await query(domain, 'NS', { server, recursive: false });
      const ds = await query(domain, 'DS', { server, recursive: false });
      return delegationFrom(server, ns, ds);
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error(`no servers for .${tld}`);
}

module.exports = { query, delegation, delegationFrom, buildQuery, parseResponse };
