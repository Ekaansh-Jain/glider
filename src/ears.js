// From recognized speech to requests: when is a sentence finished, what may start before it is, and what is noise.
//
// The rule: Claude may start THINKING as soon as you pause, but nothing on your Mac is touched until the sentence is
// final (agent.js holds the hands at its gate). Only scrolling, volume, zoom and tab switching run on a pause.
'use strict';

/** Words only, for comparing two versions of a sentence. "YouTube." = "you tube". Nothing meaningful is dropped. */
const bare = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
const words = (s) => String(s).trim().split(/\s+/).filter(Boolean);

const UM = /^(?:um+|uh+|hmm+|mm+|ah+|er+)[.?!,]*$/i;
const FILLER = /^(um+|uh+|hmm+|mm+|ah+|so|so like|like|okay so|and|yeah so|haan|achha|hm+|अच्छा|हां|हम्म)[.?!,]*$/i;
const ASIDE = /^(yes|yeah|yep|ok|okay|sure|thanks|thank you|right|cool|nice|done|haan|han|achha)[.?!,]*$/i;
const ONE_WORD_OK = /^(yes|yeah|yep|no|nope|stop|cancel|ok|okay|sure|continue|done|thanks|haan|han|nahi|nahin|ruko|bas|हां|हाँ|नहीं|रुको|बस|ठीक)[.?!,]*$/i;

// A sentence that stops mid-thought is held for a moment and joined with what comes next.
const OPEN_ENDED = /(?:\.\.\.|…|,|\b(?:and|or|but|in|on|at|to|for|with|a|an|the|my|of|from|into|then|is|are|ki|ke|ka|aur|ko|se|mein|par|ya|go ?to|open|search(?: for)?|type|write|play|find|show me|put|move|can you|could you|would you|will you|can u|i want(?: you)?(?: to)?|i need(?: you)?(?: to)?|let'?s))[.,?]?$/i;
// … but these end that way and are whole: "zoom in", "turn it on", "what this is", "press play", "where I came from".
const WHOLE = /\b(?:(?:zoom|log|sign|check|fill|come|plug|go|tune|move)(?: \w+)? in|(?:turn|switch|put|keep|leave|play|carry|go|hold|move|try|log|sign) (?:(?:it|this|that|them|the \w+|\w+) )?on|(?:it|this|that|he|she|they|these|those|there|i|you|\w+s) (?:is|are)|(?:press|hit|click|tap|push|on) (?:open|search|play|find|move|type|write)|(?:what|which|who|where|whom)\b.* (?:to|for|with|from|of|in|on|at))[.,?]?$/i;
const incomplete = (t) => OPEN_ENDED.test(t) && !WHOLE.test(t);

class Ears {
  /**
   * @param o.agent      Agent
   * @param o.send       (text, {note}) => handle a finished request
   * @param o.instant    Instant or null
   * @param o.match      text → instant plan or null
   * @param o.canThink   text → false when something other than Claude will handle it (dictation, "stop watching" …)
   */
  constructor(o) {
    Object.assign(this, { log: () => {}, island: () => {}, onInstant: () => {}, canThink: () => true, autoscroll: null, paused: () => false }, o);
    this.early = null;    // { text, kind: 'claude' | 'instant', label } already started for the sentence being spoken
    this.held = null;     // { text, timer }
    this.timer = null; this.restarts = 0;
  }

  busy() { const t = this.agent.turn; return !!t && !t.provisional && !t.interrupted; }
  asked() { return !!this.agent.asked && Date.now() - this.agent.asked < 90e3; }

  /** Live words while you speak. */
  partial(text, { act = true } = {}) {
    const t = String(text || '').trim();
    clearTimeout(this.timer);
    clearTimeout(this.lost);
    if (!t) return;
    if (this.held) this.hold(this.held.text, 2500);   // you are going on: don't send the first half meanwhile
    // The recognizer never delivered the end of a sentence Claude is already thinking about: take it as it is.
    if (this.early?.kind === 'claude') this.lost = setTimeout(() => { if (this.early?.kind === 'claude') { this.early = null; this.agent.commit(); } }, 4000);
    if (!act || this.held || this.busy() || incomplete(t)) return;
    if (this.early?.kind === 'instant') return;
    if (this.early && bare(this.early.text) === bare(t)) return;
    const plan = this.instant && !this.asked() ? this.match(t) : null;
    if (plan) {
      if (!plan.harmless || this.early) return;   // it runs the moment the sentence is final
      this.timer = setTimeout(async () => {
        const mine = this.early = { text: t, kind: 'instant', label: plan.label };
        const r = await this.instant.handle(t).catch(() => null);
        if (r) this.onInstant(t, r); else if (this.early === mine) this.early = null;
      }, 350);
      return;
    }
    if (words(t).length < 3 || this.restarts >= 2 || !this.canThink(t)) return;
    this.timer = setTimeout(() => {
      if (this.busy()) return;
      if (this.early) this.restarts++;
      this.early = { text: t, kind: 'claude' };
      this.log(`   (thinking already: “${t}”)`);
      this.agent.say(t, { provisional: true });
    }, 450);
  }

  hold(text, ms) {
    clearTimeout(this.held?.timer);
    this.held = { text, timer: setTimeout(() => { this.held = null; this.finish(text, {}, true); }, ms) };
  }

  /** The recognizer says the sentence is over. */
  utterance(e) {
    clearTimeout(this.timer); clearTimeout(this.lost);
    let text = String(e.text || '').trim();
    this.restarts = 0;
    if (this.scrolling(text)) return;
    let note = '';
    const early = this.early; this.early = null;
    if (early?.kind === 'instant' && !this.held) {
      const a = bare(early.text), b = bare(text);
      if (a.startsWith(b)) return;                 // the same sentence, already done
      if (b.startsWith(a)) {
        const rest = words(text).slice(words(early.text).length).join(' ').replace(/^(?:and then|and|then)\s+/i, '').trim();
        if (!rest || FILLER.test(rest)) return;
        if (this.match(rest)) text = rest;         // "next tab … and scroll down"
        else note = `[The first part is already done: ${early.label}.]`;
      }
    }
    if (this.held) { clearTimeout(this.held.timer); text = `${this.held.text} ${text}`; this.held = null; }
    this.finish(text, { ...e, note, early: early?.kind === 'claude' ? early : null });
  }

  finish(text, e = {}, final = false) {
    const asked = this.asked(), busy = this.busy();
    const drop = (why) => { if (e.early) this.agent.dropProvisional(); if (why) this.log(`   (ignored “${text}”: ${why})`); };
    if (!text || (asked ? UM : FILLER).test(text)) return drop('');
    if (!final && incomplete(text) && words(text).length < 40) {
      this.agent.dropProvisional();
      this.hold(text.replace(/(\.\.\.|…)$/, '').trim(), 1600);
      this.island({ phase: 'hearing', text: text + ' …' });
      return;
    }
    if (!asked && !busy) {
      // A lone "yes / okay / thanks" when nothing was asked is an aside (or audio playing), not a request.
      if (ASIDE.test(text) && !this.paused()) return drop('nothing was asked');
      if (!/\s/.test(text) && !ONE_WORD_OK.test(text) && !this.isCommand(text)) {
        // A lone app or site name ("Chrome", "YouTube") means open it; any other lone word is probably noise.
        const word = text.replace(/[.!?,]/g, '');
        if (word && this.match(`open ${word}`)) return this.send(`open ${word}`, {});
        return drop('sounds like background noise');
      }
    }
    // When the English and Hindi recognizers disagree, Claude gets both and works out what was meant.
    const others = (e.candidates || []).filter((c) => c.lang !== e.lang && c.text && bare(c.text) !== bare(text));
    const note = [e.note, others.length ? `[${others.map((c) => `The ${c.lang} recognizer heard: "${c.text}"`).join('; ')}]` : ''].filter(Boolean).join('\n');
    // Claude is already on exactly this sentence: let it go ahead. One different word ("no") and it starts over.
    const same = !!e.early && !note && this.agent.turn?.provisional && bare(e.early.text) === bare(text);
    this.send(text, { note, started: same });
  }

  /** While auto-scrolling: "stop" stops, "slower" / "faster" adjust it; anything else stops it and is then handled. */
  scrolling(text) {
    const a = this.autoscroll, STOP = /^(ok |okay )?(stop|that'?s enough|enough|bas|ruko|stop (?:it|this|that|scrolling)|pause|hold on|wait)$/;
    const said = String(text).toLowerCase().replace(/[^\p{L}' ]/gu, '').trim();
    // "Next one when it ends": the videos talk too, so only "stop" ends it here. Doing something else ends it as well.
    if (a?.next?.timer && STOP.test(said) && !this.busy()) { a.next.stop(); this.island({ phase: 'done', text: 'Stopped' }); return true; }
    if (!a?.timer) return false;
    if (this.early?.kind === 'instant' && bare(text).startsWith(bare(this.early.text))) return false;   // the sentence that started it
    const w = said;
    if (STOP.test(w)) { a.stop(); this.island({ phase: 'done', text: 'Stopped scrolling' }); return true; }
    if (/^(slower|slow down|more slowly|slowly)$/.test(w)) { a.px = Math.max(1, Math.round(a.px / 2)); this.log('   ↕︎ slower'); return true; }
    if (/^(faster|speed up|quicker|more)$/.test(w)) { a.px = Math.min(30, a.px * 2); this.log('   ↕︎ faster'); return true; }
    a.stop();
    return false;
  }
}
module.exports = { Ears, incomplete, bare };
