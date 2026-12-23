'use strict';
// The documentation against the code: every command and option is in hostctl's help and the manual, the commands
// the pages name exist, and links lead somewhere.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { COMMANDS } = require('../lib/args');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const PAGES = ['README.md', 'CLAUDE.md', 'website/index.html', ...fs.readdirSync(path.join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];
const NAMES = new Set(Object.keys(COMMANDS));
const GROUPS = new Set([...NAMES].filter((n) => n.includes(' ')).map((n) => n.split(' ')[0]));

// A list of commands -> { 'dns plan': its text }. An entry starts at `indent`, more of it is indented further, and
// "app status|logs <app>" is an entry for each.
function entries(list, indent) {
  const out = {};
  let now = [];
  for (const line of list.split('\n')) {
    if (line.startsWith(indent) && /^[a-z]/.test(line.slice(indent.length))) {
      const [cmd, sub = ''] = line.slice(indent.length).split(/\s+/);
      now = GROUPS.has(cmd) ? sub.split('|').map((s) => `${cmd} ${s}`) : [cmd];
      // A second line about the same command (dns apply, and app restore's two ways) adds to the first.
      for (const n of now) out[n] = `${out[n] || ''}${line}\n`;
    } else if (/^\s+\S/.test(line)) for (const n of now) out[n] += `${line}\n`;
    else now = [];
  }
  return out;
}

function complete(list, where) {
  for (const [name, { options }] of Object.entries(COMMANDS)) {
    assert.ok(list[name], `${where} has no "${name}"`);
    for (const o of options) assert.ok(list[name].includes(`--${o.replace('=', '')}`), `${where}: "${name}" doesn't mention --${o.replace('=', '')}`);
  }
  for (const name of Object.keys(list)) assert.ok(NAMES.has(name), `${where} has "${name}", which isn't a command`);
}

test('hostctl help has every command, with its options', () => {
  complete(entries(execFileSync(process.execPath, [path.join(ROOT, 'bin', 'hostctl'), 'help'], { encoding: 'utf8' }).split('\n').slice(2).join('\n'), '  '), 'help');
});

test("the manual's list has every command, with its options", () => {
  const list = /^## hostctl\n+```\n([\s\S]*?)\n```/m.exec(read('CLAUDE.md'))[1];
  complete(entries(list, 'bin/hostctl '), 'CLAUDE.md');
});

test('the commands the pages name exist', () => {
  for (const page of PAGES) {
    const text = read(page).replace(/<[^>]+>/g, '');
    for (const [, cmd, subs = ''] of text.matchAll(/(?:^|[`$/\\ ])hostctl ([a-z]+)(?: ([a-z]+(?:\\?\|[a-z]+)*))?/gm)) {
      if (!GROUPS.has(cmd)) continue; // "hostctl looks at ..." is a sentence
      for (const s of subs.split(/\\?\|/).filter(Boolean)) assert.ok(NAMES.has(`${cmd} ${s}`), `${page}: hostctl ${cmd} ${s}`);
    }
  }
});

test('links in the documentation lead to a file, and to a heading that is there', () => {
  // GitHub's anchors: lower case, spaces to hyphens, other punctuation gone.
  const anchors = (f) => [...read(f).replace(/^```[\s\S]*?^```/gm, '').matchAll(/^#+ (.+)$/gm)]
    .map((m) => m[1].toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/ /g, '-'));
  const missing = [];
  for (const page of PAGES) {
    const text = read(page);
    const links = page.endsWith('.html')
      ? [...text.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1])
      : [...text.matchAll(/\]\(([^)\s]+)\)|(?:href|src|srcset)="([^"]+)"/g)].map((m) => m[1] || m[2]);
    for (const link of links) {
      // The website links to these pages on GitHub.
      const here = link.replace(/^https:\/\/github\.com\/thomassidor\/sitekeeper(?:\/blob\/main\/([^#]+))?(?=#|$)/, (all, f) => `/${f || 'README.md'}`);
      if (/^[a-z]+:/.test(here)) continue;
      const [file, anchor] = here.split('#');
      const target = file.startsWith('/') ? file.slice(1) : file ? path.posix.join(path.posix.dirname(page), file) : page;
      if (!fs.existsSync(path.join(ROOT, target))) missing.push(`${page}: ${link}`);
      else if (anchor && target.endsWith('.md') && !anchors(target).includes(anchor)) missing.push(`${page}: ${link}`);
      else if (anchor && target.endsWith('.html') && !read(target).includes(`id="${anchor}"`)) missing.push(`${page}: ${link}`);
    }
  }
  assert.deepStrictEqual(missing, []);
});
