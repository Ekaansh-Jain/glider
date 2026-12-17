'use strict';
const { callTool } = require('../src/mcp');
const field = (c) => c.map((x) => x.text || '').join('\n').split('\n').filter((l) => /Address and search bar|Tab.*Example|"Example Domain"/.test(l)).slice(0, 3).join('\n');
(async () => {
  let c = await callTool('act', { steps: [{ do: 'focus_app', name: 'Google Chrome' }, { do: 'key', combo: 'cmd+t' }, { do: 'wait', ms: 500 }, { do: 'type', text: 'example.com' }], settle_ms: 200 });
  console.log('after typing:\n' + field(c));
  c = await callTool('act', { steps: [{ do: 'key', combo: 'return' }, { do: 'wait', ms: 2000 }] });
  console.log('after return:\n' + field(c));
  process.exit(0);
})();
