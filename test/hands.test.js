// How a list of steps runs, against a pretend helper: no Mac, no model.  node test/hands.test.js
'use strict';
const os = require('os'), fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'glider-hands-')); os.homedir = () => process.env.HOME;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0; const ok = (c, w) => { console.log((c ? '✓ ' : '✗ ') + w); if (!c) bad++; };
const S = require('../src/steps'), { StreamRunner } = require('../src/stream'), { Agent } = require('../src/agent');
let tree = '';
const h = { request: async (m) => (m === 'look' ? { tree, window: 'Board', page: '' } : m === 'fingerprint' ? { fp: String(Math.random()) } : {}) };
(async () => {
  // Checks: a short answer must stand by itself.
  tree = '[12] Button "Next" @5,40\n[13] StaticText value="Text box" @40,12';
  ok(!(await S.expected(h, 'X', 150)) && !(await S.expected(h, '12', 150)) && !(await S.expected(h, 'O', 150)), '"X", "O" and "12" are not found inside other words, numbers or positions');
  tree += '\n[14] Cell value="X" @9,9'; ok(await S.expected(h, 'X', 150) && await S.expected(h, 'text box', 150), 'and are found when really there');
  ok(!(await S.expected(h, 'X', 300, true)), 'words that were there before a click that did nothing prove nothing');
  setTimeout(() => { tree += '\n[15] StaticText value="Added to cart" @1,1'; }, 200); ok(await S.expected(h, 'Added to cart', 1500, true), 'words that appear after it do');

  const agent = new Agent({ helper: h, log() {} }); const R = agent.stream;
  let t = Date.now(); await R.claim([]); ok(Date.now() - t < 100, `a reply without steps does not wait (${Date.now() - t} ms)`);

  const run = async (steps, hear) => {
    const ran = []; R.runStep = async (x, s) => { ran.push(s.do); return s.do === 'wait' ? S.runStep(h, s) : (await sleep(s.takes || 10), { result: 'ok' }); };
    agent.queue = []; agent.turn = { started: Date.now(), interrupted: false };
    const json = JSON.stringify({ where: 'front', steps });
    R.feed({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'a' + Math.random(), name: 'mcp__glider__act' } } });
    R.feed({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json } } });
    R.feed({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
    if (hear) setTimeout(() => agent.queue.push({ uuid: 'u', text: hear, at: Date.now() }), 300);
    const t0 = Date.now(), r = await R.claim(steps); return { ran, r, ms: Date.now() - t0 };
  };
  const nine = Array.from({ length: 9 }, (_, i) => (i % 2 ? { do: 'wait', ms: 9000 } : { do: 'click', ref: i }));
  let a = await run(nine, 'Close it'); ok(a.r.heard && a.ms < 1000 && a.ran.length === 2, `"Close it" ends a 36-second list in ${a.ms} ms`);
  a = await run(nine, 'and make it full screen'); ok(a.r.heard && a.ms < 1000, `so does anything else you say during a long wait (${a.ms} ms)`);
  const quick = Array.from({ length: 5 }, () => ({ do: 'click', ref: 1, takes: 120 }));
  a = await run(quick, 'and make it full screen'); ok(!a.r.heard && a.ran.length === 5, 'a short list is finished first when you add something');
  a = await run(quick, 'no, the second one'); ok(a.r.heard && a.ran.length < 5, 'but not when you correct it');
  a = await run(quick.map((s) => ({ ...s, takes: 500 })).concat(quick), 'and make it full screen'); ok(a.r.heard && a.ran.length < 8, 'a long list stops after a moment');

  // The temp folder was emptied while Glider ran: the files Claude needs come back.
  for (const f of Object.values(agent.files)) fs.rmSync(f, { force: true });
  agent.files.ensure(); ok(Object.values(agent.files).length === 3 && Object.values(agent.files).every((f) => fs.existsSync(f)), 'missing setup files are written again');

  // The log on disk never carries words, also not from text with several lines.
  const src = fs.readFileSync(path.join(__dirname, '../bin/glider.js'), 'utf8'), i = src.indexOf('const MORE_LINES'), j = src.indexOf('const writeLog');
  const forDisk = new Function(src.slice(i, j) + '; return forDisk;')();
  const ring = []; const push = new Function('LOG_RING', 'MORE_LINES', 't', 'a', src.match(/^  a\.join\(' '\)\.split.*$/m)[0]);
  push(ring, '\u200b', '10:00:00', ['   +1s → Typing “hi\nsecret words”  ⚡']); push(ring, '\u200b', '10:00:00', ['\n🗣  secret request']); push(ring, '\u200b', '10:00:00', ['✓  all good\nsecret second line  (1.0s, 2 tool calls)']);
  ok(ring.length === 5 && !/secret/.test(ring.map(forDisk).join('\n')), 'nothing you typed or said reaches the log on disk');
  agent.closed = true; fs.rmSync(process.env.HOME, { recursive: true, force: true }); console.log(bad ? `${bad} wrong` : 'all right'); process.exit(bad ? 1 : 0);
})();
