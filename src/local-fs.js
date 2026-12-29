'use strict';
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { typeOf } = require('./util');

/** 내 컴퓨터. SftpFs와 같은 인터페이스를 가진다. */
class LocalFs {
  constructor({ trash } = {}) {
    this.isLocal = true;
    this.path = path;
    this.trash = trash;
  }

  home() { return os.homedir(); }
  realpath(p) { return fsp.realpath(p); }

  async list(dir) {
    const names = await fsp.readdir(dir);
    const rows = await Promise.all(names.map(async (name) => {
      const full = path.join(dir, name);
      try {
        const st = await fsp.lstat(full);
        const type = typeOf(st.mode);
        let isDir = type === 'dir';
        if (type === 'link') isDir = await fsp.stat(full).then((s) => s.isDirectory(), () => false);
        return { name, type, isDir, size: st.size, mtime: Math.floor(st.mtimeMs / 1000), mode: st.mode };
      } catch {
        return null; // 목록을 읽는 사이에 사라진 파일
      }
    }));
    return rows.filter(Boolean);
  }

  async stat(p) {
    const st = await fsp.stat(p);
    return { type: typeOf(st.mode), size: st.size, mtime: Math.floor(st.mtimeMs / 1000), mode: st.mode };
  }

  mkdir(p) { return fsp.mkdir(p); }
  rename(a, b) { return fsp.rename(a, b); }
  replace(a, b) { return fsp.rename(a, b); }
  unlink(p) { return fsp.unlink(p); }
  /** 휴지통으로 보낸다. */
  remove(p) { return this.trash ? this.trash(p) : fsp.rm(p, { recursive: true }); }

  openRead(p) { return fsp.open(p, 'r'); }
  openWrite(p, mode) { return fsp.open(p, 'w', mode); }
  /** 있는 파일을 비우지 않고 연다. 구간별로 나눠 쓸 때 사용한다. */
  openUpdate(p) { return fsp.open(p, 'r+'); }
  async read(h, buf, off, len, pos) { return (await h.read(buf, off, len, pos)).bytesRead; }
  async write(h, buf, len, pos) {
    let done = 0;
    while (done < len) done += (await h.write(buf, done, len - done, pos + done)).bytesWritten;
  }
  close(h) { return h.close(); }
  chmod(p, mode) { return fsp.chmod(p, mode); }
  utimes(p, mtime) { return fsp.utimes(p, mtime, mtime); }
}

module.exports = { LocalFs };
