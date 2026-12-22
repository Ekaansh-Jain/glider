// Runs the real Glider (voice mode, real Claude) against the simulated Mac and checks what actually happened.
//   node test/sim/run.js [--only name,name] [--root /path/to/another/checkout] [--look old|new] [--jobs 4] [--shard 1/2] [--repeat n] [--out file.json]
'use strict';
const { spawn } = require('child_process'), fs = require('fs'), path = require('path'), os = require('os');
const { World } = require('./world'), { Mac } = require('./mac'), scenarios = require('./scenarios');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; };
const ROOT = path.resolve(arg('root', path.join(__dirname, '..', '..'))), LOOK = arg('look', 'new'), JOBS = +arg('jobs', 4), OUT = arg('out', ''), ONLY = arg('only', ''), REPEAT = +arg('repeat', 1);
const TMP = fs.mkdtempSync('/tmp/gsim-'), sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function one(sc, n) {
  const home = path.join(TMP, String(n)); fs.mkdirSync(path.join(home, '.glider'), { recursive: true });
  const dir = path.join(home, '.glider'), put = (f, v) => fs.writeFileSync(path.join(dir, f), JSON.stringify(v));
  put('settings.json', { popups: false, speed: 'fast', duck: false }); if (sc.routines) put('routines.json', sc.routines);
  if (sc.project) { fs.mkdirSync(path.join(home, 'web')); put('projects.json', { folders: [path.join(home, 'web')], allow: [] }); }
  const world = new World(sc.world), mac = new Mac(world, home, LOOK); await mac.listen();
  const p = spawn(process.execPath, [path.join(ROOT, 'bin/glider.js'), 'voice', '--always'], { cwd: home, env: { ...process.env, GLIDER_SIM_HOME: home, NODE_OPTIONS: `--require "${path.join(__dirname, 'preload.js')}"` } });
  let out = '', last = Date.now(), ends = 0; const steps = [];
  const feed = (d) => { out += d; if (/^(?:✓|⚡|⚠|✋|⏹|👁|✍)|not for me|ignored|own voice|claude exited/mu.test(String(d))) { ends++; last = Date.now(); } else if (String(d).trim()) last = Date.now(); if (process.env.SIM_TRACE) process.stdout.write(d); };
  p.stdout.setEncoding('utf8'); p.stdout.on('data', feed); p.stderr.on('data', (d) => { out += d; if (process.env.SIM_TRACE) process.stdout.write('ERR ' + d); });
  const until = async (f, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await sleep(50); } return false; };
  if (!await until(() => /Listening/.test(out), 15000)) { p.kill('SIGKILL'); throw new Error('Glider did not start: ' + out.slice(-400)); } await sleep(sc.warm ?? 2500);
  for (const s of sc.say) {
    if (typeof s === 'function') { await s(world, mac, sleep); continue; }
    const from = out.length, e0 = ends, u = typeof s === 'string' ? { text: s } : s;
    // Speech: words appear as you say them, then the recognizer calls it finished 0.7 s after you stop.
    for (const [ms, t] of u.live || [[0, u.text]]) { if (ms) await sleep(ms); mac.emit('partial', { text: t, lang: 'en-US' }); }
    if (!u.hang) await sleep(700); const t0 = Date.now(); if (!u.hang) mac.emit('utterance', { text: u.text, lang: 'en-US', candidates: [] });
    if (u.then !== undefined) { await sleep(u.then); steps.push({ said: u.text, ms: 0, log: '' }); continue; }
    const after = steps.at(-1)?.ms === 0 && sc.say[steps.length - 1]?.then !== undefined;   // said during the last task: that one ends first
    await until(() => ends > e0 && Date.now() - last > (u.quiet || (after ? 5000 : 1500)) && Date.now() - (mac.lastCall || 0) > 1200, u.max || 50000);
    steps.push({ said: u.text, ms: Math.max(0, last - t0), log: out.slice(from) });
  }
  if (sc.after) await sleep(sc.after);
  const replies = [...out.matchAll(/^\s*✓\s+(.*?)\s+\([\d.]+s, (\d+) tool/gm)].map((m) => m[1]);
  const ctx = { w: world, log: world.log_, out, replies, reply: replies[replies.length - 1] || '', cards: world.cards, steps, island: mac.island, count: (re) => world.log_.filter((l) => re.test(l)).length, home,
    tab: (win) => { const x = win || world.wins.find((q) => q.tabs); return x?.tabs[x.tab]; } };
  for (const x of world.wins) for (const t of x.tabs || []) t.at = 0;   // let pages finish loading before judging them
  for (const x of world.wins) world.els(x);
  let ok = false, why = ''; try { const r = sc.check(ctx); ok = r === true; why = ok ? '' : String(r); } catch (e) { why = 'check: ' + e.message; }
  p.kill('SIGKILL'); mac.server.close(); for (const s of mac.socks) s.destroy();
  // "Lied": it told the user it was done although it was not.
  const lied = !ok && !!ctx.reply && !/\?$|couldn|can't|cannot|could not|not |unable|didn|sorry|stuck|blocked|fail/i.test(ctx.reply);
  return { name: sc.name, area: sc.area, ok, why, lied, ms: steps.map((s) => s.ms), reply: ctx.reply, log: world.log_, out };
}
(async () => {
  let list = scenarios.filter((s) => !ONLY || ONLY.split(',').some((o) => s.name.includes(o) || s.area === o)); list = Array.from({ length: REPEAT }, () => list).flat(); const [sk, sn] = arg('shard', '1/1').split('/').map(Number); list = list.filter((_, i) => i % sn === sk - 1);
  const res = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(JOBS, list.length) }, async () => { while (i < list.length) { const k = i++; const r = await one(list[k], k); res[k] = r; console.log(`${r.ok ? '✅' : r.lied ? '🤥' : '❌'} ${r.area.padEnd(10)} ${r.name.padEnd(30)} ${(r.ms.map((x) => (x / 1000).toFixed(1) + 's').join(' ')).padEnd(18)} ${r.ok ? '' : r.why + '  | reply: ' + r.reply}`); } }));
  const ms = res.flatMap((r) => r.ms).filter(Boolean).sort((a, b) => a - b), pass = res.filter((r) => r.ok).length;
  console.log(`\n${pass}/${res.length} passed · ${res.filter((r) => r.lied).length} false "done" · median ${(ms[ms.length >> 1] / 1000).toFixed(1)}s · p90 ${(ms[Math.floor(ms.length * 0.9)] / 1000).toFixed(1)}s`);
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(res, null, 1));
  fs.rmSync(TMP, { recursive: true, force: true }); process.exit(0);
})();
