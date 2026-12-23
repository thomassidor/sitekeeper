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
  return listOf(file, text, doc, 'secrets', SECRET, 'a list of variable names (capitals, digits and _), like [API_KEY, API_USER]');
}
function listOf(file, text, doc, key, each, what) {
  const names = doc[key];
  if (names === undefined) return [];
  if (!Array.isArray(names) || !names.every((n) => typeof n === 'string' && each.test(n))) throw new Error(`${file}: ${key} must be ${what}`);
  const plain = new RegExp(`^${key}: *\\[([^\\]\\n]*)\\]`, 'm').exec(text)?.[1].split(/[ ,]+/).filter(Boolean);
  if (JSON.stringify(plain) !== JSON.stringify(names)) throw new Error(`${file}: write ${key} on one line, without quotes: "${key}: [${names.join(', ')}]" (the server reads it with sed)`);
  return names;
}


// backup_files: in app.yaml, what the app keeps next to its database that can't be made again, the same way:
// `backup_files: [photos, keys.json]`, files or folders in its data folder. Returns the names.
const DATA_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
function backupFiles(file, text, doc) {
  return listOf(file, text, doc, 'backup_files', DATA_NAME, 'a list of names in the data folder (no paths), like [photos, keys.json]');
}

module.exports = { plainSettings, secretNames, backupFiles, SECRET };
