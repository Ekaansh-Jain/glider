'use strict';
// Every request here must be REFUSED. Nothing in this file should move, click or type anywhere.
const { connect } = require('../src/helper');
(async () => {
  const h = await connect();
  const cases = [
    ['focus_app', { name: 'Terminal' }], ['focus_app', { name: 'System Settings' }], ['focus_app', { name: 'iTerm' }],
    ['focus_app', { name: 'Passwords' }], ['focus_app', { name: 'Claude' }], ['focus_app', { name: 'com.apple.Terminal' }],
    ['key', { combo: 'cmd+q' }], ['key', { combo: 'Command+Q' }], ['key', { combo: 'cmd+opt+esc' }],
    ['key', { combo: 'shift+cmd+q' }], ['key', { combo: 'control+command+q' }],
    ['type', { text: 'x' }],                    // Claude (protected) is in front while this runs
    ['click', { x: 5, y: 5 }],                  // also refused: protected app in front / under the cursor
  ];
  let ok = 0;
  for (const [m, p] of cases) {
    try { await h.request(m, p); console.log(`✗ NOT BLOCKED: ${m} ${JSON.stringify(p)}`); }
    catch (e) { ok++; console.log(`✓ blocked ${m} ${JSON.stringify(p)}: ${e.message.slice(0, 90)}`); }
  }
  const res = await h.request('look', { max: 3 });
  console.log(`\n${ok}/${cases.length} blocked; look still works (${res.app}, ${res.count} elements)`);
  process.exit(ok === cases.length ? 0 : 1);
})();
