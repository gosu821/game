import QRCode from 'qrcode';
import { clamp } from '../../../shared/math.ts';
import { Burn, NITRO_MIN, ZONE, lapOf, type Car } from '../../../shared/physics.ts';
import { EMOTES, Phase, QUICK_CHAT, type ResultRow, type RoomInfo, type RosterEntry } from '../../../shared/protocol.ts';
import { track } from '../../../shared/track.ts';
import { PAINTS, VEHICLES } from '../../../shared/vehicles.ts';
import type { Quality } from '../render/stage.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
export const paintCss = (i: number) => '#' + PAINTS[i].hex.toString(16).padStart(6, '0');
const fmtLap = (s: number) => (s > 0 ? `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, '0')}` : '–');

export interface UiHooks {
  look(): void; create(): void; enter(code: string): void; join(): void; start(): void; rematch(): void; garage(): void; leave(): void;
  grid(n: number): void; chat(t: string): void; emote(i: number): void;
  quality(q: Quality): void; steering(auto: boolean): void; volume(v: number): void; hover(): void; click(): void;
}

export type Screen = 'boot' | 'title' | 'race' | 'results';

export class UI {
  name = localStorage.getItem('apex.name') ?? '';
  vehicle = clamp(Number(localStorage.getItem('apex.vehicle') ?? 0) || 0, 0, VEHICLES.length - 1);
  paint = clamp(Number(localStorage.getItem('apex.paint') ?? Math.floor(Math.random() * PAINTS.length)) || 0, 0, PAINTS.length - 1);
  joinUrl = location.href;
  /** still choosing between a new room and somebody else's */
  entry = false;
  private rows = new Map<number, { li: HTMLLIElement; pos: HTMLElement; name: HTMLElement; gap: HTMLElement; key: string }>();
  private dots = new Map<number, SVGCircleElement>();
  private tags = new Map<number, { el: HTMLElement; emote: HTMLElement; until: number; name: string }>();
  private mapXY: (x: number, z: number) => [number, number];
  private revPath!: SVGPathElement;
  private revLen = 0;
  private toastT = 0;
  private bigT = 0;

  constructor(private h: UiHooks) {
    this.mapXY = this.buildMap();
    this.buildGarage();
    this.buildOptions();
    this.buildRev();
    const click = (id: string, f: () => void) => $(id).addEventListener('click', () => { h.click(); f(); });
    click('copy-title', () => this.copy()); click('copy-hud', () => this.copy());
    click('go', () => { this.save(); this.goAction(); });
    click('rematch', () => h.rematch()); click('to-garage', () => h.garage());
    click('menu-btn', () => this.toggleMenu()); click('menu-close', () => this.toggleMenu(false));
    click('menu-leave', () => { this.toggleMenu(false); h.leave(); });
    click('grid-less', () => h.grid(this.gridSize - 1)); click('grid-more', () => h.grid(this.gridSize + 1));
    document.addEventListener('pointerover', (e) => { if ((e.target as HTMLElement).closest?.('button') && e.pointerType === 'mouse') h.hover(); });
    const n = $<HTMLInputElement>('name');
    n.value = this.name;
    n.addEventListener('input', () => { this.name = n.value; this.save(); h.look(); });
    n.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('go').click(); });

    $('entry').addEventListener('submit', (e) => {
      e.preventDefault(); h.click(); this.save();
      const c = $<HTMLInputElement>('code'), code = c.value.toUpperCase().replace(/[^A-Z0-9-]/g, '');
      if (code) h.enter(code); else { this.toast('Type the room code first'); c.focus(); }
    });

    const form = $<HTMLFormElement>('chat-form'), ci = $<HTMLInputElement>('chat-input');
    form.addEventListener('submit', (e) => { e.preventDefault(); if (ci.value.trim()) h.chat(ci.value); ci.value = ''; this.chatOpen(false); });
    ci.addEventListener('keydown', (e) => { if (e.key === 'Escape') this.chatOpen(false); });
    for (const q of QUICK_CHAT) { const b = el('button', '', q); b.type = 'button'; b.onclick = () => { h.chat(q); this.chatOpen(false); }; $('quick').append(b); }
    EMOTES.forEach((e, i) => { const b = el('button', '', e); b.type = 'button'; b.onclick = () => { h.emote(i); this.chatOpen(false); }; $('quick').append(b); });

    const keys: [string, string][] = [['A D', 'steer'], ['Space', 'nitro'], ['Space Space', 'shockwave, full tank'], ['S', 'drift or brake'], ['S S', '360'], ['C', 'camera'], ['Q', 'look back'], ['Enter', 'chat'], ['1–6', 'emotes'], ['Esc', 'menu']];
    for (const [k, t] of keys.slice(0, 5)) { const s = el('span'); s.append(el('kbd', '', k), t); $('keys').append(s); }
    for (const [k, t] of keys) { const dt = el('dt'); dt.append(el('kbd', '', k)); $('help').append(dt, el('dd', '', t[0].toUpperCase() + t.slice(1))); }
  }

  private goAction: () => void = () => this.h.join();
  private gridSize = 8;

  screen(s: Screen) { if (document.body.dataset.screen !== s) { document.body.dataset.screen = s; if (s !== 'race') this.chatOpen(false); if (document.activeElement instanceof HTMLElement && s === 'race') document.activeElement.blur(); } }
  cine(on: boolean) { document.body.classList.toggle('cine', on); }
  boot(t: string) { $('boot-line').textContent = t; }

  private save() {
    localStorage.setItem('apex.name', this.name); localStorage.setItem('apex.vehicle', String(this.vehicle)); localStorage.setItem('apex.paint', String(this.paint));
  }

  private buildGarage() {
    const cars = $('cars'), paints = $('paints');
    const sync = () => {
      cars.querySelectorAll('.car').forEach((c, i) => c.setAttribute('aria-checked', String(i === this.vehicle)));
      paints.querySelectorAll('.paint').forEach((c, i) => c.setAttribute('aria-checked', String(i === this.paint)));
    };
    VEHICLES.forEach((v, i) => {
      const b = el('button', 'car'); b.setAttribute('role', 'radio');
      const st = el('span', 'stats');
      for (const [k, n] of [['Speed', v.bars.speed], ['Grip', v.bars.grip], ['Weight', v.bars.weight]] as const) { const m = el('i'); m.style.setProperty('--v', n * 10 + '%'); st.append(el('span', '', k), m); }
      b.append(el('b', '', v.name), el('small', '', v.tagline), st);
      b.onclick = () => { this.h.click(); this.vehicle = i; sync(); this.save(); this.h.look(); };
      cars.append(b);
    });
    PAINTS.forEach((p, i) => {
      const b = el('button', 'paint'); b.setAttribute('role', 'radio'); b.setAttribute('aria-label', p.name); b.title = p.name;
      b.style.setProperty('--c', paintCss(i));
      b.onclick = () => { this.h.click(); this.paint = i; sync(); this.save(); this.h.look(); };
      paints.append(b);
    });
    sync();
  }

  private buildOptions() {
    document.querySelectorAll<HTMLElement>('[data-opts]').forEach((box) => {
      const seg = el('div', 'seg'); seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Graphics quality');
      for (const [q, label] of [['smooth', 'Office Laptop Smooth'], ['balanced', 'Balanced'], ['ultra', 'Cinematic Ultra']] as const) {
        const b = el('button', '', label); b.dataset.q = q; b.onclick = () => { this.h.click(); this.h.quality(q); }; seg.append(b);
      }
      const l = el('label', 'vol', 'Volume'), r = el('input'); r.type = 'range'; r.min = '0'; r.max = '1'; r.step = '0.05'; r.value = localStorage.getItem('apex.volume') ?? '0.7';
      r.oninput = () => { this.h.volume(Number(r.value)); document.querySelectorAll<HTMLInputElement>('.vol input').forEach((o) => (o.value = r.value)); };
      l.append(r); box.append(seg, l);
    });
    document.querySelectorAll<HTMLElement>('[data-steering]').forEach((st) => {
      for (const [m, label] of [['manual', 'Manual'], ['auto', 'Auto-steer']] as const) {
        const b = el('button', '', label); b.type = 'button'; b.dataset.steer = m; b.title = m === 'auto' ? 'Cars follow the road. Left and right pick your line; you time the drifts and nitro.' : 'Everyone steers for themselves.';
        b.onclick = () => { this.h.click(); this.h.steering(m === 'auto'); }; st.append(b);
      }
    });
  }
  setQuality(q: Quality) { document.querySelectorAll<HTMLElement>('[data-q]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.q === q))); }

  /** whether friends can get in yet; only the static site has to ask */
  inviteState(s: 'opening' | 'open' | 'stuck' | null) {
    const e = $('invite-state'); e.hidden = !s; e.className = s ?? '';
    e.textContent = s === 'opening' ? 'Opening the room to friends…' : s === 'open' ? 'Friends can join now' : s === 'stuck' ? 'Friends cannot join yet. This browser cannot reach 0.peerjs.com. Still trying…' : '';
  }

  async setInvite(url: string) {
    this.joinUrl = url;
    $('join-url').textContent = url.replace(/^https?:\/\//, '');
    await QRCode.toCanvas($<HTMLCanvasElement>('qr'), url, { margin: 0, width: 216, color: { dark: '#0a0c0fff', light: '#f1ede4ff' } }).catch(() => {});
    $('qr').removeAttribute('style');
  }

  private async copy() {
    // navigator.clipboard needs HTTPS; plain LAN http uses the old path.
    let ok = false;
    try { await navigator.clipboard.writeText(this.joinUrl); ok = true; } catch {
      const t = el('textarea'); t.value = this.joinUrl; t.style.cssText = 'position:fixed;opacity:0'; document.body.append(t); t.select();
      try { ok = document.execCommand('copy'); } catch { /* reported below */ }
      t.remove();
    }
    this.toast(ok ? 'Join link copied' : `Copy this link: ${this.joinUrl}`, ok ? 1800 : 9000);
  }

  toast(t: string, ms = 2200) { const e = $('toast'); e.textContent = t; e.classList.add('on'); clearTimeout(this.toastT); this.toastT = window.setTimeout(() => e.classList.remove('on'), ms); }
  get menuOpen() { return $<HTMLDialogElement>('menu').open; }
  toggleMenu(on = !this.menuOpen) { const m = $<HTMLDialogElement>('menu'); if (on && !m.open) m.showModal(); else if (!on && m.open) m.close(); }
  get chatIsOpen() { return $('chat').classList.contains('open'); }
  chatOpen(on: boolean) { $('chat').classList.toggle('open', on); const i = $<HTMLInputElement>('chat-input'); if (on) i.focus(); else i.blur(); }

  // ------------------------------------------------------------ room

  setRoom(r: RoomInfo, me: number) {
    this.gridSize = r.gridSize;
    $('grid-size').textContent = String(Math.max(r.gridSize, r.joined));
    for (const id of ['grid-less', 'grid-more']) $<HTMLButtonElement>(id).disabled = me < 0 || me !== r.host || r.phase !== Phase.Lobby;
    // Before anyone sits down there is no host yet, so the choice waits for them.
    const mayset = me >= 0 && me === r.host && (r.phase === Phase.Lobby || r.phase === Phase.Results);
    document.querySelectorAll<HTMLButtonElement>('[data-steer]').forEach((b) => { b.disabled = !mayset; b.setAttribute('aria-pressed', String((b.dataset.steer === 'auto') === r.autoSteer)); });
    document.querySelectorAll('.steer-note').forEach((e) => { e.textContent = mayset ? 'For everyone in the room.' : 'The host chooses.'; });
    const humans = r.roster.filter((x) => !x.bot);
    $('room-line').textContent = `Room ${r.code}. ${humans.length === 0 ? 'Nobody on the grid yet.' : humans.length === 1 ? '1 driver on the grid.' : `${humans.length} drivers on the grid.`}`;
    const live = r.phase !== Phase.Lobby && r.phase !== Phase.Results;
    const host = r.roster.find((x) => x.id === r.host), mine = me >= 0 && me === r.host;
    $('invite-code').textContent = `Room ${r.code}`;
    document.body.classList.toggle('entry', this.entry); $('entry').hidden = !this.entry;
    const go = $<HTMLButtonElement>('go'), note = $('go-note');
    go.disabled = me >= 0 && !mine;
    if (this.entry) {
      $('room-line').textContent = 'Create a room for the team, or join one that is already open.';
      go.textContent = 'Create a room';
      note.textContent = 'You are the host: invite everyone, then start the race.';
      this.goAction = () => this.h.create();
    } else if (me < 0) {
      go.textContent = live ? 'Jump in now' : 'Join the grid';
      note.textContent = live ? 'A race is running. You take over a bot mid-pack.' : host ? `${host.name} is the host and starts the race.` : 'First on the grid hosts the race. Bots fill the empty slots.';
      this.goAction = () => this.h.join();
    } else if (mine) {
      go.textContent = 'Start the race';
      note.textContent = humans.length > 1 ? `You are the host. ${humans.length} drivers are ready.` : 'You are the host. Send the link, then start when the team is in.';
      this.goAction = () => this.h.start();
    } else {
      go.textContent = 'Waiting for the host';
      note.textContent = `${host?.name ?? 'The host'} starts the race. Pick your car meanwhile.`;
      this.goAction = () => {};
    }
    const again = $<HTMLButtonElement>('rematch');
    again.disabled = me >= 0 && !mine;
    again.textContent = me < 0 ? 'Join the grid' : mine ? 'Rematch' : `Waiting for ${host?.name ?? 'the host'}`;
    $('grid-list').replaceChildren(...[...humans, ...r.roster.filter((x) => x.bot)].map((x) => {
      const li = el('li', x.bot ? 'bot' : ''), i = el('i'); i.style.setProperty('--c', paintCss(x.paint));
      li.append(i, el('b', '', x.name + (x.id === me ? ' (you)' : '')), el('span', '', x.bot ? 'bot' : [x.id === r.host ? 'Host' : '', x.wins ? `${x.wins} won` : '', VEHICLES[x.vehicle].name].filter(Boolean).join(', ')));
      return li;
    }));
    $('n-players').textContent = `${humans.length} online`;
    $('n-players').title = humans.map((x) => `${x.name}: ${x.ping} ms`).join('\n');
  }

  // ------------------------------------------------------------ race HUD

  private buildRev() {
    const s = $('rev') as unknown as SVGSVGElement, NS = 'http://www.w3.org/2000/svg';
    const d = 'M2 54 L150 40 Q235 30 298 6';
    for (const [c, w, o] of [['#0c0f13', 11, 0.8], ['#f1ede4', 7, 1]] as const) {
      const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); p.setAttribute('fill', 'none'); p.setAttribute('stroke', c); p.setAttribute('stroke-width', String(w)); p.setAttribute('opacity', String(o)); s.append(p); this.revPath = p;
    }
    this.revLen = this.revPath.getTotalLength?.() || 305;
    this.revPath.setAttribute('stroke-dasharray', `${this.revLen}`);
  }

  private buildMap() {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const s of track.samples) { x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x); z0 = Math.min(z0, s.z); z1 = Math.max(z1, s.z); }
    const k = 94 / (z1 - z0);
    // north-up with +x to the left, matching what drivers see through the windscreen
    const f = (x: number, z: number): [number, number] => [(x1 - x) * k + 3, (z1 - z) * k + 3];
    const NS = 'http://www.w3.org/2000/svg', svg = $('map') as unknown as SVGSVGElement;
    const d = 'M' + track.samples.filter((_, i) => i % 6 === 0).map((s) => f(s.x, s.z).map((v) => v.toFixed(1)).join(' ')).join('L') + 'Z';
    for (const [c, w] of [['#0a0c0f', 6.4], ['#f1ede4', 2.6]] as const) { const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); p.setAttribute('stroke', c); p.setAttribute('stroke-width', String(w)); svg.append(p); }
    const st = track.at(track.startS), a = f(st.x + st.rx * 26, st.z + st.rz * 26), b = f(st.x - st.rx * 26, st.z - st.rz * 26);
    const l = document.createElementNS(NS, 'line'); l.setAttribute('x1', String(a[0])); l.setAttribute('y1', String(a[1])); l.setAttribute('x2', String(b[0])); l.setAttribute('y2', String(b[1])); l.setAttribute('stroke', '#ffa23a'); l.setAttribute('stroke-width', '1.6'); svg.append(l);
    return f;
  }

  hud(order: Car[], roster: Map<number, RosterEntry>, me: number, clock: number, phase: Phase, overtime: boolean) {
    const t = phase === Phase.Race ? Math.ceil(clock) : phase === Phase.Finish || phase === Phase.Results ? 0 : -1;
    $('time').textContent = t < 0 ? 'Grid' : `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
    $('clock').classList.toggle('hot', overtime && phase === Phase.Race);
    const mine = order.find((c) => c.id === me);
    $('lap').textContent = mine && phase === Phase.Race ? `Lap ${lapOf(mine.dist)}` : '';
    if (mine) { ($('rank').firstElementChild as HTMLElement).textContent = String(order.indexOf(mine) + 1); ($('rank').lastElementChild as HTMLElement).textContent = `/${order.length}`; }
    const lead = order[0], live = new Set<number>();
    // short screens show six rows: the top of the field, and always you
    const myRank = mine ? order.indexOf(mine) : -1, cut = myRank > 5 ? 5 : 6;
    order.forEach((c, i) => {
      const r = roster.get(c.id); if (!r) return;
      live.add(c.id);
      let row = this.rows.get(c.id);
      if (!row) {
        const li = el('li'), pos = el('b'), tick = el('i'), name = el('span'), gap = el('em');
        li.append(pos, tick, name, gap); $('tower').append(li);
        row = { li, pos, name, gap, key: '' }; this.rows.set(c.id, row);
      }
      const key = `${r.name}|${r.paint}|${r.bot}|${c.id === me}|${r.takedowns}`;
      if (row.key !== key) { row.key = key; row.name.textContent = r.name + (r.takedowns ? `  ✕${r.takedowns}` : ''); row.li.style.setProperty('--c', paintCss(r.paint)); row.li.classList.toggle('bot', r.bot); row.li.classList.toggle('me', c.id === me); }
      row.pos.textContent = String(i + 1);
      row.li.style.setProperty('--y', String(i)); row.li.style.setProperty('--short', String(Math.min(i, 5)));
      row.li.classList.toggle('far', i >= cut && c.id !== me);
      row.li.classList.toggle('out', c.wreck > 0);
      const v = Math.max(25, Math.hypot(c.vx, c.vz));
      row.gap.textContent = c.wreck > 0 ? 'Wrecked' : phase !== Phase.Race ? '' : i === 0 ? 'Leader' : lead.dist - c.dist > track.length ? `+${Math.floor((lead.dist - c.dist) / track.length)} lap` : `+${((lead.dist - c.dist) / v).toFixed(1)}`;
    });
    for (const [id, r] of this.rows) if (!live.has(id)) { r.li.remove(); this.rows.delete(id); }

    const NS = 'http://www.w3.org/2000/svg';
    for (const c of order) {
      const r = roster.get(c.id); if (!r) continue;
      let d = this.dots.get(c.id);
      if (!d) { d = document.createElementNS(NS, 'circle'); ($('map') as unknown as SVGElement).append(d); this.dots.set(c.id, d); }
      const [x, y] = this.mapXY(c.x, c.z);
      d.setAttribute('cx', x.toFixed(1)); d.setAttribute('cy', y.toFixed(1)); d.setAttribute('r', c.id === me ? '4' : '2.6'); d.setAttribute('fill', c.id === me ? '#ffa23a' : paintCss(r.paint)); d.setAttribute('stroke', c.id === me ? '#fff' : '#0a0c0f'); d.setAttribute('stroke-width', c.id === me ? '1.2' : '0.7');
      if (c.id === me) d.parentElement!.append(d);
    }
    for (const [id, d] of this.dots) if (!live.has(id)) { d.remove(); this.dots.delete(id); }
  }

  /** A stunt call: what it was, its colour, and the nitro it earned. */
  stunt(text: string, cls: 'perfect' | 'double' | 'shock' | 'air' | 'kill', gain = 0) {
    const li = el('li', cls); li.append(el('b', '', text));
    if (gain >= 1) li.append(el('span', '', `+${Math.round(gain)} nitro`));
    const f = $('stunts'); f.prepend(li); while (f.children.length > 3) f.lastElementChild!.remove();
    setTimeout(() => li.remove(), 1700);
  }
  /** Running total while a slide is held. */
  sliding(t: number, gain: number) {
    const e = $('slide'); e.classList.toggle('on', t > 0.35);
    if (t > 0) (e.firstElementChild as HTMLElement).textContent = `+${Math.max(0, Math.round(gain))}`;
  }

  dash(c: Car, speed: number) {
    const G = [0, 17, 30, 44, 59, 75, 200], v = Math.abs(speed);
    let g = 1; while (g < 6 && v > G[g]) g++;
    const rev = clamp((v - G[g - 1] * 0.7) / (Math.min(G[g], 100) - G[g - 1] * 0.7), 0.08, 1);
    ($('speed').firstElementChild as HTMLElement).textContent = String(Math.round(v * 3.6));
    this.revPath.setAttribute('stroke-dashoffset', String(this.revLen * (1 - rev)));
    this.revPath.setAttribute('stroke', rev > 0.92 ? '#ff4a2e' : '#f1ede4');
    $('nitro').style.transform = `scaleX(${c.nitro / 100})`;
    $('nitro').classList.toggle('low', !c.burn && c.nitro < NITRO_MIN);
    $('nitro').classList.toggle('full', !c.burn && c.nitro >= 99.5);
    // While steady nitro burns, the slice where a second press is perfect
    const z = $('zone'), q = c.burn0 > 0 ? c.nitro / c.burn0 : 0;
    z.style.right = `${ZONE[1] * c.burn0}%`; z.style.width = `${(ZONE[0] - ZONE[1]) * c.burn0}%`;
    z.className = c.burn === Burn.Steady && q > ZONE[1] ? (q <= ZONE[0] ? 'on now' : 'on') : '';
    $('hull').style.transform = `scaleX(${clamp(c.hp / 100, 0, 1)})`;
    $('hull').parentElement!.classList.toggle('low', c.hp < 35);
    $('dash').dataset.burn = String(c.burn);
    $('state').textContent = c.wreck > 0 ? 'Rebuilding' : c.burn ? ['', 'Nitro', 'Perfect nitro', 'Double nitro', 'Shockwave'][c.burn] : c.draft > 0.2 ? 'Slipstream' : c.ghost > 0 ? 'No contact' : c.nitro >= 99.5 ? 'Full: double-tap for a shockwave' : '';
    const f = track.samples[c.i];
    $('wrongway').classList.toggle('on', c.wreck <= 0 && c.vx * f.tx + c.vz * f.tz < -6);
  }

  net(ping: number, fps: number, scale: number) {
    const p = $('n-ping'); p.textContent = `${Math.round(ping)} ms`; p.className = ping > 160 ? 'bad' : ping > 80 ? 'mid' : '';
    $('n-fps').textContent = `${Math.round(fps)} fps`; $('n-fps').title = `Render scale ${Math.round(scale * 100)}%`;
  }

  big(t: string, small = false) { const b = $('big'); b.textContent = t; b.className = small ? 'small' : ''; void b.offsetWidth; b.classList.add('pop'); clearTimeout(this.bigT); this.bigT = window.setTimeout(() => { b.textContent = ''; }, 950); }
  feed(parts: (string | { b: string })[], cls = '') {
    const li = el('li', cls); for (const p of parts) li.append(typeof p === 'string' ? p : el('b', '', p.b));
    const f = $('feed'); f.append(li); while (f.children.length > 6) f.firstElementChild!.remove();
    setTimeout(() => li.classList.add('old'), 4600); setTimeout(() => li.remove(), 5300);
  }
  chatLine(name: string, text: string) { const li = el('li'); li.append(el('b', '', name + ' '), text); const l = $('chat-log'); l.append(li); while (l.children.length > 7) l.firstElementChild!.remove(); setTimeout(() => li.classList.add('old'), 9000); }
  showKeys(on: boolean) { $('keys').classList.toggle('off', !on); }

  tag(id: number, name: string, paint: number, x: number, y: number, scale: number, alpha: number) {
    let t = this.tags.get(id);
    if (!t) { const e = el('div', 'tag'), em = el('em'); e.append(em, document.createTextNode('')); $('tags').append(e); t = { el: e, emote: em, until: 0, name: '' }; this.tags.set(id, t); }
    if (t.name !== name + paint) { t.name = name + paint; t.el.lastChild!.textContent = name; t.el.style.setProperty('--c', paintCss(paint)); }
    if (t.until && performance.now() > t.until) { t.emote.textContent = ''; t.until = 0; }
    t.el.style.opacity = String(alpha);
    if (alpha > 0) t.el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -100%) scale(${scale.toFixed(3)})`;
  }
  emote(id: number, e: number) { const t = this.tags.get(id); if (t) { t.emote.textContent = EMOTES[e]; t.until = performance.now() + 2600; } }
  dropTags(live: Set<number>) { for (const [id, t] of this.tags) if (!live.has(id)) { t.el.remove(); this.tags.delete(id); } }

  results(rows: ResultRow[], me: number) {
    const pos = rows.findIndex((r) => r.id === me), w = rows[0];
    $('res-kicker').textContent = pos === 0 ? 'Chequered flag' : `${w.name} takes the win`;
    $('res-title').textContent = pos < 0 ? `${w.name} wins` : pos === 0 ? 'You won it' : `You finished ${pos + 1}${['th', 'st', 'nd', 'rd'][(pos + 1) % 10 > 3 || Math.floor((pos + 1) / 10) === 1 ? 0 : (pos + 1) % 10]}`;
    $('res-rows').replaceChildren(...rows.map((r, i) => {
      const tr = el('tr', [r.bot ? 'bot' : '', r.id === me ? 'me' : ''].join(' ').trim()); tr.style.setProperty('--c', paintCss(r.paint));
      for (const t of [String(i + 1), r.name, (Math.max(0, r.dist) / track.length).toFixed(2), String(r.takedowns), fmtLap(r.bestLap), `${Math.round(r.topSpeed * 3.6)} km/h`]) tr.append(el('td', '', t));
      return tr;
    }));
  }
  resultsNote(s: number) { $('res-note').textContent = s > 0 ? `Back to the garage in ${Math.ceil(s)}` : ''; }
}
