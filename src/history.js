// Glider keeps no history by default. With --save-history, Claude Code saves its sessions as usual
// and Glider remembers only their ids (no content) in ~/.glider/sessions, so `glider forget` can delete them.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const LIST = path.join(os.homedir(), '.glider', 'sessions');
const PROJECTS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');

function remember(id) {
  if (!/^[0-9a-f-]{36}$/i.test(id || '')) return;
  fs.mkdirSync(path.dirname(LIST), { recursive: true });
  const ids = new Set(list());
  if (!ids.has(id)) fs.appendFileSync(LIST, id + '\n', { mode: 0o600 });
}

function list() {
  try { return fs.readFileSync(LIST, 'utf8').split('\n').filter((l) => /^[0-9a-f-]{36}$/i.test(l)); } catch { return []; }
}

/** The files Claude Code saved for Glider's sessions: <project>/<id>.jsonl and <project>/<id>/ (tool results, images). */
function files() {
  const ids = list();
  const found = [];
  let projects = [];
  try { projects = fs.readdirSync(PROJECTS); } catch {}
  for (const p of projects) {
    for (const id of ids) {
      for (const f of [path.join(PROJECTS, p, id + '.jsonl'), path.join(PROJECTS, p, id)]) {
        if (fs.existsSync(f)) found.push(f);
      }
    }
  }
  return { ids, found };
}

function size(f) {
  const st = fs.statSync(f);
  if (!st.isDirectory()) return st.size;
  return fs.readdirSync(f).reduce((n, c) => n + size(path.join(f, c)), 0);
}

/** Permanently delete every saved Glider session. Returns what was removed. */
function forget() {
  const { ids, found } = files();
  let bytes = 0;
  for (const f of found) { bytes += size(f); fs.rmSync(f, { recursive: true, force: true }); }
  try { fs.rmSync(LIST, { force: true }); } catch {}
  return { sessions: ids.length, files: found.length, bytes };
}

module.exports = { remember, list, files, size, forget, LIST };
