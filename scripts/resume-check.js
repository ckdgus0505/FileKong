'use strict';
// 앱에서 전송 중에 종료하고 다시 켜서 이어 보낸다. 앱은 한 번에 하나만 띄운다. playwright-core가 필요하다.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require(process.env.PLAYWRIGHT || 'playwright-core');
const { startSshd } = require('../test/sshd');

(async () => {
  const shots = process.argv[2];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filekong-resume-')));
  const servers = [];
  let app, page;
  const errors = [];
  const launch = async () => {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    if (!fs.existsSync(path.join(root, 'data/sites.json'))) fs.writeFileSync(path.join(root, 'data/sites.json'), '{"settings":{"notify":false}}');
    app = await _electron.launch({
      ...(process.env.APP ? { executablePath: process.env.APP, args: [] } : { executablePath: require('electron'), args: [path.join(__dirname, '..')] }),
      env: { ...process.env, FILEKONG_DATA: path.join(root, 'data') },
    });
    page = await app.firstWindow();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.waitForSelector('#left tbody tr');
  };
  try {
    const A = await startSshd(root, 'A');
    servers.push(A);
    const B = await startSshd(root, 'B');
    servers.push(B);
    const data = crypto.randomBytes(1000e6);
    fs.writeFileSync(path.join(A.files, '영상.mov'), data);
    await launch();
    for (const [pane, s] of [['#left', A], ['#right', B]]) {
      await page.selectOption(`${pane} .loc`, '+');
      for (const [k, v] of Object.entries({ name: `서버 ${s.site.name}`, host: s.site.host, port: String(s.site.port), username: s.site.username })) await page.fill(`#site-form [name=${k}]`, v);
      await page.selectOption('[name=auth]', 'key');
      await page.fill('[name=keyPath]', s.site.keyPath);
      await page.click('#site-save');
      await page.click('#ask .primary');
      await page.waitForFunction((p) => document.querySelector(`${p} .message`).hidden && document.querySelector(`${p} .disconnect`).hidden === false, pane);
      await page.fill(`${pane} .path`, s.files);
      await page.press(`${pane} .path`, 'Enter');
      await page.waitForFunction(([p, d]) => document.querySelector(`${p} .path`).value === d && document.querySelector(`${p} .message`).hidden, [pane, s.files]);
    }
    // 일시정지 → 계속
    await page.click('#left tr[data-name="영상.mov"]');
    await page.click('#to-right');
    await page.waitForSelector('.file-row');
    await page.click('.job button:has-text("일시정지")');
    await page.waitForSelector('.job.paused');
    await page.screenshot({ path: path.join(shots, '8-paused.png') });
    await page.click('.job button:has-text("계속")');
    await page.waitForSelector('.job.running');
    // 전송 중에 종료. 운영체제 확인 창에는 '멈추고 종료'로 답한다
    await app.evaluate(({ dialog }) => { dialog.showMessageBoxSync = () => 1; });
    await app.close();
    assert.equal(fs.existsSync(path.join(B.files, '영상.mov')), false);
    assert.equal(fs.readdirSync(B.files).length, 1, '보내다 만 파일이 남아 있어야 한다');

    await launch();
    await page.waitForSelector('.job.paused');
    const text = await page.innerText('.job.paused .status');
    console.log('다시 켠 뒤:', text);
    assert.doesNotMatch(text, / 0 B /);
    await page.screenshot({ path: path.join(shots, '9-restored.png') });
    await page.click('#resume-all');
    await page.waitForSelector('.job.done', { timeout: 20000 });
    assert.ok(fs.readFileSync(path.join(B.files, '영상.mov')).equals(data));
    assert.deepEqual(fs.readdirSync(B.files), ['영상.mov']);
    await page.click('#queue-clear');
    await page.waitForSelector('#jobs .empty');
    assert.deepEqual(fs.readdirSync(path.join(root, 'data/transfers')), []);
    assert.deepEqual(errors, []);
    console.log('이어받기 점검 통과');
  } catch (e) {
    console.error('전송 목록:', await page?.innerText('#jobs').catch(() => ''));
    await page?.screenshot({ path: path.join(shots, 'fail.png') }).catch(() => {});
    throw e;
  } finally {
    await app?.close().catch(() => {});
    for (const s of servers) s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
