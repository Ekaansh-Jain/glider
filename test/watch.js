// Standing orders against a pretend window: no Mac, no model.  node test/watch.js
'use strict';
const { Watches } = require('../src/features');
let apps = 'Finder', price = '45,000', covered = false;
const tree = () => `App: Google Chrome | Window: Phone\nOther running apps: ${apps}\nScreen: 1710x1107 points.\nKeyboard focus: none\n[1] Heading "Phone X" @200,200\n[2] StaticText value="Rating 4 of 5" @200,220\n[3] StaticText value="Price ₹${price}" @200,240\nTabs: [5] Phone (current) · [6] Order delivered - Shop`;
const h = { request: async () => ({ tree: tree(), page: 'https://x', window: 'Phone', out_of_sight: covered }) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0; const ok = (c, w) => { console.log((c ? '✓ ' : '✗ ') + w); if (!c) bad++; };
(async () => {
  const fired = [], said = [];
  const W = new Watches({ helper: h, say: (t) => said.push(t), onFire: (w, d) => fired.push(`${w.what}: ${d}`), log() {} }); W.coverMs = 1000;
  const add = (o) => W.add({ app: 'Chrome', ...o }).catch((e) => ({ error: e.message }));
  ok(/which number/.test((await add({ below: 40000 })).error || ''), 'a number needs to be pointed at or named');
  ok((await add({ below: 40000, text: 'price', what: 'price' })).ok, '₹45,000 is not already below 40,000');
  ok((await add({ until: 'changes', what: 'changes' })).ok && (await add({ text: 'slack', what: 'slack' })).ok && (await add({ text: 'order delivered', what: 'delivered' })).ok, 'words in the header or in other tabs do not count');
  const plain = await add({ text: 'sold out', then: 'Tell the user the price has dropped' }), more = await add({ text: 'sold out!', then: 'Tell the user and open the cart' });
  ok(/let Sam know/i.test((await add({ text: 'soldout', then: 'Let Sam know' })).then), 'telling someone else is a task');
  ok(/tell the user/.test(plain.then) && more.then.includes('open the cart'), '"tell me" goes straight to the card, anything more to Claude');
  apps = 'Finder, Slack'; await sleep(3500);
  ok(!fired.length, 'opening another app fires nothing ' + fired);
  covered = true; await sleep(6500);
  ok(said.length >= 1 && /fully covered/.test(said[0]), 'says so when the window is covered: ' + said[0]);
  covered = false; price = '39,000'; await sleep(3500);
  ok(fired.some((x) => /^price: it is now 39000/.test(x)) && fired.some((x) => /^changes: new in Chrome: .*39,000/.test(x)) && fired.length === 2, 'a real drop fires: ' + fired.join(' | '));
  W.cancel('all'); console.log(bad ? `${bad} wrong` : 'all right'); process.exit(bad ? 1 : 0);
})();
