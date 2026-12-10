// JumpSense web app - talks to the JumpSense device over Web Bluetooth.
// Protocol: Documentation/04-Bluetooth.md
// Everything is wrapped in a function so our names (UUID, app, $...) can't clash with
// code the browser injects - Bluefy defines its own global UUID.
(() => {
'use strict';

const UUID = (id) => `4f8d${id}-2c1b-4e6a-9b5d-3a7c1e9f6b20`;
const SVC = UUID('0001');
const CH = { jump: UUID('0002'), live: UUID('0003'), status: UUID('0004'), cmd: UUID('0005'), resp: UUID('0006') };
const SENS_NAMES = ['LOW', 'MED', 'HIGH', 'CUSTOM'];
const $ = (id) => document.getElementById(id);

// localStorage can be blocked in some in-app browsers: never let that stop the app
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

// In-app OK/Cancel dialog (some browsers, e.g. Bluefy, don't show confirm() boxes)
function ask(msg, okText) {
  return new Promise((resolve) => {
    $('dlgMsg').textContent = msg;
    $('dlgOk').textContent = okText || 'OK';
    $('dialog').classList.remove('hidden');
    const done = (v) => { $('dialog').classList.add('hidden'); $('dlgOk').onclick = $('dlgCancel').onclick = null; resolve(v); };
    $('dlgOk').onclick = () => done(true);
    $('dlgCancel').onclick = () => done(false);
  });
}

const app = {
  mode: 'off',              // off | ble | demo
  device: null, cmdChar: null, userDisconnect: false,
  offset: null,             // phone ms - device uptime ms
  liveBuf: [],              // recent live samples {t (device ms), pitch, roll, state}
  peakHold: 1,
  gps: { watch: null, fixes: [] },
  jumps: loadList('js.jumps'),
  wheelies: loadList('js.wheelies'),
  wheelieOn: store.get('js.wheelie') !== 'off',
  wh: null,                 // wheelie in progress
  units: store.get('js.units') || 'imperial',
  wakeLock: null,
};

// ------------------------------------------------------------------ formatting
const imperial = () => app.units === 'imperial';
function fmtLen(m, dec) {
  if (m == null || isNaN(m)) return '--';
  return imperial() ? `${(m * 3.28084).toFixed(dec ?? 1)} ft` : `${m.toFixed(dec ?? 2)} m`;
}
function fmtSpeed(mps) {
  if (mps == null || isNaN(mps)) return '--';
  return imperial() ? `${(mps * 2.23694).toFixed(0)} mph` : `${(mps * 3.6).toFixed(0)} km/h`;
}
function fmtAngle(d, kind) {
  if (d == null || isNaN(d)) return '--';
  const a = Math.abs(d).toFixed(0);
  if (kind === 'lean') return d > 0.5 ? `${a}° R` : d < -0.5 ? `${a}° L` : '0°';
  return d > 0.5 ? `${a}° up` : d < -0.5 ? `${a}° down` : '0°';
}
function landingClass(g, clipped) {
  if (clipped || g >= 12) return 'c-red';
  if (g >= 8) return 'c-orange';
  if (g >= 4) return 'c-yellow';
  return 'c-green';
}
const fmtLand = (j) => (j.clipped ? '16+ g' : `${j.landingG.toFixed(1)} g`);

// ------------------------------------------------------------------ packet decoding (little-endian)
function parseLive(dv) {
  const o = {
    ver: dv.getUint8(0), state: dv.getUint8(1),
    g: dv.getUint16(2, true) / 100, peak: dv.getUint16(4, true) / 100,
    air: dv.getUint16(6, true) / 1000, rot: dv.getUint16(8, true), up: dv.getUint32(10, true),
    pitch: null, roll: null,
  };
  if (dv.byteLength >= 18) { o.pitch = dv.getInt16(14, true) / 10; o.roll = dv.getInt16(16, true) / 10; }
  return o;
}
function parseJump(dv) {
  return {
    clipped: (dv.getUint8(1) & 1) === 1, n: dv.getUint16(2, true), takeoffMs: dv.getUint32(4, true),
    airtime: dv.getUint16(8, true) / 1000, height: dv.getUint16(10, true) / 1000,
    landingG: dv.getUint16(12, true) / 100, takeoffG: dv.getUint16(14, true) / 100,
    minAirG: dv.getUint16(16, true) / 100, maxRot: dv.getUint16(18, true),
  };
}
function parseStatus(dv) {
  const flags = dv.getUint8(1);
  return {
    imuOk: !!(flags & 1), calibrated: !!(flags & 2), sens: SENS_NAMES[dv.getUint8(2)] || '?',
    fw: `${dv.getUint8(3)}.${dv.getUint8(4)}.${dv.getUint8(5)}`, uptime: dv.getUint32(6, true),
    jumps: dv.getUint16(10, true), rate: dv.getUint16(12, true) / 10, temp: dv.getInt16(14, true) / 10,
  };
}

// ------------------------------------------------------------------ data handlers (shared by BLE + demo)
function resetTimeline() {           // device restarted or reconnected: its clock may have started over
  app.offset = null; app.liveBuf = []; app.lastUp = null; app.wh = null;
}

function onLive(o) {
  if (o.up === app.lastUp) return;                         // same packet twice (duplicate listener)
  if (app.lastUp != null && o.up < app.lastUp) resetTimeline();   // device clock went backwards = it restarted
  app.lastUp = o.up;
  const now = Date.now();
  const off = now - o.up;                                  // radio delay only ever adds, so keep the minimum
  if (app.offset == null || off < app.offset) app.offset = off;
  app.liveBuf.push({ t: o.up, pitch: o.pitch, roll: o.roll, state: o.state });
  while (app.liveBuf.length && o.up - app.liveBuf[0].t > 20000) app.liveBuf.shift();
  wheelieUpdate(o);
  renderLive(o);
}

// ------------------------------------------------------------------ wheelie detection (from the live nose angle, 10x/s)
// Start: nose up >= 10 deg with wheels on the ground. Keeps going while >= 5 deg (so wobbles don't split it).
// Ends: nose below 5 deg for 0.3 s, or the bike leaves the ground (jump). Counted if held >= 1 s.
const WH = { startDeg: 10, endDeg: 5, endHoldMs: 300, minS: 1.0 };

function wheelieUpdate(o) {
  if (!app.wheelieOn || o.pitch == null) { app.wh = null; return; }
  const t = o.up, p = o.pitch, w = app.wh;
  if (!w) {
    if (o.state !== 2 && p >= WH.startDeg)
      app.wh = { t0: t, last: t, max: p, sum: p, sum2: p * p, n: 1, below: null, phone0: Date.now() };
    return;
  }
  if (o.state === 2) { finishWheelie(w, w.last); return; }
  if (p < WH.endDeg) {
    if (w.below == null) w.below = t;
    if (t - w.below >= WH.endHoldMs) finishWheelie(w, w.below);
    return;
  }
  w.below = null; w.last = t;
  w.max = Math.max(w.max, p); w.sum += p; w.sum2 += p * p; w.n++;
}

const wheelieActive = () => app.wh && app.wh.below == null && (app.wh.last - app.wh.t0) / 1000 >= WH.minS;

function finishWheelie(w, tEnd) {
  app.wh = null;
  const duration = (tEnd - w.t0) / 1000;
  if (duration < WH.minS) return;
  const avg = w.sum / w.n;
  const sd = Math.sqrt(Math.max(0, w.sum2 / w.n - avg * avg));
  const fixes = app.gps.fixes.filter((f) => f.speed != null && f.t >= w.phone0 - 1000 && f.t <= w.phone0 + duration * 1000 + 1000);
  const speed = fixes.length ? fixes.reduce((s, f) => s + f.speed, 0) / fixes.length : gpsSpeedAt(w.phone0);
  const rec = {
    n: (app.wheelies[0] ? app.wheelies[0].n : 0) + 1, time: w.phone0, duration, max: w.max, avg,
    steady: Math.round(Math.max(0, Math.min(100, 100 - sd * 6))),
    speed, distance: speed != null ? speed * duration : null, demo: app.mode === 'demo',
  };
  app.wheelies.unshift(rec);
  if (app.wheelies.length > 500) app.wheelies.length = 500;
  saveWheelies();
  renderWheelies(true);
  if (navigator.vibrate && app.mode === 'ble') navigator.vibrate(80);
}

const steadyWord = (s) => (s >= 85 ? 'Steady' : s >= 65 ? 'Good' : 'Wobbly');
const steadyClass = (s) => (s >= 85 ? 'c-green' : s >= 65 ? 'c-yellow' : 'c-orange');

function nearestSample(t, maxGapMs, beforeOnly) {
  let best = null, bestD = Infinity;
  for (const s of app.liveBuf) {
    if (beforeOnly && s.t > t) continue;
    const d = Math.abs(s.t - t);
    if (d < bestD) { bestD = d; best = s; }
  }
  return best && bestD <= maxGapMs ? best : null;
}

// GPS speed at a moment: blend the fixes just before and after it (GPS updates ~1x per second)
function gpsSpeedAt(phoneMs) {
  let before = null, after = null;
  for (const f of app.gps.fixes) {
    if (f.speed == null) continue;
    if (f.t <= phoneMs) { if (!before || f.t > before.t) before = f; }
    else if (!after || f.t < after.t) after = f;
  }
  if (before && after && after.t - before.t <= 3000) {
    const k = (phoneMs - before.t) / (after.t - before.t);
    return before.speed + (after.speed - before.speed) * k;
  }
  const near = [before, after].filter((f) => f && Math.abs(f.t - phoneMs) <= 3000)
    .sort((a, b) => Math.abs(a.t - phoneMs) - Math.abs(b.t - phoneMs))[0];
  return near ? near.speed : null;
}

function onJump(j) {
  const key = `${j.n}-${j.takeoffMs}`;
  if (app.jumps.some((x) => x.key === key)) return;        // already have it (HIST re-send)
  const landMs = j.takeoffMs + j.airtime * 1000;
  const sT = nearestSample(j.takeoffMs, 250, false);
  const sL = nearestSample(landMs - 30, 250, true);       // just before touchdown
  const phoneT = app.offset != null ? j.takeoffMs + app.offset : Date.now() - j.airtime * 1000;
  const speed = gpsSpeedAt(phoneT);                        // speed as you left the lip
  const rec = {
    ...j, key, time: phoneT, demo: app.mode === 'demo',
    pitchTakeoff: sT ? sT.pitch : null, pitchLanding: sL ? sL.pitch : null,
    speed, distance: speed != null ? speed * j.airtime : null,
  };
  app.jumps.unshift(rec);
  app.jumps.sort((a, b) => b.time - a.time);              // history can arrive out of order
  if (app.jumps.length > 500) app.jumps.length = 500;
  saveJumps();
  renderJumps(true);
  if (navigator.vibrate && app.mode === 'ble') navigator.vibrate(80);
}

function onStatus(s) {
  $('devInfo').textContent =
    `${app.device ? app.device.name : 'Demo device'} · firmware ${s.fw} · sensor ${s.imuOk ? 'OK' : 'NOT FOUND'} · ` +
    `${s.calibrated ? 'calibrated' : 'not calibrated'} · sensitivity ${s.sens} · ${s.rate.toFixed(0)} Hz · ${s.temp.toFixed(0)} °C`;
  if ($('selSens').value !== s.sens && SENS_NAMES.slice(0, 3).includes(s.sens)) $('selSens').value = s.sens;
}

function log(line) {
  const el = $('log');
  el.textContent = (line + '\n' + el.textContent).slice(0, 4000);
}

// ------------------------------------------------------------------ rendering
const G_MAX = 6;
const gColor = (g) => g < 3 ? 'var(--accent)' : g < 4.5 ? 'var(--orange)' : 'var(--red)';

// g-meter scale: tick marks every 0.5 g, numbers every 1 g, coloured zone band
(function buildGaugeTicks() {
  const NS = 'http://www.w3.org/2000/svg';
  const box = $('gaugeTicks');
  const add = (tag, attrs, text) => {
    const el = document.createElementNS(NS, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    if (text != null) el.textContent = text;
    box.appendChild(el);
  };
  const xy = (r, a) => [120 + r * Math.cos(a), 124 - r * Math.sin(a)];
  const band = (g0, g1, cls) => {
    const [x0, y0] = xy(113, Math.PI * (1 - g0 / G_MAX)), [x1, y1] = xy(113, Math.PI * (1 - g1 / G_MAX));
    add('path', { d: `M ${x0.toFixed(1)} ${y0.toFixed(1)} A 113 113 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`, class: 'zone ' + cls });
  };
  band(0, 2.95, 'z-ok'); band(3.05, 4.45, 'z-mid'); band(4.55, G_MAX, 'z-hi');
  for (let i = 0; i <= G_MAX * 2; i++) {
    const a = Math.PI * (1 - i / (G_MAX * 2)), major = i % 2 === 0;
    const [x0, y0] = xy(major ? 80 : 84, a), [x1, y1] = xy(89, a);
    add('line', { x1: x0.toFixed(1), y1: y0.toFixed(1), x2: x1.toFixed(1), y2: y1.toFixed(1), class: major ? 'tk major' : 'tk' });
    if (major && i > 0 && i < G_MAX * 2) {
      const [tx, ty] = xy(69, a);
      add('text', { x: tx.toFixed(1), y: (ty + 3.5).toFixed(1), class: 'tk-num' }, String(i / 2));
    }
  }
})();

function renderLive(o) {
  const g = o.g;
  if (o.peak > app.peakHold) app.peakHold = o.peak; else app.peakHold += (g - app.peakHold) * 0.05;
  const frac = Math.max(0, Math.min(1, g / G_MAX));
  const fill = $('gaugeFill');
  fill.setAttribute('stroke-dasharray', `${(frac * 100).toFixed(1)} 100`);
  fill.style.opacity = frac > 0.01 ? 1 : 0;
  fill.style.stroke = gColor(g);
  // peak marker: small triangle just outside the arc
  const pf = Math.max(0, Math.min(1, app.peakHold / G_MAX));
  const a = Math.PI * (1 - pf);
  const pt = (r, da) => `${(120 + r * Math.cos(a + da)).toFixed(1)} ${(124 - r * Math.sin(a + da)).toFixed(1)}`;
  $('gaugePeak').setAttribute('d', `M ${pt(110, 0)} L ${pt(119, 0.045)} L ${pt(119, -0.045)} Z`);
  $('gaugePeak').style.fill = gColor(app.peakHold);
  $('liveG').textContent = g.toFixed(2);
  $('livePeak').textContent = app.peakHold.toFixed(1);

  const airborne = o.state === 2;
  if (airborne !== app.inAir) {                            // just left the lip / just landed
    app.inAir = airborne;
    app.lipSpeed = airborne ? gpsSpeedAt(Date.now() - (o.air || 0) * 1000) : null;
    renderGpsSpeed();
  }
  const wheelie = !airborne && wheelieActive();
  const badge = $('stateBadge');
  badge.textContent = airborne ? 'In the air' : wheelie ? 'Wheelie' : 'On ground';
  badge.className = 'badge ' + (airborne ? 'air' : wheelie ? 'wheelie' : 'ground');
  const card = document.querySelector('.card.live');
  card.classList.toggle('airborne', airborne);
  card.classList.toggle('wheelie', wheelie);
  $('timerLabel').textContent = wheelie ? 'Wheelie' : 'Airtime';
  $('liveAir').textContent = wheelie ? `${((app.wh.last - app.wh.t0) / 1000).toFixed(1)} s` : `${(airborne ? o.air : 0).toFixed(2)} s`;

  if (o.pitch != null) {
    const p = Math.max(-60, Math.min(60, o.pitch)), r = Math.max(-60, Math.min(60, o.roll));
    $('pitchBike').setAttribute('transform', `rotate(${(-p).toFixed(1)})`);
    $('rollBike').setAttribute('transform', `rotate(${r.toFixed(1)})`);
    $('pitchBike').classList.toggle('hot', Math.abs(o.pitch) >= 10);
    $('rollBike').classList.toggle('hot', Math.abs(o.roll) >= 30);
    $('livePitch').textContent = fmtAngle(o.pitch, 'pitch');
    $('liveRoll').textContent = fmtAngle(o.roll, 'lean');
  } else {
    $('livePitch').textContent = 'update firmware';
    $('liveRoll').textContent = '--';
  }
}

function renderGpsSpeed() {
  const lip = app.inAir && app.lipSpeed != null;
  $('speedLabel').textContent = lip ? 'Lip speed' : 'Speed';
  $('liveSpeed').classList.toggle('c-accent', lip);
  if (lip) { $('liveSpeed').textContent = fmtSpeed(app.lipSpeed); return; }
  const f = app.gps.fixes[app.gps.fixes.length - 1];
  $('liveSpeed').textContent = app.gps.watch == null && app.mode !== 'demo' ? 'off' : f ? fmtSpeed(f.speed) : 'waiting…';
}

function renderJumps(isNew) {
  const js = app.jumps;
  const last = js[0];
  const best = js.reduce((m, j) => (!m || j.airtime > m.airtime ? j : m), null);
  $('lastCard').classList.toggle('hidden', !last);
  if (last) {
    $('lastAir').textContent = last.airtime.toFixed(2);
    $('lastHeight').textContent = fmtLen(last.height);
    $('lastDist').textContent = last.distance != null ? fmtLen(last.distance, 0) : 'GPS off';
    $('lastLip').innerHTML = last.speed != null
      ? `Left the lip at <b>${fmtSpeed(last.speed)}</b>`
      : 'Turn on GPS in Settings to see lip speed';
    $('lastLip').classList.toggle('off', last.speed == null);
    const land = $('lastLand');
    land.textContent = fmtLand(last);
    land.className = landingClass(last.landingG, last.clipped);
    const lb = $('lastBadge');
    const isBest = best === last && js.length > 1;
    lb.textContent = isBest ? 'New best' : `Jump ${last.n}`;
    lb.className = 'badge ' + (isBest ? 'best' : 'dim');
    if (isNew) { const c = $('lastCard'); c.classList.remove('flash'); void c.offsetWidth; c.classList.add('flash'); }
  }

  const max = (f) => js.reduce((m, j) => (f(j) != null && (m == null || f(j) > f(m)) ? j : m), null);
  const hi = max((j) => j.height), hard = max((j) => j.landingG);
  $('sJumps').textContent = js.length;
  $('sAir').textContent = best ? `${best.airtime.toFixed(2)} s` : '--';
  $('sHeight').textContent = hi ? fmtLen(hi.height) : '--';
  $('sLand').textContent = hard ? fmtLand(hard) : '--';

  const rows = js.slice(0, 100).map((j) => {
    const t = new Date(j.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const meta = [fmtLen(j.height) + ' high', j.speed != null ? fmtSpeed(j.speed) + ' at lip' : null, t].filter(Boolean).join(' · ');
    return `<div class="jump${j === best && js.length > 1 ? ' best' : ''}">` +
      `<div class="jump-n">${j === best && js.length > 1 ? '★' : j.n}</div>` +
      `<div><div class="jump-air">${j.airtime.toFixed(2)}<small>s</small></div><div class="jump-meta">${meta}</div></div>` +
      `<div class="jump-land ${landingClass(j.landingG, j.clipped)}">${fmtLand(j)}<small>landing</small></div>` +
      `<div class="jump-detail tiles">${tile('Nose at takeoff', fmtAngle(j.pitchTakeoff, 'pitch'))}${tile('Nose at landing', fmtAngle(j.pitchLanding, 'pitch'))}` +
      `${tile('Distance', j.distance != null ? fmtLen(j.distance, 0) : '--')}${tile('Takeoff push', j.takeoffG.toFixed(1) + ' g')}</div></div>`;
  });
  $('jumpRows').innerHTML = rows.length ? rows.join('')
    : '<div class="empty">No jumps yet.<br>Connect the device and go ride. Every jump shows up here.</div>';
  const tc = $('tabCount');
  tc.textContent = js.length; tc.classList.toggle('hidden', js.length === 0);
}

const tile = (label, val, cls) => `<div class="tile"><label>${label}</label><span class="${cls || ''}">${val}</span></div>`;
const fmtDeg = (d) => (d == null ? '--' : `${Math.round(d)}°`);

function renderWheelies(isNew) {
  const ws = app.wheelies;
  const last = ws[0];
  const best = ws.reduce((m, w) => (!m || w.duration > m.duration ? w : m), null);
  $('lastWCard').classList.toggle('hidden', !last);
  if (last) {
    $('lastWDur').textContent = last.duration.toFixed(1);
    $('lastWMax').textContent = fmtDeg(last.max);
    $('lastWDist').textContent = last.distance != null ? fmtLen(last.distance, 0) : 'GPS off';
    const st = $('lastWSteady');
    st.textContent = steadyWord(last.steady); st.className = steadyClass(last.steady);
    const isBest = best === last && ws.length > 1;
    $('lastWBadge').textContent = isBest ? 'New best' : `Wheelie ${last.n}`;
    $('lastWBadge').className = 'badge ' + (isBest ? 'best' : 'dim');
    if (isNew) { const c = $('lastWCard'); c.classList.remove('flash'); void c.offsetWidth; c.classList.add('flash'); }
  }
  const high = ws.reduce((m, w) => (!m || w.max > m.max ? w : m), null);
  $('wCount').textContent = ws.length;
  $('wLong').textContent = best ? `${best.duration.toFixed(1)} s` : '--';
  $('wHigh').textContent = high ? fmtDeg(high.max) : '--';
  $('wTotal').textContent = ws.length ? `${ws.reduce((s, w) => s + w.duration, 0).toFixed(0)} s` : '--';

  const rows = ws.slice(0, 100).map((w) => {
    const t = new Date(w.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const meta = [`${fmtDeg(w.max)} max`, w.distance != null ? fmtLen(w.distance, 0) : null, t].filter(Boolean).join(' · ');
    const isBest = w === best && ws.length > 1;
    return `<div class="jump${isBest ? ' best' : ''}">` +
      `<div class="jump-n">${isBest ? '★' : w.n}</div>` +
      `<div><div class="jump-air">${w.duration.toFixed(1)}<small>s</small></div><div class="jump-meta">${meta}</div></div>` +
      `<div class="jump-land ${steadyClass(w.steady)}">${steadyWord(w.steady)}<small>${w.steady}% steady</small></div>` +
      `<div class="jump-detail tiles">${tile('Average angle', fmtDeg(w.avg))}${tile('Speed', w.speed != null ? fmtSpeed(w.speed) : '--')}</div></div>`;
  });
  $('wheelieRows').innerHTML = rows.length ? rows.join('')
    : `<div class="empty">No wheelies yet.<br>${app.wheelieOn ? 'Lift the front wheel for over 1 second and it shows up here.' : 'Wheelie tracking is off in Settings.'}</div>`;
  const tc = $('tabCountW');
  tc.textContent = ws.length; tc.classList.toggle('hidden', ws.length === 0);
}

function setMode(mode, label) {
  app.mode = mode;
  const busy = /…/.test(label);
  $('connPill').textContent = label;
  $('connChip').className = 'chip js-connect ' + (mode === 'ble' ? 'on' : mode === 'demo' ? 'demo' : busy ? 'busy' : 'off');
  document.querySelectorAll('button.js-connect:not(.chip)').forEach((b) => {
    b.textContent = mode === 'ble' ? 'Disconnect' : 'Connect'; b.disabled = mode === 'demo' || busy;
  });
  document.querySelectorAll('.js-demo').forEach((b) => { b.textContent = mode === 'demo' ? 'Stop demo' : 'Try demo'; b.disabled = mode === 'ble'; });
  $('connectCard').classList.toggle('hidden', mode !== 'off' || busy);
  document.body.classList.toggle('offline', mode === 'off');
}

function banner(msg) {
  const b = $('banner');
  if (!msg) { b.classList.add('hidden'); return; }
  b.textContent = msg; b.classList.remove('hidden');
}

// ------------------------------------------------------------------ storage
function loadList(key) { try { return JSON.parse(store.get(key) || '[]'); } catch { return []; } }
// demo data is never stored
function saveJumps() { store.set('js.jumps', JSON.stringify(app.jumps.filter((j) => !j.demo))); }
function saveWheelies() { store.set('js.wheelies', JSON.stringify(app.wheelies.filter((w) => !w.demo))); }

// ------------------------------------------------------------------ Bluetooth
async function connect() {
  if (!navigator.bluetooth) {
    banner('This browser can\'t use Bluetooth. On iPhone, open this page in the free "Bluefy" app. On a computer, use Chrome or Edge.');
    return;
  }
  banner('');
  try {
    app.userDisconnect = false;
    app.device = await navigator.bluetooth.requestDevice({ filters: [{ services: [SVC] }, { namePrefix: 'JumpSense' }], optionalServices: [SVC] });
    app.device.addEventListener('gattserverdisconnected', onDisconnected);
    await openGatt();
  } catch (e) {
    if (e && e.name === 'NotFoundError') return;          // user closed the picker
    banner('Could not connect: ' + (e && e.message ? e.message : e));
    setMode('off', 'Connect');
  }
}

async function openGatt() {
  setMode('off', 'Connecting…');
  resetTimeline();
  const server = await app.device.gatt.connect();
  const svc = await server.getPrimaryService(SVC);
  const sub = async (uuid, fn) => {
    const c = await svc.getCharacteristic(uuid);
    c.addEventListener('characteristicvaluechanged', (ev) => fn(ev.target.value));
    await c.startNotifications();
    return c;
  };
  await sub(CH.live, (v) => onLive(parseLive(v)));
  const jc = await sub(CH.jump, (v) => { const j = parseJump(v); if (j.n > 0) onJump(j); });
  const sc = await sub(CH.status, (v) => onStatus(parseStatus(v)));
  await sub(CH.resp, (v) => log(new TextDecoder().decode(v)));
  app.cmdChar = await svc.getCharacteristic(CH.cmd);
  try { onStatus(parseStatus(await sc.readValue())); } catch {}
  setMode('ble', app.device.name || 'JumpSense');
  keepAwake();
  void jc;
  setTimeout(() => send('HIST 0'), 600);                  // catch up on jumps made while disconnected
}

function onDisconnected() {
  app.cmdChar = null;
  app.wh = null; app.inAir = false; app.lipSpeed = null; renderGpsSpeed();
  if (app.userDisconnect || app.mode === 'demo') { setMode('off', 'Connect'); return; }
  setMode('off', 'Reconnecting…');
  let tries = 0;
  const retry = async () => {
    if (app.userDisconnect) return;
    try { await openGatt(); } catch { if (++tries < 10) setTimeout(retry, 2000); else setMode('off', 'Connect'); }
  };
  setTimeout(retry, 1000);
}

async function send(cmd) {
  if (app.mode === 'demo') { log(`> ${cmd}`); log(`OK,${cmd.split(' ')[0]} (demo)`); return; }
  if (!app.cmdChar) { banner('Connect to the device first.'); return; }
  log(`> ${cmd}`);
  try { await app.cmdChar.writeValueWithResponse(new TextEncoder().encode(cmd)); }
  catch (e) { log('send failed: ' + e.message); }
}

async function keepAwake() {
  try { if ('wakeLock' in navigator && !app.wakeLock) app.wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}

// ------------------------------------------------------------------ phone GPS
function toggleGps() {
  if (app.gps.watch != null) {
    navigator.geolocation.clearWatch(app.gps.watch);
    app.gps.watch = null;
    $('btnGps').textContent = 'Turn on';
    renderGpsSpeed();
    return;
  }
  if (!navigator.geolocation) { banner('This browser has no GPS access.'); return; }
  app.gps.watch = navigator.geolocation.watchPosition((pos) => {
    const c = pos.coords, prev = app.gps.fixes[app.gps.fixes.length - 1];
    let speed = c.speed != null && c.speed >= 0 ? c.speed : null;
    if (speed == null && prev) {                           // no speed from the phone: work it out from distance
      const dt = (pos.timestamp - prev.t) / 1000;
      if (dt > 0.2) speed = haversine(prev.lat, prev.lon, c.latitude, c.longitude) / dt;
    }
    app.gps.fixes.push({ t: pos.timestamp, lat: c.latitude, lon: c.longitude, speed, acc: c.accuracy });
    while (app.gps.fixes.length > 120) app.gps.fixes.shift();
    renderGpsSpeed();
  }, (err) => {
    banner('GPS: ' + err.message + ' (allow location access for this page)');
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
  $('btnGps').textContent = 'Turn off';
  renderGpsSpeed();
}

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, r = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * r / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// ------------------------------------------------------------------ demo mode (fake data, same code paths)
const demo = { timer: null, t0: 0, n: 0, next: 0, jump: null, pitch: 0, roll: 0, speed: 11 };

function startDemo() {
  if (app.mode === 'ble') return;
  setMode('demo', 'Demo data');
  banner('Demo mode: these are made-up numbers so you can see how the app works.');
  demo.t0 = performance.now(); demo.n = 0; demo.next = 3000; demo.jump = null; demo.wheelie = null; app.wh = null;
  app.offset = null; app.liveBuf = [];
  onStatus({ imuOk: true, calibrated: true, sens: $('selSens').value, fw: 'demo', rate: 400, temp: 26 });
  demo.timer = setInterval(demoTick, 100);
}

function stopDemo() {
  clearInterval(demo.timer); demo.timer = null;
  setMode('off', 'Connect'); banner('');
  $('devInfo').textContent = 'No device connected.';
  app.jumps = app.jumps.filter((j) => !j.demo);
  app.wheelies = app.wheelies.filter((w) => !w.demo);
  app.wh = null; app.inAir = false; app.lipSpeed = null;
  if (app.gps.watch == null) app.gps.fixes = [];           // drop fake GPS speeds
  else app.gps.fixes = app.gps.fixes.filter((f) => f.lat != null);
  renderJumps(false); renderWheelies(false); renderGpsSpeed();
}

function demoTick() {
  const up = Math.round(performance.now() - demo.t0);
  const rnd = (a, b) => a + Math.random() * (b - a);
  demo.speed += rnd(-0.4, 0.4); demo.speed = Math.max(6, Math.min(16, demo.speed));
  if (up % 1000 < 100) {                                  // 1 GPS fix per second
    app.gps.fixes.push({ t: Date.now(), speed: demo.speed });
    while (app.gps.fixes.length > 120) app.gps.fixes.shift();
    renderGpsSpeed();
  }
  let state = 0, g = 1 + rnd(-0.15, 0.25), peak = g + rnd(0, 0.4), air = 0, rot = Math.round(rnd(0, 30));
  demo.roll += (Math.sin(up / 2300) * 25 - demo.roll) * 0.1;
  if (!demo.wheelie) demo.pitch += (rnd(-3, 3) - demo.pitch) * 0.2;

  if (!demo.jump && !demo.wheelie && up >= demo.next) {
    if (Math.random() < 0.5) {                            // a wheelie: lift, hold with a little wobble, drop
      demo.wheelie = { start: up, hold: rnd(1500, 6000), angle: rnd(14, 42), wob: rnd(1, 6) };
    } else {
      demo.jump = { start: up, air: rnd(0.35, 1.5), land: rnd(3, 17), takeoffG: rnd(1.4, 2.6) };
      demo.jump.takeoffMs = up + 300;
    }
  }
  const W = demo.wheelie;
  if (W) {
    const t = up - W.start;
    if (t < 500) demo.pitch = W.angle * (t / 500);
    else if (t < 500 + W.hold) { demo.pitch = W.angle + Math.sin(t / 300) * W.wob + rnd(-1, 1); g = 1 + rnd(0, 0.3); }
    else if (t < 900 + W.hold) demo.pitch = W.angle * (1 - (t - 500 - W.hold) / 400);
    else if (t < 1300 + W.hold) { demo.pitch = rnd(-1, 1); if (t < 1000 + W.hold) { g = 2.2; peak = 2.6; } }
    else { demo.wheelie = null; demo.next = up + rnd(3000, 7000); }
  }
  const J = demo.jump;
  if (J) {
    const t = up - J.start;
    const airMs = J.air * 1000;
    if (t < 300) { g = 1 + (J.takeoffG - 1) * Math.sin(Math.PI * t / 300); peak = g + 0.3; demo.pitch = 6 + t / 30; }
    else if (t < 300 + airMs) {
      state = 2; g = rnd(0.02, 0.08); peak = g; air = (t - 300) / 1000; rot = Math.round(rnd(20, 90));
      demo.pitch = 16 - 28 * ((t - 300) / airMs);
    } else if (t < 300 + airMs + 300) {
      if (t < 300 + airMs + 100) { g = J.land * 0.5; peak = J.land; } else g = 1.3;
      demo.pitch *= 0.6;
    } else {
      demo.n += 1;
      const clipped = J.land > 16;
      onJump({
        n: demo.n, takeoffMs: J.takeoffMs, airtime: +J.air.toFixed(3), height: 9.80665 * J.air * J.air / 8,
        landingG: clipped ? 16 : +J.land.toFixed(2), clipped, takeoffG: +J.takeoffG.toFixed(2), minAirG: 0.04, maxRot: Math.round(rnd(80, 260)),
      });
      demo.jump = null; demo.next = up + rnd(4000, 9000);
    }
  }
  onLive({ ver: 2, state, g, peak: Math.max(g, peak), air, rot, up, pitch: demo.pitch, roll: demo.roll });
}

// ------------------------------------------------------------------ wiring up the page
document.querySelectorAll('.js-connect').forEach((b) => b.addEventListener('click', () => {
  if (app.mode === 'demo') { stopDemo(); return; }                    // header chip doubles as "stop demo"
  if (app.mode === 'ble') { ask('Disconnect from the device?', 'Disconnect').then((ok) => { if (ok) { app.userDisconnect = true; app.device.gatt.disconnect(); } }); }
  else if (!/…/.test($('connPill').textContent)) connect();
}));
document.querySelectorAll('.js-demo').forEach((b) => b.addEventListener('click', () => (app.mode === 'demo' ? stopDemo() : startDemo())));

function showTab(name) {
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  window.scrollTo({ top: 0 });
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
document.querySelectorAll('[data-goto]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.goto)));
['jumpRows', 'wheelieRows'].forEach((id) => $(id).addEventListener('click', (e) => { const r = e.target.closest('.jump'); if (r) r.classList.toggle('open'); }));
$('chkWheelie').checked = app.wheelieOn;
$('chkWheelie').addEventListener('change', (e) => {
  app.wheelieOn = e.target.checked; app.wh = null;
  store.set('js.wheelie', app.wheelieOn ? 'on' : 'off');
  renderWheelies(false);
});
$('btnClearW').addEventListener('click', () => {
  ask('Clear all wheelies from this session?', 'Clear').then((ok) => { if (ok) { app.wheelies = []; saveWheelies(); renderWheelies(false); } });
});
$('btnGps').addEventListener('click', toggleGps);
$('selSens').addEventListener('change', (e) => send(`SENS ${e.target.value}`));
$('btnCal').addEventListener('click', () => {
  ask('Put the bike level on its wheels and keep it completely still, then tap Calibrate. Takes 2 seconds.', 'Calibrate').then((ok) => { if (ok) send('CAL'); });
});
$('btnUpdate').addEventListener('click', () => {
  if (app.mode !== 'ble') { banner('Connect to the device first.'); return; }
  ask('Put the device in update mode? Bluetooth disconnects for up to 10 minutes.', 'Start').then((ok) => {
    if (!ok) return;
    app.userDisconnect = true;                             // don't try to reconnect while it's in update mode
    send('UPDATE');
    banner('Update mode: Bluetooth is off for up to 10 minutes. Tap Connect when it\'s done.');
  });
});
$('selUnits').value = app.units;
$('selUnits').addEventListener('change', (e) => {
  app.units = e.target.value; store.set('js.units', app.units);
  renderJumps(false); renderWheelies(false); renderGpsSpeed();
});
$('btnClear').addEventListener('click', () => {
  ask('Clear all jumps from this session?', 'Clear').then((ok) => { if (ok) { app.jumps = []; saveJumps(); renderJumps(false); } });
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && app.mode !== 'off') { app.wakeLock = null; keepAwake(); } });

renderJumps(false);
renderWheelies(false);
setMode('off', 'Connect');
if (!navigator.bluetooth) banner('Bluetooth isn\'t available in this browser. On iPhone, use the free "Bluefy" app. You can still try the Demo.');
})();
