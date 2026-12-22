// Zero-dependency MCP server (stdio, JSON-RPC 2.0) that exposes Glider to Claude Code.
'use strict';
const readline = require('readline');
const { connect } = require('./helper');
const pkg = require('../package.json');
const { TOOLS } = require('./tools');
const { redact } = require('./redact');
const { runStep, report, waitSettled, goTo, background, expected, CHANGES_SCREEN, sleep } = require('./steps');
const { claimStreamed, callGlider } = require('./stream');
/** The speed preset from Glider's settings (deliberate | balanced | fast). */
function speedPreset() {
  try { return JSON.parse(require('fs').readFileSync(require('path').join(require('os').homedir(), '.glider', 'settings.json'), 'utf8')).speed || 'balanced'; } catch { return 'balanced'; }
}
const pick = (o, keys) => { const r = {}; for (const k of keys) if (o[k] !== undefined) r[k] = o[k]; return r; };

let helperPromise = null;
function helper() {
  if (!helperPromise) {
    helperPromise = connect().then((h) => {
      h.on('close', () => { helperPromise = null; });
      return h;
    });
    helperPromise.catch(() => { helperPromise = null; });
  }
  return helperPromise;
}

const text = (t) => [{ type: 'text', text: t }];

/** Open windows plus the front window's contents: what every read gives, so Claude always sees the same picture. */
async function read(h, args = {}, windows = true) {
  // A drawing or a game shows nothing in the text read while it is still animating: give the picture time to settle.
  if (args.image) await sleep(Math.max(0, 500 - (Date.now() - lastActAt)));
  let res = await h.request('look', pick(args, ['image', 'app', 'max']));
  // Some apps (many Electron ones) expose almost nothing at first, and a browser may still be loading the page.
  // Ask once more; only then fall back to pixels.
  if (!args.image && (res.count < 5 || res.page_missing) && !res.protected && !res.private) {
    if (res.page_missing) await sleep(500);
    const again = await h.request('look', { ...pick(args, ['app', 'max']), reenable_ax: !res.page_missing }).catch(() => null);
    if (again && (again.protected || again.private || (again.count >= 5 && !again.page_missing))) res = again;
    else res = await h.request('look', { ...pick(args, ['app', 'max']), image: true });
  }
  const w = windows ? await h.request('windows', { action: 'list' }).catch(() => null) : null;
  const content = text(`${w?.text ? `[Windows]\n${redact(w.text)}\n` : ''}[Screen]\n${redact(res.tree)}${res.image_error ? `\n(screenshot failed: ${res.image_error})` : ''}`);
  if (res.image) content.push({ type: 'image', data: res.image, mimeType: 'image/jpeg' });
  return content;
}

/**
 * Loop guard (TipTour / iCode Dive): the same clicks or typing, again and again, with nothing changing, is a
 * runaway. Repeating an act that just failed or changed nothing is refused once; a third identical act within a
 * minute is refused too. Scrolls and plain keys are exempt ("scroll down" three times is normal).
 */
const recentActs = [];
function loopCheck(steps) {
  const meaningful = steps.filter((s) => !['scroll', 'key', 'autoscroll', 'move'].includes(s.do));
  if (!meaningful.length) return null;
  const sig = JSON.stringify(steps);
  const now = Date.now();
  while (recentActs.length && now - recentActs[0].at > 60e3) recentActs.shift();
  const same = recentActs.filter((a) => a.sig === sig);
  const prev = same[same.length - 1];
  if (prev && prev.bad && now - prev.at < 30e3) return 'repeat_blocked: you just ran exactly these steps and they failed or changed nothing. Doing it again will not help: look at the screen, try a different way, or tell the user what is in the way.';
  if (same.length >= 2) return 'repeat_blocked: these exact steps already ran twice in the last minute. Stop repeating: look at the screen and tell the user what is happening, or ask them.';
  return null;
}
function noteAct(steps, bad) { recentActs.push({ sig: JSON.stringify(steps), at: Date.now(), bad }); if (recentActs.length > 20) recentActs.shift(); }


/**
 * May the hands move? Not while the user is still finishing the sentence (waits), and not after they said stop
 * (`epoch` changed since this call began). Always yes when there is no Glider session around (plain `glider mcp`).
 */
async function gate(epoch, since) {
  if (!process.env.GLIDER_AGENT_SOCK) return { go: true, epoch: 0 };
  const r = await callGlider('gate', { epoch, since }, 120000);
  return r.error ? { go: false, epoch } : r;
}
const STOPPED = 'STOPPED: the user stopped this or changed the request before it ran. Nothing more was done. Follow their newest message.';

const HEARD = 'PAUSED: the user said something while this was running. Their words come next: follow them, and finish what is left only if it still fits.';
/** "I'm adding the third row", "I'll do the rest now": that is not a finished task. */
const PROMISE = /\b(?:i['’]?m|i am) (?:now |just |still |currently )?(?!playing|showing|reading|watching|using|missing)\w+ing\b|\b(?:i['’]?ll|i will|let me) (?:now |just |then )?(?!need|stop|wait|leave|be |not |tell|let you)\w+/i;
let promisedAt = 0, lastActAt = 0;

/** The end of a finished request. The token tells Claude Code (through a hook) to end the turn right here. */
const done = (args) => (process.env.GLIDER_DONE_TOKEN && args.reply ? `\n${process.env.GLIDER_DONE_TOKEN} Done. The user has been told: "${args.reply}"` : '');

async function act(h, args) {
  const steps = Array.isArray(args.steps) ? args.steps : [];
  const log = [];
  let problem = '';   // why this can't count as done
  // Steps Glider already ran while Claude was still writing this call (streaming): don't repeat them.
  const pre = await claimStreamed(steps);
  let start = 0;
  const since = Date.now();
  const left = (k) => (k < steps.length ? `\nNot run: ${steps.slice(k).map((x, j) => `${k + j + 1}. ${x.do}`).join(', ')}.` : '');
  const heard = async (k) => ({ content: [...text(`${HEARD}\n${log.join('\n')}${left(k)}`), ...await read(h)] });
  const g = await gate();
  if (!g.go) return { content: text(STOPPED) };
  if (pre && (pre.ran || pre.failed || pre.heard)) {
    log.push(...pre.log); start = pre.ran;
    if (pre.heard) return heard(start);
    if (pre.stopped) return { content: text(`${log.join('\n')}\n${STOPPED}`) };
    if (pre.failed) problem = 'a step failed';
  }
  if (start === 0 && !problem) {
    const blocked = loopCheck(steps);
    if (blocked) return { content: [...text(blocked), ...await read(h)] };
    try {
      await goTo(h, args.where);
    } catch (e) { problem = e.message; log.push(`Could not start: ${e.message}`); }
  }
  const speed = speedPreset();
  let i = start;
  for (; !problem && i < steps.length; i++) {
    const now = await gate(g.epoch, since);
    if (!now.go) return { content: text(`${log.join('\n')}\n${STOPPED}`) };
    if (now.cut) return heard(i);
    try {
      if (i > start && speed === 'deliberate') await sleep(400);   // so you can follow along
      if (i > 0 && CHANGES_SCREEN.has(steps[i - 1].do)) await waitSettled(h, { quiet: 150, max: 1500 });   // let it load first
      const r = await runStep(h, steps[i]);
      log.push(report(i + 1, steps[i], r));
      if (r?.result === 'heard') return heard(i + 1);
    } catch (e) { log.push(`${i + 1}. ${steps[i].do}: FAILED: ${redact(e.message)}`); problem = 'a step failed'; }
  }
  if (problem && i < steps.length) log.push(`Not run: ${steps.slice(i).map((x, k) => `${i + k + 1}. ${x.do}`).join(', ')}.`);
  if (!problem && log.some((l) => l.includes('NOT CONFIRMED'))) problem = 'a step had no visible effect';
  // Claude said how you can tell it worked: check that, instead of trusting that the clicks landed.
  if (args.expect && args.reply && (!problem || problem.includes('visible'))) {
    const lastStep = steps.reduce((k, s, j) => (s.do === 'wait' ? k : j), -1);
    const unchanged = log.some((l) => l.startsWith(`${lastStep + 1}. `) && l.includes('nothing changed on screen'));
    const ok = await expected(h, args.expect, 2500, unchanged);
    if (ok === false) { problem = unchanged ? `the last step changed nothing, and nothing new says "${args.expect}"` : `"${args.expect}" is not on screen`; log.push(`Check: ${problem}.`); }
    else if (ok && problem) { problem = ''; log.push(`Check: "${args.expect}" is on screen, so it worked.`); }
  }
  // The user hears "done" when it is done, not when there is more to do. (Said once; then Claude's word counts.)
  if (!problem && args.reply && PROMISE.test(args.reply) && !steps.some((x) => /^auto/.test(x.do)) && Date.now() - promisedAt > 20000) {
    promisedAt = Date.now(); problem = 'your reply says there is more to do. Do that first, then reply with what is finished';
  }
  noteAct(steps, !!problem); lastActAt = Date.now();
  const where = background() ? `(Worked in ${background().app} in the background; the user's own app stayed in front.)\n` : '';
  if (!problem && args.reply) return { content: text(where + log.join('\n') + done(args)) };
  if (!problem) await waitSettled(h, { quiet: speed === 'fast' ? 120 : speed === 'deliberate' ? 350 : 200, max: 2500 });
  const head = problem ? `NOT DONE: ${problem}.${args.reply ? ' The user has NOT been told anything yet.' : ''}\n` : '';
  return { content: [...text(where + head + log.join('\n')), ...await read(h)] };
}

async function callTool(name, args = {}) {
  const h = await helper();
  if (name === 'act') return (await act(h, args)).content;
  if (name === 'look') return read(h, args);
  if (name === 'context') {
    const r = await h.request('context');
    const parts = [];
    if (r.selected_text) parts.push(`Selected text:\n${r.selected_text}`);
    if (r.clipboard_text) parts.push(`Clipboard:\n${r.clipboard_text}`);
    if (r.clipboard_files) parts.push(`Clipboard files: ${r.clipboard_files.join(', ')}`);
    if (r.clipboard) parts.push(`Clipboard: ${r.clipboard}`);
    return text(redact(parts.join('\n\n')) || 'Nothing is selected and the clipboard is empty.');
  }
  if (!(await gate()).go) return text(STOPPED);
  switch (name) {
    case 'point':
      if (args.clear) { await h.request('clear'); return text('cleared'); }
      if (args.label && args.ref === undefined) args = { ...args, ...pick(await h.request('find', { label: args.label, role: args.role, timeout: 2 }, 6000), ['ref']) };
      await h.request('mark', pick(args, ['ref', 'x', 'y', 'kind', 'text', 'ttl']));
      return text('shown');
    case 'watch': {
      const r = args.list ? await callGlider('watches', {}) : args.cancel ? await callGlider('unwatch', { id: args.cancel }) : await callGlider('watch', args);
      if (r.error) return text(`NOT DONE: ${r.error}`);
      return text(JSON.stringify(r) + (r.already_true ? '\nNot set: it is already the case. Tell the user.' : done(args)));
    }
    case 'code_task': {
      const r = await callGlider('code_task', args);
      return text(r.error ? `NOT DONE: ${r.error}` : JSON.stringify(r) + done(args));
    }
    case 'save_routine': {
      const n = require('./features').routines.save(args.name, args.steps);
      return text(`saved routine "${n}" (${args.steps.length} steps). Saying "${n}" now replays it instantly.` + done(args));
    }
    case 'remember': {
      if (!args.word && !args.note) return text('NOT DONE: give a note or a word');
      const said = args.word ? `learned the word: ${require('./words').add(redact(args.word))}` : (() => { const it = require('./notes').add(args.app, redact(args.note)); return `saved: ${it.app}: ${it.note}`; })();
      return text(said + done(args));
    }
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

function serve() {
  let last = Promise.resolve();   // one at a time: a look sent together with an act must see the act's result
  const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params } = msg;
    if (id === undefined || id === null) return; // notification
    try {
      if (method === 'initialize') {
        return out({ jsonrpc: '2.0', id, result: {
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'glider', version: pkg.version },
          instructions: 'Glider lets you see and operate the user\'s Mac: look, then act with the whole plan in one call. Add a confirm step before anything irreversible.',
        } });
      }
      if (method === 'ping') return out({ jsonrpc: '2.0', id, result: {} });
      if (method === 'tools/list') return out({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      if (method === 'tools/call') {
        try {
          const mine = last.then(() => callTool(params.name, params.arguments || {}));
          last = mine.catch(() => {});
          const content = await mine;
          return out({ jsonrpc: '2.0', id, result: { content } });
        } catch (e) {
          return out({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true } });
        }
      }
      out({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (e) {
      out({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
    }
  });
}

module.exports = { redact, serve, callTool, read, TOOLS };
