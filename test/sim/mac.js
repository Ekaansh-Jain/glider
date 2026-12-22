// The simulated Glider.app: same unix-socket protocol as native/main.swift, backed by World instead of your screen.
// look: 'old' = what the helper did before (breadth first, silently cut at max, numbers restart at 1 every read)
//       'new' = what native/main.swift does now (page content first, reading order, says what was cut, numbers never reused)
'use strict';
const net = require('net'), fs = require('fs'), path = require('path');
const INTER = /Button|TextField|TextArea|Link|CheckBox|MenuItem|ComboBox|Cell|Row|Tab|Slider/;
const PROTECTED = /^(system settings|terminal|claude)$/i;

class Mac {
  constructor(world, home, look = 'new') { this.w = world; this.mode = look; this.refs = new Map(); this.list = []; this.seq = 0; this.next = 1; this.socks = new Set(); this.calls = []; this.expected = null; this.island = []; this.bg = null;
    fs.mkdirSync(path.join(home, '.glider'), { recursive: true }); this.sock = path.join(home, '.glider', 'glider.sock'); fs.rmSync(this.sock, { force: true });
    this.server = net.createServer((c) => { this.socks.add(c); let b = ''; c.setEncoding('utf8'); c.on('error', () => {}); c.on('close', () => this.socks.delete(c));
      c.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); this.handle(m, c); } }); });
  }
  listen() { return new Promise((r) => this.server.listen(this.sock, r)); }
  emit(event, data = {}) { for (const s of this.socks) s.write(JSON.stringify({ event, ...data }) + '\n'); }
  async handle(m, c) {
    let result, error;
    this.lastCall = /^(look|click|double_click|right_click|press|type|key|scroll|drag|find|focus_app|sim_open|confirm|windows|context|set_clipboard)$/.test(m.method) ? Date.now() : this.lastCall;
    try { result = await this.do(m.method, m.params || {}); if (result?.error) error = result.error; } catch (e) { error = e.message; }
    if (process.env.SIM_TRACE && !/island|fingerprint|sysaudio|audio/.test(m.method)) console.log('      ·', m.method, JSON.stringify(m.params).slice(0, 150), error ? '✗ ' + error : '');
    try { c.write(JSON.stringify(error ? { id: m.id, error } : { id: m.id, result: result ?? { ok: true } }) + '\n'); } catch {}
  }
  target(p) { return p?.app ? this.w.wins.find((x) => x.app.toLowerCase().includes(p.app.toLowerCase())) || null : this.bg ? this.w.appWin(this.bg) || this.w.front : this.w.front; }
  line(n, e, focus) { return `[${n}] ${e.role}${e.label ? ` "${e.label}"` : ''}${e.value !== undefined && e.value !== '' ? ` value="${String(e.value).slice(0, 120)}"` : ''}${e.id === focus ? ' (focused)' : ''}${e.selected ? ' (selected)' : ''}${e.disabled ? ' (disabled)' : ''} @${e.x},${e.y}`; }
  look(p) {
    const w = this.target(p), others = this.w.running.filter((a) => a !== w?.app).join(', ');
    if (!w) return { tree: `App: Finder\nOther running apps: ${others}`, count: 0 };
    const v = this.w.view(w), max = p.max || 250;
    if (v.protected || v.private) return { tree: `App: ${w.app} (${v.protected ? 'protected' : 'private'}: its contents are hidden and Glider will not operate it)\nOther running apps: ${others}`, count: 0, app: w.app, protected: v.protected, private: v.private };
    let els = this.w.els(w), cut = 0;
    const keep = p.keep_refs === true; let lines;
    if (this.mode === 'old') {
      els = els.slice().sort((a, b) => a.depth - b.depth).slice(0, max);
      if (!keep) { this.list = els; this.seq++; }
      lines = els.map((e, i) => this.line(i + 1, e, w.focus));
    } else {
      const ui = els.filter((e) => e.native), body = els.filter((e) => !e.native), tabs = ui.filter((e) => /TabButton/.test(e.role)), addr = ui.filter((e) => e.addr), rest = ui.filter((e) => !tabs.includes(e) && !e.addr && e.label !== 'Close');
      const shown = body.slice(0, max); cut = body.length - shown.length;
      const num = (e) => { const n = keep ? 0 : this.next++; if (!keep) this.refs.set(n, e); return n; };
      if (!keep) { this.seq++; for (const k of this.refs.keys()) if (k < this.next - 3000) this.refs.delete(k); }
      lines = [...shown.map((e) => this.line(num(e), e, w.focus)), ...(cut ? [`(+${cut} more on screen, NOT listed here: look with max:${body.length + 20}, or act by label)`] : []),
        ...(tabs.length ? ['Browser: ' + addr.map((e) => this.line(num(e), e, w.focus)).join(''), 'Tabs: ' + tabs.map((e, i) => `[${num(e)}] ${String(e.label).slice(0, 40)}${i === w.tab ? ' (current)' : ''}`).join(' · '), 'Browser buttons: ' + rest.slice(0, 24).map((e) => `[${num(e)}] ${e.label}`).join(' · ')] : [])];
      if (w.tabs && v.loading) return { ...this.head(w, v, others), tree: this.head(w, v, others).tree + '\n(The web page itself could not be read yet: it is still loading or blank. What follows is only the browser\'s own buttons.)\n' + lines.join('\n'), count: lines.length, page_missing: true };
    }
    const f = this.w.els(w).find((e) => e.id === w.focus);
    const head = `App: ${w.app} | Window: ${v.title}\nOther running apps: ${others}\nScreen: 1440x900 points. Coordinates are screen points; ${this.mode === 'old' ? `[n] refs belong to read #${this.seq} and are valid until the next look.` : 'Listed in reading order. [n] numbers are never reused.'}\nKeyboard focus: ${f ? `${f.role} "${f.label}"` : 'none (typed text may go nowhere: click a field first)'}`;
    return { tree: head + '\n' + (lines.length ? lines.join('\n') : v.loading ? '(The page is still loading.)' : '(No accessibility elements found: this app may not expose them. Use image:true.)'), count: Math.max(lines.length, v.loading ? 9 : 0), app: w.app, page: w.tabs ? w.tabs[w.tab]?.url : '', window: v.title };
  }
  head(w, v, others) { return { tree: `App: ${w.app} | Window: ${v.title}\nOther running apps: ${others}\nScreen: 1440x900 points. Listed in reading order. [n] numbers are never reused.`, app: w.app, page: '', window: v.title }; }
  resolve(p) {
    if (p.ref !== undefined) {
      const e = this.mode === 'old' ? this.list[p.ref - 1] : this.refs.get(p.ref);
      if (!e) throw new Error(`stale_ref: [${p.ref}] is not in the latest screen read. Look again.`);
      const now = this.w.wins.flatMap((w) => this.w.els(w)).find((x) => x.key === e.key);
      if (!now) throw new Error(`stale_ref: [${p.ref}] is gone (the screen changed). Look again.`);
      if (this.mode !== 'old' && now.label !== e.label && !e.edit && now.label && e.label) throw new Error(`stale_ref: [${p.ref}] was "${e.label}" and is now "${now.label}". Look again.`);
      if (this.mode !== 'old' && this.target() && now.wid !== undefined && this.w.wins.find((x) => x.id === now.wid)?.app !== this.target().app) throw new Error(`not_in_front: [${p.ref}] is in ${this.w.wins.find((x) => x.id === now.wid).app}, but ${this.w.front.app} is in front. Set where to that window (w…) first, or to background if the user asked for that.`);
      if (now.disabled) throw new Error(`disabled: [${p.ref}] is greyed out right now. Something else must happen first (fill a field, wait for loading).`);
      return now;
    }
    if (p.x !== undefined) return this.w.els().find((e) => Math.abs(e.x - p.x) < 12 && Math.abs(e.y - p.y) < 9);
    throw new Error('need a valid ref (call look again, refs go stale) or x,y');
  }
  guard() { const w = this.bg ? this.w.appWin(this.bg) : this.w.front; const v = this.w.view(w); if (v.protected || PROTECTED.test(w?.app || '')) throw new Error(`${w.app} is protected: Glider never operates system settings, permission or security prompts, terminals, password managers or Claude itself. Stop and ask the user to handle it.`); }
  inBg(fn) { if (!this.bg || this.w.front?.app === this.bg) return fn(); const prev = this.w.front; const t = this.w.appWin(this.bg); if (!t) throw new Error('no background app'); const order = this.w.wins; this.w.raise(t); try { return fn(); } finally { this.w.wins = [prev, ...this.w.wins.filter((x) => x !== prev)]; this.w.log('BG ' + this.bg); void order; } }
  async do(method, p) {
    const w = this.w, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    switch (method) {
      case 'status': return { version: 'sim', accessibility: 'granted', screen_recording: 'granted', microphone: 'granted', speech: 'granted', input_watch: true, input_monitoring: 'granted' };
      case 'listen': return { mic: 'sim', languages: ['en-US'], available: ['en-US'], on_device: true };
      case 'sysaudio': return { running: false, level: 0 }; case 'audio': return { volume: 0.5 };
      case 'look': return this.look(p);
      case 'focus_info': { const f = this.target(), v = w.view(f), e = f && w.els(f).find((x) => x.id === f.focus); return !e ? { app: f?.app, window: v.title, none: true } : { app: f.app, window: v.title, role: 'AX' + e.role.split('/')[0], label: e.label, editable: !!(e.edit || e.addr || e.focusedNow) }; }
      case 'describe': { const e = this.resolve(p); return { role: 'AX' + e.role.split('/')[0], name: e.label || '' }; }
      case 'approved': { const ok = Date.now() - (this.okAt || 0) < 45000; if (p.consume) this.okAt = 0; return { ok_to_go: ok }; }
      case 'fingerprint': { const f = this.target(); const e = f && w.els(f).find((x) => x.id === f.focus); return { fp: JSON.stringify([w.front?.id, w.view(f).title, f?.focus, String(e?.value ?? '').slice(0, 60), w.wins.length, f?.tabs?.length, f?.tabs?.[f.tab]?.url, w.els(f).length, this.mode === 'new' && p.deep ? w.els(f).map((x) => x.label + x.value + !!x.selected).join() : '']) }; }
      case 'click': case 'double_click': case 'triple_click': case 'right_click': return this.inBg(() => { this.guard(); const e = this.resolve(p); w.log(`${method.toUpperCase()} ${e?.label || '(nothing)'} in ${w.front?.app}#${w.front?.id}`); if (method !== 'right_click') w.hit(e, method === 'double_click' ? 2 : 1); if (method === 'triple_click') w.front.allSel = true; return { ok: true }; });
      case 'press': return this.inBg(() => { this.guard(); const e = this.resolve(p); if (p.native_only && e.web) throw new Error('web content: needs a real click'); if (p.native_only && w.front.tabs) throw new Error('Chromium/Electron app: needs a real click'); w.log(`PRESS ${e.label} in ${w.front?.app}`); w.hit(e); return { ok: true, background: true }; });
      case 'type': return this.inBg(() => { this.guard(); w.log(`TYPE ${p.text}`); w.type(p.text); return { ok: true }; });
      case 'key': return this.inBg(() => { this.guard(); if (/^(cmd\+q|cmd\+shift\+q)$/.test(p.combo)) throw new Error(`${p.combo} is not allowed`); w.key(p.combo); return { ok: true }; });
      case 'scroll': return this.inBg(() => { this.guard(); w.scroll(p.dy ?? 400); return { ok: true }; });
      case 'move': return { ok: true };
      case 'drag': return this.inBg(() => { const a = this.resolve(p), b = w.els().find((e) => Math.abs(e.x - p.to_x) < 12 && Math.abs(e.y - p.to_y) < 9); w.drag(a, b); return { ok: true }; });
      case 'find': {
        const q = String(p.label || '').toLowerCase().trim(), role = p.role && p.role.replace(/^AX/, ''), t0 = Date.now();
        for (;;) {
          let best = 0, hits = [];
          for (const e of w.els(this.target())) { const texts = [e.label, e.role === 'StaticText' ? e.value : null].filter(Boolean).map((x) => String(x).toLowerCase()); if (role && !e.role.startsWith(role)) continue; let s = texts.includes(q) ? 3 : texts.some((x) => x.includes(q)) ? 1 : 0; if (s && INTER.test(e.role)) s += 2; if (s > best) { best = s; hits = [e]; } else if (s && s === best) hits.push(e); }
          if (hits.length > 1 && this.mode !== 'old') { const near = (e) => { const L = w.els(this.target()), k = L.findIndex((x) => x.key === e.key); for (let q = k - 1; q >= 0; q--) if (/Link|Heading|Row/.test(L[q].role) && L[q].label !== e.label) return L[q].label; return ''; }; throw new Error(`${hits.length} things match "${p.label}": ${hits.slice(0, 6).map((e) => { const n = this.next++; this.refs.set(n, e); return `[${n}] ${e.role} "${e.label}"${near(e) ? ` after "${near(e)}"` : ''}`; }).join('; ')}. Nothing was clicked: use the right [ref].`); }
          if (hits.length > 1) throw new Error(`${hits.length} elements match "${p.label}" (${hits.slice(0, 6).map((e) => this.mode === 'old' ? `@${e.x},${e.y}` : `${e.role} "${e.label}" @${e.x},${e.y}`).join(' ')}), so nothing was clicked. Use look and pick the right [ref], or give x,y.`);
          if (hits.length) { const e = hits[0]; let n; if (this.mode === 'old') { this.list.push(e); n = this.list.length; } else { n = this.next++; this.refs.set(n, e); } return { x: e.x, y: e.y, ref: n, role: 'AX' + e.role.split('/')[0], ...(this.mode === 'old' ? {} : { name: e.label || e.value, exact: best >= 3 }) }; }
          if (Date.now() - t0 > (p.timeout || 3) * 1000) throw new Error(`no element labelled "${p.label}" in ${w.front?.app} (waited ${p.timeout || 3}s)`);
          await sleep(100);
        }
      }
      case 'focus_app': { this.bg = null; const a = w.focusApp(p.name); if (w.view().protected) return { ok: true, note: `${a} is in front now. It is protected, so you cannot click or type in it.` }; return { ok: true, app: a }; }
      case 'bg_target': { if (p.off) { this.bg = null; return { ok: true }; } const n = p.browser ? 'Google Chrome' : p.name; const x = w.wins.find((q) => q.app.toLowerCase().includes(String(n).toLowerCase())); if (!x) throw new Error(`${n} is not running`); this.bg = x.app; return { ok: true, app: x.app }; }
      case 'adopt_front': { const v = w.view(); if (v.protected) throw new Error('protected'); this.bg = null; return { ok: true, app: w.front?.app }; }
      case 'browser_hint': return { name: w.wins.find((x) => x.tabs)?.app || 'Google Chrome' };
      case 'sim_open': { await sleep(120); const bg = p.bg; const app = p.app || 'Google Chrome'; let x = w.wins.find((q) => q.app === app && q.tabs); const prev = w.front; if (!x) x = w.open(app, { url: p.url }); else { w.raise(x); w.addTab(x, p.url); } w.log(`OPEN ${p.url}`); if (bg && prev) w.raise(prev); return { ok: true }; }
      case 'sim_script': { const u = p.script.match(/set URL of t to "([^"]+)"/); if (u) { const x = w.front?.tabs ? w.front : w.wins.find((q) => q.tabs); const t = x?.tabs[x.tab]; if (t?.url === 'https://newtab/') { w.nav(t, u[1]); w.log(`OPEN ${u[1]}`); return { out: 'yes' }; } return { out: 'no' }; } const vol = p.script.match(/\+ (-?\d+)/); w.log(vol ? `VOLUME ${vol[1]}` : `SCRIPT ${p.script.slice(0, 60)}`); return {}; }
      case 'sim_worker': w.log('WORKER ' + p.prompt.slice(0, 400)); return {};
      case 'context': return { ...(w.sel ? { selected_text: w.sel } : {}), ...(w.clip ? { clipboard_text: w.clip } : {}) };
      case 'set_clipboard': w.clip = p.text; return { ok: true };
      case 'confirm': w.confirms.push(p.message); await sleep(300); this.okAt = w.confirmAnswer ? Date.now() : 0; return { approved: w.confirmAnswer };
      case 'mark': w.marks.push({ text: p.text, el: p.ref !== undefined ? this.resolve(p)?.label : `${p.x},${p.y}` }); return { ok: true };
      case 'pointer_info': return w.pointer || { none: true };
      case 'pin': { const id = 'p1'; if (p.action === 'unpin') return {}; const f = () => { const t = w.wins.find((x) => x.tabs); return t && w.els(t).find((e) => e.id === 'pp'); }; const e = f(); return p.action === 'read' ? { alive: !!e, text: e?.value } : e ? { id, app: 'Google Chrome', text: e.value, role: 'StaticText' } : { error: 'nothing to pin there' }; }
      case 'windows': {
        const L = w.wins; if ((p.action || 'list') === 'list') { this.wl = L.slice(); return { text: L.map((x, i) => `[w${this.mode === 'old' ? i + 1 : x.id}]${this.mode !== 'old' && !i ? ' (front)' : ''} ${x.app} — "${w.view(x).title}"${x.min ? ' (minimized)' : ` @${x.frame[0]},${x.frame[1]} ${x.frame[2]}×${x.frame[3]}`}`).join('\n'), count: L.length }; }
        let t = p.windows?.length ? p.windows.map((i) => this.mode === 'old' ? (this.wl || L)[i - 1] : L.find((x) => x.id === i)).filter(Boolean) : L.filter((x) => !p.apps?.length || p.apps.some((a) => x.app.toLowerCase().includes(a.toLowerCase()))); if (p.layout !== 'restore') t = t.filter((x) => !x.min || p.windows); if (p.limit) t = t.slice(0, p.limit); if (!t.length) throw new Error('no matching windows');
        const l = p.layout || 'grid', W = 1440, H = 860, half = { left: [0, 33, W / 2, H], right: [W / 2, 33, W / 2, H], top: [0, 33, W, H / 2], bottom: [0, 33 + H / 2, W, H / 2], 'top-left': [0, 33, W / 2, H / 2], 'top-right': [W / 2, 33, W / 2, H / 2], 'bottom-left': [0, 33 + H / 2, W / 2, H / 2], 'bottom-right': [W / 2, 33 + H / 2, W / 2, H / 2], maximize: [0, 33, W, H] };
        if (l === 'focus') { w.raise(t[0]); return { ok: true, front: `${t[0].app}: ${w.view(t[0]).title}` }; }
        const cols = l === 'columns' ? t.length : l === 'rows' ? 1 : Math.ceil(Math.sqrt(t.length));
        t.forEach((x, i) => { if (l === 'minimize') x.min = true; else if (l === 'restore') x.min = false; else x.frame = half[l] || [(i % cols) * (W / cols), 33 + Math.floor(i / cols) * (H / Math.ceil(t.length / cols)), W / cols, H / Math.ceil(t.length / cols)]; x.layout = l; });
        if (l === 'minimize') w.wins = [...L.filter((x) => !x.min), ...L.filter((x) => x.min)];
        w.log(`WINDOWS ${l} ${t.map((x) => x.app + '#' + x.id).join(',')}`); return { ok: true, arranged: t.length, apps: [...new Set(t.map((x) => x.app))], layout: l };
      }
      case 'tabs': return { tabs: w.els().filter((e) => /TabButton/.test(e.role)).map((e) => ({ title: e.label, x: e.x, y: e.y })), app: w.front?.app };
      case 'island': this.island.push(p); if (p.bubble || p.pick) w.cards.push(p); return { ok: true };
      default: return { ok: true };
    }
  }
}
module.exports = { Mac };
