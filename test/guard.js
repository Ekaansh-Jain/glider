'use strict';
const { execFileSync } = require('child_process');
const { callTool } = require('../src/mcp');
const txt = (c) => c.filter((x) => x.type === 'text').map((x) => x.text).join('\n');
(async () => {
  let c = await callTool('act', { steps: [{ do: 'focus_app', name: 'TextEdit' }], look_after: false });
  console.log('focus TextEdit:', txt(c));
  execFileSync('/usr/bin/open', ['-a', 'Finder']);           // something else steals focus
  await new Promise((r) => setTimeout(r, 600));
  c = await callTool('act', { steps: [{ do: 'type', text: 'SHOULD NOT APPEAR' }, { do: 'key', combo: 'return' }], look_after: false });
  console.log('type after steal:\n' + txt(c));
  c = await callTool('act', { steps: [{ do: 'focus_app', name: 'TextEdit' }, { do: 'type', text: ' (guard test ok)' }] });
  console.log('refocus + type:', txt(c).split('\n').filter((l) => /^\d\.|TextArea/.test(l)).join(' / '));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
