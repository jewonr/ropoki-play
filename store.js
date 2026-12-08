// 로포키 플레이 저장소
// - DATABASE_URL 환경 변수가 있으면 Postgres(Neon 등)에 저장한다. 서버가 재시작·재배포돼도 남는다.
// - 없으면 예전처럼 data/db.json 파일에 저장한다(내 컴퓨터에서 테스트할 때).
// 서버는 시작할 때 전부 메모리로 읽어 오고, 바뀐 것만 저장소에 써 넣는다.
import fs from 'node:fs';
import path from 'node:path';

export async function openStore(root) {
  const url = process.env.DATABASE_URL;
  return url ? openPg(url) : openFile(path.join(root, 'data', 'db.json'));
}

// ---------- 파일 저장소 ----------
function openFile(file) {
  let db = null;
  let dirty = false;
  const markDirty = () => { dirty = true; };

  return {
    kind: `파일(${file})`,
    async load() {
      db = { plays: {}, best: {}, uploads: [] };
      try {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        db = { plays: saved.plays || {}, best: saved.best || {}, uploads: saved.uploads || [] };
      } catch { /* 처음 실행 */ }
      return db;
    },
    setPlays: markDirty,
    setBest: markDirty,
    async addUpload() { markDirty(); },
    async removeGame() { markDirty(); },
    async flush() {
      if (!dirty) return;
      dirty = false;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, JSON.stringify(db));
    },
  };
}

// ---------- Postgres 저장소 ----------
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS ropoki_plays (
    id text PRIMARY KEY,
    n integer NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ropoki_best (
    id text PRIMARY KEY,
    score integer NOT NULL,
    name text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ropoki_uploads (
    id text PRIMARY KEY,
    title text NOT NULL,
    author text NOT NULL,
    descr text NOT NULL,
    code text NOT NULL,
    at bigint NOT NULL
  );
`;

async function openPg(url) {
  const { default: pg } = await import('pg');
  // pg는 sslmode=require를 어차피 verify-full(인증서까지 확인)로 다룬다. 같은 뜻으로 적어 경고를 없앤다.
  const connectionString = url.replace(/([?&]sslmode=)(prefer|require|verify-ca)\b/, '$1verify-full');
  const pool = new pg.Pool({ connectionString, max: 3, idleTimeoutMillis: 10_000 });
  // Neon은 쉬는 동안 연결을 끊는다. 끊긴 연결은 버리고 다음 요청 때 새로 연결한다.
  pool.on('error', (e) => console.error('DB 연결 끊김:', e.message));

  // 플레이 수·최고 기록은 자주 바뀌니 모아 두었다가 2초마다 한꺼번에 쓴다
  const pendingPlays = new Map(); // id → 누적 횟수
  const pendingBest = new Map();  // id → { score, name }
  let flushing = null;

  async function writePending() {
    const plays = new Map(pendingPlays);
    const best = new Map(pendingBest);
    pendingPlays.clear();
    pendingBest.clear();
    try {
      if (plays.size) {
        // 플레이 수는 늘어나기만 하므로 더 큰 값을 남긴다
        await pool.query(
          `INSERT INTO ropoki_plays (id, n)
             SELECT * FROM unnest($1::text[], $2::int[])
           ON CONFLICT (id) DO UPDATE SET n = GREATEST(ropoki_plays.n, EXCLUDED.n)`,
          [[...plays.keys()], [...plays.values()]],
        );
      }
      if (best.size) {
        const ids = [...best.keys()];
        // 저장된 기록보다 높을 때만 바꾼다
        await pool.query(
          `INSERT INTO ropoki_best (id, score, name)
             SELECT * FROM unnest($1::text[], $2::int[], $3::text[])
           ON CONFLICT (id) DO UPDATE SET score = EXCLUDED.score, name = EXCLUDED.name
             WHERE EXCLUDED.score > ropoki_best.score`,
          [ids, ids.map((id) => best.get(id).score), ids.map((id) => best.get(id).name)],
        );
      }
    } catch (e) {
      // 실패하면 다음 번에 다시 쓴다(그 사이 더 새로운 값이 들어왔으면 그 값을 쓴다)
      for (const [id, n] of plays) if (!pendingPlays.has(id)) pendingPlays.set(id, n);
      for (const [id, b] of best) if (!pendingBest.has(id)) pendingBest.set(id, b);
      throw e;
    }
  }

  return {
    kind: 'Postgres(DATABASE_URL)',
    async load() {
      await pool.query(SCHEMA);
      const [plays, best, uploads] = await Promise.all([
        pool.query('SELECT id, n FROM ropoki_plays'),
        pool.query('SELECT id, score, name FROM ropoki_best'),
        pool.query('SELECT id, title, author, descr, code, at FROM ropoki_uploads ORDER BY at DESC'),
      ]);
      return {
        plays: Object.fromEntries(plays.rows.map((r) => [r.id, r.n])),
        best: Object.fromEntries(best.rows.map((r) => [r.id, { score: r.score, name: r.name }])),
        uploads: uploads.rows.map((r) => ({
          id: r.id, title: r.title, author: r.author, desc: r.descr, code: r.code, at: Number(r.at),
        })),
      };
    },
    setPlays(id, n) { pendingPlays.set(id, n); },
    setBest(id, b) { pendingBest.set(id, { score: b.score, name: b.name }); },
    // 업로드와 삭제는 바로 써서, 실패하면 만든 사람에게 알려 준다
    async addUpload(u) {
      await pool.query(
        'INSERT INTO ropoki_uploads (id, title, author, descr, code, at) VALUES ($1, $2, $3, $4, $5, $6)',
        [u.id, u.title, u.author, u.desc, u.code, u.at],
      );
    },
    async removeGame(id) {
      pendingPlays.delete(id);
      pendingBest.delete(id);
      await pool.query('DELETE FROM ropoki_uploads WHERE id = $1', [id]);
      await pool.query('DELETE FROM ropoki_plays WHERE id = $1', [id]);
      await pool.query('DELETE FROM ropoki_best WHERE id = $1', [id]);
    },
    async flush() {
      if (flushing) await flushing; // 이전 저장이 끝나기를 기다린 뒤
      if (!pendingPlays.size && !pendingBest.size) return;
      flushing = writePending().finally(() => { flushing = null; });
      await flushing;
    },
  };
}
