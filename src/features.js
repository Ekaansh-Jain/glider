// Things only Glider can do because it runs on Claude Code, plus the memory that keeps you from repeating yourself.
//
//   Watches   "tell me when the build finishes": polls a window's accessibility text on this Mac, no model calls,
//             nothing written to disk, and says it out loud when the condition is met.
//   Workers   "fix this": a background Claude Code session in a project folder you registered, allowed only to
//             read and edit files there (plus any tools you add with `glider projects allow`).
//   Routines  "remember this as standup": named step lists replayed locally with no model.
//   Projects  folders Glider may start coding sessions in (`glider projects add <path>`).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DIR = path.join(os.homedir(), '.glider');
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(DIR, f), JSON.stringify(v, null, 2), { mode: 0o600 }); };

// ---------- Routines ----------
const routines = {
  load: () => readJson('routines.json', {}),
  save(name, steps) {
    const key = String(name || '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim();
    if (!key) throw new Error('a routine needs a name');
    if (!Array.isArray(steps) || !steps.length) throw new Error('a routine needs steps');
    const bad = steps.find((s) => ['click', 'double_click', 'right_click', 'drag', 'move'].includes(s.do) && s.x !== undefined);
    if (bad) throw new Error('routines must not use screen coordinates (they change); use focus_app, open_url, search, key, type, wait, windows or click by ref/label');
    const all = routines.load();
    all[key] = { steps: steps.slice(0, 30), saved: new Date().toISOString().slice(0, 10) };
    writeJson('routines.json', all);
    return key;
  },
  remove(name) { const all = routines.load(); const had = !!all[name]; delete all[name]; writeJson('routines.json', all); return had; },
  /** "standup", "run standup", "do my standup", "standup karo" → the routine, if one has that name. */
  match(text) {
    const t = String(text).toLowerCase().replace(/[.!?,]/g, '').replace(/^(ok |okay |glider |hey glider )/, '').trim()
      .replace(/^(please |can you |could you )/, '').replace(/^(run|do|start|open|play) (my |the )?/, '').replace(/ (routine|karo|kar do|please)$/, '').trim();
    const all = routines.load();
    return all[t] ? { name: t, ...all[t] } : null;
  },
};

// ---------- Projects ----------
const projects = {
  load: () => readJson('projects.json', { folders: [], allow: [] }),
  add(p) {
    const abs = path.resolve(p.replace(/^~(?=$|\/)/, os.homedir()));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`not a folder: ${abs}`);
    const cfg = projects.load();
    if (!cfg.folders.includes(abs)) cfg.folders.push(abs);
    writeJson('projects.json', cfg);
    return abs;
  },
  remove(p) { const cfg = projects.load(); const abs = path.resolve(p.replace(/^~(?=$|\/)/, os.homedir())); cfg.folders = cfg.folders.filter((f) => f !== abs && path.basename(f) !== p); writeJson('projects.json', cfg); },
  allow(tool) { const cfg = projects.load(); if (!cfg.allow.includes(tool)) cfg.allow.push(tool); writeJson('projects.json', cfg); },
  /** Find a registered folder by name or path ("myapp", "the glider project"). Never anything unregistered. */
  find(q) {
    const { folders } = projects.load();
    if (!q) return folders.length === 1 ? folders[0] : null;
    const s = String(q).toLowerCase().replace(/\b(the|project|repo|folder|app)\b/g, '').trim();
    return folders.find((f) => f.toLowerCase() === s) || folders.find((f) => path.basename(f).toLowerCase() === s) ||
      folders.find((f) => s && (path.basename(f).toLowerCase().includes(s) || s.includes(path.basename(f).toLowerCase()))) || null;
  },
  describe() {
    const { folders } = projects.load();
    return folders.length ? `\n\nProject folders you may start coding tasks in (code_task): ${folders.map((f) => path.basename(f)).join(', ')}.` :
      '\n\nNo project folders are registered yet, so code_task is unavailable; if asked to fix or write code in a repo, say: "Run glider projects add with your project folder first."';
  },
};

// ---------- Watches ----------
class Watches {
  constructor({ helper, say, onFire }) { this.h = helper; this.say = say; this.onFire = onFire; this.list = new Map(); this.n = 0; }

  /**
   * app: whose window to read. until: 'appears' | 'disappears' | 'settles'. text: what to look for (case-insensitive,
   * any of several separated by |). minutes: give up after this long (default 30, max 180).
   */
  add({ app, text = '', until = 'appears', what = '', minutes = 30 }) {
    if (!app) throw new Error('watch needs the app to watch');
    if (until !== 'settles' && !String(text).trim()) throw new Error('watch needs text to look for (or until: "settles")');
    if (this.list.size >= 4) throw new Error('already watching 4 things; that is the limit');
    const id = ++this.n;
    const needles = String(text).toLowerCase().split('|').map((x) => x.trim()).filter(Boolean);
    const w = { id, app, needles, until, what: what || text, ends: Date.now() + Math.min(Number(minutes) || 30, 180) * 60e3, last: null, sameSince: Date.now(), seen: false };
    this.list.set(id, w);
    const tick = async () => {
      if (!this.list.has(id)) return;
      if (Date.now() > w.ends) { this.list.delete(id); this.say(`I stopped watching for ${w.what}; it didn't happen in time.`); return; }
      let txt = '';
      try { const r = await this.h.request('look', { app: w.app, max: 600, keep_refs: true }); txt = String(r.tree || '').toLowerCase(); } catch { /* app closed or busy: try again */ }
      const has = txt && w.needles.some((n) => txt.includes(n));
      let fired = false;
      if (w.until === 'appears') fired = has;
      else if (w.until === 'disappears') { if (has) w.seen = true; fired = w.seen && txt && !has; }
      else { // settles: the window stopped changing for 8 s
        const sig = txt.replace(/\d+(\.\d+)?\s*(s|ms|%|sec|seconds)\b/g, '');
        if (sig !== w.last) { w.last = sig; w.sameSince = Date.now(); } else fired = Date.now() - w.sameSince > 8000;
      }
      if (fired) { this.list.delete(id); this.onFire(w); return; }
      w.timer = setTimeout(tick, 4000);
    };
    w.timer = setTimeout(tick, 1500);
    return { ok: true, id, watching: `${w.app}: ${w.until} ${w.needles.join(' | ') || ''}`.trim() };
  }
  cancel(id) { if (id === 'all') { for (const w of this.list.values()) clearTimeout(w.timer); const n = this.list.size; this.list.clear(); return { cancelled: n }; } const w = this.list.get(Number(id)); if (w) { clearTimeout(w.timer); this.list.delete(w.id); } return { cancelled: w ? 1 : 0 }; }
  status() { return [...this.list.values()].map((w) => `#${w.id} ${w.what} (${w.app})`); }
}

// ---------- Background coding workers ----------
class Workers {
  constructor({ log, onDone }) { this.log = log; this.onDone = onDone; this.running = new Map(); this.n = 0; }

  /**
   * mode edit (default): change code in a registered project.
   * mode ask: answer a question about a registered project (read only).
   * mode review: review a pull request or the current changes (read only; may run gh/git read commands).
   * mode connectors: use the user's own Claude Code connectors (Linear, Slack, GitHub…), limited to what their
   *   Claude Code settings already allow; no files.
   */
  start({ task, project, mode = 'edit' }) {
    if (mode === 'connectors') return this.spawn({ task, mode, folder: os.homedir(), tools: [], perm: 'default',
      prompt: `${task}\n\n(You were started by Glider, a voice assistant, from the user's spoken request. Use the user's connectors. ` +
        'Do not send, post, create, update or delete anything: only read and draft, and say what you would send. END with a final paragraph that is the whole answer in plain text: it is shown on screen.)' });
    const folder = projects.find(project);
    if (!folder) {
      const { folders } = projects.load();
      throw new Error(folders.length ? `"${project}" is not a registered project (registered: ${folders.map((f) => path.basename(f)).join(', ')})` : 'no project folders are registered; the user must run: glider projects add <folder>');
    }
    const read = ['Read', 'Glob', 'Grep'];
    const head = "(You were started by Glider, a voice assistant, from the user's spoken request. Work only inside this folder. ";
    if (mode === 'ask') return this.spawn({ task, mode, folder, tools: [...read, 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git diff:*)'], perm: 'default',
      prompt: `${task}\n\n${head}Answer from the code; change nothing. You may explain in detail, but END with a final paragraph of 1-3 plain sentences (no markdown) that is the whole answer on its own: it is shown on screen.)` });
    if (mode === 'review') return this.spawn({ task, mode, folder, tools: [...read, 'Bash(gh pr view:*)', 'Bash(gh pr diff:*)', 'Bash(gh pr checks:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)'], perm: 'default',
      prompt: `${task}\n\n${head}Review only; do not edit, comment, approve or push. You may explain in detail, but END with a final paragraph of the 3 things that matter most (bugs, risks, missing tests), ` +
        'one short sentence each, plain text, most important first (it is shown on screen).)' });
    return this.spawn({ task, mode: 'edit', folder, tools: [...read, 'Edit', 'Write', 'TodoWrite', ...projects.load().allow], perm: 'acceptEdits',
      prompt: `${task}\n\n${head}Make the change, keep it minimal, then end with ONE plain sentence saying what you changed (it will be read aloud).)` });
  }

  spawn({ task, mode, folder, tools, perm, prompt }) {
    if (this.running.size >= 3) throw new Error('three background tasks are already running; wait for one to finish');
    const id = ++this.n;
    const args = ['-p', prompt, '--output-format', 'json', '--permission-mode', perm, ...(tools.length ? ['--allowedTools', ...tools] : [])];
    const proc = spawn('claude', args, { cwd: folder, stdio: ['ignore', 'pipe', 'pipe'] });
    const job = { id, task, folder, mode, started: Date.now(), proc };
    this.running.set(id, job);
    let out = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.on('exit', (code) => {
      this.running.delete(id);
      let result = '', ok = code === 0;
      try { const j = JSON.parse(out); result = j.result || ''; ok = ok && !j.is_error; } catch { result = out.trim().split('\n').pop() || ''; }
      const secs = Math.round((Date.now() - job.started) / 1000);
      this.log(`🛠  ${mode} task #${id} in ${path.basename(folder)} ${ok ? 'finished' : 'failed'} (${secs}s): ${result.slice(0, 300)}`);
      this.onDone({ ...job, ok, result, secs });
    });
    this.log(`🛠  ${mode} task #${id} started in ${path.basename(folder)}: ${task.slice(0, 120)}`);
    return { ok: true, id, mode, project: path.basename(folder), note: 'Running in the background; you will be told when it finishes.' };
  }
  cancel(id) { const j = this.running.get(Number(id)); if (!j) return false; j.cancelled = true; try { j.proc.kill('SIGTERM'); } catch {} return true; }
  stopAll() { for (const j of this.running.values()) try { j.proc.kill('SIGTERM'); } catch {} }
}

module.exports = { routines, projects, Watches, Workers };
