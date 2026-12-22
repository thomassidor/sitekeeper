'use strict';
// What hostctl takes on its command line, and that it stops, before doing anything, on what it doesn't.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { parse, COMMANDS } = require('../lib/args');

const line = (s) => parse(s.split(' '));

test('every command refuses an option it doesn\'t have', () => {
  for (const [name, { options }] of Object.entries(COMMANDS)) {
    for (const bad of ['--dry-rum', '--dry-run', '--no-such=1', '-n', '--']) {
      if (options.includes(bad.slice(2))) continue;
      assert.throws(() => line(`${name} ${bad}`), (e) => e.message.startsWith(`${name} has no option ${bad.split('=')[0]}, so nothing was done.`), `${name} ${bad}`);
    }
  }
});

test('an option of another command is refused too, and the message names the ones there are', () => {
  assert.throws(() => line('rollback example.com --dir dist'), /rollback has no option --dir, .* It takes --to <value>\./);
  assert.throws(() => line('dns plan example.com --yes'), /dns plan has no option --yes, .* It takes no options\./);
  assert.throws(() => line('app deploy blog --tag 1.0 --yes'), /app deploy has no option --yes/);
  assert.throws(() => line('dns apply example.com --constructor'), /no option --constructor/);
});

test('options, values and arguments in any order', () => {
  assert.deepStrictEqual(line('deploy example.com --dir dist --dry-run'), { cmd: 'deploy', args: ['example.com'], opts: { dir: 'dist', 'dry-run': true } });
  assert.deepStrictEqual(line('dns --mail apply --yes example.com'), { cmd: 'dns', args: ['apply', 'example.com'], opts: { mail: true, yes: true } });
  assert.deepStrictEqual(line('site check example.com --paths=/,/a/?b=c --compare live').opts, { paths: '/,/a/?b=c', compare: 'live' });
  assert.deepStrictEqual(line('dns lookup example.com MX --server 192.0.2.1 --norec'), { cmd: 'dns', args: ['lookup', 'example.com', 'MX'], opts: { server: '192.0.2.1', norec: true } });
});

test('an option with a value needs one, and one without takes none', () => {
  for (const s of ['app deploy blog --tag', 'app deploy blog --tag=', 'app deploy blog --tag --x', 'deploy example.com --dir --dry-run']) assert.throws(() => line(s), /needs a value|no option --x/, s);
  for (const s of ['dns apply example.com --yes=false', 'deploy example.com --dir d --dry-run=no']) assert.throws(() => line(s), /takes no value, so nothing was done/, s);
});

test('arguments too many are refused, without showing them', () => {
  assert.throws(() => line('dns apply example.com --yes false'), /dns apply takes at most 1 argument, not 2/);
  assert.throws(() => line('check all'), /check takes no arguments, not 1/);
  assert.throws(() => line('app secret blog KEY hunter2'), (e) => /app secret takes at most 2 arguments, not 3/.test(e.message) && !e.message.includes('hunter2'));
});

test('help wherever it is asked for, and unknown commands', () => {
  for (const argv of [[], ['help'], ['--help'], ['-h'], ['deploy', 'example.com', '--dir', 'dist', '--help'], ['app', '-h']]) assert.deepStrictEqual(parse(argv), { help: true });
  assert.throws(() => line('deplyo example.com'), /Unknown command "deplyo"/);
  assert.throws(() => line('constructor'), /Unknown command/);
  assert.throws(() => line('dns aply example.com --yes'), /usage: hostctl dns import\|pull\|plan\|apply/);
  assert.throws(() => line('app'), /usage: hostctl app check\|deploy/);
});

test('the options the commands read are the ones they take, and hostctl help shows them all', () => {
  const dir = path.join(__dirname, '..', 'lib', 'commands');
  const code = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  const read = new Set([...code.matchAll(/\bopts(?:\.([a-z]+)|\['([a-z-]+)'\])/g)].map((m) => m[1] || m[2]));
  const taken = new Set(Object.values(COMMANDS).flatMap((c) => c.options).map((o) => o.replace('=', '')));
  assert.deepStrictEqual([...read].sort(), [...taken].sort());
  const help = fs.readFileSync(path.join(__dirname, '..', 'bin', 'hostctl'), 'utf8');
  for (const o of taken) assert.ok(help.includes(`--${o}`), `--${o} is not in hostctl help`);
});
