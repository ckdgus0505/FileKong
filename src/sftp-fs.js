'use strict';
const { createHash } = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('ssh2');
const { typeOf, AppError, eachLimit } = require('./util');

const fingerprintOf = (key) => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

const sha256In = (text) => /\b[0-9a-f]{64}\b/i.exec(text)?.[0].toLowerCase() || null;
/** 리눅스, macOS·BSD, 그 밖의 순서로 있는 도구를 쓴다. */
const hashCommand = (before, after = '') => ['sha256sum', 'shasum -a 256', 'openssl dgst -sha256']
  .map((tool) => `${before} ${tool} ${after} 2>/dev/null`.trim()).join(' || ');

const STATUS = {
  2: '파일이나 폴더가 없습니다',
  3: '권한이 없습니다',
  4: '서버가 작업을 거부했습니다',
  8: '서버가 지원하지 않는 작업입니다',
};

/** SFTP 연결 하나. LocalFs와 같은 인터페이스를 가진다. */
class SftpFs {
  constructor(client, sftp) {
    this.isLocal = false;
    this.path = path.posix;
    this.client = client;
    this.sftp = sftp;
    this.closed = false;
    this.pending = new Set();
    const onClose = () => {
      if (this.closed) return;
      this.closed = true;
      const err = new AppError('CONN_LOST', '서버와의 연결이 끊어졌습니다');
      for (const reject of this.pending) reject(err);
      this.pending.clear();
      client.end();
    };
    client.on('close', onClose);
    client.on('error', onClose);
    sftp.on('close', onClose);
    sftp.on('error', onClose);
  }

  static fromClient(client) {
    return new Promise((resolve, reject) => {
      if (client.filekongClosed) return reject(new AppError('CONN_LOST', '서버와의 연결이 끊어졌습니다'));
      const onClose = () => reject(new AppError('CONN_LOST', '서버와의 연결이 끊어졌습니다'));
      client.once('close', onClose);
      client.sftp((e, sftp) => {
        client.off('close', onClose);
        if (e) reject(new AppError('NO_SFTP', `이 서버에서 SFTP를 시작할 수 없습니다: ${e.message}`));
        else resolve(new SftpFs(client, sftp));
      });
    });
  }

  static async connect(site, opts) { return SftpFs.fromClient(await openClient(site, opts)); }

  end() { this.client.end(); }

  /** 연결이 끊기면 응답을 기다리던 호출도 모두 실패시킨다. */
  call(method, ...args) {
    if (this.closed) return Promise.reject(new AppError('CONN_LOST', '서버와의 연결이 끊어졌습니다'));
    return new Promise((resolve, reject) => {
      this.pending.add(reject);
      const done = (e, value) => {
        this.pending.delete(reject);
        if (e) {
          const code = e.code === 2 ? 'ENOENT' : e.code === 3 ? 'EACCES' : e.code;
          reject(new AppError(code, STATUS[e.code] || e.message));
        } else resolve(value);
      };
      try { this.sftp[method](...args, done); } catch (e) { done(e); }
    });
  }

  home() { return this.call('realpath', '.'); }
  realpath(p) { return this.call('realpath', p); }

  async list(dir) {
    const raw = await this.call('readdir', dir);
    const rows = raw.filter((r) => r.filename !== '.' && r.filename !== '..').map((r) => {
      const type = typeOf(r.attrs.mode);
      return { name: r.filename, type, isDir: type === 'dir', size: r.attrs.size, mtime: r.attrs.mtime, mode: r.attrs.mode };
    });
    await eachLimit(rows.filter((r) => r.type === 'link'), 16, async (r) => {
      r.isDir = await this.stat(this.path.join(dir, r.name)).then((s) => s.type === 'dir', () => false);
    });
    return rows;
  }

  async stat(p) {
    const a = await this.call('stat', p);
    return { type: typeOf(a.mode), size: a.size, mtime: a.mtime, mode: a.mode };
  }

  mkdir(p) { return this.call('mkdir', p); }
  rename(a, b) { return this.call('rename', a, b); }
  unlink(p) { return this.call('unlink', p); }

  /** 대상이 있어도 덮어쓰는 이름 변경. 일반 SFTP rename은 대상이 있으면 실패한다. */
  async replace(a, b) {
    try {
      return await this.call('ext_openssh_rename', a, b);
    } catch (e) {
      if (e.code === 'CONN_LOST') throw e;
    }
    try {
      return await this.rename(a, b);
    } catch (e) {
      if (e.code === 'CONN_LOST') throw e;
    }
    // 기존 파일을 옆으로 치웠다가, 바꾸는 데 성공한 뒤에만 지운다
    await this.call('lstat', a);
    const old = `${a}.old`;
    await this.rename(b, old);
    try {
      await this.rename(a, b);
    } catch (e) {
      await this.rename(old, b).catch(() => {});
      throw e;
    }
    await this.unlink(old).catch(() => {});
  }

  /** 영구 삭제. 링크는 따라가지 않고 링크만 지운다. */
  async remove(p) {
    const st = await this.call('lstat', p);
    if (typeOf(st.mode) !== 'dir') return this.unlink(p);
    for (const r of await this.call('readdir', p)) {
      if (r.filename === '.' || r.filename === '..') continue;
      await this.remove(this.path.join(p, r.filename));
    }
    await this.call('rmdir', p);
  }

  /** 서버에서 명령을 실행하고 출력을 돌려준다. */
  exec(command, signal) {
    return new Promise((resolve, reject) => {
      this.pending.add(reject);
      const settle = (fn, v) => { this.pending.delete(reject); signal?.removeEventListener('abort', onAbort); fn(v); };
      let stream;
      const onAbort = () => { stream?.close(); settle(reject, signal.reason); };
      signal?.addEventListener('abort', onAbort);
      this.client.exec(command, (e, s) => {
        if (e) return settle(reject, e);
        stream = s;
        if (signal?.aborted) return onAbort();
        let out = '';
        s.on('data', (d) => { if (out.length < 4096) out += d; });
        s.stderr.resume();
        s.on('close', () => settle(resolve, out));
        s.end(); // 명령 대신 SFTP만 띄우는 서버가 입력을 기다리며 멈추지 않게 한다
      });
    });
  }

  /** 서버에서 바로 계산할 수 있는지 한 번만 확인한다. 셸 접속을 막아 둔 서버도 많다. */
  canHash() {
    this.hashProbe ||= this.exec(hashCommand('printf filekong |'), AbortSignal.timeout(5000))
      .then((out) => sha256In(out) === createHash('sha256').update('filekong').digest('hex'), () => false);
    return this.hashProbe;
  }

  /** 파일 내용의 SHA-256. 서버에서 계산할 수 없으면 null */
  async remoteHash(p, signal) {
    if (!(await this.canHash())) return null;
    const file = `'${p.replaceAll("'", `'\\''`)}'`;
    const out = await this.exec(hashCommand('', `< ${file}`), signal).catch((e) => { if (signal?.aborted || this.closed) throw e; return ''; });
    return sha256In(out);
  }

  openRead(p) { return this.call('open', p, 'r'); }
  openWrite(p, mode) { return this.call('open', p, 'w', mode); }
  openUpdate(p) { return this.call('open', p, 'r+'); }
  read(h, buf, off, len, pos) {
    return this.call('read', h, buf, off, len, pos).catch((e) => {
      if (e.code === 1) return 0; // EOF
      throw e;
    });
  }
  write(h, buf, len, pos) { return this.call('write', h, buf, 0, len, pos); }
  close(h) { return this.call('close', h); }
  chmod(p, mode) { return this.call('chmod', p, mode); }
  utimes(p, mtime) { return this.call('utimes', p, mtime, mtime); }
}

const LOGIN_TIMEOUT = 20000;
const isCode = (text) => /code|otp|token|passcode|one.?time|verification|authenticator|duo|factor|인증|코드/i.test(text);
const isPassword = (text) => /password|비밀번호|암호/i.test(text) && !isCode(text);

/**
 * SSH로 로그인한다. sock을 주면 그 통로(경유 서버)로 접속한다.
 * knownFingerprint와 서버 키가 다르면 접속하지 않고 HOST_UNKNOWN / HOST_CHANGED 오류를 낸다.
 * 서버가 일회용 코드 등을 물으면 ask({prompt, echo, instructions})로 답을 받는다. ask가 없으면 NEED_ANSWER 오류를 낸다.
 */
async function openClient(site, { secret, knownFingerprint, sock, ask }) {
  const opts = {
    host: site.host,
    port: site.port || 22,
    username: site.username,
    sock,
    readyTimeout: 0, // 사람이 답하는 동안은 시간을 재지 않도록 아래에서 직접 잰다
    keepaliveInterval: 10000,
    keepaliveCountMax: 3,
    tryKeyboard: true,
  };
  if (site.auth === 'key') {
    const file = site.keyPath.replace(/^~(?=[/\\]|$)/, os.homedir());
    try {
      opts.privateKey = await fsp.readFile(file);
    } catch (e) {
      sock?.destroy();
      throw new AppError('KEY_FILE', `키 파일을 읽을 수 없습니다: ${file} (${e.code})`);
    }
    if (secret) opts.passphrase = secret;
  } else if (site.auth === 'agent') {
    opts.agent = process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
    if (!opts.agent) { sock?.destroy(); throw new AppError('NO_AGENT', '실행 중인 SSH 에이전트가 없습니다'); }
  } else if (site.auth === 'interactive') {
    opts.authHandler = ['none', 'keyboard-interactive'];
  } else {
    opts.password = secret || '';
  }

  let cause = null; // ssh2가 내는 일반 오류 대신 알려 줄 진짜 이유
  opts.hostVerifier = (key) => {
    const fingerprint = fingerprintOf(key);
    if (fingerprint === knownFingerprint) return true;
    cause = new AppError(knownFingerprint ? 'HOST_CHANGED' : 'HOST_UNKNOWN', '서버 지문 확인이 필요합니다',
      { fingerprint, known: knownFingerprint || null, host: opts.host, port: opts.port, via: site.via || null });
    return false;
  };

  const client = new Client();
  client.on('close', () => { client.filekongClosed = true; });
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.end();
      sock?.destroy();
      reject(cause || connectError(e, site));
    };
    const watch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(Object.assign(new Error(), { level: 'client-timeout' })), LOGIN_TIMEOUT);
    };
    client.on('error', fail);
    client.on('close', () => fail(new Error('서버가 연결을 닫았습니다')));

    // 비밀번호를 묻는 질문에는 저장된 값을 한 번만 답하고, 나머지는 사람에게 묻는다.
    // 키 암호는 서버 비밀번호가 아니므로 절대 보내지 않는다
    let sent = false;
    const answer = async ({ prompt, echo }, instructions, only) => {
      const usable = secret && (site.auth === 'password' || site.auth === 'interactive');
      if (usable && !echo && (isPassword(prompt) || (only && !isCode(prompt)))) {
        if (!sent) { sent = true; return secret; }
        if (site.auth === 'password') return ''; // 저장된 비밀번호가 틀렸다. 로그인 실패로 끝내고 비밀번호를 다시 받는다
      }
      if (!ask) {
        cause = new AppError('NEED_ANSWER', '서버가 추가 인증을 요구합니다');
        throw cause;
      }
      clearTimeout(timer);
      const text = await ask({ prompt, echo: !!echo, instructions });
      if (settled) throw new Error('이미 끝난 로그인');
      watch();
      if (text === null) {
        cause = new AppError('LOGIN_CANCELED', '로그인을 취소했습니다');
        throw cause;
      }
      return text;
    };
    client.on('keyboard-interactive', async (name, instructions, _lang, prompts, finish) => {
      try {
        const answers = [];
        for (const p of prompts) answers.push(await answer(p, [name, instructions].filter(Boolean).join('\n'), prompts.length === 1));
        finish(answers);
      } catch (e) { fail(e); }
    });
    client.on('ready', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(client);
    });
    watch();
    try { client.connect(opts); } catch (e) { fail(e); }
  });
}

/** 이미 로그인한 서버를 거쳐 다음 서버로 가는 통로를 연다. */
function forward(client, { host, port = 22 }) {
  return new Promise((resolve, reject) => {
    if (client.filekongClosed) return reject(new AppError('CONN_LOST', '연결이 끊어졌습니다'));
    client.forwardOut('127.0.0.1', 0, host, port, (e, stream) => {
      if (!e) return resolve(stream);
      const denied = e.reason === 1 || /prohibited/i.test(e.message);
      reject(new AppError('CONNECT', denied
        ? '이 서버가 다른 서버로의 연결(TCP 포워딩)을 허용하지 않습니다'
        : `여기서 ${host}:${port}에 접속할 수 없습니다 (${e.message})`));
    });
  });
}

function connectError(e, site) {
  const where = `${site.host}:${site.port || 22}`;
  if (e.level === 'client-authentication') {
    return new AppError('AUTH', '로그인에 실패했습니다. 사용자 이름과 비밀번호(또는 키)를 확인하세요');
  }
  const known = {
    ENOTFOUND: '서버 주소를 찾을 수 없습니다',
    ECONNREFUSED: '서버가 접속을 거부했습니다. SSH가 켜져 있는지, 포트가 맞는지 확인하세요',
    ETIMEDOUT: '서버가 응답하지 않습니다',
    EHOSTUNREACH: '서버에 닿을 수 없습니다',
  };
  if (e.level === 'client-timeout') return new AppError('CONNECT', `서버가 응답하지 않습니다 (${where})`);
  return new AppError('CONNECT', `${known[e.code] || e.message} (${where})`);
}

module.exports = { SftpFs, openClient, forward };
