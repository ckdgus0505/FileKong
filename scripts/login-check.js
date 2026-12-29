'use strict';
// 앱에서 경유 서버 + OTP 로그인, 겹침 규칙, 체크섬, 잠자기 방지, 알림을 확인한다. playwright-core가 필요하다.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require(process.env.PLAYWRIGHT || 'playwright-core');
const { startSshd } = require('../test/sshd');
const { startOtpServer } = require('../test/otp-server');

(async () => {
  const shots = process.argv[2];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filekong-login-')));
  const stop = [];
  let app, page;
  try {
    const C = await startSshd(root, 'C');
    stop.push(C);
    const otp = await startOtpServer({ password: 'test-pw', codes: ['123456', '654321'] });
    stop.push(otp);
    const [src, dst] = ['src', 'dst'].map((d) => path.join(root, d));
    for (const d of [src, dst]) fs.mkdirSync(d);
    const data = crypto.randomBytes(300e6);
    fs.writeFileSync(path.join(src, '영상.mov'), data);
    for (const f of ['같음.txt', '바뀜.txt']) fs.writeFileSync(path.join(src, f), 'new!');
    fs.writeFileSync(path.join(dst, '같음.txt'), 'old!');
    fs.writeFileSync(path.join(dst, '바뀜.txt'), 'old');
    for (const d of [src, dst]) for (const f of ['같음.txt', '바뀜.txt']) fs.utimesSync(path.join(d, f), 1.7e9, 1.7e9);

    app = await _electron.launch({
      ...(process.env.APP ? { executablePath: process.env.APP, args: [] } : { executablePath: require('electron'), args: [path.join(__dirname, '..')] }),
      env: { ...process.env, FILEKONG_DATA: path.join(root, 'data') },
    });
    page = await app.firstWindow();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // 실제 알림을 띄우는 대신 내용을 기록하고, 창을 보고 있지 않은 것으로 친다
    await app.evaluate(({ Notification, BrowserWindow }) => {
      global.shown = [];
      Notification.prototype.show = function show() { global.shown.push(`${this.title}: ${this.body}`); };
      BrowserWindow.getAllWindows()[0].isFocused = () => false;
    });
    const shot = (n) => page.screenshot({ path: path.join(shots, `${n}.png`) });
    const goto = async (pane, dir) => {
      await page.fill(`${pane} .path`, dir);
      await page.press(`${pane} .path`, 'Enter');
      await page.waitForFunction(([p, d]) => document.querySelector(`${p} .path`).value === d && document.querySelector(`${p} .message`).hidden && document.querySelector(`${p} .list tbody tr`), [pane, dir]);
    };
    await page.waitForSelector('#left tbody tr');
    await goto('#left', src);

    // 경유 서버 C 등록
    await page.click('#open-settings');
    const fill = async (v) => { for (const [k, x] of Object.entries(v)) await (['auth', 'via'].includes(k) ? page.selectOption(`#site-form [name=${k}]`, x) : page.fill(`#site-form [name=${k}]`, x)); };
    await fill({ name: '경유 C', host: C.site.host, port: String(C.site.port), username: C.site.username, auth: 'key', keyPath: C.site.keyPath });
    await page.click('#site-save');
    await page.waitForSelector('#site-list button:has-text("경유 C")');
    await page.click('[data-tab=transfer]');
    for (const id of ['verify']) await page.check(`#${id}`);
    await shot('10-transfer-settings');
    await page.click('#settings-close');

    // C를 거치는 OTP 서버 A: C 지문 → A 지문 → 코드
    await page.selectOption('#right .loc', '+');
    await fill({ name: '서버 A', host: otp.site.host, port: String(otp.site.port), username: 'otp', auth: 'interactive', secret: 'test-pw', via: { label: '경유 C을(를) 거쳐서' } });
    await shot('11-otp-site');
    await page.click('#site-save');
    await page.click('#ask .primary');
    await page.waitForSelector(`#ask[open] .text:has-text(":${otp.site.port}")`);
    await page.click('#ask .primary');
    await page.waitForSelector('#ask[open]:has-text("Verification code")');
    await shot('12-otp');
    await page.fill('#ask .value', '123456');
    await page.press('#ask .value', 'Enter');
    await goto('#right', dst);

    // 크기가 다르거나 새것일 때만 덮어쓰기, 체크섬, 잠자기 방지
    await page.click('#left tbody tr >> nth=0');
    await page.click('#left tbody tr >> nth=2', { modifiers: ['Shift'] });
    await page.click('#to-right');
    await page.waitForSelector('#conflict[open]');
    await page.keyboard.press('Escape'); // 취소가 아니라 일시정지
    await page.waitForSelector('.job.paused');
    await page.click('.job button:has-text("계속")');
    await page.waitForSelector('#conflict[open]');
    await page.check('#conflict [value=sizeOrNewer]');
    await page.selectOption('#conflict-scope', 'always');
    await shot('13-conflict');
    assert.equal(await app.evaluate(({ powerSaveBlocker }) => powerSaveBlocker.isStarted(1)), true, '전송 중 잠자기 방지');
    await page.click('#conflict-ok');
    await page.waitForSelector('.job.done', { timeout: 25000 });
    await shot('14-done');
    assert.equal(fs.readFileSync(path.join(dst, '같음.txt'), 'utf8'), 'old!');
    assert.equal(fs.readFileSync(path.join(dst, '바뀜.txt'), 'utf8'), 'new!');
    assert.ok(fs.readFileSync(path.join(dst, '영상.mov')).equals(data));
    assert.equal(otp.logins(), 1, '코드는 한 번만 묻는다');
    await page.waitForTimeout(400);
    assert.equal(await app.evaluate(({ powerSaveBlocker }) => powerSaveBlocker.isStarted(1)), false, '끝나면 해제');
    const shown = await app.evaluate(() => global.shown);
    console.log('알림:', shown.join(' / '));
    assert.ok(shown.some((t) => t.startsWith('전송 완료')) && shown.some((t) => t.includes('추가 인증')));

    // 다시 보내면 묻지 않고 모두 건너뛴다. 사용 중인 경유 서버는 지울 수 없다
    await page.click('#to-right');
    await page.waitForSelector('.job:has-text("3개 건너뜀")');
    await page.click('#open-settings');
    await page.click('#site-list button:has-text("경유 C") >> nth=0');
    await page.click('#site-delete');
    await page.click('#ask .danger');
    await page.waitForSelector('#site-result.error:has-text("거쳐 접속합니다")');
    assert.deepEqual(errors, []);
    console.log('로그인·겹침 점검 통과');
  } catch (e) {
    await page?.screenshot({ path: path.join(shots, 'fail.png') }).catch(() => {});
    throw e;
  } finally {
    await app?.close().catch(() => {});
    for (const s of stop) s.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
