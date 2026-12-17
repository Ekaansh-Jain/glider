'use strict';
const { callTool } = require('../src/mcp');
const txt = (c) => c.filter((x) => x.type === 'text').map((x) => x.text).join('\n');
// Only print page content lines, not the user's other tabs/bookmarks.
const page = (c) => txt(c).split('\n').filter((l) => /Example|Learn more|IANA|documentation|Address and search/i.test(l)).join('\n');
(async () => {
  let t = Date.now();
  let c = await callTool('act', { steps: [{ do: 'focus_app', name: 'Google Chrome' }, { do: 'key', combo: 'cmd+t' }, { do: 'wait', ms: 400 },
    { do: 'type', text: 'example.com\n' }, { do: 'wait', ms: 1500 }] });
  const n = txt(c).split('\n').filter((l) => /^\[\d+\]/.test(l)).length;
  console.log(`--- new tab → example.com + look: ${Date.now() - t}ms total (incl. 1.9s of waits), ${n} elements\n${page(c)}`);
  const linkLine = txt(c).split('\n').find((l) => /Link.*(Learn more|More information)/i.test(l));
  if (linkLine) {
    const ref = Number(linkLine.match(/\[(\d+)\]/)[1]);
    await callTool('point', { ref, kind: 'circle', text: 'Glider found this link', ttl: 3 });
    t = Date.now();
    c = await callTool('act', { steps: [{ do: 'click', ref }, { do: 'wait', ms: 2000 }] });
    console.log(`--- click [${ref}] + look: ${Date.now() - t}ms (incl. 2s wait)\n${page(c).split('\n').slice(0, 6).join('\n')}`);
  }
  t = Date.now();
  c = await callTool('look', { image: true, max: 5 });
  const img = c.find((x) => x.type === 'image');
  console.log(`--- screenshot: ${img ? Math.round(img.data.length * 0.75 / 1024) + ' KB in ' + (Date.now() - t) + 'ms' : txt(c).split('\n').pop()}`);
  await callTool('act', { steps: [{ do: 'key', combo: 'cmd+w' }], look_after: false });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
