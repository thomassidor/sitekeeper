'use strict';
// One of server/bootstrap.sh's functions, as text, for a test to run in a shell of its own. (`node --test` also
// runs this file, which holds no tests.)
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'bootstrap.sh'), 'utf8');

function bootstrapFunction(name) {
  const start = src.indexOf(`\n${name}() {`) + 1;
  const line = src.slice(start, src.indexOf('\n', start) + 1);
  if (start > 0 && line.endsWith(' }\n')) return line;
  const end = src.indexOf('\n}\n', start);
  if (!start || end < 0) throw new Error(`bootstrap.sh has no function ${name}`);
  return src.slice(start, end + 3);
}

module.exports = { src, bootstrapFunction };
