'use strict';
const fs = require('node:fs');
const path = require('node:path');

const FLUSH_MS = 200;
const KEEP_FINISHED = 50;

/**
 * 전송 목록을 디스크에 남긴다. 작업마다 파일 세 개를 쓴다.
 *   <id>.json       상태처럼 작은 정보. 바뀔 때마다 새로 쓴다
 *   <id>.plan.json  보낼 파일 목록. 클 수 있으므로 한 번만 쓴다
 *   <id>.log        진행 기록. 뒤에 덧붙이기만 하므로 갑자기 꺼져도 앞부분은 남는다
 */
class Journal {
  constructor(dir) {
    this.dir = dir;
    this.buffers = new Map();
    this.closed = false;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  file(id, ext) { return path.join(this.dir, `${id}.${ext}`); }

  write(file, data) {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  /** 기록을 못 남겨도(디스크 가득 참 등) 전송은 계속한다. */
  attempt(fn) { try { fn(); } catch (e) { console.error('전송 기록 저장 실패:', e.message); } }

  saveJob({ id, from, to, items, destDir, label, state, policy, error, errors }) {
    if (!this.closed) this.attempt(() => this.write(this.file(id, 'json'), { id, from, to, items, destDir, label, state, policy, error, errors }));
  }

  savePlan(id, plan) {
    if (this.closed) return;
    this.buffers.delete(id);
    this.attempt(() => {
      fs.rmSync(this.file(id, 'log'), { force: true });
      this.write(this.file(id, 'plan.json'), { dirs: plan.dirs, files: plan.files.map(({ src, dst, size }) => [src, dst, size]) });
    });
  }

  log(id, entry) {
    if (this.closed) return;
    this.buffers.set(id, (this.buffers.get(id) || '') + JSON.stringify(entry) + '\n');
    this.timer ||= setTimeout(() => this.flush(), FLUSH_MS);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    for (const [id, text] of this.buffers) this.attempt(() => fs.appendFileSync(this.file(id, 'log'), text, { mode: 0o600 }));
    this.buffers.clear();
  }

  remove(id) {
    if (this.closed) return;
    this.buffers.delete(id);
    for (const ext of ['json', 'plan.json', 'log']) this.attempt(() => fs.rmSync(this.file(id, ext), { force: true }));
  }

  /** 남은 기록을 쓰고, 그 뒤의 변화는 저장하지 않는다. */
  close() {
    this.flush();
    this.closed = true;
  }

  load() {
    const ids = fs.readdirSync(this.dir).map((f) => /^(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
    const jobs = [];
    for (const id of ids) {
      try {
        const job = JSON.parse(fs.readFileSync(this.file(id, 'json'), 'utf8'));
        job.plan = this.loadPlan(id);
        jobs.push(job);
      } catch { /* 깨진 기록 하나 때문에 앱이 못 뜨면 안 된다 */ }
    }
    const finished = jobs.filter((j) => ['done', 'canceled'].includes(j.state));
    const old = new Set(finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED)));
    for (const j of old) this.remove(j.id);
    return jobs.filter((j) => !old.has(j));
  }

  loadPlan(id) {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(this.file(id, 'plan.json'), 'utf8')); } catch { return null; }
    const files = raw.files.map(([src, dst, size], order) => ({ order, src, dst, size, done: false, skipped: false, resume: null }));
    const log = fs.existsSync(this.file(id, 'log')) ? fs.readFileSync(this.file(id, 'log'), 'utf8') : '';
    for (const line of log.split('\n')) {
      let e;
      try { e = JSON.parse(line); } catch { continue; } // 쓰다가 꺼진 마지막 줄
      const f = files[e.f];
      if (!f) continue;
      if (e.t === 'done') Object.assign(f, { done: true, skipped: !!e.skipped, resume: null });
      else if (e.t === 'part') f.resume = e.resume && { ...e.resume, pos: { ...e.resume.pos } };
      else if (e.t === 'pos' && f.resume) f.resume.pos[e.start] = e.pos;
    }
    // 잘린 마지막 줄 뒤에 이어 쓰면 다음 줄까지 깨지므로 줄을 끝내 둔다
    if (log && !log.endsWith('\n')) fs.appendFileSync(this.file(id, 'log'), '\n');
    return { dirs: raw.dirs, files, errors: [] };
  }
}

module.exports = { Journal };
