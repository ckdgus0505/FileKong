'use strict';
// 동시 전송 수에 따른 A→B 속도 비교: node scripts/bench.js [MB]
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startSshd } = require('../test/sshd');
const { SftpFs } = require('../src/sftp-fs');
const { Pool } = require('../src/pool');
const { TransferQueue } = require('../src/transfer');

(async () => {
  const mb = Number(process.argv[2] || 512);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filekong-bench-')));
  const servers = { a: await startSshd(root, 'A'), b: await startSshd(root, 'B') };
  const fss = {};
  const creds = {};
  try {
    for (const [id, s] of Object.entries(servers)) {
      const e = await SftpFs.connect(s.site, {}).catch((x) => x);
      creds[id] = { id, site: s.site, knownFingerprint: e.extra.fingerprint };
      fss[id] = await SftpFs.connect(s.site, creds[id]);
    }
    const block = crypto.randomBytes(1 << 20);
    const fd = fs.openSync(path.join(servers.a.files, 'big'), 'w');
    for (let i = 0; i < mb; i++) fs.writeSync(fd, block);
    fs.closeSync(fd);
    fs.mkdirSync(path.join(servers.a.files, 'many'));
    for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(servers.a.files, 'many', `${i}`), block.subarray(0, 10240));
    for (const [what, label] of [['big', `큰 파일 ${mb}MB`], ['many', '10KB 파일 1000개']]) {
      for (const parallel of [1, 2, 4, 8]) {
        const pool = new Pool({ conns: { credentials: (id) => [creds[id]], interactive: () => false }, size: () => parallel });
        const q = new TransferQueue({ getFs: async (id) => fss[id], pool, settings: () => ({ parallel, split: true }) });
        const dest = path.join(servers.b.files, `${what}${parallel}`);
        fs.mkdirSync(dest);
        const t = performance.now();
        const job = await new Promise((r) => { q.once('finish', r); q.add({ from: 'a', to: 'b', items: [path.join(servers.a.files, what)], destDir: dest, label: what }); });
        const sec = (performance.now() - t) / 1000;
        console.log(`${label} · 동시 ${parallel}: ${job.state} ${sec.toFixed(2)}초 · ${(job.bytes / 1e6 / sec).toFixed(0)} MB/s`);
        pool.shutdown();
        fs.rmSync(dest, { recursive: true });
      }
    }
  } finally {
    for (const f of Object.values(fss)) f.end();
    for (const s of Object.values(servers)) s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
