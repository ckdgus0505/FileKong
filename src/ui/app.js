'use strict';
const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

async function call(method, ...args) {
  const r = await window.filekong.call(method, ...args);
  if (r.ok) return r.value;
  throw Object.assign(new Error(r.error.message), { code: r.error.code, extra: r.error.extra });
}

const fmtSize = (n) => {
  if (n < 1024) return `${n} B`;
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < 3);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${['KB', 'MB', 'GB', 'TB'][i]}`;
};
const fmtDate = (sec) => {
  const d = new Date(sec * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

let sites = [];
const nameOf = (id) => (id === 'local' ? '내 컴퓨터' : sites.find((s) => s.id === id)?.name || '삭제된 서버');

// ── 질문 창 ──
// 질문은 줄을 세워 하나씩 띄운다. buttons: [{label, value, cls}], 취소하면 null
let askChain = Promise.resolve();
const ask = (options) => inTurn(() => showAsk(options));
function inTurn(show) {
  const result = askChain.then(show);
  askChain = result.catch(() => {});
  return result;
}
function showAsk({ title, text = '', input, inputType = 'text', all = false, buttons, onOpen }) {
  const dlg = $('#ask');
  const value = $('.value', dlg);
  const allBox = $('.all', dlg);
  $('h2', dlg).textContent = title;
  $('.text', dlg).textContent = text;
  $('.text', dlg).hidden = !text;
  value.hidden = input === undefined;
  value.type = inputType;
  value.value = input ?? '';
  allBox.checked = false;
  allBox.parentElement.hidden = !all;
  return new Promise((resolve) => {
    // close 이벤트는 늦게 온다. 그 전에 다음 질문을 띄우면 다음 질문이 닫히므로 이벤트를 받은 뒤에 끝낸다
    let picked = null;
    const finish = (v) => { picked = v; dlg.close(); };
    dlg.onclose = () => {
      dlg.onclose = null;
      const answer = picked === null ? null : { value: picked, input: value.value, all: allBox.checked };
      value.value = '';
      resolve(answer);
    };
    $('footer', dlg).replaceChildren(...buttons.map((b) => el('button', {
      type: b.value === null || !b.primary ? 'button' : 'submit', textContent: b.label, className: b.cls || (b.primary ? 'primary' : ''), onclick: (e) => { e.preventDefault(); finish(b.value); },
    })));
    dlg.showModal();
    if (input !== undefined) value.select();
    onOpen?.(() => finish(null));
  });
}
const CANCEL = { label: '취소', value: null };
const alertError = (e) => ask({ title: '작업하지 못했습니다', text: e.message, buttons: [{ label: '확인', value: null }] });

// ── 이름이 겹칠 때 ──
const ACTIONS = [
  ['overwrite', '덮어쓰기'],
  ['newer', '원본이 더 새것이면 덮어쓰기'],
  ['size', '크기가 다르면 덮어쓰기'],
  ['sizeOrNewer', '크기가 다르거나 원본이 더 새것이면 덮어쓰기'],
  ['rename', '이름을 바꿔 둘 다 보관'],
  ['skip', '건너뛰기'],
];
$('#conflict-actions').append(...ACTIONS.map(([value, text]) => el('label', {}, el('input', { type: 'radio', name: 'action', value }), text)));
$('#conflict-default').append(el('option', { value: 'ask', textContent: '물어보기' }), ...ACTIONS.map(([value, textContent]) => el('option', { value, textContent })));
let lastAction = 'overwrite';

/** {action, all, always}. 전송을 취소하면 'cancel', Esc로 닫으면 null */
function showConflict({ dst, from, to }, onOpen) {
  const dlg = $('#conflict');
  $('.text', dlg).textContent = dst;
  for (const [cls, a, b] of [['.from', from, to], ['.to', to, from]]) {
    const [size, date] = dlg.querySelectorAll(`${cls} td`);
    size.textContent = `${fmtSize(a.size)} (${a.size.toLocaleString()})`;
    size.className = a.size > b.size ? 'mark' : '';
    date.textContent = fmtDate(a.mtime);
    date.className = a.mtime > b.mtime ? 'mark' : '';
  }
  $(`[name=action][value=${lastAction}]`, dlg).checked = true;
  $('#conflict-scope').value = 'one';
  return new Promise((resolve) => {
    let answer = null;
    $('#conflict-ok').onclick = (e) => {
      e.preventDefault();
      lastAction = $('[name=action]:checked', dlg).value;
      const scope = $('#conflict-scope').value;
      answer = { action: lastAction, all: scope === 'all', always: scope === 'always' };
      dlg.close();
    };
    $('#conflict-cancel').onclick = () => { answer = 'cancel'; dlg.close(); };
    dlg.onclose = () => { dlg.onclose = null; resolve(answer); }; // ask()와 같은 이유로 close 이벤트를 기다린다
    dlg.showModal();
    onOpen(() => dlg.close());
  });
}

// ── 설정 창 ──
const settings = {
  dlg: $('#settings'),
  form: $('#site-form'),
  current: null, // 편집 중인 서버. 새 서버면 null
  dirty: false,
  resolve: null, // 패널에서 열었을 때 저장한 서버 id를 돌려준다

  /** 패널에서 열면 저장하자마자 닫고 서버 id를 돌려준다. 그냥 닫으면 null */
  open({ tab = 'servers', site = sites[0] || null, forPane = false } = {}) {
    if (this.dlg.open) return Promise.resolve(null);
    this.forPane = forPane;
    $('#site-save').textContent = forPane ? '저장하고 연결' : '저장';
    this.show(tab);
    this.edit(site);
    this.loadTransfer();
    this.dlg.showModal();
    return new Promise((r) => { this.resolve = r; });
  },
  finish(value) {
    this.dlg.close();
    this.form.reset();
    this.resolve?.(value);
    this.resolve = null;
  },
  async tryClose() { if (await this.canLeave()) this.finish(null); },
  async canLeave() {
    if (!this.dirty) return true;
    const r = await ask({ title: '저장하지 않은 서버 정보가 있습니다', buttons: [{ label: '계속 편집', value: null }, { label: '저장 안 함', value: true, cls: 'danger' }] });
    if (r) this.dirty = false;
    return !!r;
  },
  show(tab) {
    for (const b of this.dlg.querySelectorAll('[data-tab]')) b.ariaCurrent = String(b.dataset.tab === tab);
    for (const t of this.dlg.querySelectorAll('.tab')) t.hidden = t.id !== `tab-${tab}`;
  },

  edit(site, values = site) {
    const f = this.form;
    this.current = site;
    f.elements.via.replaceChildren(el('option', { value: '', textContent: '없음 (바로 접속)' }),
      ...sites.filter((s) => s.id !== site?.id).map((s) => el('option', { value: s.id, textContent: `${s.name}을(를) 거쳐서` })));
    f.reset();
    if (values) for (const k of ['name', 'host', 'port', 'username', 'auth', 'keyPath', 'via']) f.elements[k].value = values[k] ?? '';
    f.elements.remember.checked = !!site?.hasSecret;
    f.elements.secret.placeholder = site?.hasSecret ? '저장됨 (바꿀 때만 입력)' : '';
    this.dirty = site !== values;
    this.result('');
    this.sync();
    this.renderList();
  },
  sync() {
    const auth = this.form.elements.auth.value;
    $('.for-key', this.form).hidden = auth !== 'key';
    for (const n of this.form.querySelectorAll('.for-secret')) n.hidden = auth === 'agent';
    $('.for-otp', this.form).hidden = auth !== 'interactive';
    $('#secret-label').textContent = { key: '키 암호 (없으면 비워 두기)', interactive: '비밀번호 (비워 두면 접속할 때 물어봄)' }[auth] || '비밀번호';
  },
  result(text, error = false) {
    $('#site-result').textContent = text;
    $('#site-result').className = error ? 'error' : '';
  },
  async renderList() {
    const status = await call('siteStatus');
    const items = sites.map((s) => {
      const st = status[s.id] || {};
      const b = el('button', { type: 'button', ariaCurrent: String(s.id === this.current?.id), onclick: async () => { if (await this.canLeave()) this.edit(s); } },
        el('div', { textContent: s.name }), el('small', { textContent: `${s.username}@${s.host}:${s.port}` }));
      if (s.via) b.append(el('small', { textContent: `${nameOf(s.via)} 경유` }));
      if (st.busy || st.connected) b.append(el('small', { className: 'on', textContent: st.busy ? '전송 중' : '연결됨' }));
      return b;
    });
    if (!this.current) items.push(el('button', { type: 'button', ariaCurrent: 'true' }, el('div', { textContent: '새 서버' }), el('small', { textContent: '저장 전' })));
    $('#site-list').replaceChildren(...items);
    $('#site-copy').disabled = $('#site-delete').disabled = !this.current;
  },
  values() {
    const e = this.form.elements;
    return {
      site: { id: this.current?.id, name: e.name.value, host: e.host.value, port: e.port.value, username: e.username.value, auth: e.auth.value, keyPath: e.keyPath.value, via: e.via.value },
      secret: e.auth.value === 'agent' ? '' : e.secret.value,
      remember: e.auth.value !== 'agent' && e.remember.checked,
    };
  },
  async save() {
    const { site, secret, remember } = this.values();
    try {
      const id = await call('saveSite', site, secret, remember);
      this.dirty = false;
      await loadSites();
      if (this.forPane) return this.finish(id);
      this.edit(sites.find((s) => s.id === id));
      this.result('저장했습니다');
    } catch (e) { this.result(e.message, true); }
  },
  async test() {
    if (!this.form.reportValidity()) return;
    const { site, secret } = this.values();
    const button = $('#site-test');
    button.disabled = true;
    this.result('접속하는 중…');
    try {
      for (;;) {
        try {
          this.result(`연결되었습니다. 시작 폴더: ${await call('testSite', site, secret)}`);
          break;
        } catch (e) {
          const other = e.extra?.siteId && e.extra.siteId !== site.id; // 경유 서버 쪽 문제
          if (!await (other ? resolveLogin(e.extra.siteId, e) : confirmHost(e))) throw e;
        }
      }
    } catch (e) { this.result(e.message, true); }
    button.disabled = false;
  },
  async remove() {
    const site = this.current;
    const yes = await ask({ title: `'${site.name}' 서버를 목록에서 삭제할까요?`, text: '서버에 있는 파일은 지워지지 않습니다.', buttons: [CANCEL, { label: '삭제', value: true, cls: 'danger' }] });
    if (!yes) return;
    try {
      await call('deleteSite', site.id);
      await loadSites();
      this.edit(sites[0] || null);
    } catch (e) { this.result(e.message, true); }
  },

  async loadTransfer() {
    const s = await call('settings');
    $('#parallel').value = s.parallel;
    $('#parallel-value').textContent = s.parallel;
    for (const k of ['split', 'verify', 'awake', 'notify']) $(`#${k}`).checked = s[k];
    $('#conflict-default').value = s.conflict;
  },
  saveTransfer() {
    const on = Object.fromEntries(['split', 'verify', 'awake', 'notify'].map((k) => [k, $(`#${k}`).checked]));
    call('setSettings', { parallel: $('#parallel').value, conflict: $('#conflict-default').value, ...on }).catch(alertError);
  },
};
$('#open-settings').onclick = () => settings.open();
window.filekong.on('open-settings', () => { if (!$('#ask').open) settings.open(); });
$('#settings-close').onclick = () => settings.tryClose();
// Esc 한 번에 설정 창의 확인 질문까지 닫히지 않도록 키 입력에서 직접 처리한다
settings.dlg.onkeydown = (e) => { if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); settings.tryClose(); } };
settings.dlg.oncancel = (e) => { if (e.target === settings.dlg) { e.preventDefault(); settings.tryClose(); } };
for (const b of settings.dlg.querySelectorAll('[data-tab]')) b.onclick = () => settings.show(b.dataset.tab);
settings.form.oninput = () => { settings.dirty = true; settings.sync(); };
settings.form.onsubmit = (e) => { e.preventDefault(); settings.save(); };
$('#site-test').onclick = () => settings.test();
$('#site-add').onclick = async () => { if (await settings.canLeave()) { settings.edit(null); settings.form.elements.name.focus(); } };
$('#site-copy').onclick = async () => {
  const from = settings.current;
  if (await settings.canLeave()) settings.edit(null, { ...from, name: `${from.name} 복사본` });
};
$('#site-delete').onclick = () => settings.remove();
$('#pick-key').onclick = async () => {
  const p = await call('pickKey');
  if (p) { settings.form.elements.keyPath.value = p; settings.dirty = true; }
};
$('#parallel').oninput = (e) => { $('#parallel-value').textContent = e.target.value; };
for (const id of ['parallel', 'split', 'verify', 'awake', 'notify', 'conflict-default']) $(`#${id}`).onchange = () => settings.saveTransfer();

/** 서버 지문 오류면 사용자에게 확인받고, 믿기로 했으면 true */
async function confirmHost(e) {
  if (e.code !== 'HOST_UNKNOWN' && e.code !== 'HOST_CHANGED') return false;
  const { host, port, via, fingerprint, known } = e.extra;
  const changed = e.code === 'HOST_CHANGED';
  const r = await ask({
    title: changed ? '서버 지문이 바뀌었습니다' : '처음 접속하는 서버입니다',
    text: changed
      ? `${host}:${port}\n\n서버를 다시 설치했다면 정상입니다. 그런 적이 없다면 다른 컴퓨터가 서버인 척하는 것일 수 있으니 연결하지 마세요.\n\n이전: ${known}\n현재: ${fingerprint}`
      : `${host}:${port}\n${fingerprint}\n\n이 지문이 서버의 것이 맞으면 연결하세요. 다음부터는 지문이 바뀐 경우에만 알려 드립니다.`,
    buttons: changed
      ? [{ label: '새 지문 믿고 연결', value: true, cls: 'danger' }, { label: '연결 안 함', value: null }]
      : [CANCEL, { label: '연결', value: true, primary: true }],
  });
  if (!r) return false;
  await call('trustHost', { host, port, via }, fingerprint);
  return true;
}

/** 접속 오류가 비밀번호나 서버 지문 문제면 물어본다. 다시 시도할 수 있으면 true */
async function resolveLogin(loc, e) {
  loc = e.extra?.siteId || loc; // 경유 서버에서 막혔으면 그 서버의 비밀번호를 묻는다
  if (e.code === 'NEED_SECRET' || e.code === 'AUTH') {
    const site = sites.find((s) => s.id === loc);
    if (!site || site.auth !== 'password') return false;
    const r = await ask({
      title: `${site.name} 비밀번호`, text: e.code === 'AUTH' ? e.message : `${site.username}@${site.host}`, input: '', inputType: 'password',
      buttons: [CANCEL, { label: '연결', value: true, primary: true }],
    });
    if (!r) return false;
    await call('setSecret', loc, r.input);
    return true;
  }
  return confirmHost(e);
}

async function loadSites() {
  sites = await call('sites');
  for (const p of panes) p.renderLocations();
}

// ── 파일 패널 ──
class Pane {
  constructor(root) {
    this.root = root;
    root.append($('#pane-template').content.cloneNode(true));
    this.loc = 'local';
    this.dir = null;
    this.parent = null;
    this.entries = [];
    this.selected = new Set();
    this.anchor = null;
    this.sort = { key: 'name', dir: 1 };
    this.seq = 0;
    this.ready = false;
    const q = (s) => $(s, root);
    this.list = q('.list');
    q('.loc').onchange = (e) => this.chooseLocation(e.target.value);
    q('.edit').onclick = () => this.edit();
    q('.disconnect').onclick = () => this.disconnect();
    q('.up').onclick = () => this.go(this.parent);
    q('.refresh').onclick = () => this.go(this.dir);
    q('.path').onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) this.go(e.target.value.trim() || null); };
    q('.mkdir').onclick = () => this.mkdir();
    q('.rename').onclick = () => this.rename();
    q('.remove').onclick = () => this.remove();
    for (const th of root.querySelectorAll('th')) {
      th.onclick = () => {
        const { key } = th.dataset;
        this.sort = { key, dir: this.sort.key === key ? -this.sort.dir : 1 };
        this.render();
      };
    }
    const body = q('tbody');
    body.onclick = (e) => { const row = e.target.closest('tr'); if (row) this.click(row.dataset.name, e); };
    body.ondblclick = (e) => { const row = e.target.closest('tr'); if (row) this.openEntry(row.dataset.name); };
    this.list.onkeydown = (e) => this.key(e);
    this.setupDrag(body);
  }

  get other() { return panes.find((p) => p !== this); }

  renderLocations() {
    const sel = $('.loc', this.root);
    sel.replaceChildren(
      el('option', { value: 'local', textContent: '내 컴퓨터' }),
      ...sites.map((s) => el('option', { value: s.id, textContent: `${s.name}  (${s.username}@${s.host})` })),
      el('option', { value: '+', textContent: '+ 새 서버 추가…' }),
    );
    if (this.loc !== 'local' && !sites.some((s) => s.id === this.loc)) { this.loc = 'local'; this.go(null); }
    sel.value = this.loc;
    this.updateButtons();
  }

  async chooseLocation(value) {
    if (value === '+') {
      $('.loc', this.root).value = this.loc;
      const id = await settings.open({ site: null, forPane: true });
      if (!id) return;
      value = id;
    }
    this.loc = value;
    $('.loc', this.root).value = value;
    this.dir = null;
    await this.go(null);
  }

  async edit() {
    const id = await settings.open({ site: sites.find((s) => s.id === this.loc), forPane: true });
    if (id) this.loc === id ? this.go(this.dir) : this.chooseLocation(id);
  }

  async disconnect() {
    const id = this.loc;
    try { await call('disconnect', id); } catch (e) { return alertError(e); }
    for (const p of panes) if (p.loc === id) { p.loc = 'local'; p.renderLocations(); p.go(null); }
  }

  /** 폴더를 연다. 비밀번호나 서버 지문이 필요하면 물어보고 다시 시도한다. */
  async go(dir) {
    const seq = ++this.seq;
    const { loc } = this;
    const same = dir !== null && dir === this.dir;
    this.ready = false;
    this.message(same ? null : loc === 'local' ? '여는 중…' : `${nameOf(loc)}에 접속하는 중…`);
    this.updateButtons();
    for (;;) {
      try {
        const r = await call('list', loc, dir);
        if (seq !== this.seq) return;
        const keep = same ? this.selected : new Set();
        Object.assign(this, { dir: r.path, parent: r.parent, entries: r.entries, ready: true });
        this.selected = new Set(r.entries.map((e) => e.name).filter((n) => keep.has(n)));
        this.message(null);
        $('.path', this.root).value = r.path;
        this.render();
        if (!same) this.list.scrollTop = 0;
        return;
      } catch (e) {
        if (seq !== this.seq) return;
        if (await resolveLogin(loc, e)) continue;
        if (seq !== this.seq) return;
        this.entries = [];
        this.selected.clear();
        this.render();
        const back = this.dir && dir !== this.dir;
        this.message(e.message, back ? '이전 폴더로' : '다시 시도', () => this.go(back ? this.dir : dir));
        return;
      }
    }
  }

  message(text, button, action) {
    const box = $('.message', this.root);
    box.hidden = !text;
    $('p', box).textContent = text || '';
    $('button', box).hidden = !button;
    $('button', box).textContent = button || '';
    $('button', box).onclick = action;
  }

  sorted() {
    const { key, dir } = this.sort;
    return [...this.entries].sort((a, b) => (b.isDir - a.isDir)
      || dir * (key === 'name' ? 0 : a[key] - b[key])
      || (key === 'name' ? dir : 1) * a.name.localeCompare(b.name, 'ko', { numeric: true }));
  }

  render() {
    this.rows = this.sorted();
    $('tbody', this.root).replaceChildren(...this.rows.map((e) => {
      const tr = el('tr', { className: e.isDir ? 'dir' : 'file', draggable: true },
        el('td', { textContent: e.name, title: e.name }),
        el('td', { textContent: e.isDir ? '' : fmtSize(e.size) }),
        el('td', { textContent: fmtDate(e.mtime) }));
      tr.dataset.name = e.name;
      return tr;
    }));
    for (const th of this.root.querySelectorAll('th')) {
      const on = th.dataset.key === this.sort.key;
      th.ariaSort = on ? (this.sort.dir > 0 ? 'ascending' : 'descending') : 'none';
    }
    this.renderSelection();
  }

  renderSelection() {
    for (const tr of this.root.querySelectorAll('tbody tr')) tr.classList.toggle('selected', this.selected.has(tr.dataset.name));
    const picked = this.entries.filter((e) => this.selected.has(e.name));
    const bytes = picked.reduce((n, e) => n + (e.isDir ? 0 : e.size), 0);
    $('.count', this.root).textContent = picked.length
      ? `${picked.length}개 선택${bytes ? ` · ${fmtSize(bytes)}` : ''}` : `${this.entries.length}개 항목`;
    this.updateButtons();
  }

  updateButtons() {
    const n = this.selected.size;
    const set = (s, on) => { $(s, this.root).disabled = !on; };
    set('.up', this.ready && this.parent !== this.dir);
    set('.mkdir', this.ready);
    set('.rename', this.ready && n === 1);
    set('.remove', this.ready && n > 0);
    for (const s of ['.edit', '.disconnect']) $(s, this.root).hidden = this.loc === 'local';
    updateArrows();
  }

  click(name, e) {
    if (e.shiftKey && this.anchor) {
      const names = this.rows.map((r) => r.name);
      const [a, b] = [names.indexOf(this.anchor), names.indexOf(name)].sort((x, y) => x - y);
      this.selected = new Set(names.slice(Math.max(a, 0), b + 1));
    } else if (e.metaKey || e.ctrlKey) {
      if (!this.selected.delete(name)) this.selected.add(name);
      this.anchor = name;
    } else {
      this.selected = new Set([name]);
      this.anchor = name;
    }
    this.renderSelection();
  }

  openEntry(name) {
    if (!this.ready) return;
    const entry = this.entries.find((e) => e.name === name);
    if (entry.isDir) this.go(this.dir.replace(/[/\\]$/, '') + (this.dir.includes('\\') ? '\\' : '/') + name);
    else if (this.loc === 'local') call('open', this.dir, name).catch(alertError);
    else this.send([name]);
  }

  key(e) {
    if (e.isComposing) return;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (mod && e.key === 'ArrowUp') { if (this.ready) this.go(this.parent); } else if (this.rows?.length) {
        const i = this.rows.findIndex((r) => r.name === this.anchor);
        const next = this.rows[Math.min(this.rows.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))];
        this.click(next.name, {});
        $('tr.selected', this.list)?.scrollIntoView({ block: 'nearest' });
      }
    } else if (e.key === 'Enter' && this.selected.size === 1) this.openEntry([...this.selected][0]);
    else if (e.key === 'a' && mod) { this.selected = new Set(this.entries.map((x) => x.name)); this.renderSelection(); }
    else if (e.key === 'F2') this.rename();
    else if (e.key === 'Delete' || (e.key === 'Backspace' && mod)) this.remove();
    else if (e.key === 'Backspace') { if (this.ready) this.go(this.parent); }
    else return;
    e.preventDefault();
  }

  async change(fn) {
    const { loc, dir } = this;
    try { await fn(loc, dir); } catch (e) { await alertError(e); }
    refresh(loc, dir);
  }

  async mkdir() {
    const r = await ask({ title: '새 폴더', input: '새 폴더', buttons: [CANCEL, { label: '만들기', value: true, primary: true }] });
    if (r?.input.trim()) this.change((loc, dir) => call('mkdir', loc, dir, r.input.trim()));
  }

  async rename() {
    if (this.selected.size !== 1 || !this.ready) return;
    const [name] = this.selected;
    const r = await ask({ title: '이름 변경', input: name, buttons: [CANCEL, { label: '변경', value: true, primary: true }] });
    const next = r?.input.trim();
    if (next && next !== name) this.change((loc, dir) => call('rename', loc, dir, name, next));
  }

  async remove() {
    if (!this.selected.size || !this.ready) return;
    const names = [...this.selected];
    const { loc, dir } = this;
    const local = loc === 'local';
    const what = names.length === 1 ? `'${names[0]}'` : `${names.length}개 항목`;
    const r = await ask({
      title: local ? `${what}을(를) 휴지통으로 옮길까요?` : `${nameOf(loc)}에서 ${what}을(를) 삭제할까요?`,
      text: local ? '' : `${dir}\n폴더는 안에 있는 파일까지 삭제되며, 되돌릴 수 없습니다.`,
      buttons: [CANCEL, { label: local ? '휴지통으로 이동' : '영구 삭제', value: true, cls: 'danger' }],
    });
    if (!r) return;
    try { await call('remove', loc, dir, names); } catch (e) { await alertError(e); }
    refresh(loc, dir);
  }

  send(names = [...this.selected]) {
    const to = this.other;
    if (!names.length || !this.ready || !to.ready) return;
    call('transfer', { from: this.loc, fromDir: this.dir, names, to: to.loc, toDir: to.dir }).catch(alertError);
  }

  setupDrag(body) {
    body.ondragstart = (e) => {
      const { name } = e.target.closest('tr').dataset;
      if (!this.selected.has(name)) this.click(name, {});
      dragging = this;
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('text/plain', name);
    };
    body.ondragend = () => { dragging = null; };
    const accepts = (e) => this.ready && (dragging ? dragging !== this : e.dataTransfer.types.includes('Files'));
    this.root.ondragover = (e) => {
      if (!accepts(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      this.root.classList.add('drop');
    };
    this.root.ondragleave = (e) => { if (!this.root.contains(e.relatedTarget)) this.root.classList.remove('drop'); };
    this.root.ondrop = (e) => {
      this.root.classList.remove('drop');
      if (!accepts(e)) return;
      e.preventDefault();
      if (dragging) dragging.send();
      else {
        const paths = [...e.dataTransfer.files].map((f) => window.filekong.pathOf(f)).filter(Boolean);
        if (paths.length) call('dropFiles', paths, this.loc, this.dir).catch(alertError);
      }
      dragging = null;
    };
  }
}

let dragging = null;
const panes = [];
function refresh(loc, dir) {
  for (const p of panes) if (p.ready && p.loc === loc && p.dir === dir) p.go(dir);
}
function updateArrows() {
  if (panes.length < 2) return;
  const [l, r] = panes;
  $('#to-right').disabled = !(l.ready && r.ready && l.selected.size);
  $('#to-left').disabled = !(l.ready && r.ready && r.selected.size);
}

// ── 전송 목록 ──
const speeds = new Map(); // jobId → {time, bytes, rate}
function rateOf(job) {
  const now = performance.now();
  const s = speeds.get(job.id);
  if (!s || job.bytesDone < s.bytes) { speeds.set(job.id, { time: now, bytes: job.bytesDone, rate: 0 }); return 0; }
  const dt = (now - s.time) / 1000;
  if (dt > 0.5) {
    const rate = (job.bytesDone - s.bytes) / dt;
    speeds.set(job.id, { time: now, bytes: job.bytesDone, rate: s.rate ? s.rate * 0.6 + rate * 0.4 : rate });
  }
  return speeds.get(job.id).rate;
}

function statusText(j) {
  const skipped = j.skipped ? ` · ${j.skipped}개 건너뜀` : '';
  switch (j.state) {
    case 'queued': return '대기 중';
    case 'scanning': return '파일 목록 읽는 중…';
    case 'running': {
      const rate = rateOf(j);
      return `${j.filesDone}/${j.files}개 · ${fmtSize(j.bytesDone)} / ${fmtSize(j.bytes)}${rate ? ` · ${fmtSize(rate)}/s` : ''}`;
    }
    case 'done': return `완료 · ${j.filesDone - j.skipped}개 · ${fmtSize(j.bytes)}${skipped}`;
    case 'canceled': return '취소됨';
    case 'stopping': return '멈추는 중…';
    case 'paused': return j.files ? `일시정지 · ${j.filesDone}/${j.files}개 · ${fmtSize(j.bytesDone)} / ${fmtSize(j.bytes)}` : '일시정지';
    default: return j.error ? `실패${j.partial ? ' · 이어받을 수 있음' : ''}` : `${j.errorCount}개 실패 · ${j.filesDone}개 완료`;
  }
}

/** 필요한 서버에 먼저 접속해 보고(비밀번호는 여기서 묻는다) 이어서 보낸다. */
async function resume(jobs) {
  const ok = new Map([['local', true]]);
  for (const j of jobs) {
    for (const loc of [j.from, j.to]) {
      while (!ok.has(loc)) {
        try {
          await call('ensure', loc);
          ok.set(loc, true);
        } catch (e) {
          if (await resolveLogin(loc, e)) continue;
          ok.set(loc, false);
          if (!['NEED_SECRET', 'HOST_UNKNOWN', 'HOST_CHANGED', 'LOGIN_CANCELED'].includes(e.code)) await alertError(new Error(`${nameOf(loc)}: ${e.message}`));
        }
      }
    }
    if (ok.get(j.from) && ok.get(j.to)) await call('resume', j.id);
  }
}

let latest = [];
const openDetails = new Set();
async function cancelJob(j) {
  // 받아 둔 것이 있는 멈춘 작업은 실수로 지우지 않게 한 번 묻는다
  if (j.partial && !await ask({ title: `'${j.label}' 전송을 취소할까요?`, text: '이어받으려고 남겨 둔 부분이 지워집니다. 이미 다 보낸 파일은 그대로 남습니다.', buttons: [{ label: '돌아가기', value: null }, { label: '전송 취소', value: true, cls: 'danger' }] })) return;
  call('cancel', j.id);
}

function renderQueue(jobs) {
  latest = jobs;
  const count = (...states) => jobs.filter((j) => states.includes(j.state)).length;
  const active = count('queued', 'scanning', 'running', 'stopping');
  const paused = count('paused');
  $('#queue-summary').textContent = [active && `${active}개 진행 중`, paused && `${paused}개 일시정지`].filter(Boolean).join(' · ');
  $('#queue-clear').disabled = !count('done', 'canceled', 'failed');
  $('#pause-all').disabled = !count('queued', 'scanning', 'running');
  $('#resume-all').disabled = !paused;
  if (!jobs.length) {
    $('#jobs').replaceChildren(el('div', { className: 'empty', textContent: '파일을 선택해 화살표를 누르거나 반대쪽으로 끌어다 놓으세요.' }));
    return;
  }
  $('#jobs').replaceChildren(...[...jobs].reverse().map((j) => {
    const row = el('div', { className: `job ${j.state}` });
    const buttons = el('div', { className: 'buttons' });
    const add = (textContent, onclick) => buttons.append(el('button', { textContent, onclick }));
    if (['queued', 'scanning', 'running'].includes(j.state)) add('일시정지', () => call('pause', j.id));
    if (j.state === 'paused') add('계속', () => resume([j]));
    if (['failed', 'canceled'].includes(j.state)) add('다시 시도', () => resume([j]));
    if (['queued', 'scanning', 'running', 'paused'].includes(j.state) || j.partial) add('취소', () => cancelJob(j));
    row.append(
      el('div', { title: j.label }, j.label, el('br'), el('small', { textContent: `${nameOf(j.from)} → ${nameOf(j.to)}  ${j.destDir}` })),
      el('progress', { max: 1, value: j.state === 'done' ? 1 : j.bytes ? j.bytesDone / j.bytes : 0 }),
      el('div', { className: 'status', textContent: statusText(j), title: statusText(j) }),
      buttons,
    );
    if (j.active.length) {
      row.append(el('div', { className: 'files' }, ...j.active.map((a) => el('div', { className: 'file-row' },
        el('span', { textContent: a.name, title: a.name }),
        el('progress', { max: 1, value: a.size ? a.sent / a.size : 0 }),
        el('span', { textContent: `${fmtSize(a.sent)} / ${fmtSize(a.size)}${a.verifying ? ' · 내용 검증 중' : a.threads > 1 ? ` · 스레드 ${a.threads}개` : ''}` })))));
    }
    const lines = j.error ? [j.error] : j.errors.map((e) => `${e.path}: ${e.message}`);
    if (lines.length) {
      if (j.errorCount > j.errors.length) lines.push(`외 ${j.errorCount - j.errors.length}개`);
      const d = el('details', { open: openDetails.has(j.id) }, el('summary', { textContent: '실패한 이유' }), ...lines.map((t) => el('div', { textContent: t })));
      d.ontoggle = () => (d.open ? openDetails.add(j.id) : openDetails.delete(j.id));
      row.append(d);
    }
    return row;
  }));
}

const questions = new Map(); // 열려 있거나 줄 서 있는 질문 → 닫는 함수
/** 질문을 띄우고 답을 돌려보낸다. 그 사이 전송이 취소되면 답하지 않고 닫는다. */
async function answer(id, method, show, toAnswer) {
  questions.set(id, null);
  const r = await inTurn(() => (questions.has(id) ? show((close) => { if (questions.has(id)) questions.set(id, close); else close(); }) : null));
  if (questions.delete(id)) toAnswer(r, (v) => call(method, id, v));
}
window.filekong.on('queue', renderQueue);
window.filekong.on('finish', ({ to, destDir }) => refresh(to, destDir));
window.filekong.on('question-close', (id) => { const close = questions.get(id); questions.delete(id); close?.(); });
window.filekong.on('conflict', (q) => answer(q.id, 'answerConflict', (onOpen) => showConflict(q, onOpen),
  // Esc는 실수로 누르기 쉬우므로 취소하지 않고 멈추기만 한다. 계속하면 다시 묻는다
  (r, reply) => (r === 'cancel' ? call('cancel', q.job) : r ? reply(r) : call('pause', q.job))));
window.filekong.on('login', (q) => answer(q.id, 'answerLogin', (onOpen) => showAsk({
  title: `${q.site} 로그인`, text: [q.instructions, q.prompt].filter(Boolean).join('\n'), input: '', inputType: q.echo ? 'text' : 'password',
  buttons: [CANCEL, { label: '확인', value: true, primary: true }], onOpen,
}), (r, reply) => reply(r ? r.input : null)));

$('#to-right').onclick = () => panes[0].send();
$('#to-left').onclick = () => panes[1].send();
$('#pause-all').onclick = () => call('pauseAll');
$('#resume-all').onclick = () => resume(latest.filter((j) => j.state === 'paused'));
$('#queue-clear').onclick = () => call('clearQueue');
// 패널 밖에 떨어뜨린 파일을 브라우저가 열지 않게 한다
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

panes.push(new Pane($('#left')), new Pane($('#right')));
loadSites().then(() => { call('queue').then(renderQueue); for (const p of panes) p.go(null); });
