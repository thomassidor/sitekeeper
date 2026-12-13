'use strict';
// hostctl nordicway export [--out dir]
// Read-only: writes what lives on the Nordicway cPanel account to exports/nordicway/<date>/
// (gitignored). Nothing on Nordicway is changed. Each part is saved even if another fails.

const fs = require('node:fs');
const path = require('node:path');
const cpanel = require('../cpanel');
const cpanelzone = require('../cpanelzone');

const ROOT = path.join(__dirname, '..', '..');
const MAX_FILES = 20000;

function api() {
  const { CPANEL_HOST: host, CPANEL_USER: user, CPANEL_TOKEN: token } = process.env;
  return cpanel.client({ host, user, token });
}

async function exportAll(opts) {
  const c = api();
  const out = path.resolve(ROOT, opts.out || path.join('exports', 'nordicway', new Date().toISOString().slice(0, 10)));
  fs.mkdirSync(path.join(out, 'zones'), { recursive: true });
  const save = (file, data) => fs.writeFileSync(path.join(out, file), typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n');
  const problems = [];
  const notes = [];
  const step = async (label, fn) => {
    try {
      return await fn();
    } catch (e) {
      problems.push(`${label}: ${e.message}`);
      return null;
    }
  };

  // Domains, and where each one's files live.
  const domains = await c.uapi('DomainInfo', 'list_domains'); // fails loudly: nothing else works without it
  const data = await step('DomainInfo/domains_data', () => c.uapi('DomainInfo', 'domains_data', { format: 'list' }));
  save('domains.json', { domains, data });
  const all = [domains.main_domain, ...(domains.addon_domains || []), ...(domains.parked_domains || [])];
  const docroots = new Map();
  // format=list gives a flat array; the default format groups by type. Accept both.
  const entries = Array.isArray(data) ? data : [].concat(data?.main_domain || [], data?.addon_domains || [], data?.sub_domains || []);
  for (const d of entries) {
    if (d?.documentroot) docroots.set(d.documentroot, [...(docroots.get(d.documentroot) || []), d.domain]);
  }

  // DNS zones: the raw parse_zone output, and the records converted for review.
  for (const zone of all) {
    const lines = await step(`DNS/parse_zone ${zone}`, () => c.uapi('DNS', 'parse_zone', { zone }));
    if (!lines) continue;
    save(path.join('zones', `${zone}.parse_zone.json`), lines);
    const conv = cpanelzone.convert(zone, lines, { addons: (domains.addon_domains || []).filter((a) => a !== zone) });
    save(path.join('zones', `${zone}.records.json`), conv);
    notes.push(`zone ${zone}: ${conv.records.length} record set(s), ${conv.cpanelOnly.length} of them cPanel's own, ${conv.warnings.length} warning(s)`);
  }

  // Mail: anything here means Nordicway handles mail for a domain, which must not be lost.
  const mail = {
    accounts: await step('Email/list_pops', () => c.uapi('Email', 'list_pops')),
    forwarders: await step('Email/list_forwarders', () => c.uapi('Email', 'list_forwarders')),
    domainForwarders: {},
    autoresponders: {},
  };
  for (const domain of all) {
    mail.domainForwarders[domain] = await step(`Email/list_domain_forwarders ${domain}`, () => c.uapi('Email', 'list_domain_forwarders', { domain }));
    mail.autoresponders[domain] = await step(`Email/list_auto_responders ${domain}`, () => c.uapi('Email', 'list_auto_responders', { domain }));
  }
  save('mail.json', mail);
  const realAccounts = (mail.accounts || []).filter((a) => a.login && a.login.includes('@'));
  notes.push(`mail: ${realAccounts.length} mailbox(es), ${(mail.forwarders || []).length} forwarder(s), ${Object.values(mail.autoresponders).flat().filter(Boolean).length} autoresponder(s)`);

  // Whether Nordicway's own mail server keeps mail for a domain to itself ("local") instead of
  // following its MX records: then mail sent from Nordicway's servers never reaches Proton.
  const routing = {};
  for (const domain of all) {
    const mx = await step(`Email/list_mxs ${domain}`, () => c.uapi('Email', 'list_mxs', { domain }));
    const m = [].concat(mx || [])[0];
    if (m) routing[domain] = { setting: m.mxcheck, detected: m.detected, local: !!m.local, remote: !!m.remote };
  }
  save('mail-routing.json', routing);
  notes.push(`mail routing: ${Object.entries(routing).map(([d, r]) => `${d} ${r.setting} (detected: ${r.detected})`).join(', ') || 'unknown'}`);

  // What can log in to the account: FTP accounts, API tokens and SSH keys. Names only.
  const ftp = await step('Ftp/list_ftp', () => c.uapi('Ftp', 'list_ftp'));
  const tokens = await step('Tokens/list', () => c.uapi('Tokens', 'list'));
  const keys = await step('SSH::listkeys', () => c.api2('SSH', 'listkeys', { pub: '1' }));
  const access = {
    ftp: (ftp || []).map((a) => ({ user: a.user, type: a.type })),
    tokens: (tokens || []).map((t) => ({ name: t.name, created: t.create_time, expires: t.expires_at || null })),
    sshKeys: (keys || []).map((k) => ({ name: k.name, authorized: String(k.auth) === '1' || k.authstatus === 'authorized' })),
  };
  save('access.json', access);
  notes.push(`ftp: ${ftp ? access.ftp.map((a) => `${a.user} (${a.type})`).join(', ') || 'none' : 'unknown'}`);
  notes.push(`api tokens: ${tokens ? access.tokens.map((t) => t.name).join(', ') || 'none' : 'unknown'}`);
  notes.push(`ssh keys: ${keys ? access.sshKeys.map((k) => `${k.name}${k.authorized ? ' (can log in)' : ''}`).join(', ') || 'none' : 'unknown'}`);

  // Cron jobs, databases and redirects.
  const cron = await step('Cron::listcron', () => c.api2('Cron', 'listcron'));
  save('cron.json', cron);
  const jobs = (cron || []).filter((j) => j.command);
  notes.push(`cron: ${jobs.length} job(s)`);
  const dbs = await step('Mysql/list_databases', () => c.uapi('Mysql', 'list_databases'));
  save('mysql.json', dbs);
  notes.push(`databases: ${(dbs || []).length}`);
  const redirects = await step('Mime/list_redirects', () => c.uapi('Mime', 'list_redirects'));
  save('redirects.json', redirects);
  notes.push(`redirects: ${(redirects || []).length}`);

  // Site files: a listing (path, size, mtime) of every document root, and every .htaccess in full.
  const home = await step('Variables/get_user_information', async () => (await c.uapi('Variables', 'get_user_information', { name: 'home' })).home);
  for (const [root, names] of docroots) {
    const files = [];
    const htaccess = {};
    const walk = async (dir) => {
      if (files.length >= MAX_FILES) return;
      const list = await step(`Fileman/list_files ${dir}`, () => c.uapi('Fileman', 'list_files', { dir, include_mime: 0, show_hidden: 1 }));
      for (const f of list || []) {
        const full = `${dir}/${f.file}`;
        if (f.type === 'dir') await walk(full);
        else {
          files.push({ path: full.slice(root.length + 1), size: Number(f.size), mtime: Number(f.mtime) });
          if (f.file === '.htaccess') {
            const content = await step(`Fileman/get_file_content ${full}`, () => c.uapi('Fileman', 'get_file_content', { dir, file: f.file }));
            if (content) htaccess[full.slice(root.length + 1)] = content.content;
          }
        }
      }
    };
    await walk(root);
    const label = path.basename(root) || 'root';
    save(`files-${label}.json`, { root, domains: names, home, count: files.length, truncated: files.length >= MAX_FILES, files });
    for (const [rel, content] of Object.entries(htaccess)) save(`htaccess-${label}-${rel.replace(/[\\/]/g, '_')}`, content);
    const bytes = files.reduce((n, f) => n + f.size, 0);
    notes.push(`files in ${root} (${names.join(', ')}): ${files.length} file(s), ${(bytes / 1e6).toFixed(1)} MB, ${Object.keys(htaccess).length} .htaccess`);
  }

  save('SUMMARY.txt', [...notes, '', ...(problems.length ? ['Problems:', ...problems] : ['No problems.'])].join('\n') + '\n');
  console.log(`Wrote ${path.relative(ROOT, out)}/`);
  for (const n of notes) console.log(`  ${n}`);
  if (problems.length) {
    console.log('\nProblems (the rest was still exported):');
    for (const p of problems) console.log(`  ${p}`);
    process.exitCode = 1;
  }
}

module.exports = async function nordicway([sub], opts) {
  switch (sub) {
    case 'export': return exportAll(opts);
    default: throw new Error('usage: hostctl nordicway export [--out dir]');
  }
};
