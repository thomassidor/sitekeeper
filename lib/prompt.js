'use strict';
// Questions to the person at the terminal. Each one opens and closes its own reader, so a program started in
// between (ssh, ssh-keygen) has the terminal to itself.

const readline = require('node:readline');
const { Writable } = require('node:stream');

// Ctrl-C, or the end of the input.
class Stopped extends Error {}

const interactive = () => !!(process.stdin.isTTY && process.stdout.isTTY);

// hidden: what is typed or pasted isn't shown (a token). fallback: the answer when only Enter is pressed.
function ask(question, { hidden = false, fallback = '' } = {}) {
  return new Promise((resolve, reject) => {
    // readline draws the line it's on (and redraws it with every key), so it gets the last line of the question.
    const at = question.lastIndexOf('\n') + 1;
    process.stdout.write(hidden ? question : question.slice(0, at));
    const silent = new Writable({ write(chunk, enc, cb) { cb(); } });
    const rl = readline.createInterface({ input: process.stdin, output: hidden ? silent : process.stdout, terminal: true, historySize: 0 });
    if (!hidden) { rl.setPrompt(question.slice(at)); rl.prompt(); }
    let answer = null;
    rl.on('line', (line) => { answer = line.trim() || fallback; rl.close(); });
    rl.on('SIGINT', () => rl.close());
    rl.on('close', () => {
      if (hidden || answer === null) process.stdout.write('\n');
      if (answer === null) reject(new Stopped('stopped')); else resolve(answer);
    });
  });
}

// yes or no; Enter takes the capital one.
async function confirm(question, { fallback = true } = {}) {
  for (;;) {
    const a = (await ask(`${question} ${fallback ? '[Y/n]' : '[y/N]'} `)).toLowerCase();
    if (!a) return fallback;
    if (['y', 'yes'].includes(a)) return true;
    if (['n', 'no'].includes(a)) return false;
    console.log('Please answer y or n.');
  }
}

module.exports = { ask, confirm, interactive, Stopped };
