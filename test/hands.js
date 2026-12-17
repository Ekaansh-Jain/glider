'use strict';
const { callTool } = require('../src/mcp');
const show = (label, c, ms) => console.log(`--- ${label} (${ms}ms)\n` + c.filter((x) => x.type === 'text').map((x) => x.text).join('\n').split('\n').slice(0, 25).join('\n'));
(async () => {
  let t = Date.now();
  let c = await callTool('act', { steps: [{ do: 'focus_app', name: 'TextEdit' }, { do: 'wait', ms: 600 }, { do: 'key', combo: 'cmd+n' }, { do: 'wait', ms: 400 },
    { do: 'type', text: 'Hello from Glider 👋\nClaude Code is typing this.' }] });
  show('focus TextEdit, new doc, type, look', c, Date.now() - t);
  const area = c.map((x) => x.text || '').join('\n').split('\n').find((l) => /TextArea/.test(l));
  const ref = area && Number(area.match(/\[(\d+)\]/)[1]);
  if (ref) {
    t = Date.now();
    await callTool('point', { ref, kind: 'box', text: 'Typed by Glider', ttl: 5 });
    console.log(`--- point at [${ref}] (${Date.now() - t}ms)`);
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
