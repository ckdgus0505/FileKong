'use strict';
// 비밀번호와 일회용 코드를 차례로 묻는 테스트용 SSH 서버. 파일은 운영체제의 sftp-server가 처리한다.
const { spawn } = require('node:child_process');
const { Server, utils } = require('ssh2');

async function startOtpServer({ password, codes }) {
  let used = new Set();
  let logins = 0;
  const clients = new Set();
  const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive']);
      ctx.prompt([{ prompt: 'Password: ', echo: false }], (first) => {
        if (first[0] !== password) return ctx.reject(['keyboard-interactive']);
        ctx.prompt([{ prompt: 'Verification code: ', echo: false }], (second) => {
          if (!codes.includes(second[0]) || used.has(second[0])) return ctx.reject(['keyboard-interactive']);
          used.add(second[0]);
          logins++;
          ctx.accept();
        });
      });
    });
    client.on('session', (accept) => {
      const session = accept();
      session.on('subsystem', (ok) => {
        const channel = ok();
        const p = spawn('/usr/libexec/sftp-server', [], { stdio: ['pipe', 'pipe', 'ignore'] });
        channel.pipe(p.stdin);
        p.stdout.pipe(channel);
        p.stdin.on('error', () => {});
        channel.on('close', () => p.kill());
      });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    site: { host: '127.0.0.1', port: server.address().port, username: 'otp' },
    logins: () => logins,
    reset: () => { used = new Set(); logins = 0; },
    stop: () => { for (const c of clients) c.end(); server.close(); },
  };
}

module.exports = { startOtpServer };
