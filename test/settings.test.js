'use strict';
// The settings bootstrap.sh and sitekeeper-app read with sed must mean the same to hostctl (lib/settings.js).
const test = require('node:test');
const assert = require('node:assert');
const YAML = require('yaml');
const { plainSettings, secretNames } = require('../lib/settings');
const hetzner = require('../lib/hetzner');

const read = (text, ...keys) => plainSettings('app.yaml', text, YAML.parse(text), keys);

test('plain settings pass, with or without a comment, and so do missing ones', () => {
  read('name: demo   # its name\nuid: 10360\nsqlite: demo.db\n', 'name', 'uid', 'sqlite', 'keep_backups');
  read('timezone: Europe/Copenhagen\nadmin_user:\n', 'timezone', 'admin_user');
});

test('what sed would read differently is refused', () => {
  for (const [text, key] of [['sqlite: "demo.db"\n', 'sqlite'], ["admin_user: 'me'\n", 'admin_user'], ['uid: 0x2878\n', 'uid'], ['{ sqlite: demo.db }\n', 'sqlite'], ['sqlite:\n  demo.db\n', 'sqlite']]) {
    assert.throws(() => read(text, key), new RegExp(`write ${key} on a line of its own`), text);
  }
});

test('secrets: a list of names on one line, as the server reads it', () => {
  const names = (text) => secretNames('app.yaml', text, YAML.parse(text));
  assert.deepStrictEqual(names('name: demo\n'), []);
  assert.deepStrictEqual(names('secrets: []\n'), []);
  assert.deepStrictEqual(names('secrets: [API_KEY]   # what for\n'), ['API_KEY']);
  assert.deepStrictEqual(names('uid: 10360\nsecrets: [ API_KEY,B2 , C ]\n'), ['API_KEY', 'B2', 'C']);
  for (const t of ['secrets:\n  - API_KEY\n', 'secrets: ["API_KEY"]\n', 'secrets: [A,\n  B]\n', 'secrets: [A\n  ]\n', 'secrets: [A\t]\n', '{ secrets: [A] }\n']) assert.throws(() => names(t), /write secrets on one line/, t);
  for (const t of ['secrets: API_KEY\n', 'secrets:\n', 'secrets: [api_key]\n', 'secrets: [A B]\n', 'secrets: [1]\n', 'secrets: {A: 1}\n']) assert.throws(() => names(t), /must be a list of variable names/, t);
});

test('any project name that fits a token\'s variable name', () => {
  for (const p of ['sites', 'home', 'client_2']) assert.ok(hetzner.PROJECT.test(p), p);
  for (const p of ['', 'my-project', 'a b']) assert.ok(!hetzner.PROJECT.test(p), p);
});
