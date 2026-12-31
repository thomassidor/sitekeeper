'use strict';
// What each hostctl command takes. Anything else on the command line stops hostctl before the command
// starts: an option that was ignored could be the one meant to hold it back (deploy --dry-run, before
// there was one, deployed).

// max: how many arguments, at most, after the command's name (the commands check what they need themselves).
// options: "tag=" takes a value (--tag 1.0 or --tag=1.0), "yes" takes none.
const COMMANDS = {
  setup: { max: 0, options: ['check'] },
  check: { max: 0, options: [] },
  doctor: { max: 0, options: [] },
  health: { max: 0, options: ['quiet'] },
  'dns add': { max: 1, options: ['project='] },
  'dns pull': { max: 1, options: ['project='] },
  'dns plan': { max: 1, options: [] },
  'dns apply': { max: 1, options: ['mail', 'yes'] },
  'dns verify': { max: 1, options: ['via=', 'against='] },
  'dns lookup': { max: 2, options: ['server=', 'norec'] },
  'dns delegation': { max: 1, options: [] },
  whois: { max: 1, options: ['raw'] },
  'server status': { max: 0, options: [] },
  'server plan': { max: 0, options: [] },
  'server apply': { max: 0, options: ['yes'] },
  'server trust': { max: 0, options: [] },
  'server bootstrap': { max: 0, options: ['first', 'run', 'duo', 'pack='] },
  'site add': { max: 1, options: [] },
  'site config': { max: 1, options: [] },
  'site install': { max: 1, options: [] },
  'site live': { max: 1, options: [] },
  'site remove': { max: 1, options: ['files'] },
  'site check': { max: 1, options: ['paths=', 'compare='] },
  'site releases': { max: 1, options: [] },
  deploy: { max: 1, options: ['dir=', 'dry-run'] },
  rollback: { max: 1, options: ['to='] },
  'app check': { max: 0, options: [] },
  'app deploy': { max: 1, options: ['tag='] },
  'app rollback': { max: 1, options: [] },
  'app status': { max: 1, options: [] },
  'app logs': { max: 1, options: [] },
  'app backup': { max: 1, options: [] },
  'app restore': { max: 1, options: ['file=', 'backup=', 'files=', 'tag='] },
  'app remove': { max: 1, options: ['delete-data', 'yes'] },
  'app secret': { max: 2, options: [] },
  'app login': { max: 1, options: ['registry='] },
};

// The options that take a value, whichever command they belong to (a name means the same in all of them).
const VALUES = new Set(Object.values(COMMANDS).flatMap((c) => c.options).filter((o) => o.endsWith('=')).map((o) => o.slice(0, -1)));
const HELP = ['--help', '-h'];

// [command, ...rest] -> { cmd, args, opts }, or { help: true }. args starts with the subcommand, if there is
// one. Throws on whatever the command doesn't take.
function parse([cmd, ...rest]) {
  if (!cmd || cmd === 'help' || HELP.includes(cmd)) return { help: true };
  const subs = Object.keys(COMMANDS).filter((c) => c.startsWith(`${cmd} `)).map((c) => c.split(' ')[1]);
  if (!subs.length && !Object.hasOwn(COMMANDS, cmd)) throw new Error(`Unknown command "${cmd}". Run: hostctl help`);

  const args = [];
  const given = []; // [name as typed, key, value or true]
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (HELP.includes(a)) return { help: true };
    if (!a.startsWith('-')) { args.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq < 0 ? a : a.slice(0, eq);
    const key = name.startsWith('--') ? name.slice(2) : null;
    let v = eq < 0 ? true : a.slice(eq + 1);
    if (v === true && VALUES.has(key) && rest[i + 1] && !rest[i + 1].startsWith('--')) v = rest[++i];
    given.push([name, key, v]);
  }

  if (subs.length && !subs.includes(args[0])) throw new Error(`usage: hostctl ${cmd} ${subs.join('|')} ... (see hostctl help)`);
  const full = subs.length ? `${cmd} ${args[0]}` : cmd;
  const { max, options } = COMMANDS[full];
  const opts = {};
  for (const [name, key, v] of given) {
    const takesValue = options.includes(`${key}=`);
    if (!takesValue && !options.includes(key)) {
      const known = options.map((o) => (o.endsWith('=') ? `--${o.slice(0, -1)} <value>` : `--${o}`)).join(', ');
      throw new Error(`${full} has no option ${name}, so nothing was done. It takes ${known || 'no options'}.`);
    }
    if (takesValue && (v === true || v === '')) throw new Error(`${name} needs a value`);
    // --yes=false would otherwise count as --yes.
    if (!takesValue && v !== true) throw new Error(`${name} takes no value, so nothing was done`);
    opts[key] = v;
  }
  // Without showing them: one could be a secret that belongs on stdin.
  const n = args.length - (subs.length ? 1 : 0);
  if (n > max) throw new Error(`${full} takes ${max ? `at most ${max}` : 'no'} argument${max === 1 ? '' : 's'}, not ${n}, so nothing was done`);
  return { cmd, args, opts };
}

module.exports = { parse, COMMANDS };
