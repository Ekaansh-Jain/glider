'use strict';
const path = require('path');
const { callTool } = require('../src/mcp');
const below = (c) => c.filter((x) => x.type === 'text').map((x) => x.text).join('\n').split('\n')
  .filter((l) => { const m = l.match(/@\d+,(\d+)$/); return m && Number(m[1]) > 160; });
(async () => {
  await callTool('act', { steps: [{ do: 'focus_app', name: 'Google Chrome' }, { do: 'key', combo: 'cmd+t' }, { do: 'wait', ms: 400 },
    { do: 'type', text: 'file://' + path.join(__dirname, 'page.html') + '\n' }], look_after: false });
  for (const ms of [300, 600, 1200]) {
    await new Promise((r) => setTimeout(r, ms));
    const c = await callTool('look', {});
    const b = below(c);
    console.log(`after +${ms}ms: ${b.length} page elements\n  ` + b.join('\n  '));
  }
  await callTool('act', { steps: [{ do: 'key', combo: 'cmd+w' }], look_after: false });
  process.exit(0);
})();
