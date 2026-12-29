'use strict';
const { SftpFs, openClient, forward } = require('./sftp-fs');
const { AppError } = require('./util');

/**
 * 서버별로 SSH 연결 하나를 공유한다. 끊어진 연결은 다음 작업 때 다시 맺는다.
 * 경유 서버도 같은 방식으로 공유하므로, C를 거쳐 A와 B에 접속해도 C에는 한 번만 로그인한다.
 * ask({site, prompt, echo, instructions}) → 답 또는 null. 일회용 코드처럼 사람이 답해야 할 때 부른다.
 */
class Connections {
  constructor({ local, store, ask }) {
    Object.assign(this, { local, store, ask });
    this.clients = new Map(); // siteId → Promise<Client>
    this.open = new Map();    // siteId → Promise<SftpFs>
    this.secrets = new Map(); // 저장하지 않기로 한 비밀번호. 앱을 끄면 사라진다
    this.asked = new Set();   // 로그인할 때 사람이 답해야 했던 서버
  }

  async get(id) {
    if (id === 'local') return this.local;
    return this.shared(this.open, id, async () => SftpFs.fromClient(await this.client(id)), (fs) => fs.closed);
  }

  client(id) {
    return this.shared(this.clients, id, () => this.connect(this.require(id)), (c) => c.filekongClosed);
  }

  /** 진행 중이거나 살아 있는 것이 있으면 같이 쓰고, 없으면 새로 만든다. */
  async shared(map, id, make, isClosed) {
    for (;;) {
      const current = map.get(id);
      if (!current) break;
      const value = await current;
      if (!isClosed(value)) return value;
      if (map.get(id) === current) map.delete(id);
    }
    const attempt = make();
    map.set(id, attempt);
    attempt.catch(() => { if (map.get(id) === attempt) map.delete(id); });
    return attempt;
  }

  require(id) {
    const site = this.store.site(id);
    if (!site) throw new AppError('NO_SITE', '저장된 서버가 아닙니다');
    return site;
  }

  /** 저장 전인 서버도 시험할 수 있게 서버 정보를 직접 받는다. */
  async connect(site, secret = this.secretOf(site)) {
    let sock;
    if (site.via) {
      const hop = this.require(site.via);
      try {
        sock = await forward(await this.client(hop.id), site);
      } catch (e) {
        throw e.viaHop ? e : Object.assign(e, { viaHop: true, message: `경유 서버 '${hop.name}': ${e.message}` });
      }
    }
    try {
      return await openClient(site, {
        secret, sock, knownFingerprint: this.store.hostKey(site),
        ask: this.ask && ((q) => { if (site.id) this.asked.add(site.id); return this.ask({ site, ...q }); }),
      });
    } catch (e) {
      e.extra = { ...e.extra, siteId: site.id };
      throw e;
    }
  }

  secretOf(site) {
    const secret = this.secrets.get(site.id) ?? this.store.secret(site.id);
    if (site.auth === 'password' && !secret) throw new AppError('NEED_SECRET', '비밀번호가 필요합니다', { siteId: site.id });
    return secret;
  }

  /** 경유 서버부터 목적지까지 차례대로 */
  chain(id) {
    const list = [];
    for (let site = this.store.site(id); site && !list.includes(site); site = this.store.site(site.via)) list.unshift(site);
    return list;
  }

  /** 전송 스레드가 스스로 접속하는 데 필요한 정보 */
  credentials(id) {
    this.require(id);
    return this.chain(id).map((site) => ({ id: site.id, site, secret: this.secretOf(site), knownFingerprint: this.store.hostKey(site) }));
  }

  /** 스레드마다 로그인할 수 없는 서버인지. 일회용 코드는 한 번만 쓸 수 있다. */
  interactive(id) { return this.chain(id).some((s) => s.auth === 'interactive' || this.asked.has(s.id)); }

  isOpen(id) { return this.clients.has(id); }

  async close(id) {
    const current = this.clients.get(id);
    this.clients.delete(id);
    this.open.delete(id);
    this.asked.delete(id);
    if (current) (await current.catch(() => null))?.end();
  }

  closeAll() { for (const id of [...this.clients.keys()]) this.close(id); }
}

module.exports = { Connections };
