'use strict';
// Converts cPanel's DNS::parse_zone output into our record shape (see lib/zones.js).
// parse_zone returns one entry per zone-file line; records look like
//   { type: 'record', record_type: 'A', dname_b64, data_b64: [...], ttl, line_index }
// Names and data are base64 so any byte survives. Unverified against Nordicway: check the
// first real export, and keep the raw JSON next to the YAML so nothing is lost.

const b64 = (s) => Buffer.from(String(s), 'base64').toString('utf8');

// Records cPanel adds for its own services. They point at Nordicway and go once hosting has moved.
const CPANEL_LABELS = /^(ftp|mail|webmail|cpanel|whm|webdisk|cpcalendars|cpcontacts|autoconfig|autodiscover|_cpanel-dcv-test-record)$/;
const CPANEL_SRV = /^_(autodiscover|caldavs?|carddavs?)\._tcp(\.|$)/;
const isCpanelName = (name, addons = []) =>
  CPANEL_LABELS.test(name.split('.')[0]) ||
  CPANEL_SRV.test(name) ||
  // cPanel hangs each addon domain under the main zone, e.g. example.net.example.com.
  addons.some((a) => name === a || name.endsWith(`.${a}`));

// Owner name -> "@", or the label(s) relative to the zone.
function relativeName(dname, zone) {
  const n = dname.toLowerCase();
  if (n === '@' || n === `${zone}.`) return '@';
  if (n.endsWith(`.${zone}.`)) return n.slice(0, -(zone.length + 2));
  if (n.endsWith('.')) throw new Error(`${dname} is outside ${zone}`);
  return n; // already relative
}

// A target name in record data: zone-file rules, so a name without a final dot is relative.
function absoluteTarget(name, zone, warnings, where) {
  if (name === '@') return `${zone}.`;
  if (name.endsWith('.')) return name.toLowerCase();
  warnings.push(`${where}: target "${name}" has no final dot, so it was read as ${name}.${zone}.`);
  return `${name}.${zone}.`.toLowerCase();
}

function quoteTxt(parts) {
  return parts.map((p) => `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(' ');
}

// addons: the account's addon domains, whose shadow names in the main zone are cPanel's own.
function convert(zone, lines, { addons = [] } = {}) {
  zone = zone.toLowerCase().replace(/\.$/, '');
  const warnings = [];
  const acme = [];
  const sets = new Map();
  let defaultTtl = null;

  for (const line of lines) {
    if (line.type === 'control' && line.text_b64) {
      const m = b64(line.text_b64).match(/^\$TTL\s+(\d+)/i);
      if (m) defaultTtl = Number(m[1]);
    }
    if (line.type !== 'record') continue;
    const type = String(line.record_type).toUpperCase();
    const name = relativeName(b64(line.dname_b64), zone);
    if (type === 'SOA' || (type === 'NS' && name === '@')) continue;
    if (name === '_acme-challenge' || name.startsWith('_acme-challenge.')) { acme.push(`${name} ${type}`); continue; }
    const data = (line.data_b64 || []).map(b64);
    const where = `${name} ${type}`;
    let value;
    switch (type) {
      case 'A': case 'AAAA': value = data[0]; break;
      case 'CNAME': case 'NS': value = absoluteTarget(data[0], zone, warnings, where); break;
      case 'MX': value = `${Number(data[0])} ${absoluteTarget(data[1], zone, warnings, where)}`; break;
      case 'SRV': value = `${data[0]} ${data[1]} ${data[2]} ${absoluteTarget(data[3], zone, warnings, where)}`; break;
      case 'TXT': value = quoteTxt(data); break;
      case 'CAA': value = `${data[0]} ${data[1]} "${data[2]}"`; break;
      default:
        warnings.push(`${where}: unknown type, kept as "${data.join(' ')}"`);
        value = data.join(' ');
    }
    const key = `${name} ${type}`;
    const set = sets.get(key) || { name, type, ttls: new Set(), values: [] };
    set.ttls.add(Number(line.ttl));
    if (!set.values.includes(value)) set.values.push(value);
    sets.set(key, set);
  }

  const records = [...sets.values()].map((s) => {
    const ttls = [...s.ttls].filter((t) => Number.isFinite(t));
    if (ttls.length > 1) warnings.push(`${s.name} ${s.type}: TTLs ${ttls.join('/')} in one set; using the lowest`);
    const ttl = ttls.length ? Math.min(...ttls) : null;
    return { name: s.name, type: s.type, ttl: ttl === defaultTtl ? null : ttl, values: s.values };
  });
  const cpanelOnly = records.filter((r) => isCpanelName(r.name, addons)).map((r) => `${r.name} ${r.type}`);
  return { zone, ttl: defaultTtl, records, warnings, cpanelOnly, skippedAcme: [...new Set(acme)] };
}

module.exports = { convert, relativeName, isCpanelName };
