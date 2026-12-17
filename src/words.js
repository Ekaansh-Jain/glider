// Your words: names and terms speech recognition gets wrong ("Mr Who's The Boss", "Colab").
// They are given to Apple's recognizer as hints and to Claude as the right spellings.
// Saved only when you correct a misheard name ("no, I meant …") or run `glider words add`.
// Stored in ~/.glider/words.json (owner-only); `glider words clear` deletes them.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = path.join(os.homedir(), '.glider', 'words.json');

function load() {
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); return Array.isArray(j) ? j.filter((w) => typeof w === 'string') : []; } catch { return []; }
}
function save(list) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
}
function add(word) {
  const w = String(word || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!w) throw new Error('empty word');
  const list = load().filter((x) => x.toLowerCase() !== w.toLowerCase());
  list.push(w);
  save(list.slice(-200));
  return w;
}
function remove(word) {
  const list = load();
  const keep = list.filter((x) => x.toLowerCase() !== String(word).trim().toLowerCase());
  save(keep);
  return list.length - keep.length;
}
function clear() { fs.rmSync(FILE, { force: true }); }
function prompt() {
  const list = load();
  return list.length ? `\n\nNames and words this user says (speech recognition often mangles them; use these exact spellings): ${list.join(', ')}.` : '';
}

module.exports = { load, add, remove, clear, prompt, FILE };
