'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AppError } = require('./util');

const { ACTIONS } = require('./transfer');

const DEFAULTS = { parallel: 4, split: true, conflict: 'ask', verify: false, awake: true, notify: true };

/** 내부망 주소는 경유 서버마다 다른 컴퓨터일 수 있으므로 경유 서버까지 구분한다. */
const hostId = ({ host, port, via }) => `${host}:${port}${via ? `@${via}` : ''}`;

/** 서버 목록과 확인한 서버 지문. crypt = {available, encrypt, decrypt} (운영체제 키체인) */
class Store {
  constructor(file, crypt) {
    this.file = file;
    this.crypt = crypt;
    this.data = { sites: [], hosts: {} };
    if (fs.existsSync(file)) this.data = { ...this.data, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  settings() { return { ...DEFAULTS, ...this.data.settings }; }
  setSettings(change) {
    const { parallel, split, conflict, verify, awake, notify } = { ...this.settings(), ...change };
    const n = Math.round(Number(parallel));
    if (!(n >= 1 && n <= 10)) throw new AppError('INVALID', '동시 전송 수는 1~10 사이여야 합니다');
    if (conflict !== 'ask' && !ACTIONS.includes(conflict)) throw new AppError('INVALID', '알 수 없는 동작입니다');
    this.data.settings = { parallel: n, split: !!split, conflict, verify: !!verify, awake: !!awake, notify: !!notify };
    this.save();
  }

  site(id) { return this.data.sites.find((s) => s.id === id); }
  /** 화면에는 비밀번호를 넘기지 않는다. */
  list() { return this.data.sites.map(({ secretEnc, ...s }) => ({ ...s, hasSecret: !!secretEnc })); }

  /** 입력값을 확인하고 정리한다. */
  normalize(input) {
    const host = String(input.host || '').trim();
    const username = String(input.username || '').trim();
    const port = Number(input.port || 22);
    if (!host || !username) throw new AppError('INVALID', '주소와 사용자 이름을 입력하세요');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new AppError('INVALID', '포트는 1~65535 사이여야 합니다');
    const auth = ['password', 'interactive', 'key', 'agent'].includes(input.auth) ? input.auth : 'password';
    const keyPath = String(input.keyPath || '').trim();
    if (auth === 'key' && !keyPath) throw new AppError('INVALID', '키 파일을 선택하세요');
    const via = String(input.via || '');
    if (via) {
      if (!this.site(via)) throw new AppError('INVALID', '경유 서버가 목록에 없습니다');
      for (let s = this.site(via), n = 0; s; s = this.site(s.via)) {
        if (s.id === input.id || ++n > 10) throw new AppError('INVALID', '경유 서버가 서로를 거치도록 설정되어 있습니다');
      }
    }
    return { name: String(input.name || '').trim() || host, host, port, username, auth, keyPath, via };
  }

  /** secret: undefined면 그대로 두고, null이면 저장된 것을 지운다. */
  put(input, secret) {
    const old = this.site(input.id);
    const site = { id: old?.id || randomUUID(), ...this.normalize(input) };
    if (secret) {
      if (!this.crypt.available()) throw new AppError('NO_KEYCHAIN', '이 컴퓨터에서는 비밀번호를 안전하게 저장할 수 없습니다. 저장을 끄고 다시 시도하세요');
      site.secretEnc = this.crypt.encrypt(secret);
    } else if (secret === undefined && old?.secretEnc) site.secretEnc = old.secretEnc;
    if (old) this.data.sites[this.data.sites.indexOf(old)] = site;
    else this.data.sites.push(site);
    this.save();
    return site.id;
  }

  remove(id) {
    this.data.sites = this.data.sites.filter((s) => s.id !== id);
    this.save();
  }

  secret(id) {
    const enc = this.site(id)?.secretEnc;
    if (!enc) return undefined;
    try { return this.crypt.decrypt(enc); } catch { return undefined; }
  }

  hostKey(site) { return this.data.hosts[hostId(site)]; }
  trustHost(site, fingerprint) {
    this.data.hosts[hostId(site)] = fingerprint;
    this.save();
  }
}

module.exports = { Store };
