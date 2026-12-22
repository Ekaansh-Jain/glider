// One live Claude Code process per Glider session: you can talk over it at any time.
// Nothing is written to disk (--no-session-persistence) unless the user asks for --save-history.
'use strict';
const { spawn } = require('child_process');
const { randomUUID, randomBytes } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CORE, GUIDE, topics } = require('./prompt');
const { redact } = require('./redact');

const REGION = (() => { try { const l = require('child_process').execFileSync('defaults', ['read', '-g', 'AppleLocale'], { encoding: 'utf8', timeout: 1500 }).trim(); const r = (l.split(/[_@]/)[1] || '').slice(0, 2); return r ? new Intl.DisplayNames(['en'], { type: 'region' }).of(r) : ''; } catch { return ''; } })();

/**
 * Files Claude Code needs for this session: Glider's tools, and a hook that ends the turn as soon as a finished
 * action has been reported (the tool result carries a one-time token). Before, Glider interrupted Claude instead,
 * and Claude's history said "[Request interrupted by user]" after everything it did right.
 */
function sessionFiles(pointer, agentSock, token) {
  const base = path.join(os.tmpdir(), `glider-mcp-${process.pid}`), files = { mcp: `${base}.json`, settings: `${base}-settings.json`, hook: `${base}-done.sh` };
  const bin = path.join(__dirname, '..', 'bin', 'glider.js');
  const write = (f, t, mode = 0o600) => fs.writeFileSync(f, t, { mode });
  const make = () => {
  write(files.mcp, JSON.stringify({ mcpServers: { glider: { command: process.execPath, args: [bin, 'mcp'], env: { ...(pointer ? { GLIDER_POINTER: '1' } : {}), ...(agentSock ? { GLIDER_AGENT_SOCK: agentSock } : {}), GLIDER_DONE_TOKEN: token } } } }));
  write(files.hook, `#!/bin/sh\nif grep -q '${token}'; then printf '{"continue":false,"stopReason":"Done. Glider told the user your reply."}'; fi\nexit 0\n`, 0o700);
  write(files.settings, JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'mcp__glider__.*', hooks: [{ type: 'command', command: `/bin/sh '${files.hook}'`, timeout: 5 }] }] } }));
  };
  make();
  // macOS empties the temp folder now and then, and Glider runs for weeks: put them back before Claude needs them.
  Object.defineProperty(files, 'ensure', { value: () => { if (Object.values(files).some((f) => !fs.existsSync(f))) make(); } });
  process.on('exit', () => { for (const f of Object.values(files)) try { fs.unlinkSync(f); } catch {} });
  return files;
}

function describeTool(name, input) {
  const short = name.replace(/^mcp__glider__/, '');
  if (short === 'look') return input.image ? 'Looking closely' : 'Looking';
  if (short === 'remember') return 'Remembering that';
  if (short === 'act') {
    return (input.steps || []).map((s) => {
      const where = s.label ? ` “${s.label}”` : '';
      switch (s.do) {
        case 'type': return `Typing “${String(s.text || '').replace(/\s+/g, ' ').trim().slice(0, 24)}”`;
        case 'key': return `⌘ ${s.combo}`;
        case 'focus_app': return `Opening ${s.name}`;
        case 'drag': return `Dragging${where}${s.to_label ? ` to “${s.to_label}”` : ''}`;
        case 'copy': return 'Copying';
        case 'group_tabs': return `Grouping tabs: ${(s.groups || []).map((g) => g.name).join(', ')}`;
        case 'search': return `Searching ${s.site || 'Google'}: “${String(s.text || '').slice(0, 24)}”`;
        case 'open_url': return `Going to ${String(s.text || s.url || '').replace(/^https?:\/\/(www\.)?/, '').replace(/^file:\/\/.*\//, '').slice(0, 28)}`;
        case 'wait': case 'confirm': return null;
        case 'arrange': case 'windows': return `Arranging windows (${s.layout || 'grid'})`;
        case 'scroll': return 'Scrolling';
        case 'autonext': return 'Next one when this ends';
        default: return `${s.do[0].toUpperCase()}${s.do.slice(1).replace('_', ' ')}${where}`;
      }
    }).filter(Boolean);
  }
  if (short === 'context') return 'Reading your selection';
  if (short === 'point') return input.clear ? null : input.text ? `Pointing: ${input.text}` : 'Pointing';
  if (short === 'watch') return input.cancel || input.list ? null : 'Setting up the watch';
  if (short === 'code_task') return 'Starting a coding task';
  const detail = input.file_path ? path.basename(input.file_path) : (input.command || input.pattern || '');
  return `${short}${detail ? ' ' + String(detail).slice(0, 40) : ''}`;
}

/** Make a reply fit to be spoken: no markdown, links or emoji, at most two short sentences. */
/** "VERDICT: …\n1. Name | why | price\nNOTE: …" → a recommendation card. */
function parsePick(text) {
  const t = String(text || '');
  const v = t.match(/^\s*\**verdict\**:\s*(.+)$/im);
  if (!v) return null;
  const items = [];
  for (const line of t.split('\n')) {
    const m = line.match(/^\s*\d+[.)]\s*(.+)$/);
    if (!m) continue;
    const [name, why = '', price = ''] = m[1].split('|').map((x) => x.replace(/[*_`]/g, '').trim());
    if (name) items.push({ name: name.slice(0, 48), why: why.slice(0, 80), price: price.slice(0, 16) });
  }
  if (!items.length) return null;
  const note = (t.match(/^\s*\**note\**:\s*(.+)$/im) || [])[1] || '';
  return { headline: v[1].replace(/[*_`]/g, '').trim().slice(0, 70), items: items.slice(0, 4), note: note.replace(/[*_`]/g, '').trim().slice(0, 90) };
}

function speakable(text) {
  let t = String(text || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*_`#>]+/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  // A sentence ends at . ! ? । followed by a space or the end, so "example.com" and "3.5" stay whole.
  const sentences = t.match(/.+?(?:[.!?।](?=\s|$)|$)/g) || [t];
  t = sentences.slice(0, 2).map((x) => x.trim()).join(' ').trim();
  return t.length > 220 ? t.slice(0, 217).replace(/\s+\S*$/, '') + '…' : t;
}

// Said while Claude works, these stop it. Everything else is an update to the running task.
// Only the whole utterance counts ("stop", "okay wait", "cancel that"): "wait, I meant Finder" is an update.
const STOP_WORDS = /^(?:(?:ok(?:ay)?|no|hey|please|glider)[,!. ]+)?(stop|cancel|wait|hold on|hang on|pause|never ?mind|forget it|leave it|ruko|bas|rehne do|chhodo)(?: (it|that|this|now|please|everything|it all|for now|a sec(?:ond)?))*[.!]*$/i;

// These change what is being done right now: the running steps stop for them.
const URGENT = /^(?:(?:ok(?:ay)?|hey|please|glider)[,!. ]+)*(?:no|nah|nope|not|stop|wait|don['’]?t|do not|close|cancel|leave|quit|undo|go back|instead|actually|wrong|nahi|nahin|mat|ruko|band|galat|नहीं|मत|रुको|बंद)(?![\p{L}])/iu;

// ---- Fallback model when Claude's usage runs out ----
const LIMIT = /usage limit|hit your (usage )?limit|limit (has been )?reached|out of (extra )?usage|rate[_ ]?limit|\b429\b|quota|credit balance|exceeded your/i;
function loadSettings() { try { return JSON.parse(require('fs').readFileSync(require('path').join(require('os').homedir(), '.glider', 'settings.json'), 'utf8')); } catch { return {}; } }
/** Env that points Claude Code at the fallback provider. Keys come only from the macOS Keychain, never from files. */
function fallbackEnv(cfg) {
  if (cfg.provider === 'ollama') return { ANTHROPIC_BASE_URL: cfg.url || 'http://localhost:11434', ANTHROPIC_AUTH_TOKEN: 'ollama', ANTHROPIC_API_KEY: '' };
  if (cfg.provider === 'openrouter') {
    let key = '';
    try { key = require('child_process').execFileSync('security', ['find-generic-password', '-s', 'glider-openrouter', '-w'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
    return key ? { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: '' } : null;
  }
  if (cfg.provider === 'custom' && cfg.url) return { ANTHROPIC_BASE_URL: cfg.url, ANTHROPIC_AUTH_TOKEN: cfg.token || 'none', ANTHROPIC_API_KEY: '' };
  return null;
}

class Agent {
  constructor({ helper, model, allow = [], log = console.log, speak = false, narrate = true, voiceLang = 'en-US', saveHistory = false, guide = false, pointer = false }) {
    Object.assign(this, { h: helper, model, allow, log, speak, narrate, voiceLang, saveHistory, guide, pointer });
    this.doneOutside = [];
    this.proc = null;
    this.turn = null;      // the request Claude is working on
    this.pending = [];     // words waiting to be sent
    this.queue = [];       // said while Claude works and already handed to it, not picked up yet: { uuid, text }
    this.epoch = 0;        // goes up when a request is stopped or replaced: hands still moving for the old one stop
    this.idleWaiters = [];
    this.token = `GLIDER-DONE-${randomBytes(9).toString('hex')}`;
    global.__gliderCalls = { ...(global.__gliderCalls || {}), gate: (a) => this.gate(a?.epoch, a?.since), heard: () => ({ heard: this.queue.length > 0 }) };
    // Streaming steps (not in guide mode, where Claude can't act): each step starts as soon as it is written.
    this.stream = guide || process.env.GLIDER_NO_STREAM ? null : new (require('./stream').StreamRunner)({
      h: helper,
      runStep: require('./steps').runStep,
      gate: (epoch, since) => this.gate(epoch, since),
      onResult: (step, r) => { if (r?.what && !step.label && /click|press/.test(step.do)) this.log(`         ↳ ${r.what}${r.result === 'unverified' ? ' (nothing changed)' : ''}`); },
      onStep: (step) => { if (this.turn) this.turn.acted = true; const d = [].concat(describeTool('act', { steps: [step] }) || []); for (const x of d) { this.island({ phase: 'working', step: x }); this.log(`   ${this.ts()} → ${x}  ⚡`); } },
    });
    this.files = sessionFiles(pointer, this.stream?.sock, this.token);
  }

  get busy() { return !!this.turn; }

  /** Seconds since the request started, for the logs. */
  ts() { return this.turn ? `+${((Date.now() - this.turn.started) / 1000).toFixed(1)}s` : ''; }

  island(params) { if (this.narrate) this.h.request('island', params).catch(() => {}); }

  start() {
    if (this.proc) return;
    this.files.ensure();
    const born = Date.now();
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      ...(this.saveHistory ? [] : ['--no-session-persistence']), '--mcp-config', this.files.mcp, '--settings', this.files.settings, '--allowedTools', 'mcp__glider', 'WebSearch', 'WebFetch', ...this.allow];
    // Guide mode: Claude can look, point and explain, but its hands are taken away.
    if (this.guide) args.push('--disallowedTools', 'mcp__glider__act');
    if (this.stream) args.push('--include-partial-messages');
    const system = CORE(REGION) + (this.guide ? GUIDE : '') + require('./notes').prompt() + require('./words').prompt() + require('./features').projects.describe();
    if (this.allow.length) {
      // Coding mode (--allow Edit …): keep Claude Code's own prompt and tools.
      args.push('--append-system-prompt', system);
    } else {
      // Computer-use only: a lean session, without Claude Code's 40+ built-in tools, other MCP servers, skills and settings.
      // WebSearch/WebFetch: so "which is best?" gets real reviews, not just what one page shows.
      args.push('--system-prompt', system, '--tools', 'WebSearch,WebFetch', '--strict-mcp-config', '--disable-slash-commands', '--setting-sources', '', '--effort', 'low');
    }
    const fb = this.fallback && fallbackEnv(this.fallback);
    if (fb) args.push('--model', this.fallback.model);
    else if (this.model) args.push('--model', this.model);
    // Load Glider's tools up front instead of via an extra ToolSearch round trip.
    this.spawnSpec = { args, env: { ...process.env, ENABLE_TOOL_SEARCH: 'false', ...(fb || {}) } };
    const proc = spawn('claude', args, { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'], env: this.spawnSpec.env });
    this.proc = proc; this.queue = []; this.lifecycle = false; this.result = null;
    let buf = '';
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.stdin.on('error', () => {});
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (this.proc === proc) this.onMessage(m);
      }
    });
    proc.on('exit', (code) => {
      const current = this.proc === proc;
      if (current) this.proc = null;
      // Failing at once, again and again, is not something a restart fixes: say it once and try less and less often.
      this.crashes = Date.now() - born < 5000 ? (this.crashes || 0) + 1 : 0;
      if (code && stderr.trim() && this.crashes < 3) this.log(`claude exited ${code}: ${stderr.trim().slice(0, 300)}`);
      if (current && this.turn) this.endTurn(null);
      // Keep one Claude process ready (Altitude's trick): if this one ended unexpectedly, start the next now,
      // so your next sentence doesn't pay the ~2 s cold start. Not when Glider is closing or switching models.
      if (!this.closed && !this.proc && !this.respawning) {
        this.respawning = true;
        setTimeout(() => { this.respawning = false; if (!this.closed && !this.proc) this.start(); }, Math.min(300 * 2 ** (this.crashes || 0), 30000));
      }
    });
    proc.on('error', (e) => { this.log(`could not start claude: ${e.message}`); if (this.proc === proc) this.proc = null; });
  }

  write(m) { this.proc?.stdin.write(JSON.stringify(m) + '\n'); }

  onMessage(m) {
    const t = this.turn;
    if (m.type === 'stream_event') { if (this.stream && t && !t.interrupted) this.stream.feed(m); return; }
    if (m.type === 'system' && m.subtype === 'init' && this.saveHistory && m.session_id) require('./history').remember(m.session_id);
    if (m.type === 'command_lifecycle') return this.onLifecycle(m);
    if (m.type === 'system' && m.subtype === 'api_retry') { this.log(`   ↻ Claude API retry ${m.attempt || ''}/${m.max_retries || ''}: ${m.error_status || ''} ${m.error || ''}`.trimEnd()); return; }
    if (m.type === 'result') {
      // Claude Code says which message this result belongs to right after it ("completed" / "cancelled").
      if (this.lifecycle) this.result = m; else this.endTurn(m);
      return;
    }
    if (!t || t.interrupted) return;
    if (m.type === 'assistant') {
      for (const c of m.message?.content || []) {
        if (c.type === 'tool_use') {
          t.actions++;
          const name = c.name.replace(/^mcp__glider__/, ''), input = c.input || {};
          if (/^(act|watch|code_task)$/.test(name)) t.didAct = true;
          if (name === 'act' && input.steps?.length && !input.steps.some((s) => /^auto/.test(s.do))) this.onAct?.();
          this.screenPeek = null;   // the screen is about to change: that read-ahead is stale now
          if (name === 'act' && (input.steps || []).some((s) => s.do === 'arrange' || s.do === 'windows')) global.__gliderWindowAt = Date.now();
          if (typeof input.reply === 'string' && input.reply.trim()) t.replies.set(c.id, input.reply.trim());
          // Streamed act steps were already shown (and run) as Claude wrote them.
          const steps = [].concat((this.stream?.ids.has(c.id) ? null : describeTool(c.name, input)) || []);
          for (const step of steps) { this.island({ phase: 'working', step }); this.log(`   ${this.ts()} → ${step}`); }
          this.log(`   ${this.ts()} tool call: ${name}${input.steps ? ` (${input.steps.length} step${input.steps.length === 1 ? '' : 's'}${input.where && input.where !== 'front' ? `, in ${input.where}` : ''}${input.reply ? ', with reply' : ''}${input.expect ? `, expects “${input.expect}”` : ''})` : ''}`);
          // Narrate a little while working (at most every 5s, never the obvious "Looking").
          const say = steps.find((x) => x && !/^Looking/.test(x));
          if (this.speak && say && Date.now() - (this.lastProgress || 0) > 5000 && Date.now() - t.started > 1500) {
            this.lastProgress = Date.now();
            this.h.request('speak', { text: say.replace(/[“”"]/g, ''), lang: this.voiceLang }).catch(() => {});
          }
        } else if (c.type === 'text' && c.text.trim()) {
          t.lastText = c.text.trim();
          if (!t.provisional) this.island({ text: speakable(t.lastText) });
        }
      }
    } else if (m.type === 'user') {
      for (const c of m.message?.content || []) {
        if (c.type !== 'tool_result') continue;
        const text = [].concat(c.content || []).map((x) => (typeof x === 'string' ? x : x.text || '')).join('\n');
        // Finished and checked: the hook ends the turn here, and this is what the user hears.
        if (text.includes(this.token)) { t.finish = t.replies.get(c.tool_use_id); this.log(`   ${this.ts()} done and checked`); continue; }
        this.log(`   ${this.ts()} result back`);
        const bad = c.is_error ? text : (text.match(/^.*(?:: FAILED: |NOT CONFIRMED \(|Could not start: |^Check: .* not on screen).*$/m) || text.match(/^.*(NOT DONE|FAILED|NOT CONFIRMED|STOPPED|repeat_blocked).*$/m) || [])[0];
        if (bad) { t.failures = (t.failures || 0) + 1; this.log(`   ${this.ts()} ✗ ${bad.split('\n')[0].slice(0, 220)}`); }
      }
    }
  }

  /** Claude Code reports each message we sent as queued → started → completed / cancelled. */
  onLifecycle(m) {
    this.lifecycle = true;
    const id = m.command_uuid, t = this.turn;
    if (m.state === 'started') {
      const q = this.queue.findIndex((x) => x.uuid === id);
      if (q < 0) return;
      const [item] = this.queue.splice(q, 1); this.onQueue?.();
      if (t && !this.result) { t.said += ` … ${item.text}`; t.finish = null; this.log(`   ↪ handed to Claude: “${item.text}”`); }
      else { if (t) this.endTurn(this.result); this.begin(item.text, id); this.log(`\n🗣  ${item.text}  (said while the last task finished)`); }
    } else if (m.state === 'completed' || m.state === 'cancelled') {
      const r = this.result; this.result = null;
      if (t && t.uuid === id) this.endTurn(r);
    }
  }

  begin(said, uuid) { this.asked = 0; this.turn = { uuid, started: Date.now(), actions: 0, lastText: '', interrupted: false, said, sent: true, replies: new Map() }; return this.turn; }

  endTurn(m) {
    const t = this.turn;
    if (!t) return;
    // Answered before you had finished the sentence: wait for the end of it before saying anything.
    if (t.provisional && !t.interrupted && m) { t.committed.then(() => { if (this.turn === t) this.endTurn(m); }); return; }
    this.lastTurnAt = Date.now();
    // Background work ends with the task: the next request is about the app in front again.
    this.h.request('bg_target', { off: true }).catch(() => {});
    this.turn = null; this.result = null;
    if (!t.interrupted && m) {
      if (t.finish) t.lastText = t.finish;
      let reply = speakable(t.lastText || m.result || '');
      const secs = ((Date.now() - t.started) / 1000).toFixed(1);
      const failed = m.is_error || m.subtype !== 'success';
      if ((failed && LIMIT.test(`${m.result || ''} ${t.lastText || ''}`)) || (process.env.GLIDER_FAKE_LIMIT && !this.fallback && !this.faked)) {
        this.faked = true;
        if (this.useFallback(t.said, t.acted || t.didAct)) return;   // idle waiters resolve when the retried request ends
      }
      if (failed) {
        this.island({ phase: 'error', text: reply || 'Something went wrong.' });
        this.log(`⚠️  ${reply || m.subtype}  (${secs}s)`);
      } else if (/^[-–—.]?$/.test(reply.trim())) {
        this.island({ phase: this.queue.length ? 'thinking' : 'listening' });
        this.log(`   (not for me: ignored)`);
      } else {
        // Choice buttons, if Claude gave any: "Which one? [A | B]".
        let choices = [];
        // A "Sources:" list is for a page, not a small card or speech: drop it.
        const noSources = (x) => String(x || '').replace(/\n\s*(?:\*\*)?sources?:?(?:\*\*)?\s*\n[\s\S]*$/i, '').trim();
        reply = noSources(reply); t.lastText = noSources(t.lastText); if (m.result) m.result = noSources(m.result);
        const cm = reply.match(/\s*\[([^\[\]]*\|[^\[\]]*)\]\s*$/);
        if (cm) { choices = cm[1].split('|').map((c) => c.trim()).filter(Boolean).slice(0, 4); reply = reply.slice(0, cm.index).trim(); }
        else {
          const fm = String(t.lastText || m.result || '').match(/\s*\[([^\[\]]*\|[^\[\]]*)\]\s*$/);
          if (fm) choices = fm[1].split('|').map((c) => c.trim()).filter(Boolean).slice(0, 4);
        }
        this.island({ phase: 'done', text: reply });
        // An answer (a recommendation, an explanation, a comparison) is shown on the card in full, whatever the
        // pop-ups setting: you asked for it, so it shouldn't vanish in a 3-second peek.
        const full = String(t.lastText || m.result || '').replace(/\s*\[([^\[\]]*\|[^\[\]]*)\]\s*$/, '')
          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`#>]+/g, '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
        const asked = /\?\s*$|^(?:\([^)]*\) )?(?:what|which|who|whom|why|how|should|would|is|are|does|do|can you (?:recommend|suggest|tell|explain|compare)|recommend|suggest|compare|explain|tell me|best|kaun|kya|kaisa|kitna)\b/i.test(t.said.trim());
        // Doing a task ("can you open Chrome and refresh?") is not an answer to show on a card.
        const isAnswer = !t.didAct && !/\?\s*["”]?\s*$/.test(reply) && full && (asked || (t.actions === 0 && full.length > reply.length + 20) || full.includes('\n'));
        const pick = parsePick(t.lastText || m.result);
        if (pick) {
          // Spoken and shown on the island: just the verdict.
          reply = pick.headline.replace(/[.!]?$/, '.');
          this.island({ phase: 'done', text: reply });
          this.h.request('island', { pick, bubble: pick.headline, choices, question: false }).catch(() => {});
          this.log(`🗒  pick: ${pick.headline}\n${pick.items.map((x, i) => `            ${i + 1}. ${x.name} · ${x.why} · ${x.price}`).join('\n')}${pick.note ? `\n            (${pick.note})` : ''}${choices.length ? `\n            [${choices.join(' | ')}]` : ''}`);
        } else if (isAnswer) {
          this.h.request('island', { bubble: full.slice(0, 900), choices, question: false }).catch(() => {});
          this.log(`🗒  card: ${full.slice(0, 900).replace(/\n/g, '\n            ')}${choices.length ? `  [${choices.join(' | ')}]` : ''}`);
        }
        // A question gets its own card in an empty part of the screen (with answer buttons) and a soft sound;
        // Glider then waits longer for the answer.
        if (/\?\s*["”]?\s*$/.test(reply)) {
          this.asked = Date.now();
          this.h.request('island', { bubble: reply, choices, question: true }).catch(() => {});
          if (this.onQuestion) this.onQuestion(reply);
        }
        this.log(`✓  ${reply}  (${secs}s, ${t.actions} tool call${t.actions === 1 ? '' : 's'}${t.failures ? `, ${t.failures} failed` : ''})`);
        const spoken = (reply.match(/.+?(?:[.!?।](?=\s|$)|$)/) || [reply])[0].trim();
        if (this.speak && spoken) this.lastSpokeAt = Date.now();
        if (this.speak && spoken) this.h.request('speak', { text: spoken, lang: /\p{Script=Devanagari}/u.test(reply) ? 'hi-IN' : this.voiceLang }).catch(() => {});
      }
    }
    this.settle();
    this.flush();
  }

  /** Resolves once Claude has finished everything it was asked. */
  idle() {
    const quiet = () => !this.turn && !this.pending.length && !this.queue.length;
    if (quiet()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(() => { if (quiet()) resolve(); else this.idle().then(resolve); }));
  }

  /** The front window's contents, read while the user is still speaking (see ears.js). */
  setScreenPeek(text) { this.screenPeek = { text, at: Date.now() }; }

  /**
   * May the hands move? Waits while the request is provisional (you may still be finishing the sentence).
   * `epoch` is what an earlier call got: if it no longer matches, that work was stopped or replaced.
   */
  async gate(epoch, since) {
    if (epoch === undefined || epoch === null) epoch = this.epoch;
    const t = this.turn;
    if (t?.provisional && this.epoch === epoch) await t.committed;   // ears.js always commits, replaces or drops it
    return { go: this.epoch === epoch && !this.turn?.interrupted, epoch, cut: since !== undefined && this.cut(since) };
  }

  /**
   * You said something while a list of steps is running: should it stop there, so Claude hears you? At once for "no …",
   * "close it", "wait …"; after a moment for anything else ("and make it full screen" can wait for two clicks, not for
   * nine). Before, the whole list ran first, and a 45-second one ignored six requests in a row.
   */
  cut(since) {
    const q = this.queue[0];
    if (!q) return false;
    return this.queue.some((x) => URGENT.test(x.text.trim())) || Date.now() - Math.max(q.at, since) > 1500;
  }

  /**
   * The user said something. provisional: they paused but may go on. Claude starts thinking about it, and nothing is
   * touched until commit() (that was all) or say() with the whole sentence, which replaces it.
   */
  say(text, { provisional = false, note = '', auto = false } = {}) {
    const t = this.turn;
    if (t && !t.interrupted) {
      if (!provisional && STOP_WORDS.test(text.trim())) {
        this.abort();
        this.island({ phase: 'stopped', text: 'Stopped' });
        this.log('⏹  stopped (you said stop)');
        return;
      }
      // Nothing has been done yet and it is a moment ago: this is the rest of that sentence. Start over with all of it.
      if (t.provisional || (!t.acted && t.actions === 0 && Date.now() - t.started < 3000)) {
        const whole = t.provisional ? text : `${t.said} … ${text}`;
        this.interrupt();
        this.pending = [{ text: whole, note, provisional, auto }];
        this.log(`   ↻ ${t.provisional ? 'the whole sentence' : 'with the rest'}: “${whole}”`);
        return;
      }
      // Talking while Claude works never stops it: the words go straight into the running task as yours, and Claude
      // Code hands them over at its next step. ("and make it full screen", "no, the second one", "then open Gmail")
      if (this.lifecycle) {
        const uuid = randomUUID();
        this.queue.push({ uuid, text, at: Date.now() });
        this.log(`   ↪ update for the running task: “${text}”`);
        this.island({ phase: 'working', step: `Heard: ${text}` });
        this.onQueue?.();
        this.write({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text: `${text}\n\n[Said while you were working. The screen may have changed since the last [Screen].]${note ? `\n${note}` : ''}` }] } });
        return;
      }
    }
    this.pending.push({ text, note, provisional, auto });
    this.flush();
  }

  /** You had finished: the request that was sent early is the whole sentence, so the hands may move. */
  /** What was sent early turned out not to be a request, or was done another way: forget it. */
  dropProvisional() {
    this.pending = this.pending.filter((p) => !p.provisional);
    if (this.turn?.provisional) { this.interrupt(); this.island({ phase: 'listening' }); }
  }

  commit() { const t = this.turn; if (t?.provisional) { t.provisional = false; t.commit(); } const p = this.pending[0]; if (p) p.provisional = false; }

  /**
   * Wake-up warm-up: start Claude and send a tiny hidden request, so the prompt cache is hot and the
   * process is ready by the time you finish your first sentence (cold first request ~2.7 s → ~1 s).
   * Skipped when Claude answered within the last 4 minutes (the cache is still warm).
   */
  warm() {
    if (this.turn || this.warmProc || (this.proc && Date.now() - (this.lastTurnAt || 0) < 4 * 60e3)) return;
    this.start();
    if (!this.proc || !this.spawnSpec) return;
    // A separate, throwaway process with the exact same prompt and tools: it fills the shared prompt cache without
    // adding a fake exchange to your conversation. The real session is ready and untouched.
    const w = spawn('claude', this.spawnSpec.args, { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'ignore'], env: this.spawnSpec.env });
    this.warmProc = w;
    let buf = '';
    const end = () => { if (this.warmProc === w) this.warmProc = null; try { w.kill('SIGTERM'); } catch {} };
    w.stdout.on('data', (d) => { buf += d; if (buf.includes('"type":"result"')) end(); });
    w.on('exit', () => { if (this.warmProc === w) this.warmProc = null; });
    w.on('error', end);
    setTimeout(end, 15000);
    w.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Reply with only: ok' }] } }) + '\n');
  }

  /** Claude's usage ran out: carry on with the fallback model the user chose (glider fallback …). */
  useFallback(said, begun) {
    const cfg = loadSettings().fallback;
    if (!cfg || !cfg.provider || this.fallback) {
      const msg = this.fallback ? `The fallback model ${this.fallback.model} failed too.` : 'Your Claude usage limit is reached. Set a free fallback model with: glider fallback';
      this.island({ phase: 'error', text: msg }); this.log(`⚠️  ${msg}`);
      return false;
    }
    if (!fallbackEnv(cfg)) { this.log('⚠️  fallback is set to OpenRouter but no key is in the Keychain (see glider fallback)'); return false; }
    this.fallback = cfg; this.fallbackSince = Date.now();
    this.log(`⤵︎  Claude's usage limit is reached; continuing with ${cfg.provider}:${cfg.model} for now`);
    this.island({ phase: 'thinking', text: `Claude limit reached, using ${cfg.model}` });
    this.restartProc();
    this.pending.unshift({ text: String(said || ''), note: begun ? '[Another model began this and was cut off: some steps are already done. Look first, and do only what is missing.]' : '' });
    setTimeout(() => this.flush(), 50);
    return true;
  }
  restartProc() { const p = this.proc; this.proc = null; if (p) { try { p.stdin.end(); p.kill('SIGTERM'); } catch {} } }

  /** Something done without Claude (an instant command): told to Claude with the next request. */
  noteDone(what) { this.doneOutside.push(what); if (this.doneOutside.length > 8) this.doneOutside.shift(); }

  /** The front window as Claude would see it from look: the read taken while you spoke if it is under 1.5 s old and
   *  nothing has acted since, else a new one (30–100 ms; given up after 600 ms). Privacy-filtered. */
  async freshScreen() {
    if (this.screenPeek && Date.now() - this.screenPeek.at < 1500) return this.screenPeek.text;
    try {
      const r = await Promise.race([this.h.request('look', { max: SCREEN_MAX }), new Promise((res) => setTimeout(() => res(null), 600))]);
      if (!r || !r.tree) return '';
      const text = redact(String(r.tree));
      if (!r.page_missing) this.screenPeek = { text, at: Date.now() };
      return text;
    } catch { return ''; }
  }

  async windowList() {
    try {
      const w = await Promise.race([this.h.request('windows', { action: 'list' }), new Promise((r) => setTimeout(() => r(null), 250))]);
      if (!w || !w.text) return '';
      const lines = w.text.split('\n');
      return `[Windows]\n${redact(lines.slice(0, 10).join('\n'))}${lines.length > 10 ? `\n(+${lines.length - 10} more)` : ''}`;
    } catch { return ''; }
  }

  flush() {
    if (this.turn || !this.pending.length) return;
    const parts = this.pending; this.pending = [];
    const said = parts.map((p) => p.text).join(' … '), note = parts.map((p) => p.note).filter(Boolean).join('\n');
    this.start();
    if (!this.proc) return;
    // On the fallback model for 30 minutes: try Claude again.
    if (this.fallback && Date.now() - this.fallbackSince > 30 * 60e3) {
      this.log(`↩︎  trying Claude again after ${this.fallback.model}`);
      this.fallback = null; this.restartProc(); this.start();
      if (!this.proc) return;
    }
    const t = this.begin(said, randomUUID());
    t.sent = false;
    t.provisional = parts.some((p) => p.provisional);
    t.committed = new Promise((r) => { t.commit = r; });
    this.epoch++;
    const done = this.doneOutside.splice(0);
    // "this", "that", "here": what is under the user's pointer right now (they may be pointing at it).
    const pointing = /\b(this|that|these|those|here|yeh?|yahan|isko|isse)\b/i.test(said)
      ? Promise.race([this.h.request('pointer_info').catch(() => null), new Promise((r) => setTimeout(() => r(null), 200))]) : Promise.resolve(null);
    // Every request goes out with an up-to-date read of the front window, so Claude can act at once.
    Promise.all([this.windowList(), this.freshScreen(), pointing]).then(([windows, screen, ptr]) => {
      if (this.turn !== t || !this.proc) return;
      if (t.interrupted) { this.doneOutside.unshift(...done); this.turn = null; this.flush(); this.settle(); return; }
      t.sent = true;
      const under = ptr && !ptr.none && ptr.text ? `[Under their pointer: ${ptr.role} “${redact(ptr.text).slice(0, 120)}” in ${ptr.app} @${ptr.x},${ptr.y}. Only relevant if "this"/"that"/"here" means it.]` : '';
      const media = this.mediaPlaying ? '[A video or music is playing on the Mac. If this sounds like its dialogue or lyrics, it is not for you: reply "-".]' : '';
      const notes = [note, parts.some((p) => p.auto) ? '' : topics(said), under, media, done.length ? `[Done since your last reply by quick commands: ${done.join('; ')}]` : '', windows, screen && `[Screen]\n${screen}`].filter(Boolean).join('\n');
      this.prevSaid = { text: said, at: Date.now() };
      this.send(said, notes, t.uuid);
    });
  }

  send(said, notes, uuid) {
    this.log(`\n🗣  ${said}`);
    this.island({ phase: 'thinking', text: said, clear_steps: true });
    this.write({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text: said + (notes ? `\n\n${notes}` : '') }] } });
  }

  settle() { const w = this.idleWaiters; this.idleWaiters = []; for (const f of w) f(); }

  interrupt() {
    const t = this.turn;
    if (!this.proc || !t || t.interrupted) return;
    t.interrupted = true; this.epoch++;
    t.commit?.();          // let go of any hands waiting at the gate; the new epoch turns them away
    if (!t.sent) return;   // nothing reached Claude yet; flush() goes on with what is pending
    this.h.request('stop_speaking').catch(() => {});
    this.h.request('cancel_confirm').catch(() => {});
    this.write({ type: 'control_request', request_id: `int-${Date.now()}`, request: { subtype: 'interrupt' } });
    // If Claude Code never reports the interrupted turn, don't stay stuck.
    setTimeout(() => { if (this.turn === t) this.endTurn(null); }, 3000);
  }

  /** Take back something said while Claude was working, before Claude picked it up. */
  unqueue(i) {
    const [q] = this.queue.splice(i, 1);
    if (q) { this.write({ type: 'control_request', request_id: `c-${q.uuid}`, request: { subtype: 'cancel_async_message', message_uuid: q.uuid } }); this.onQueue?.(); }
    return q;
  }

  /** Stop everything: the current task and anything queued. */
  abort() {
    this.pending = [];
    for (const q of this.queue) this.write({ type: 'control_request', request_id: `c-${q.uuid}`, request: { subtype: 'cancel_async_message', message_uuid: q.uuid } });
    if (this.queue.length) { this.log(`   (dropped ${this.queue.length} queued request${this.queue.length === 1 ? '' : 's'})`); this.queue = []; this.onQueue?.(); }
    if (this.turn) this.turn.aborted = true;
    this.interrupt();
    this.h.request('stop_speaking').catch(() => {});
  }

  close() {
    this.closed = true;
    const p = this.proc;
    if (!p) return;
    try { p.stdin.end(); } catch {}
    setTimeout(() => { try { p.kill('SIGTERM'); } catch {} }, 300).unref();   // don't leave a Claude session behind
  }
}
const SCREEN_MAX = 220;   // elements of the front window sent with every request (a whole Amazon page is ~140)

module.exports = { Agent, speakable, STOP_WORDS, SCREEN_MAX };
