/* 計算とデータの形だけを扱う部分（画面・ファイル操作なし。Node でもテストできる） */
(function (root) {
  'use strict';

  const LEDGER_FORMAT = 'household-budget-ledger';
  const DICT_FORMAT = 'household-budget-dictionary';
  const SCAN_FORMAT = 'household-budget-scan';
  const SCHEMA = 1;
  const UNSET = '未分類';
  // 隣り合う色が見分けやすい順。画面では必ず分類名も一緒に出す
  const COLORS = ['#D9703A', '#2E7FC2', '#C08A1E', '#7A5FC0', '#2E9467', '#A83A6E', '#0E9AA0', '#96601A'];
  const DEFAULT_CATEGORIES = ['食費', '日用品', 'お小遣い', 'お酒', '光熱費', '車', '美容・理容'];

  const pad = (n) => String(n).padStart(2, '0');
  const yen = (n) => (n < 0 ? '-' : '') + '¥' + Math.abs(Math.round(n || 0)).toLocaleString('ja-JP');
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const nowIso = () => new Date().toISOString();

  /* ---- 月 ---- */
  const monthOf = (date) => (/^\d{4}-\d{2}/.test(date || '') ? date.slice(0, 7) : '');
  function addMonths(month, n) {
    const [y, m] = month.split('-').map(Number);
    const t = y * 12 + (m - 1) + n;
    return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}`;
  }
  const daysIn = (month) => { const [y, m] = month.split('-').map(Number); return new Date(y, m, 0).getDate(); };
  const monthLabel = (month) => { const [y, m] = month.split('-').map(Number); return `${y}年${m}月`; };
  function dateLabel(date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date || '');
    if (!m) return '日付不明';
    return `${+m[2]}/${+m[3]}(${'日月火水木金土'[new Date(+m[1], +m[2] - 1, +m[3]).getDay()]})`;
  }

  /* ---- 数字の入力（全角・カンマ・¥ を許す） ---- */
  function parseAmount(text) {
    const s = String(text == null ? '' : text).normalize('NFKC').replace(/[¥\\,\s円]/g, '').replace(/^[−–ー]/, '-');
    return /^-?\d+$/.test(s) ? Number(s) : null;
  }

  /* ---- 品名の表記ゆれをそろえる（辞書の照合用） ---- */
  function normalizeName(raw) {
    const base = String(raw || '').normalize('NFKC').toUpperCase().replace(/\s+/g, '');
    let s = base;
    for (let i = 0; i < 4; i++) {
      const before = s;
      s = s.replace(/[×X*]\d+$/, '')
        .replace(/\d+(\.\d+)?(ML|KG|CC|L|G|コパック|個パック|パック|コ|個|枚|マイ|本|ホン|人前|袋|ロール|P|R)$/, '')
        .replace(/[×*・\-.,/&()]+$/, '');
      if (s === before) break;
    }
    const strip = (x) => x.replace(/[・\-.,/&()「」『』*×'"’]/g, '');
    return strip(s) || strip(base) || base;
  }

  /* ---- 辞書 ---- */
  function newDictionary() {
    return { format: DICT_FORMAT, schemaVersion: SCHEMA, updatedAt: '', categories: DEFAULT_CATEGORIES.slice(), entries: {} };
  }
  const isGuessEntry = (e) => /推測/.test((e && e.source) || '');
  function dictIndex(dict) {
    const map = new Map();
    for (const key of Object.keys(dict.entries || {})) {
      const n = normalizeName(key);
      const old = map.get(n);
      // 同じ品名が重なったら、人が確認したものを優先
      if (!old || (isGuessEntry(dict.entries[old]) && !isGuessEntry(dict.entries[key]))) map.set(n, key);
    }
    return map;
  }
  function learn(dict, item, source) {
    if (!item.raw || !item.category) return;
    const n = normalizeName(item.raw);
    for (const key of Object.keys(dict.entries)) if (normalizeName(key) === n && key !== item.raw) delete dict.entries[key];
    dict.entries[item.raw] = { name: item.name || item.raw, category: item.category, source, updatedAt: localDate(new Date()) };
  }

  /* ---- 家計簿データ ---- */
  function newLedger() {
    return { format: LEDGER_FORMAT, schemaVersion: SCHEMA, revision: 0, updatedAt: '', categories: [], receipts: [], deletedReceipts: [], manual: [], recurring: [] };
  }
  function nextColor(categories) {
    const used = categories.filter((c) => !c.parent).map((c) => c.color);
    return COLORS.find((c) => !used.includes(c)) || '#8C7B70';
  }
  function ensureCategories(ledger, names) {
    for (const name of names) {
      if (name && !ledger.categories.some((c) => c.name === name)) ledger.categories.push({ name, color: nextColor(ledger.categories) });
    }
  }

  /* ---- 分類の親子（2段まで）と予算 ----
     品目は分類名を1つだけ持つ。親子は分類の側に parent（親の名前）として持つので、後から付け外しできる */
  const catOf = (ledger, name) => ledger.categories.find((c) => c.name === name);
  const tops = (ledger) => ledger.categories.filter((c) => !c.parent);
  const kids = (ledger, name) => ledger.categories.filter((c) => c.parent === name);
  function topOf(ledger, name) { const c = catOf(ledger, name); return c && c.parent ? c.parent : name; }
  function parentMap(ledger) { return Object.fromEntries(ledger.categories.filter((c) => c.parent).map((c) => [c.name, c.parent])); }
  function setParent(ledger, name, parent) {
    const c = catOf(ledger, name);
    if (parent) {
      const p = catOf(ledger, parent);
      if (!c || !p || p === c || p.parent || kids(ledger, name).length) return false;
      c.parent = parent;
    } else if (c && c.parent) { delete c.parent; if (tops(ledger).some((x) => x !== c && x.color === c.color)) c.color = nextColor(ledger.categories.filter((x) => x !== c)); }
    return true;
  }
  /* 予算は「いつの月から」の履歴で持ち、変えても過去の月は変わらない */
  function budgetIn(cat, month) {
    const b = (cat.budgets || []).filter((x) => x.from <= month).sort((x, y) => x.from.localeCompare(y.from)).pop();
    return b && b.amount != null ? b.amount : null;
  }
  function setBudget(cat, month, amount) {
    cat.budgets = (cat.budgets || []).filter((x) => x.from < month);
    cat.budgets.push({ from: month, amount });
  }
  /* 月曜始まりの週。月をまたぐ週は月の境目で区切る */
  function monthWeeks(month) {
    const [y, m] = month.split('-').map(Number), n = daysIn(month), out = [];
    for (let d = 1; d <= n;) {
      const wd = (new Date(y, m - 1, d).getDay() + 6) % 7, to = Math.min(n, d + 6 - wd);
      out.push({ from: d, to, start: `${month}-${pad(d)}`, end: `${month}-${pad(to)}` });
      d = to + 1;
    }
    return out;
  }
  /* 日割り。端数で合計がずれないよう、月初からの累計の差で出す */
  function weekBudget(amount, month, w) {
    const n = daysIn(month), upTo = (d) => Math.round(amount * d / n);
    return upTo(w.to) - upTo(w.from - 1);
  }
  /* 親の分類ごとの状況。week を渡すと「週でも見る」分類だけを、その週の分で出す */
  function status(ledger, month, week) {
    const used = {}, list = entries(ledger, month).filter((e) => e.kind !== '収入' && (!week || (e.date >= week.start && e.date <= week.end)));
    for (const e of list) used[e.category] = (used[e.category] || 0) + e.amount;
    const rows = [], known = new Set(ledger.categories.map((c) => c.name));
    for (const c of tops(ledger)) {
      if (week && !c.weekly) continue;
      const own = used[c.name] || 0, ks = kids(ledger, c.name).map((k) => ({ name: k.name, used: used[k.name] || 0 }));
      const b = budgetIn(c, month), total = own + ks.reduce((s, k) => s + k.used, 0);
      const names = [c.name].concat(ks.map((k) => k.name));
      if (b == null && !list.some((e) => names.includes(e.category)) && !week) continue;
      rows.push({ name: c.name, color: c.color, used: total, budget: b == null ? null : week ? weekBudget(b, month, week) : b, own, kids: ks.filter((k) => k.used) });
    }
    if (!week) for (const n of Object.keys(used)) if (!known.has(n)) rows.push({ name: n, color: '#8C7B70', used: used[n], budget: null, own: used[n], kids: [] });
    const planned = rows.filter((r) => r.budget != null);
    return { rows, list, planned: planned.length, budget: planned.reduce((s, r) => s + r.budget, 0), used: planned.reduce((s, r) => s + r.used, 0) };
  }

  function toReceipt(week, r) {
    const items = (Array.isArray(r.items) ? r.items : []).map((it) => ({
      raw: String(it.raw || ''), name: String(it.name || it.raw || ''),
      amount: Number(it.amount != null ? it.amount : it.price) || 0,
      category: it.category || null, basis: it.basis || '推測'
    }));
    const photos = (Array.isArray(r.photos) ? r.photos : [r.photo]).filter(Boolean).map(String);
    return {
      key: week + '#' + r.id, week, photos, date: r.date || '', store: r.store || '',
      total: r.total == null ? null : Number(r.total), items, note: r.note || '',
      // 合計・品名・日付・店名はアプリ側で判定するので、それ以外の注意だけ残す
      flags: (r.flags || []).map(String).filter((f) => !/^(合計|品名が分からない|日付が|店名が)/.test(f)),
      confirmedAt: null
    };
  }

  /* 読み取り結果を家計簿データに合流させる。取り込み済み・削除済みは飛ばす。増えた枚数を返す */
  function mergeScan(ledger, week, scan) {
    if (!scan || scan.format !== SCAN_FORMAT || !Array.isArray(scan.receipts)) throw new Error('読み取り結果の形式ではありません');
    if (scan.schemaVersion > SCHEMA) throw new Error('新しい形式の読み取り結果です。アプリを更新してください');
    const known = new Set(ledger.receipts.map((r) => r.key).concat(ledger.deletedReceipts));
    let added = 0;
    for (const r of scan.receipts) {
      if (r.id == null || r.id === '') throw new Error('IDのないレシートがあります');
      const rec = toReceipt(week, r);
      if (known.has(rec.key)) continue;
      known.add(rec.key);
      ledger.receipts.push(rec);
      ensureCategories(ledger, rec.items.map((i) => i.category));
      added++;
    }
    return added;
  }

  /* まだ確認していない品目に、人が確認した辞書の分類を当てる */
  function applyDictionary(ledger, dict) {
    const index = dictIndex(dict);
    let changed = 0;
    for (const r of ledger.receipts) {
      if (r.confirmedAt) continue;
      for (const it of r.items) {
        if (it.basis === '修正' || it.basis === '手入力') continue;
        const e = dict.entries[index.get(normalizeName(it.raw))];
        if (!e || isGuessEntry(e) || !e.category) continue;
        if (it.category !== e.category || it.basis !== '辞書') { it.category = e.category; it.basis = '辞書'; changed++; }
        if (e.name && /不明/.test(it.name)) it.name = e.name;
      }
    }
    return changed;
  }

  const itemsTotal = (r) => r.items.reduce((s, i) => s + i.amount, 0);
  const dupKey = (r) => (r.date && r.total != null ? [r.date, r.store, r.total].join('|') : '');

  /* 要確認の理由（レシート単位） */
  function problems(r, ledger) {
    const out = [];
    if (!monthOf(r.date)) out.push('日付が不明');
    if (!r.store) out.push('店名が不明');
    if (r.total == null) out.push('合計が読めない');
    else {
      const diff = itemsTotal(r) - r.total;
      if (diff) out.push(`合計が${yen(Math.abs(diff))}合わない`);
    }
    const none = r.items.filter((i) => !i.category);
    if (none.length) out.push(`分類が決まっていない品目 ${none.length}件`);
    if (r.confirmedAt) return out;
    if (ledger && dupKey(r) && ledger.receipts.some((o) => o !== r && dupKey(o) === dupKey(r))) out.push('同じレシートが2枚あるかもしれません');
    return out.concat(r.flags);
  }
  const guesses = (r) => (r.confirmedAt ? 0 : r.items.filter((i) => i.basis === '推測').length);

  function confirmReceipt(r, dict) {
    r.confirmedAt = nowIso();
    for (const it of r.items) {
      if (!it.category) continue;
      learn(dict, it, it.basis === '修正' ? '修正' : '確認済み');
      if (it.basis === '推測' || it.basis === '不明') it.basis = '確認済み';
    }
  }

  function weekLabel(week) {
    const m = /^(\d{4})-W(\d{2})$/.exec(week);
    return m ? `第${+m[2]}週` : week.replace(/_.*$/, '');
  }
  function weeks(ledger) {
    const map = new Map();
    for (const r of ledger.receipts) {
      if (!map.has(r.week)) map.set(r.week, { week: r.week, label: weekLabel(r.week), receipts: [] });
      map.get(r.week).receipts.push(r);
    }
    const list = [...map.values()];
    for (const w of list) {
      w.receipts.sort((a, b) => (a.date || '9').localeCompare(b.date || '9'));
      const ds = w.receipts.map((r) => r.date.slice(0, 10)).filter(Boolean);
      const md = (d) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
      w.first = ds[0] || '';
      w.range = !ds.length ? '' : ds[0] === ds[ds.length - 1] ? md(ds[0]) : `${md(ds[0])}〜${md(ds[ds.length - 1])}`;
      w.open = w.receipts.filter((r) => !r.confirmedAt).length;
      w.issues = w.receipts.filter((r) => !r.confirmedAt && problems(r, ledger).length).length;
    }
    return list.sort((a, b) => (a.first || a.week).localeCompare(b.first || b.week) || a.week.localeCompare(b.week));
  }

  /* ---- 毎月くり返し ---- */
  function recurringIn(rec, month) {
    if (month < rec.start || (rec.end && month > rec.end)) return null;
    const o = (rec.overrides || {})[month] || {};
    const day = Math.min(rec.day, daysIn(month));
    return { rec, date: `${month}-${pad(day)}`, amount: o.amount != null ? o.amount : rec.amount, skipped: !!o.skip, changed: o.amount != null };
  }
  /* この月以降の金額を変える。前の月までは元の金額のまま残す */
  function changeRecurringFrom(ledger, rec, month, amount) {
    if (month <= rec.start) { rec.amount = amount; if (rec.overrides) delete rec.overrides[month]; return rec; }
    const next = Object.assign({}, rec, { id: uid(), start: month, amount, overrides: {} });
    for (const m of Object.keys(rec.overrides || {})) {
      if (m >= month) { if (m > month) next.overrides[m] = rec.overrides[m]; delete rec.overrides[m]; }
    }
    rec.end = addMonths(month, -1);
    ledger.recurring.splice(ledger.recurring.indexOf(rec) + 1, 0, next);
    return next;
  }

  /* ---- 集計 ---- */
  function entries(ledger, month) {
    const out = [];
    for (const r of ledger.receipts) {
      if (monthOf(r.date) !== month) continue;
      for (const it of r.items) out.push({ type: 'レシート', kind: '支出', date: r.date.slice(0, 10), name: it.name || it.raw, where: r.store, amount: it.amount, category: it.category || UNSET, open: !r.confirmedAt, key: r.key });
    }
    for (const m of ledger.manual) {
      if (monthOf(m.date) === month) out.push({ type: '手入力', kind: m.kind, date: m.date, name: m.name, where: m.memo || '', amount: m.amount, category: m.category || UNSET });
    }
    for (const rec of ledger.recurring) {
      const x = recurringIn(rec, month);
      if (x && !x.skipped) out.push({ type: '毎月', kind: rec.kind, date: x.date, name: rec.name, where: rec.memo || '', amount: x.amount, category: rec.category || UNSET });
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
  }
  function summary(ledger, month) {
    const list = entries(ledger, month);
    const byCategory = {};
    let expense = 0, income = 0, open = 0;
    for (const e of list) {
      if (e.kind === '収入') { income += e.amount; continue; }
      expense += e.amount;
      if (e.open) open += e.amount;
      byCategory[e.category] = (byCategory[e.category] || 0) + e.amount;
    }
    const rs = ledger.receipts.filter((r) => monthOf(r.date) === month);
    return { month, list, byCategory, expense, income, open, receipts: rs.length, openReceipts: rs.filter((r) => !r.confirmedAt).length, issues: rs.filter((r) => !r.confirmedAt && problems(r, ledger).length).length };
  }

  /* ---- 分類の変更 ---- */
  function categoryUse(ledger, dict, name) {
    let n = 0;
    ledger.receipts.forEach((r) => r.items.forEach((i) => { if (i.category === name) n++; }));
    ledger.manual.concat(ledger.recurring).forEach((m) => { if (m.category === name) n++; });
    const words = Object.values(dict.entries).filter((e) => e.category === name).length;
    return { items: n, words };
  }
  function replaceCategory(ledger, dict, from, to) {
    ledger.receipts.forEach((r) => r.items.forEach((i) => { if (i.category === from) i.category = to; }));
    ledger.manual.concat(ledger.recurring).forEach((m) => { if (m.category === from) m.category = to; });
    Object.values(dict.entries).forEach((e) => { if (e.category === from) e.category = to; });
    ledger.categories.forEach((c) => { if (c.parent === from) c.parent = to; });
  }

  root.HBCore = { UNSET, COLORS, DEFAULT_CATEGORIES, LEDGER_FORMAT, DICT_FORMAT, SCAN_FORMAT, SCHEMA, yen, uid, localDate, nowIso, monthOf, addMonths, daysIn, monthLabel, dateLabel, parseAmount, normalizeName, newDictionary, isGuessEntry, dictIndex, learn, newLedger, nextColor, ensureCategories, mergeScan, applyDictionary, itemsTotal, problems, guesses, confirmReceipt, weekLabel, weeks, recurringIn, changeRecurringFrom, entries, summary, categoryUse, replaceCategory, catOf, tops, kids, topOf, parentMap, setParent, budgetIn, setBudget, monthWeeks, weekBudget, status };
  if (typeof module !== 'undefined') module.exports = root.HBCore;
})(typeof window !== 'undefined' ? window : globalThis);
