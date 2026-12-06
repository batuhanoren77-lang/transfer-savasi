'use strict';
// Transfer Savaşı – bağımlılıksız Node sunucusu (HTTP + Server-Sent Events).
// Çalıştır: node server.js   (PORT ortam değişkeni ile port seçilir)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const POOL = require('./players.js');

const PORT = process.env.PORT || 3000;
const K = process.env.FAST ? 0.03 : 1;           // test için zamanları kısaltır
const START_TOKENS = 25, SLOTS = 5, TURN_MS = 30000;
const rooms = new Map();

const rnd = (a, b) => a + Math.random() * (b - a);
const pick = a => a[Math.floor(Math.random() * a.length)];
const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
const later = (r, ms, fn) => setTimeout(() => { if (rooms.get(r.code) === r) { try { fn(); } catch (e) { console.error(e); } } }, ms * K);

/* ---------- Oda yönetimi ---------- */
function genCode() {
  const L = 'ABCDEFGHJKLMNPRSTUVYZ';
  for (let t = 0; t < 50; t++) {
    const c = Array.from({ length: 4 }, () => L[Math.floor(Math.random() * L.length)]).join('');
    if (!rooms.has(c)) return c;
  }
  return null;
}
const newPid = () => crypto.randomBytes(9).toString('hex');
const mkPlayer = (pid, name, bot) => ({ pid, name, bot, tokens: START_TOKENS, squad: [] });

function createRoom(name, n) {
  const code = genCode();
  if (!code) return null;
  const pid = newPid();
  const r = { code, hostPid: pid, clients: new Set(), tt: null, touched: Date.now(),
    s: { phase: 'lobby', n, players: [mkPlayer(pid, name, false)], log: [], rev: 0 } };
  rooms.set(code, r);
  return { r, pid };
}

function payload(r, pid) {
  const S = r.s;
  const o = { ...S, queue: undefined, qlen: S.queue ? S.queue.length : 0,
    players: S.players.map(p => ({ name: p.name, bot: p.bot, tokens: p.tokens, squad: p.squad })),
    me: S.players.findIndex(p => p.pid === pid), isHost: pid === r.hostPid, code: r.code, now: Date.now() };
  if (S.auc) o.auc = { ...S.auc, val: undefined };
  return JSON.stringify(o);
}
function broadcast(r) {
  for (const c of r.clients) c.res.write('data: ' + payload(r, c.pid) + '\n\n');
}
function commit(r) {
  r.touched = Date.now();
  r.s.rev++;
  r.s.log = r.s.log.slice(0, 30);
  broadcast(r);
}

/* ---------- Oyun motoru ---------- */
const empty = (r, i) => SLOTS - r.s.players[i].squad.length;
const maxBid = (r, i) => r.s.players[i].tokens - (empty(r, i) - 1);

function startGame(r) {
  const S = r.s;
  let k = 1;
  while (S.players.length < S.n) { S.players.push(mkPlayer('bot' + k, 'Bot ' + k, true)); k++; }
  S.queue = [...POOL].sort(() => Math.random() - .5).slice(0, S.n * SLOTS);
  S.idx = 0; S.auc = null; S.last = null; S.phase = 'auction'; S.log = ['⚽ Oyun başladı!'];
  nextAuction(r);
}
function botValue(r, i, pl) {
  let v = Math.pow(Math.max(0, pl.ovr - 70) / 20, 2) * 10 * rnd(.75, 1.25);
  const sq = r.s.players[i].squad;
  if (pl.pos === 'GK') v *= sq.some(x => x.pos === 'GK') ? .3 : 1.15;
  else if (sq.filter(x => x.pos === pl.pos).length >= 2) v *= .7;
  return Math.max(1, Math.round(v));
}
function nextAuction(r) {
  const S = r.s;
  if (S.idx >= S.queue.length) return startSim(r);
  const pl = S.queue[S.idx];
  const elig = S.players.map((p, i) => i).filter(i => empty(r, i) > 0);
  const starter = pick(elig);
  const val = {};
  elig.forEach(i => val[i] = botValue(r, i, pl));
  S.auc = { pl, starter, bid: 0, leader: null, passed: [], turn: starter, val, spin: true, deadline: null };
  S.last = null;
  S.log.unshift(`🎲 ${S.players[starter].name} açık artırmayı başlatıyor: ${pl.name}`);
  commit(r);
  const a = S.auc;
  later(r, 1600, () => { if (S.auc === a) { a.spin = false; armTurn(r); commit(r); } });
}
function armTurn(r) {
  const S = r.s, a = S.auc;
  clearTimeout(r.tt);
  a.deadline = null;
  const p = S.players[a.turn];
  if (p.bot) {
    r.tt = later(r, rnd(700, 1400), () => botMove(r, a));
  } else {
    a.deadline = Date.now() + TURN_MS;
    const turn = a.turn;
    r.tt = later(r, TURN_MS, () => {
      if (S.auc !== a || a.turn !== turn) return;
      if (a.leader === null) bid(r, turn, 1); else pass(r, turn);
    });
  }
}
function botMove(r, a) {
  const S = r.s;
  if (S.auc !== a) return;
  const i = a.turn, v = a.val[i] || 1, mb = maxBid(r, i);
  if (a.leader === null) return bid(r, i, v >= 6 && mb >= 2 && Math.random() < .3 ? 2 : 1);
  const want = Math.min(v, mb);
  if (a.bid + 1 <= want) {
    let amt = a.bid + 1;
    if (want - a.bid >= 3 && Math.random() < .3) amt = a.bid + 2;
    bid(r, i, Math.min(amt, want));
  } else pass(r, i);
}
function nextTurn(r, from) {
  const a = r.s.auc, n = r.s.players.length;
  for (let k = 1; k < n; k++) {
    const j = (from + k) % n;
    if (j === a.leader || a.passed.includes(j) || empty(r, j) <= 0 || maxBid(r, j) <= a.bid) continue;
    return j;
  }
  return -1;
}
function bid(r, i, amt) {
  const a = r.s.auc;
  amt = Math.floor(amt);
  if (!(amt > a.bid) || amt > maxBid(r, i)) return;
  a.bid = amt; a.leader = i;
  r.s.log.unshift(`💰 ${r.s.players[i].name}: ${amt} jeton`);
  advance(r, i);
}
function pass(r, i) {
  const a = r.s.auc;
  if (a.leader === null) return;
  a.passed.push(i);
  r.s.log.unshift(`✋ ${r.s.players[i].name} pas geçti`);
  advance(r, i);
}
function advance(r, from) {
  const a = r.s.auc, nx = nextTurn(r, from);
  if (nx < 0) return endAuction(r);
  a.turn = nx;
  armTurn(r);
  commit(r);
}
function endAuction(r) {
  const S = r.s, a = S.auc, w = S.players[a.leader];
  clearTimeout(r.tt);
  w.tokens -= a.bid;
  w.squad.push({ ...a.pl, paid: a.bid });
  S.log.unshift(`✅ ${a.pl.name} → ${w.name} (${a.bid} jeton)`);
  S.last = { pl: a.pl, w: a.leader, bid: a.bid };
  S.auc = null; S.idx++;
  commit(r);
  const idx = S.idx;
  later(r, 2200, () => { if (S.idx === idx && !S.auc && S.phase === 'auction') nextAuction(r); });
}

/* ---------- Maç simülasyonu ---------- */
function teamStats(p) {
  const out = p.squad.filter(x => x.pos !== 'GK');
  const gk = p.squad.filter(x => x.pos === 'GK').sort((a, b) => b.ovr - a.ovr)[0];
  const attOf = x => x.pos === 'FWD' ? x.ovr : x.pos === 'MID' ? x.ovr - 6 : x.ovr - 25;
  const defOf = x => x.pos === 'DEF' ? x.ovr : x.pos === 'MID' ? x.ovr - 12 : x.ovr - 32;
  const n = Math.max(1, out.length);
  const A = out.reduce((s, x) => s + attOf(x), 0) / n;
  let D = out.reduce((s, x) => s + defOf(x), 0) / n;
  D = (D * 2 + (gk ? gk.ovr : 48) * 1.4) / 3.4;
  return { A, D, out, attOf };
}
function startSim(r) {
  const S = r.s, ps = S.players, fixtures = [];
  for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) fixtures.push([i, j]);
  S.phase = 'sim'; S.auc = null; S.fixtures = fixtures; S.fi = 0;
  S.table = ps.map((p, i) => ({ i, p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0 }));
  S.live = null; S.champ = null; S.tiebreak = false;
  S.log.unshift('🏟️ Kadrolar tamam, maçlar başlıyor!');
  commit(r);
  later(r, 4000, () => runMatch(r));
}
function genMatch(r, a, b) {
  const S = r.s, A = teamStats(S.players[a]), B = teamStats(S.players[b]);
  const scorer = ts => {
    const w = ts.out.map(x => Math.pow(ts.attOf(x), 4));
    let x = Math.random() * w.reduce((s, y) => s + y, 0);
    for (let k = 0; k < w.length; k++) { x -= w[k]; if (x <= 0) return ts.out[k].name; }
    return ts.out[0] ? ts.out[0].name : 'Kaleci';
  };
  let ga = 0, gb = 0;
  const ev = [];
  for (let t = 1; t <= 30; t++) {
    const atkA = Math.random() < A.A / (A.A + B.A);
    const att = atkA ? A : B, def = atkA ? B : A;
    if (Math.random() < .34) {
      const pg = Math.min(.7, Math.max(.05, .3 * Math.pow(att.A / def.D, 3.2)));
      if (Math.random() < pg) {
        if (atkA) ga++; else gb++;
        ev.push({ t, g: atkA ? 'a' : 'b', x: `${t * 3}' ⚽ GOL! ${scorer(att)} (${S.players[atkA ? a : b].name})` });
      } else if (Math.random() < .35) ev.push({ t, g: null, x: `${t * 3}' 🧤 ${S.players[atkA ? b : a].name} kalecisi kurtardı` });
    }
  }
  return { id: S.fi, a, b, ga, gb, ev, done: false };
}
function runMatch(r) {
  const S = r.s;
  if (S.phase !== 'sim' || S.fi >= S.fixtures.length || (S.live && !S.live.done)) return;
  const [a, b] = S.fixtures[S.fi];
  S.live = genMatch(r, a, b);
  commit(r);
  later(r, 30 * 110 + 1500, () => finishMatch(r));
}
function sortedT(S) { return [...S.table].sort((x, y) => y.p - x.p || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf); }
function finishMatch(r) {
  const S = r.s, m = S.live;
  if (!m || m.done) return;
  const ta = S.table[m.a], tb = S.table[m.b];
  ta.gf += m.ga; ta.ga += m.gb; tb.gf += m.gb; tb.ga += m.ga;
  if (m.ga > m.gb) { ta.w++; ta.p += 3; tb.l++; }
  else if (m.ga < m.gb) { tb.w++; tb.p += 3; ta.l++; }
  else { ta.d++; tb.d++; ta.p++; tb.p++; }
  m.done = true; S.fi++;
  S.log.unshift(`🏁 ${S.players[m.a].name} ${m.ga}–${m.gb} ${S.players[m.b].name}`);
  if (S.fi >= S.fixtures.length) {
    const s = sortedT(S);
    const top = s.filter(x => x.p === s[0].p && x.gf - x.ga === s[0].gf - s[0].ga && x.gf === s[0].gf);
    if (top.length > 1) { S.champ = pick(top).i; S.tiebreak = true; } else S.champ = s[0].i;
  } else later(r, 4000, () => runMatch(r));
  commit(r);
}
function newGame(r) {
  const S = r.s;
  clearTimeout(r.tt);
  const humans = S.players.filter(p => !p.bot).map(p => mkPlayer(p.pid, p.name, false));
  r.s = { phase: 'lobby', n: Math.max(S.n, humans.length), players: humans, log: [], rev: S.rev };
  commit(r);
}

/* ---------- Eylemler ---------- */
function act(r, pid, b) {
  const S = r.s;
  const seat = S.players.findIndex(p => p.pid === pid);
  if (seat < 0) return 'Bu odada oyuncu değilsin.';
  switch (b.type) {
    case 'start':
      if (pid !== r.hostPid || S.phase !== 'lobby') return 'Sadece kurucu başlatabilir.';
      startGame(r); return null;
    case 'newgame':
      if (pid !== r.hostPid || S.phase !== 'sim' || S.champ === null) return 'Şimdi olmaz.';
      newGame(r); return null;
    case 'bid': case 'pass': {
      const a = S.auc;
      if (S.phase !== 'auction' || !a || a.spin || a.turn !== seat) return 'Sıra sende değil.';
      if (b.type === 'bid') { const amt = Math.floor(+b.amount); if (!(amt > a.bid) || amt > maxBid(r, seat)) return 'Geçersiz teklif.'; bid(r, seat, amt); }
      else { if (a.leader === null) return 'Açılışta pas geçilemez.'; pass(r, seat); }
      return null;
    }
  }
  return 'Bilinmeyen eylem.';
}

/* ---------- HTTP ---------- */
const INDEX = () => fs.readFileSync(path.join(__dirname, fs.existsSync(path.join(__dirname, 'index.html')) ? 'index.html' : 'public/index.html'));
function readBody(req) {
  return new Promise((res, rej) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 4096) { rej(new Error('big')); req.destroy(); } });
    req.on('end', () => { try { res(JSON.parse(d || '{}')); } catch (e) { rej(e); } });
  });
}
const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(INDEX());
    }
    if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { ok: true, rooms: rooms.size });
    if (req.method === 'GET' && url.pathname === '/api/events') {
      const r = rooms.get((url.searchParams.get('code') || '').toUpperCase());
      if (!r) return json(res, 404, { error: 'Oda bulunamadı.' });
      const pid = url.searchParams.get('pid') || '';
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write('retry: 2000\n\n');
      const c = { res, pid };
      r.clients.add(c);
      res.write('data: ' + payload(r, pid) + '\n\n');
      req.on('close', () => r.clients.delete(c));
      return;
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const b = await readBody(req);
      if (url.pathname === '/api/create') {
        const name = clean(b.name, 14), n = Math.min(6, Math.max(2, parseInt(b.n) || 4));
        if (!name) return json(res, 400, { error: 'Adını yaz.' });
        if (rooms.size > 300) return json(res, 503, { error: 'Sunucu dolu, biraz sonra dene.' });
        const o = createRoom(name, n);
        if (!o) return json(res, 503, { error: 'Oda açılamadı.' });
        return json(res, 200, { code: o.r.code, pid: o.pid });
      }
      const r = rooms.get(String(b.code || '').toUpperCase());
      if (!r) return json(res, 404, { error: 'Oda bulunamadı.' });
      r.touched = Date.now();
      if (url.pathname === '/api/join') {
        const S = r.s;
        if (b.pid && S.players.some(p => p.pid === b.pid)) return json(res, 200, { pid: b.pid });
        const name = clean(b.name, 14);
        if (!name) return json(res, 400, { error: 'Adını yaz.' });
        if (S.phase !== 'lobby') return json(res, 409, { error: 'Oyun çoktan başladı.' });
        if (S.players.length >= S.n) return json(res, 409, { error: 'Oda dolu.' });
        if (S.players.some(p => p.name.toLowerCase() === name.toLowerCase())) return json(res, 409, { error: 'Bu ad odada kullanılıyor, başka bir ad seç.' });
        const pid = newPid();
        S.players.push(mkPlayer(pid, name, false));
        S.log.unshift(`👋 ${name} odaya katıldı`);
        commit(r);
        return json(res, 200, { pid });
      }
      if (url.pathname === '/api/act') {
        const err = act(r, String(b.pid || ''), b);
        return err ? json(res, 400, { error: err }) : json(res, 200, { ok: true });
      }
    }
    json(res, 404, { error: 'Bulunamadı' });
  } catch (e) {
    json(res, 400, { error: 'Hatalı istek' });
  }
});

setInterval(() => { for (const r of rooms.values()) for (const c of r.clients) c.res.write(': ping\n\n'); }, 20000);
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) if (now - r.touched > 6 * 3600 * 1000 && r.clients.size === 0) { clearTimeout(r.tt); rooms.delete(code); }
}, 600000);

server.listen(PORT, () => console.log('Transfer Savaşı hazır: http://localhost:' + PORT));
