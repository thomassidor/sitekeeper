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

// secrets: in app.yaml, the names `app secret` may set, is a list on one line: `secrets: [API_KEY, API_USER]`.
// Returns the names; none without the setting.
const SECRET = /^[A-Z][A-Z0-9_]{0,63}$/;
function secretNames(file, text, doc) {
  if (doc.secrets === undefined) return [];
  const names = doc.secrets;
  if (!Array.isArray(names) || !names.every((n) => typeof n === 'string' && SECRET.test(n))) throw new Error(`${file}: secrets must be a list of variable names (capitals, digits and _), like [API_KEY, API_USER]`);
  const plain = /^secrets: *\[([^\]\n]*)\]/m.exec(text)?.[1].split(/[ ,]+/).filter(Boolean);
  if (JSON.stringify(plain) !== JSON.stringify(names)) throw new Error(`${file}: write secrets on one line, without quotes: "secrets: [${names.join(', ')}]" (the server reads it with sed)`);
  return names;
}

module.exports = { plainSettings, secretNames, SECRET };
