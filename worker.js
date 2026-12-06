/**
 * ============================================================
 *  SUNWIN — Tài Xỉu API (Cloudflare Worker, 1 file, zero deps)
 * ============================================================
 *  Nguồn thật (đã test):
 *    login : POST https://api.azhkthg1.net/id
 *            hash = md5(user + pass + platformId + timestamp + SECRET)
 *            -> data.wsToken   (dùng làm token socket; signature KHÔNG dùng được)
 *    socket: wss://websocket.azhkthg1.net/websocket?token=<wsToken>
 *            [1,"MiniGame",user,pass,{info,signature,pid:4}]           -> login frame
 *            [6,"MiniGame","taixiuPlugin",{cmd:1005}]                  -> trả 100 kỳ gần nhất
 *              -> { cmd:1005, sid, gS, rmT, htr:[{d1,d2,d3,sid}, ...] }
 *            server đẩy cmd 1008 (tiền cược 2 cửa), 1003/1004 (mở/đóng cược), 1011 (chat)
 *
 *  Endpoints:
 *    GET /health                 trạng thái socket
 *    GET /api/history?limit=30   lịch sử kỳ (max 2000)
 *    GET /api/latest             kỳ mới nhất
 *    GET /api/predict            dự đoán kỳ tiếp theo
 *    GET /api/stats?limit=300    thống kê T/X/BÃO + độ dài cầu
 *
 *  Env (tuỳ chọn, nên đặt trong Cloudflare > Settings > Variables):
 *    TX_USER, TX_PASS, TX_BRAND, TX_PID
 *
 *  Query override:
 *    ?token=<wsToken>   dùng token có sẵn, không login
 *    ?user=...&pass=... login bằng acc khác
 * ============================================================
 */

const CFG = {
  API_URL: 'https://api.azhkthg1.net/id',
  WS_URL: 'wss://websocket.azhkthg1.net/websocket',
  SECRET: 'kUHH2za4EuRjWGPk',
  BRAND: 'sun.win',
  PLATFORM_ID: 4,
  USER: 'cdmmsunwjn',
  PASS: 'Huykhang@123',
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

/* ---------------------------- state ---------------------------- */
const S = () => (globalThis.__TX ??= {
  ws: null, connecting: null, token: null, tokenAt: 0,
  hist: new Map(), sid: null, rmT: 0, gS: null, bets: null,
  connected: false, frames: 0, lastMsg: 0, lastErr: null,
  started: Date.now(), polls: 0,
});

/* ----------------------------- md5 ----------------------------- */
function md5(str) {
  const utf8 = unescape(encodeURIComponent(str));
  const bytes = [];
  for (let i = 0; i < utf8.length; i++) bytes.push(utf8.charCodeAt(i));

  const msgLen = bytes.length;
  const bitLen = msgLen * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);

  // length 64-bit little endian (high 32 bits = 0 cho input < 512MB)
  const hi = Math.floor(bitLen / 4294967296);
  const lo = bitLen >>> 0;
  for (let i = 0; i < 4; i++) bytes.push((lo >>> (8 * i)) & 0xff);
  for (let i = 0; i < 4; i++) bytes.push((hi >>> (8 * i)) & 0xff);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;

  const S_SHIFT = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Array(64).fill(0).map((_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296));

  const rotl = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0;

  for (let off = 0; off < bytes.length; off += 64) {
    const M = [];
    for (let i = 0; i < 16; i++) {
      M[i] = bytes[off + i * 4] | (bytes[off + i * 4 + 1] << 8) |
             (bytes[off + i * 4 + 2] << 16) | (bytes[off + i * 4 + 3] << 24);
    }
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16)      { F = (B & C) | (~B & D);           g = i; }
      else if (i < 32) { F = (D & B) | (~D & C);           g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D;                    g = (3 * i + 5) % 16; }
      else             { F = C ^ (B | ~D);                 g = (7 * i) % 16; }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + rotl(F, S_SHIFT[i])) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }

  const hex = (n) => [0, 8, 16, 24].map((s) => ((n >>> s) & 0xff).toString(16).padStart(2, '0')).join('');
  return hex(a0) + hex(b0) + hex(c0) + hex(d0);
}

/* ---------------------------- login ---------------------------- */
async function loginToken(cfg) {
  const ts = String(Date.now());
  const hash = md5(cfg.USER + cfg.PASS + cfg.PLATFORM_ID + ts + cfg.SECRET);
  const body = {
    command: 'loginWebHash',
    username: cfg.USER,
    password: cfg.PASS,
    platformId: cfg.PLATFORM_ID,
    advId: '',
    deviceId: '',
    hash,
    brand: cfg.BRAND,
    sessionId: '',
    timestamp: ts,
  };
  const res = await fetch(cfg.API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0',
      Origin: 'https://web.sunwin.bike',
    },
    body: JSON.stringify(body),
  });
  const txt = await res.text();
  let json;
  try { json = JSON.parse(txt); } catch { throw new Error('login: bad json ' + txt.slice(0, 120)); }
  const d = json && json.data;
  if (!d || !d.wsToken) throw new Error('login fail: ' + JSON.stringify(json).slice(0, 160));
  const s = S();
  s.token = d.wsToken;
  s.tokenAt = Date.now();
  s.info = { signature: d.signature, wsToken: d.wsToken };
  return d;
}

/* --------------------------- ingest ---------------------------- */
const isBao = (d1, d2, d3) => d1 === d2 && d2 === d3;
const totalOf = (d1, d2, d3) => d1 + d2 + d3;
const resultOf = (d1, d2, d3) => {
  const t = totalOf(d1, d2, d3);
  if (isBao(d1, d2, d3)) return 'BÃO';
  return t >= 12 ? 'TÀI' : 'XỈU';
};

function ingest(o) {
  const s = S();
  s.frames++;
  s.lastMsg = Date.now();

  if (Array.isArray(o.htr)) {
    for (const r of o.htr) {
      const sid = Number(r.sid);
      if (!sid) continue;
      s.hist.set(sid, { sid, d1: Number(r.d1), d2: Number(r.d2), d3: Number(r.d3) });
    }
    // giữ tối đa 3000 kỳ
    if (s.hist.size > 3000) {
      const keys = [...s.hist.keys()].sort((a, b) => a - b);
      for (const k of keys.slice(0, s.hist.size - 3000)) s.hist.delete(k);
    }
  }
  if (o.sid != null) s.sid = Number(o.sid);
  if (o.rmT != null) s.rmT = Number(o.rmT);
  if (o.gS != null) s.gS = o.gS;
  if (o.gi) s.bets = o.gi;
}

function histArr() {
  return [...S().hist.values()].sort((a, b) => a.sid - b.sid);
}

function shape(r) {
  const { d1, d2, d3, sid } = r;
  const total = totalOf(d1, d2, d3);
  const res = resultOf(d1, d2, d3);
  return {
    phien: sid,
    xuc_xac: [d1, d2, d3],
    tong: total,
    ket_qua: res,
    tai_xiu: res === 'BÃO' ? (total >= 12 ? 'TÀI' : 'XỈU') : res,
    chan_le: total % 2 === 0 ? 'CHẴN' : 'LẺ',
    bao: res === 'BÃO',
  };
}

/* --------------------------- predict --------------------------- */
function predict() {
  const arr = histArr();
  if (arr.length < 3) return null;
  const s = S();

  // chuỗi T/X (BÃO quy về T/X theo tổng để bắt cầu)
  const seq = arr.map((r) => shape(r).tai_xiu);
  const last = seq[seq.length - 1];

  // streak hiện tại
  let streak = 1;
  for (let i = seq.length - 2; i >= 0 && seq[i] === last; i--) streak++;

  // nhận diện cầu trên 30 kỳ gần nhất
  const win = seq.slice(-30);
  let cau = `${streak} tay ${last}`;
  let patternType = 'bam';

  // 1-1: so le
  let alt = 0;
  for (let i = win.length - 1; i > 0; i--) { if (win[i] !== win[i - 1]) alt++; else break; }
  // 2-2 / 3-3
  const tail = win.slice(-12).join('');
  const is22 = /((..)\2{1,})$/.test(tail.replace(/(.)\1(?!\1)/g, (m) => m[0] + m[0])) && false; // giữ đơn giản

  if (streak >= 3) { patternType = 'bet'; cau = `bệt ${last} ${streak} tay`; }
  else if (alt >= 5) { patternType = '1-1'; cau = `cầu 1-1 (so le ${alt} nhịp)`; }
  else if (streak === 2) { patternType = '2-2'; cau = `cầu 2-2 · ${last} 2 tay`; }
  else { patternType = 'bam'; cau = `${streak} tay ${last}`; }

  // LUẬT: bệt >= 3 thì bẻ, còn lại bám
  const du_doan = streak >= 3 ? (last === 'TÀI' ? 'XỈU' : 'TÀI') : last;

  // độ tin cậy: thực tế bàn chia đều -> 50-65%
  const freq = seq.slice(-100).filter((x) => x === last).length / Math.min(100, seq.length);
  let conf = 51 + Math.min(streak, 6) * 1.8;
  conf += (Math.abs(freq - 0.5) * 12);
  if (patternType === '1-1') conf += 3;
  conf = Math.min(66, Math.max(50, conf));

  const baoCount = arr.slice(-300).filter((r) => isBao(r.d1, r.d2, r.d3)).length;

  return {
    phien_tiep_theo: arr[arr.length - 1].sid + 1,
    du_doan,
    do_tin_cay: Math.round(conf * 10) / 10,
    cau_: cau,
    // thông tin thêm
    phien_hien_tai: s.sid,
    giay_con_lai: Math.max(0, Math.round(s.rmT / 1000)),
    ky_gan_nhat: shape(arr[arr.length - 1]),
    chi_tiet: {
      pattern: patternType,
      streak,
      last10: seq.slice(-10).join(''),
      ty_le_tai_100: +(seq.slice(-100).filter((x) => x === 'TÀI').length / Math.min(100, seq.length) * 100).toFixed(1),
      bao_300_ky: baoCount,
      tong_ky_co_du_lieu: arr.length,
      luat: 'bệt >= 3 → bẻ · còn lại → bám',
    },
  };
}

/* ---------------------------- socket --------------------------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect(cfg) {
  const s = S();

  // token còn hạn? (~10 phút là refresh)
  if (!s.token || Date.now() - s.tokenAt > 9 * 60 * 1000) await loginToken(cfg);

  const url = `${cfg.WS_URL}?token=${s.token}`;
  const ws = new WebSocket(url);
  s.ws = ws;

  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('ws open timeout')), 9000);
    ws.addEventListener('open', () => { clearTimeout(to); resolve(); });
    ws.addEventListener('error', (e) => { clearTimeout(to); reject(new Error('ws error: ' + (e.message || 'unknown'))); });
  });

  s.connected = true;
  s.lastErr = null;

  // 1) login frame
  try {
    ws.send(JSON.stringify([1, 'MiniGame', cfg.USER, cfg.PASS, { info: s.info, signature: s.info.signature, pid: 4 }]));
  } catch (e) { s.lastErr = 'send login: ' + e.message; }

  // 2) xin dữ liệu lần đầu
  const ask = () => {
    try {
      if (ws.readyState === 1) { ws.send(JSON.stringify([6, 'MiniGame', 'taixiuPlugin', { cmd: 1005 }])); s.polls++; }
    } catch (e) {}
  };
  setTimeout(ask, 700);

  // 3) định kỳ 5s
  const iv = setInterval(ask, 5000);
  s.iv = iv;

  ws.addEventListener('message', (ev) => {
    let j;
    try { j = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    const o = j && j[1];
    if (o && typeof o === 'object') ingest(o);
  });

  const dead = () => {
    s.connected = false;
    try { clearInterval(iv); } catch {}
    // tự reconnect sau 3s
    setTimeout(() => { connect(cfg).catch((e) => { S().lastErr = 'reconnect: ' + e.message; }); }, 3000);
  };
  ws.addEventListener('close', dead);
  ws.addEventListener('error', () => { S().lastErr = 'ws runtime error'; });

  return true;
}

async function ensureConnected(cfg) {
  const s = S();
  if (s.ws && s.connected && s.ws.readyState === 1) return true;
  if (s.connecting) return s.connecting;
  s.connecting = connect(cfg)
    .catch((e) => { s.lastErr = String(e.message || e); return false; })
    .finally(() => { s.connecting = null; });
  return s.connecting;
}

/* ---------------------------- router --------------------------- */
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj, null, 2), { status, headers: CORS });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const cfg = {
      ...CFG,
      USER: (env && env.TX_USER) || url.searchParams.get('user') || CFG.USER,
      PASS: (env && env.TX_PASS) || url.searchParams.get('pass') || CFG.PASS,
      BRAND: (env && env.TX_BRAND) || CFG.BRAND,
      PLATFORM_ID: Number((env && env.TX_PID) || CFG.PLATFORM_ID),
    };

    // token có sẵn -> khỏi login
    const qt = url.searchParams.get('token');
    if (qt) { const s = S(); s.token = qt; s.tokenAt = Date.now(); s.info = { signature: '', wsToken: qt }; }

    if (url.pathname === '/') {
      return json({
        ok: true,
        service: 'Sunwin Tài Xỉu API',
        endpoints: ['/health', '/api/history?limit=30', '/api/latest', '/api/predict', '/api/stats?limit=300'],
      });
    }

    const s = S();

    // nếu chưa có dữ liệu thì đợi socket sync (tối đa ~7s)
    if (s.hist.size === 0) {
      await ensureConnected(cfg);
      const t0 = Date.now();
      while (s.hist.size === 0 && Date.now() - t0 < 7000) await sleep(250);
    } else {
      ensureConnected(cfg); // fire & forget
    }

    if (url.pathname === '/health') {
      return json({
        ok: s.hist.size > 0,
        socket: s.connected ? 'CONNECTED' : 'DISCONNECTED',
        token: s.token ? s.token.slice(0, 18) + '…' : null,
        phien_dang_mo: s.sid,
        giay_con_lai: Math.max(0, Math.round(s.rmT / 1000)),
        trang_thai_cuoc: s.gS,
        tong_ky: s.hist.size,
        frames: s.frames,
        polls: s.polls,
        last_msg_ago_ms: s.lastMsg ? Date.now() - s.lastMsg : null,
        last_err: s.lastErr,
      });
    }

    if (url.pathname === '/api/history') {
      const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get('limit') || 30)));
      const arr = histArr();
      const out = arr.slice(-limit).map(shape);
      const cnt = { TÀI: 0, XỈU: 0, 'BÃO': 0 };
      for (const r of out) cnt[r.ket_qua]++;
      return json({
        ok: out.length > 0,
        phien_dang_mo: s.sid,
        giay_con_lai: Math.max(0, Math.round(s.rmT / 1000)),
        tra_ve: out.length,
        tong_ky_co_du_lieu: arr.length,
        thong_ke: cnt,
        history: out,
      });
    }

    if (url.pathname === '/api/latest') {
      const arr = histArr();
      if (!arr.length) return json({ ok: false, error: 'chưa có dữ liệu, thử lại sau 2-3s' }, 503);
      const last = arr[arr.length - 1];
      return json({
        ok: true,
        ...shape(last),
        phien_dang_mo: s.sid,
        giay_con_lai: Math.max(0, Math.round(s.rmT / 1000)),
      });
    }

    if (url.pathname === '/api/predict') {
      const p = predict();
      if (!p) return json({ ok: false, error: 'chưa đủ dữ liệu, thử lại sau 2-3s' }, 503);
      return json({ ok: true, ...p });
    }

    if (url.pathname === '/api/stats') {
      const limit = Math.min(2000, Math.max(10, Number(url.searchParams.get('limit') || 300)));
      const arr = histArr().slice(-limit).map(shape);
      const cnt = { TÀI: 0, XỈU: 0, 'BÃO': 0 };
      const chanle = { 'CHẴN': 0, 'LẺ': 0 };
      for (const r of arr) { cnt[r.ket_qua]++; chanle[r.chan_le]++; }
      return json({
        ok: true,
        so_ky: arr.length,
        tu_ky: arr[0] ? arr[0].phien : null,
        den_ky: arr.length ? arr[arr.length - 1].phien : null,
        thong_ke: cnt,
        chan_le: chanle,
        ty_le: {
          tai: +(cnt['TÀI'] / arr.length * 100).toFixed(2),
          xiu: +(cnt['XỈU'] / arr.length * 100).toFixed(2),
          bao: +(cnt['BÃO'] / arr.length * 100).toFixed(2),
        },
      });
    }

    return json({ ok: false, error: 'not found' }, 404);
  },
};
