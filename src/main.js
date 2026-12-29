'use strict';
const path = require('node:path');
const { app, BrowserWindow, Menu, Notification, dialog, ipcMain, powerSaveBlocker, safeStorage, shell } = require('electron');
const { LocalFs } = require('./local-fs');
const { Store } = require('./store');
const { Connections } = require('./connections');
const { TransferQueue } = require('./transfer');
const { Pool } = require('./pool');
const { Journal } = require('./journal');
const { SftpFs } = require('./sftp-fs');
const { AppError, assertSafeName } = require('./util');

// 화면 점검 때 실제 설정을 건드리지 않도록 저장 위치를 바꿀 수 있다
if (process.env.FILEKONG_DATA) app.setPath('userData', process.env.FILEKONG_DATA);
if (!app.requestSingleInstanceLock()) app.quit();

let win, store, conns, pool, queue;
const questions = new Map();
let questionSeq = 0;

/** 화면에 물어보고 답을 기다린다. signal이 취소되면 질문도 닫는다. */
function question(channel, data, signal) {
  return new Promise((resolve, reject) => {
    const id = ++questionSeq;
    const finish = (fn, value) => {
      if (!questions.delete(id)) return;
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => { send('question-close', id); finish(reject, signal.reason); };
    questions.set(id, (answer) => finish(resolve, answer));
    signal?.addEventListener('abort', onAbort);
    send(channel, { id, ...data });
  });
}

function askConflict({ name, dst, job, from, to, signal }) {
  notify('확인이 필요합니다', `같은 이름의 파일이 있습니다: ${name}`);
  return question('conflict', { job, name, dst, from, to }, signal);
}

function askLogin({ site, prompt, echo, instructions }) {
  notify('확인이 필요합니다', `${site.name} 로그인에 추가 인증이 필요합니다`);
  return question('login', { site: site.name, prompt, echo, instructions });
}

/** 창을 보고 있지 않을 때만 알린다. */
function notify(title, body) {
  if (!store.settings().notify || win?.isFocused()) return;
  app.dock?.bounce('informational');
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body });
  n.on('click', () => { win?.restore(); win?.focus(); });
  n.show();
}

let finished = [];
function jobFinished(job) {
  send('finish', { to: job.to, destDir: job.destDir });
  if (['done', 'failed'].includes(job.state)) finished.push(job);
  if (queue.active() || !finished.length) return;
  const failed = finished.filter((j) => j.state === 'failed');
  const what = finished.length === 1 ? finished[0].label : `작업 ${finished.length}개`;
  notify(failed.length ? '전송 실패' : '전송 완료', failed.length && finished.length > 1 ? `${what} 중 ${failed.length}개 실패` : what);
  finished = [];
}

/** 전송하는 동안에는 컴퓨터가 저절로 잠들지 않게 한다. 화면은 꺼져도 된다. */
let blocker = null;
function updateAwake() {
  const want = store.settings().awake && queue.active();
  if (want && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
  else if (!want && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
}

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

let queueTimer = null;
function queueChanged() {
  queueTimer ||= setTimeout(() => { queueTimer = null; send('queue', queue.snapshot()); updateAwake(); }, 150);
}

const api = {
  sites: () => store.list(),
  siteStatus: () => Object.fromEntries(store.list().map((s) => [s.id, { connected: conns.isOpen(s.id), busy: behind(s.id).some((id) => queue.uses(id)) }])),
  async saveSite(input, secret, remember) {
    const typed = secret ? String(secret) : null;
    const old = store.site(input.id);
    const next = store.normalize(input);
    const reconnect = old && (typed || ['host', 'port', 'username', 'auth', 'keyPath', 'via'].some((k) => old[k] !== next[k]));
    if (reconnect) assertIdle(old.id);
    if (old && !remember && !typed && store.secret(old.id)) conns.secrets.set(old.id, store.secret(old.id)); // 앱을 끌 때까지는 계속 쓴다
    // 비워 두고 저장하면 기존 비밀번호를 유지하고, 기억하기를 끄면 저장된 것을 지운다
    const id = store.put(input, remember ? (typed ?? undefined) : null);
    if (typed) conns.secrets.set(id, typed);
    if (reconnect) await closeSite(id);
    return id;
  },
  async testSite(input, secret) {
    const client = await conns.connect({ ...store.normalize(input), id: input.id }, secret ? String(secret) : undefined);
    try { return await (await SftpFs.fromClient(client)).home(); } finally { client.end(); }
  },
  async deleteSite(id) {
    assertIdle(id);
    const user = store.list().find((s) => s.via === id);
    if (user) throw new AppError('BUSY', `'${user.name}' 서버가 이 서버를 거쳐 접속합니다. 그 설정을 먼저 바꾸세요`);
    if (queue.needs(id)) throw new AppError('BUSY', '이 서버를 쓰는 멈춘 전송이 있습니다. 전송 목록에서 취소하거나 지운 뒤에 삭제하세요');
    await closeSite(id);
    conns.secrets.delete(id);
    store.remove(id);
  },
  settings: () => store.settings(),
  setSettings(value) {
    store.setSettings(value);
    updateAwake();
    pool.schedule();
    queue.pump();
  },
  setSecret(id, secret) { conns.secrets.set(id, String(secret)); },
  trustHost({ host, port, via }, fingerprint) { store.trustHost({ host: String(host), port: Number(port), via: via ? String(via) : '' }, String(fingerprint)); },
  async disconnect(id) {
    assertIdle(id);
    await closeSite(id);
  },
  async pickKey() {
    const r = await dialog.showOpenDialog(win, {
      title: '개인 키 파일 선택', defaultPath: path.join(app.getPath('home'), '.ssh'), properties: ['openFile', 'showHiddenFiles'],
    });
    return r.canceled ? null : r.filePaths[0];
  },

  async list(loc, dir) {
    const fs = await conns.get(loc);
    const real = dir ? (fs.isLocal ? fs.path.resolve(dir) : await fs.realpath(dir)) : await fs.home();
    const entries = await fs.list(real);
    return { path: real, parent: fs.path.dirname(real), entries };
  },
  async mkdir(loc, dir, name) {
    const fs = await conns.get(loc);
    await fs.mkdir(fs.path.join(dir, assertSafeName(name, fs.path)));
  },
  async rename(loc, dir, from, to) {
    const fs = await conns.get(loc);
    assertSafeName(to, fs.path);
    const src = fs.path.join(dir, from);
    const dst = fs.path.join(dir, to);
    const caseOnly = from.normalize('NFC').toLowerCase() === to.normalize('NFC').toLowerCase();
    if (!caseOnly && await fs.stat(dst).then(() => true, () => false)) throw new AppError('EXISTS', '같은 이름이 이미 있습니다');
    await fs.rename(src, dst);
  },
  async remove(loc, dir, names) {
    const fs = await conns.get(loc);
    for (const name of names) await fs.remove(fs.path.join(dir, assertSafeName(name, fs.path)));
  },
  open: (dir, name) => shell.openPath(path.join(dir, assertSafeName(name, path))),

  async transfer({ from, fromDir, names, to, toDir }) {
    const src = await conns.get(from);
    const items = names.map((name) => src.path.join(fromDir, assertSafeName(name, src.path)));
    queue.add({ from, to, items, destDir: toDir, label: label(names) });
  },
  dropFiles(paths, to, toDir) {
    queue.add({ from: 'local', to, items: paths, destDir: toDir, label: label(paths.map((p) => path.basename(p))) });
  },
  queue: () => queue.snapshot(),
  cancel: (id) => queue.cancel(id),
  pause: (id) => queue.pause(id),
  pauseAll: () => queue.pauseAll(),
  resume: (id) => queue.resume(id),
  /** 이어서 보내기 전에 접속되는지 확인한다. 비밀번호가 필요하면 화면에서 물어본다 */
  async ensure(loc) { await conns.get(loc); },
  clearQueue: () => queue.clear(),
  answerConflict(id, { action, all, always }) {
    if (always) store.setSettings({ conflict: action });
    questions.get(id)?.({ action, all: all || always });
  },
  answerLogin(id, text) { questions.get(id)?.(text === null ? null : String(text)); },
};

/** 이 서버와, 이 서버를 거쳐야 닿는 서버들 */
const behind = (id) => store.list().map((s) => s.id).filter((s) => conns.chain(s).some((c) => c.id === id));

function assertIdle(id) {
  if (behind(id).some((s) => queue.uses(s))) throw new AppError('BUSY', '이 서버로 전송 중입니다. 전송이 끝나거나 취소한 뒤에 다시 하세요');
}
async function closeSite(id) {
  pool.close(id);
  await conns.close(id);
}

const label = (names) => (names.length > 1 ? `${names[0]} 외 ${names.length - 1}개` : names[0]);

const LOCAL_ERRORS = { ENOENT: '파일이나 폴더가 없습니다', EACCES: '권한이 없습니다', EPERM: '권한이 없습니다', EEXIST: '같은 이름이 이미 있습니다', ENOSPC: '저장 공간이 부족합니다', ENOTDIR: '폴더가 아닙니다' };

ipcMain.handle('api', async (event, method, args) => {
  if (event.senderFrame !== win?.webContents.mainFrame || !Object.hasOwn(api, method)) throw new Error('허용되지 않은 호출');
  try {
    return { ok: true, value: await api[method](...args) };
  } catch (e) {
    const message = e instanceof AppError ? e.message : LOCAL_ERRORS[e.code] || e.message;
    return { ok: false, error: { code: e.code, message, extra: e.extra } };
  }
});

function createWindow() {
  win = new BrowserWindow({
    width: 1240, height: 800, minWidth: 860, minHeight: 520, title: 'FileKong',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, 'ui/index.html'));
  win.on('close', (e) => {
    if (closing === 'ready') return;
    e.preventDefault();
    if (closing) return;
    if (queue.active()) {
      const choice = dialog.showMessageBoxSync(win, {
        type: 'question', message: '전송을 멈추고 종료할까요?', detail: '전송 목록은 남습니다. 다음에 켜서 계속을 누르면 이어서 보냅니다.',
        buttons: ['계속 전송', '멈추고 종료'], defaultId: 1, cancelId: 0,
      });
      if (choice === 0) return;
    }
    closing = 'saving';
    queue.shutdown().finally(() => { closing = 'ready'; app.quit(); });
  });
}
let closing = null;

app.whenReady().then(() => {
  store = new Store(path.join(app.getPath('userData'), 'sites.json'), {
    available: () => safeStorage.isEncryptionAvailable(),
    encrypt: (s) => safeStorage.encryptString(s).toString('base64'),
    decrypt: (s) => safeStorage.decryptString(Buffer.from(s, 'base64')),
  });
  conns = new Connections({ local: new LocalFs({ trash: (p) => shell.trashItem(p) }), store, ask: askLogin });
  pool = new Pool({ conns, size: () => store.settings().parallel });
  queue = new TransferQueue({ getFs: (id) => conns.get(id), askConflict, pool, settings: () => store.settings(), journal: new Journal(path.join(app.getPath('userData'), 'transfers')) });
  queue.on('change', queueChanged);
  queue.on('finish', jobFinished);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'FileKong',
      submenu: [
        { role: 'about' }, { type: 'separator' },
        { label: '설정…', accelerator: 'CmdOrCtrl+,', click: () => send('open-settings') }, { type: 'separator' },
        ...(process.platform === 'darwin' ? [{ role: 'hide' }, { role: 'hideOthers' }, { type: 'separator' }] : []),
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' }, { role: 'windowMenu' },
  ]));
  createWindow();
});
app.on('second-instance', () => { win?.restore(); win?.focus(); });
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { pool?.shutdown(); conns?.closeAll(); });
