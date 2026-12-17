// Per-app notes: things you explicitly asked Glider to remember ("in Gmail, sign as Sam").
// Opt-in by nature: nothing is written unless you say "remember …" or run `glider note add`.
// Stored only in ~/.glider/notes.json (owner-only); `glider note clear` deletes them.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = path.join(os.homedir(), '.glider', 'notes.json');

function load() {
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); return Array.isArray(j) ? j : []; } catch { return []; }
}
function save(list) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
}
function add(app, note) {
  const list = load();
  const item = { app: String(app || 'any app').trim(), note: String(note).trim().slice(0, 300) };
  if (!item.note) throw new Error('empty note');
  list.push(item);
  save(list);
  return item;
}
function remove(n) {
  const list = load();
  const [gone] = list.splice(n - 1, 1);
  save(list);
  return gone;
}
function clear() { fs.rmSync(FILE, { force: true }); }

/** The notes as a block for Claude's instructions. */
function prompt() {
  const list = load();
  if (!list.length) return '';
  return '\n\nThe user asked you to remember these (apply them when you work in that app):\n' +
    list.map((x) => `- ${x.app}: ${x.note}`).join('\n');
}

module.exports = { load, add, remove, clear, prompt, FILE };
