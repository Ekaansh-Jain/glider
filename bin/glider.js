#!/usr/bin/env node
'use strict';
const readline = require('readline');
const { spawn } = require('child_process');
const { connect } = require('../src/helper');
const { Instant, isCommand } = require('../src/instant');
const whisper = require('../src/whisper');

// The last 300 lines of output, for `glider logs`. The running session's lines are also mirrored to
// ~/.glider/last-session.log (owner-only, replaced at every start, at most 300 lines) so a crash or an
// accidental quit can still be diagnosed. Only Glider's own log lines: never screenshots or screen trees.
const LOG_RING = (global.__gliderLogs = []);
const rawLog = console.log;
const LOG_FILE = require('path').join(require('os').homedir(), '.glider', 'last-session.log');
let logFlush = null;
console.log = (...a) => {
  const t = new Date().toTimeString().slice(0, 8);
  for (const line of a.join(' ').split('\n')) if (line.trim()) LOG_RING.push(`${t} ${line}`);
  if (global.__gliderMain && !logFlush) logFlush = setTimeout(() => {
    logFlush = null;
    try { require('fs').writeFileSync(LOG_FILE, LOG_RING.join('\n') + '\n', { mode: 0o600 }); } catch {}
  }, 300);
  if (LOG_RING.length > 300) LOG_RING.splice(0, LOG_RING.length - 300);
  rawLog(...a);
};

process.on('uncaughtException', (e) => { console.log(`💥  ${e && e.stack || e}`); try { require('fs').writeFileSync(LOG_FILE, LOG_RING.join('\n') + '\n', { mode: 0o600 }); } catch {} process.exit(1); });
process.on('exit', (code) => { if (!global.__gliderMain) return; LOG_RING.push(`${new Date().toTimeString().slice(0, 8)} (Glider exited, code ${code})`); try { require('fs').writeFileSync(LOG_FILE, LOG_RING.join('\n') + '\n', { mode: 0o600 }); } catch {} });

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const bool = (name) => { const i = argv.indexOf(name); if (i < 0) return false; argv.splice(i, 1); return true; };

const opts = {
  model: flag('--model') || 'sonnet',   // haiku is faster but guesses intent worse and asks more
  allow: (flag('--allow') || '').split(/\s+/).filter(Boolean),
  speak: bool('--speak'),
  quiet: bool('--quiet'),
  takeover: !bool('--no-takeover'),
  lang: flag('--lang'),
  saveHistory: bool('--save-history'),
  always: bool('--always'),
  hotkey: flag('--hotkey') || 'cmd',
  yes: bool('--yes') || bool('-y'),
  instant: !bool('--no-instant'),
  guide: bool('--guide'),
  pointer: bool('--pointer'),
  stt: flag('--stt'),
  liveWords: !bool('--private-voice'),   // Apple shows words live; --private-voice keeps audio on the Mac only   // whisper | apple (default: whisper when installed)
};

const HELP = `glider: talk to Claude Code and watch it use your Mac

  glider                 voice mode: just talk (Esc Esc stops, click to take over)
  glider type            same, but you type instead of talking
  glider run "<task>"    do one task and exit
  glider setup           ask macOS for the permissions Glider needs
  glider doctor          show permission status
  glider mic             test the microphone and speech recognition (no Claude)
  glider mcp             run as an MCP server (claude mcp add glider -- glider mcp)
  glider install         start Glider at login so the hotkey always works
  glider uninstall       stop starting it at login
  glider forget          permanently delete any history Glider sessions saved
  glider start           start Glider again after quitting
  glider quit            close Glider completely; it starts again at login (or run: glider start)
  glider private add "<app or site>"   keep an app or site away from Claude (remove / list too)
  glider note add "<app>" "<note>"   something Glider should always remember (list / remove <n> / clear)
  glider projects add <folder>       let "fix this" / code tasks edit code there (list / remove / allow "Bash(npm test:*)")
  glider routines                    your saved routines ("remember this as standup") (remove <name>)
  glider words add "<name>"          a name it mishears, e.g. "Mr Who's The Boss" (list / remove / clear)
                         (or say "remember to sign my Gmail emails as …")
  glider say <words>     send a request to the running Glider as if you said it
  glider logs [-f]       what Glider did recently (kept in its memory only, never on disk)
  glider privacy         show what Claude would see in the app in front (sends nothing)
  glider whisper-setup   install local Whisper speech-to-text (voice stays on your Mac,
                         much better Hindi/Hinglish; ~550 MB download)

  --model <name>         Claude model (default sonnet; haiku is faster, opus smarter)
  --allow "<tools>"      extra Claude Code tools to allow, e.g. "Edit Bash(npm test:*)"
  --speak                read replies aloud (on by default in voice mode)
  --speak / --quiet      read replies aloud this run, or not (default: off; glider speak on|off to change it)
  glider duck on|off     lower videos and music while Glider listens (default on)
  glider popups on|off   whether answers slide out of the notch when a task finishes (problems always show)
  --lang hi              listen in Hindi (also understands Hinglish); default: en
                         --lang en,hi listens for both at once (experimental)
  --stt hinglish         Hindi + English speech written in Roman letters (local Hinglish model)
  --stt whisper|apple    speech recognizer (default: Apple; whisper keeps your voice on the Mac,
                         after glider whisper-setup)
  --private-voice        with Whisper, don't show live words (Apple's live recognizer may send audio
                         to Apple when Dictation is off); your voice then never leaves the Mac
  --no-instant           send everything to Claude (no instant local commands)
  --guide                guide mode: Claude points and explains each step, never clicks or types
                         (or just say "show me how to …" in normal mode)
  --pointer              use the real mouse pointer for every click (default: buttons and links
                         are pressed directly, so your pointer stays where it is)
  --no-takeover          keep going when you click
  --always               keep the mic on (default: sleep; double-tap the hotkey to wake)
  --hotkey cmd           key to double-tap: cmd (either ⌘, default), right-cmd, left-cmd, right-option, left-option,
                         right-ctrl, right-shift, left-shift…
  --save-history         let Claude Code save these sessions (off by default: nothing
                         you or your screen said is kept; delete later with glider forget)`;

const PLIST = require('path').join(require('os').homedir(), 'Library/LaunchAgents/dev.glider.voice.plist');

function install(on) {
  const fs = require('fs');
  const { execFileSync } = require('child_process');
  try { execFileSync('launchctl', ['unload', PLIST], { stdio: 'ignore' }); } catch {}
  if (!on) { fs.rmSync(PLIST, { force: true }); console.log('Glider will no longer start at login.'); return; }
  const args = [process.execPath, require('path').join(__dirname, 'glider.js'), ...(opts.model ? ['--model', opts.model] : []), ...(opts.lang ? ['--lang', opts.lang] : []), '--hotkey', opts.hotkey];
  const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  fs.mkdirSync(require('path').dirname(PLIST), { recursive: true });
  fs.writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.glider.voice</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${esc(a)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${esc(process.env.PATH || '/usr/bin:/bin')}</string></dict>
  <key>WorkingDirectory</key><string>${esc(require('os').homedir())}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict></plist>
`);
  execFileSync('launchctl', ['load', PLIST]);
  console.log('Glider now runs in the background and starts at login. Double-tap ⌘ (either side, or your --hotkey) to talk. Undo: glider uninstall');
}

/**
 * After a quit: make sure nothing of Glider is left running or lying around. Only Glider's own processes are
 * touched (the helper app, its whisper-server, Claude sessions started with Glider's tool config, Glider's tool
 * process), never other Claude or Node work. Then stale sockets and temp files are removed.
 */
function sweepLeftovers() {
  const fs = require('fs'), path = require('path'), os = require('os');
  const dir = path.join(os.homedir(), '.glider');
  const me = process.pid;
  const gliderJs = path.join(__dirname, 'glider.js');
  let killed = 0;
  try {
    const ps = require('child_process').execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
    for (const line of ps.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.*)$/); if (!m) continue;
      const pid = +m[1], cmd = m[2];
      if (pid === me) continue;
      const ours = cmd.includes('/Glider.app/Contents/MacOS/Glider')
        || (cmd.includes('whisper-server') && cmd.includes(path.join(dir, 'whisper.sock')))
        || (/\bclaude\b/.test(cmd) && /glider-mcp-\d+\.json/.test(cmd))
        || cmd.includes(gliderJs);   // any other Glider process from this install (voice, mcp, typed sessions)
      if (ours) { try { process.kill(pid, 'SIGTERM'); killed++; } catch {} }
    }
  } catch {}
  // Sockets, recordings left by a crash, and Claude's tool config files.
  try { for (const f of fs.readdirSync(dir)) if (/^(agent-\d+\.sock|glider\.sock|whisper\.sock)$/.test(f)) fs.rmSync(path.join(dir, f), { force: true }); } catch {}
  try { for (const f of fs.readdirSync(path.join(dir, 'tmp'))) fs.rmSync(path.join(dir, 'tmp', f), { force: true, recursive: true }); } catch {}
  try { for (const f of fs.readdirSync(os.tmpdir())) if (/^glider-mcp-\d+\.json$/.test(f)) fs.rmSync(path.join(os.tmpdir(), f), { force: true }); } catch {}
  return killed;
}

async function forget() {
  const history = require('../src/history');
  const { ids, found } = history.files();
  if (!found.length) {
    history.forget();
    console.log('Nothing to delete: Glider has no saved sessions.');
    return;
  }
  const mb = (found.reduce((n, f) => n + history.size(f), 0) / 1e6).toFixed(1);
  console.log(`${ids.length} saved Glider session(s), ${found.length} file(s), ${mb} MB. They can contain text and screenshots from your screen.`);
  if (!opts.yes) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const a = await new Promise((r) => rl.question('Delete them permanently? This cannot be undone. [y/N] ', r));
    rl.close();
    if (!/^y(es)?$/i.test(a.trim())) { console.log('Kept.'); return; }
  }
  const r = history.forget();
  console.log(`Deleted ${r.files} file(s) from ${r.sessions} session(s).`);
}

/** Your own private apps/sites on top of the built-in list (chats, mail, banking, password managers). */
function privateList(action = 'list', item = '') {
  const fs = require('fs');
  const file = require('path').join(require('os').homedir(), '.glider', 'private.json');
  let cfg = { apps: [], sites: [], allow: [] };
  try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch {}
  const x = item.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
  const kind = /\.[a-z]{2,}(\/|$)/.test(x) ? 'sites' : 'apps';
  if ((action === 'add' || action === 'remove') && !x) { console.log('Usage: glider private add|remove "<app or site>"'); return; }
  if (action === 'add') { cfg.allow = cfg.allow.filter((a) => a !== x); if (!cfg[kind].includes(x)) cfg[kind].push(x); }
  if (action === 'remove') { cfg[kind] = cfg[kind].filter((a) => a !== x); if (!cfg.allow.includes(x)) cfg.allow.push(x); }
  if (action === 'add' || action === 'remove') {
    fs.mkdirSync(require('path').dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    console.log(action === 'add' ? `🔒 ${x} is now private: Glider will not read or picture it.` : `🔓 ${x} is no longer private for Glider.`);
  }
  console.log('Built in: WhatsApp, Telegram, Signal, Messages, Mail, Outlook, Discord, Notes, Photos, password managers;');
  console.log('          web chats and mail (WhatsApp Web, Gmail, Outlook…), banking and payment sites, account pages.');
  console.log(`Your additions: ${[...cfg.apps, ...cfg.sites].join(', ') || 'none'}   Allowed anyway: ${cfg.allow.join(', ') || 'none'}`);
}

/** Print the running Glider's recent output (held in its memory only). */
async function showLogs(follow) {
  const net = require('net'), fs = require('fs'), path = require('path');
  const dir = path.join(require('os').homedir(), '.glider');
  const socks = fs.readdirSync(dir).filter((f) => /^agent-\d+\.sock$/.test(f)).map((f) => path.join(dir, f));
  if (!socks.length) {
    let last = ''; try { last = fs.readFileSync(path.join(dir, 'last-session.log'), 'utf8'); } catch {}
    if (!last) return console.log('Glider is not running (start it with: glider, or double-tap ⌘ if installed).');
    rawLog('Glider is not running. Its last session:\n');
    return rawLog(last.trimEnd());
  }
  const ask = () => new Promise((resolve) => {
    const c = net.createConnection(socks[socks.length - 1]); let buf = '';
    c.setEncoding('utf8'); c.on('connect', () => c.write('{"logs":true}\n'));
    c.on('data', (d) => { buf += d; if (buf.includes('\n')) { try { resolve(JSON.parse(buf).lines || []); } catch { resolve([]); } c.destroy(); } });
    c.on('error', () => resolve([]));
  });
  let seen = 0;
  do {
    const lines = await ask();
    const fresh = seen && lines.length >= 300 ? lines.slice(-5) : lines.slice(seen);
    for (const l of fresh) rawLog(l);
    seen = lines.length;
    if (follow) await new Promise((r) => setTimeout(r, 1000));
  } while (follow);
}

/** Shows every modifier tap Glider sees, live, so you can check the hotkey works on your keyboard. */
async function hotkeyTest() {
  const h = await connect();
  const s = await h.request('status');
  console.log(`Key listener: ${s.input_watch ? 'running' : 'NOT running (grant Accessibility to Glider)'}   Input Monitoring: ${s.input_monitoring}`);
  if (s.input_monitoring !== 'granted') console.log('  If taps below never show up: System Settings → Privacy & Security → Input Monitoring → turn on Glider.');
  await h.request('set_hotkey', { keycodes: [54, 55], debug: true });
  const NAMES = { 54: 'Right ⌘', 55: 'Left ⌘', 58: 'Left ⌥', 61: 'Right ⌥', 59: 'Left ⌃', 62: 'Right ⌃', 56: 'Left ⇧', 60: 'Right ⇧', 63: 'fn' };
  h.on('key_debug', (e) => console.log(`   saw ${NAMES[e.keycode] || 'key ' + e.keycode} ${e.flags & 0x100000 || e.flags & 0x80000 || e.flags & 0x40000 || e.flags & 0x20000 ? 'down' : 'up'}`));
  h.on('hotkey', (e) => console.log(`✅ ${e.taps === 2 ? 'double-tap ⌘ detected: this wakes Glider' : 'triple-tap ⌘ detected (counts as a double-tap)'}`));
  console.log('Tap ⌘ twice now (15 seconds)…');
  await new Promise((r) => setTimeout(r, 15000));
  await h.request('set_hotkey', { debug: false });
  h.close();
}

function routinesCmd([action, ...rest]) {
  const { routines } = require('../src/features');
  if (action === 'remove' && rest.length) console.log(routines.remove(rest.join(' ').toLowerCase()) ? 'Removed.' : 'No routine with that name.');
  const all = routines.load(), names = Object.keys(all);
  console.log(names.length ? names.map((n) => `• ${n}: ${all[n].steps.map((s) => s.do + (s.text ? ` "${String(s.text).slice(0, 30)}"` : s.combo ? ` ${s.combo}` : s.name ? ` ${s.name}` : s.layout ? ` ${s.layout}` : '')).join(' → ')}`).join('\n')
    : 'No routines yet. Do a task with Glider, then say "remember this as <name>". Saying the name later replays it instantly.');
}

function projectsCmd([action, ...rest]) {
  const { projects } = require('../src/features');
  const arg = rest.join(' ');
  try {
    if (action === 'add' && arg) console.log(`Added ${projects.add(arg)}. Glider may now start coding tasks there (read and edit files only).`);
    else if (action === 'remove' && arg) { projects.remove(arg); console.log('Removed.'); }
    else if (action === 'allow' && arg) { projects.allow(arg); console.log(`Coding tasks may now also use: ${arg}`); }
  } catch (e) { console.log(e.message); }
  const cfg = projects.load();
  console.log(cfg.folders.length ? `Project folders:\n${cfg.folders.map((f) => `  ${f}`).join('\n')}${cfg.allow.length ? `\nExtra tools allowed: ${cfg.allow.join(', ')}` : ''}`
    : 'No project folders. Add one so "fix this" can edit code there: glider projects add ~/code/myapp');
}

function wordsCmd(argv) {
  const words = require('../src/words');
  const [action, ...rest] = argv, a = rest.join(' ');
  if (action === 'add' && a) console.log(`📝 Learned: ${words.add(a)}`);
  else if (action === 'remove' && a) console.log(words.remove(a) ? 'Removed.' : 'Not in the list.');
  else if (action === 'clear') { words.clear(); console.log('All words deleted.'); return; }
  const list = words.load();
  console.log(list.length ? `Words Glider listens for: ${list.join(', ')}` : 'No words yet. Add a name it mishears: glider words add "Mr Who\'s The Boss"\n(It also learns one when you say "no, I meant …".)');
}

function noteCmd(args) {
  const notes = require('../src/notes');
  const [action = 'list', a, b] = args;
  if (action === 'add') { if (!a) return console.log('Usage: glider note add "<app>" "<note>"  (or: glider note add "<note>" for any app)'); const it = b ? notes.add(a, b) : notes.add('any app', a); console.log(`📝 Saved for ${it.app}: ${it.note}`); }
  else if (action === 'remove') { const g = notes.remove(Number(a)); console.log(g ? `Removed: ${g.app}: ${g.note}` : 'No such note.'); }
  else if (action === 'clear') { notes.clear(); console.log('All notes deleted.'); return; }
  const list = notes.load();
  console.log(list.length ? list.map((x, i) => `${i + 1}. ${x.app}: ${x.note}`).join('\n') : 'No notes. Glider only saves a note when you say "remember …" or run glider note add.');
}

/** Show exactly what Claude would get from the front app right now (nothing is sent anywhere). */
async function privacyTest() {
  const { redact } = require('../src/mcp');
  const h = await connect();
  console.log('Switch to the app you want to check; reading it in 3 seconds…');
  await new Promise((r) => setTimeout(r, 3000));
  const r = await h.request('look', {});
  const text = redact(r.tree || r.error || '');
  console.log('\n──── what Claude would see ────\n' + text + '\n───────────────────────────────');
  const masked = (text.match(/\[[^\]]*hidden\]/g) || []).length;
  console.log(`🔒 ${(r.hidden || 0)} private item(s) withheld, ${masked} value(s) masked. Screenshots also leave out private windows and black out secret fields.`);
  h.close();
}

/** Install whisper.cpp (Homebrew) and download the model into ~/.glider/models. */
async function whisperSetup() {
  const fs = require('fs');
  const { spawnSync } = require('child_process');
  const st = whisper.status();
  if (!st.binary) {
    console.log('Installing whisper-cpp with Homebrew…');
    if (spawnSync('brew', ['install', 'whisper-cpp'], { stdio: 'inherit' }).status !== 0) { console.error('brew install whisper-cpp failed (is Homebrew installed?)'); process.exit(1); }
  }
  if (!st.model) {
    fs.mkdirSync(whisper.MODELS, { recursive: true });
    const dest = whisper.modelPath();
    console.log(`Downloading the ${whisper.DEFAULT_MODEL} model (~550 MB) to ${dest}…`);
    if (spawnSync('curl', ['-L', '--fail', '-#', '-o', dest + '.part', whisper.MODEL_URL(whisper.DEFAULT_MODEL)], { stdio: 'inherit' }).status !== 0) {
      fs.rmSync(dest + '.part', { force: true }); console.error('Download failed.'); process.exit(1);
    }
    fs.renameSync(dest + '.part', dest);
  }
  console.log('✅ Local Whisper is ready. Use it with: glider --stt whisper');
}

/** Languages to recognize, as Apple locale codes. */
function languages() {
  let region = 'US';
  try { region = require('child_process').execFileSync('/usr/bin/defaults', ['read', '-g', 'AppleLocale']).toString().trim().split(/[_-]/)[1] || 'US'; } catch {}
  // en-US recognizes Indian English better than en-IN in our tests; Hindi needs hi-IN.
  const en = region === 'GB' ? 'en-GB' : 'en-US';
  const want = opts.lang ? opts.lang.split(/[,\s]+/) : ['en'];
  return want.map((l) => (l === 'en' ? en : l === 'hi' ? 'hi-IN' : l));
}

/** One-word utterances that are real answers; other single words are usually background noise. */
const ONE_WORD_OK = /^(yes|yeah|yep|no|nope|stop|cancel|ok|okay|sure|continue|done|thanks|haan|han|nahi|nahin|ruko|bas|हां|हाँ|नहीं|रुको|बस|ठीक)[.?!,]*$/i;

/** Sounds that are not instructions. */
const FILLER = /^(um+|uh+|hmm+|mm+|ah+|so|so like|like|okay so|and|yeah so|haan|achha|hm+|अच्छा|हां|हम्म)[.?!,]*$/i;

async function needPermissions(h) {
  let s = await h.request('status');
  // A helper that has only just launched can report Accessibility as off for a moment.
  for (let i = 0; i < 4 && s.accessibility !== 'granted'; i++) { await new Promise((r) => setTimeout(r, 750)); s = await h.request('status'); }
  const missing = [];
  if (s.accessibility !== 'granted') missing.push('Accessibility');
  if (s.screen_recording !== 'granted') console.error('note: Screen Recording is off, so Claude can only read apps through accessibility (no screenshots).');
  return { s, missing };
}

async function doctor() {
  const h = await connect();
  const s = await h.request('status');
  const mark = (v) => (v === 'granted' || v === true ? '✅' : '❌');
  console.log(`Glider helper ${s.version}
  ${mark(s.accessibility)} Accessibility       (see + click + type)
  ${mark(s.screen_recording)} Screen Recording    (screenshots, optional)
  ${mark(s.microphone)} Microphone          (voice mode)
  ${mark(s.speech)} Speech Recognition  (voice mode, on-device)
  ${mark(s.input_watch)} Esc-Esc / takeover watcher`);
  h.close();
  return s;
}

const meter = (rms) => '▁▂▃▄▅▆▇█'[Math.min(7, Math.floor(Math.sqrt(rms) * 16))];

function watchListening(h, { quiet = false } = {}) {
  let levels = '';
  h.on('level', (e) => {
    if (quiet) return;
    levels = (levels + meter(e.rms)).slice(-30);
    process.stdout.write(`\r🎙  mic ${levels}   `);
  });
  h.on('partial', (e) => process.stdout.write(`\r👂 ${e.text.slice(-70).padEnd(70)}`));
  h.on('listen_error', (e) => { if (!/ 201:|switching to Apple/.test(e.message)) console.log(`\n⚠️  speech recognition: ${e.message}`); });
}

async function mic() {
  const h = await connect();
  const s = await h.request('status');
  if (s.microphone !== 'granted' || s.speech !== 'granted') { console.log('Microphone or Speech Recognition not granted. Run: glider setup'); process.exit(1); }
  watchListening(h);
  h.on('utterance', (e) => console.log(`\n✅ heard (${e.lang}): "${e.text}"`));
  h.on('utterance', () => {});
  const r = await h.request('listen', { on: true, endpoint: 1.0, languages: languages() });
  console.log(`mic: ${r.mic} | languages: ${r.languages.join(', ')} | available: ${r.available.join(', ')} | on-device: ${r.on_device}`);
  console.log('Say something. The bars should move when you talk. Ctrl+C to stop.');
  process.on('SIGINT', async () => { await h.request('listen', { on: false }).catch(() => {}); process.exit(0); });
}

async function setup() {
  const h = await connect();
  console.log('macOS will ask for permissions for "Glider". Approve them in System Settings → Privacy & Security.');
  console.log('(Accessibility and Screen Recording need the toggle turned on for Glider; then run `glider quit` and `glider doctor`.)');
  await h.request('request_permissions', {}, 120000).catch(() => {});
  h.close();
  await doctor();
}

async function session({ voice, task }) {
  const { Agent } = require('../src/agent');
  const h = await connect();
  const { s, missing } = await needPermissions(h);
  if (missing.length) {
    console.error(`Glider needs ${missing.join(' + ')} permission. Run: glider setup`);
    process.exit(1);
  }
  const { model, allow, takeover } = opts;
  // Replies are shown on screen; reading them aloud is opt-in (glider speak on, or --speak for one run).
  const settings = (() => { try { return JSON.parse(require('fs').readFileSync(require('path').join(require('os').homedir(), '.glider', 'settings.json'), 'utf8')); } catch { return {}; } })();
  const speak = opts.quiet ? false : (opts.speak || settings.speak === true);
  h.request('island', { done_peek: settings.popups !== false, speed: settings.speed || 'balanced' }).catch(() => {});   // glider popups on|off
  const settingsAll = () => { try { return JSON.parse(require('fs').readFileSync(require('path').join(require('os').homedir(), '.glider', 'settings.json'), 'utf8')); } catch { return {}; } };
  global.__gliderMain = true;

  // ---- Lower videos and music while Glider listens (like phone assistants), so it doesn't take the video's
  // dialogue as your commands. The original volume is noted in ~/.glider/duck.json until it is restored, so a
  // crash or quit never leaves your Mac quiet. Turn off with: glider duck off
  const DUCK_FILE = require('path').join(require('os').homedir(), '.glider', 'duck.json');
  const duck = {
    on: false,
    async start() {
      if (settingsAll().duck === false || this.on) return;
      // Only when the Mac is audibly playing something (measured from its actual sound, not from an app merely
      // holding the speakers open, which used to lower the volume with nothing playing).
      const sys = await h.request('sysaudio', { action: 'state', seconds: 1.5 }).catch(() => null);
      if (!sys || !sys.running || !(sys.level > 0.02)) return;
      const st = await h.request('audio', { action: 'state' }).catch(() => null);
      if (!st || typeof st.volume !== 'number' || st.volume < 0.06) return;
      const to = Math.max(0.03, st.volume * 0.2);
      this.on = true; agent.mediaPlaying = true;
      try { const W = require('../src/whisper'); if (W.status().binary && W.status().model) W.start(); } catch {}
      h.request('island', { media: true }).catch(() => {});
      try { require('fs').writeFileSync(DUCK_FILE, JSON.stringify({ orig: st.volume, to }), { mode: 0o600 }); } catch {}
      await h.request('audio', { action: 'set', volume: to, ramp: 0.25 }).catch(() => {});
      console.log(`   🔉 audio was playing: lowered it while I listen (${Math.round(st.volume * 100)}% → ${Math.round(to * 100)}%)`);
    },
    async stop() {
      let saved = null; try { saved = JSON.parse(require('fs').readFileSync(DUCK_FILE, 'utf8')); } catch {}
      this.on = false; agent.mediaPlaying = false;
      h.request('island', { media: false }).catch(() => {});
      if (!saved) return;
      try { require('fs').unlinkSync(DUCK_FILE); } catch {}
      const st = await h.request('audio', { action: 'state' }).catch(() => null);
      // If you changed the volume yourself meanwhile, leave it where you put it.
      if (st && typeof st.volume === 'number' && Math.abs(st.volume - saved.to) > 0.04) return;
      await h.request('audio', { action: 'set', volume: saved.orig, ramp: 0.5 }).catch(() => {});
      console.log('   🔊 volume restored');
    },
  };
  setImmediate(() => duck.stop());   // a previous run that ended while lowered
   // this process is the running Glider: mirror its log (see top of file)
  // Remember what Glider last said out loud, so its own voice coming back through the mic (speakers, room echo)
  // is never taken as your next request (airglide / localdive: drop transcripts that overlap what was spoken).
  let lastSpoken = null;
  { const req = h.request.bind(h); h.request = (m, p, ...r) => { if (m === 'speak' && p && p.text) lastSpoken = { text: String(p.text), at: Date.now() }; return req(m, p, ...r); }; }
  const isOwnVoice = (text) => {
    if (!lastSpoken) return false;
    const SMALL = new Set(['the', 'and', 'is', 'on', 'in', 'to', 'it', 'of', 'a', 'an', 'at', 'for', 'now', 'its', 'done']);
    const words = (s) => require('../src/instant').normalize(s).split(' ').filter((w) => w.length > 1 && !SMALL.has(w));
    const spoken = words(lastSpoken.text), said = words(text);
    // While it talks and a few seconds after (longer replies take longer to say).
    if (!said.length || Date.now() - lastSpoken.at > 3000 + spoken.length * 450) return false;
    if (require('../src/agent').STOP_WORDS.test(String(text).trim())) return false;   // "stop" always gets through
    const hits = said.filter((w) => spoken.includes(w)).length;
    return said.length >= 1 && hits / said.length >= 0.85;   // nearly every meaningful word must be one it just said
  };
  const agent = new Agent({ helper: h, model, allow, speak, voiceLang: languages()[0], saveHistory: opts.saveHistory, guide: opts.guide, pointer: opts.pointer });
  await h.request('island', { driver: true, resting: 'hidden' });   // starts asleep; waking (listen on) makes it 'listening'
  // Short, exact commands ("scroll down", "next tab", "open Safari") run locally with no model call.
  const instant = opts.instant === false ? null : new Instant(h, require('../src/mcp').runStep);

  // Watches ("tell me when…") and background coding tasks ("fix this") live in this long-running process.
  const { Watches, Workers } = require('../src/features');
  const announce = (text) => {
    console.log(`🔔 ${text}`);
    h.request('chime', { name: 'Glass' }).catch(() => {});
    h.request('island', { phase: 'done', text: `🔔 ${text}` }).catch(() => {});
    if (speak) h.request('speak', { text, lang: languages()[0] }).catch(() => {});
  };
  const tellClaude = (text) => { if (!agent.busy) agent.say(text); else agent.idle().then(() => tellClaude(text)); };
  const watches = new Watches({ helper: h, say: announce, log: console.log, onFire: (w, detail) => {
    console.log(`👁  standing order #${w.id} fired: ${w.what} (${detail})`);
    if (!w.repeat) finished(`w${w.id}`, { id: `w${w.id}`, kind: 'watch', title: `${w.what[0].toUpperCase()}${w.what.slice(1)}`, state: 'done' });
    else pushTasks();
    // You asked to be told: a card you can't miss (even with pop-ups off), the chime, and speech if it's on.
    if (!w.then) { h.request('island', { bubble: `👁 ${w.what[0].toUpperCase()}${w.what.slice(1)}.`, question: false }).catch(() => {}); announce(`Heads up: ${w.what}.`); agent.noteDone(`standing order fired: ${w.what} (${w.app}): ${detail}`); return; }
    // The "then" part: Claude does it now, in the background, because you are busy with something else.
    h.request('chime', { name: 'Glass' }).catch(() => {});
    h.request('island', { phase: 'working', text: `👁 ${w.what}: ${w.then}` }).catch(() => {});
    tellClaude(`(Standing order #${w.id} fired. The user said earlier: "${w.said}". It happened: ${detail} in ${w.app}. Now do what they asked: ${w.then}. ` +
      `The user is busy with something else: use act with background:true and app:"${w.app}" so their screen is not taken over (look reads that app). ` +
      'Anything that sends, posts, buys, books or deletes: use confirm first, unless the order itself said to do it without asking. Then say in one short sentence what you did.)');
  } });
  global.__gliderOrders = watches;
  const workers = new Workers({ log: console.log, onDone: (j) => {
    const where = require('path').basename(j.folder);
    finished(`c${j.id}`, { id: `c${j.id}`, kind: j.mode, title: titleOf(j.task), state: j.ok ? 'done' : 'failed' });
    if (j.cancelled) return;
    if (j.mode !== 'edit') {
      // Answers, reviews and connector results are for reading: show them in the bubble, typed out.
      h.request('island', { bubble: String(j.result || 'No answer.').slice(0, 600), question: false }).catch(() => {});
      h.request('chime', { name: 'Glass' }).catch(() => {});
      agent.noteDone(`background ${j.mode} task finished; it showed the user: ${String(j.result).slice(0, 800)}`);
      if (speak) h.request('speak', { text: String(j.result).split(/(?<=[.!?])\s/)[0], lang: languages()[0] }).catch(() => {});
      return;
    }
    tellClaude(`(Background coding task #${j.id} in ${where} ${j.ok ? 'finished' : 'FAILED'} after ${j.secs}s. Its report: "${String(j.result).slice(0, 1500)}". ` +
      'Tell the user in one short sentence. If it was a fix for something on screen, reload that page or app and look to check it worked.)');
  } });
  // The island's "In the background" list: running tasks and watches, plus finished ones for a little while.
  const recent = new Map();
  const titleOf = (task) => String(task).replace(/\s+/g, ' ').slice(0, 70);
  const pushTasks = () => {
    const list = [
      ...agent.queue.map((q, i) => ({ id: `q${i}`, kind: 'queue', title: `Heard: ${titleOf(q)}`, state: 'running' })),
      ...[...workers.running.values()].map((j) => ({ id: `c${j.id}`, kind: j.mode, title: titleOf(j.task), state: 'running' })),
      ...[...watches.list.values()].map((w) => ({ id: `w${w.id}`, kind: 'watch', title: `Watching for ${w.what}`, state: 'running' })),
      ...recent.values(),
    ];
    h.request('island', { tasks: list }).catch(() => {});
  };
  agent.onQueue = () => pushTasks();
  // A question for you: a soft sound so you notice it even with pop-ups and speech off, and more time to answer.
  agent.onQuestion = () => {
    h.request('chime', { name: 'Glass' }).catch(() => {});
    if (typeof global.__gliderAwaitAnswer === 'function') global.__gliderAwaitAnswer();
  };
  const finished = (id, item) => { recent.set(id, item); pushTasks(); setTimeout(() => { recent.delete(id); pushTasks(); }, 20000); };
  // Smooth, continuous scrolling ("keep scrolling slowly until I say stop"): one small pixel step every 30 ms
  // until you speak, press Esc or click. "Slower" / "faster" while it runs change the speed without Claude.
  const SPEEDS = { slow: 2, normal: 5, fast: 12 };
  const autoscroll = {
    timer: null, dir: 1, px: 5,
    start({ dir = 1, speed = 'normal' } = {}) {
      this.stop(true);
      this.dir = dir < 0 ? -1 : 1; this.px = SPEEDS[speed] || 5;
      this.timer = setInterval(() => h.request('scroll', { dx: 0, dy: this.dir * this.px }).catch(() => this.stop()), 30);
      console.log(`   ↕︎ scrolling ${speed} until you speak or press Esc`);
      return { ok: true };
    },
    stop(quiet) { if (!this.timer) return false; clearInterval(this.timer); this.timer = null; if (!quiet) console.log('   ↕︎ scrolling stopped'); return true; },
  };
  global.__gliderCalls = {
    autoscroll: (a) => autoscroll.start(a),
    updates: () => agent.takeUpdates(),
    watch: async (a) => {
      const r = await watches.add({ ...a, said: a.said || agent.prevSaid?.text || '' }); pushTasks();
      const w = watches.list.get(r.id);
      if (w) console.log(`👁  standing order #${w.id}: ${w.until}${w.needles.length ? ` “${w.needles.join(' | ')}”` : ''}${w.below !== undefined ? ` < ${w.below}` : ''}${w.above !== undefined ? ` > ${w.above}` : ''} in ${w.app}${w.pin ? ' (pinned)' : ''}${w.then ? ` → ${w.then}` : ''}`);
      else if (r.already_true) console.log('👁  not set: it is already true');
      return r;
    },
    unwatch: (a) => { const r = watches.cancel(a.id); pushTasks(); return r; },
    watches: () => ({ orders: watches.status() }),
    // "glider say <words>": the same as saying it (for typing a request, scripts and tests).
    say: (a) => { const t = String(a.text || '').trim(); if (!t) throw new Error('nothing to say'); console.log(`⌨️  "${t}"`); send(t); return { ok: true }; },
    code_task: (a) => { const r = workers.start(a); pushTasks(); return r; },
  };
  // Cancel buttons in the island.
  // Settings sheet and question card.
  const SETTINGS_FILE = require('path').join(require('os').homedir(), '.glider', 'settings.json');
  const pushSettings = () => {
    const s = settingsAll();
    h.request('island', { speed: s.speed || 'balanced', settings: {
      speak: agent.speak === true, popups: s.popups !== false, duck: s.duck !== false, speed: s.speed || 'balanced',
      fallback: s.fallback ? `${s.fallback.provider}: ${s.fallback.model}` : '', hotkey: global.__gliderKeyName || '', languages: languages().join(', '), model: String(model || ''),
    } }).catch(() => {});
  };
  const saveSetting = (k, v) => {
    const s = settingsAll(); s[k] = v;
    try { require('fs').mkdirSync(require('path').dirname(SETTINGS_FILE), { recursive: true }); require('fs').writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2), { mode: 0o600 }); } catch {}
  };
  h.on('ui', (e) => {
    if (e.action === 'answer' && e.text) {
      console.log(`🗣  ${e.text}  (clicked)`);
      if (global.__gliderAwaitAnswer) global.__gliderAwaitAnswer();
      send(String(e.text));
      return;
    }
    if (e.action === 'settings_opened') return pushSettings();
    if (e.action === 'setting') {
      const { key, value } = e;
      if (key === 'quit') { console.log('👋  Quit from settings.'); return cleanup(); }
      if (key === 'restart') { console.log('↻  Restarting from settings.'); require('child_process').spawn('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/dev.glider.voice`], { detached: true, stdio: 'ignore' }).unref(); return; }
      if (!['speak', 'popups', 'duck', 'speed'].includes(key)) return;
      saveSetting(key, value);
      if (key === 'speak') agent.speak = !!value;
      if (key === 'popups') h.request('island', { done_peek: !!value }).catch(() => {});
      if (key === 'duck' && !value) duck.stop();
      console.log(`⚙️  ${key} → ${value}`);
      pushSettings();
      return;
    }
    if (e.action !== 'cancel_task' || !e.id) return;
    if (e.id.startsWith('q')) { const [q] = agent.queue.splice(Number(e.id.slice(1)), 1); if (q) console.log(`   ⏳ removed from the queue: “${q}”`); }
    else if (e.id.startsWith('w')) { watches.cancel(e.id.slice(1)); console.log(`👁  watch ${e.id} cancelled from the island`); }
    else if (e.id.startsWith('c') && workers.cancel(e.id.slice(1))) console.log(`🛠  task ${e.id} cancelled from the island`);
    pushTasks();
  });
  process.on('exit', () => workers.stopAll());
  // Was this "utterance" really the Mac's own sound? Compare with the last ~20 s of what the Mac played.
  const isEcho = async (text) => {
    // Only when the Mac was audibly playing something while you spoke; otherwise nothing to compare.
    const sys = await h.request('sysaudio', { action: 'state', seconds: 8 }).catch(() => null);
    if (!sys || !sys.running || !(sys.level > 0.02)) return false;
    const W = require('../src/whisper');
    if (!W.status().binary || !W.status().model) return false;
    // The last 8 s of the Mac's own sound, transcribed on this Mac with Whisper; the file is deleted at once.
    const file = require('path').join(W.TMP, `sys-${Date.now()}.wav`);
    require('fs').mkdirSync(W.TMP, { recursive: true });
    const c = await h.request('sysaudio', { action: 'clip', seconds: 8, path: file }).catch(() => null);
    if (!c || !c.ok) { require('fs').rmSync(file, { force: true }); return false; }
    const t0 = Date.now();
    const r = await Promise.race([W.transcribe(file, { lang: 'auto' }), new Promise((res) => setTimeout(() => res({ text: '' }), 2500))]);
    setTimeout(() => require('fs').rmSync(file, { force: true }), 3000);
    const words = (s) => require('../src/instant').normalize(s).split(' ').filter((w) => w.length > 1);
    const said = words(text), heard = words(r.text || '');
    if (!said.length || !heard.length) return false;
    const near = (a, b) => a === b || (a.length > 3 && b.length > 3 && (a.startsWith(b) || b.startsWith(a) || a.endsWith(b) || b.endsWith(a)));
    const hits = said.filter((w) => heard.some((v) => near(w, v))).length;
    if (process.env.GLIDER_DEBUG) console.log(`   (echo check ${Date.now() - t0} ms: ${hits}/${said.length} words match the Mac's sound)`);
    // Your requests contain your own words ("search", "toys", "open"): only a near-complete match is an echo.
    return said.length >= 2 ? hits / said.length >= 0.8 : (hits === 1 && !isCommand(text));
  };
  // (Unused now: guessing from the words dropped real requests.) Does this sound like a request to Glider?
  const LEAD = /^(?:(?:yes|yeah|yep|ok(?:ay)?|now|and|so|also|then|hey|please|um+|uh+|glider|hey glider|right|well|actually)[,.!]?\s+)+/i;
  const VERBS = /^(open|close|quit|play|pause|resume|stop|start|search|google|find|look|scroll|click|tap|press|select|go|show|put|move|snap|send|type|write|delete|remove|copy|paste|save|make|turn|mute|unmute|skip|next|previous|back|forward|reload|refresh|zoom|switch|full ?screen|maximi[sz]e|minimi[sz]e|tell|give|take|read|summari[sz]e|explain|translate|add|create|set|remind|watch|keep|continue|undo|redo|fix|check|run|call|message|reply|share|download|upload|bring|hide|lower|raise|increase|decrease|volume|like|subscribe|what'?s on|cancel|wait|no|not|nope|wrong|the (?:first|second|third|other|next|last|top|bottom)|that one|this one|i (?:said|meant|want|wanted|need)|let'?s|can you|could you|would you|will you|kholo|band|chalao|dikhao|karo|lagao|hatao)\b/i;
  const addressedToGlider = (text) => {
    const t = String(text).trim().replace(LEAD, '');
    // Questions about what's on screen ("what is the latest video", "who is this") also count.
    const asks = /^(what|what's|whats|who|who's|how|why|when|where|which|is|are|does|did|do|kya|kaun|kaise|kitna)\b/i.test(t) && /\b(this|that|it|video|videos|channel|song|page|tab|screen|window|my|me|you|latest|newest|last)\b/i.test(t);
    return asks || VERBS.test(t) || /\bglider\b/i.test(text) || /\b(can|could|would|will) you\b/i.test(text) || /\b(karo|kholo|chalao|dikhao|do na)\s*[.?!]*$/i.test(t) || isCommand(text);
  };
  // ---- Dictation into the Claude app, for vibe coding: "tell Claude: add a dark mode" types YOUR words, exactly
  // as heard, into Claude's message box; "send" sends them. Claude-the-agent never decides what goes in there
  // (so a page or video can't steer Glider into prompting Claude), and nothing is sent without your "send".
  const CLAUDE_WORD = '(?:claude|cloud|clod|clawed|cloudy|clyde|claud)';
  const DICTATE = new RegExp(`^(?:(?:hey|ok(?:ay)?|now|and|also|so)[,\\s]+)*(?:tell|ask|say to|write to|message|type (?:in|into|to)|dictate (?:to|into)?)\\s+(?:the\\s+)?${CLAUDE_WORD}(?:\\s+app)?\\s*(?:to\\b|that\\b|[:,\\-–])?\\s*(.+)$`, 'i');
  const SEND_IT = /^(?:ok(?:ay)?[,\s]+)?(?:send|send it|send that|send this|submit|submit it|bhejo|bhej do|send kar do)(?:\s+(?:now|please|to claude))?[.!]*$/i;
  let dictated = 0;   // when you last dictated something that is still unsent
  const dictation = async (text) => {
    const t = String(text).trim();
    if (SEND_IT.test(t) && dictated && Date.now() - dictated < 5 * 60e3) {
      const r = await h.request('dictate', { send: true }).catch((e) => ({ error: e.message }));
      dictated = 0;
      if (r.error) { console.log(`⚠️  ${r.error}`); h.request('island', { phase: 'error', text: r.error }).catch(() => {}); }
      else { console.log('✍️  sent to Claude'); h.request('island', { phase: 'done', text: 'Sent to Claude' }).catch(() => {}); }
      return true;
    }
    const m = t.match(DICTATE);
    if (!m || !m[1].trim()) return false;
    let words = m[1].trim();
    words = words.charAt(0).toUpperCase() + words.slice(1);
    const r = await h.request('dictate', { text: (dictated ? ' ' : '') + words }).catch((e) => ({ error: e.message }));
    if (r.error) { console.log(`⚠️  ${r.error}`); h.request('island', { phase: 'error', text: r.error }).catch(() => {}); return true; }
    dictated = Date.now();
    agent.noteDone(`typed into the Claude app (not sent): "${words}"`);
    console.log(`✍️  typed into Claude: “${words}”  (say “send” to send it)`);
    h.request('island', { phase: 'done', text: 'Typed into Claude. Say “send” to send it.' }).catch(() => {});
    return true;
  };
  const send = async (text, extra = '') => {
    // Speech that matches what the Mac itself just played (a video, music) is the video, not you: dropped here
    // with no model call. Nothing is guessed from the words alone, so your own sentences always get through.
    // "Continue" after you took over: pick the paused task up from where the screen is now.
    if (pausedTask && Date.now() - pausedTask.at < 3 * 60e3 && pausedTask.text
        && /^(?:(?:ok(?:ay)?|now|yes|alright)[,\s]+)?(?:continue|carry on|go on|resume|keep going|go ahead|you can continue|continue karo|chalo)(?:\s+(?:now|please|it|the task))*[.!]*$/i.test(text.trim())) {
      const t = pausedTask.text; pausedTask = null;
      console.log(`▶️  continuing: “${t}”`);
      agent.say(`(I took over for a moment and may have changed things; look at the screen as it is now and finish this from there, without redoing finished steps) ${t}`);
      return;
    }
    if (isOwnVoice(text)) {
      console.log(`   (that was my own voice: ignored “${text}”)`);
      return;
    }
    if (await isEcho(text)) {
      console.log(`   (that was the video/audio playing: ignored “${text}”)`);
      h.request('island', { phase: agent.busy ? 'working' : 'listening' }).catch(() => {});
      return;
    }
    h.request('island', { hide_bubble: true }).catch(() => {});   // you answered or moved on: the question card goes
    if (await dictation(text)) return;
    if (/^(?:(?:ok(?:ay)?|please|hey)[,\s]+)*(?:quit|close|exit|shut down|turn off|stop running|band karo)\s+(?:the\s+)?glider(?:\s+(?:app|now|please|completely))*[.!]*$/i.test(text.trim())) {
      console.log('👋  Closing Glider (you asked). Start it again with: glider start');
      return cleanup();
    }
    // Standing orders by voice, no model: "what are you watching", "stop watching", "cancel all orders".
    {
      const t = text.trim().toLowerCase().replace(/[.!?]+$/, '');
      if (/^(?:what (?:are|r) you (?:watching|keeping an eye on)|what(?:'s| is) on (?:watch|your list)|(?:list|show) (?:my |the )?(?:standing )?orders|kya dekh rahe ho)$/.test(t)) {
        const list = watches.status();
        const msg = list.length ? `Watching ${list.length}: ${list.map((x) => x.replace(/^#\d+ /, '')).join('; ')}.` : 'Nothing right now.';
        console.log(`👁  ${msg}`); h.request('island', { phase: 'done', text: `👁 ${msg}` }).catch(() => {});
        if (speak) h.request('speak', { text: msg, lang: languages()[0] }).catch(() => {});
        return;
      }
      if (/^(?:(?:ok(?:ay)?|please)[,\s]+)?(?:stop watching(?: everything| all| it| that)?|cancel (?:all )?(?:the )?(?:standing )?orders|cancel (?:all )?(?:the )?watch(?:es)?|forget (?:all )?(?:the )?orders|dekhna band karo)$/.test(t)) {
        const r = watches.cancel('all'); pushTasks();
        const msg = r.cancelled ? `Stopped ${r.cancelled === 1 ? 'the standing order' : `all ${r.cancelled} standing orders`}.` : 'I was not watching anything.';
        console.log(`👁  ${msg}`); h.request('island', { phase: 'done', text: msg }).catch(() => {});
        return;
      }
    }
    if (instant && !agent.busy) {
      try {
        const r = await instant.handle(text);
        if (r) {
          agent.screenPeek = null;   // the screen just changed
          agent.noteDone(`"${text}" → ${r.label}`);
          console.log(`⚡ ${r.label} (${r.ms} ms, no model)`);
          h.request('island', { phase: 'done', text: `⚡ ${r.label}` }).catch(() => {});
          return;
        }
      } catch (e) { console.log(`   (instant command failed: ${e.message}; asking Claude)`); }
    }
    agent.say(text + extra);
  };

  let closing = false;
  const cleanup = async () => {
    if (closing) return;
    closing = true;
    setTimeout(() => process.exit(0), 2000).unref();   // never hang on the way out
    agent.abort();
    agent.close();
    autoscroll.stop();
    try { workers.stopAll(); } catch {}
    try { watches.cancel('all'); } catch {}
    await duck.stop();   // your volume back where it was
    await h.request('sysaudio', { action: 'off' }).catch(() => {});
    await h.request('island', { hide_bubble: true }).catch(() => {});
    await h.request('listen', { on: false }).catch(() => {});
    await h.request('island', { phase: 'hidden', resting: 'hidden' }).catch(() => {});
    await h.request('clear').catch(() => {});
    await h.request('quit').catch(() => {});   // nothing stays behind: no island, no mic
    await new Promise((r) => setTimeout(r, 300));
    sweepLeftovers();   // whisper-server, Claude sessions, sockets, temp files
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  // If the helper disappears without us closing (crash, or quit from elsewhere), exit with an error so the
  // login item restarts Glider cleanly instead of sitting there with a dead mic and hotkey.
  h.on('close', () => { if (!closing) { console.log('helper went away; restarting'); process.exit(1); } });
  process.on('SIGTERM', cleanup);

  let pausedTask = null;
  h.on('abort', () => {
    autoscroll.stop();
    if (!agent.busy || agent.turn?.interrupted) return;
    agent.abort();
    agent.island({ phase: 'stopped', text: 'Stopped' });
    console.log('⏹  stopped (Esc Esc)');
  });
  h.on('user_input', (e) => {
    // A click means you are taking over; just moving the mouse does not.
    if (!takeover || !agent.busy || e.kind !== 'click' || agent.turn?.interrupted || e.bg) return;   // working in the background: your clicks are yours
    // You're driving now: Glider stops and never picks the task back up by itself. Say "continue" to resume.
    pausedTask = { text: agent.prevSaid?.text || '', at: Date.now() };
    agent.abort();
    agent.island({ phase: 'stopped', text: voice ? 'Paused: you\'re driving. Say “continue” to pick it up.' : 'Paused: you\'re driving.' });
    console.log('✋  paused: you clicked, so you are in control (say “continue” to resume)');
  });

  if (task) {
    agent.say(task);
    await agent.idle();
    agent.close();
    await new Promise((r) => setTimeout(r, 300));
    h.close();
    return;
  }

  if (voice) {
    if (s.microphone !== 'granted' || s.speech !== 'granted') {
      console.error('Voice mode needs Microphone + Speech Recognition. Run: glider setup  (or use: glider type)');
      process.exit(1);
    }
    watchListening(h, { quiet: true });
    // Apple's recognizer is the default: in real use it handled names, pauses and Hinglish better than Whisper.
    // --stt whisper keeps your voice entirely on the Mac.
    // --stt hinglish: Oriserve's Hindi2Hinglish (Whisper fine-tune) writes Hindi and mixed speech in Roman letters.
    const hinglish = opts.stt === 'hinglish';
    const useWhisper = opts.stt === 'whisper' || hinglish;
    const whisperModel = hinglish ? 'hinglish-apex-q5_0' : undefined;
    if (hinglish && !require('fs').existsSync(whisper.modelPath(whisperModel))) { console.log('The Hinglish model is not installed (see "Hinglish" in the README).'); process.exit(1); }
    if (opts.stt === 'whisper' && !(whisper.status().binary && whisper.status().model)) {
      console.error('Whisper is not installed yet. Run: glider whisper-setup   (or use --stt apple)'); process.exit(1);
    }
    // A sentence that stops mid-thought ("arrange those 4 tabs in a…", "open the") is held briefly and
    // joined with what comes next, instead of being sent half-finished.
    const INCOMPLETE = /(\.\.\.|…|,|\b(and|or|but|in|on|at|to|for|with|a|an|the|my|of|from|into|then|so|like|is|are|ki|ke|ka|aur|ko|se|mein|par|ya|go ?to|open|search(?: for)?|type|write|play|find|show me|put|move|can you|could you|would you|will you|can u|please|i want(?: you)?(?: to)?|i need(?: you)?(?: to)?|let'?s|now|also|just|kya|zara)[.,?]?)$/i;
    let held = null;
    // Act while you are still talking: when the live words already form a complete instant command and
    // you pause for a moment, run it now instead of waiting for the end of the sentence.
    const { match: instantMatch, normalize: norm } = require('../src/instant');
    let early = null, earlyTimer = null;
    // Read the front window while you are still talking, so a request about the screen ("click the first one")
    // can act at once instead of spending a round trip on looking. Same privacy filtering as Claude's own look.
    let peeking = false, lastPeek = 0;
    h.on('partial', () => {
      if (peeking || Date.now() - lastPeek < 1200 || agent.busy) return;
      peeking = true; lastPeek = Date.now();
      h.request('look', { max: 90 }).then((r) => {
        if (r && r.tree && !r.protected) agent.setScreenPeek(require('../src/mcp').redact(String(r.tree)));
      }).catch(() => {}).finally(() => { peeking = false; });
    });
    if (!useWhisper && instant) h.on('partial', (e) => {
      clearTimeout(earlyTimer);
      const t = (e.text || '').trim();
      if (early && Date.now() - early.at > 8000) early = null;   // its sentence never finished; don't block the next one
      if (early || held || agent.busy || !t || INCOMPLETE.test(t)) return;
      if (!instantMatch(t)) {
        // Not a quick command: if you pause mid-way with a full-sounding request, start Claude on it now.
        // If you then keep talking, the rest joins the same request ("continuing what I just said").
        if (t.split(/\s+/).length < 3) return;
        earlyTimer = setTimeout(() => {
          if (early || agent.busy) return;
          early = { text: t, at: Date.now(), kind: 'claude' };
          console.log(`🗣  "${t}"  (sent while you finished talking)`);
          send(t);
        }, 450);
        return;
      }
      earlyTimer = setTimeout(async () => {
        if (early || agent.busy) return;
        early = { text: t, at: Date.now() };
        try {
          const r = await instant.handle(t);
          if (r) { agent.noteDone(`"${t}" → ${r.label}`); console.log(`🗣  "${t}"  (live, before you finished)\n⚡ ${r.label} (${r.ms} ms, no model)`); h.request('island', { phase: 'done', text: `⚡ ${r.label}` }).catch(() => {}); }
          else early = null;
        } catch { early = null; }
      }, 350);
    });
    // Two recognitions of the same sentence: same length (±1 word) and the same words, ignoring small
    // differences inside a word ("scroll" / "roll").
    const sameWords = (a, b) => {
      const A = norm(a).split(' ').filter(Boolean), B = norm(b).split(' ').filter(Boolean);
      if (!A.length || !B.length || Math.abs(A.length - B.length) > 1) return false;
      const near = (x, y) => x === y || (x.length > 3 && y.length > 3 && (x.endsWith(y) || y.endsWith(x)));
      // Every word of the shorter one must have a near twin in the other: "left" vs "right" is a different request.
      const [S, L] = A.length <= B.length ? [A, B] : [B, A];
      return S.every((w) => L.some((v) => near(w, v)));
    };
    const heard = (e) => {
      let text = e.text.trim();
      clearTimeout(earlyTimer);
      // While auto-scrolling: "stop" just stops, "slower"/"faster" adjust it; anything else stops it and goes on.
      // The finished version of the sentence that started the scroll ("scroll slowly") must not stop it.
      const startedIt = early && early.kind !== 'claude' && (norm(text).startsWith(norm(early.text)) || norm(early.text).startsWith(norm(text)) || sameWords(text, early.text));
      if (autoscroll.timer && !startedIt) {
        const w = norm(text);
        if (/^(stop|ok stop|okay stop|that'?s enough|enough|bas|ruko|stop scrolling|pause|hold on|wait)$/.test(w)) { autoscroll.stop(); h.request('island', { phase: 'done', text: 'Stopped scrolling' }).catch(() => {}); return; }
        if (/^(slower|slow down|more slowly|slowly)$/.test(w)) { autoscroll.px = Math.max(1, Math.round(autoscroll.px / 2)); console.log('   ↕︎ slower'); return; }
        if (/^(faster|speed up|quicker|more)$/.test(w)) { autoscroll.px = Math.min(30, autoscroll.px * 2); console.log('   ↕︎ faster'); return; }
        autoscroll.stop();
      }
      if (early) {
        // That sentence already ran (or began) while you were talking. Only send what came after it.
        const done = norm(early.text), all = norm(text), was = early.text, kind = early.kind;
        early = null;
        if (all === done || done.startsWith(all) || sameWords(text, was)) return;   // the same sentence, re-recognized ("scroll slowly" → "roll slowly")
        if (all.startsWith(done)) {
          const rest = text.split(/\s+/).slice(was.split(/\s+/).length).join(' ').trim();
          if (!rest || FILLER.test(rest)) return;
          return heard({ ...e, text: rest, already: kind === 'claude' ? undefined : was });
        }
      }
      if (e.already && !held) { send(text, `  [continuing; I already did "${e.already}"]`); return; }
      if (held) { clearTimeout(held.timer); text = `${held.text} ${text}`; held = null; }
      if (!text || FILLER.test(text)) return;
      if (INCOMPLETE.test(text) && text.split(/\s+/).length < 40) {
        const partial = text.replace(/(\.\.\.|…)$/, '').trim();
        held = { text: partial, timer: setTimeout(() => { const t = held.text; held = null; heard({ text: t + '.', candidates: [] }); }, 1600) };
        h.request('island', { phase: 'hearing', text: partial + ' …' }).catch(() => {});
        return;
      }
      // A lone "yes / okay / thanks" when nothing was asked is an aside (or audio playing), not a request.
      if (/^(yes|yeah|yep|ok|okay|sure|thanks|thank you|right|cool|nice|done|haan|han|achha)[.?!,]*$/i.test(text) && !agent.busy
          && Date.now() - (agent.lastQuestionAt || 0) > 60000 && !pausedTask) {
        console.log(`   (ignored “${text}”: nothing was asked)`); return;
      }
      if (!/\s/.test(text) && !ONE_WORD_OK.test(text) && !agent.busy && !isCommand(text)) {
        // A lone app or site name ("Chrome", "YouTube") means open it; any other lone word is probably noise.
        const word = text.replace(/[.!?,]/g, '');
        if (word && require('../src/instant').match(`open ${word}`)) { send(`open ${word}`); return; }
        console.log(`   (ignored “${text}”: sounds like background noise)`); return;
      }
      // When the English and Hindi recognizers disagree, Claude gets both and works out what was meant.
      const others = (e.candidates || []).filter((c) => c.lang !== e.lang && c.text && c.text.trim() !== text);
      send(text, others.length ? `  [${others.map((c) => `${c.lang} recognizer heard: "${c.text}"`).join('; ')}]` : '');
    };
    h.on('utterance', heard);
    if (useWhisper) {
      whisper.sweep();
      whisper.start(whisperModel);   // load the model now so the first sentence is quick
      const wl = hinglish ? 'en' : languages().length > 1 ? 'auto' : languages()[0].slice(0, 2);
      let queue = Promise.resolve();
      h.on('audio', (e) => {
        queue = queue.then(async () => {
          const t0 = Date.now();
          const r = await whisper.transcribe(e.path, { lang: wl, prompt: '' });   // a prompt gets echoed back as fake speech in silence
          if (r.error) return console.log(`⚠️  whisper: ${r.error}`);
          if (!r.text) { h.request('island', { phase: 'listening' }).catch(() => {}); return; }
          console.log(`🗣  "${r.text}"  (whisper, ${Date.now() - t0} ms, on this Mac)`);
          resetIdle();
          heard({ text: r.text, lang: wl, candidates: [] });
        });
      });
    }
    const langs = languages();
    const baseWords = ['grid', 'tabs', 'windows', 'tab group', 'organize', 'arrange', 'side by side', 'maximize', 'minimize', 'YouTube', 'Google Chrome', 'Glider', 'Claude', 'Colab'];
    const vocab = () => [...require('../src/words').load(), ...baseWords];
    let awake = false, idleTimer = null;
    const IDLE_MS = 25000;
    const resetIdle = () => {
      clearTimeout(idleTimer);
      if (opts.always) return;
      idleTimer = setTimeout(() => { if (agent.busy) resetIdle(); else sleep(); }, IDLE_MS);
    };
    // After a question, stay awake 45 s for the answer instead of the usual 25 s.
    global.__gliderAwaitAnswer = () => {
      if (!awake || opts.always) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { if (agent.busy) resetIdle(); else sleep(); }, 45000);
    };
    let duckPoll = null;
    const wake = async () => {
      if (awake) return;
      awake = true;
      await h.request('sysaudio', { action: 'on', locale: langs[0], transcribe: false }).catch(() => {});
      await new Promise((r) => setTimeout(r, 400));   // a first loudness reading
      await duck.start();   // before the chime (Glider's own sound is never captured anyway)
      await h.request('chime', { name: 'Tink' }).catch(() => {});
      // Keep checking while awake: a video that starts later (often one Glider itself just pressed play on)
      // gets lowered within a second. Glider's own chimes and spoken replies don't count.
      const wokeAt = Date.now();
      clearInterval(duckPoll);
      duckPoll = setInterval(() => {
        if (!awake || duck.on || Date.now() - wokeAt < 1500 || Date.now() - (agent.lastSpokeAt || 0) < 8000) return;
        duck.start().catch(() => {});
      }, 1000);
      const r = await h.request('listen', { on: true, endpoint: useWhisper ? 0.8 : 0.7, languages: langs, vocabulary: vocab(), engine: useWhisper ? 'whisper' : 'apple', live: useWhisper && opts.liveWords });
      if (r.error) { console.log(`⚠️  ${r.error}`); awake = false; return; }
      console.log('🎙  Listening…');
      agent.warm();   // get Claude ready while you start talking
      resetIdle();
    };
    const sleep = async () => {
      if (!awake) return;
      awake = false;
      clearTimeout(idleTimer);
      clearInterval(duckPoll);
      await h.request('sysaudio', { action: 'off' }).catch(() => {});
      await h.request('listen', { on: false }).catch(() => {});
      // Chrome's page-reading mode is only on while Glider is awake or watching something for you.
      if (!agent.busy && !(global.__gliderOrders?.needsAX?.())) await h.request('release_ax').catch(() => {});
      await duck.stop();
      await h.request('chime', { name: 'Pop' }).catch(() => {});
      console.log(`💤  Asleep (mic off). Double-tap ${keyName} to wake.`);
    };
    h.on('utterance', resetIdle);
    h.on('partial', resetIdle);
    const KEYS = { cmd: [[54, 55], '⌘'], 'right-cmd': [54, 'Right ⌘'], 'left-cmd': [55, 'Left ⌘'], 'right-option': [61, 'Right ⌥'], 'left-option': [58, 'Left ⌥'],
      'right-ctrl': [62, 'Right ⌃'], 'left-ctrl': [59, 'Left ⌃'], 'right-shift': [60, 'Right ⇧'], 'left-shift': [56, 'Left ⇧'] };
    const [code, keyName] = KEYS[opts.hotkey] || KEYS.cmd;
    global.__gliderKeyName = keyName;
    await h.request('set_hotkey', Array.isArray(code) ? { keycodes: code } : { keycode: code });
    h.on('hotkey', (e) => {
      // Three taps used to quit, but a stray third tap while waking closed Glider, and then nothing was left to
      // hear double-tap. Quitting is only `glider quit` now; extra taps count as a normal double-tap.
      if (e.taps >= 3) e = { ...e, taps: 2 };
      return awake ? sleep() : wake();
    });
    if (opts.always) {
      await wake();
    } else {
      console.log(`💤  Glider is ready (${langs.join(' + ')}, ${hinglish ? 'Hinglish model' : useWhisper ? 'local Whisper' : "Apple speech"}${instant ? ', instant commands on' : ''}). Double-tap ${keyName} to talk or to put it to sleep; it sleeps again after ${IDLE_MS / 1000}s of quiet.`);
      console.log('    Esc stops speech, Esc Esc stops a task, Ctrl+C quits.');
    }
  } else {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'glider> ' });
    rl.prompt();
    rl.on('line', async (line) => {
      if (line.trim()) { await send(line.trim()); await agent.idle(); }
      rl.prompt();
    });
    rl.on('close', cleanup);
  }
}

(async () => {
  const cmd = argv[0] && !argv[0].startsWith('-') ? argv.shift() : 'voice';
  try {
    switch (cmd) {
      case 'mcp': return require('../src/mcp').serve();
      case 'doctor': await doctor(); return process.exit(0);
      case 'mic': return mic();
      case 'setup': await setup(); return process.exit(0);
      case 'install': install(true); return process.exit(0);
      case 'uninstall': install(false); return process.exit(0);
      case 'forget': await forget(); return process.exit(0);
      case 'private': privateList(argv[0], argv.slice(1).join(' ')); return process.exit(0);
      case 'logs': case 'log': await showLogs(bool('-f') || bool('--follow')); return process.exit(0);
      case 'hotkey-test': await hotkeyTest(); return process.exit(0);
      case 'note': case 'notes': noteCmd(argv); return process.exit(0);
      case 'word': case 'words': wordsCmd(argv); return process.exit(0);
      case 'fallback': {
        const fs = require('fs'), f = require('path').join(require('os').homedir(), '.glider', 'settings.json');
        let s = {}; try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
        const [prov, model, url] = argv;
        const save = () => { fs.mkdirSync(require('path').dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(s, null, 2), { mode: 0o600 }); };
        if (prov === 'off') { delete s.fallback; save(); }
        else if (['ollama', 'openrouter', 'custom'].includes(prov) && model) { s.fallback = { provider: prov, model, ...(url ? { url } : {}) }; save(); }
        else if (prov) { console.log('Usage: glider fallback ollama <model> | openrouter <model> | custom <model> <url> | off'); return process.exit(1); }
        console.log(s.fallback ? `When your Claude usage runs out, Glider switches to ${s.fallback.provider}:${s.fallback.model} and tries Claude again after 30 minutes.` :
          'No fallback set: when your Claude usage runs out, Glider stops and tells you.');
        console.log(`
Free options:
  Local, free, private (needs Ollama, https://ollama.com):
      ollama pull qwen3-coder:30b       # or any model with good tool calling
      glider fallback ollama qwen3-coder:30b
  OpenRouter free models (needs a free OpenRouter key, stored in your Keychain, never in a file):
      security add-generic-password -a glider -s glider-openrouter -w      # paste the key when asked
      glider fallback openrouter <model id ending in :free>
  Other models don't follow Glider's tools as well as Claude; expect slower, rougher results.`);
        return process.exit(0);
      }
      case 'speak': {
        const fs = require('fs'), f = require('path').join(require('os').homedir(), '.glider', 'settings.json');
        let s = {}; try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
        if (argv[0] === 'on' || argv[0] === 'off') { s.speak = argv[0] === 'on'; fs.mkdirSync(require('path').dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(s, null, 2), { mode: 0o600 }); }
        console.log(`Spoken replies are ${s.speak ? 'ON' : 'OFF (replies show on screen)'}. Change with: glider speak on|off (applies next time Glider starts)`);
        return process.exit(0);
      }
      case 'duck': {
        const fs = require('fs'), f = require('path').join(require('os').homedir(), '.glider', 'settings.json');
        let s = {}; try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
        if (argv[0] === 'on' || argv[0] === 'off') { s.duck = argv[0] === 'on'; fs.mkdirSync(require('path').dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(s, null, 2), { mode: 0o600 }); }
        console.log(`Lowering videos and music while Glider listens: ${s.duck === false ? 'OFF' : 'ON'}. Change with: glider duck on|off`);
        return process.exit(0);
      }
      case 'popups': case 'popup': {
        const fs = require('fs'), f = require('path').join(require('os').homedir(), '.glider', 'settings.json');
        let s = {}; try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
        if (argv[0] === 'on' || argv[0] === 'off') {
          s.popups = argv[0] === 'on'; fs.mkdirSync(require('path').dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(s, null, 2), { mode: 0o600 });
          // Apply to the running Glider right away, if it is running.
          try { const hh = await connect(); await hh.request('island', { done_peek: s.popups }); hh.close(); } catch {}
        }
        console.log(`Answers popping out of the notch when a task finishes: ${s.popups === false ? 'OFF (hover the notch to see them; problems still show)' : 'ON'}. Change with: glider popups on|off`);
        return process.exit(0);
      }
      case 'routine': case 'routines': routinesCmd(argv); return process.exit(0);
      case 'project': case 'projects': projectsCmd(argv); return process.exit(0);
      case 'privacy': await privacyTest(); return process.exit(0);
      case 'whisper-setup': await whisperSetup(); return process.exit(0);
      case 'start': {
        // Start (or restart) the installed login item, e.g. after `glider quit`.
        const r = require('child_process').spawnSync('launchctl', ['kickstart', `gui/${process.getuid()}/dev.glider.voice`]);
        console.log(r.status === 0 ? 'Glider is starting. Double-tap ⌘ to talk.' : 'Glider is not installed as a login item; run: glider install');
        return process.exit(r.status === 0 ? 0 : 1);
      }
      case 'quit': {
        // Ask each running Glider to close itself cleanly (volume restored, mic off; a clean exit keeps the login
        // item stopped until you run `glider start` or log in again), then remove anything left behind.
        const dir = require('path').join(require('os').homedir(), '.glider');
        let n = 0;
        try { for (const f of require('fs').readdirSync(dir)) { const m = f.match(/^agent-(\d+)\.sock$/); if (m) try { process.kill(+m[1], 'SIGTERM'); n++; } catch {} } } catch {}
        await new Promise((r) => setTimeout(r, 2500));
        const h = await connect({ launch: false }).catch(() => null); if (h) await h.request('quit').catch(() => {});
        await new Promise((r) => setTimeout(r, 300));
        const left = sweepLeftovers();
        console.log(`Glider is closed${left ? ` (${left} leftover process${left === 1 ? '' : 'es'} stopped)` : ''}: nothing is running and its temporary files are gone. Start it again with: glider start`);
        return process.exit(0); }
      case 'run': {
        const task = argv.join(' ').trim();
        if (!task) { console.log(HELP); return process.exit(1); }
        await session({ voice: false, task });
        return process.exit(0);
      }
      case 'say': {   // send a request to the running Glider as if you said it
        const fs = require('fs'), path = require('path'), os = require('os');
        const words = argv.filter((x) => !x.startsWith('--')).join(' ').trim();
        const sock = fs.readdirSync(path.join(os.homedir(), '.glider')).find((f) => /^agent-\d+\.sock$/.test(f));
        if (!words || !sock) { console.log(words ? 'Glider is not running (glider start).' : 'Usage: glider say <what you would say>'); return process.exit(1); }
        process.env.GLIDER_AGENT_SOCK = path.join(os.homedir(), '.glider', sock);
        const r = await require('../src/stream').callGlider('say', { text: words });
        console.log(r.error ? `Could not: ${r.error}` : 'Sent.');
        return process.exit(r.error ? 1 : 0);
      }
      case 'type': return session({ voice: false });
      case 'voice': return session({ voice: true });
      case 'help': default: console.log(HELP); return process.exit(cmd === 'help' ? 0 : 1);
    }
  } catch (e) {
    console.error('glider: ' + e.message);
    process.exit(1);
  }
})();
