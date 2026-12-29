'use strict';
// 겹침 질문이 연달아 떠도 하나도 빠뜨리지 않는지 확인한다 (로컬 → 로컬, 서버 불필요)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require(process.env.PLAYWRIGHT || 'playwright-core');

(async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filekong-ask-')));
  const [a, b] = ['a', 'b'].map((d) => path.join(root, d));
  for (const d of [a, b]) { fs.mkdirSync(d); for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(d, `${i}.txt`), d); }
  let app;
  try {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    if (!fs.existsSync(path.join(root, 'data/sites.json'))) fs.writeFileSync(path.join(root, 'data/sites.json'), '{"settings":{"notify":false}}');
    app = await _electron.launch({
      ...(process.env.APP ? { executablePath: process.env.APP, args: [] } : { executablePath: require('electron'), args: [path.join(__dirname, '..')] }),
      env: { ...process.env, FILEKONG_DATA: path.join(root, 'data') },
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(8000);
    for (const [pane, d] of [['#left', a], ['#right', b]]) {
      await page.waitForSelector(`${pane} tbody tr`);
      await page.fill(`${pane} .path`, d);
      await page.press(`${pane} .path`, 'Enter');
      await page.waitForSelector(`${pane} tr[data-name="5.txt"]`);
    }
    await page.click('#left tbody tr >> nth=0');
    await page.click('#left tbody tr >> nth=5', { modifiers: ['Shift'] });
    await page.click('#to-right');
    // 뜨는 대로 바로 누른다
    await page.evaluate(() => new Promise((resolve) => {
      const t = setInterval(() => {
        if (document.querySelector('.job.done')) { clearInterval(t); resolve(); }
        if (document.querySelector('#conflict').open) { document.querySelector('#conflict [value=rename]').checked = true; document.querySelector('#conflict-ok').click(); }
      }, 1);
    }));
    const kept = fs.readdirSync(b).filter((f) => f.includes('(1)')).length;
    console.log(`둘 다 보관 6번 중 ${kept}번 반영`);
    if (kept !== 6) process.exitCode = 1;
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
