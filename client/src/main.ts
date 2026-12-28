import './ui/style.css';
import * as THREE from 'three';
import { clamp } from '../../shared/math.ts';
import { Burn, NEUTRAL, byDistance, speedOf, type Car } from '../../shared/physics.ts';
import { Phase, sameWire, type Feed, type ResultRow, type RoomInfo, type RosterEntry } from '../../shared/protocol.ts';
import { track, type TrackSample } from '../../shared/track.ts';
import { Sound, type EngineState } from './audio.ts';
import { CameraRig } from './camera.ts';
import { HiggsfieldCinematicManager } from './cinematic/HiggsfieldCinematicManager.ts';
import { Controls } from './input.ts';
import { Net, STATIC } from './net.ts';
import type { Role } from './p2p.ts';
import { BURN_TINT, Bottles, Jets, Shocks, Skids, SpeedLines, buildRamps } from './render/arcade.ts';
import { CarFactory, type CarView } from './render/car.ts';
import { buildCity } from './render/city.ts';
import { CAR_LIGHTS, shared } from './render/lighting.ts';
import { Effects } from './render/particles.ts';
import { Stage, type Quality } from './render/stage.ts';
import { glowTexture } from './render/textures.ts';
import { buildTrackside } from './render/trackside.ts';
import { Sim, type Pose } from './sim.ts';
import { UI, paintCss } from './ui/ui.ts';

const debug = new URLSearchParams(location.search).has('debug');
const tabKey = sessionStorage.getItem('apex.key') ?? Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
sessionStorage.setItem('apex.key', tabKey);
const nextFrame = () => new Promise<void>((r) => setTimeout(r, 0));

/** Instanced additive sprites for lamp halos, headlights and tail lights. */
class Glows {
  readonly mesh: THREE.InstancedMesh;
  private n = 0;
  private m = new THREE.Matrix4();
  private c = new THREE.Color();
  constructor(max: number, private cam: THREE.Camera) {
    this.mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: glowTexture(), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, fog: false }), max);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(max * 3), 3);
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 9;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  }
  begin() { this.n = 0; }
  add(x: number, y: number, z: number, size: number, r: number, g: number, b: number) {
    if (this.n >= this.mesh.instanceMatrix.count) return;
    this.m.makeRotationFromQuaternion(this.cam.quaternion).scale(_s.setScalar(size)).setPosition(x, y, z);
    this.mesh.setMatrixAt(this.n, this.m);
    this.mesh.setColorAt(this.n++, this.c.setRGB(r, g, b));
  }
  /** The flat flare an anamorphic lens draws through a bright lamp. */
  streak(x: number, y: number, z: number, len: number, r: number, g: number, b: number) {
    if (this.n >= this.mesh.instanceMatrix.count) return;
    this.m.makeRotationFromQuaternion(this.cam.quaternion).scale(_s.set(len, len * 0.022 + 0.03, 1)).setPosition(x, y, z);
    this.mesh.setMatrixAt(this.n, this.m);
    this.mesh.setColorAt(this.n++, this.c.setRGB(r, g, b));
  }
  end() { this.mesh.count = this.n; this.mesh.instanceMatrix.needsUpdate = true; this.mesh.instanceColor!.needsUpdate = true; }
}
const _s = new THREE.Vector3(), _v = new THREE.Vector3(), _w = new THREE.Vector3(), _m = new THREE.Matrix4();
const WHITE = new THREE.Color(1, 1, 1), TAIL = new THREE.Color(1, 0.05, 0.03);

async function main() {
  const sound = new Sound();
  const net = new Net();
  const sim = new Sim();
  const controls = new Controls();

  let room: RoomInfo | null = null;
  let roster = new Map<number, RosterEntry>();
  let results: ResultRow[] = [];
  let garage = false; // looking at the garage while the results are still up
  let wanted = false; // we had a seat; take it back after a reconnect

  const me = () => sim.me;
  const look = () => ({ name: ui.name, vehicle: ui.vehicle, paint: ui.paint });
  const join = () => { sound.unlock(); if (net.peer && !net.sock.connected) { wanted = true; ui.toast('Looking for the room…', 60000); return; } net.sock.emit('join', { ...look(), key: tabKey }, (id) => { if (id < 0) { ui.toast('This room is full. Try again in a moment.'); return; } sim.setMe(id); wanted = true; garage = false; rig.cut(); refresh(); }); };
  const ui = new UI({
    look: () => { showView.setVehicle(ui.vehicle); showView.setPaint(ui.paint); if (me() >= 0) net.sock.emit('look', look()); },
    create: () => { ui.entry = false; net.pin(); join(); refresh(); },
    enter: (code) => { location.search = `?room=${code}`; },
    join,
    start: () => net.sock.emit('start'),
    rematch: () => { if (me() < 0) join(); else net.sock.emit('start'); },
    garage: () => { garage = true; rig.cut(); refresh(); },
    leave: () => { net.sock.emit('leaveGrid'); sim.setMe(-1); wanted = false; garage = true; cine.end(); rig.cut(); refresh(); },
    grid: (n) => net.sock.emit('grid', n),
    chat: (t) => net.sock.emit('chat', t),
    emote: (i) => net.sock.emit('emote', i),
    quality: (q) => setQuality(q, true),
    steering: (auto) => net.sock.emit('steering', auto),
    volume: (v) => { sound.setVolume(v); cine.volume = v; },
    hover: () => sound.hover(), click: () => { sound.unlock(); sound.click(); },
  });
  let typingTip = false;
  controls.onTypingTool = () => { if (typingTip || document.body.dataset.screen !== 'race') return; typingTip = true; ui.toast('Unikey is changing your A, S and D presses. Switch it to English, or drive with the arrow keys.', 7000); };
  ui.entry = STATIC && !net.invited;
  await document.fonts.load('italic 800 40px "Saira Variable"').catch(() => {});

  // ------------------------------------------------------------ world
  ui.boot('Pouring asphalt'); await nextFrame();
  const stage = new Stage(document.getElementById('gl') as HTMLCanvasElement);
  const { scene, camera } = stage;
  ui.boot('Building the harbour'); await nextFrame();
  const side = buildTrackside(stage.tex);
  const city = buildCity(stage.tex);
  const fx = new Effects();
  const factory = new CarFactory(stage.tex, stage.carEnv);
  const glows = new Glows(640, camera);
  const bottles = new Bottles(), jets = new Jets(160), shocks = new Shocks(), skids = new Skids(), lines = new SpeedLines();
  scene.add(side.group, city.group, fx.group, factory.tyres, factory.rims, factory.discs, glows.mesh, buildRamps(), bottles.group, jets.mesh, shocks.group, skids.mesh, lines.mesh);
  stage.ultraOnly.push(...side.ultraOnly);
  // Scenery never moves: work its matrices out once.
  for (const g of [side.group, city.group]) { g.updateMatrixWorld(true); g.matrixWorldAutoUpdate = false; }
  const rig = new CameraRig(camera);
  const cine = new HiggsfieldCinematicManager(city.screens);
  cine.volume = sound.volume;
  void cine.load();
  controls.bindTouch(document.getElementById('touch')!);

  // soft contact shadow under every car, on both tiers
  const blobTex = (() => { const c = document.createElement('canvas'); c.width = 64; c.height = 128; const g = c.getContext('2d')!; g.filter = 'blur(9px)'; g.fillStyle = '#000'; g.fillRect(14, 14, 36, 100); return new THREE.CanvasTexture(c); })();
  const blob = new THREE.InstancedMesh(new THREE.PlaneGeometry(2.9, 6).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ map: blobTex, transparent: true, depthWrite: false, opacity: 0.85, polygonOffset: true, polygonOffsetFactor: -2 }), 20);
  blob.frustumCulled = false; blob.renderOrder = 1;
  scene.add(blob);

  // headlight beams in the rain, cinematic tier only
  const beam = new THREE.InstancedMesh(new THREE.ConeGeometry(2.6, 15, 20, 1, true).translate(0, -7.5, 0).rotateX(-Math.PI / 2), new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    vertexShader: 'varying float vZ; varying float vF; void main() { vZ = position.z / 15.0; vec4 w = instanceMatrix * vec4(position, 1.0); vec3 n = normalize(mat3(instanceMatrix) * normal); vF = abs(dot(n, normalize(cameraPosition - w.xyz))); gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: `varying float vZ; varying float vF; void main() { float a = pow(1.0 - vZ, 2.4) * pow(vF, 2.5) * smoothstep(0.0, 0.08, vZ) * 0.085; gl_FragColor = vec4(vec3(0.85, 0.92, 1.0) * a, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`,
  }), 40);
  beam.frustumCulled = false; beam.renderOrder = 8;
  scene.add(beam); stage.ultraOnly.push(beam);

  const views = new Map<number, CarView & { v: number; p: number; heat: number }>();
  // garage car, parked just past the start line
  const showView = factory.create(ui.vehicle, ui.paint);
  const showS = track.startS + 13, showF = { ...track.at(showS) } as TrackSample;
  const showYaw = showF.yaw - 0.55;
  showView.group.position.set(...track.point(showS, 1.2));
  showView.group.rotation.y = showYaw;
  showView.uTrack.set(showS, 1.2, showView.group.position.y, showF.hw);
  showView.uTan.set(showF.tx, showF.tz);
  scene.add(showView.group);

  function setQuality(q: Quality, save = false) {
    if (save) localStorage.setItem('apex.quality', q);
    fx.density = { ultra: 1, balanced: 0.75, smooth: 0.45 }[q];
    fx.motes.visible = fx.mist.visible = q !== 'smooth';
    stage.setQuality(q);
    ui.setQuality(q);
  }
  ui.boot('Warming the tyres'); await nextFrame();
  const picked = localStorage.getItem('apex.quality') as Quality | null;
  setQuality(picked && ['smooth', 'balanced', 'ultra'].includes(picked) ? picked : Stage.detect(stage.renderer));
  // A tier the player picked is theirs to keep; one we guessed may be wrong.
  stage.onStruggle = (next) => { if (localStorage.getItem('apex.quality')) return; setQuality(next); ui.toast('Graphics lowered to keep the race smooth. Change it in the menu.', 3500); };

  // ------------------------------------------------------------ network events
  let phase = Phase.Lobby;
  const hello = () => net.sock.emit('hello', net.room, (code) => {
    if (code !== (net.room || 'MAIN')) ui.toast(`That room was full, so you are in ${code}.`, 4000);
    net.room = code;
    void net.inviteUrl().then((u) => ui.setInvite(u));
    sim.setMe(-1);
    if (wanted) join();
  });
  net.sock.on('connect', hello);
  if (net.sock.connected) hello();
  let warnHost = false, offline = false, looking = false, met = false;
  const onRole = (role: Role) => {
    ui.inviteState(role === 'solo' ? 'opening' : role === 'host' ? 'open' : role === 'offline' ? 'stuck' : null);
    if (role === 'blocked') { looking = true; ui.toast('Found the room, but your network blocks the connection. Try another network or a phone hotspot. Still trying…', 60000); return; }
    if (role === 'offline') ui.toast('Friends cannot join yet: an ad blocker or this network may be blocking 0.peerjs.com. Race the bots while it keeps trying.', 7000);
    else if (role === 'moving') ui.toast('Found the others. Joining them…', 60000);
    else if (offline && role === 'host') ui.toast('Friends can join you now');
    else if (role === 'host' && net.invited && !met) ui.toast(`Nobody is in room ${net.room} yet, so you are the host.`, 5000);
    else if (looking) ui.toast('You are in');
    met = true;
    warnHost = role === 'host'; offline = role === 'offline'; looking = false;
  };
  net.peer?.on('hosting', onRole);
  if (net.peer?.role) onRole(net.peer.role);
  if (net.peer && !net.sock.connected) setTimeout(() => { if (!net.sock.connected) { looking = true; ui.toast('Looking for the room…', 60000); } }, 1500);
  net.sock.on('disconnect', () => ui.toast('Connection lost. Reconnecting…', 60000));
  net.sock.io.on('reconnect', () => ui.toast('Back online'));
  net.sock.on('room', (r) => {
    if (room && me() >= 0 && r.host === me() && room.host >= 0 && room.host !== me() && r.joined > 1) ui.toast('You are the host now. You start the next race.', 5000);
    if (r.autoSteer !== controls.auto) {
      controls.auto = r.autoSteer;
      if (me() >= 0 && room && r.host !== me()) ui.toast(r.autoSteer ? 'The host picked auto-steer for this room' : 'The host picked manual steering for this room', 3500);
    }
    room = r; roster = new Map(r.roster.map((x) => [x.id, x])); refresh();
    if (warnHost && r.joined + r.watching > 1) { warnHost = false; ui.toast('This room runs in your tab. Keep it open while the others play.', 7000); }
  });
  let stale = false;
  net.sock.on('snap', (b) => {
    if (!sameWire(b)) { if (!stale) { stale = true; ui.toast('This room runs a different version of the game. Everyone: refresh the page.', 60000); } return; }
    sim.receive(b); if (sim.phase !== phase) onPhase(sim.phase, phase); });
  net.sock.on('results', (r) => { results = r; ui.results(r, me()); });
  net.sock.on('chat', (m) => { ui.chatLine(m.name, m.text); if (m.id !== me()) sound.message(); });
  net.sock.on('emote', (m) => { if (m.id === me()) ui.toast(['👋', '😂', '🔥', '😱', '🐢', '🏁'][m.e], 1200); else ui.emote(m.id, m.e); });
  net.sock.on('feed', onFeed);

  const nameOf = (id: number) => (id === me() ? 'You' : roster.get(id)?.name ?? '?');
  function onFeed(f: Feed) {
    switch (f.k) {
      case 'takedown': case 'wreck': {
        const p = sim.pose(f.who);
        const [x, y, z] = p ? [p.pos.x, p.pos.y, p.pos.z] : [f.x, 0, f.z];
        fx.explode(x, y, z, (p?.car.vx ?? 0) * 0.6, (p?.car.vz ?? 0) * 0.6);
        shared.uFlash.value.set(x, y + 1.4, z, 9);
        sound.explode([x, y, z]);
        rig.shake(f.who === me() ? 1 : clamp(1 - camera.position.distanceTo(_v.set(x, y, z)) / 70, 0, 0.8));
        if (f.k === 'takedown') {
          ui.feed([{ b: nameOf(f.by) }, ' knocked down ', { b: f.who === me() ? 'you' : nameOf(f.who) }], f.by === me() ? 'mine' : 'kill');
          if (f.by === me()) { ui.stunt('Knockdown', 'kill'); sound.takedown(); rig.fovKick(12); }
        } else ui.feed([{ b: nameOf(f.who) }, ' hit the wall']);
        break;
      }
      case 'lead': ui.feed([{ b: nameOf(f.who) }, f.who === me() ? ' lead' : ' leads'], f.who === me() ? 'mine' : ''); break;
      case 'fastest': ui.feed(['Fastest lap: ', { b: nameOf(f.who) }, ` ${f.time.toFixed(2)}s`], f.who === me() ? 'mine' : ''); break;
      case 'join': ui.feed([{ b: f.name }, ' joined']); break;
      case 'leave': ui.feed([{ b: f.name }, ' left']); break;
      case 'overtime': ui.big('Last 30: nitro surge', true); sound.boost(); break;
    }
  }

  let introAt = 0, finishAt = 0, hero = -1, lastBeep = -1;
  function onPhase(now: Phase, was: Phase) {
    phase = now;
    if (now === Phase.Intro) {
      garage = false; introAt = performance.now(); rig.cut(); sound.whoosh();
      // spectators watch the grid; drivers get a skip button
      cine.cutscene('intro', { kicker: 'Round start', title: 'Blackwater Harbour, after midnight', seconds: sim.clock, onSkip: me() >= 0 ? () => { net.sock.emit('skip'); introAt = -1e9; ui.toast('Waiting for the others'); } : undefined });
    }
    if (now === Phase.Countdown) { cine.end(); lastBeep = 4; rig.cut(); }
    if (now === Phase.Race) { cine.end(); if (was === Phase.Countdown) { ui.big('Go'); sound.beep(true); rig.fovKick(8); ui.showKeys(true); setTimeout(() => ui.showKeys(false), 9000); } rig.cut(); }
    if (now === Phase.Finish) {
      hero = sim.ranking()[0]?.id ?? -1; finishAt = performance.now(); rig.cut(); rig.heroStart();
      const won = hero === me();
      sound.victory(won);
      cine.cutscene('victory', { kicker: 'Winner', title: hero === me() ? `${ui.name || 'You'}, first across Blackwater` : roster.get(hero)?.name ?? '', seconds: sim.clock });
    }
    if (now === Phase.Results) { cine.end(); garage = false; }
    if (now === Phase.Lobby) { cine.end(); rig.cut(); }
    for (const m of side.startLights) m.color.setRGB(0.05, 0.004, 0.002);
    refresh();
  }

  function refresh() {
    if (!room) return;
    ui.setRoom(room, me());
    const inRace = phase !== Phase.Lobby && phase !== Phase.Results;
    const title = garage || (inRace ? me() < 0 : phase === Phase.Lobby);
    ui.screen(title ? 'title' : phase === Phase.Results ? 'results' : 'race');
    ui.cine(phase === Phase.Intro || phase === Phase.Finish);
    if (phase === Phase.Results && results.length) ui.results(results, me());
  }

  controls.onKey = (code) => {
    sound.unlock();
    if (document.body.dataset.screen !== 'race') { if (code === 'Escape' && garage && phase === Phase.Results) { garage = false; refresh(); } return; }
    if (code === 'Enter' || code === 'KeyT') { if (!ui.chatIsOpen) setTimeout(() => ui.chatOpen(true)); }
    else if (code === 'KeyC') rig.cycle();
    else if (code === 'Escape') { if (!ui.menuOpen) setTimeout(() => ui.toggleMenu(true)); }
    else if (/^Digit[1-6]$/.test(code)) net.sock.emit('emote', Number(code[5]) - 1);
  };
  addEventListener('pointerdown', () => sound.unlock());

  // ------------------------------------------------------------ contact effects, predicted locally
  let lastHit = 0;
  sim.sink = {
    wall(c, k, sd) {
      const p = sim.pose(c.id); if (!p) return;
      const f = track.samples[c.i];
      const x = c.x + f.rx * sd * 0.95, z = c.z + f.rz * sd * 0.95, y = p.pos.y + 0.45;
      const v = speedOf(c);
      if (k > 0.6 || (v > 18 && Math.random() < 0.5)) fx.scrape(x, y, z, c.vx, c.vz, -f.rx * sd, -f.rz * sd, clamp(1 + k * 2.4, 1, 40), 0.7 + k * 0.05);
      const near = c.id === me();
      if (k > 3) { sound.impact(k / 22, [x, y, z]); if (near) rig.shake(clamp(k / 22, 0.08, 0.75)); }
      else if (near && v > 15 && performance.now() - lastHit > 70) { lastHit = performance.now(); sound.scrape(v / 160, [x, y, z]); rig.shake(0.05); }
    },
    hit(a, b, k, x, z) {
      const p = sim.pose(a.id); if (!p) return;
      fx.scrape(x, p.pos.y + 0.55, z, (a.vx + b.vx) / 2, (a.vz + b.vz) / 2, 0, 0, clamp(k * 3, 4, 36), 1);
      sound.impact(k / 14, [x, p.pos.y, z]);
      if (a.id === me() || b.id === me()) rig.shake(clamp(k / 13, 0.12, 0.8));
    },
    nitro(c) {
      const p = sim.pose(c.id); if (!p) return;
      const mine = c.id === me();
      if (c.burn === Burn.Shock) { shocks.ring(p.pos.x, p.pos.y, p.pos.z, BURN_TINT[Burn.Shock]); sound.shockwave([p.pos.x, p.pos.y, p.pos.z]); }
      if (!mine) return;
      const [kick, shake] = [[0, 0], [6, 0.18], [13, 0.28], [9, 0.24], [22, 0.6]][c.burn];
      rig.fovKick(kick); rig.shake(shake);
      if (c.burn === Burn.Steady) sound.whoosh(); else if (c.burn !== Burn.Shock) sound.boost();
      if (c.burn === Burn.Perfect) { ui.stunt('Perfect nitro', 'perfect'); sound.chime(2); }
      else if (c.burn === Burn.Double) ui.stunt('Double nitro', 'double');
      else if (c.burn === Burn.Shock) ui.stunt('Shockwave', 'shock');
    },
    bottle(c, b) { if (c.id !== me()) return; bottles.take(b); sound.bottle(b.full); ui.stunt(b.full ? 'Full tank' : 'Nitro bottle', b.full ? 'shock' : 'perfect', b.full ? 0 : 30); rig.fovKick(3); },
    launch(c) { if (c.id === me()) { sound.launch(); rig.shake(0.16); } },
    land(c, air, roll, gain) {
      const p = sim.pose(c.id); if (!p) return;
      for (let i = 0; i < 10; i++) fx.tyreSmoke(p.pos.x + (Math.random() - 0.5) * 2, p.pos.y, p.pos.z + (Math.random() - 0.5) * 3, c.vx, c.vz, 1);
      fx.scrape(p.pos.x, p.pos.y + 0.1, p.pos.z, c.vx * 0.8, c.vz * 0.8, 0, 0, 14, 0.9);
      sound.impact(0.35, [p.pos.x, p.pos.y, p.pos.z]);
      if (c.id !== me()) return;
      rig.shake(0.38);
      ui.stunt(roll ? (Math.abs(roll) > 1 ? 'Double barrel roll' : 'Barrel roll') : `${air.toFixed(1)} s airtime`, 'air', gain); sound.chime(roll ? 2 : 1);
    },
    spun(c, gain) { if (c.id === me()) { ui.stunt('360°', 'air', gain); sound.chime(2); } },
  };

  // ------------------------------------------------------------ frame
  let last = performance.now(), fpsAcc = 0, fpsN = 0, fps = 60, hudT = 0;
  const slide = { t: 0, from: 0 };
  let shown: Car[] = [];
  const tick = () => {
    const now = performance.now();
    // The two cutscenes run at film rate. Driving never does: every frame there is steering you can feel.
    if ((phase === Phase.Intro || phase === Phase.Finish) && now - last < 1000 / 24 - 2) return;
    const film = phase === Phase.Intro || phase === Phase.Finish;
    const real = Math.min((now - last) / 1000, 0.25);
    last = now;
    frame(real);
    fpsAcc += real; fpsN++;
    if (fpsAcc >= 0.5) { fps = fpsN / fpsAcc; fpsAcc = fpsN = 0; if (!debug && !film) stage.adapt(fps); ui.net(net.ping, fps, stage.renderScale); }
  };

  function frame(dt: number) {
    const own = sim.car(me()), busy = ui.chatIsOpen || ui.menuOpen;
    if (!busy) controls.update(dt, own);
    const inp = phase !== Phase.Race || !own ? NEUTRAL : busy ? controls.cruise(dt, own) : controls.state;
    net.sendInputs(sim.update(dt, inp));

    const slow = phase === Phase.Finish;
    const vdt = dt * (slow ? sim.snap?.timeScale ?? 1 : 1);
    const mine = sim.pose(me());
    const screen = document.body.dataset.screen;

    // --- camera
    if (screen === 'title') rig.showcase(showView.group.position, showYaw, dt, innerWidth < 861);
    else if (phase === Phase.Intro || phase === Phase.Countdown) {
      const total = 7, t = phase === Phase.Countdown ? 1 : introAt < 0 ? 1 : clamp((performance.now() - introAt) / 1000 / total, 0, 1);
      if (t >= 1 && mine) rig.chase(mine, dt, false); else rig.intro(t, mine ?? sim.poses.values().next().value, dt);
    } else if (phase === Phase.Finish) { const p = sim.pose(hero); if (p) rig.hero(p, dt, clamp((performance.now() - finishAt) / 6500, 0, 1), true); }
    else if (phase === Phase.Results) { const p = sim.pose(hero) ?? sim.poses.values().next().value; if (p) rig.hero(p, dt, 0, false); }
    else if (mine) rig.chase(mine, dt, controls.lookBack);
    else { const p = sim.pose(sim.ranking()[0]?.id ?? -1); if (p) rig.chase(p, dt, false); }

    // --- cars
    const live = new Set<number>();
    const lights: { d: number; x: number; y: number; z: number; fx: number; fz: number; tail: number; head: number; nitro: number }[] = [];
    factory.beginWheels(); glows.begin(); jets.begin(); shocks.begin();
    let blobs = 0, beams = 0;
    const engines: EngineState[] = [];
    const drawCar = (view: CarView, pos: THREE.Vector3, yaw: number, o: { brake: boolean; burn: Burn; steer: number; wheel: number; wreck: boolean; me: boolean; h: number; trail: number; heat: number }) => {
      view.group.updateMatrixWorld();
      const mw = view.group.matrixWorld, sh = view.geo.shape;
      view.geo.wheels.forEach(([x, y, z], i) => factory.addWheel(mw, x, y, z, sh.wheelR, i < 2 ? o.steer : 0, o.wheel, o.heat * (i < 2 ? 1 : 0.8)));
      const fxx = Math.sin(yaw), fzz = Math.cos(yaw), d = pos.distanceTo(camera.position);
      if (o.heat > 0.25 && d < 45) view.geo.wheels.forEach(([x, y, z]) => {
        _v.set(x + Math.sign(x) * 0.16, y, z).applyMatrix4(mw);
        const side = clamp(((camera.position.x - _v.x) * -fzz + (camera.position.z - _v.z) * fxx) * -Math.sign(x) / Math.max(d, 1), 0, 1), k = side * (o.heat - 0.25);
        if (k > 0.05) glows.add(_v.x, _v.y, _v.z, 0.95, k * 1.1, k * 0.16, k * 0.03);
      });
      const tail = o.wreck ? 0 : o.brake ? 2.2 : 0.75;
      view.tail.color.setRGB(o.brake ? 3.2 : 1.05, o.brake ? 0.03 : 0.012, 0.01);
      view.head.color.setRGB(9, 10, 11.5).multiplyScalar(o.wreck ? 0.02 : 1);
      if (!o.wreck) {
        const L = sh.len / 2;
        for (const s of [-1, 1]) {
          _v.set(s * sh.wid * 0.34, 0.62, L + 0.05).applyMatrix4(mw);
          const facing = clamp(((camera.position.x - _v.x) * fxx + (camera.position.z - _v.z) * fzz) / Math.max(d, 1), 0, 1);
          if (facing > 0.05) glows.add(_v.x, _v.y, _v.z, 0.9 + facing * facing * 2.6, 0.75 * facing, 0.82 * facing, facing);
          if (facing > 0.35) glows.streak(_v.x, _v.y, _v.z, 2 + facing * 7, 0.16 * facing, 0.5 * facing, 1.1 * facing);
          if (stage.quality === 'ultra' && beams < 40 && d < 90) {
            _m.copy(mw).multiply(new THREE.Matrix4().makeRotationX(0.035).setPosition(s * sh.wid * 0.34, 0.6, L));
            beam.setMatrixAt(beams++, _m);
          }
          _v.set(s * sh.wid * 0.36, 0.78, -L - 0.12).applyMatrix4(mw);
          const rear = clamp(-((camera.position.x - _v.x) * fxx + (camera.position.z - _v.z) * fzz) / Math.max(d, 1), 0, 1);
          if (rear > 0.05) { const k = rear * (o.brake ? 1.1 : 0.32); glows.add(_v.x, _v.y, _v.z, o.brake ? 1.7 : 0.9, k, k * 0.07, k * 0.03); if (o.brake) glows.streak(_v.x, _v.y, _v.z, 3.4, k * 0.8, k * 0.05, k * 0.1); }
        }
        if (o.burn) {
          const tint = BURN_TINT[o.burn], len = [0, 1.1, 1.7, 1.4, 2.3][o.burn] * (o.me ? 0.8 : 1.3);
          for (const e of view.geo.exhausts) {
            _v.set(e[0], e[1], e[2]).applyMatrix4(mw);
            const f = 0.85 + Math.random() * 0.3;
            jets.add(_v, view.group.quaternion, 0.14, len * f, tint, 3.4, 1);
            jets.add(_v, view.group.quaternion, 0.06, len * 0.5 * f, WHITE, 3, 1);
            glows.add(_v.x, _v.y, _v.z, 1.5 + o.burn * 0.3 + Math.random() * 0.4, tint.r * 1.3, tint.g * 1.3, tint.b * 1.3);
          }
          if (o.burn === Burn.Shock) shocks.shell(pos, view.group.quaternion);
        }
        // tail lights smear into ribbons at speed
        if (o.trail > 0.02 && d < 130) for (const s of [-1, 1]) { _v.set(s * sh.wid * 0.36, 0.78, -L - 0.05).applyMatrix4(mw); jets.add(_v, view.group.quaternion, 0.045, o.me ? o.trail * 2.2 : o.trail * 6, TAIL, o.trail * (o.me ? 0.9 : 1.5), 0); }
      }
      lights.push({ d: o.me ? -1 : d, x: pos.x, y: pos.y, z: pos.z, fx: fxx, fz: fzz, tail, head: o.wreck ? 0 : 1, nitro: o.burn ? o.burn + 0.65 + Math.random() * 0.3 : 0 });
      if (blobs < 20 && !o.wreck && o.h < 7) { _m.makeRotationFromEuler(new THREE.Euler(0, yaw, 0)).scale(_s.setScalar(Math.max(0.25, 1 - o.h * 0.13))).setPosition(pos.x, pos.y - o.h + 0.03, pos.z); blob.setMatrixAt(blobs++, _m); }
    };

    showView.group.visible = screen === 'title';
    if (screen === 'title') drawCar(showView, showView.group.position, showYaw, { brake: false, burn: Burn.Off, steer: 0.38, wheel: 0, wreck: false, me: true, h: 0, trail: 0, heat: 0 });

    for (const p of sim.poses.values()) {
      const c = p.car, r = roster.get(c.id);
      live.add(c.id);
      let v = views.get(c.id);
      if (!v) { v = Object.assign(factory.create(c.vehicle, r?.paint ?? 0), { v: c.vehicle, p: r?.paint ?? 0, heat: 0 }); views.set(c.id, v); scene.add(v.group); }
      if (v.v !== c.vehicle) { v.setVehicle(c.vehicle); v.v = c.vehicle; }
      if (r && v.p !== r.paint) { v.setPaint(r.paint); v.p = r.paint; }
      v.group.position.copy(p.pos); v.group.quaternion.copy(p.quat);
      v.uTrack.set(p.frame.s, c.lat, p.pos.y, p.frame.hw); v.uTan.set(p.frame.tx, p.frame.tz);
      v.setGhost(c.ghost > 0 && c.wreck <= 0);
      v.setDamage(c.wreck > 0 ? 1 : clamp((70 - c.hp) / 70, 0, 0.8));
      const braking = c.wreck <= 0 && p.speed > 8 && (c.input.brake > 0.5 || c.drift !== 0 || c.input.drift);
      v.heat = clamp(v.heat + (braking ? 1.5 : -0.42) * vdt, 0, 1);
      const isMe = c.id === me();
      const hood = isMe && rig.view === 'hood' && phase === Phase.Race && c.wreck <= 0;
      v.group.visible = !hood;
      if (hood) lights.push({ d: -1, x: p.pos.x, y: p.pos.y, z: p.pos.z, fx: Math.sin(p.yaw), fz: Math.cos(p.yaw), tail: 0.7, head: 1, nitro: 0 });
      else drawCar(v, p.pos, p.yaw, { brake: c.input.brake > 0.5 || (c.input.drift && !c.drift && !c.spin && c.burn === Burn.Off), burn: c.burn, steer: p.steer, wheel: p.wheel, wreck: c.wreck > 0, me: isMe, h: p.h, trail: clamp((p.speed - 62) / 45, 0, 1), heat: v.heat });
      trail(p, vdt, v);
      engines.push({ id: c.id, vehicle: c.vehicle, pos: p.pos, speed: p.speed, throttle: c.input.throttle > 0.5 || c.burn > 0, slip: c.air > 0 ? 0 : p.slip, nitro: c.burn, wreck: c.wreck > 0, me: isMe });
    }
    for (const [id, v] of views) if (!live.has(id)) { scene.remove(v.group); v.dispose(); views.delete(id); }
    factory.endWheels(); jets.end(); shocks.end();
    bottles.update(vdt, camera.position, (...a) => glows.add(...a));
    blob.count = blobs; blob.instanceMatrix.needsUpdate = true;
    beam.count = beams; beam.instanceMatrix.needsUpdate = true;

    // --- lamp halos near the camera
    for (const h of side.lampHeads) {
      const d2 = h.distanceToSquared(camera.position);
      if (d2 > 520 * 520) continue;
      const d = Math.sqrt(d2), k = Math.exp(-d * 0.0032) * 0.62;
      glows.add(h.x, h.y - 0.1, h.z, 3.4 + d * 0.012, k, k * 0.52, k * 0.18);
    }
    glows.end();

    // --- light uniforms, nearest first
    lights.sort((a, b) => a.d - b.d);
    for (let i = 0; i < CAR_LIGHTS; i++) {
      const l = lights[i];
      if (l) { shared.uCarPos.value[i].set(l.x, l.y, l.z, l.tail); shared.uCarDir.value[i].set(l.fx, l.fz, l.head, l.nitro); }
      else { shared.uCarPos.value[i].set(0, -999, 0, 0); shared.uCarDir.value[i].set(0, 1, 0, 0); }
    }
    shared.uFlash.value.w *= Math.exp(-vdt * 5.5);

    // --- atmosphere, lens
    const camS = track.project(camera.position.x, camera.position.z, mine && screen === 'race' ? mine.car.i : -1);
    const tun = track.tunnelAmount(camS.s);
    for (const n of city.near) n.object.visible = n.at.distanceToSquared(camera.position) < n.range * n.range;
    fx.setRain(rig.velocity, 1 - smoothGate(tun));
    fx.flush();
    const v = mine && screen === 'race' ? clamp(Math.abs(mine.speed) / 95, 0, 1.15) : 0;
    const burn = screen === 'race' ? mine?.car.burn ?? Burn.Off : Burn.Off, heat = [0, 0.4, 0.75, 0.55, 1][burn];
    stage.lensState(slow ? 0.02 : v * v * 0.105 + heat * 0.085, 0.006 + v * 0.005 + rig.trauma * 0.04 + heat * 0.012);
    lines.set(phase === Phase.Race && mine && mine.car.wreck <= 0 ? clamp((v - 0.72) * 0.7, 0, 0.25) + heat * 0.75 : 0, burn ? BURN_TINT[burn] : WHITE);
    const focus = screen === 'title' ? showView.group.position : mine?.pos ?? camera.position;
    stage.followShadows(focus.x, focus.y, focus.z);
    stage.key.intensity = 1.15 * (1 - tun * 0.9);

    // --- countdown
    if (phase === Phase.Countdown) {
      const n = Math.ceil(sim.clock);
      if (n !== lastBeep && n <= 3 && n >= 1) { lastBeep = n; ui.big(String(n)); sound.beep(false); }
      side.startLights.forEach((m, i) => (sim.clock < 3.4 - i * 0.55 ? m.color.setRGB(16, 0.7, 0.25) : m.color.setRGB(0.05, 0.004, 0.002)));
    }
    if (phase === Phase.Race && sim.clock <= 10 && Math.ceil(sim.clock) !== lastBeep) { lastBeep = Math.ceil(sim.clock); if (lastBeep > 0 && lastBeep < 11) { ui.big(String(lastBeep), true); sound.tick(); } }

    sound.update(dt, camera, screen === 'title' ? engines.filter((e) => e.speed > 2) : engines, { tunnel: tun, rain: 1, lobby: screen === 'title', slow, speed: screen === 'race' ? mine?.speed ?? 0 : 0 });

    // --- HUD
    tags();
    hudT -= dt;
    if (mine && screen === 'race') {
      ui.dash(mine.car, mine.speed);
      // a slide pays out when it ends
      const sliding = mine.car.drift !== 0;
      if (sliding) { if (slide.t === 0) slide.from = mine.car.nitro; slide.t += dt; ui.sliding(slide.t, mine.car.nitro - slide.from); }
      else if (slide.t > 0) { if (slide.t > 0.7) ui.stunt(slide.t > 2 ? 'Long drift' : 'Drift', 'perfect', mine.car.nitro - slide.from); slide.t = 0; ui.sliding(0, 0); }
    }
    if (hudT <= 0) {
      hudT = 0.1;
      shown = [...sim.world.cars].sort(byDistance);
      if (screen === 'race') ui.hud(shown, roster, me(), sim.clock, phase, sim.world.overtime);
      if (screen === 'results') ui.resultsNote(sim.clock);
      cine.setBoard(phase === Phase.Race || phase === Phase.Results ? shown.slice(0, 3).flatMap((c) => { const r = roster.get(c.id); return r ? [{ name: r.name, color: paintCss(r.paint) }] : []; }) : []);
    }
    stage.render(vdt || dt);
  }

  const smoothGate = (t: number) => clamp(t * 1.6, 0, 1);

  /** Spray, tyre smoke and exhaust flame. Emission is time-based so it looks the same at any frame rate. */
  const debt = new Map<number, number>();
  function trail(p: Pose, dt: number, v: CarView) {
    const c = p.car;
    if (c.wreck > 0) { if (Math.random() < dt * 40) fx.tyreSmoke(p.pos.x, p.pos.y + 0.5, p.pos.z, c.vx, c.vz, 1.8); return; }
    if (p.pos.distanceToSquared(camera.position) > 160 * 160) return;
    let d = (debt.get(c.id) ?? 0) + dt * 60;
    const wet = 1 - track.tunnelAmount(p.frame.s);
    const mw = v.group.matrixWorld, w = v.geo.wheels, ground = c.air === 0;
    const marking = ground && (c.drift !== 0 || c.spin > 0) && Math.abs(p.speed) > 12;
    for (const k of [2, 3]) skids.mark(c.id * 4 + k, marking ? _w.set(w[k][0], 0, w[k][2]).applyMatrix4(mw) : null);
    while (d >= 1) {
      d -= 1;
      const sp = Math.abs(p.speed);
      if (ground && sp > 16) for (const k of [2, 3]) if (Math.random() < clamp(sp / 80, 0.15, 0.9) * 0.8 * wet) { _v.set(w[k][0], 0, w[k][2] - 0.35).applyMatrix4(mw); fx.spray(_v.x, _v.y, _v.z, c.vx, c.vz, sp, wet); }
      if (ground && (Math.abs(p.slip) > 0.16 || c.spin > 0) && sp > 10) for (const k of [2, 3]) if (Math.random() < 0.8) { _v.set(w[k][0], 0, w[k][2]).applyMatrix4(mw); fx.tyreSmoke(_v.x, _v.y, _v.z, c.vx, c.vz, clamp(Math.abs(p.slip) * 2.4, 0.4, 1.3)); if (c.drift && Math.random() < 0.3) fx.driftSpark(_v.x, _v.y, _v.z, c.vx, c.vz); }
      if (ground && sp > 20 && Math.random() < (c.drift ? 0.5 : c.burn ? 0.22 : sp > 74 ? 0.09 : 0)) for (let j = 0; j < 2; j++) { _v.set((Math.random() - 0.5) * 1.3, 0, -1.7).applyMatrix4(mw); fx.floorSpark(_v.x, _v.y, _v.z, c.vx, c.vz); }
      if (c.burn) for (const e of v.geo.exhausts) { _v.set(e[0], e[1], e[2]).applyMatrix4(mw); fx.flame(_v.x, _v.y, _v.z, c.vx, c.vz, -Math.sin(p.yaw), -Math.cos(p.yaw), BURN_TINT[c.burn]); }
      if (c.hp < 45 && Math.random() < 0.25) { _v.set(0, 0.8, 1.3).applyMatrix4(mw); fx.tyreSmoke(_v.x, _v.y, _v.z, c.vx * 3, c.vz * 3, 0.9); }
    }
    debt.set(c.id, d);
  }

  function tags() {
    const live = new Set<number>();
    for (const p of sim.poses.values()) {
      if (p.car.id === me()) continue;
      const r = roster.get(p.car.id); if (!r) continue;
      live.add(p.car.id);
      _w.copy(p.pos); _w.y += 1.75;
      const d = _w.distanceTo(camera.position);
      _w.project(camera);
      const on = _w.z < 1 && d < 95 && p.car.wreck <= 0;
      ui.tag(p.car.id, r.name, r.paint, (_w.x * 0.5 + 0.5) * innerWidth, (-_w.y * 0.5 + 0.5) * innerHeight, clamp(13 / d, 0.62, 1.05), on ? clamp((95 - d) / 30, 0, 1) * clamp((d - 3) / 3, 0, 1) : 0);
    }
    ui.dropTags(live);
  }

  // Compile everything behind the loading screen so the first corner does not hitch.
  // A ghosted car is a different shader: build that one too, or the first respawn would.
  rig.showcase(showView.group.position, showYaw, 0.001, innerWidth < 861);
  showView.setGhost(true);
  await stage.renderer.compileAsync(scene, camera).catch(() => {});
  frame(0.001);
  showView.setGhost(false);
  frame(0.001);
  ui.screen('title');
  stage.renderer.setAnimationLoop(tick);
  if (debug) Object.assign(window, { apex: { stage, sim, rig, ui, net, controls, fx, side, city, frame, shared, track, cine, setQuality, THREE, setLoop: (on: boolean) => stage.renderer.setAnimationLoop(on ? tick : null) } });
}


main().catch((e) => {
  console.error(e);
  const p = document.getElementById('boot-line')!;
  p.textContent = /webgl/i.test(String(e)) ? 'This browser could not start WebGL. Turn on hardware acceleration, or try Chrome, Edge or Firefox.' : `Could not start: ${e instanceof Error ? e.message : e}`;
});
