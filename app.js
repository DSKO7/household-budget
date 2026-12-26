/* 画面 */
(function () {
  'use strict';
  const C = window.HBCore, FS = window.HBStore;
  const $ = (s, r) => (r || document).querySelector(s);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const yen = C.yen;
  const NAV = [['inbox', '取り込み'], ['review', '確認・修正'], ['month', 'まとめ'], ['compare', '月の比較'], ['manual', '手入力・くり返し'], ['dict', '分類・予算・辞書']];

  const S = {
    phase: 'boot', // boot | welcome | resume | ready | error
    error: null, offline: false, mode: 'edit', handle: null,
    ledger: C.newLedger(), dict: C.newDictionary(), info: { files: [], inbox: [], trouble: [] },
    view: 'review', week: '', receipt: '', month: C.localDate(new Date()).slice(0, 7), openCategory: '', span: 6, sum: '', openWeek: '', folded: {},
    form: null, dictQuery: '', save: 'idle', saveError: '', cacheAt: '', reader: { state: 'idle' }, logMonth: C.localDate(new Date()).slice(0, 7)
  };
  const canEdit = () => S.phase === 'ready' && S.mode === 'edit' && !S.offline;
  const dis = () => (canEdit() ? '' : ' disabled');

  /* ===== 接続 ===== */
  async function boot() {
    if (!window.showDirectoryPicker) { S.phase = 'error'; S.error = { code: 'browser', message: 'このブラウザでは使えません' }; return render(); }
    try {
      S.mode = (await FS.local.get('mode')) || 'edit';
      S.handle = (await FS.local.get('folder')) || null;
    } catch (e) { /* 控えが読めなくても、選び直せば使える */ }
    if (!S.handle) { S.phase = 'welcome'; return render(); }
    if (await FS.allowed(S.handle, wantMode(), false).catch(() => false)) return connect();
    S.phase = 'resume'; render();
  }
  const wantMode = () => (S.mode === 'edit' ? 'readwrite' : 'read');

  async function connect() {
    S.phase = 'boot'; render();
    try {
      await FS.open(S.handle, S.mode === 'edit');
      Object.assign(S, await FS.load());
      S.offline = false; S.phase = 'ready'; S.save = 'idle'; dirty = false; clearPhotos(); hideToast();
      pickWeek(false); watchReader();
    } catch (e) {
      const cache = e.code === 'offline' || e.name === 'NotFoundError' || e.name === 'NotReadableError' ? await FS.local.get('cache').catch(() => null) : null;
      if (cache) {
        S.ledger = cache.ledger; S.dict = cache.dict; S.info = cache.info || S.info; S.cacheAt = cache.at;
        S.offline = true; S.phase = 'ready'; pickWeek(false);
      } else { S.phase = 'error'; S.error = e; console.error(e); }
    }
    render();
  }
  async function chooseFolder() {
    let h;
    try { h = await window.showDirectoryPicker({ id: 'household-budget', mode: wantMode() }); }
    catch (e) { if (e.name === 'AbortError') return; S.phase = 'error'; S.error = e; return render(); }
    S.handle = h;
    await FS.local.set('folder', h).catch(() => {}); await FS.local.set('mode', S.mode).catch(() => {});
    // 別のフォルダに切り替えたときに、前のフォルダの控えと比べないようにする
    await FS.local.del('cache').catch(() => {});
    connect();
  }
  function pickWeek(force) {
    const ws = C.weeks(S.ledger);
    if (force || !ws.some((w) => w.week === S.week)) S.week = (ws.find((w) => w.open) || ws[ws.length - 1] || {}).week || '';
    const w = ws.find((x) => x.week === S.week);
    if (!w) { S.receipt = ''; return; }
    if (!w.receipts.some((r) => r.key === S.receipt)) S.receipt = (w.receipts.find((r) => !r.confirmedAt) || w.receipts[0]).key;
  }

  /* ===== 読み取りの依頼 ===== */
  const busy = (r) => r.state === 'asked' || r.state === 'running';
  const minutesSince = (at) => (Date.now() - new Date(at || 0).getTime()) / 60000;
  const stuck = (r) => (r.state === 'asked' && minutesSince(r.at) > 5) || (r.state === 'running' && minutesSince(r.at) > 35);
  let readerTimer = 0;
  async function watchReader() {
    clearTimeout(readerTimer);
    if (S.phase !== 'ready' || S.offline) return;
    const before = S.reader;
    let now;
    try { now = await FS.readerState(); } catch (e) { now = before; /* 一時的に読めないだけなら、次の確認で分かる */ }
    if (S.phase !== 'ready' || S.offline) return;
    S.reader = now;
    if (busy(before) && !busy(now) && now.state !== 'idle') {
      if (!dirty && !saving && !$('#dlg').open && !S.form) await connect(); else { S.info.inbox = await FS.inbox().catch(() => S.info.inbox); schedule(); }
      toast(now.state === 'done' ? '読み取りが終わりました' : now.message || '読み取りが最後まで終わりませんでした');
      return;
    }
    if (busy(now)) readerTimer = setTimeout(watchReader, 10000);
    if (S.view === 'inbox' && (now.state !== before.state || stuck(now))) schedule();
  }

  /* ===== 変更と保存 ===== */
  let dirty = false, timer = 0, saving = null, undoState = null;
  function commit(fn, undoText) {
    if (!canEdit()) return;
    const before = undoText ? structuredClone({ ledger: S.ledger, dict: S.dict }) : null;
    fn();
    C.applyDictionary(S.ledger, S.dict);
    pickWeek(false);
    touched();
    if (undoText) toast(undoText, before); else hideToast();
    schedule();
  }
  function touched() { dirty = true; S.save = 'wait'; clearTimeout(timer); timer = setTimeout(flush, 700); }
  async function flush() {
    if (saving) { await saving; return dirty ? flush() : undefined; }
    if (!dirty || !canEdit()) return;
    dirty = false; S.save = 'saving'; paintStatus();
    saving = FS.save(S.ledger, S.dict, S.info).then(
      () => { S.save = dirty ? 'wait' : 'done'; S.saveError = ''; },
      (e) => { dirty = true; S.save = 'failed'; S.saveError = e; console.error(e); }
    );
    await saving; saving = null;
    if (S.save === 'failed') schedule(); else paintStatus();
  }
  window.addEventListener('beforeunload', (e) => { if (dirty || saving) { flush(); e.preventDefault(); } });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (dirty) flush(); return; }
    const old = Date.now() - new Date(S.info.loadedAt || 0).getTime() > 10 * 60000;
    if (S.phase === 'ready' && !dirty && !saving && !$('#dlg').open && (old || S.offline)) connect();
  });

  function toast(text, before) {
    undoState = before;
    $('#toast').innerHTML = `<span>${esc(text)}</span>${before ? '<button data-a="undo">元に戻す</button>' : ''}`;
    $('#toast').hidden = false; clearTimeout(toast.t); toast.t = setTimeout(hideToast, 9000);
  }
  function hideToast() { $('#toast').hidden = true; undoState = null; }

  /* ===== 描画のタイミング =====
     入力欄を直した直後にボタンを押しても押し損ねないよう、押している間と選択肢を開いている間は描き直さない */
  let pressing = false, waiting = false;
  function schedule() { waiting = true; setTimeout(tryRender, 0); }
  function tryRender() {
    if (!waiting || pressing) return;
    const a = document.activeElement;
    if (a && a.tagName === 'SELECT' && a.dataset.open === '1') return;
    waiting = false; render();
  }
  const release = () => { pressing = false; setTimeout(tryRender, 0); };
  addEventListener('pointerdown', (e) => { pressing = true; const s = e.target.closest && e.target.closest('select'); if (s) s.dataset.open = '1'; }, true);
  addEventListener('pointerup', release, true); addEventListener('pointercancel', release, true); addEventListener('blur', release);
  addEventListener('focusout', (e) => { if (e.target.dataset) delete e.target.dataset.open; setTimeout(tryRender, 0); }, true);

  function render() {
    const a = document.activeElement, key = a && a.dataset && a.dataset.k;
    const sel = key && a.tagName === 'INPUT' && a.type === 'text' ? [a.selectionStart, a.selectionEnd] : null;
    const list = $('.receipts'), top = list && list.scrollTop;
    $('#app').innerHTML = S.phase === 'ready' ? shell() : gate();
    if (key) {
      const n = $(`[data-k="${CSS.escape(key)}"]`);
      if (n) { n.focus({ preventScroll: true }); if (sel) n.setSelectionRange(sel[0], sel[1]); }
    }
    if (top && $('.receipts')) $('.receipts').scrollTop = top;
    document.title = 'Household budget';
    if (S.phase === 'ready' && S.view === 'review') loadPhotos();
  }

  /* ===== 部品 ===== */
  const logo = '<svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true"><path d="M4 13 L14 5 L24 13 V24 H4 Z" fill="none" stroke="#C2673F" stroke-width="2.2" stroke-linejoin="round"/><path d="M11 24 V17 H17 V24" fill="none" stroke="#C2673F" stroke-width="2.2"/></svg>';
  const colorOf = (name) => (C.catOf(S.ledger, C.topOf(S.ledger, name)) || { color: '#8C7B70' }).color;
  const catLabel = (name) => { const t = C.topOf(S.ledger, name); return t === name ? name : `${t} › ${name}`; };
  const catTree = () => C.tops(S.ledger).flatMap((c) => [c].concat(C.kids(S.ledger, c.name)));
  const catOptions = (names, value) => names.map((n) => `<option value="${esc(n)}"${n === value ? ' selected' : ''}>${esc(catLabel(n))}</option>`).join('');
  function categorySelect(value, attrs, extra) {
    const names = catTree().map((c) => c.name);
    if (value && !names.includes(value)) names.push(value);
    return `<select ${attrs} class="chip ${value ? '' : 'none'} ${extra || ''}" style="--c:${esc(colorOf(value))}"${dis()}>
      ${value ? '' : '<option value="">分類を選ぶ</option>'}
      ${catOptions(names, value)}
      <option value="+">＋ 新しい分類…</option></select>`;
  }
  const monthBar = (extra) => `<div class="monthbar"><button class="square" data-a="month" data-n="-1" aria-label="前の月">‹</button><span>${C.monthLabel(S.month)}</span><button class="square" data-a="month" data-n="1" aria-label="次の月">›</button>${extra || ''}</div>`;

  /* ===== 接続前の画面 ===== */
  function gate() {
    const box = (html) => `<main class="gate"><div class="card">${`<div class="brand">${logo}Household budget</div>`}${html}</div></main>`;
    const modes = `<div class="seg" role="radiogroup" aria-label="使い方">
      <button role="radio" aria-checked="${S.mode === 'edit'}" data-a="mode" data-v="edit">編集する</button>
      <button role="radio" aria-checked="${S.mode === 'view'}" data-a="mode" data-v="view">見るだけ</button></div>`;
    if (S.phase === 'boot') return box('<p>読み込んでいます…</p>');
    if (S.phase === 'welcome') return box(`<h1>家計簿のフォルダを選んでください</h1>
      <p>Mac mini の共有フォルダにある「HB_Files」を選びます。一度選べば、次からは自動で開きます。</p>${modes}
      <p class="sub">家計簿を直すのは1台だけにして、もう1台は「見るだけ」にします。</p>
      <button class="primary" data-a="choose">フォルダを選ぶ</button>`);
    if (S.phase === 'resume') return box(`<h1>フォルダを開きます</h1><p>「${esc(S.handle.name)}」を使う許可を Chrome が確認します。「毎回許可する」を選ぶと、次からこの画面は出ません。</p>
      <button class="primary" data-a="resume">開く</button> <button class="plain" data-a="choose">別のフォルダを選ぶ</button>`);
    const e = S.error || {}, help = {
      browser: 'Mac の Google Chrome で開いてください。Safari や iPhone では動きません。',
      offline: '家の Wi-Fi につながっているか、Finder で Mac mini の共有フォルダが開けるかを確認してください。',
      'wrong-folder': '「受付」「読み取り結果」「家計簿データ」などが入っている「HB_Files」フォルダを選んでください。',
      broken: '上書きを防ぐため、開くのを止めました。「家計簿データ/backup」に日ごとの控えが、同じ場所に1つ前の版（household-budget.prev.json）があります。',
      lost: '前に開いたときはありました。上書きを防ぐため、開くのを止めました。ファイルが移動していないか確認してください。控えは「家計簿データ/backup」にあります。'
    }[e.code] || '少し待ってからもう一度開いてください。';
    return box(`<h1>${esc(e.message || '開けませんでした')}</h1><p>${help}</p>${e.code === 'browser' ? '' : `<button class="primary" data-a="${S.handle ? 'resume' : 'choose'}">もう一度開く</button> <button class="plain" data-a="choose">フォルダを選び直す</button>`}`);
  }

  /* ===== 全体 ===== */
  function shell() {
    const open = C.weeks(S.ledger).filter((w) => w.open).length;
    const body = { inbox: viewInbox, review: viewReview, month: viewMonth, compare: viewCompare, manual: viewManual, dict: viewDict }[S.view]();
    return `<nav aria-label="メニュー"><div class="brand">${logo}Household budget</div>
      ${NAV.map(([id, label]) => `<button class="nav" data-a="view" data-v="${id}" data-k="nav-${id}"${S.view === id ? ' aria-current="page"' : ''}>${label}${id === 'review' && open ? `（${open}週）` : ''}</button>`).join('')}
      <div class="status" id="status">${statusHtml()}</div></nav>
      <main class="page">${banner()}${body}</main>`;
  }
  function statusHtml() {
    const last = S.info.files.map((f) => f.createdAt).filter(Boolean).sort().pop();
    const t = last ? new Date(last) : null;
    const save = { wait: '保存を待っています…', saving: '保存しています…', done: '保存しました', failed: '保存できていません' }[S.save] || '';
    return `${S.offline ? '接続していません' : `「${esc(FS.folderName())}」に接続中`}${S.mode === 'view' ? '（見るだけ）' : ''}
      ${t && !isNaN(t) ? `<br>最終読み取り: ${t.getMonth() + 1}/${t.getDate()} ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}` : ''}${save ? `<br><b role="status">${save}</b>` : ''}`;
  }
  const paintStatus = () => { const n = $('#status'); if (n) n.innerHTML = statusHtml(); };
  function banner() {
    if (S.offline) return `<div class="notice warn"><span>共有フォルダに接続できないため、前回開いたときの内容を表示しています。直すことはできません。</span><button data-a="resume">接続し直す</button></div>`;
    if (S.save !== 'failed') return '';
    const e = S.saveError;
    if (e.code === 'conflict') return `<div class="notice bad"><span>${esc(e.message)}。上書きを防ぐため保存を止めました。読み直すと、保存できていない直前の変更は消えます。</span><button data-a="reload-force">読み直す</button></div>`;
    return `<div class="notice bad"><span>保存できませんでした。家の Wi-Fi と共有フォルダの接続を確認してください。変更はこの画面に残っています。（${esc(e.message || e)}）</span><button data-a="retry">もう一度保存</button></div>`;
  }

  /* ===== 取り込み ===== */
  function readerCard(count) {
    const r = S.reader, t = r.at ? new Date(r.at) : null;
    const when = t && !isNaN(t) ? `${t.getMonth() + 1}/${t.getDate()} ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}` : '';
    const late = stuck(r);
    const ask = `<button class="primary" data-a="ask" data-k="ask"${canEdit() && count ? '' : ' disabled'}>読み取りを依頼</button>`;
    let text, sub, end = ask, cls = '';
    if (r.state === 'asked' && !late) { text = '依頼しました'; sub = '1分ほどで読み取りが始まります。この画面を閉じても大丈夫です。'; end = `<button class="plain" data-a="ask-cancel"${dis()}>取り消す</button>`; cls = ' busy'; }
    else if (r.state === 'asked') { text = 'Mac miniが依頼を受け取っていません'; sub = 'Mac miniの電源が入っていて、ログインした状態か確認してください。動き出すと自動で始まります。'; end = `<button class="plain" data-a="ask-cancel"${dis()}>取り消す</button>`; cls = ' late'; }
    else if (r.state === 'running' && !late) { text = '読み取っています…'; sub = `${when} に開始。終わると自動で表示されます。この画面を閉じても大丈夫です。`; end = ''; cls = ' busy'; }
    else if (r.state === 'running') { text = '読み取りが止まっているようです'; sub = 'もう一度依頼してください。'; cls = ' late'; }
    else {
      text = count ? `${count}枚の写真を読み取れます` : '「受付」に写真を入れると、読み取りを依頼できます';
      const last = { done: '読み取りが終わりました', partial: r.message, failed: `読み取れませんでした（${r.message}）` }[r.state];
      sub = [S.mode === 'view' ? '依頼できるのは「編集する」のMacだけです。' : count ? 'Mac miniのClaudeが読み取ります。' : '', last ? `前回 ${when}: ${last}` : ''].filter(Boolean).join(' ');
      if (r.state === 'failed' || r.state === 'partial') cls = ' late';
    }
    return `<section class="card reader${cls}" aria-live="polite"><div><b>${esc(text)}</b><small>${esc(sub)}</small></div>${end}</section>`;
  }
  function readerLog() {
    const all = S.info.runs, runs = (all || []).filter((r) => C.localDate(new Date(r.at)).startsWith(S.logMonth)).sort((a, b) => new Date(b.at) - new Date(a.at));
    const sum = (k) => runs.reduce((s, r) => s + (Number(r[k]) || 0), 0), usd = (v) => (typeof v === 'number' ? `$${v.toFixed(2)}` : '—');
    const time = (s) => (s == null ? '—' : `${s >= 60 ? `${Math.floor(s / 60)}分` : ''}${s % 60}秒`);
    const state = (r) => (r.state === 'done' ? '<span class="tag ok">完了</span>' : r.state === 'partial' ? `<span class="tag guess">${Number(r.left) || 0}枚残り</span>` : '<span class="tag bad">失敗</span>');
    const rows = runs.map((r) => {
      const d = new Date(r.at), at = `${C.dateLabel(C.localDate(d))} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
      return `<tr><td class="nw">${at}</td><td class="num">${r.photos == null ? '—' : `${Number(r.photos)}枚`}</td><td class="num">${time(r.seconds == null ? null : Number(r.seconds))}</td><td class="num">${usd(r.usd)}</td><td>${state(r)}</td></tr>`;
    }).join('');
    return `<section class="card"><div class="loghead"><h2>読み取りの記録</h2><div class="monthbar"><button class="square" data-a="log-month" data-n="-1" data-k="log-prev" aria-label="前の月の記録">‹</button><span>${C.monthLabel(S.logMonth)}</span><button class="square" data-a="log-month" data-n="1" data-k="log-next" aria-label="次の月の記録">›</button></div></div>
      ${rows ? `<div class="logsum"><span><small>読み取り</small><b>${runs.length}回</b></span><span><small>写真</small><b>${sum('photos')}枚</b></span><span><small>使用量の目安</small><b>${usd(sum('usd'))}</b></span></div>
      <div class="scroll"><table class="log"><thead><tr><th>日時</th><th class="num">写真</th><th class="num">かかった時間</th><th class="num">使用量の目安</th><th>結果</th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="hint">使用量の目安は、同じ量を従量課金で使った場合の金額です。Proプランでは請求されません。回ごとの大小を比べるために使います。</p>` : `<p class="empty">${all === null ? '記録を読み込めませんでした。' : 'この月の読み取りはありません。'}</p>`}</section>`;
  }
  function viewInbox() {
    const ws = new Map(C.weeks(S.ledger).map((w) => [w.week, w]));
    const rows = S.info.files.slice().reverse().map((f) => {
      const w = ws.get(f.week);
      const state = f.error ? `<span class="tag bad">読めません: ${esc(f.error)}</span>` : !w ? '<span class="tag">0枚</span>' : !w.open ? '<span class="tag ok">確認済み</span>' : `<span class="tag guess">未確認 ${w.open}枚</span>`;
      return `<div class="row"><span><b>${esc(C.weekLabel(f.week))}</b><small>${esc(w ? w.range : '')} · ${f.count}枚 · ${esc(f.name)}</small></span><span class="end">${state}${w ? `<button class="plain" data-a="week" data-v="${esc(f.week)}">開く</button>` : ''}</span></div>`;
    }).join('');
    const photos = (list) => list.filter((n) => /\.(heic|heif|jpe?g|png)$/i.test(n));
    const inbox = photos(S.info.inbox), trouble = photos(S.info.trouble);
    return `<header><h1>取り込み</h1><button class="second" data-a="reload"${S.offline ? ' disabled' : ''}>最新の状態にする</button></header>
      <div class="tiles">
        <div class="tile"><small>読み取り待ちの写真</small><b>${inbox.length}枚</b><small>「受付」フォルダにあります</small></div>
        <div class="tile"><small>読み取れなかった写真</small><b>${trouble.length}枚</b><small>${trouble.length ? '「要確認」フォルダにあります。撮り直すか手入力してください' : 'ありません'}</small></div>
      </div>
      ${readerCard(inbox.length)}
      <section class="card"><h2>読み取り結果</h2>${rows || '<p class="empty">まだ読み取り結果がありません。「受付」フォルダに写真を入れると、次の読み取りのあとここに届きます。</p>'}</section>
      ${readerLog()}
      <section class="card"><h2>このMacの設定</h2>
        <div class="row"><span>使い方<small>家計簿を直すのは1台だけにします</small></span><span class="seg small" role="radiogroup" aria-label="使い方">
          <button role="radio" aria-checked="${S.mode === 'edit'}" data-a="mode" data-v="edit">編集する</button><button role="radio" aria-checked="${S.mode === 'view'}" data-a="mode" data-v="view">見るだけ</button></span></div>
        <div class="row"><span>家計簿のフォルダ<small>${esc(FS.folderName() || (S.handle && S.handle.name))}</small></span><button class="plain" data-a="choose">選び直す</button></div></section>`;
  }

  /* ===== 確認・修正 ===== */
  const receiptOf = (key) => S.ledger.receipts.find((r) => r.key === key);
  function viewReview() {
    const ws = C.weeks(S.ledger), w = ws.find((x) => x.week === S.week);
    if (!w) return `<header><h1>確認・修正</h1></header><section class="card"><p class="empty">確認するレシートはありません。</p></section>`;
    const tabs = ws.filter((x) => x.open || x.week === S.week), done = ws.filter((x) => !x.open).reverse();
    const r = w.receipts.find((x) => x.key === S.receipt) || w.receipts[0];
    return `<header><h1>確認・修正</h1><div class="end">
        ${w.issues ? `<span class="pill">要確認 ${w.issues}枚</span>` : ''}
        ${w.open ? `<button class="primary" data-a="confirm-week"${dis()}>この週を確認済みにする</button>` : '<span class="tag ok big">確認済みの週</span>'}</div></header>
      <div class="tabs"><span class="tablabel">読み取り結果</span>
        ${tabs.map((x) => `<button class="tab" data-a="week" data-v="${esc(x.week)}" data-k="tab-${esc(x.week)}" aria-pressed="${x.week === S.week}">${esc(x.label)}<small>${esc(x.range)} · ${x.receipts.length}枚${x.open === x.receipts.length ? ' · 新着' : x.open ? ` · 残り${x.open}枚` : ''}</small></button>`).join('')}
        ${done.length ? `<select class="field auto" data-c="week" aria-label="確認済みの週"><option value="">確認済みの週を見る</option>${done.map((x) => `<option value="${esc(x.week)}">${esc(x.label)}（${esc(x.range)}）</option>`).join('')}</select>` : ''}</div>
      <div class="review"><section class="receipts" aria-label="レシート一覧">${w.receipts.map((x) => receiptCard(x, x === r)).join('')}</section>${receiptDetail(r)}</div>`;
  }
  function receiptCard(r, on) {
    const p = r.confirmedAt ? [] : C.problems(r, S.ledger), g = C.guesses(r);
    return `<button class="rc" data-a="receipt" data-v="${esc(r.key)}" data-k="rc-${esc(r.key)}" aria-pressed="${on}">
      <span class="line"><b>${esc(r.store || '店名不明')}</b><b>${r.total == null ? '—' : yen(r.total)}</b></span>
      <span class="line sub"><span>${C.dateLabel(r.date)}</span>${r.confirmedAt ? '<span class="okText">✓ 確認済み</span>' : ''}</span>
      ${p.length ? `<span class="mark flag">要確認: ${esc(p.join('、'))}</span>` : ''}${g ? `<span class="mark guess">推測: ${g}品の分類を確認</span>` : ''}</button>`;
  }
  function receiptDetail(r) {
    const sum = C.itemsTotal(r), diff = r.total == null ? null : sum - r.total, p = C.problems(r, S.ledger), id = esc(r.key);
    return `<section class="detail" aria-label="レシートの詳細">${photoBox(r)}
      <div class="card grow"><div class="dhead"><h2>${esc(r.store || '店名不明')}</h2>
        <span class="sub">${C.dateLabel(r.date)}${r.date.length > 10 ? ' ' + esc(r.date.slice(11, 16)) : ''} · ${r.items.length}品目 · 合計 ${r.total == null ? '不明' : yen(r.total)}
        ${diff === 0 ? '<b class="okText">一致</b>' : diff == null ? '' : `<b class="badText">品目の合計 ${yen(sum)}（差 ${yen(diff)}）</b>`}</span></div>
        ${p.length ? `<div class="mark flag wide">要確認: ${esc(p.join('、'))}</div>` : ''}${r.note ? `<p class="sub">${esc(r.note)}</p>` : ''}
        <div class="scroll"><table class="items"><thead><tr><th>品名（レシート表記）</th><th>わかりやすい名前</th><th class="num">金額（税込）</th><th>分類</th><th><span class="vh">削除</span></th></tr></thead><tbody>
        ${r.items.map((it, i) => `<tr><td class="raw">${esc(it.raw)}</td>
          <td><textarea rows="1" class="cell" data-c="item-name" data-i="${i}" data-k="n${i}" aria-label="わかりやすい名前"${dis()}>${esc(it.name)}</textarea></td>
          <td><input type="text" inputmode="numeric" class="cell num" data-c="item-amount" data-i="${i}" data-k="a${i}" value="${it.amount.toLocaleString('ja-JP')}" aria-label="金額"${dis()}></td>
          <td class="cat">${categorySelect(it.category, `data-c="item-cat" data-i="${i}" data-k="c${i}" aria-label="分類"`, !r.confirmedAt && it.basis === '推測' ? 'guessed' : '')}${!r.confirmedAt && it.basis === '推測' ? '<small class="how">推測</small>' : ''}</td>
          <td><button class="x" data-a="item-del" data-i="${i}" aria-label="${esc(it.name)}を削除"${dis()}>×</button></td></tr>`).join('')}
        </tbody></table></div>
        <div class="actions"><button class="plain" data-a="item-add"${dis()}>＋ 品目を追加</button><button class="plain" data-a="receipt-edit"${dis()}>日付・店名・合計を直す</button><button class="plain danger" data-a="receipt-del"${dis()}>レシートを削除</button>
          ${r.confirmedAt ? '' : `<button class="second" data-a="confirm-one" data-v="${id}"${dis()}>このレシートはOK</button>`}</div>
        <p class="hint">直した分類は辞書に覚え、次の読み取りから使われます。黄色の「推測」は辞書になかった品目、オレンジの「要確認」は写真と見比べてほしいレシートです。</p></div></section>`;
  }

  /* 写真 */
  const photos = new Map();
  function clearPhotos() { photos.forEach((v) => (v || []).forEach((u) => u && URL.revokeObjectURL(u))); photos.clear(); }
  function photoBox(r) {
    const urls = photos.get(r.key);
    const ok = (urls || []).filter(Boolean);
    if (ok.length) return `<div class="paper photo">${ok.map((u, i) => `<button data-a="zoom" data-v="${esc(u)}" aria-label="写真を大きく見る"><img src="${esc(u)}" alt="レシートの写真 ${i + 1}"></button>`).join('')}<small>押すと大きく表示</small></div>`;
    return `<div class="paper"><b class="c">${esc(r.store)}</b><div class="c">${esc(r.date.replace('T', ' ').replace(/-/g, '/'))}</div><hr>
      ${r.items.map((i) => `<div class="line"><span>${esc(i.raw || i.name)}</span><span>${yen(i.amount)}</span></div>`).join('')}<hr><div class="line"><b>合計</b><b>${r.total == null ? '—' : yen(r.total)}</b></div>
      <small>${urls ? '表示できる写真がないため、読み取った内容を表示しています' : '写真を読み込んでいます…'}</small></div>`;
  }
  async function loadPhotos() {
    const r = receiptOf(S.receipt);
    if (!r || photos.has(r.key) || S.offline) return;
    photos.set(r.key, null);
    const urls = await Promise.all(r.photos.map((n) => FS.photo(r.week, n).catch(() => null)));
    photos.set(r.key, urls);
    if (S.receipt === r.key && S.view === 'review') { const n = $('.paper'); if (n) n.outerHTML = photoBox(r); }
  }

  /* ===== まとめ（週・月） ===== */
  const ICON = { ok: '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="7" fill="#2F6B40"/><path d="M4 7.2l2.1 2.1L10 5.2" stroke="#fff" stroke-width="1.7" fill="none"/></svg>', ng: '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 .8L13.6 13H.4Z" fill="#5A2D91"/><path d="M7 5v3.6M7 10v1.4" stroke="#fff" stroke-width="1.5"/></svg>' };
  const left = (d, cls) => `<span class="left ${d < 0 ? 'ng' : 'ok'} ${cls || ''}">${d < 0 ? ICON.ng : ICON.ok}<em>${d < 0 ? '超過' : '残り'}</em><b>${yen(Math.abs(d))}</b></span>`;
  /* 予算の線は全部の行で同じ位置（幅の75%）。超えた分は線の右に出す */
  /* 予算があれば予算を75%の位置に、なければ予算なしの分類の最大額（top）を75%の位置に合わせる。内訳は親と同じ縮尺 */
  function budgetRow(r, last, top, wk) {
    const has = r.budget != null, over = has && r.used > r.budget, k = 75 / Math.max(1, has ? r.budget : top);
    const w = (v) => Math.max(0, Math.min(100, Math.round(v * k * 10) / 10)), n = esc(r.name), folded = S.folded[r.name];
    const sub = r.kids.length ? r.kids.concat(r.own ? [{ name: '', used: r.own }] : []) : [];
    const at = wk == null ? '' : wk, isOpen = (name) => S.openCategory === name && S.openWeek === at;
    return `<div class="q"><span class="n">${sub.length ? `<button class="fold" data-a="fold" data-v="${n}" data-k="fold${at}-${n}" aria-expanded="${!folded}" aria-label="${n}の内訳">${folded ? '▸' : '▾'}</button>` : ''}${label(r.name, r.color)}</span>
      <button class="gauge" data-a="category" data-v="${n}" data-w="${at}" data-k="cat${at}-${n}" aria-expanded="${isOpen(r.name)}" aria-label="${n} 使った金額 ${yen(r.used)}${has ? ` 予算 ${yen(r.budget)}` : ''}" data-tip="${esc(`${r.name}\n使った ${yen(r.used)}${has ? `\n予算 ${yen(r.budget)}（${Math.round(r.used / Math.max(1, r.budget) * 100)}%）` : ''}${last != null ? `\n先月 ${yen(last)}` : ''}`)}">
        <span class="us">${yen(r.used)}</span><span class="tr"><i style="width:${Math.min(75, w(r.used))}%"></i>${over ? `<i class="ov" style="width:${Math.min(25, w(r.used) - 75)}%"></i>` : ''}${has ? '<s></s>' : ''}</span>
        ${has ? `<span class="cap"><span class="bl">予算 ${yen(r.budget)}</span></span>` : ''}</button>
      ${has ? left(r.budget - r.used) : '<span class="left none">予算なし</span>'}</div>
      ${folded ? '' : sub.map((x) => { const v = x.name || r.name + '\n'; return `<button class="q kid" data-a="category" data-v="${esc(v)}" data-w="${at}" data-k="kid${at}-${n}-${esc(x.name)}" aria-expanded="${isOpen(v)}"><span class="n">${label(x.name || '内訳なし', r.color)}</span><span class="gauge"><span class="us">${yen(x.used)}</span><span class="tr thin"><i style="width:${w(x.used)}%"></i></span></span></button>`; }).join('')}`;
  }
  const label = (name, color) => `<b class="chip name" style="--c:${esc(color)}">${esc(name)}</b>`; // 「確認・修正」の分類と同じ見た目
  const rowHead = '<div class="q qh"><span>分類</span><span class="gauge"><span class="us">使った金額</span></span><span class="end">予算との差</span></div>';
  /* 押した分類の品目。親なら内訳も含める。末尾の改行は「内訳なし」の印 */
  function categoryItems(list, wk) {
    const pick = S.openCategory, exact = pick.endsWith('\n'), name = pick.trim(), L = S.ledger;
    if (!pick || S.openWeek !== wk) return '';
    const items = list.filter((e) => (exact || C.topOf(L, name) !== name ? e.category === name : C.topOf(L, e.category) === name)), withCat = !exact && C.kids(L, name).length;
    return `<div class="picked" id="catlist"><h2>${esc(exact ? name + '（内訳なし）' : catLabel(name))}の品目（${items.length}件・${yen(items.reduce((s, e) => s + e.amount, 0))}）</h2>${items.length ? `<div class="scroll"><table><thead><tr><th>日付</th><th>品目</th>${withCat ? '<th>内訳</th>' : ''}<th>店・メモ</th><th class="num">金額</th></tr></thead><tbody>
        ${items.map((e) => `<tr><td class="nw">${C.dateLabel(e.date)}</td><td>${esc(e.name)}${e.type === 'レシート' ? (e.open ? ' <span class="tag guess">未確認</span>' : '') : ` <span class="tag">${e.type === '毎月' ? '手入力・毎月' : '手入力'}</span>`}</td>${withCat ? `<td>${e.category === name ? '' : esc(e.category)}</td>` : ''}<td>${e.key ? `<button class="link" data-a="goto" data-v="${esc(e.key)}">${esc(e.where || '店名不明')}</button>` : esc(e.where)}</td><td class="num">${yen(e.amount)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">この期間の品目はありません。</p>'}</div>`;
  }
  const topUsed = (rows) => Math.max(1, ...rows.filter((r) => r.budget == null).map((r) => r.used));
  const barHint = (rows) => `分類を押すと品目の一覧が出ます。${rows.some((r) => r.budget != null) ? '縦の線が予算、紫のしま模様が超えた分です。' : ''}${rows.some((r) => r.budget == null) ? '「予算なし」の棒は、予算のない分類どうしで金額を比べる長さです。' : ''}`;
  function viewMonth() {
    const L = S.ledger;
    if (!S.sum) S.sum = C.tops(L).some((c) => c.weekly) ? 'week' : 'month';
    const weekly = S.sum === 'week', list = C.summary(L, S.month).list.filter((e) => e.kind !== '収入' && e.open);
    const seg = `<div class="seg" role="radiogroup" aria-label="まとめる期間"><button role="radio" aria-checked="${weekly}" data-a="sum" data-v="week">週</button><button role="radio" aria-checked="${!weekly}" data-a="sum" data-v="month">月</button></div>`;
    const undated = L.receipts.filter((r) => !C.monthOf(r.date)).length, openCount = new Set(list.map((e) => e.key)).size;
    return `<header><h1>まとめ</h1>${seg}${monthBar()}</header>
      ${openCount ? `<div class="notice"><span>まだ確認していないレシート${openCount}枚（${yen(list.reduce((s, e) => s + e.amount, 0))}）を仮の数字として含んでいます。</span><button data-a="view" data-v="review">確認する</button></div>` : ''}
      ${undated ? `<div class="notice warn"><span>日付が不明のレシート${undated}枚は、どの週・月にも入っていません。</span><button data-a="view" data-v="review">確認する</button></div>` : ''}
      ${weekly ? weekCards() : monthCards()}
      <div><button class="plain" data-a="view" data-v="manual">＋ 手入力を追加</button></div>`;
  }
  const budgetButton = () => (canEdit() ? '<button class="second" data-a="view" data-v="dict">予算を設定する</button>' : '');
  /* 週: 1週目から順に、すべての週を縦に並べる */
  function weekCards() {
    const today = C.localDate(new Date()), ws = C.monthWeeks(S.month).map((w) => Object.assign({ st: C.status(S.ledger, S.month, w) }, w));
    const all = ws.flatMap((w) => w.st.rows), top = topUsed(all);
    if (!all.length) return `<section class="card"><p class="empty">週で見る分類がまだありません。「分類・予算・辞書」で「週でも見る」をオンにしてください。</p>${budgetButton()}</section>`;
    return `<p class="hint">${barHint(all)}</p>${ws.map((w, i) => {
      const now = today >= w.start && today <= w.end;
      return `<section class="card week${now ? ' now' : ''}"><h2>${i + 1}週目　${C.dateLabel(w.start)}〜${C.dateLabel(w.end)}${now ? ' <span class="tag ok">今週</span>' : w.start > today ? ' <span class="tag">これから</span>' : ''}</h2>${rowHead}${w.st.rows.map((r) => budgetRow(r, null, top, String(i))).join('')}${categoryItems(w.st.list, String(i))}</section>`;
    }).join('')}`;
  }
  function monthCards() {
    const L = S.ledger, prev = C.addMonths(S.month, -1), now = C.summary(L, S.month), last = C.summary(L, prev), st = C.status(L, S.month), lastRows = C.status(L, prev).rows;
    const lastOf = (n) => { const r = lastRows.find((x) => x.name === n); return r ? r.used : 0; };
    const diff = now.expense - last.expense, top = topUsed(st.rows);
    return `<div class="tiles small"><div class="tile"><small>支出の合計</small><b>${yen(now.expense)}</b><small>${last.expense ? (diff === 0 ? '先月と同じ' : `先月より ${yen(Math.abs(diff))} ${diff > 0 ? '多い' : '少ない'}`) : '先月の記録はありません'}</small></div>
        <div class="tile"><small>収入</small><b>${yen(now.income)}</b><small>${now.income ? `支出との差 ${yen(now.income - now.expense)}` : '手入力で記録できます'}</small></div>
        <div class="tile"><small>レシート</small><b>${now.receipts}枚</b><small>${now.issues ? `要確認 ${now.issues}枚` : '要確認なし'}</small></div></div>
      <section class="card"><h2>分類別</h2>
        ${st.rows.length ? rowHead + st.rows.map((r) => budgetRow(r, lastOf(r.name), top)).join('') + `<p class="hint">${barHint(st.rows)}</p>` : '<p class="empty">分類がまだありません。</p>'}
        ${st.planned ? '' : budgetButton()}${categoryItems(st.list, '')}</section>`;
  }

  /* ===== 月の比較 ===== */
  function viewCompare() {
    const months = Array.from({ length: S.span }, (_, i) => C.addMonths(S.month, i - S.span + 1));
    const data = months.map((m) => C.summary(S.ledger, m));
    // 親の行は内訳を含む合計。その下に内訳を並べる
    const sums = data.map((d) => { const t = {}; for (const [n, v] of Object.entries(d.byCategory)) { const p = C.topOf(S.ledger, n); t[p] = (t[p] || 0) + v; } return t; });
    const known = S.ledger.categories.map((c) => c.name), extra = [...new Set(data.flatMap((d) => Object.keys(d.byCategory)))].filter((n) => !known.includes(n));
    const lines = C.tops(S.ledger).map((c) => c.name).concat(extra).flatMap((n) => [{ n, v: sums.map((t) => t[n]) }].concat(C.kids(S.ledger, n).map((k) => ({ n: k.name, kid: true, v: data.map((d) => d.byCategory[k.name]) })))).filter((x) => x.v.some(Boolean));
    const max = Math.max(1, ...data.map((d) => d.expense));
    const used = data.filter((d) => d.list.length).length || 1;
    const short = (m, i) => (i === 0 || m.endsWith('-01') ? `${m.slice(0, 4)}年` : '') + `${+m.slice(5)}月`;
    return `<header><h1>月の比較</h1></header>
      <div class="tabs"><div class="seg small" role="radiogroup" aria-label="期間">${[3, 6, 12].map((n) => `<button role="radio" aria-checked="${S.span === n}" data-a="span" data-v="${n}">${n}か月</button>`).join('')}</div>${monthBar('<span class="sub">まで</span>')}</div>
      <section class="card"><h2>支出の合計</h2><div class="chart">${data.map((d, i) => `<button class="col" data-a="open-month" data-v="${d.month}" data-tip="${esc(`${C.monthLabel(d.month)}\n支出 ${yen(d.expense)}`)}" aria-label="${C.monthLabel(d.month)} ${yen(d.expense)}">
        <span class="val">${S.span <= 6 || d.month === S.month || d.expense === max ? yen(d.expense) : ''}</span><i style="height:${Math.round(d.expense / max * 160)}px"></i><span class="lab">${short(d.month, i)}</span></button>`).join('')}</div></section>
      <section class="card"><h2>分類別</h2>${lines.length ? `<div class="scroll"><table class="matrix"><thead><tr><th>分類</th>${months.map((m, i) => `<th class="num">${short(m, i)}</th>`).join('')}<th class="num">平均</th></tr></thead><tbody>
        ${lines.map((x) => `<tr${x.kid ? ' class="sub-row"' : ''}><td class="nw">${x.kid ? '' : `<i class="dot" style="background:${esc(colorOf(x.n))}"></i>`}${esc(x.n)}</td>${x.v.map((v) => `<td class="num">${v ? yen(v) : '—'}</td>`).join('')}<td class="num">${yen(x.v.reduce((s, v) => s + (v || 0), 0) / used)}</td></tr>`).join('')}
        </tbody><tfoot><tr><td>支出の合計</td>${data.map((d) => `<td class="num">${yen(d.expense)}</td>`).join('')}<td class="num">${yen(data.reduce((s, d) => s + d.expense, 0) / used)}</td></tr>
        <tr><td>収入</td>${data.map((d) => `<td class="num">${d.income ? yen(d.income) : '—'}</td>`).join('')}<td class="num">${yen(data.reduce((s, d) => s + d.income, 0) / used)}</td></tr></tfoot></table></div><p class="hint">平均は、記録のある${used}か月で計算しています。棒を押すとその月のまとめを開きます。</p>` : '<p class="empty">この期間の記録はまだありません。</p>'}</section>`;
  }

  /* ===== 手入力・くり返し ===== */
  const blankForm = () => ({ id: '', repeat: false, kind: '支出', date: C.localDate(new Date()), day: String(new Date().getDate()), name: '', amount: '', category: '', memo: '', error: '' });
  function viewManual() {
    const f = S.form || (S.form = blankForm()), L = S.ledger;
    const once = L.manual.filter((m) => C.monthOf(m.date) === S.month).sort((a, b) => b.date.localeCompare(a.date));
    const rec = L.recurring.map((x) => C.recurringIn(x, S.month)).filter(Boolean).sort((a, b) => a.rec.day - b.rec.day);
    const past = [...new Set(L.manual.concat(L.recurring).filter((m) => m.kind === f.kind).map((m) => m.name))];
    const seg = (field, v, label) => `<button type="button" role="radio" aria-checked="${f[field] === v}" data-a="form-set" data-f="${field}" data-v="${v}"${dis()}>${label}</button>`;
    const m = +S.month.slice(5);
    return `<header><div><h1>手入力・くり返し</h1><p class="sub">レシートのない支出・収入を追加します</p></div>${monthBar()}</header>
      <div class="cols"><form class="card formcard" data-form="manual"><h2>${f.id ? '内容を直す' : '新しく追加'}</h2>
        ${f.id ? '' : `<div class="seg" role="radiogroup" aria-label="くり返し">${seg('repeat', false, '単発')}${seg('repeat', true, '毎月くり返す')}</div>`}
        <div class="seg" role="radiogroup" aria-label="種類">${seg('kind', '支出', '支出')}${seg('kind', '収入', '収入')}</div>
        ${f.repeat ? `<label>毎月の登録日<select class="field" data-f="day" data-k="f-day"${dis()}>${Array.from({ length: 31 }, (_, i) => `<option value="${i + 1}"${+f.day === i + 1 ? ' selected' : ''}>${i + 1}日</option>`).join('')}</select></label>` : `<label>日付<input class="field" type="date" data-f="date" data-k="f-date" value="${esc(f.date)}"${dis()}></label>`}
        <label>項目名（過去の入力から選べます）<input class="field" type="text" list="past" data-f="name" data-k="f-name" value="${esc(f.name)}" autocomplete="off"${dis()}></label><datalist id="past">${past.map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
        <div class="two"><label>金額<input class="field" type="text" inputmode="numeric" data-f="amount" data-k="f-amount" value="${esc(f.amount)}" placeholder="円"${dis()}></label>
        ${f.kind === '収入' ? '' : `<label>分類${categorySelect(f.category, 'data-c="form-cat" data-k="f-cat"', 'field')}</label>`}</div>
        <label>メモ<input class="field" type="text" data-f="memo" data-k="f-memo" value="${esc(f.memo)}" placeholder="一覧にも表示されます"${dis()}></label>
        ${f.error ? `<div class="mark flag wide" role="alert">${esc(f.error)}</div>` : ''}
        ${f.id ? `<div class="two"><button class="primary" data-save="over"${dis()}>上書きする</button><button type="button" class="second" data-a="form-copy"${dis()}>別の項目として追加</button></div><div class="actions"><button type="button" class="plain" data-a="form-cancel">やめる</button><button type="button" class="plain danger" data-a="form-delete"${dis()}>削除</button></div>` : `<button class="primary"${dis()}>追加する</button>${f.repeat ? `<p class="hint">${C.monthLabel(S.month)}から毎月入ります。始める月は右上の月で選べます。</p>` : ''}`}</form>
      <div class="grow stack"><section class="card"><h2>${m}月の手入力（単発）</h2>${once.map((e) => `<div class="row"><span>${esc(e.name)}<small>${C.dateLabel(e.date)} · ${esc(e.kind === '収入' ? '収入' : catLabel(e.category || C.UNSET))}${e.memo ? ' · ' + esc(e.memo) : ''}</small></span><span class="end"><span class="num">${yen(e.amount)}</span><button class="plain" data-a="form-edit" data-v="${esc(e.id)}"${dis()}>直す</button></span></div>`).join('') || '<p class="empty">この月の手入力はありません。</p>'}</section>
        <section class="card"><h2>毎月くり返す（${m}月）</h2>${rec.map((x) => `<div class="row${x.skipped ? ' off' : ''}"><span>${esc(x.rec.name)}<small>毎月${x.rec.day}日 · ${esc(x.rec.kind === '収入' ? '収入' : catLabel(x.rec.category || C.UNSET))}${x.rec.memo ? ' · ' + esc(x.rec.memo) : ''}${x.skipped ? ' · この月は止めています' : x.changed ? ' · この月だけの金額' : ''}</small></span>
          <span class="end"><span class="num">${yen(x.amount)}</span>${x.skipped ? `<button class="plain" data-a="rec-unskip" data-v="${esc(x.rec.id)}"${dis()}>戻す</button>` : `<button class="plain" data-a="rec-change" data-v="${esc(x.rec.id)}"${dis()}>金額・停止</button>`}<button class="plain" data-a="form-edit" data-v="${esc(x.rec.id)}"${dis()}>直す</button></span></div>`).join('') || '<p class="empty">家賃やサブスクなど、毎月決まった支出・収入を登録できます。</p>'}</section></div></div>`;
  }
  function submitForm(asNew) {
    const f = S.form, amount = C.parseAmount(f.amount);
    f.error = !f.name.trim() ? '項目名を入力してください' : amount == null ? '金額を数字で入力してください' : !f.repeat && !/^\d{4}-\d{2}-\d{2}$/.test(f.date) ? '日付を入力してください' : f.kind === '支出' && !f.category ? '分類を選んでください' : '';
    if (f.error) return schedule();
    const v = { kind: f.kind, name: f.name.trim(), amount, category: f.kind === '収入' ? null : f.category, memo: f.memo.trim() };
    const list = f.repeat ? S.ledger.recurring : S.ledger.manual, old = !asNew && f.id && list.find((x) => x.id === f.id);
    commit(() => {
      if (f.repeat) { v.day = +f.day; if (old) Object.assign(old, v); else list.push(Object.assign({ id: C.uid(), start: S.month, end: null, overrides: {} }, v)); }
      else { v.date = f.date; if (old) Object.assign(old, v); else list.push(Object.assign({ id: C.uid() }, v)); S.month = C.monthOf(f.date); }
      S.form = Object.assign(blankForm(), { repeat: f.repeat, kind: f.kind, date: f.date });
    }, old ? '上書きしました' : '追加しました');
  }

  /* ===== 分類と辞書 ===== */
  function viewDict() {
    const month = C.localDate(new Date()).slice(0, 7), all = S.ledger.categories;
    const row = (c, sibs) => {
      const i = all.indexOf(c), at = sibs.indexOf(c), kid = !!c.parent, b = C.budgetIn(c, month), n = esc(c.name), hasKids = C.kids(S.ledger, c.name).length;
      return `<div class="crow${kid ? ' ck' : ''}"><span class="cname"><i class="dot" style="background:${esc(colorOf(c.name))}"></i><input type="text" class="cell" data-c="cat-name" data-i="${i}" data-k="cat${i}" value="${n}" aria-label="分類名"${dis()}></span>
        ${kid ? '<span></span><span></span>' : `<input type="text" inputmode="numeric" class="field budget" data-c="cat-budget" data-i="${i}" data-k="cb${i}" value="${b == null ? '' : b.toLocaleString('ja-JP')}" placeholder="なし" aria-label="${n}の月の予算"${dis()}>
        <button class="switch" role="switch" aria-checked="${!!c.weekly}" data-a="cat-weekly" data-i="${i}" data-k="cw${i}" aria-label="${n}を週でも見る"${dis()}><i></i></button>`}
        <span class="end tight">${kid ? '' : `<button class="plain" data-a="cat-add" data-v="${n}"${dis()}>＋内訳</button>`}${hasKids ? '' : `<button class="plain" data-a="cat-parent" data-i="${i}"${dis()}>移す</button>`}
          <button class="x" data-a="cat-move" data-i="${i}" data-n="-1" aria-label="${n}を上へ"${at && canEdit() ? '' : ' disabled'}>↑</button><button class="x" data-a="cat-move" data-i="${i}" data-n="1" aria-label="${n}を下へ"${at < sibs.length - 1 && canEdit() ? '' : ' disabled'}>↓</button><button class="x" data-a="cat-del" data-i="${i}" aria-label="${n}を削除"${dis()}>×</button></span></div>`;
    };
    const top = C.tops(S.ledger);
    return `<header><h1>分類・予算・辞書</h1></header><section class="card"><h2>分類と予算</h2>
      <div class="scroll"><div class="ctable"><div class="crow chead"><span>分類</span><span>月の予算（円）</span><span>週でも見る</span><span></span></div>
      ${top.map((c) => { const ks = C.kids(S.ledger, c.name); return row(c, top) + ks.map((k) => row(k, ks)).join(''); }).join('')}</div></div>
      <button class="plain" data-a="cat-add"${dis()}>＋ 分類を追加</button>
      <p class="hint">「週でも見る」をオンにすると、月の予算を日割りして週のまとめに出します。予算を変えると${+month.slice(5)}月から新しい金額になり、前の月までは変わりません。</p></section>
      <section class="card"><h2>辞書</h2><p class="sub">レシートの品名と分類の対応表です。読み取りのときに使われます。</p>
        <input class="field" type="search" placeholder="品名でさがす" data-k="dq" data-live="dict" value="${esc(S.dictQuery)}" aria-label="品名でさがす"><div id="dictrows">${dictRows()}</div></section>`;
  }
  function dictRows() {
    const q = S.dictQuery.normalize('NFKC').toLowerCase();
    const all = Object.entries(S.dict.entries).filter(([k, e]) => !q || (k + ' ' + e.name + ' ' + catLabel(e.category)).normalize('NFKC').toLowerCase().includes(q));
    all.sort((a, b) => a[0].localeCompare(b[0], 'ja'));
    if (!all.length) return '<p class="empty">見つかりません。</p>';
    return `<div class="scroll"><table class="items"><thead><tr><th>品名（レシート表記）</th><th>わかりやすい名前</th><th>分類</th><th></th></tr></thead><tbody>${all.slice(0, 200).map(([k, e]) => `<tr><td class="raw">${esc(k)}</td>
      <td><textarea rows="1" class="cell" data-c="dict-name" data-v="${esc(k)}" data-k="dn-${esc(k)}" aria-label="わかりやすい名前"${dis()}>${esc(e.name)}</textarea></td><td class="cat">${categorySelect(e.category, `data-c="dict-cat" data-v="${esc(k)}" data-k="dc-${esc(k)}" aria-label="分類"`, C.isGuessEntry(e) ? 'guessed' : '')}${C.isGuessEntry(e) ? '<small class="how">推測</small>' : ''}</td>
      <td><button class="x" data-a="dict-del" data-v="${esc(k)}" aria-label="${esc(k)}を削除"${dis()}>×</button></td></tr>`).join('')}</tbody></table></div>${all.length > 200 ? `<p class="hint">ほか${all.length - 200}件。品名でさがしてください。</p>` : ''}`;
  }

  /* ===== 小窓 ===== */
  let onDialog = null;
  function dialog(html, handler) {
    const d = $('#dlg'); onDialog = handler || null;
    d.className = ''; d.innerHTML = `<form method="dialog">${html}</form>`; d.showModal();
  }
  function closeDialog() { $('#dlg').close(); }
  $('#dlg').addEventListener('close', () => { onDialog = null; $('#dlg').innerHTML = ''; });
  $('#dlg').addEventListener('click', (e) => { if (e.target === $('#dlg') || e.target.closest('[data-close]')) closeDialog(); });
  $('#dlg').addEventListener('submit', (e) => {
    e.preventDefault();
    const err = onDialog && onDialog(Object.fromEntries(new FormData(e.target)), e.submitter && e.submitter.value);
    if (err) { let n = $('#dlg .flag'); if (!n) { n = document.createElement('div'); n.className = 'mark flag wide'; n.setAttribute('role', 'alert'); $('#dlg .end').before(n); } n.textContent = err; } else closeDialog();
  });
  const cancel = '<button type="button" class="plain" data-close>やめる</button>';
  const parentSelect = (value, skip) => `<select class="field" name="parent"><option value="">なし（独立した分類）</option>${C.tops(S.ledger).filter((c) => c.name !== skip).map((c) => `<option value="${esc(c.name)}"${c.name === value ? ' selected' : ''}>${esc(c.name)} の内訳</option>`).join('')}</select>`;
  function newCategory(done, parent) {
    dialog(`<h2>${parent ? `「${esc(parent)}」の内訳を追加` : '新しい分類'}</h2><label>分類名<input class="field" type="text" name="name" autocomplete="off" autofocus></label><label>親の分類${parentSelect(parent)}</label><div class="end">${cancel}<button class="primary">追加する</button></div>`, (v) => {
      const name = v.name.trim();
      if (!name) return '分類名を入力してください';
      if (name === '+' || name === C.UNSET) return 'この名前は使えません';
      if (C.catOf(S.ledger, name)) return '同じ名前の分類があります';
      commit(() => { C.ensureCategories(S.ledger, [name]); if (v.parent) C.setParent(S.ledger, name, v.parent); if (done) done(name); });
    });
  }

  /* ===== 操作 ===== */
  const cur = () => receiptOf(S.receipt);
  const byId = (id) => S.ledger.recurring.find((x) => x.id === id);
  // 確認済みのレシートを後から直したときも、分類は辞書に反映する
  function setCategory(it, name) { it.category = name; it.basis = '修正'; C.learn(S.dict, it, '修正'); }
  function nextOpen() {
    const w = C.weeks(S.ledger).find((x) => x.week === S.week);
    const n = w && w.receipts.find((r) => !r.confirmedAt);
    if (n) S.receipt = n.key;
  }
  const A = {
    choose: chooseFolder,
    async resume() { if (await FS.allowed(S.handle, wantMode(), true).catch(() => false)) connect(); else { S.phase = 'resume'; render(); } },
    async reload() { if (dirty) await flush(); if (!dirty) connect(); },
    'log-month'(el) { S.logMonth = C.addMonths(S.logMonth, +el.dataset.n); render(); },
    async ask(el) {
      if (!canEdit()) return;
      el.disabled = true; // 二度押しを防ぐ
      if (dirty) await flush(); // 直した分類を、辞書に入れてから読み取ってもらう
      if (dirty) return;
      try {
        S.info.inbox = await FS.inbox();
        if (!S.info.inbox.some((n) => /\.(heic|heif|jpe?g|png)$/i.test(n))) { render(); return toast('「受付」に写真がありません'); }
        await FS.askReader();
        S.reader = { state: 'asked', at: C.nowIso() };
      } catch (e) { console.warn(e); render(); return toast('依頼できませんでした。共有フォルダの接続を確認してください'); }
      render(); clearTimeout(readerTimer); readerTimer = setTimeout(watchReader, 10000);
    },
    async 'ask-cancel'() {
      try { if (await FS.cancelAsk()) { S.reader = { state: 'idle' }; toast('依頼を取り消しました'); } else toast('もう読み取りが始まっています'); }
      catch (e) { toast('取り消せませんでした'); }
      render(); watchReader();
    },
    'reload-force'() { dirty = false; clearTimeout(timer); connect(); },
    retry() { S.save = 'wait'; flush(); },
    async mode(el) {
      if (S.mode === el.dataset.v) return;
      if (S.phase === 'ready') { if (dirty) await flush(); if (dirty) return; }
      S.mode = el.dataset.v; await FS.local.set('mode', S.mode).catch(() => {});
      if (S.phase === 'ready') return A.resume();
      render();
    },
    view(el) { S.view = el.dataset.v; render(); scrollTo(0, 0); },
    week(el) { S.view = 'review'; S.week = el.dataset.v; S.receipt = ''; pickWeek(false); render(); },
    receipt(el) { S.receipt = el.dataset.v; render(); },
    goto(el) { const r = receiptOf(el.dataset.v); S.week = r.week; S.receipt = r.key; S.view = 'review'; render(); scrollTo(0, 0); },
    month(el) { S.month = C.addMonths(S.month, +el.dataset.n); S.openCategory = ''; render(); },
    sum(el) { S.sum = el.dataset.v; S.openCategory = ''; render(); },
    fold(el) { S.folded[el.dataset.v] = !S.folded[el.dataset.v]; render(); },
    span(el) { S.span = +el.dataset.v; render(); },
    'open-month'(el) { S.month = el.dataset.v; S.view = 'month'; S.sum = 'month'; S.openCategory = ''; render(); },
    category(el) { const w = el.dataset.w || '', same = S.openCategory === el.dataset.v && S.openWeek === w; S.openCategory = same ? '' : el.dataset.v; S.openWeek = w; render(); const n = $('#catlist'); if (n) n.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); },
    undo() {
      if (!undoState || !canEdit()) return;
      S.ledger = undoState.ledger; S.dict = undoState.dict; hideToast(); pickWeek(false); touched(); render();
    },
    zoom(el) { dialog(`<img src="${esc(el.dataset.v)}" alt="レシートの写真"><div class="end"><button type="button" class="second" data-close>閉じる</button></div>`); $('#dlg').className = 'wide'; },
    'confirm-one'() { commit(() => { C.confirmReceipt(cur(), S.dict); nextOpen(); }, '確認済みにしました'); },
    'confirm-week'() {
      const w = C.weeks(S.ledger).find((x) => x.week === S.week), left = w.receipts.filter((r) => !r.confirmedAt);
      const go = () => commit(() => { left.forEach((r) => C.confirmReceipt(receiptOf(r.key), S.dict)); }, `${w.label}を確認済みにしました`);
      if (!w.issues) return go();
      const bad = left.filter((r) => C.problems(r, S.ledger).length);
      dialog(`<h2>要確認のレシートが${bad.length}枚あります</h2><ul>${bad.map((r) => `<li><b>${esc(r.store || '店名不明')}</b>（${C.dateLabel(r.date)}）<br>${esc(C.problems(r, S.ledger).join('、'))}</li>`).join('')}</ul><p class="sub">このまま確認済みにすると、分類のない品目は「未分類」として集計されます。後から直せます。</p><div class="end"><button type="button" class="second" data-close>戻って直す</button><button class="primary">このまま確認済みにする</button></div>`, () => { go(); });
    },
    'item-del'(el) { const r = cur(), i = +el.dataset.i; commit(() => r.items.splice(i, 1), `「${r.items[i].name || '品目'}」を削除しました`); },
    'item-add'() {
      const r = cur(), rest = r.total == null ? 0 : r.total - C.itemsTotal(r);
      dialog(`<h2>品目を追加</h2><label>品名<input class="field" type="text" name="name" autocomplete="off" autofocus></label><label>金額（税込）<input class="field" type="text" inputmode="numeric" name="amount" value="${rest || ''}"></label>
        <label>分類<select class="field" name="category"><option value="">分類を選ぶ</option>${catOptions(catTree().map((c) => c.name))}</select></label><div class="end">${cancel}<button class="primary">追加する</button></div>`, (v) => {
        const amount = C.parseAmount(v.amount);
        if (!v.name.trim()) return '品名を入力してください';
        if (amount == null) return '金額を数字で入力してください';
        commit(() => receiptOf(r.key).items.push({ raw: '', name: v.name.trim(), amount, category: v.category || null, basis: '手入力' }));
      });
    },
    'receipt-edit'() {
      const r = cur(), stores = [...new Set(S.ledger.receipts.map((x) => x.store).filter(Boolean))];
      dialog(`<h2>日付・店名・合計を直す</h2><label>日付<input class="field" type="date" name="date" value="${esc(r.date.slice(0, 10))}"></label><label>店名<input class="field" type="text" name="store" list="stores" value="${esc(r.store)}" autocomplete="off"></label><datalist id="stores">${stores.map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
        <label>合計<input class="field" type="text" inputmode="numeric" name="total" value="${r.total == null ? '' : r.total}"></label><div class="end">${cancel}<button class="primary">直す</button></div>`, (v) => {
        const total = C.parseAmount(v.total);
        if (!v.date) return '日付を入力してください';
        if (total == null) return '合計を数字で入力してください';
        commit(() => { const x = receiptOf(r.key); if (v.date !== x.date.slice(0, 10)) x.date = v.date; x.store = v.store.trim(); x.total = total; });
      });
    },
    'receipt-del'() { const r = cur(); commit(() => { S.ledger.receipts = S.ledger.receipts.filter((x) => x !== r); S.ledger.deletedReceipts.push(r.key); }, `${r.store || 'レシート'}を削除しました`); },

    'form-set'(el) { const f = S.form, k = el.dataset.f; f[k] = k === 'repeat' ? el.dataset.v === 'true' : el.dataset.v; f.error = ''; render(); },
    'form-edit'(el) {
      const id = el.dataset.v, rec = byId(id), m = rec || S.ledger.manual.find((x) => x.id === id);
      S.form = { id, repeat: !!rec, kind: m.kind, date: m.date || '', day: String(m.day || 1), name: m.name, amount: String(m.amount), category: m.category || '', memo: m.memo || '', error: '' }; render(); scrollTo(0, 0);
    },
    'form-copy'() { submitForm(true); },
    'form-cancel'() { S.form = null; render(); },
    'form-delete'() { const f = S.form, k = f.repeat ? 'recurring' : 'manual'; commit(() => { S.ledger[k] = S.ledger[k].filter((x) => x.id !== f.id); S.form = null; }, `「${f.name}」を削除しました`); },
    'rec-change'(el) {
      const rec = byId(el.dataset.v), x = C.recurringIn(rec, S.month), m = +S.month.slice(5), month = S.month;
      dialog(`<h2>${esc(rec.name)}（${m}月）</h2><label>金額<input class="field" type="text" inputmode="numeric" name="amount" value="${x.amount}"></label>
        <div class="stack tight"><button class="second" value="once">${m}月だけこの金額にする</button><button class="second" value="from">${m}月からずっとこの金額にする</button><button class="plain" value="skip">${m}月だけ止める</button><button class="plain danger" value="end">${m}月からやめる</button></div><div class="end">${cancel}</div>`, (v, how) => {
        const amount = C.parseAmount(v.amount);
        if ((how === 'once' || how === 'from' || !how) && amount == null) return '金額を数字で入力してください';
        commit(() => {
          const r = byId(rec.id); r.overrides = r.overrides || {};
          if (how === 'from') C.changeRecurringFrom(S.ledger, r, month, amount);
          else if (how === 'skip') r.overrides[month] = { skip: true };
          else if (how === 'end') { if (month <= r.start) S.ledger.recurring = S.ledger.recurring.filter((y) => y !== r); else r.end = C.addMonths(month, -1); }
          else if (amount === r.amount) delete r.overrides[month]; else r.overrides[month] = { amount };
        }, `「${rec.name}」を変更しました`);
      });
    },
    'rec-unskip'(el) { commit(() => { delete byId(el.dataset.v).overrides[S.month]; }); },

    'cat-add'(el) { newCategory(null, el.dataset.v); },
    'cat-move'(el) {
      const a = S.ledger.categories, c = a[+el.dataset.i], sibs = a.filter((x) => (x.parent || '') === (c.parent || '')), o = sibs[sibs.indexOf(c) + +el.dataset.n];
      if (o) commit(() => { const i = a.indexOf(c), j = a.indexOf(o); a[i] = o; a[j] = c; });
    },
    'cat-weekly'(el) {
      const c = S.ledger.categories[+el.dataset.i];
      commit(() => { c.weekly = !c.weekly; S.sum = ''; });
      if (c.weekly && C.budgetIn(c, C.localDate(new Date()).slice(0, 7)) == null) toast('月の予算を入れると、週の残りも出ます');
    },
    'cat-parent'(el) {
      const name = S.ledger.categories[+el.dataset.i].name, c = C.catOf(S.ledger, name);
      dialog(`<h2>「${esc(name)}」を移す</h2><p>これまでの記録と辞書はそのまま使えます。</p><label>親の分類${parentSelect(c.parent, name)}</label><div class="end">${cancel}<button class="primary">移す</button></div>`, (v) => { commit(() => C.setParent(S.ledger, name, v.parent), `「${name}」を移しました`); });
    },
    'cat-del'(el) {
      const c = S.ledger.categories[+el.dataset.i], use = C.categoryUse(S.ledger, S.dict, c.name), others = S.ledger.categories.filter((x) => x !== c);
      if (C.kids(S.ledger, c.name).length) return toast('先に、内訳を削除するか別の分類へ移してください');
      const drop = () => { S.ledger.categories = S.ledger.categories.filter((x) => x.name !== c.name); };
      if (!use.items && !use.words) return commit(drop, `「${c.name}」を削除しました`);
      if (!others.length) return;
      dialog(`<h2>「${esc(c.name)}」を削除</h2><p>品目${use.items}件、辞書${use.words}件で使っています。移す先の分類を選んでください。</p><label>移す先<select class="field" name="to">${catOptions(catTree().filter((x) => x !== c).map((x) => x.name), c.parent)}</select></label><div class="end">${cancel}<button class="primary">移して削除</button></div>`, (v) => { commit(() => { C.replaceCategory(S.ledger, S.dict, c.name, v.to); drop(); }, `「${c.name}」を削除しました`); });
    },
    'dict-del'(el) { const k = el.dataset.v; commit(() => { delete S.dict.entries[k]; }, `「${k}」を辞書から削除しました`); }
  };
  const oneLine = (v) => v.replace(/\s*\n\s*/g, ' ').trim();
  const H = {
    week(el) { if (el.value) { S.week = el.value; S.receipt = ''; pickWeek(false); schedule(); } },
    'item-name'(el) { const it = cur().items[+el.dataset.i]; commit(() => { it.name = oneLine(el.value) || it.raw; if (cur().confirmedAt || it.basis === '修正') C.learn(S.dict, it, '修正'); }); },
    'item-amount'(el) { const it = cur().items[+el.dataset.i], n = C.parseAmount(el.value); if (n == null) { el.value = it.amount.toLocaleString('ja-JP'); return toast('金額は数字で入力してください'); } commit(() => { it.amount = n; }); },
    'item-cat'(el) {
      const key = S.receipt, i = +el.dataset.i, put = (n) => setCategory(receiptOf(key).items[i], n);
      if (el.value === '+') { schedule(); return newCategory(put); }
      if (el.value) commit(() => put(el.value));
    },
    'form-cat'(el) { const f = S.form; if (el.value === '+') { schedule(); return newCategory((n) => { f.category = n; }); } f.category = el.value; f.error = ''; schedule(); },
    'dict-name'(el) { const e = S.dict.entries[el.dataset.v]; commit(() => { e.name = oneLine(el.value) || el.dataset.v; }); },
    'dict-cat'(el) {
      const k = el.dataset.v, put = (n) => { Object.assign(S.dict.entries[k], { category: n, source: '修正', updatedAt: C.localDate(new Date()) }); };
      if (el.value === '+') { schedule(); return newCategory(put); }
      if (el.value) commit(() => put(el.value));
    },
    'cat-budget'(el) {
      const c = S.ledger.categories[+el.dataset.i], m = C.localDate(new Date()).slice(0, 7), text = el.value.trim(), n = text ? C.parseAmount(text) : null, old = C.budgetIn(c, m);
      if (text && (n == null || n < 0)) { el.value = old == null ? '' : old.toLocaleString('ja-JP'); return toast('予算は0以上の数字で入力してください'); }
      if (n !== old) commit(() => { C.setBudget(c, m, n); }); else schedule();
    },
    'cat-name'(el) {
      const c = S.ledger.categories[+el.dataset.i], name = el.value.trim();
      if (!name || name === c.name) { el.value = c.name; return; }
      if (name === '+' || name === C.UNSET || S.ledger.categories.some((x) => x.name === name)) { el.value = c.name; return toast('その名前は使えません（同じ名前の分類があるなど）'); }
      commit(() => { C.replaceCategory(S.ledger, S.dict, c.name, name); c.name = name; }, '分類の名前を変えました');
    }
  };

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-a]');
    if (el && !el.disabled && A[el.dataset.a]) { hideTip(); A[el.dataset.a](el); }
  });
  document.addEventListener('change', (e) => {
    const el = e.target; delete el.dataset.open;
    if (el.dataset.c && H[el.dataset.c]) H[el.dataset.c](el);
    else if (el.dataset.f && S.form) {
      S.form[el.dataset.f] = el.value;
      if (el.dataset.f === 'name') { // 過去と同じ項目なら、分類と金額の候補を入れる
        const p = S.ledger.manual.concat(S.ledger.recurring).reverse().find((m) => m.name === el.value.trim() && m.kind === S.form.kind);
        if (p && !S.form.id) { if (!S.form.category) S.form.category = p.category || ''; if (!S.form.amount) S.form.amount = String(p.amount); schedule(); }
      }
    }
  });
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el.dataset.f && S.form) S.form[el.dataset.f] = el.value;
    if (el.dataset.live === 'dict') { S.dictQuery = el.value; $('#dictrows').innerHTML = dictRows(); }
  });
  document.addEventListener('submit', (e) => { if (e.target.dataset.form === 'manual') { e.preventDefault(); submitForm(false); } });
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.target.classList.contains('cell')) { e.preventDefault(); e.target.blur(); }; });

  /* グラフの吹き出し */
  const tip = $('#tip');
  function showTip(el, x, y) {
    const [name, ...rows] = el.dataset.tip.split('\n');
    tip.replaceChildren(...rows.map((t) => { const b = document.createElement('b'); b.textContent = t; return b; }), Object.assign(document.createElement('span'), { textContent: name }));
    tip.hidden = false;
    tip.style.left = Math.min(x + 14, innerWidth - tip.offsetWidth - 8) + 'px'; tip.style.top = Math.max(8, y - tip.offsetHeight - 10) + 'px';
  }
  function hideTip() { tip.hidden = true; }
  document.addEventListener('pointermove', (e) => { const el = e.target.closest && e.target.closest('[data-tip]'); if (el) showTip(el, e.clientX, e.clientY); else hideTip(); });
  document.addEventListener('focusin', (e) => { if (e.target.dataset.tip && e.target.matches(':focus-visible')) { const b = e.target.getBoundingClientRect(); showTip(e.target, b.left + b.width / 2, b.top); } else hideTip(); });

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  boot();
})();
