// 로포키 플레이 서버: node server.js
// public/ 화면을 보내 주고, 모든 접속자가 함께 보는 데이터(누적 플레이 수, 최고 기록,
// 지금 접속 중인 사람 수, 유저가 올린 게임)를 서버가 보관한다.
// 저장 위치는 store.js가 정한다: DATABASE_URL이 있으면 Postgres, 없으면 data/db.json.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openStore } from './store.js';

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || ''; // 설정하면 업로드 게임 삭제 가능
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');

const GAME_ID = /^[a-z0-9_]{1,40}$/;
const SID = /^[A-Za-z0-9_-]{8,40}$/;
const LIVE_MS = 15 * 1000;        // 15초 안에 신호를 보낸 사람만 '접속 중'
const MAX_GAME_KEYS = 500;
const MAX_UPLOADS = 100;
const MAX_CODE = 300 * 1024;      // 업로드 게임 코드 300KB까지
const MAX_BODY = 400 * 1024;
const MAX_SCORE = 10_000_000;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// ---------- 저장 ----------
// db: { plays: {게임id: 횟수}, best: {게임id: {score, name}}, uploads: [{id,title,author,desc,code,at}] }
// 저장된 데이터를 다 읽어 오기 전에는 서버를 열지 않는다(빈 데이터로 덮어쓰지 않도록).
const store = await openStore(ROOT);
let db;
try {
  db = await store.load();
} catch (e) {
  console.error('저장된 데이터를 불러오지 못해 서버를 멈춥니다:', e.message);
  process.exit(1);
}
console.log(`저장소: ${store.kind} · 업로드 게임 ${db.uploads.length}개`);

function save() {
  return store.flush().catch((e) => console.error('저장 실패(다음에 다시 시도):', e.message));
}
setInterval(save, 2000);

// ---------- 실시간 접속자 ----------
const sessions = new Map(); // sid → { game, t }
function liveStats() {
  const now = Date.now();
  const live = {};
  let online = 0;
  for (const [sid, s] of sessions) {
    if (now - s.t > LIVE_MS) { sessions.delete(sid); continue; }
    online++;
    if (s.game) live[s.game] = (live[s.game] || 0) + 1;
  }
  return { live, online };
}

function stats() {
  const { live, online } = liveStats();
  return {
    plays: db.plays,
    best: db.best,
    live,
    online,
    uploads: db.uploads.map(({ code, ...meta }) => meta), // 코드는 플레이할 때만 따로 받는다
  };
}

// 화면에 그대로 들어가는 글자라 태그·따옴표를 지운다
function clean(v, max) {
  return String(v ?? '').replace(/[<>&"'`\\\u0000-\u001f]/g, '').trim().slice(0, max);
}

const knownKey = (obj, id) => id in obj || Object.keys(obj).length < MAX_GAME_KEYS;

// ---------- API ----------
async function api(method, url, body, req) {
  const p = url.pathname;

  if (method === 'POST' && p === '/api/ping') {
    if (!SID.test(body.sid || '')) return [400, { error: '잘못된 요청' }];
    const game = GAME_ID.test(body.game || '') ? body.game : null;
    if (sessions.has(body.sid) || sessions.size < 5000) sessions.set(body.sid, { game, t: Date.now() });
    return [200, stats()];
  }

  if (method === 'GET' && p === '/api/stats') return [200, stats()];

  if (method === 'POST' && p === '/api/play') {
    const id = body.id;
    if (!GAME_ID.test(id || '') || !knownKey(db.plays, id)) return [400, { error: '잘못된 게임' }];
    db.plays[id] = (db.plays[id] || 0) + 1;
    store.setPlays(id, db.plays[id]);
    return [200, { plays: db.plays[id] }];
  }

  if (method === 'POST' && p === '/api/score') {
    const id = body.id;
    const score = Math.floor(Number(body.score));
    if (!GAME_ID.test(id || '') || !Number.isFinite(score) || score < 0 || score > MAX_SCORE) {
      return [400, { error: '잘못된 기록' }];
    }
    const cur = db.best[id];
    if ((!cur || score > cur.score) && knownKey(db.best, id)) {
      db.best[id] = { score, name: clean(body.name, 12) || '플레이어' };
      store.setBest(id, db.best[id]);
    }
    return [200, { best: db.best[id] || null }];
  }

  const m = p.match(/^\/api\/uploads\/([a-z0-9_]{1,40})$/);
  if (m && method === 'GET') {
    const g = db.uploads.find((u) => u.id === m[1]);
    return g ? [200, { code: g.code }] : [404, { error: '없는 게임' }];
  }
  if (m && method === 'DELETE') {
    if (!ADMIN_KEY || req.headers['x-admin-key'] !== ADMIN_KEY) return [403, { error: '권한 없음' }];
    const before = db.uploads.length;
    await store.removeGame(m[1]);
    db.uploads = db.uploads.filter((u) => u.id !== m[1]);
    delete db.plays[m[1]];
    delete db.best[m[1]];
    return [200, { deleted: before - db.uploads.length }];
  }

  if (method === 'POST' && p === '/api/uploads') {
    const title = clean(body.title, 30);
    const author = clean(body.author, 12) || '크리에이터';
    const desc = clean(body.desc, 100) || '크리에이터가 업로드한 HTML5 게임입니다.';
    const code = String(body.code ?? '');
    if (!title || !code.trim()) return [400, { error: '제목과 코드를 입력해 주세요.' }];
    if (Buffer.byteLength(code) > MAX_CODE) return [413, { error: '게임 코드는 300KB까지 올릴 수 있어요.' }];
    if (db.uploads.length >= MAX_UPLOADS) return [409, { error: '업로드 공간이 가득 찼어요. 관리자에게 문의해 주세요.' }];
    const item = { id: 'usr_' + crypto.randomBytes(6).toString('hex'), title, author, desc, code, at: Date.now() };
    try {
      await store.addUpload(item);
    } catch (e) {
      console.error('업로드 저장 실패:', e.message);
      return [503, { error: '지금 저장할 수 없어요. 잠시 뒤 다시 올려 주세요.' }];
    }
    db.uploads.unshift(item);
    const { code: _, ...meta } = item;
    return [201, meta];
  }

  return [404, { error: '없는 주소' }];
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('too big'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('없는 페이지'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    serveStatic(res, url.pathname);
    return;
  }
  try {
    const body = req.method === 'POST' ? await readBody(req) : {};
    const [status, data] = await api(req.method, url, body && typeof body === 'object' ? body : {}, req);
    json(res, status, data);
  } catch (e) {
    if (!e.status) console.error('API 오류:', req.method, url.pathname, e.message);
    json(res, e.status || 500, { error: e.status === 413 ? '보낸 내용이 너무 커요.' : '서버 오류' });
  }
});

server.listen(PORT, () => console.log(`로포키 플레이 서버: http://localhost:${PORT}`));

// 서버가 꺼질 때(재배포·잠들기) 남은 내용을 저장하고 끈다. 저장이 오래 걸려도 5초 뒤엔 끈다.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    setTimeout(() => process.exit(0), 5000).unref();
    await save();
    process.exit(0);
  });
}
