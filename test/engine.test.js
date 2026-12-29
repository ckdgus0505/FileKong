'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Server, utils } = require('ssh2');
const { startSshd } = require('./sshd');
const { startOtpServer } = require('./otp-server');
const { verifySame } = require('../src/copy');
const { LocalFs } = require('../src/local-fs');
const { SftpFs } = require('../src/sftp-fs');
const { Store } = require('../src/store');
const { Connections } = require('../src/connections');
const { TransferQueue } = require('../src/transfer');
const { Pool } = require('../src/pool');
const { Journal } = require('../src/journal');
const { assertSafeName } = require('../src/util');

const crypt = { available: () => true, encrypt: (s) => Buffer.from(s).toString('base64'), decrypt: (s) => Buffer.from(s, 'base64').toString() };
let root, A, B, store, conns, pool, idA, idB, here;
let settings = { parallel: 4, split: true };
let n = 0;
let answers = () => { throw new Error('묻지 않아야 한다'); };

const trust = async (id) => {
  const e = await conns.get(id).then(() => null, (x) => x);
  assert.equal(e?.code, 'HOST_UNKNOWN');
  store.trustHost(store.site(id), e.extra.fingerprint);
};

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filekong-')));
  A = await startSshd(root, 'A');
  B = await startSshd(root, 'B');
  store = new Store(path.join(root, 'sites.json'), crypt);
  conns = new Connections({ local: new LocalFs(), store, ask: (q) => answers(q) });
  pool = new Pool({ conns, size: () => settings.parallel });
  idA = store.put(A.site);
  idB = store.put(B.site);
  await trust(idA);
  await trust(idB);
});
after(() => {
  pool?.shutdown();
  conns?.closeAll();
  A?.stop();
  B?.stop();
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  settings = { parallel: 4, split: true };
  n++;
  here = { a: path.join(A.files, `t${n}`), b: path.join(B.files, `t${n}`), l: path.join(root, `local${n}`) };
  for (const d of Object.values(here)) fs.mkdirSync(d);
});

function send(from, to, items, destDir, { answer, onChange } = {}) {
  const asked = [];
  const q = new TransferQueue({
    getFs: (id) => conns.get(id),
    pool,
    settings: () => settings,
    segment: 4 * 1024 * 1024,
    askConflict: async (c) => { asked.push(c.name); return answer; },
  });
  q.asked = asked;
  if (onChange) q.on('change', () => onChange(q));
  const next = () => new Promise((r) => q.once('finish', r));
  q.next = next;
  const done = next();
  q.add({ from, to, items, destDir, label: 'x' });
  return done.then((job) => ({ job, q, asked }));
}
const leftovers = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => f.includes('.filekong-'));

test('A → B: 폴더째, 내용·시간·실행 권한 유지', async () => {
  const big = crypto.randomBytes(20 * 1024 * 1024 + 123);
  fs.mkdirSync(path.join(here.a, '자료/빈폴더'), { recursive: true });
  fs.writeFileSync(path.join(here.a, '자료/big.bin'), big);
  fs.writeFileSync(path.join(here.a, '자료/empty'), '');
  fs.writeFileSync(path.join(here.a, '자료/한글 파일 #1.sh'), 'hi', { mode: 0o755 });
  fs.utimesSync(path.join(here.a, '자료/big.bin'), 1e9, 1e9);
  const { job } = await send(idA, idB, [path.join(here.a, '자료')], here.b);
  assert.equal(job.state, 'done', job.error || JSON.stringify(job.errors));
  assert.ok(fs.readFileSync(path.join(here.b, '자료/big.bin')).equals(big));
  assert.equal(fs.statSync(path.join(here.b, '자료/big.bin')).mtimeMs, 1e12);
  assert.equal(fs.statSync(path.join(here.b, '자료/empty')).size, 0);
  assert.ok(fs.statSync(path.join(here.b, '자료/한글 파일 #1.sh')).mode & 0o100);
  assert.ok(fs.statSync(path.join(here.b, '자료/빈폴더')).isDirectory());
  assert.equal(job.bytesDone, job.bytes);
  assert.deepEqual(leftovers(here.b), []);
});

test('로컬 → A, A → 로컬, 한글 이름은 NFC로', async () => {
  const nfd = '한글.txt'.normalize('NFD');
  fs.writeFileSync(path.join(here.l, nfd), 'data');
  assert.equal((await send('local', idA, [path.join(here.l, nfd)], here.a)).job.state, 'done');
  assert.deepEqual(fs.readdirSync(here.a), ['한글.txt'.normalize('NFC')]);
  const back = path.join(here.l, 'back');
  fs.mkdirSync(back);
  assert.equal((await send(idA, 'local', [path.join(here.a, '한글.txt')], back)).job.state, 'done');
  assert.equal(fs.readFileSync(path.join(back, '한글.txt'), 'utf8'), 'data');
});

test('이름이 겹칠 때: 덮어쓰기 / 건너뛰기 / 이름 바꾸기, 모두 적용', async () => {
  const items = ['1.txt', '2.txt', '3.txt'].map((f) => path.join(here.a, f));
  const reset = () => { for (const f of ['1.txt', '2.txt', '3.txt']) fs.writeFileSync(path.join(here.b, f), 'old', { mode: 0o644 }); };
  items.forEach((f) => fs.writeFileSync(f, 'new', { mode: 0o600 }));
  const read = (f) => fs.readFileSync(path.join(here.b, f), 'utf8');

  reset();
  let r = await send(idA, idB, items, here.b, { answer: { action: 'skip', all: true } });
  assert.equal(r.asked.length, 1);
  assert.equal(r.job.skipped, 3);
  assert.equal(read('1.txt'), 'old');

  r = await send(idA, idB, items, here.b, { answer: { action: 'rename', all: false } });
  assert.equal(r.asked.length, 3);
  assert.equal(read('1.txt'), 'old');
  assert.equal(read('1 (1).txt'), 'new');

  r = await send(idA, idB, items, here.b, { answer: { action: 'overwrite', all: true } });
  assert.equal(r.job.state, 'done');
  assert.equal(read('3.txt'), 'new');
  assert.equal(fs.statSync(path.join(here.b, '3.txt')).mode & 0o777, 0o644, '덮어쓸 때 기존 권한 유지');
});

test('취소하면 기존 파일이 그대로 남고, 다시 시도하면 끝난다', async () => {
  const data = crypto.randomBytes(30 * 1024 * 1024);
  fs.writeFileSync(path.join(here.a, 'f'), data);
  fs.writeFileSync(path.join(here.b, 'f'), 'old');
  let hit = false;
  const { job, q } = await send(idA, idB, [path.join(here.a, 'f')], here.b, {
    answer: { action: 'overwrite', all: true },
    onChange: (x) => { if (!hit && x.jobs[0].bytesDone > 1e6) { hit = true; x.cancel(1); } },
  });
  assert.equal(job.state, 'canceled');
  assert.equal(fs.readFileSync(path.join(here.b, 'f'), 'utf8'), 'old');
  assert.deepEqual(leftovers(here.b), []);
  const again = q.next();
  q.resume(1);
  assert.equal((await again).state, 'done');
  assert.ok(fs.readFileSync(path.join(here.b, 'f')).equals(data));
});

test('전송 중 연결이 끊기면 그 조각만 자동으로 다시 보낸다', async () => {
  for (const split of [true, false]) {
    settings.split = split;
    const data = crypto.randomBytes(40 * 1024 * 1024);
    fs.writeFileSync(path.join(here.a, `f${split}`), data);
    let hit = false;
    const { job } = await send(idA, idB, [path.join(here.a, `f${split}`)], here.b, {
      onChange: (x) => { if (!hit && x.jobs[0].bytesDone > 1e6) { hit = true; pool.close(idB); } },
    });
    assert.ok(hit);
    assert.equal(job.state, 'done', job.error);
    assert.equal(job.bytesDone, job.bytes);
    assert.ok(fs.readFileSync(path.join(here.b, `f${split}`)).equals(data));
  }
  assert.deepEqual(leftovers(here.b), []);
});

test('서버가 죽으면 실패로 끝나고, 살아난 뒤 다시 시도하면 끝난다', async () => {
  const C = await startSshd(root, 'C');
  const id = store.put(C.site);
  await trust(id);
  const data = crypto.randomBytes(60 * 1024 * 1024);
  fs.writeFileSync(path.join(here.a, 'f'), data);
  fs.writeFileSync(path.join(here.b, 'f'), 'old');
  let hit = false;
  const { job, q } = await send(idA, id, [path.join(here.a, 'f')], here.b, {
    answer: { action: 'overwrite', all: true },
    onChange: (x) => { if (!hit && x.jobs[0].bytesDone > 1e6) { hit = true; C.stop(); conns.close(id); pool.close(id); } },
  });
  assert.equal(job.state, 'failed');
  assert.match(job.error, /거부|끊어/);
  assert.equal(q.snapshot()[0].partial, true, '이어받을 부분을 남겨 둔다');
  assert.equal(fs.readFileSync(path.join(here.b, 'f'), 'utf8'), 'old');
  await C.restart();
  try {
    const again = q.next();
    q.resume(1);
    assert.equal((await again).state, 'done');
    assert.ok(fs.readFileSync(path.join(here.b, 'f')).equals(data));
    assert.deepEqual(leftovers(here.b), []);
  } finally { C.stop(); }
});

// ── 일시정지, 이어받기, 목록 보존 ──
const MB = 1024 * 1024;
const makeQueue = (dir, extra = {}) => new TransferQueue({
  getFs: (id) => conns.get(id), pool, settings: () => settings, segment: 4 * MB, journal: new Journal(dir),
  askConflict: async () => { throw new Error('묻지 않아야 한다'); }, ...extra,
});
const finished = (q) => new Promise((r) => q.once('finish', r));
const when = (q, bytes, fn) => { let hit = false; q.on('change', () => { if (!hit && q.jobs[0].bytesDone > bytes) { hit = true; fn(); } }); };

test('일시정지하면 받은 부분을 남기고, 계속하면 나머지만 보낸다', async () => {
  for (const split of [true, false]) {
    settings.split = split;
    const name = `f${split}`;
    const data = crypto.randomBytes(80 * MB);
    fs.writeFileSync(path.join(here.a, name), data, { mode: 0o444 });
    const q = makeQueue(path.join(here.l, name));
    when(q, 20 * MB, () => q.pause(1));
    const paused = finished(q);
    q.add({ from: idA, to: idB, items: [path.join(here.a, name)], destDir: here.b, label: name });
    assert.equal((await paused).state, 'paused');
    const kept = q.jobs[0].bytesDone;
    assert.ok(kept >= 10 * MB && kept < 80 * MB, `${kept}`);
    assert.equal(leftovers(here.b).length, 1);
    assert.equal(fs.existsSync(path.join(here.b, name)), false);
    let least = Infinity;
    q.on('change', () => { least = Math.min(least, q.jobs[0].bytesDone); });
    const done = finished(q);
    q.resume(1);
    assert.equal((await done).state, 'done', q.jobs[0].error);
    assert.ok(least >= kept, '처음부터 다시 보내지 않는다');
    assert.equal(q.jobs[0].bytesDone, 80 * MB);
    assert.ok(fs.readFileSync(path.join(here.b, name)).equals(data));
    assert.equal(fs.statSync(path.join(here.b, name)).mode & 0o777, 0o444);
    assert.deepEqual(leftovers(here.b), []);
  }
});

test('앱을 껐다 켜도 목록이 남고 이어서 보낸다. 덮어쓰기는 다시 묻지 않는다', async () => {
  const data = crypto.randomBytes(80 * MB);
  fs.mkdirSync(path.join(here.a, 'd'));
  fs.mkdirSync(path.join(here.b, 'd'));
  fs.writeFileSync(path.join(here.a, 'd/big'), data);
  fs.writeFileSync(path.join(here.b, 'd/big'), 'old');
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(here.a, 'd', `s${i}`), `${i}`);
  const dir = path.join(here.l, 'j');
  let asked = 0;
  const q1 = makeQueue(dir, { askConflict: async () => { asked++; return { action: 'overwrite', all: false }; } });
  const reached = new Promise((r) => when(q1, 30 * MB, r));
  q1.add({ from: idA, to: idB, items: [path.join(here.a, 'd')], destDir: here.b, label: 'd' });
  await reached;
  await q1.shutdown();
  assert.equal(asked, 1);

  const q2 = makeQueue(dir);
  const [job] = q2.jobs;
  assert.equal(job.state, 'paused');
  assert.ok(job.bytesDone >= 20 * MB, `${job.bytesDone}`);
  assert.equal(fs.readFileSync(path.join(here.b, 'd/big'), 'utf8'), 'old');
  const done = finished(q2);
  q2.resume(1);
  assert.equal((await done).state, 'done', job.error || JSON.stringify(job.errors));
  assert.equal(job.filesDone, 21);
  assert.ok(fs.readFileSync(path.join(here.b, 'd/big')).equals(data));
  for (let i = 0; i < 20; i++) assert.equal(fs.readFileSync(path.join(here.b, 'd', `s${i}`), 'utf8'), `${i}`);
  assert.deepEqual(leftovers(here.b), []);
  assert.equal(makeQueue(dir).jobs[0].state, 'done');
  await q2.clear();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('정리할 틈 없이 꺼져도(강제 종료) 기록된 데까지 이어서 보낸다', async () => {
  const data = crypto.randomBytes(80 * MB);
  fs.writeFileSync(path.join(here.a, 'f'), data);
  const dir = path.join(here.l, 'j');
  const copy = path.join(here.l, 'crash');
  const q1 = makeQueue(dir);
  const reached = new Promise((r) => when(q1, 40 * MB, r));
  const ended = finished(q1);
  q1.add({ from: idA, to: idB, items: [path.join(here.a, 'f')], destDir: here.b, label: 'f' });
  await reached;
  q1.journal.flush();
  fs.cpSync(dir, copy, { recursive: true }); // 이 순간 전원이 나간 것처럼 기록을 떠 둔다
  fs.appendFileSync(path.join(copy, '1.log'), '{"t":"pos","f":0,"sta'); // 쓰다 만 줄
  q1.pause(1);
  await ended;
  const q2 = makeQueue(copy);
  assert.equal(q2.jobs[0].state, 'paused');
  const done = finished(q2);
  q2.resume(1);
  assert.equal((await done).state, 'done', q2.jobs[0].error);
  assert.ok(fs.readFileSync(path.join(here.b, 'f')).equals(data));
  assert.deepEqual(leftovers(here.b), []);
});

test('멈춘 사이 원본이 바뀌거나 임시 파일이 없어지면 처음부터 다시 보낸다', async () => {
  for (const what of ['src', 'part']) {
    const src = path.join(here.a, what);
    fs.writeFileSync(src, crypto.randomBytes(60 * MB));
    fs.utimesSync(src, 1e9, 1e9);
    const q = makeQueue(path.join(here.l, what));
    when(q, 15 * MB, () => q.pause(1));
    const paused = finished(q);
    q.add({ from: idA, to: idB, items: [src], destDir: here.b, label: what });
    assert.equal((await paused).state, 'paused');
    const data = crypto.randomBytes(60 * MB);
    if (what === 'src') { fs.writeFileSync(src, data); fs.utimesSync(src, 2e9, 2e9); } else fs.rmSync(path.join(here.b, leftovers(here.b)[0]));
    const done = finished(q);
    q.resume(1);
    assert.equal((await done).state, 'done', q.jobs[0].error);
    assert.ok(fs.readFileSync(path.join(here.b, what)).equals(fs.readFileSync(src)));
    assert.equal(q.jobs[0].bytesDone, 60 * MB);
    assert.deepEqual(leftovers(here.b), []);
  }
});

test('멈춘 사이 대상에 같은 이름이 생기면 물어본다', async () => {
  fs.writeFileSync(path.join(here.a, 'f'), crypto.randomBytes(60 * MB));
  let asked = 0;
  const q = makeQueue(path.join(here.l, 'j'), { askConflict: async () => { asked++; return { action: 'skip', all: false }; } });
  when(q, 15 * MB, () => q.pause(1));
  const paused = finished(q);
  q.add({ from: idA, to: idB, items: [path.join(here.a, 'f')], destDir: here.b, label: 'f' });
  await paused;
  fs.writeFileSync(path.join(here.b, 'f'), '남의 파일');
  const done = finished(q);
  q.resume(1);
  assert.equal((await done).state, 'done');
  assert.equal(asked, 1);
  assert.equal(fs.readFileSync(path.join(here.b, 'f'), 'utf8'), '남의 파일');
  assert.deepEqual(leftovers(here.b), []);
});

test('취소하면 멈춘 작업의 임시 파일을 지운다. 대기 중인 작업도 멈출 수 있다', async () => {
  settings.parallel = 1;
  for (const f of ['1', '2']) fs.writeFileSync(path.join(here.a, f), crypto.randomBytes(60 * MB));
  const q = makeQueue(path.join(here.l, 'j'));
  when(q, 15 * MB, () => q.pauseAll());
  const paused = finished(q);
  for (const f of ['1', '2']) q.add({ from: idA, to: idB, items: [path.join(here.a, f)], destDir: here.b, label: f });
  await paused;
  assert.deepEqual(q.jobs.map((j) => j.state), ['paused', 'paused']);
  assert.equal(leftovers(here.b).length, 1);
  assert.equal(q.needs(idB), true);
  for (const id of [1, 2]) await q.cancel(id);
  assert.deepEqual(q.jobs.map((j) => j.state), ['canceled', 'canceled']);
  assert.deepEqual(fs.readdirSync(here.b), []);
  assert.equal(q.needs(idB), false);
});

test('여러 파일과 여러 작업을 동시에 보내고, 동시 전송 수를 넘지 않는다', async () => {
  for (const d of ['x', 'y']) {
    fs.mkdirSync(path.join(here.a, d));
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(here.a, d, `${i}`), crypto.randomBytes(3e6));
  }
  settings.parallel = 3;
  let most = 0;
  const jobsSeen = new Set();
  const q = new TransferQueue({ getFs: (id) => conns.get(id), pool, settings: () => settings, segment: 4e6 });
  q.on('change', () => {
    most = Math.max(most, pool.running.size);
    if (new Set([...pool.running].map((t) => t.job)).size === 2) jobsSeen.add('both');
  });
  const done = new Promise((r) => { let c = 0; q.on('finish', () => { if (++c === 2) r(); }); });
  for (const d of ['x', 'y']) q.add({ from: idA, to: idB, items: [path.join(here.a, d)], destDir: here.b, label: d });
  await done;
  assert.deepEqual(q.jobs.map((j) => j.state), ['done', 'done']);
  assert.equal(most, 3);
  assert.ok(jobsSeen.has('both'), '두 작업이 함께 진행되어야 한다');
  for (const d of ['x', 'y']) for (let i = 0; i < 6; i++) {
    assert.ok(fs.readFileSync(path.join(here.a, d, `${i}`)).equals(fs.readFileSync(path.join(here.b, d, `${i}`))));
  }
});

test('두 작업이 같은 파일에 쓰면 두 번째는 겹침을 물어본다', async () => {
  fs.writeFileSync(path.join(here.a, 'same'), crypto.randomBytes(5e6));
  let asked = 0;
  const q = new TransferQueue({ getFs: (id) => conns.get(id), pool, settings: () => settings, askConflict: async () => { asked++; return { action: 'rename', all: false }; } });
  const done = new Promise((r) => { let c = 0; q.on('finish', () => { if (++c === 2) r(); }); });
  for (let i = 0; i < 2; i++) q.add({ from: idA, to: idB, items: [path.join(here.a, 'same')], destDir: here.b, label: 's' });
  await done;
  assert.equal(asked, 1);
  assert.deepEqual(fs.readdirSync(here.b).sort(), ['same', 'same (1)']);
});

test('서버가 연결 수를 제한하면 받아 주는 만큼만 써서 끝낸다', async () => {
  pool.shutdown();
  const real = conns.credentials.bind(conns);
  let allowed = 2;
  // 세 번째 연결부터 거부하는 서버를 흉내 낸다
  conns.credentials = (id) => {
    const [c] = real(id);
    return [id === idB && allowed-- <= 0 ? { ...c, site: { ...c.site, port: 1 } } : c];
  };
  try {
    const data = crypto.randomBytes(40 * 1024 * 1024);
    fs.writeFileSync(path.join(here.a, 'f'), data);
    const { job } = await send(idA, idB, [path.join(here.a, 'f')], here.b);
    assert.equal(job.state, 'done', job.error);
    assert.equal(pool.caps.get(idB), 2);
    assert.ok(fs.readFileSync(path.join(here.b, 'f')).equals(data));
  } finally { conns.credentials = real; pool.shutdown(); }
});

test('전송 중 원본이 바뀌면 섞인 파일을 남기지 않는다', async () => {
  const f = path.join(here.a, 'f');
  fs.writeFileSync(f, crypto.randomBytes(40 * 1024 * 1024));
  fs.utimesSync(f, 1e9, 1e9);
  let hit = false;
  const { job } = await send(idA, idB, [f], here.b, {
    onChange: (x) => { if (!hit && x.jobs[0].bytesDone > 1e6) { hit = true; fs.utimesSync(f, 1e9 + 5, 1e9 + 5); } },
  });
  assert.equal(job.state, 'failed');
  assert.match(job.errors[0].message, /원본 파일이 바뀌/);
  assert.deepEqual(fs.readdirSync(here.b), []);
});

test('덮어쓰기 이름 변경을 지원하지 않는 서버에서도 실패하면 기존 파일이 남는다', async () => {
  const sftp = await conns.get(idB);
  const real = sftp.call.bind(sftp);
  sftp.call = (m, ...a) => (m === 'ext_openssh_rename' ? Promise.reject(new Error('미지원')) : real(m, ...a));
  try {
    const p = (f) => path.join(here.b, f);
    fs.writeFileSync(p('dst'), 'old');
    await assert.rejects(sftp.replace(p('없음'), p('dst')));
    assert.equal(fs.readFileSync(p('dst'), 'utf8'), 'old');
    fs.writeFileSync(p('part'), 'new');
    await sftp.replace(p('part'), p('dst'));
    assert.equal(fs.readFileSync(p('dst'), 'utf8'), 'new');
    assert.deepEqual(fs.readdirSync(here.b), ['dst']);
  } finally { delete sftp.call; }
});

test('읽을 수 없는 파일은 보고하고 나머지는 보낸다. 링크 순환에도 멈추지 않는다', async () => {
  const d = path.join(here.a, 'd');
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'ok'), '1');
  fs.writeFileSync(path.join(d, 'secret'), '1', { mode: 0 });
  fs.symlinkSync('ok', path.join(d, 'link'));
  fs.symlinkSync('.', path.join(d, 'loop'));
  const { job } = await send(idA, idB, [d], here.b);
  assert.equal(job.state, 'failed');
  assert.deepEqual(job.errors.map((e) => path.basename(e.path)).sort(), ['loop', 'secret']);
  assert.deepEqual(fs.readdirSync(path.join(here.b, 'd')).sort(), ['link', 'ok']);
});

test('폴더를 자기 자신 안으로 복사하지 않는다', async () => {
  const d = path.join(here.a, 'd');
  fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
  for (const dest of [here.a, d, path.join(d, 'sub')]) {
    const { job } = await send(idA, idA, [d], dest);
    assert.equal(job.state, 'failed');
    assert.match(job.error, /자기 자신/);
  }
});

test('서버에서 삭제할 때 링크가 가리키는 폴더는 지우지 않는다', async () => {
  const keep = path.join(here.a, 'keep');
  const d = path.join(here.a, 'd');
  fs.mkdirSync(keep);
  fs.writeFileSync(path.join(keep, 'x'), '1');
  fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
  fs.symlinkSync(keep, path.join(d, 'sub/link'));
  await (await conns.get(idA)).remove(d);
  assert.equal(fs.existsSync(d), false);
  assert.equal(fs.existsSync(path.join(keep, 'x')), true);
});

test('비밀번호 로그인, 틀린 비밀번호, 서버 지문 변경 감지', async () => {
  const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.password === 'test-pw' ? ctx.accept() : ctx.reject(['password'])));
    client.on('session', (accept) => accept().on('sftp', (ok) => ok()));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const site = { host: '127.0.0.1', port: server.address().port, username: 'u', auth: 'password' };
  try {
    const e = await SftpFs.connect(site, { secret: 'test-pw' }).catch((x) => x);
    assert.equal(e.code, 'HOST_UNKNOWN');
    const knownFingerprint = e.extra.fingerprint;
    (await SftpFs.connect(site, { secret: 'test-pw', knownFingerprint })).end();
    await assert.rejects(SftpFs.connect(site, { secret: 'no', knownFingerprint }), { code: 'AUTH' });
    await assert.rejects(SftpFs.connect(site, { secret: 'test-pw', knownFingerprint: 'SHA256:other' }), { code: 'HOST_CHANGED' });
  } finally { server.close(); }
});

test('비밀번호는 목록에 나오지 않고, 위험한 파일 이름은 거부한다', () => {
  const id = store.put({ host: 'h', username: 'u', auth: 'password' }, 'pw');
  const row = store.list().find((s) => s.id === id);
  assert.equal(row.hasSecret, true);
  assert.equal('secretEnc' in row, false);
  assert.equal(store.secret(id), 'pw');
  store.remove(id);
  assert.equal(store.settings().conflict, 'ask');
  assert.throws(() => store.setSettings({ conflict: 'x' }));
  assert.throws(() => store.setSettings({ parallel: 11 }));
  for (const bad of ['..', '.', '', 'a/b', 'a\0']) assert.throws(() => assertSafeName(bad, path.posix));
  assert.throws(() => assertSafeName('..\\x', path.win32));
});

// ── 겹침 규칙, 체크섬 ──
test('조건부 덮어쓰기: 더 새것 / 크기가 다름 / 둘 중 하나, 설정의 기본 동작', async () => {
  const cases = { same: ['aaa', 1000, 'bbb', 1000], newer: ['aaa', 2000, 'bbb', 1000], older: ['aaa', 1000, 'bbb', 2000], size: ['aaaa', 1000, 'bbb', 2000] };
  const expect = { newer: ['newer'], size: ['size'], sizeOrNewer: ['newer', 'size'] };
  for (const [action, changed] of Object.entries(expect)) {
    for (const mode of ['ask', 'default']) {
      const src = path.join(here.a, action + mode);
      const dst = path.join(here.b, action + mode);
      for (const d of [src, dst]) fs.mkdirSync(d);
      for (const [name, [s, sm, d, dm]] of Object.entries(cases)) {
        fs.writeFileSync(path.join(src, name), s);
        fs.utimesSync(path.join(src, name), sm, sm);
        fs.writeFileSync(path.join(dst, name), d);
        fs.utimesSync(path.join(dst, name), dm, dm);
      }
      settings.conflict = mode === 'ask' ? 'ask' : action;
      const { job, asked } = await send(idA, idB, [src], here.b, { answer: { action, all: true } });
      assert.equal(job.state, 'done');
      assert.equal(asked.length, mode === 'ask' ? 1 : 0);
      const now = Object.keys(cases).filter((f) => fs.readFileSync(path.join(dst, f), 'utf8').startsWith('a'));
      assert.deepEqual(now.sort(), changed.toSorted(), `${action} ${mode}`);
      assert.equal(job.skipped, 4 - changed.length);
    }
  }
});

test('체크섬: 켜면 큰 파일과 작은 파일 모두 확인하고, 다르면 기존 파일을 지킨다', async () => {
  settings.verify = true;
  fs.mkdirSync(path.join(here.a, "it's"));
  fs.writeFileSync(path.join(here.a, "it's/big $(x).bin"), crypto.randomBytes(20 * MB));
  fs.writeFileSync(path.join(here.a, "it's/small"), 'hi');
  const { job } = await send(idA, idB, [path.join(here.a, "it's")], here.b);
  assert.equal(job.state, 'done', JSON.stringify(job.errors));

  // 멈춘 사이 받은 부분이 망가진 상황
  fs.writeFileSync(path.join(here.a, 'f'), crypto.randomBytes(60 * MB));
  fs.writeFileSync(path.join(here.b, 'f'), 'old');
  const q = makeQueue(path.join(here.l, 'j'), { askConflict: async () => ({ action: 'overwrite' }) });
  when(q, 20 * MB, () => q.pause(1));
  const paused = finished(q);
  q.add({ from: idA, to: idB, items: [path.join(here.a, 'f')], destDir: here.b, label: 'f' });
  await paused;
  const fd = fs.openSync(path.join(here.b, leftovers(here.b)[0]), 'r+');
  fs.writeSync(fd, 'BROKEN', 100);
  fs.closeSync(fd);
  const done = finished(q);
  q.resume(1);
  assert.equal((await done).state, 'failed');
  assert.match(q.jobs[0].errors[0].message, /SHA-256/);
  assert.equal(fs.readFileSync(path.join(here.b, 'f'), 'utf8'), 'old');
  assert.deepEqual(leftovers(here.b), []);
});

test('체크섬: 서버에서 계산할 수 없거나 셸 경로가 달라도 직접 읽어 확인한다', async () => {
  const [a, b] = [await conns.get(idA), await conns.get(idB)];
  const [p, q] = [path.join(here.a, 'x'), path.join(here.b, 'x')];
  const data = crypto.randomBytes(3 * MB + 5);
  fs.writeFileSync(p, data);
  fs.writeFileSync(q, data);
  assert.equal(await a.remoteHash(p), crypto.createHash('sha256').update(data).digest('hex'));
  for (const fake of [async () => null, async () => 'f'.repeat(64)]) {
    b.remoteHash = fake;
    try { await verifySame(a, p, b, q, data.length); } finally { delete b.remoteHash; }
  }
  data[data.length - 1] ^= 1;
  fs.writeFileSync(q, data);
  await assert.rejects(verifySame(a, p, b, q, data.length), { code: 'CHECKSUM' });
});

// ── OTP, 경유 접속 ──
test('OTP: 비밀번호는 저장된 값으로, 코드는 사람에게 묻고, 전송은 로그인 한 번으로 끝낸다', async () => {
  const otp = await startOtpServer({ password: 'test-pw', codes: ['111111', '222222'] });
  const asked = [];
  answers = (q) => { asked.push(q.prompt); return ['111111', '222222'][asked.length - 1]; };
  try {
    for (const auth of ['interactive', 'password']) {
      asked.length = 0;
      otp.reset();
      const id = store.put({ ...otp.site, auth, name: auth }, 'test-pw');
      if (auth === 'interactive') await trust(id);
      const data = crypto.randomBytes(20 * MB);
      fs.writeFileSync(path.join(here.a, auth), data);
      for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(here.a, `${auth}${i}`), `${i}`);
      const items = ['', 0, 1, 2, 3, 4].map((x) => path.join(here.a, `${auth}${x}`));
      const { job } = await send(idA, id, items, here.b);
      assert.equal(job.state, 'done', job.error || JSON.stringify(job.errors));
      assert.ok(fs.readFileSync(path.join(here.b, auth)).equals(data));
      assert.deepEqual(asked, ['Verification code: '], auth);
      assert.equal(otp.logins(), 1);
      await conns.close(id);
    }
    // 취소하면 바로 끝나고, 틀리면 로그인 실패
    otp.reset();
    const id = store.put({ ...otp.site, auth: 'interactive', name: 'x' }, 'test-pw');
    answers = () => null;
    await assert.rejects(conns.get(id), { code: 'LOGIN_CANCELED' });
    answers = () => '999999';
    await assert.rejects(conns.get(id), { code: 'AUTH' });
  } finally {
    answers = () => { throw new Error('묻지 않아야 한다'); };
    otp.stop();
  }
});

test('미리 몰랐던 추가 인증을 스레드가 만나면 로그인한 연결로 옮겨 간다', async () => {
  const otp = await startOtpServer({ password: 'test-pw', codes: ['111111'] });
  answers = () => '111111';
  try {
    const id = store.put({ ...otp.site, auth: 'password', name: 'y' }, 'test-pw');
    await trust(id);
    await conns.get(id);
    conns.asked.clear(); // 처음 로그인할 때는 코드를 묻지 않은 것처럼
    fs.writeFileSync(path.join(here.a, 'f'), 'data');
    const { job } = await send(idA, id, [path.join(here.a, 'f')], here.b);
    assert.equal(job.state, 'done', job.error);
    assert.equal(otp.logins(), 1);
    await conns.close(id);
  } finally {
    answers = () => { throw new Error('묻지 않아야 한다'); };
    otp.stop();
  }
});

test('경유 접속: C를 거쳐 A로, 두 단계도 된다. 스레드 전송과 지문 확인도 경유한다', async () => {
  const C = await startSshd(root, 'hopC');
  try {
    const c = store.put(C.site);
    const viaC = store.put({ ...A.site, name: 'A via C', via: c });
    const twice = store.put({ ...B.site, name: 'B via A via C', via: viaC });
    const e = await conns.get(viaC).catch((x) => x);
    assert.equal(e.code, 'HOST_UNKNOWN');
    assert.equal(e.extra.siteId, c);
    assert.match(e.message, /경유 서버 'hopC'/);
    for (const id of [c, viaC, twice]) await trust(id);
    const data = crypto.randomBytes(30 * MB);
    fs.writeFileSync(path.join(here.a, 'f'), data);
    const { job } = await send(viaC, twice, [path.join(here.a, 'f')], here.b);
    assert.equal(job.state, 'done', job.error);
    assert.ok(fs.readFileSync(path.join(here.b, 'f')).equals(data));
    assert.ok(pool.threads.some((t) => t.locs.has(viaC) && t.locs.has(twice)));
    // C를 끊으면 그 너머도 끊긴다 = 정말 C를 거쳤다
    const far = await conns.get(twice);
    await conns.close(c);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(far.closed, true);
    assert.throws(() => store.put({ ...store.site(c), via: twice }), /서로를 거치/);
  } finally { pool.shutdown(); C.stop(); }
});

test('경유 서버가 포워딩을 막아 두면 이유를 알려 준다', async () => {
  const C = await startSshd(root, 'hopD', ['AllowTcpForwarding no']);
  try {
    const c = store.put(C.site);
    await trust(c);
    await assert.rejects(conns.get(store.put({ ...A.site, via: c })), /포워딩.*허용하지 않습니다/);
  } finally { await conns.closeAll(); C.stop(); }
});
