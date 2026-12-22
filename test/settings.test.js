'use strict';
// The settings bootstrap.sh and sitekeeper-app read with sed must mean the same to hostctl (lib/settings.js).
const test = require('node:test');
const assert = require('node:assert');
const YAML = require('yaml');
const { plainSettings } = require('../lib/settings');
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

test('any project name that fits a token\'s variable name', () => {
  for (const p of ['sites', 'home', 'client_2']) assert.ok(hetzner.PROJECT.test(p), p);
  for (const p of ['', 'my-project', 'a b']) assert.ok(!hetzner.PROJECT.test(p), p);
});
