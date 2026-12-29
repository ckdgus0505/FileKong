'use strict';
// 전송 스레드. 스레드마다 서버 연결을 따로 가지므로 암호화와 네트워크 대기가 서로를 막지 않는다.
const { parentPort } = require('node:worker_threads');
const { LocalFs } = require('./local-fs');
const { SftpFs, openClient, forward } = require('./sftp-fs');
const { runOp } = require('./ops');
const { AppError } = require('./util');

const conns = new Map([['local', new LocalFs()]]);
const hops = new Map();    // 경유 서버 id → Promise<Client>
const running = new Map(); // 요청 id → AbortController

const fsOf = (loc) => {
  const fs = conns.get(loc);
  if (!fs || fs.closed) throw new AppError('CONN_LOST', '서버와의 연결이 끊어졌습니다');
  return fs;
};

async function login({ id, site, ...opts }, through) {
  try {
    return await openClient(site, { ...opts, sock: through && await forward(through, site) });
  } catch (e) {
    e.extra = { ...e.extra, siteId: id };
    throw e;
  }
}

/** 같은 경유 서버는 이 스레드 안에서 한 번만 로그인한다. */
async function hop(info, through) {
  const current = hops.get(info.id);
  if (current) {
    const client = await current;
    if (!client.filekongClosed) return client;
  }
  const attempt = login(info, through);
  hops.set(info.id, attempt);
  attempt.catch(() => { if (hops.get(info.id) === attempt) hops.delete(info.id); });
  return attempt;
}

async function connect({ loc, chain }) {
  let through;
  for (const info of chain.slice(0, -1)) through = await hop(info, through);
  const fs = await SftpFs.fromClient(await login(chain.at(-1), through));
  conns.set(loc, fs);
  fs.client.on('close', () => {
    if (conns.get(loc) !== fs) return;
    conns.delete(loc);
    parentPort.postMessage({ closed: loc });
  });
}

async function transfer(m) {
  const ac = new AbortController();
  running.set(m.id, ac);
  try {
    await runOp(m, fsOf(m.from), fsOf(m.to), { signal: ac.signal, progress: (bytes, pos) => parentPort.postMessage({ id: m.id, bytes, pos }) });
  } finally {
    running.delete(m.id);
  }
}

parentPort.on('message', async (m) => {
  if (m.op === 'abort') return running.get(m.id)?.abort(new AppError('CANCELED', '취소됨'));
  if (m.op === 'close') {
    conns.get(m.loc)?.end();
    hops.get(m.loc)?.then((c) => c.end(), () => {});
    hops.delete(m.loc);
    return;
  }
  try {
    await (m.op === 'connect' ? connect(m) : transfer(m));
    parentPort.postMessage({ id: m.id, done: true });
  } catch (e) {
    parentPort.postMessage({ id: m.id, done: true, error: { code: e.code, message: e.message, extra: e.extra } });
  }
});
