// Server-side terminal UI for apx sessions. Everything a person sees in apxc is drawn here and
// streamed to their terminal; apxc only forwards keys and shows the bytes. Styled after the
// Selkies Forge terminal: gradient banner, ↑↓ menus with a ❯ cursor, ✔ ! ✘ status lines.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LOGO = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'logo.txt'), 'utf8').replace(/\s+$/, '').split('\n');
const ESC = '\x1b[';
export const C = {
  reset: '\x1b[0m', b: '\x1b[1m', dim: '\x1b[2m', it: '\x1b[3m', ul: '\x1b[4m', inv: '\x1b[7m',
  wht: '\x1b[97m', gry: '\x1b[37m', dgry: '\x1b[90m', grn: '\x1b[92m', red: '\x1b[91m', yel: '\x1b[93m', cya: '\x1b[96m',
  hide: '\x1b[?25l', show: '\x1b[?25h', clrl: '\r\x1b[2K',
};

// strip ANSI + measure (wide emoji count as 2)
export const plain = (s) => String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
export function width(s) { let w = 0; for (const ch of plain(s)) { const c = ch.codePointAt(0); w += c >= 0x1100 && (c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0x1f300 && c <= 0x1faff)) ? 2 : (c < 32 ? 0 : 1); } return w; }
export function cut(s, n) { s = String(s ?? '').replace(/[\x00-\x1f\x7f]/g, ' '); let out = '', w = 0; for (const ch of s) { const cw = width(ch); if (w + cw > n) return out.slice(0, Math.max(0, out.length - 1)) + '…'; out += ch; w += cw; } return out; }
export function wrap(s, n) {
  const lines = [];
  for (const para of String(s ?? '').replace(/\r/g, '').split('\n')) {
    let line = '';
    for (const word of para.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').split(/(\s+)/)) {
      if (width(line + word) > n) { if (line.trim()) lines.push(line.replace(/\s+$/, '')); line = word.trimStart(); while (width(line) > n) { lines.push(line.slice(0, n)); line = line.slice(n); } }
      else line += word;
    }
    lines.push(line.replace(/\s+$/, ''));
  }
  return lines;
}
// sanitize anything other people wrote before it reaches a terminal (no escape sequences)
export const safe = (s) => String(s ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

// grey → white gradient, per column (truecolor)
function grad(text, i0 = 0, total = 80) {
  let out = '', i = i0;
  for (const ch of text) { const t = Math.min(1, i / Math.max(1, total)); const v = Math.round(110 + 145 * t); out += ch === ' ' ? ' ' : `\x1b[38;2;${v};${v};${v}m${ch}`; i++; }
  return out + C.reset;
}

export class Term {
  constructor(send, { cols = 80, rows = 24 } = {}) {
    this.send = send; this.cols = cols; this.rows = rows;
    this.keys = []; this.waiter = null; this.events = []; this.closed = false; this.onResize = null;
  }
  write(s) { if (!this.closed) this.send(s.replace(/(?<!\r)\n/g, '\r\n')); }
  resize(c, r) { this.cols = Math.max(20, c || 80); this.rows = Math.max(8, r || 24); this.onResize?.(); this.#wake({ type: 'resize' }); }
  close() { this.closed = true; this.#wake({ type: 'closed' }); }

  // raw input bytes → key names
  feed(buf) {
    const s = buf.toString('utf8');
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === '\x1b') {
        const rest = s.slice(i);
        const m = /^\x1b\[(\d*)(;\d+)?([A-Za-z~])/.exec(rest) || /^\x1bO([A-D])/.exec(rest);
        if (m) {
          const k = m[3] ? { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'shift-tab', '~': { 1: 'home', 3: 'delete', 4: 'end', 5: 'pgup', 6: 'pgdn', 7: 'home', 8: 'end' }[m[1]] }[m[3]] : { A: 'up', B: 'down', C: 'right', D: 'left' }[m[1]];
          this.#key(k || 'unknown'); i += m[0].length; continue;
        }
        this.#key('esc'); i++; continue;
      }
      if (c === '\r' || c === '\n') { this.#key('enter'); i++; if (c === '\r' && s[i] === '\n') i++; continue; }
      if (c === '\x7f' || c === '\b') { this.#key('backspace'); i++; continue; }
      if (c === '\t') { this.#key('tab'); i++; continue; }
      if (c === '\x03') { this.#key('ctrl-c'); i++; continue; }
      if (c === '\x04') { this.#key('ctrl-d'); i++; continue; }
      if (c === '\x15') { this.#key('ctrl-u'); i++; continue; }
      if (c < ' ') { i++; continue; }
      const cp = s.codePointAt(i); const ch = String.fromCodePoint(cp);
      this.#key(ch); i += ch.length;
    }
  }
  #key(k) { this.#wake({ type: 'key', key: k }); }
  #wake(ev) { if (this.waiter) { const w = this.waiter; this.waiter = null; w(ev); } else if (ev.type !== 'resize' || !this.events.some((e) => e.type === 'resize')) this.events.push(ev); }
  // live screens (chat) push their own events in here
  poke(ev) { this.#wake({ type: 'event', ...ev }); }
  next() { if (this.events.length) return Promise.resolve(this.events.shift()); if (this.closed) return Promise.resolve({ type: 'closed' }); return new Promise((r) => { this.waiter = r; }); }
  async key() { for (;;) { const e = await this.next(); if (e.type === 'closed') throw new Closed(); if (e.type === 'key') return e.key; } }

  /* ---------- drawing ---------- */
  clear() { this.write(C.hide + '\x1b[2J\x1b[3J\x1b[H'); }
  banner(sub) {
    const w = Math.max(...LOGO.map((l) => width(l)));
    if (this.cols >= w + 4) { this.write('\n'); LOGO.forEach((l) => this.write('  ' + grad(l, 0, w) + '\n')); }
    else this.write('\n  ' + grad('▲ A N T I P L E X', 0, 18) + '\n');
    this.write(`  ${C.dgry}${sub || 'apx'}${C.reset}\n\n`);
  }
  header(title, sub) {
    this.clear();
    this.write(`\n  ${grad('▲ ANTIPLEX', 0, 10)}  ${C.dgry}·${C.reset}  ${C.b}${C.wht}${title}${C.reset}\n`);
    if (sub) this.write(`  ${C.dgry}${cut(sub, this.cols - 4)}${C.reset}\n`);
    this.rule();
  }
  rule() { this.write(`  ${C.dgry}${'─'.repeat(Math.max(10, Math.min(this.cols - 4, 76)))}${C.reset}\n`); }
  ok(s) { this.write(`  ${C.grn}✔${C.reset} ${s}\n`); }
  warn(s) { this.write(`  ${C.yel}!${C.reset} ${s}\n`); }
  bad(s) { this.write(`  ${C.red}✘${C.reset} ${s}\n`); }
  info(s) { this.write(`  ${C.dgry}·${C.reset} ${s}\n`); }

  /* ---------- widgets ---------- */
  // items: [{ label, hint, value, disabled }]. Returns value, or null for back (q / esc / ←).
  async menu(title, items, { sub, top, start = 0, back = true } = {}) {
    let sel = Math.min(start, Math.max(0, items.length - 1));
    while (items[sel]?.disabled && sel < items.length - 1) sel++;
    for (;;) {
      this.header(title, sub);
      if (top) top();
      const room = Math.max(3, this.rows - 9 - (top ? 6 : 0));
      const off = Math.max(0, Math.min(sel - Math.floor(room / 2), items.length - room));
      this.write(`  ${C.dgry}↑↓ move · enter choose${back ? ' · q back' : ''}${C.reset}\n\n`);
      if (!items.length) this.write(`    ${C.dgry}(nothing here yet)${C.reset}\n`);
      items.slice(off, off + room).forEach((it, j) => {
        const i = off + j, lw = Math.min(40, Math.max(18, this.cols - 30));
        const lab = cut(it.label, lw).padEnd(lw + (String(it.label).length - width(cut(it.label, lw))));
        const hint = it.hint ? cut(it.hint, Math.max(8, this.cols - lw - 10)) : '';
        if (i === sel) this.write(`  ${C.wht}❯${C.reset} ${C.b}${C.wht}${lab}${C.reset} ${C.gry}${hint}${C.reset}\n`);
        else this.write(`    ${it.disabled ? C.dgry : ''}${lab}${C.reset} ${C.dgry}${hint}${C.reset}\n`);
      });
      if (items.length > room) this.write(`\n  ${C.dgry}${sel + 1} of ${items.length}${C.reset}\n`);
      const k = await this.key();
      const move = (d) => { let n = sel; do { n = Math.max(0, Math.min(items.length - 1, n + d)); } while (items[n]?.disabled && n > 0 && n < items.length - 1); if (!items[n]?.disabled) sel = n; };
      if (k === 'up' || k === 'k') move(-1);
      else if (k === 'down' || k === 'j' || k === 'tab') move(1);
      else if (k === 'pgup') move(-room); else if (k === 'pgdn') move(room);
      else if (k === 'home') sel = 0; else if (k === 'end') sel = items.length - 1;
      else if (k === 'enter' || k === 'right') { if (items[sel] && !items[sel].disabled) return items[sel].value; }
      else if (back && (k === 'q' || k === 'esc' || k === 'left' || k === 'backspace')) return null;
      else if (/^[1-9]$/.test(k) && items[+k - 1] && !items[+k - 1].disabled) return items[+k - 1].value;
      else if (k === 'ctrl-c') throw new Closed();
    }
  }

  // one-line text field at the cursor; null when cancelled with Esc
  async input(label, { mask = false, max = 500, value = '', hint } = {}) {
    let v = value;
    const draw = () => {
      const shown = mask ? '•'.repeat([...v].length) : v;
      const room = Math.max(10, this.cols - width(label) - 8);
      const tail = width(shown) > room ? '…' + [...shown].slice(-(room - 1)).join('') : shown;
      this.write(`${C.clrl}  ${C.b}${label}${C.reset} ${tail}${C.show}`);
    };
    if (hint) this.write(`  ${C.dgry}${hint}${C.reset}\n`);
    draw();
    for (;;) {
      const k = await this.key();
      if (k === 'enter') { this.write(C.hide + '\n'); return v; }
      if (k === 'esc') { this.write(C.hide + '\n'); return null; }
      if (k === 'ctrl-c') throw new Closed();
      if (k === 'backspace') v = [...v].slice(0, -1).join('');
      else if (k === 'ctrl-u') v = '';
      else if (k.length && [...k].length === 1 && [...v].length < max) v += k;
      draw();
    }
  }
  async confirm(q, def = false) {
    this.write(`  ${C.b}${q}${C.reset} ${C.dgry}(${def ? 'Y/n' : 'y/N'})${C.reset} ${C.show}`);
    for (;;) {
      const k = await this.key();
      if (k === 'y' || k === 'Y') { this.write('y' + C.hide + '\n'); return true; }
      if (k === 'n' || k === 'N' || k === 'esc') { this.write('n' + C.hide + '\n'); return false; }
      if (k === 'enter') { this.write((def ? 'y' : 'n') + C.hide + '\n'); return def; }
      if (k === 'ctrl-c') throw new Closed();
    }
  }
  async pause(msg = 'press any key to go back') { this.write(`\n  ${C.dgry}${msg}${C.reset}`); const k = await this.key(); if (k === 'ctrl-c') throw new Closed(); return k; }
}

export class Closed extends Error { constructor() { super('closed'); } }
