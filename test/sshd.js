'use strict';
// 테스트용으로 이 컴퓨터에 OpenSSH 서버를 띄운다 (127.0.0.1, 일반 사용자 권한)
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function startSshd(root, name, extra = []) {
  const dir = path.join(root, `sshd-${name}`);
  const files = path.join(root, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(files);
  const key = (f) => execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(dir, f)]);
  key('host');
  key('user');
  fs.copyFileSync(path.join(dir, 'user.pub'), path.join(dir, 'authorized'));
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'config'), [
    `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey "${dir}/host"`, `AuthorizedKeysFile "${dir}/authorized"`,
    'PidFile none', 'StrictModes no', 'UsePAM no', 'PasswordAuthentication no', 'Subsystem sftp internal-sftp', ...extra, '',
  ].join('\n'));
  let proc;
  let log = '';
  const start = async () => {
    proc = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', path.join(dir, 'config')], { stdio: ['ignore', 'ignore', 'pipe'] });
    proc.stderr.on('data', (d) => { log += d; });
    for (let i = 0; ; i++) {
      const up = await new Promise((r) => {
        const c = net.connect(port, '127.0.0.1', () => { c.destroy(); r(true); });
        c.on('error', () => r(false));
      });
      if (up) return;
      if (i > 50) throw new Error(`sshd가 뜨지 않음: ${log}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  await start();
  return {
    files, stop: () => proc.kill(), restart: start, log: () => log,
    site: { name, host: '127.0.0.1', port, username: os.userInfo().username, auth: 'key', keyPath: path.join(dir, 'user') },
  };
}

module.exports = { startSshd };
