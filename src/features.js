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

// ---------- Standing orders ("when X happens, do Y") ----------
// Claude turns the user's sentence into a small local check once; Glider then runs that check every couple of
// seconds on this Mac, reading the app through Accessibility, with no model calls and no screenshots. Claude is
// only called again when it fires, to do the "then" part. Nothing read while watching is stored: the last value
// is kept in memory to notice a change, and dropped when the order ends.
const NUM = /-?\d[\d,]*(?:\.\d+)?/;
// Whole words only: "ad" must not match "download", "add" or "headphones".
const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const needleRe = (n) => new RegExp(`${/^\w/.test(n) ? '(?<![\\p{L}\\p{N}])' : ''}${esc(n)}${/\w$/.test(n) ? '(?![\\p{L}\\p{N}])' : ''}`, 'iu');
const firstNumber = (t) => { const m = String(t).replace(/(\d)[\s ](?=\d{3}\b)/g, '$1').match(NUM); return m ? parseFloat(m[0].replace(/,/g, '')) : null; };

/** What the window says, without Glider's own notes around it: the header lists the other running apps ("when Slack
 *  appears" fired because Slack was opened), the tabs line names other pages, and [n] / @x,y change by themselves. */
function contents(tree, title = '') {
  const lines = String(tree || '').split('\n').filter((l) => /^\[\d+\] /.test(l)).map((l) => l.replace(/^\[\d+\] /, '').replace(/ @-?\d+,-?\d+$/, '').replace(/ \((?:focused|selected)\)/g, ''));
  return [title, ...lines].filter(Boolean).join('\n');
}
/** The number that belongs to the words being watched: after them on the same line, else in the next lines. */
function numberNear(w, text) {
  if (!w.res.length) return firstNumber(text);
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = w.res.map((re) => lines[i].match(re)).find(Boolean);
    if (!m) continue;
    for (const part of [lines[i].slice(m.index + m[0].length), ...lines.slice(i + 1, i + 4), lines[i].slice(0, m.index)]) { const v = firstNumber(part); if (v !== null) return v; }
  }
  return null;
}
/** Which lines are new, for "it changed: …". */
const whatsNew = (before, now) => { const old = new Set(String(before || '').split('\n')); return now.split('\n').filter((l) => !old.has(l)).slice(0, 3).map((l) => l.replace(/^\w+(?:\/\w+)? ?(?:value=)?/, '')).join('; '); };

class Watches {
  constructor({ helper, say, onFire, log }) { this.h = helper; this.say = say; this.onFire = onFire; this.log = log; this.list = new Map(); this.n = 0; }

  /**
   * app: whose window to read (or the pinned element's app). until: appears | disappears | changes | below | above | settles.
   * text: what to look for (several separated by |). pin: true = watch the element under the user's pointer
   * (or {x,y} / {ref}). below/above: a number threshold for until below/above. then: what to do when it fires
   * (Claude does it); without it Glider just tells the user. repeat: fire every time, not once. minutes: lifetime.
   */
  async add({ app, text = '', until, what = '', minutes, then = '', pin, below, above, repeat = false, said = '' }) {
    if (this.list.size >= 8) throw new Error('already keeping 8 standing orders; cancel one first');
    // "then: tell the user" is what happens anyway (a card and a chime, at once): no need to go through Claude for it.
    if (/^(?:tell|notify|alert|inform|ping|let) (?:the user|me)\b/i.test(then) && !/\b(?:and|then)\b/i.test(then)) then = '';
    let pinned = null;
    if (pin) {
      const r = await this.h.request('pin', typeof pin === 'object' ? pin : {});
      if (r.error) throw new Error(r.error);
      pinned = r; app = app || r.app;
    }
    if (!app) throw new Error('a standing order needs the app to watch (or pin: true to watch what the user points at)');
    until = until || (below !== undefined ? 'below' : above !== undefined ? 'above' : pinned && !text ? 'changes' : 'appears');
    if (['appears', 'disappears'].includes(until) && !String(text).trim()) throw new Error(`until "${until}" needs text to look for`);
    if (until === 'below' && typeof below !== 'number') throw new Error('until "below" needs below: <number>');
    if (until === 'above' && typeof above !== 'number') throw new Error('until "above" needs above: <number>');
    if ((until === 'below' || until === 'above') && !pinned && !String(text).trim()) throw new Error('which number? Use pin:{"ref":n} on the element that shows it, pin:true if the user is pointing at it, or text: the words right next to it');
    const id = ++this.n;
    const needles = String(text).toLowerCase().split('|').map((x) => x.trim()).filter(Boolean);
    const res = needles.map(needleRe);
    const life = Math.min(Number(minutes) || 240, 24 * 60);
    const w = { id, app, needles, res, until, below, above, then: String(then || '').trim(), repeat: !!repeat, said: said || what,
      what: what || (pinned ? `“${pinned.text.slice(0, 40)}” ${until}` : `${until} ${text}`), pin: pinned?.id, ends: Date.now() + life * 60e3,
      last: null, sameSince: Date.now(), seen: false, armed: true, misses: 0, fired: 0 };
    // The starting point: what it says now (so "changes" and repeat orders know what "different" means).
    const got = await this.read(w);
    if (!got) throw new Error(`could not read ${app} right now`);
    const first = got.text;
    w.page = got.page || '';   // the page it was set on: another page showing means "out of sight", not "gone"
    w.last = first;
    if (this.check(w, first)) {
      // Already true: don't fire a ghost "it happened" the moment it is set.
      if (!w.repeat && ['appears', 'below', 'above'].includes(w.until)) { if (w.pin) this.h.request('pin', { action: 'unpin', id: w.pin }).catch(() => {}); this.list.delete(id); return { ok: false, already_true: true, now: first.slice(0, 200) }; }
      w.armed = false;
    }
    this.list.set(id, w);
    const tick = async () => {
      if (!this.list.has(id)) return;
      if (Date.now() > w.ends) { this.drop(id); this.say(`I stopped watching for ${w.what}; it didn't happen in time.`); return; }
      const got = await this.read(w);
      const hidden = got && w.page && got.page !== w.page;   // you switched tab or page: wait until it's back
      // Chrome and Electron apps freeze what they report while their window is fully covered: what we read is old. Say so
      // once, instead of looking like we are watching.
      if (got?.covered && !hidden) {
        w.coveredSince ??= Date.now();
        if (!w.told && Date.now() - w.coveredSince > (this.coverMs ?? 15000)) { w.told = true; this.say(`I can't see ${w.app} while its window is fully covered. Leave a corner of it showing and I'll keep watching for ${w.what}.`); }
      } else if (got) w.coveredSince = undefined;
      const now = got && !hidden ? got.text : null;
      if (hidden) { if (!w.away) { w.away = true; this.log?.(`👁  #${w.id}: its page isn't showing (other tab); waiting until it is`); } }
      else if (now === null) {
        // Not readable right now (the app is busy, the element was re-drawn). Give up only after ~2 minutes.
        if (++w.misses >= (w.pin ? 60 : 40)) { this.drop(id); this.say(`I lost track of ${w.what} (${w.app} closed or the page changed), so I stopped watching.`); return; }
      } else {
        if (w.away) { w.away = false; this.log?.(`👁  #${w.id}: its page is showing again`); }
        w.misses = 0;
        const hit = this.check(w, now);
        if (hit && w.armed) {
          w.fired++;
          const detail = this.detail(w, now);
          if (w.repeat) { w.armed = false; } else this.drop(id);
          this.onFire(w, detail);
          if (!this.list.has(id)) return;
        } else if (!hit) w.armed = true;   // repeat orders fire again only after it was false in between
        if (w.until === 'changes' && hit) w.last = now;
      }
      w.timer = setTimeout(tick, w.pin ? 2000 : 3000);
    };
    w.timer = setTimeout(tick, 1500);
    return { ok: true, id, watching: w.what, app: w.app, now: first.slice(0, 200), then: w.then || '(tell the user)', ends_in_minutes: life };
  }

  async read(w) {
    try {
      if (w.pin) { const r = await this.h.request('pin', { action: 'read', id: w.pin }); return r.alive ? { text: String(r.text || ''), covered: !!r.out_of_sight } : null; }
      const r = await this.h.request('look', { app: w.app, max: 600, keep_refs: true });
      if (r.error || r.protected || r.private) return null;
      return { text: contents(r.tree, w.until === 'below' || w.until === 'above' ? '' : r.window), page: String(r.page || '').replace(/#.*$/, ''), covered: !!r.out_of_sight };
    } catch { return null; }
  }

  check(w, text) {
    const t = text.toLowerCase();
    const has = w.res.length > 0 && w.res.some((re) => re.test(text));
    switch (w.until) {
      case 'appears': return has;
      case 'disappears': if (has) w.seen = true; return w.seen && !has;
      case 'changes': return w.last !== null && text !== w.last;
      case 'below': { const v = numberNear(w, text); return v !== null && v < w.below; }
      case 'above': { const v = numberNear(w, text); return v !== null && v > w.above; }
      default: { // settles: stopped changing for 8 s
        const sig = t.replace(/\d+(\.\d+)?\s*(s|ms|%|sec|seconds)\b/g, '');
        if (sig !== w.sig) { w.sig = sig; w.sameSince = Date.now(); return false; }
        return Date.now() - w.sameSince > 8000;
      }
    }
  }

  detail(w, text) {
    if (!w.pin && w.until === 'changes') return `new in ${w.app}: ${whatsNew(w.last, text).slice(0, 200) || 'something was removed'}`;
    if (!w.pin && (w.until === 'below' || w.until === 'above')) return `it is now ${numberNear(w, text)}`;
    if (w.pin || ['below', 'above', 'changes'].includes(w.until)) return `it now says “${text.slice(0, 160)}”`;
    const n = w.needles.find((x, i) => w.res[i].test(text));
    return n ? `“${n}” is showing in ${w.app}` : `${w.app} ${w.until === 'disappears' ? 'no longer shows it' : 'settled'}`;
  }

  drop(id) { const w = this.list.get(Number(id)); if (!w) return 0; clearTimeout(w.timer); if (w.pin) this.h.request('pin', { action: 'unpin', id: w.pin }).catch(() => {}); this.list.delete(w.id); return 1; }
  cancel(id) { if (id === 'all') { let n = 0; for (const k of [...this.list.keys()]) n += this.drop(k); return { cancelled: n }; } return { cancelled: this.drop(id) }; }
  status() { return [...this.list.values()].map((w) => `#${w.id} ${w.what} (${w.app})${w.then ? ` → ${w.then}` : ''}${w.repeat ? ' [every time]' : ''}`); }
  needsAX() { return this.list.size > 0; }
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
