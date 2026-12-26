/* 共有フォルダ（HB_Files）の読み書き。Chrome の File System Access API を使う */
(function () {
  'use strict';
  const C = window.HBCore;
  const DIR = { inbox: '受付', photos: '写真', trouble: '要確認', scans: '読み取り結果', data: '家計簿データ', dict: '辞書', ask: '依頼' };
  const FILE = 'household-budget.json', PREV = 'household-budget.prev.json', DICT = 'dictionary.json', BACKUP = 'backup';
  const KEEP_DAYS = 30;

  class StoreError extends Error { constructor(code, message) { super(message); this.code = code; } }

  /* ---- この Mac の中の控え（フォルダの記憶・オフライン閲覧用） ---- */
  let dbp;
  function db() {
    return dbp || (dbp = new Promise((ok, ng) => {
      const q = indexedDB.open('household-budget', 1);
      q.onupgradeneeded = () => q.result.createObjectStore('kv');
      q.onsuccess = () => ok(q.result); q.onerror = () => ng(q.error);
    }));
  }
  async function kv(mode, fn) {
    const d = await db();
    return new Promise((ok, ng) => {
      const t = d.transaction('kv', mode), q = fn(t.objectStore('kv'));
      t.oncomplete = () => ok(q.result); t.onerror = t.onabort = () => ng(t.error);
    });
  }
  const local = {
    get: (k) => kv('readonly', (s) => s.get(k)),
    set: (k, v) => kv('readwrite', (s) => s.put(v, k)),
    del: (k) => kv('readwrite', (s) => s.delete(k))
  };

  /* ---- ファイルの読み書き ---- */
  const missing = (e) => e && e.name === 'NotFoundError';
  async function readJson(dir, name) {
    let text;
    try { text = await (await (await dir.getFileHandle(name)).getFile()).text(); }
    catch (e) { if (missing(e)) return null; throw e; }
    try { return JSON.parse(text); }
    catch (e) { throw new StoreError('broken', `「${name}」が壊れていて読めません`); }
  }
  async function writeJson(dir, name, value) {
    const text = JSON.stringify(value, null, 1);
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
    try { await w.write(text); await w.close(); }
    catch (e) { try { await w.abort(); } catch (_) { /* すでに閉じている */ } throw e; }
    // ネットワーク越しなので、書けたことを読み直して確かめる
    const back = await (await (await dir.getFileHandle(name)).getFile()).text();
    if (back !== text) throw new StoreError('verify', `「${name}」を正しく保存できませんでした`);
  }
  async function names(dir) {
    const out = [];
    for await (const [name, h] of dir.entries()) if (h.kind === 'file' && !name.startsWith('.')) out.push(name.normalize('NFC'));
    return out.sort((a, b) => a.localeCompare(b, 'ja', { numeric: true }));
  }
  // Mac のファイル名は濁点が分かれた形（NFD）のことがあるので、両方で探す
  async function child(dir, name, kind) {
    const get = (n) => (kind === 'dir' ? dir.getDirectoryHandle(n) : dir.getFileHandle(n));
    for (const n of [name, name.normalize('NFD')]) {
      try { return await get(n); } catch (e) { if (!missing(e)) throw e; }
    }
    return null;
  }

  let rootDir = null, dirs = {}, knownRevision = 0, dictStamp = '';

  async function allowed(handle, mode, ask) {
    const o = { mode };
    if (!handle.queryPermission) return true;
    if ((await handle.queryPermission(o)) === 'granted') return true;
    return ask ? (await handle.requestPermission(o)) === 'granted' : false;
  }

  async function open(handle, editable) {
    rootDir = handle; dirs = {};
    try { for await (const _ of handle.keys()) break; }
    catch (e) { throw new StoreError('offline', '共有フォルダに接続できません'); }
    for (const [k, n] of Object.entries(DIR)) dirs[k] = await child(handle, n, 'dir');
    if (!dirs.scans) throw new StoreError('wrong-folder', `「${handle.name}」の中に「読み取り結果」フォルダが見つかりません`);
    for (const k of ['data', 'dict']) if (!dirs[k] && editable) dirs[k] = await handle.getDirectoryHandle(DIR[k], { create: true });
  }

  async function load() {
    const ledgerOnDisk = dirs.data ? await readJson(dirs.data, FILE) : null;
    const cached = await local.get('cache').catch(() => null);
    if (!ledgerOnDisk) {
      if (cached && cached.folder === rootDir.name && cached.ledger.revision > 0) throw new StoreError('lost', `「家計簿データ」の中に「${FILE}」が見つかりません`);
    } else {
      if (ledgerOnDisk.format !== C.LEDGER_FORMAT) throw new StoreError('broken', `「${FILE}」が家計簿データの形式ではありません`);
      if (ledgerOnDisk.schemaVersion > C.SCHEMA) throw new StoreError('newer', '家計簿データが新しい形式です。アプリを更新してください');
    }
    const ledger = Object.assign(C.newLedger(), ledgerOnDisk || {});
    const dict = Object.assign(C.newDictionary(), (dirs.dict && await readJson(dirs.dict, DICT)) || {});
    knownRevision = ledger.revision; dictStamp = dict.updatedAt || '';
    const had = new Set(ledger.categories.map((c) => c.name));
    C.ensureCategories(ledger, dict.categories || []);
    // 辞書にだけある分類は、親子も辞書から戻す
    for (const [name, parent] of Object.entries(dict.parents || {})) if (!had.has(name) && C.catOf(ledger, name)) C.setParent(ledger, name, parent);

    const files = [];
    for (const name of (await names(dirs.scans)).filter((n) => /\.json$/i.test(n))) {
      const week = name.replace(/\.json$/i, ''), f = { name, week, added: 0, count: 0, error: '' };
      try {
        const scan = await readJson(await dirForName(dirs.scans, name), name);
        f.createdAt = scan && scan.createdAt; f.count = ((scan && scan.receipts) || []).length;
        f.added = C.mergeScan(ledger, week, scan);
      } catch (e) { f.error = e.message || String(e); }
      files.push(f);
    }
    C.applyDictionary(ledger, dict);
    const info = { runs: await readerRuns(), files, inbox: dirs.inbox ? await names(dirs.inbox) : [], trouble: dirs.trouble ? await names(dirs.trouble) : [], loadedAt: C.nowIso() };
    await saveCache(ledger, dict, info);
    return { ledger, dict, info };
  }
  // names() は NFC にそろえるので、実際のファイル名が NFD でも読めるようにする
  async function dirForName(dir, name) {
    return { getFileHandle: async (n) => { const h = await child(dir, name, 'file'); if (!h) throw new DOMException(n, 'NotFoundError'); return h; } };
  }
  const saveCache = (ledger, dict, info) => local.set('cache', { folder: rootDir.name, ledger, dict, info, at: C.nowIso() }).catch(() => {});

  /* 保存。別の Mac で先に保存されていたら上書きせずに止める */
  async function save(ledger, dict, info) {
    const disk = await readJson(dirs.data, FILE);
    if ((disk ? disk.revision : 0) !== knownRevision) throw new StoreError('conflict', '別の画面またはMacで家計簿が更新されています');
    if (disk) {
      await writeJson(dirs.data, PREV, disk);
      await dailyBackup(disk);
    }
    const next = Object.assign({}, ledger, { revision: knownRevision + 1, updatedAt: C.nowIso() });
    await writeJson(dirs.data, FILE, next);
    knownRevision = next.revision;

    const diskDict = await readJson(dirs.dict, DICT);
    const out = Object.assign({}, dict, { categories: ledger.categories.map((c) => c.name), parents: C.parentMap(ledger) });
    if (diskDict && (diskDict.updatedAt || '') !== dictStamp) {
      out.entries = Object.assign({}, diskDict.entries, dict.entries);
    }
    const body = (d) => JSON.stringify([d.categories, d.parents || {}, d.entries]);
    if (!diskDict || body(diskDict) !== body(out)) {
      out.updatedAt = C.nowIso();
      await writeJson(dirs.dict, DICT, out);
      dictStamp = out.updatedAt;
    }
    await saveCache(next, out, info);
    return next.revision;
  }
  /* その日の最初の保存前の状態を1日1つ残す（30日分） */
  async function dailyBackup(disk) {
    const dir = await dirs.data.getDirectoryHandle(BACKUP, { create: true });
    const list = (await names(dir)).filter((n) => /^household-budget_\d{4}-\d{2}-\d{2}\.json$/.test(n));
    const today = `household-budget_${C.localDate(new Date())}.json`;
    if (list.includes(today)) return;
    await writeJson(dir, today, disk);
    for (const old of list.slice(0, Math.max(0, list.length + 1 - KEEP_DAYS))) await dir.removeEntry(old).catch(() => {});
  }

  /* 写真。Chrome は HEIC を表示できないので、同じ名前の JPEG を探す */
  async function photo(week, name) {
    if (!rootDir) return null;
    const base = name.replace(/\.[^.]+$/, '');
    const wanted = [base + '.jpg', base + '.jpeg', base + '.JPG', base + '.png'];
    if (/\.(jpe?g|png|webp)$/i.test(name)) wanted.unshift(name);
    const places = [dirs.photos && await child(dirs.photos, week, 'dir'), dirs.trouble, dirs.inbox].filter(Boolean);
    for (const p of places) for (const n of [...new Set(wanted)]) {
      const h = await child(p, n, 'file');
      if (h) return URL.createObjectURL(await h.getFile());
    }
    return null;
  }

  /* 読み取りの依頼。依頼ファイルを置くと、Mac mini の見張りが受け取って読み取りを始める */
  const REQ = 'request.json', STATUS = 'status.json';
  async function readerState() {
    const dir = dirs.ask || (dirs.ask = await child(rootDir, DIR.ask, 'dir'));
    if (!dir) return { state: 'idle' };
    const req = await child(dir, REQ, 'file');
    if (req) return { state: 'asked', at: new Date((await req.getFile()).lastModified).toISOString() };
    // 受け取った直後は status.json が前回のままなので、running.json があれば読み取り中とみなす
    const run = await child(dir, 'running.json', 'file'), st = (await readJson(dir, STATUS).catch(() => null)) || { state: 'idle' };
    return run && st.state !== 'running' ? { state: 'running', at: new Date((await run.getFile()).lastModified).toISOString() } : st;
  }
  /* 読み取りの記録。Mac mini の見張りが1回ごとに書き足す。読めなくても家計簿は開けるようにする */
  async function readerRuns() {
    try {
      const dir = dirs.ask || (dirs.ask = await child(rootDir, DIR.ask, 'dir')), h = dir && await readJson(dir, 'history.json');
      return h && Array.isArray(h.runs) ? h.runs.filter((r) => r && !isNaN(new Date(r.at))) : [];
    } catch (e) { return null; }
  }
  async function askReader() {
    dirs.ask = await child(rootDir, DIR.ask, 'dir') || await rootDir.getDirectoryHandle(DIR.ask, { create: true });
    await writeJson(dirs.ask, REQ, { format: 'household-budget-request', at: C.nowIso() });
  }
  async function cancelAsk() {
    try { await dirs.ask.removeEntry(REQ); return true; } catch (e) { if (missing(e)) return false; throw e; }
  }
  const inbox = async () => (dirs.inbox ? names(dirs.inbox) : []);

  window.HBStore = { StoreError, local, allowed, open, load, save, photo, readerState, askReader, cancelAsk, inbox, folderName: () => (rootDir ? rootDir.name : '') };
})();
