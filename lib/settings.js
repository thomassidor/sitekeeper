'use strict';
// The settings the server reads for itself. bootstrap.sh and sitekeeper-app take them from server.yaml
// and app.yaml with sed: a line `key: value` at the margin, without quotes. YAML allows more
// (`sqlite: "app.db"`), which sed would read as nothing: no nightly backup, or an admin user by another
// name, without a word. So a file where the two would read different things is refused here.

function plainSettings(file, text, doc, keys) {
  for (const key of keys) {
    const want = doc[key] === undefined || doc[key] === null ? '' : String(doc[key]);
    const plain = new RegExp(`^${key}: *([^\\s#]*)`, 'm').exec(text)?.[1] ?? '';
    if (plain !== want) throw new Error(`${file}: write ${key} on a line of its own, without quotes: "${key}: ${want}" (the server reads it with sed)`);
  }
}

module.exports = { plainSettings };
