'use strict';
const { EventEmitter } = require('node:events');
const { randomBytes } = require('node:crypto');
const { finish } = require('./copy');
const { AppError, assertSafeName, eachLimit } = require('./util');

const MAX_PARALLEL = 10;              // 설정할 수 있는 최대 동시 전송 수
const SEGMENT = 64 * 1024 * 1024;     // 큰 파일을 나누는 크기. 이보다 작은 파일은 이어받지 않고 다시 보낸다
const LOG_MS = 2000;                  // 갑자기 꺼질 때를 위해 받은 위치를 적어 두는 간격
const FATAL = ['CONN_LOST', 'CONNECT', 'AUTH', 'HOST_CHANGED', 'HOST_UNKNOWN', 'NEED_SECRET', 'NO_SITE', 'KEY_FILE', 'NO_AGENT', 'LOGIN_CANCELED', 'NEED_ANSWER', 'NO_SFTP'];
const ACTIVE = ['queued', 'scanning', 'running', 'stopping'];
// 이 오류가 나면 받아 둔 부분을 쓸 수 없다
const USELESS = ['CHANGED', 'SIZE', 'CHECKSUM', 'NOT_FILE', 'CONFLICT', 'SKIPPED'];
const NO_JOURNAL = { load: () => [], saveJob() {}, savePlan() {}, log() {}, remove() {}, close() {} };

/** 이름이 겹칠 때 고를 수 있는 동작. FileZilla와 같은 구분이다. */
const ACTIONS = ['overwrite', 'newer', 'size', 'sizeOrNewer', 'rename', 'skip'];
/** 조건부 동작을 이 파일에 적용한다. 시각은 서버에 따라 2초까지 깎이므로 그만큼은 같다고 본다. */
function decide(action, src, dst) {
  const newer = src.mtime > dst.mtime + 2;
  const size = src.size !== dst.size;
  const go = { newer, size, sizeOrNewer: size || newer }[action];
  return go === undefined ? action : go ? 'overwrite' : 'skip';
}

const orNull = (promise) => promise.catch((e) => {
  if (e.code === 'ENOENT') return null;
  throw e;
});

/**
 * 전송 대기열. 여러 작업과 파일을 동시에 보내고, 큰 파일은 구간을 나눠 여러 연결로 보낸다.
 * getFs(locationId) → fs, askConflict({name, dst, from, to, signal}) → {action: ACTIONS 중 하나, all}
 * settings() → {parallel, split, conflict: 'ask' 또는 ACTIONS 중 하나, verify}
 */
class TransferQueue extends EventEmitter {
  constructor({ getFs, askConflict, pool, settings, journal = NO_JOURNAL, segment = SEGMENT }) {
    super();
    Object.assign(this, { getFs, askConflict, pool, settings, journal, segment });
    this.claims = new Map(); // 지금 쓰고 있는 대상 경로 → 끝나면 풀리는 약속
    // 지난번에 끝나지 않은 작업은 멈춘 상태로 되살린다. 저절로 시작하지 않는다
    this.jobs = journal.load().map((j) => {
      const job = { ...this.blank(), ...j };
      if (ACTIVE.includes(job.state)) job.state = 'paused';
      this.recount(job);
      return job;
    });
    this.seq = Math.max(0, ...this.jobs.map((j) => j.id));
  }

  blank() {
    return {
      state: 'queued', plan: null, files: 0, filesDone: 0, skipped: 0, bytes: 0, bytesDone: 0, active: new Map(),
      errors: [], error: null, policy: null, want: null, ac: new AbortController(),
    };
  }

  add({ from, to, items, destDir, label }) {
    const job = { ...this.blank(), id: ++this.seq, from, to, items, destDir, label };
    this.jobs.push(job);
    this.journal.saveJob(job);
    this.changed();
    this.pump();
    return job.id;
  }

  find(id) { return this.jobs.find((j) => j.id === id); }
  active() { return this.jobs.some((j) => ACTIVE.includes(j.state)); }
  uses(loc) { return this.jobs.some((j) => ACTIVE.includes(j.state) && (j.from === loc || j.to === loc)); }
  /** 멈춘 작업까지 포함해 이 서버를 쓰는 작업이 남았는지 */
  needs(loc) { return this.uses(loc) || this.jobs.some((j) => (j.from === loc || j.to === loc) && (j.state === 'paused' || hasParts(j))); }

  setState(job, state) {
    job.state = state;
    this.journal.saveJob(job);
    this.changed();
  }

  /** 멈춘다. 보내다 만 큰 파일은 대상에 임시 파일로 남겨 두었다가 이어서 보낸다. */
  pause(id) {
    const job = this.find(id);
    if (!job || job.want || !['queued', 'scanning', 'running'].includes(job.state)) return;
    if (job.state === 'queued') return this.setState(job, 'paused');
    this.stop(job, 'pause', new AppError('PAUSED', '일시정지'));
  }

  /** 그만두고 임시 파일도 지운다. */
  async cancel(id) {
    const job = this.find(id);
    if (!job || ['done', 'canceled'].includes(job.state)) return;
    if (['scanning', 'running', 'stopping'].includes(job.state)) return this.stop(job, 'cancel', new AppError('CANCELED', '취소됨'));
    this.setState(job, 'stopping');
    await this.discardAll(job);
    this.setState(job, 'canceled');
  }

  stop(job, want, reason) {
    job.want = want;
    this.setState(job, 'stopping');
    job.ac.abort(reason);
  }

  /** 멈췄거나 실패한 작업에서 끝나지 않은 것만 이어서 보낸다. */
  resume(id) {
    const job = this.find(id);
    if (!job || !['paused', 'failed', 'canceled'].includes(job.state)) return;
    Object.assign(job, { errors: [], error: null, want: null, ac: new AbortController() });
    this.setState(job, 'queued');
    this.pump();
  }

  pauseAll() {
    // 대기 중인 것부터 멈춰야 자리가 나도 새로 시작하지 않는다
    for (const j of this.jobs.filter((x) => x.state === 'queued')) this.pause(j.id);
    for (const j of this.jobs) this.pause(j.id);
  }

  async clear() {
    await Promise.all(this.jobs.filter((j) => ['done', 'canceled', 'failed'].includes(j.state)).map(async (job) => {
      // 임시 파일을 못 지웠으면 어디에 남았는지 알 수 있게 목록에 둔다
      if (hasParts(job) && !(await this.discardAll(job))) return this.setState(job, 'canceled');
      if (!['done', 'canceled', 'failed'].includes(job.state)) return;
      this.jobs = this.jobs.filter((j) => j !== job);
      this.journal.remove(job.id);
    }));
    this.changed();
  }

  /** 앱을 끄기 전에 모두 멈추고 기록을 마친다. */
  async shutdown(ms = 3000) {
    this.pauseAll();
    const until = Date.now() + ms;
    while (this.active() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    this.journal.close();
  }

  recount(job) {
    if (!job.plan) return;
    const { files } = job.plan;
    job.files = files.length + job.plan.errors.length;
    job.filesDone = files.filter((f) => f.done).length;
    job.skipped = files.filter((f) => f.skipped).length;
    job.bytes = files.reduce((n, f) => n + (f.skipped ? 0 : f.size), 0);
    job.bytesDone = files.reduce((n, f) => n + (f.skipped ? 0 : f.done ? f.size : partialBytes(f)), 0);
  }

  snapshot() {
    return this.jobs.map(({ id, from, to, label, destDir, state, files, filesDone, skipped, bytes, bytesDone, active, errors, error, plan }) =>
      ({ id, from, to, label, destDir, state, files, filesDone, skipped, bytes, bytesDone, active: [...active.values()], error, partial: ['paused', 'failed'].includes(state) && hasParts(plan), errorCount: errors.length, errors: errors.slice(0, 50) }));
  }

  changed() { this.emit('change'); }

  /** 작업도 동시 전송 수만큼 함께 진행한다. */
  pump() {
    const busy = this.jobs.filter((j) => ['scanning', 'running', 'stopping'].includes(j.state)).length;
    for (const job of this.jobs.filter((j) => j.state === 'queued').slice(0, Math.max(0, this.settings().parallel - busy))) this.start(job);
  }

  async start(job) {
    this.setState(job, job.plan ? 'running' : 'scanning');
    let state;
    try {
      await this.run(job);
      state = job.errors.length ? 'failed' : 'done';
    } catch (e) {
      state = job.want === 'pause' ? 'paused' : job.want === 'cancel' ? 'canceled' : 'failed';
      job.error = state === 'failed' ? e.message : null;
    }
    job.active.clear();
    if (state === 'canceled') await this.discardAll(job);
    this.recount(job);
    job.want = null;
    this.setState(job, state);
    this.emit('finish', job);
    this.pump();
  }

  async run(job) {
    if (!job.plan) {
      const plan = await this.scan(job, job.ac.signal);
      job.plan = plan;
      job.errors.push(...plan.errors);
      this.journal.savePlan(job.id, plan);
      this.setState(job, 'running');
    }
    this.recount(job);
    this.changed();

    const dstFs = await this.getFs(job.to);
    for (const dir of job.plan.dirs) {
      job.ac.signal.throwIfAborted();
      const isDir = () => orNull(dstFs.stat(dir)).then((st) => st && st.type === 'dir');
      if (await isDir()) continue;
      try {
        await dstFs.mkdir(dir);
      } catch (e) {
        if (await isDir()) continue; // 동시에 도는 다른 작업이 먼저 만들었다
        throw new AppError(e.code, `폴더를 만들 수 없습니다: ${dir} (${e.message})`);
      }
    }

    // 하나가 되돌릴 수 없게 실패하면(로그인 실패 등) 나머지도 멈춘다
    const stop = new AbortController();
    const signal = AbortSignal.any([job.ac.signal, stop.signal]);
    const ctx = { signal, planned: new Set(job.plan.files.map((f) => f.dst)), promptLock: Promise.resolve() };
    let fatal = null;
    await eachLimit(job.plan.files.filter((f) => !f.done), MAX_PARALLEL, async (file) => {
      if (signal.aborted) return;
      try {
        await this.sendFile(job, file, ctx);
        file.done = true;
        file.resume = null;
        job.filesDone++;
        this.journal.log(job.id, { t: 'done', f: file.order, skipped: file.skipped || undefined });
      } catch (e) {
        if (signal.aborted) return;
        if (FATAL.includes(e.code)) { fatal = e; stop.abort(e); } else job.errors.push({ path: file.src, message: e.message });
      } finally {
        job.active.delete(file);
        this.changed();
      }
    });
    if (!job.plan.files.every((f) => f.done)) job.ac.signal.throwIfAborted();
    if (fatal) throw fatal;
  }

  async sendFile(job, file, ctx) {
    const { signal } = ctx;
    // 다른 작업이 같은 곳에 쓰고 있으면 끝난 뒤에 겹치는지 확인한다
    const key = `${job.to}\0${file.dst}`;
    while (this.claims.has(key)) await untilAbort(this.claims.get(key), signal);
    let unclaim;
    this.claims.set(key, new Promise((r) => { unclaim = r; }));
    try {
      const dstFs = await this.getFs(job.to);
      // 이어받는 파일은 전에 정한 이름을 그대로 쓴다. 덮어쓰기로 이미 답했으면 다시 묻지 않는다
      const before = file.resume && !file.resume.whole ? file.resume : null;
      let dst = before ? before.dst : file.dst;
      let existing = await orNull(dstFs.stat(dst));
      if (existing && !(before && before.existed && existing.type === 'file')) {
        const src = await (await this.getFs(job.from)).stat(file.src);
        const always = this.settings().conflict;
        const chosen = job.policy || (ACTIONS.includes(always) ? always : await this.conflict(job, dst, dstFs, ctx, src, existing));
        const action = existing.type === 'file' ? decide(chosen, src, existing) : chosen;
        if (action === 'skip') {
          await this.discard(job, file);
          file.skipped = true;
          job.skipped++;
          job.bytes -= file.size;
          return;
        }
        if (action === 'rename') {
          dst = await freeName(dstFs, dst, ctx.planned);
          existing = null;
        } else if (existing.type !== 'file') throw new AppError('CONFLICT', '같은 이름의 폴더가 있습니다');
        else dst = await dstFs.realpath(dst); // 링크라면 링크를 지우지 않고 가리키는 파일을 바꾼다
      }
      await this.copy(job, file, dst, existing ? existing.mode : null, signal);
    } finally {
      this.claims.delete(key);
      unclaim();
    }
  }

  /** 질문 창은 작업마다 한 번에 하나만 띄운다. */
  conflict(job, dst, dstFs, ctx, src, existing) {
    const turn = ctx.promptLock.then(async () => {
      if (job.policy) return job.policy;
      ctx.signal.throwIfAborted();
      const answer = await this.askConflict({ name: dstFs.path.basename(dst), dst, job: job.id, from: src, to: existing, signal: ctx.signal });
      ctx.signal.throwIfAborted();
      if (answer.all) job.policy = answer.action;
      return answer.action;
    });
    ctx.promptLock = turn.catch(() => {});
    return turn;
  }

  /** 디스크를 거치지 않고 원본에서 대상으로 바로 흘려보낸다. 서버 A→B도 로컬 저장 공간이 필요 없다. */
  async copy(job, file, dst, existingMode, signal) {
    const { from, to } = job;
    const srcFs = await this.getFs(from);
    const st = await srcFs.stat(file.src);
    if (st.type !== 'file') throw new AppError('NOT_FILE', '일반 파일이 아닙니다');
    const dstFs = await this.getFs(to);
    const { path } = dstFs;

    if (file.resume && !(await this.usable(file.resume, st, dst, dstFs))) await this.discard(job, file);
    const fresh = !file.resume;
    file.resume ||= {
      part: path.join(path.dirname(dst), `.filekong-${randomBytes(6).toString('hex')}.part`),
      size: st.size, mtime: st.mtime, segment: this.segment, whole: st.size <= this.segment, pos: {},
    };
    const { resume } = file;
    Object.assign(resume, { dst, existed: existingMode !== null });
    this.journal.log(job.id, { t: 'part', f: file.order, resume });
    const { part } = resume;

    const begin = () => {
      if (!job.active.has(file)) job.active.set(file, { name: srcFs.path.basename(file.src), size: st.size, sent: partialBytes(file), threads: 0 });
      return job.active.get(file);
    };
    const onBytes = (n) => {
      job.bytesDone += n;
      const a = job.active.get(file);
      if (a) a.sent += n;
      this.changed();
    };
    const run = (request, onPos) => {
      let shown = false;
      const show = async () => { const a = begin(); if (!shown) { shown = true; a.threads++; } return request(); };
      return this.pool.run({ from, to, job, file, order: file.order, signal, onBytes, onPos, request: show })
        .finally(() => { if (shown && job.active.has(file)) job.active.get(file).threads--; });
    };

    try {
      if (resume.whole) {
        await run(async () => ({ op: 'whole', src: file.src, part, dst, st, existingMode, verify: this.settings().verify }));
        return;
      }
      let ready = fresh ? null : Promise.resolve(); // 첫 구간이 차례를 얻었을 때 빈 임시 파일을 한 번만 만든다
      const prepare = async () => {
        const fs = await this.getFs(to);
        await fs.close(await fs.openWrite(part, st.mode & 0o777 | 0o200));
      };
      const inner = new AbortController();
      const outer = signal;
      signal = AbortSignal.any([outer, inner.signal]); // 한 구간이 실패하면 같은 파일의 다른 구간도 멈춘다
      let failed = null;
      const left = segments(resume).filter(({ start, end }) => (resume.pos[start] ?? start) < end);
      await eachLimit(left, this.settings().split ? MAX_PARALLEL : 1, async ({ start, end }) => {
        if (signal.aborted) return;
        const log = () => this.journal.log(job.id, { t: 'pos', f: file.order, start, pos: resume.pos[start] });
        let logged = Date.now();
        try {
          await run(async () => {
            await (ready ||= prepare().catch((e) => { ready = null; throw e; }));
            return { op: 'part', src: file.src, part, start: resume.pos[start] ?? start, end };
          }, (pos) => {
            const from = resume.pos[start] ?? start;
            resume.pos[start] = pos;
            onBytes(pos - from);
            if (Date.now() - logged > LOG_MS) { logged = Date.now(); log(); }
          });
        } catch (e) {
          failed ||= e;
          inner.abort(e);
        } finally {
          if (resume.pos[start] !== undefined) log();
        }
      });
      outer.throwIfAborted();
      if (failed) throw failed;
      // 구간마다 읽은 시각이 다르므로 그 사이 원본이 바뀌었으면 섞인 파일이 된다
      const now = await (await this.getFs(from)).stat(file.src);
      if (now.size !== st.size || now.mtime !== st.mtime) throw new AppError('CHANGED', '전송하는 동안 원본 파일이 바뀌었습니다');
      if (this.settings().verify) {
        await run(async () => { begin().verifying = true; this.changed(); return { op: 'verify', src: file.src, part, st }; });
      }
      const fs = await this.getFs(to);
      // 읽기 전용 파일은 나눠 쓰는 동안만 쓰기를 허용했다가 되돌린다
      if (existingMode === null && !(st.mode & 0o200)) await fs.chmod(part, st.mode & 0o777).catch(() => {});
      await finish(fs, part, dst, st, existingMode);
    } catch (e) {
      // 큰 파일은 이어받을 수 있게 남긴다. 취소하면 작업이 끝날 때 한꺼번에 지운다
      if (resume.whole || USELESS.includes(e.code)) await this.discard(job, file);
      throw e;
    }
  }

  /** 남겨 둔 임시 파일을 이어서 써도 되는지: 원본이 그대로이고 임시 파일도 기록만큼 있어야 한다. */
  async usable(resume, st, dst, dstFs) {
    if (resume.whole || resume.size !== st.size || resume.mtime !== st.mtime) return false;
    if (dstFs.path.dirname(resume.part) !== dstFs.path.dirname(dst)) return false;
    const part = await orNull(dstFs.stat(resume.part));
    if (!part || part.type !== 'file') return false;
    return segments(resume).every(({ start }) => (resume.pos[start] ?? start) === start || part.size >= resume.pos[start]);
  }

  /** 임시 파일을 지우고 이어받기 기록을 없앤다. 전송하던 연결이 끊겼을 수 있으므로 목록용 연결을 쓴다. */
  async discard(job, file) {
    if (!file.resume) return true;
    const { part } = file.resume;
    job.bytesDone -= partialBytes(file);
    file.resume = null;
    this.journal.log(job.id, { t: 'part', f: file.order, resume: null });
    try {
      await (await this.getFs(job.to)).unlink(part);
      return true;
    } catch (e) {
      if (e.code === 'ENOENT') return true;
      job.leftover = part;
      return false;
    }
  }

  async discardAll(job) {
    let ok = true;
    await eachLimit((job.plan?.files || []).filter((f) => f.resume), 8, async (f) => { if (!(await this.discard(job, f))) ok = false; });
    if (!ok) job.error = `서버에 임시 파일을 지우지 못했습니다. 직접 지워 주세요: ${job.leftover}`;
    return ok;
  }

  /** 보낼 폴더와 파일 목록을 먼저 만든다. */
  async scan(job, signal) {
    const srcFs = await this.getFs(job.from);
    const dstFs = await this.getFs(job.to);
    const plan = { dirs: [], files: [], errors: [] };
    // macOS가 자모로 나눠 저장한 한글 이름이 서버에서 풀어져 보이지 않게 합친다
    const nameFor = (name) => assertSafeName(srcFs.isLocal ? name.normalize('NFC') : name, dstFs.path);
    const seen = new Set();

    const addFile = (src, dst, size) => {
      if (dstFs.isLocal) {
        const key = dst.normalize('NFC').toLowerCase();
        if (seen.has(key)) {
          plan.errors.push({ path: src, message: '대소문자만 다른 파일이 있어 내 컴퓨터에 함께 저장할 수 없습니다' });
          return;
        }
        seen.add(key);
      }
      plan.files.push({ order: plan.files.length, src, dst, size, done: false, skipped: false, resume: null });
    };

    const walk = async (src, dst) => {
      signal.throwIfAborted();
      plan.dirs.push(dst);
      let rows;
      try {
        rows = await srcFs.list(src);
      } catch (e) {
        if (e.code === 'CONN_LOST') throw e;
        plan.errors.push({ path: src, message: e.message });
        return;
      }
      for (const r of rows) {
        const from = srcFs.path.join(src, r.name);
        try {
          const to = dstFs.path.join(dst, nameFor(r.name));
          if (r.type === 'dir') await walk(from, to);
          else if (r.type === 'file') addFile(from, to, r.size);
          else if (r.type === 'link' && !r.isDir) {
            const st = await srcFs.stat(from);
            if (st.type !== 'file') throw new AppError('SPECIAL', '일반 파일이 아니라서 건너뜁니다');
            addFile(from, to, st.size);
          } else if (r.type === 'link') {
            throw new AppError('LINK', '폴더를 가리키는 링크는 건너뜁니다');
          } else throw new AppError('SPECIAL', '일반 파일이 아니라서 건너뜁니다');
        } catch (e) {
          if (signal.aborted || e.code === 'CONN_LOST') throw e;
          plan.errors.push({ path: from, message: e.message });
        }
      }
    };

    const destReal = await dstFs.realpath(job.destDir);
    for (const item of job.items) {
      const st = await srcFs.stat(item);
      const dst = dstFs.path.join(job.destDir, nameFor(srcFs.path.basename(item)));
      if (st.type === 'dir') {
        if (job.from === job.to) {
          const real = await srcFs.realpath(item);
          const { sep } = srcFs.path;
          if ((destReal + sep).startsWith(real.endsWith(sep) ? real : real + sep) || srcFs.path.dirname(real) === destReal) {
            throw new AppError('SELF', '폴더를 같은 위치나 자기 자신 안으로 복사할 수 없습니다');
          }
        }
        await walk(item, dst);
      } else if (st.type === 'file') addFile(item, dst, st.size);
      else plan.errors.push({ path: item, message: '일반 파일이 아니라서 건너뜁니다' });
    }
    return plan;
  }
}

const hasParts = (jobOrPlan) => ((jobOrPlan?.plan || jobOrPlan)?.files || []).some?.((f) => f.resume) || false;

function segments({ size, segment }) {
  return Array.from({ length: Math.ceil(size / segment) }, (_, i) => ({ start: i * segment, end: Math.min(size, (i + 1) * segment) }));
}

/** 이어받기용으로 이미 받아 둔 양 */
const partialBytes = ({ resume }) => (resume ? Object.entries(resume.pos).reduce((n, [start, pos]) => n + pos - Number(start), 0) : 0);

function untilAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(() => { signal.removeEventListener('abort', onAbort); resolve(); });
  });
}

async function freeName(fs, dst, planned) {
  const { dir, name, ext } = fs.path.parse(dst);
  for (let i = 1; ; i++) {
    const candidate = fs.path.join(dir, `${name} (${i})${ext}`);
    if (planned.has(candidate)) continue;
    planned.add(candidate); // 동시에 도는 다른 파일이 같은 이름을 쓰지 않게 먼저 잡아 둔다
    if (!(await orNull(fs.stat(candidate)))) return candidate;
  }
}

module.exports = { TransferQueue, ACTIONS };
