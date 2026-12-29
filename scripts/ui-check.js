'use strict';
// 실제 앱을 띄워 서버 등록부터 전송까지 눌러 본다. playwright-core가 필요하다.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { _electron } = require(process.env.PLAYWRIGHT || 'playwright-core');
const { startSshd } = require('../test/sshd');

(async () => {
  const shots = process.argv[2];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filekong-ui-')));
  const A = await startSshd(root, 'A');
  const B = await startSshd(root, 'B');
  fs.mkdirSync(path.join(A.files, '사진'));
  fs.writeFileSync(path.join(A.files, '사진/1.jpg'), Buffer.alloc(3e6, 1));
  fs.writeFileSync(path.join(A.files, '보고서.pdf'), Buffer.alloc(5e5, 2));
  fs.writeFileSync(path.join(A.files, '<img src=x>.txt'), 'x');
  fs.writeFileSync(path.join(B.files, '보고서.pdf'), 'old');
  fs.mkdirSync(path.join(A.files, '큰파일'));
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(A.files, '큰파일', `영상${n}.mov`), Buffer.alloc(300e6, n));
  let app, page;
  try {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    if (!fs.existsSync(path.join(root, 'data/sites.json'))) fs.writeFileSync(path.join(root, 'data/sites.json'), '{"settings":{"notify":false}}');
    app = await _electron.launch({
    ...(process.env.APP ? { executablePath: process.env.APP, args: [] } : { executablePath: require('electron'), args: [path.join(__dirname, '..')] }),
    env: { ...process.env, FILEKONG_DATA: path.join(root, 'data') },
  });
    page = await app.firstWindow();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    const shot = (n) => page.screenshot({ path: path.join(shots, `${n}.png`) });
    const add = async (pane, name, s, dir) => {
      await page.selectOption(`${pane} .loc`, '+');
      await page.fill('[name=name]', name);
      await page.fill('[name=host]', s.site.host);
      await page.fill('[name=port]', String(s.site.port));
      await page.fill('[name=username]', s.site.username);
      await page.selectOption('[name=auth]', 'key');
      await page.fill('[name=keyPath]', s.site.keyPath);
      if (name === '서버 A') await shot('1-site');
      await page.click('#site-save');
      await page.waitForSelector('#ask[open]');
      if (name === '서버 A') await shot('2-fingerprint');
      await page.click('#ask .primary');
      await page.waitForFunction((p) => document.querySelector(`${p} .path`).value && document.querySelector(`${p} .message`).hidden, pane);
      await page.fill(`${pane} .path`, dir);
      await page.press(`${pane} .path`, 'Enter');
      await page.waitForSelector(`${pane} tr[data-name="보고서.pdf"]`);
    };
    await page.waitForSelector('#left tbody tr');
    await add('#left', '서버 A', A, A.files);
    await add('#right', '서버 B', B, B.files);
    await page.click('#left tr[data-name="사진"]');
    await page.click('#left tbody tr >> nth=3', { modifiers: ['Shift'] });
    await page.click('#to-right');
    await page.waitForSelector('#conflict[open]');
    await shot('3-conflict');
    await page.check('#conflict [value=rename]');
    await page.click('#conflict-ok');
    await page.waitForSelector('.job.done');
    await page.waitForSelector('#right tr[data-name="보고서 (1).pdf"]');
    await shot('4-done');
    assert.equal(fs.statSync(path.join(B.files, '사진/1.jpg')).size, 3e6);
    assert.equal(fs.readFileSync(path.join(B.files, '보고서.pdf'), 'utf8'), 'old');
    // 끌어다 놓기: B → A
    await page.dragAndDrop('#right tr[data-name="보고서 (1).pdf"]', '#left .list');
    await page.waitForSelector('#left tr[data-name="보고서 (1).pdf"]');
    // 서버에서 삭제
    await page.click('#left tr[data-name="보고서 (1).pdf"]');
    await page.click('#left .remove');
    await page.click('#ask .danger');
    await page.waitForSelector('#left tr[data-name="보고서 (1).pdf"]', { state: 'detached' });
    assert.equal(fs.existsSync(path.join(A.files, '보고서 (1).pdf')), false);
    // 없는 폴더로 갔다가 돌아오기
    await page.fill('#left .path', '/no/such');
    await page.press('#left .path', 'Enter');
    await page.click('#left .message button');
    await page.waitForSelector('#left tr[data-name="보고서.pdf"]');
    // 설정: 동시 전송 수, 연결 테스트, 복제, 삭제
    await page.click('#open-settings');
    await page.click('[data-tab=transfer]');
    await page.waitForFunction(() => document.querySelector('#parallel').value === '4');
    await page.fill('#parallel', '6');
    await page.dispatchEvent('#parallel', 'change');
    await shot('5-transfer-settings');
    await page.click('[data-tab=servers]');
    await page.click('#site-list button:has-text("서버 B")');
    await page.click('#site-test');
    await page.waitForSelector('#site-result:has-text("연결되었습니다")');
    await shot('6-servers');
    await page.click('#site-copy');
    await page.click('#site-save');
    await page.waitForSelector('#site-list button:has-text("서버 B 복사본")');
    await page.click('#site-delete');
    await page.click('#ask .danger');
    await page.waitForSelector('#site-list button:has-text("복사본")', { state: 'detached' });
    await page.fill('[name=name]', '바꾸다 만 이름');
    await page.keyboard.press('Escape');
    await page.click('#ask .danger');
    await page.waitForSelector('#settings', { state: 'hidden' });
    // 동시 전송, 전송 중에는 연결을 끊지 못한다
    await page.click('#left tr[data-name="큰파일"]');
    // 금방 지나갈 수 있으므로 화면에 동시에 나온 최대 파일 수를 기록한다
    await page.evaluate(() => {
      window.mostRows = 0;
      new MutationObserver(() => { window.mostRows = Math.max(window.mostRows, document.querySelectorAll('.file-row').length); }).observe(document.querySelector('#jobs'), { childList: true, subtree: true });
    });
    await page.click('#to-right');
    // 앞에서 이미 보낸 폴더이므로 반드시 물어봐야 한다. 한 번 답하면 나머지는 묻지 않는다
    await page.waitForSelector('#conflict[open]');
    await page.check('#conflict [value=overwrite]');
    await page.selectOption('#conflict-scope', 'all');
    await page.click('#conflict-ok');
    await page.waitForSelector('.file-row');
    await shot('7-parallel');
    await page.click('#right .disconnect');
    await page.waitForSelector('#ask[open]:has-text("전송 중입니다")');
    await page.click('#ask button:has-text("확인")');
    await page.waitForFunction(() => document.querySelectorAll('.job.done').length === 3, null, { timeout: 40000 });
    const rows = await page.evaluate(() => window.mostRows);
    assert.ok(rows >= 2, `동시에 보인 파일 ${rows}개`);
    console.log(`동시에 보인 파일 ${rows}개`);
    for (const n of [1, 2, 3]) assert.ok(fs.readFileSync(path.join(B.files, '큰파일', `영상${n}.mov`)).equals(Buffer.alloc(300e6, n)));
    assert.deepEqual(errors, []);
    console.log('화면 점검 통과');
  } catch (e) {
    console.error('전송 목록:', await page?.innerText('#jobs').catch(() => ''));
    await page?.screenshot({ path: path.join(shots, 'fail.png') }).catch(() => {});
    throw e;
  } finally {
    await app?.close();
    A.stop();
    B.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
