'use strict';
const { callTool } = require('../src/mcp');
const txt = (c) => c.filter((x) => x.type === 'text').map((x) => x.text).join('\n');
const refOf = (c, re) => { const l = txt(c).split('\n').find((x) => re.test(x)); return l && Number(l.match(/\[(\d+)\]/)[1]); };
(async () => {
  let t = Date.now();
  let c = await callTool('act', { steps: [{ do: 'focus_app', name: 'TextEdit' }] });
  const bold = refOf(c, /"bold"/);
  t = Date.now();
  c = await callTool('act', { steps: [{ do: 'click', ref: bold }] });
  console.log(`--- click bold (${Date.now() - t}ms):`, txt(c).split('\n').find((l) => /"bold"/.test(l)));

  t = Date.now();
  c = await callTool('act', { steps: [{ do: 'focus_app', name: 'Google Chrome' }, { do: 'key', combo: 'cmd+t' }, { do: 'wait', ms: 300 },
    { do: 'type', text: 'example.com\n' }, { do: 'wait', ms: 1500 }] });
  console.log(`--- chrome new tab → example.com, look (${Date.now() - t}ms)\n` + txt(c).split('\n').slice(5).join('\n'));
  const link = refOf(c, /Link/);
  if (link) {
    t = Date.now();
    c = await callTool('act', { steps: [{ do: 'click', ref: link }, { do: 'wait', ms: 1500 }] });
    console.log(`--- click link [${link}] (${Date.now() - t}ms)\n` + txt(c).split('\n').slice(5, 18).join('\n'));
  }
  await callTool('act', { steps: [{ do: 'key', combo: 'cmd+w' }], look_after: false });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
