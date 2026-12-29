'use strict';
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { runOp } = require('./ops');
const { AppError } = require('./util');

const ATTEMPTS = 3;
const IDLE_MS = 30000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Thread {
  constructor(onClosed, onExit) {
    this.locs = new Set(['local']);
    this.busy = false;
    this.dead = false;
    this.calls = new Map();
    this.seq = 0;
    this.worker = new Worker(path.join(__dirname, 'worker.js'));
    this.worker.on('message', (m) => {
      if (m.closed) { this.locs.delete(m.closed); onClosed(); return; }
      const call = this.calls.get(m.id);
      if (!call) return;
      if (m.bytes !== undefined) return call.onProgress?.(m.bytes, m.pos);
      this.calls.delete(m.id);
      if (m.error) call.reject(new AppError(m.error.code, m.error.message, m.error.extra));
      else call.resolve();
    });
    this.worker.on('error', () => {}); // 바로 뒤에 exit가 온다
    this.worker.on('exit', () => {
      this.dead = true;
      for (const { reject } of this.calls.values()) reject(new AppError('CONN_LOST', '전송 스레드가 멈췄습니다'));
      this.calls.clear();
      onExit(this);
    });
  }

  request(msg, { signal, onProgress } = {}) {
    if (this.dead) return Promise.reject(new AppError('CONN_LOST', '전송 스레드가 멈췄습니다'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const abort = () => this.worker.postMessage({ op: 'abort', id });
      const settle = (fn) => (v) => { signal?.removeEventListener('abort', abort); fn(v); };
      this.calls.set(id, { resolve: settle(resolve), reject: settle(reject), onProgress });
      this.worker.postMessage({ ...msg, id });
      signal?.addEventListener('abort', abort);
      if (signal?.aborted) abort();
    });
  }
}

/**
 * 스레드 대신 이미 로그인한 연결을 함께 쓰는 전송 자리. 일회용 코드를 쓰는 서버는 스레드마다 로그인할 수 없다.
 * Thread와 같은 방식으로 쓴다.
 */
class SharedSlot {
  constructor(conns) {
    this.conns = conns;
    this.shared = true;
    this.locs = new Set(['local']);
    this.busy = false;
    this.dead = false;
  }

  async request(msg, { signal, onProgress } = {}) {
    if (msg.op === 'connect') { await this.conns.get(msg.loc); return; }
    await runOp(msg, await this.conns.get(msg.from), await this.conns.get(msg.to), { signal, progress: onProgress });
  }
}

/** 전송 스레드 모음. 기다리는 조각 중 덜 받고 있는 작업과 파일부터 스레드를 준다. */
class Pool {
  constructor({ conns, size }) {
    this.conns = conns;
    this.size = size; // () => 동시 전송 수
    this.threads = [];
    this.waiting = [];
    this.running = new Set();
    this.locks = new Map();
    this.caps = new Map(); // 서버가 연결을 더 받아 주지 않을 때 알게 된 최대 연결 수
    this.seq = 0;
  }

  live(loc) { return this.threads.filter((t) => !t.dead && t.locs.has(loc)).length; }

  /**
   * 스레드를 하나 얻어 request()가 돌려준 요청을 실행한다. 연결이 끊기면 다시 연결해 이 조각만 다시 보낸다.
   * request는 차례가 왔을 때마다 불린다. onPos를 주면 끊긴 위치부터 이어 보내므로 진행량을 되돌리지 않는다.
   */
  async run({ from, to, job, file, order, signal, onBytes, onPos, request }) {
    for (let attempt = 1; ;) {
      const locs = [...new Set([from, to])].filter((l) => l !== 'local');
      const task = { locs, shared: locs.some((l) => this.conns.interactive(l)), job, file, order, seq: ++this.seq };
      const thread = await this.acquire(task, signal);
      let sent = 0;
      try {
        for (const loc of locs) await this.connect(thread, loc);
        const msg = await request();
        signal.throwIfAborted();
        return await thread.request({ ...msg, from, to }, {
          signal,
          onProgress: (n, pos) => { if (onPos) onPos(pos); else { sent += n; onBytes(n); } },
        });
      } catch (e) {
        if (sent) onBytes(-sent);
        signal.throwIfAborted();
        if (e.code === 'NEED_ANSWER' && !thread.shared) {
          this.conns.asked.add(e.extra.siteId); // 이제부터 이 서버는 로그인한 연결을 함께 쓴다
          continue;
        }
        if (e.limited) continue;
        const retry = e.code === 'CONN_LOST' || (e.code === 'CONNECT' && attempt > 1);
        if (!retry || attempt >= ATTEMPTS) throw e;
        attempt++;
      } finally {
        this.release(task, thread);
      }
      await sleep(500 * attempt);
    }
  }

  acquire(task, signal) {
    signal.throwIfAborted();
    clearTimeout(this.idleTimer);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.waiting = this.waiting.filter((t) => t !== task);
        reject(signal.reason);
      };
      task.grant = (thread) => { signal.removeEventListener('abort', onAbort); resolve(thread); };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(task);
      this.schedule();
    });
  }

  release(task, thread) {
    thread.busy = false;
    this.running.delete(task);
    this.schedule();
    if (!this.running.size && !this.waiting.length) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.shutdown(), IDLE_MS);
      this.idleTimer.unref?.();
    }
  }

  schedule() {
    const size = this.size();
    while (this.waiting.length && this.running.size < size) {
      const count = (key, value) => [...this.running].filter((t) => t[key] === value).length;
      const ranked = this.waiting
        .map((t) => ({ t, rank: [count('job', t.job), count('file', t.file), t.order, t.seq] }))
        .sort((a, b) => { for (let i = 0; i < 4; i++) if (a.rank[i] !== b.rank[i]) return a.rank[i] - b.rank[i]; return 0; });
      let picked = null;
      for (const { t } of ranked) {
        const thread = this.threadFor(t, size);
        if (thread) { picked = { t, thread }; break; }
      }
      if (!picked) {
        if (this.running.size) return;
        // 놀고 있는 스레드들이 연결을 나눠 쥐고 있어 아무도 시작하지 못하는 상태. 연결을 놓고 다시 시작한다
        this.caps.clear();
        this.shutdown();
        continue;
      }
      this.waiting = this.waiting.filter((t) => t !== picked.t);
      picked.thread.busy = true;
      this.running.add(picked.t);
      picked.t.grant(picked.thread);
    }
    // 동시 전송 수를 줄였으면 남는 스레드를 정리한다
    for (const t of this.threads.filter((x) => !x.busy).slice(0, Math.max(0, this.threads.length - size))) this.kill(t);
  }

  threadFor(task, size) {
    const fits = (t) => task.locs.every((loc) => task.shared || t?.locs.has(loc) || this.live(loc) < (this.caps.get(loc) ?? Infinity));
    const score = (t) => task.locs.filter((loc) => t.locs.has(loc)).length;
    const free = this.threads.filter((t) => !t.busy && !t.dead && !!t.shared === task.shared && fits(t)).sort((a, b) => score(b) - score(a));
    if (free[0]) return free[0];
    if (!fits(null)) return null;
    if (this.threads.length >= size) {
      const other = this.threads.find((t) => !t.busy && !!t.shared !== task.shared);
      if (!other) return null;
      this.kill(other);
    }
    if (task.shared) {
      const slot = new SharedSlot(this.conns);
      this.threads.push(slot);
      return slot;
    }
    const thread = new Thread(() => this.schedule(), (t) => {
      this.threads = this.threads.filter((x) => x !== t);
      this.schedule();
    });
    this.threads.push(thread);
    return thread;
  }

  /** 서버마다 한 번에 하나씩 접속한다. 한꺼번에 접속하면 거부하는 서버가 많다. */
  connect(thread, loc) {
    if (thread.shared) return thread.request({ op: 'connect', loc });
    if (thread.locs.has(loc)) return undefined;
    const attempt = (this.locks.get(loc) || Promise.resolve()).then(async () => {
      try {
        await thread.request({ op: 'connect', loc, chain: this.conns.credentials(loc) });
        thread.locs.add(loc);
      } catch (e) {
        const live = this.live(loc);
        if (['CONNECT', 'CONN_LOST'].includes(e.code) && live > 0 && !thread.dead) {
          this.caps.set(loc, live);
          e.limited = true;
        }
        throw e;
      }
    });
    this.locks.set(loc, attempt.catch(() => {}));
    return attempt;
  }

  /** 이 서버로 맺은 연결을 모두 닫는다. */
  close(loc) {
    this.caps.delete(loc);
    for (const t of this.threads.filter((x) => !x.shared)) { // 경유 서버로만 쓰고 있을 수도 있다
      t.locs.delete(loc);
      t.worker.postMessage({ op: 'close', loc });
    }
  }

  kill(thread) {
    thread.dead = true;
    this.threads = this.threads.filter((t) => t !== thread);
    thread.worker?.terminate();
  }

  shutdown() {
    clearTimeout(this.idleTimer);
    this.caps.clear();
    for (const t of [...this.threads]) this.kill(t);
  }
}

module.exports = { Pool };
