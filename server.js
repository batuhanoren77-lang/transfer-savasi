'use strict';
// Transfer Savaşı – bağımlılıksız Node sunucusu (HTTP + Server-Sent Events).
// Çalıştır: node server.js   (PORT ortam değişkeni ile port seçilir)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WORLD, SUPER } = require('./players.js');
const poolOf = mode => mode === 'super' ? SUPER : WORLD;
// Botların değer biçmesi havuza göre ayarlanır (Süper Lig'de reytingler daha düşük olduğu için)
const refOf = mode => {
  const o = poolOf(mode).map(p => p.ovr).sort((a, b) => a - b);
  return { lo: o[Math.floor(o.length * .1)], hi: o[Math.floor(o.length * .95)] };
};

const PORT = process.env.PORT || 3000;
const K = process.env.FAST ? 0.03 : 1;           // test için zamanları kısaltır
const START_TOKENS = 20, SLOTS = 5, TURN_MS = 30000;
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

function createRoom(name, n, mode, sealed) {
  const code = genCode();
  if (!code) return null;
  const pid = newPid();
  const r = { code, hostPid: pid, clients: new Set(), tt: null, touched: Date.now(),
    s: { phase: 'lobby', n, mode, sealed, players: [mkPlayer(pid, name, false)], log: [], rev: 0 } };
  rooms.set(code, r);
  return { r, pid };
}

function payload(r, pid) {
  const S = r.s;
  const o = { ...S, queue: undefined, qlen: S.queue ? S.queue.length : 0,
    players: S.players.map(p => ({ name: p.name, bot: p.bot, tokens: p.tokens, squad: p.squad })),
    me: S.players.findIndex(p => p.pid === pid), isHost: pid === r.hostPid, code: r.code, now: Date.now() };
  if (S.auc) {
    o.auc = { ...S.auc, val: undefined };
    if (S.auc.sealed) {            // kapalı zarf: başkalarının tekliflerini gizle, sadece kimin onayladığını göster
      const el = Object.keys(S.auc.val).map(Number);
      o.auc = { ...o.auc, bids: undefined, elig: el, sub: S.players.map((p, i) => S.auc.bids[i] !== undefined), myBid: S.auc.bids[o.me] };
    }
  }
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
  { // Fisher-Yates: havuzdan tamamen rastgele (pozisyondan bağımsız) seçim
    const a = [...poolOf(S.mode)];
    S.ref = refOf(S.mode);
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    S.queue = a.slice(0, S.n * SLOTS);
  }
  S.idx = 0; S.auc = null; S.last = null; S.phase = 'auction'; S.log = ['⚽ Oyun başladı!'];
  S.starts = S.players.map(() => 0);
  S.sealedN = S.sealed ? S.players.length : 0;   // oyuncu sayısı kadar ilk açık artırma kapalı zarf
  nextAuction(r);
}
function botValue(r, i, pl) {
  const S = r.s, ref = S.ref || { lo: 70, hi: 90 };
  const z = clamp((pl.ovr - ref.lo) / Math.max(1, ref.hi - ref.lo), 0, 1.15);
  let v = z * z * 10 * (START_TOKENS / 25) * rnd(.75, 1.25) + 1;
  const sq = S.players[i].squad, e = empty(r, i);
  const have = pos => sq.filter(x => x.pos === pos).length;
  // Dengeli kadro: eksik mevkiler (1 kaleci + defans + orta saha + forvet) öncelikli
  const missing = ['GK', 'DEF', 'MID', 'FWD'].filter(p => have(p) === 0);
  const need = missing.includes(pl.pos);
  if (need) {
    v *= missing.length >= e ? 2.2 : 1.5;          // kalan slotlar sadece eksikleri kapatmaya yetiyorsa çok istekli
    v = Math.max(v, Math.min(4, 1 + START_TOKENS / 6));
  } else {
    if (pl.pos === 'GK') v *= .12;                  // ikinci kaleciye neredeyse hiç para vermez
    else if (have(pl.pos) >= 2) v *= .45;
    if (missing.length >= e) v *= .15;              // kalan slotlar eksikler için ayrıldı
  }
  // Slot başına düşen jeton fazlaysa daha cömert, azsa daha tutumlu
  const per = S.players[i].tokens / Math.max(1, e);
  v *= clamp(per / (START_TOKENS / 5), .75, 1.5);
  return Math.max(1, Math.round(v));
}
function nextAuction(r) {
  const S = r.s;
  if (S.idx >= S.queue.length) return startSim(r);
  if (S.idx < (S.sealedN || 0)) return nextSealed(r);
  const pl = S.queue[S.idx];
  const elig = S.players.map((p, i) => i).filter(i => empty(r, i) > 0);
  // Açılışı başlatma sayısı eşit (ya da eşite en yakın) olsun: en az başlatmış oyunculardan rastgele biri çıkar.
  // Kadrosu dolmuş oyuncu da açık artırmayı başlatabilir; ilk teklifi ondan sonraki uygun oyuncu yapar.
  const least = Math.min(...S.players.map((p, i) => S.starts[i]));
  const starter = pick(S.players.map((p, i) => i).filter(i => S.starts[i] === least));
  S.starts[starter]++;
  let opener = starter;
  for (let k = 0; k < S.players.length && empty(r, opener) <= 0; k++) opener = (opener + 1) % S.players.length;
  const val = {};
  elig.forEach(i => val[i] = botValue(r, i, pl));
  S.auc = { pl, starter, opener, bid: 0, leader: null, passed: [], turn: opener, val, spin: true, deadline: null };
  S.last = null;
  S.log.unshift(`🎲 ${S.players[starter].name} açık artırmayı başlatıyor: ${pl.name}` + (opener !== starter ? ` (kadrosu dolu, ilk teklif ${S.players[opener].name}'de)` : ''));
  commit(r);
  const a = S.auc;
  later(r, 1600, () => { if (S.auc === a) { a.spin = false; armTurn(r); commit(r); } });
}
/* ---------- Kapalı zarf açık artırması ---------- */
const SEALED_MS = 45000, TIE_PAUSE_MS = 3500, SEALED_SHOW_MS = 5000;
function nextSealed(r) {
  const S = r.s, pl = S.queue[S.idx];
  const val = {};
  S.players.forEach((p, i) => { if (empty(r, i) > 0) val[i] = botValue(r, i, pl); });
  const a = S.auc = { pl, sealed: true, bids: {}, passed: [], bid: 0, leader: null, turn: -1, val, spin: true, deadline: null, min: 1, round: 1, history: [], tie: null };
  S.log.unshift(`✉️ Kapalı zarf açık artırması: ${pl.name}`);
  commit(r);
  later(r, 1800, () => { if (S.auc === a) openSealed(r, a); });
}
// Teklif turunu aç (ilk tur ya da eşitlik sonrası yeniden teklif)
function openSealed(r, a) {
  const S = r.s;
  a.spin = false; a.tie = null; a.bids = {};
  a.deadline = Date.now() + SEALED_MS * K;
  Object.keys(a.val).map(Number).forEach(i => {
    if (!S.players[i].bot) return;
    later(r, rnd(1500, 6000), () => {
      if (S.auc !== a || a.bids[i] !== undefined || a.round === undefined) return;
      const rd = a.round;
      const want = Math.round(a.val[i] * rnd(.85, 1.2)) + (rd > 1 ? Math.floor(rnd(0, 2.5)) : 0);
      sealedBid(r, i, Math.max(a.min, Math.min(maxBid(r, i), want)), rd);
    });
  });
  clearTimeout(r.tt);
  const rd = a.round;
  r.tt = later(r, SEALED_MS, () => { if (S.auc === a && a.round === rd) revealSealed(r); });
  commit(r);
}
function sealedBid(r, i, amt, rd) {
  const a = r.s.auc;
  if (!a || !a.sealed || a.spin || a.val[i] === undefined || a.bids[i] !== undefined) return false;
  if (rd !== undefined && rd !== a.round) return false;
  a.bids[i] = clamp(Math.floor(+amt) || a.min, a.min, maxBid(r, i));
  r.s.log.unshift(`✉️ ${r.s.players[i].name} zarfını kapattı`);
  commit(r);
  const round = a.round;
  if (Object.keys(a.val).every(k => a.bids[k] !== undefined)) later(r, 700, () => { if (r.s.auc === a && a.round === round) revealSealed(r); });
  return true;
}
function revealSealed(r) {
  const S = r.s, a = S.auc;
  if (!a || !a.sealed || a.spin) return;
  clearTimeout(r.tt);
  const el = Object.keys(a.val).map(Number);
  el.forEach(i => { if (a.bids[i] === undefined) a.bids[i] = a.min; });   // süre dolunca en düşük zorunlu teklif
  const max = Math.max(...el.map(i => a.bids[i]));
  const cand = el.filter(i => a.bids[i] === max);
  const bids = el.map(i => ({ i, amt: a.bids[i] })).sort((x, y) => y.amt - x.amt);
  // Eşitlik: eşit verenler yeniden teklif verir, daha azını verenler elenir (kimse artıramıyorsa kura)
  // Eşitlikte teklifler yükseldiği sürece tur devam eder; teklif yükselmeyip aynı kalırsa (ya da kimse yükseltemiyorsa) kura
  const raised = a.round === 1 || max > a.min;
  if (cand.length > 1 && raised && cand.some(i => maxBid(r, i) > max)) {
    a.history.push({ bids });
    const keep = {}; cand.forEach(i => keep[i] = a.val[i]);
    a.val = keep; a.min = max; a.round++; a.spin = true; a.bids = {};
    a.tie = { bids, tied: cand, min: max };
    S.log.unshift(`⚖️ Eşitlik! ${cand.map(i => S.players[i].name).join(', ')} ${max} jetonda eşit, yeniden teklif verecek`);
    commit(r);
    later(r, TIE_PAUSE_MS, () => { if (S.auc === a) openSealed(r, a); });
    return;
  }
  const forced = cand.length > 1;                    // teklif yükselmeden eşit kaldı: kura
  const wi = pick(cand), price = max, w = S.players[wi];
  w.tokens -= price;
  w.squad.push({ ...a.pl, paid: price });
  S.log.unshift(`✅ ${a.pl.name} → ${w.name} (${price} jeton, kapalı zarf)`);
  S.last = { pl: a.pl, w: wi, bid: price, sealed: true, bids, forced, rounds: [...a.history, { bids }] };
  S.auc = null; S.idx++;
  commit(r);
  const idx = S.idx;
  later(r, SEALED_SHOW_MS, () => { if (S.idx === idx && !S.auc && S.phase === 'auction') nextAuction(r); });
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
  later(r, 3800, () => { if (S.idx === idx && !S.auc && S.phase === 'auction') nextAuction(r); });
}

/* ---------- Maç simülasyonu ---------- */
// Kadro 5 kişi: 1 kaleci + 4 saha oyuncusu. En iyi kaleci kalede oynar.
// Fazla kaleci sahada çok zayıf oynar, kaleci yoksa en iyi defans oyuncusu kaleye geçer ama zayıf kalır.
const TICKS = 30, TICK_MS = 450, COUNTDOWN_MS = 3000, READY_MS = 90000, BOT_WAIT_MS = 12000;
const YELLOW_P = 0.028, RED_P = 0.0018;     // her dakika-diliminde kart ihtimali (maç başı ~0,85 sarı, ~%9 maçta kırmızı)
const RED_KEEP = 0.5;                       // kırmızı kartlı oyuncunun katkısından geriye kalan oran
const attOf = x => x.pos === 'FWD' ? x.ovr - 1 : x.pos === 'MID' ? x.ovr - 14 : x.pos === 'DEF' ? x.ovr - 24 : x.ovr - 48;
const defOf = x => x.pos === 'DEF' ? x.ovr : x.pos === 'MID' ? x.ovr - 14 : x.pos === 'FWD' ? x.ovr - 26 : x.ovr - 38;
const VAR_P = 0.04;                          // gol başına VAR ile iptal ihtimali (~%12-15 maçta bir gol iptal)
const SHOT = 0.38, CONV = 0.32, BALANCE = 1.5;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function roster(p) {
  const sq = p.squad.slice();
  const gks = sq.filter(x => x.pos === 'GK').sort((a, b) => b.ovr - a.ovr);
  let keeper, keeperR, note = '';
  if (gks.length) { keeper = gks[0]; keeperR = keeper.ovr; if (gks.length > 1) note = 'Fazla kaleci'; }
  else {
    keeper = [...sq].sort((a, b) => defOf(b) - defOf(a))[0];
    keeperR = Math.max(35, defOf(keeper) - 30);
    note = 'Kaleci yok';
  }
  const players = sq.map(x => ({ name: x.name, pos: x.pos, ovr: x.ovr, keeper: x === keeper, att: attOf(x), def: defOf(x), off: x.pos === 'GK' && x !== keeper }));
  // Denge bonusu: kadroda kaçı farklı mevki varsa (kalecisiz takım kaleci sayılmaz)
  const roles = new Set(sq.filter(x => x !== keeper || x.pos === 'GK').map(x => x.pos));
  return { players, keeperR, note, bonus: BALANCE * Math.max(0, roles.size - 2) };
}
function strength(R, reds) {
  const out = R.players.filter(x => !x.keeper);
  const n = Math.max(1, out.length);
  const m = x => reds.has(x.name) ? RED_KEEP : 1;
  const A = out.reduce((s, x) => s + x.att * m(x), 0) / n + R.bonus;
  const kRed = R.players.some(x => x.keeper && reds.has(x.name));
  const D = out.reduce((s, x) => s + x.def * m(x), 0) / n + 0.42 * ((kRed ? R.keeperR * 0.6 : R.keeperR) - 70) + R.bonus;
  return { A, D };
}
function profile(p) {
  const R = roster(p), t = strength(R, new Set()), diff = t.A - t.D;
  const style = diff > 8 ? 'Hücum ağırlıklı' : diff < -8 ? 'Savunma ağırlıklı' : 'Dengeli';
  return { a: Math.round(t.A), d: Math.round(t.D), style, note: R.note };
}
function startSim(r) {
  const S = r.s, ps = S.players, first = [];
  for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) first.push([i, j]);
  S.legs = first.length;
  S.fixtures = ps.length >= 3 ? first.concat(first.map(([a, b]) => [b, a])) : first;
  S.phase = 'sim'; S.auc = null; S.fi = 0;
  S.table = ps.map((p, i) => ({ i, p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0 }));
  S.fp = ps.map(() => 0);                       // fair play puanı: sarı 1, kırmızı 3 (az olan iyi)
  S.prof = ps.map(profile);
  S.goals = {};
  S.live = null; S.pending = null; S.champ = null; S.tiebreak = false;
  S.log.unshift('🏟️ Kadrolar tamam, maçlar başlıyor!');
  commit(r);
  later(r, 3000, () => nextMatch(r));
}

function genMatch(r, a, b, opt = {}) {
  const S = r.s, Rs = [roster(S.players[a]), roster(S.players[b])], idx = [a, b];
  const reds = [new Set(), new Set()];
  const ps = Rs.map(R => Object.fromEntries(R.players.map(p => [p.name, { g: 0, sv: 0, yc: 0, rc: 0 }])));
  const st = { var: [0, 0], poss: [0, 0], shots: [0, 0], sot: [0, 0], saves: [0, 0], yc: [0, 0], rc: [0, 0] };
  const g = [0, 0], ev = [];
  const weighted = (list, wf) => {
    if (!list.length) return null;
    const w = list.map(wf);
    let x = Math.random() * w.reduce((s, y) => s + y, 0);
    for (let k = 0; k < list.length; k++) { x -= w[k]; if (x <= 0) return list[k]; }
    return list[0];
  };
  const giveRed = (t, tm, p, why) => {
    ps[tm][p.name].rc++; st.rc[tm]++; reds[tm].add(p.name);
    ev.push({ t, c: 'r', tm: idx[tm], p: p.name, x: `${t * 3}' 🟥 ${why}: ${p.name} (${S.players[idx[tm]].name})` });
  };
  for (let t = 1; t <= TICKS; t++) {
    // kartlar
    const u = Math.random();
    const forced = opt.redAt && opt.redAt.tick === t;
    if (forced || u < RED_P + YELLOW_P) {
      const tm = forced ? opt.redAt.team : (Math.random() < .5 ? 0 : 1);
      const p = weighted(Rs[tm].players.filter(x => !reds[tm].has(x.name)), x => x.keeper ? .3 : x.pos === 'DEF' ? 1.3 : x.pos === 'MID' ? 1 : .8);
      if (p) {
        if (forced || u < RED_P) giveRed(t, tm, p, 'KIRMIZI KART');
        else {
          const q = ps[tm][p.name];
          q.yc++; st.yc[tm]++;
          if (q.yc >= 2) giveRed(t, tm, p, 'İkinci sarıdan kırmızı');
          else ev.push({ t, c: 'y', tm: idx[tm], p: p.name, x: `${t * 3}' 🟨 Sarı kart: ${p.name} (${S.players[idx[tm]].name})` });
        }
      }
    }
    // hücum
    const sa = strength(Rs[0], reds[0]), sb = strength(Rs[1], reds[1]);
    const pw = x => Math.pow((x.A + x.D) / 2, 3);          // orta saha hakimiyeti: genel denge
    const at = Math.random() < pw(sa) / (pw(sa) + pw(sb)) ? 0 : 1, df = 1 - at;
    st.poss[at]++;
    const AT = at === 0 ? sa : sb, DF = at === 0 ? sb : sa;
    const diff = AT.A - DF.D;
    if (Math.random() < clamp(SHOT * Math.exp(.016 * diff), .08, .6)) {
      const who = weighted(Rs[at].players.filter(x => !x.keeper && !x.off && !reds[at].has(x.name)), x => Math.pow(Math.max(1, x.att), 4));
      if (!who) continue;
      st.shots[at]++;
      const pg = clamp(CONV * Math.exp(.025 * diff), .04, .7);
      const tmName = S.players[idx[at]].name;
      if (Math.random() < pg) {
        g[at]++; ps[at][who.name].g++; st.sot[at]++;
        const gk = at === 0 ? 'a' : 'b';
        ev.push({ t, g: gk, p: who.name, tm: idx[at], x: `${t * 3}' ⚽ GOL! ${who.name} (${tmName})` });
        if (opt.forceVar || Math.random() < VAR_P) {
          // VAR incelemesi: gol iptal (skor ve gol sayıları geri alınır)
          const why = ['ofsayt', 'faul', 'el ile oynama'][Math.floor(Math.random() * 3)], tt = Math.min(TICKS, t + 1);
          g[at]--; ps[at][who.name].g--; st.var[at]++;
          ev.push({ t: tt, g: '-' + gk, c: 'var', p: who.name, tm: idx[at], x: `${tt * 3}' 🖥️ VAR: ${who.name}'in golü iptal edildi (${why})` });
        }
      } else if (Math.random() < .45) {
        st.sot[at]++; st.saves[df]++;
        const kp = Rs[df].players.find(x => x.keeper);
        ps[df][kp.name].sv++;
        ev.push({ t, g: null, x: `${t * 3}' 🧤 ${S.players[idx[df]].name} kalecisi ${who.name}'in şutunu kurtardı` });
      } else if (Math.random() < .3) ev.push({ t, g: null, x: `${t * 3}' 🎯 ${who.name}'in şutu auta gitti` });
    }
  }
  // oyuncu reytingleri (10 üzerinden)
  const ratings = [0, 1].map(tm => {
    const my = g[tm], opp = g[1 - tm];
    return Rs[tm].players.map(p => {
      const q = ps[tm][p.name];
      let x = 6.0 + (my > opp ? .6 : my < opp ? -.4 : .1);
      x += Math.min(q.g, 3) * 1.0;
      if (p.keeper) { x += q.sv * .35 + (opp === 0 ? .8 : 0) - .3 * opp; }
      else if (p.pos === 'DEF') { x += (opp === 0 ? .6 : 0) - .2 * opp; }
      else if (p.pos === 'MID') { x += (my - opp) * .1; }
      x += (p.ovr - 82) / 30 - q.yc * .3 - q.rc * 1.6 + (Math.random() - .5) * .8;
      return { name: p.name, pos: p.pos, r: Math.round(clamp(x, 3, 10) * 10) / 10, g: q.g, sv: q.sv, yc: q.yc, rc: q.rc };
    });
  });
  let motm = null;
  ratings.forEach((list, tm) => list.forEach(p => { if (!motm || p.r > motm.r || (p.r === motm.r && p.g > motm.g)) motm = { ...p, tm: idx[tm] }; }));
  const pc = Math.round(100 * st.poss[0] / TICKS);
  return { id: S.fi, a, b, ga: g[0], gb: g[1], ev, done: false, tickMs: TICK_MS * K, startAt: 0,
    stats: { poss: [pc, 100 - pc], shots: st.shots, sot: st.sot, saves: st.saves, yc: st.yc, rc: st.rc, var: st.var }, ratings, motm };
}

/* sıradaki maç: iki oyuncu da onay verince başlar (botlar otomatik onaylı) */
function nextMatch(r) {
  const S = r.s;
  if (S.phase !== 'sim' || S.fi >= S.fixtures.length) return;
  const [a, b] = S.fixtures[S.fi];
  const ready = [S.players[a].bot, S.players[b].bot];
  const botsOnly = ready[0] && ready[1];
  S.pending = { a, b, ready, botsOnly, deadline: Date.now() + (botsOnly ? BOT_WAIT_MS : READY_MS) * K };
  commit(r);
  clearTimeout(r.pt);
  const fi = S.fi;
  r.pt = later(r, botsOnly ? BOT_WAIT_MS : READY_MS, () => { if (r.s === S && S.pending && S.fi === fi) startMatch(r); });
}
function startMatch(r) {
  const S = r.s, p = S.pending;
  if (!p || S.phase !== 'sim') return;
  clearTimeout(r.pt);
  S.pending = null;
  const m = genMatch(r, p.a, p.b);
  m.startAt = Date.now() + COUNTDOWN_MS * K;
  S.live = m;
  S.log.unshift(`▶ ${S.players[p.a].name} – ${S.players[p.b].name} maçı başladı`);
  commit(r);
  later(r, COUNTDOWN_MS + TICKS * TICK_MS + 1500, () => finishMatch(r));
}
function sortedT(S) { return [...S.table].sort((x, y) => y.p - x.p || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf || S.fp[x.i] - S.fp[y.i]); }
function finishMatch(r) {
  const S = r.s, m = S.live;
  if (!m || m.done) return;
  const ta = S.table[m.a], tb = S.table[m.b];
  ta.gf += m.ga; ta.ga += m.gb; tb.gf += m.gb; tb.ga += m.ga;
  if (m.ga > m.gb) { ta.w++; ta.p += 3; tb.l++; }
  else if (m.ga < m.gb) { tb.w++; tb.p += 3; ta.l++; }
  else { ta.d++; tb.d++; ta.p++; tb.p++; }
  S.fp[m.a] += m.stats.yc[0] + 3 * m.stats.rc[0];
  S.fp[m.b] += m.stats.yc[1] + 3 * m.stats.rc[1];
  m.ev.forEach(e => { if (e.g) { const g = S.goals[e.p] || (S.goals[e.p] = { n: 0, t: e.tm }); g.n += e.g[0] === '-' ? -1 : 1; } });
  m.done = true; S.fi++;
  S.log.unshift(`🏁 ${S.players[m.a].name} ${m.ga}–${m.gb} ${S.players[m.b].name}`);
  if (S.fi >= S.fixtures.length) {
    const s = sortedT(S), k = x => [x.p, x.gf - x.ga, x.gf, -S.fp[x.i]].join();
    const top = s.filter(x => k(x) === k(s[0]));
    if (top.length > 1) { S.champ = pick(top).i; S.tiebreak = true; } else S.champ = s[0].i;
    S.pending = null;
    commit(r);
  } else {
    nextMatch(r);                                // commit içeride
  }
}
function newGame(r) {
  const S = r.s;
  clearTimeout(r.tt); clearTimeout(r.pt);
  const humans = S.players.filter(p => !p.bot).map(p => mkPlayer(p.pid, p.name, false));
  r.s = { phase: 'lobby', n: Math.max(S.n, humans.length), mode: S.mode, sealed: S.sealed, players: humans, log: [], rev: S.rev };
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
    case 'ready': {
      const p = S.pending;
      if (S.phase !== 'sim' || !p || (seat !== p.a && seat !== p.b)) return 'Şimdi olmaz.';
      p.ready[seat === p.a ? 0 : 1] = true;
      S.log.unshift(`✅ ${S.players[seat].name} hazır`);
      if (p.ready[0] && p.ready[1]) startMatch(r); else commit(r);
      return null;
    }
    case 'startnow': {
      const p = S.pending;
      if (S.phase !== 'sim' || !p || !p.botsOnly) return 'Şimdi olmaz.';
      startMatch(r); return null;
    }
    case 'sbid': {
      const a = S.auc;
      if (S.phase !== 'auction' || !a || !a.sealed || a.spin) return 'Şimdi teklif verilemez.';
      if (a.val[seat] === undefined) return 'Bu turda teklif veremezsin.';
      if (a.bids[seat] !== undefined) return 'Zarfın zaten kapalı.';
      const amt = Math.floor(+b.amount);
      if (!(amt >= a.min) || amt > maxBid(r, seat)) return `Teklif ${a.min} ile ${maxBid(r, seat)} arasında olmalı.`;
      sealedBid(r, seat, amt); return null;
    }
    case 'bid': case 'pass': {
      const a = S.auc;
      if (S.phase !== 'auction' || !a || a.sealed || a.spin || a.turn !== seat) return 'Sıra sende değil.';
      if (b.type === 'bid') { const amt = Math.floor(+b.amount); if (!(amt > a.bid) || amt > maxBid(r, seat)) return 'Geçersiz teklif.'; bid(r, seat, amt); }
      else { if (a.leader === null) return 'Açılışta pas geçilemez.'; pass(r, seat); }
      return null;
    }
  }
  return 'Bilinmeyen eylem.';
}

/* ---------- HTTP ---------- */

/* ---- Uygulama simgesi ve manifest (ana ekrana ekleme için) ---- */
const ICON = Buffer.from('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', 'base64');
const MANIFEST = JSON.stringify({ name: 'Transfer Savaşı', short_name: 'Transfer', start_url: '/', display: 'standalone',
  background_color: '#0b1a12', theme_color: '#0b1a12', icons: [{ src: '/icon.png', sizes: '192x192', type: 'image/png', purpose: 'any' }] });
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
    if (req.method === 'GET' && (url.pathname === '/icon.png' || url.pathname === '/apple-touch-icon.png')) {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' });
      return res.end(ICON);
    }
    if (req.method === 'GET' && url.pathname === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(MANIFEST);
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
        const name = clean(b.name, 14), n = Math.min(6, Math.max(2, parseInt(b.n) || 4)), mode = b.mode === 'super' ? 'super' : 'world', sealed = !!b.sealed;
        if (!name) return json(res, 400, { error: 'Adını yaz.' });
        if (rooms.size > 300) return json(res, 503, { error: 'Sunucu dolu, biraz sonra dene.' });
        const o = createRoom(name, n, mode, sealed);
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
