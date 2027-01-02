(() => {
  'use strict';

  const API_URL = (window.SHOP_CONFIG && window.SHOP_CONFIG.API_URL || '').trim();
  const DEMO = !API_URL;

  const $ = (sel, el = document) => el.querySelector(sel);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = n => 'NT$ ' + Number(n || 0).toLocaleString('zh-TW');

  // 日期一律用 'YYYY-MM-DD' 字串，以台灣時間計算
  const D = {
    parse: s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); },
    fmt: t => new Date(t).toISOString().slice(0, 10),
    add: (s, n) => D.fmt(D.parse(s) + n * 864e5),
    today: () => new Date(Date.now() + 8 * 36e5).toISOString().slice(0, 10),
    pretty: s => { const t = new Date(D.parse(s)); return `${t.getUTCMonth() + 1}/${t.getUTCDate()}（${'日一二三四五六'[t.getUTCDay()]}）`; },
    full: s => s ? `${s.replace(/-/g, '/')}（${'日一二三四五六'[new Date(D.parse(s)).getUTCDay()]}）` : '—',
    addMonth: (ym, n) => { const [y, m] = ym.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1 + n, 1)); return t.toISOString().slice(0, 7); },
  };

  const store = {
    get(k, def) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : def; } catch (e) { return def; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 無痕模式等情況，忽略 */ } },
  };

  let shop = null;
  let products = [];
  let bookings = {};
  let addons = [];        // 加租配件（跟衣服一起借出、一起歸還；押金跟衣服的押金合在一起）
  let addonBookings = {}; // { 加租編號: [[起日, 迄日], ...] }，借幾個就有幾段
  let periods = [];       // 特殊檔期（例如過年）：{ name, type: 'slot'|'block', start, end, openDate, mult, add }
  const state = {
    cart: store.get('sg_cart', []),
    addons: store.get('sg_addons', {}), // 選了哪些加租 { 加租編號: 數量 }，整張訂單共用
    start: store.get('sg_start', ''),
    form: store.get('sg_form', {}),
    // 在這台裝置下單的訂單 [{ no, phone }]，新的在前；查詢紀錄時自動列出（只查詢過的不記）
    orders: store.get('sg_orders', []),
    // 我的收藏：收藏的款式 key（品牌｜名稱），新的在前；只存在這台裝置
    favs: store.get('sg_favs', []),
    cartStep: 'cart',
    size: '',
    // 排序與篩選（不記在裝置上，重新打開網站就回到預設）
    sort: '',      // '' 預設順序、'asc' 租金低到高、'desc' 租金高到低
    price: '',     // 租金區間 PRICE_BANDS 的 key
    colors: [],    // 選了哪些顏色（選好幾個＝符合其中一個就列出）
    coupon: null, // 套用成功的優惠碼 { code, label, discount }；清單有變動就清掉，下單時後台會再檢查一次
  };
  const save = () => { store.set('sg_cart', state.cart); store.set('sg_addons', state.addons); store.set('sg_start', state.start); store.set('sg_form', state.form); store.set('sg_orders', state.orders); store.set('sg_favs', state.favs); };
  const sameNo = (a, b) => String(a).toUpperCase().replace(/[^0-9A-Z]/g, '') === String(b).toUpperCase().replace(/[^0-9A-Z]/g, '');
  function rememberOrder(no, phone) {
    state.orders = [{ no, phone }].concat(state.orders.filter(o => !sameNo(o.no, no))).slice(0, 20);
    save();
  }

  const dlg = {
    product: $('#dlg-product'),
    fav: $('#dlg-fav'),
    cart: $('#dlg-cart'),
    lookup: $('#dlg-lookup'),
    notice: $('#dlg-notice'),
    filter: $('#dlg-filter'),
  };

  // ───────── 檔期計算 ─────────
  // 特殊檔期：固定檔期（例如過年）起日只能選開始日期、迄日固定、租金另計；禁止預約的日期租期不能碰到
  // （slotAt、rentOf、startProblem 跟後台 Code.gs 的 slotAt、rentFor、startProblem 是同一套規則，兩邊要一起改）
  const slotAt = start => periods.find(p => p.type === 'slot' && p.start === start) || null;
  const endOf = start => { const sl = slotAt(start); return sl ? sl.end : D.add(start, shop.rentalDays); };
  const rentOf = (p, start) => { const sl = start && slotAt(start); return sl ? Math.round(p.rent * sl.mult + sl.add) : p.rent; };
  const minStart = () => D.add(D.today(), shop.minLeadDays);
  const maxStart = () => D.add(D.today(), shop.maxAheadDays);
  // 日曆最遠可以翻到哪個月：平常的最多預約天數，或更遠的固定檔期
  const lastStart = () => periods.filter(p => p.type === 'slot').reduce((m, p) => (p.start > m ? p.start : m), maxStart());
  function startProblem(s) {
    if (s < minStart()) return 'soon';
    const sl = slotAt(s);
    if (sl) { if (sl.openDate && D.today() < sl.openDate) return 'notOpen'; }
    else if (s > maxStart()) return 'far';
    const end = endOf(s);
    const hit = periods.find(p => p !== sl && p.start <= end && s <= p.end);
    return hit ? (hit.type === 'block' ? 'blocked' : 'slot') : '';
  }
  const inWindow = s => !startProblem(s);
  // 延遲寄回：每天加收租金的 10%（跟後台 LATE_FEE_RATE、管理頁的延遲費算法一樣；過年等固定檔期用檔期租金）
  const LATE_FEE_RATE = 0.1;
  const lateFeeText = (p, start) => `延遲寄回：每天加收租金 10%（${money(Math.round(rentOf(p, start) * LATE_FEE_RATE))}／天），從押金扣除`;
  const priceNote = p => {
    const parts = [p.mult !== 1 ? `租金 × ${p.mult}` : '', p.add ? `每件加 ${money(p.add)}` : ''].filter(Boolean);
    return parts.length ? parts.join('，') : '租金不變';
  };
  // 商品頁日曆下方：列出還沒結束的特殊檔期（piece 有給的話直接算出這件的檔期租金）
  function periodNotesHTML(piece) {
    const list = periods.filter(p => p.end >= D.today());
    if (!list.length) return '';
    return `<ul class="period-notes">${list.map(p => p.type === 'slot'
      ? `<li><b>✦ ${esc(p.name)}</b>：${D.pretty(p.start)} 起 ～ ${D.pretty(p.end)} 止（固定檔期）<br>${piece ? `這件租金 ${money(rentOf(piece, p.start))}` : priceNote(p)}${p.openDate && D.today() < p.openDate ? `・<em>${D.pretty(p.openDate)} 開放預約</em>` : ''}</li>`
      : `<li><b>${esc(p.name)}</b>：${D.pretty(p.start)} ～ ${D.pretty(p.end)} 暫停租借，租期不能碰到這幾天</li>`).join('')}</ul>`;
  }
  // 同款同尺寸有 qty 件：每筆租借佔用一件 [起日, 迄日＋間隔天數]，同一天同時佔用的件數加上這次要借的 need 件不能超過 qty
  // （跟後台 Code.gs 的 canBook 是同一套算法，兩邊要一起改）
  function canBook(ranges, qty, start, end, gap, need) {
    need = need || 1;
    if (need > qty) return false;
    const lo = start;
    const hi = D.add(end, gap);
    const hits = (ranges || []).map(([bs, be]) => [bs, D.add(be, gap)]).filter(([bs, be]) => bs <= hi && lo <= be);
    if (hits.length + need <= qty) return true;
    const points = [];
    hits.forEach(([bs, be]) => { points.push([bs < lo ? lo : bs, 1]); points.push([be > hi ? hi : be, -1]); });
    points.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : b[1] - a[1]);
    let cur = 0;
    let max = 0;
    points.forEach(([, d]) => { cur += d; max = Math.max(max, cur); });
    return max + need <= qty;
  }
  const isFree = (id, start) => {
    const p = byId(id);
    return canBook(bookings[id], (p && p.qty) || 1, start, endOf(start), shop.gapDays);
  };
  const canStart = (ids, s) => inWindow(s) && ids.every(id => isFree(id, s));
  // 加租：這段期間最多還能借幾個
  const addonById = id => addons.find(a => a.id === id);
  function addonAvail(a, start) {
    for (let n = a.qty; n > 0; n--) if (canBook(addonBookings[a.id], a.qty, start, endOf(start), shop.gapDays, n)) return n;
    return 0;
  }
  const chosenAddons = () => Object.keys(state.addons).map(id => ({ a: addonById(id), qty: state.addons[id] })).filter(x => x.a && x.qty > 0);
  const addonsOk = start => chosenAddons().every(x => x.qty <= addonAvail(x.a, start));
  const byId = id => products.find(p => p.id === id);
  // 同品牌＋同名稱的多列＝同一款的不同尺寸（每個尺寸可以有好幾件，見 qty）
  let styles = [];
  const sizeNum = v => { const n = parseFloat(v); return isFinite(n) ? n : 9999; };
  function buildStyles() {
    const map = new Map();
    products.forEach(p => {
      const key = (p.brand || '') + '｜' + p.name;
      if (!map.has(key)) map.set(key, { key, brand: p.brand || '', name: p.name, images: [], pieces: [], colors: [], order: map.size });
      const st = map.get(key);
      st.pieces.push(p);
      (p.colors || []).forEach(c => { if (!st.colors.includes(c)) st.colors.push(c); });
      // 每款最多 5 張（後台也只給 5 張；這裡防同款不同尺寸各自填了圖片連結）
      (p.images || []).forEach(u => { if (!st.images.includes(u) && st.images.length < 5) st.images.push(u); });
    });
    styles = [...map.values()];
    styles.forEach(st => {
      st.pieces.sort((a, b) => sizeNum(a.size) - sizeNum(b.size) || String(a.size).localeCompare(String(b.size)));
      // 排序、租金區間用這款最便宜的尺寸（特殊檔期加價前的租金）
      st.rent = Math.min(...st.pieces.map(p => Number(p.rent) || 0));
    });
  }
  const styleOf = p => styles.find(st => st.pieces.includes(p));
  const fullName = p => (p.brand ? p.brand + ' ' : '') + p.name;
  const cartItems = () => state.cart.map(byId).filter(Boolean);

  // ───────── API ─────────
  async function apiGet(params) {
    if (DEMO) return demoApi(params);
    const res = await fetch(API_URL + '?' + new URLSearchParams(params));
    return res.json();
  }
  async function apiPost(body) {
    if (DEMO) return demoApi(body);
    // 用 text/plain 避免瀏覽器的 CORS 預檢，Apps Script 才收得到
    const res = await fetch(API_URL, { method: 'POST', body: JSON.stringify(body) });
    return res.json();
  }

  async function loadCatalog() {
    const r = await apiGet({ action: 'catalog' });
    if (!r.ok) throw new Error(r.error || '載入失敗');
    shop = r.shop;
    products = r.products || [];
    bookings = r.bookings || {};
    addons = r.addons || [];
    addonBookings = r.addonBookings || {};
    periods = r.periods || [];
    buildStyles();
    state.cart = state.cart.filter(id => byId(id));
    Object.keys(state.addons).forEach(id => { if (!addonById(id) || !state.cart.length) delete state.addons[id]; });
    if (state.start && !inWindow(state.start)) state.start = '';
    save();
  }

  // ───────── 圖片 ─────────
  const PLACEHOLDER_BG = ['#f4e3df', '#ece5da', '#e3e8df', '#ebe2ea', '#f3e8da'];
  function placeholder(p) {
    let h = 0;
    for (const ch of p.id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const bg = PLACEHOLDER_BG[h % PLACEHOLDER_BG.length];
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 300 400'><rect width='300' height='400' fill='${bg}'/>`
      + `<path d='M150 70 v14 M138 92 q12-12 24 0' stroke='#b9a08d' stroke-width='3' fill='none' stroke-linecap='round'/>`
      + `<path d='M122 100 L140 92 Q150 104 160 92 L178 100 L170 160 Q220 250 238 318 Q150 340 62 318 Q80 250 130 160 Z' fill='#fffdfa' opacity='.9'/>`
      + `<path d='M130 160 Q150 170 170 160' stroke='#e3b9b3' stroke-width='6' fill='none'/>`
      + `<path d='M228 108 l3 9 9 3 -9 3 -3 9 -3 -9 -9 -3 9 -3z M70 210 l2 6 6 2 -6 2 -2 6 -2 -6 -6 -2 6 -2z' fill='#c4a274' opacity='.7'/></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }
  const styleImg = st => st.images[0] || placeholder({ id: st.key });
  // 雲端硬碟的照片如果帶著網站網址（Referer）去要圖會被 Google 擋掉，所以不送 Referer
  const imgTag = (src, alt, key) => `<img src="${esc(src)}" alt="${esc(alt)}" loading="lazy" referrerpolicy="no-referrer" data-ph="${esc(key)}">`;
  // 圖片網址失效時換成預設圖
  document.addEventListener('error', e => {
    const img = e.target;
    if (img.tagName === 'IMG' && img.dataset.ph && !img.dataset.failed) {
      img.dataset.failed = '1';
      img.src = placeholder({ id: img.dataset.ph });
    }
  }, true);

  // ───────── 商品列表 ─────────
  // 依尺寸篩選：只列出有這個尺寸的款式，點進去時直接選好該尺寸
  const pieceOfSize = (st, size) => st.pieces.find(p => String(p.size) === size);
  function renderFilters() {
    const el = $('#filters');
    const sizes = [...new Set(products.map(p => String(p.size || '')).filter(Boolean))]
      .sort((a, b) => sizeNum(a) - sizeNum(b) || a.localeCompare(b));
    if (state.size && !sizes.includes(state.size)) state.size = '';
    el.hidden = sizes.length < 2;
    el.innerHTML = '<p class="filters-label"><span>Size</span><b>依尺寸挑選</b></p><div class="chips">'
      + ['', ...sizes].map(s => `<button type="button" class="chip${s ? '' : ' chip-all'}" data-filter="${esc(s)}" aria-pressed="${s === state.size}">${s ? esc(s) : '全部'}</button>`).join('')
      + '</div>';
  }

  // 商品卡片：愛心按鈕放在卡片按鈕外面（按鈕裡不能再放按鈕），疊在卡片右下角
  const cardHTML = (st, piece) => `
      <div class="card-wrap">
        <button type="button" class="card" data-product="${esc(st.key)}"${piece ? ` data-piece="${esc(piece.id)}"` : ''}>
          <div class="card-img">${imgTag(styleImg(st), st.name, st.key)}${st.pieces.some(p => state.cart.includes(p.id)) ? '<span class="card-badge">已加入</span>' : ''}</div>
          <div class="card-body">
            ${st.brand ? `<span class="card-brand">${esc(st.brand)}</span>` : ''}
            <span class="card-name">${esc(st.name)}</span>
          </div>
        </button>
        ${favBtn(st)}
      </div>`;

  // ───────── 排序與篩選 ─────────
  const PRICE_BANDS = [
    { key: 'a', label: '1,000 以下', test: r => r <= 1000 },
    { key: 'b', label: '1,001～1,500', test: r => r > 1000 && r <= 1500 },
    { key: 'c', label: '1,501～2,000', test: r => r > 1500 && r <= 2000 },
    { key: 'd', label: '2,001 以上', test: r => r > 2000 },
  ];
  const SORTS = [['', '預設排序'], ['asc', '租金：低到高'], ['desc', '租金：高到低']];
  const bandOf = key => PRICE_BANDS.find(b => b.key === key);
  // 顏色圓點：依名稱裡的字找色票，找不到就用中性色（名稱一樣會顯示）
  const SWATCHES = [
    ['酒紅', '#8e2a3c'], ['玫瑰', '#d98a94'], ['粉', '#f2c2cc'], ['紅', '#d9534f'], ['橘', '#f0a35e'], ['黃', '#f3d36b'],
    ['香檳', '#e8d3a9'], ['金', '#d4b26a'], ['杏', '#f1dcc2'], ['米', '#efe3cf'], ['奶', '#f6eddc'], ['白', '#ffffff'],
    ['綠', '#9cc59a'], ['水藍', '#b6d8ee'], ['藍', '#8fb3de'], ['紫', '#b9a3d6'], ['咖啡', '#9b7358'], ['棕', '#9b7358'],
    ['銀', '#cfd1d4'], ['灰', '#b5b5b5'], ['黑', '#333333'],
  ];
  const swatchOf = c => (SWATCHES.find(([k]) => c.includes(k)) || [, '#e7ddd3'])[1];
  const allColors = () => {
    const count = {};
    styles.forEach(st => st.colors.forEach(c => { count[c] = (count[c] || 0) + 1; }));
    return Object.keys(count).sort((a, b) => count[b] - count[a] || a.localeCompare(b, 'zh-Hant'));
  };
  const filterCount = () => (state.price ? 1 : 0) + state.colors.length;
  function visibleStyles() {
    const band = bandOf(state.price);
    const list = styles.filter(st => (!state.size || pieceOfSize(st, state.size))
      && (!band || band.test(st.rent))
      && (!state.colors.length || st.colors.some(c => state.colors.includes(c))));
    if (state.sort) list.sort((a, b) => (state.sort === 'asc' ? a.rent - b.rent : b.rent - a.rent) || a.order - b.order);
    return list;
  }

  function renderToolbar(n) {
    const el = $('#toolbar');
    el.hidden = !styles.length;
    if (!styles.length) return;
    const fc = filterCount();
    const tags = [];
    if (state.price) tags.push(`<button type="button" class="tag" data-unfilter="price">租金 ${esc(bandOf(state.price).label)}<span aria-hidden="true">×</span></button>`);
    state.colors.forEach(c => tags.push(`<button type="button" class="tag" data-unfilter="color" data-value="${esc(c)}"><i class="dot" style="background:${swatchOf(c)}"></i>${esc(c)}<span aria-hidden="true">×</span></button>`));
    el.innerHTML = `
      <div class="toolbar-row">
        <span class="result-count">共 <b>${n}</b> 款</span>
        <div class="toolbar-actions">
          <button type="button" class="tool-btn${fc ? ' is-on' : ''}" data-open="filter" aria-label="篩選${fc ? `（已選 ${fc} 項）` : ''}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4"/></svg><span class="tool-label">篩選</span>${fc ? `<span class="tool-badge">${fc}</span>` : ''}
          </button>
          <label class="tool-btn tool-sort${state.sort ? ' is-on' : ''}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M8 19l-3-3M8 19l3-3M16 19V5M16 5l-3 3M16 5l3 3"/></svg>
            <select id="sort" aria-label="排序">${SORTS.map(([v, t]) => `<option value="${v}"${v === state.sort ? ' selected' : ''}>${t}</option>`).join('')}</select>
          </label>
        </div>
      </div>
      ${tags.length ? `<div class="tags">${tags.join('')}<button type="button" class="link-btn" data-unfilter="all">清除全部</button></div>` : ''}`;
  }

  function renderGrid() {
    const grid = $('#grid');
    if (!styles.length) { renderToolbar(0); grid.innerHTML = '<p class="empty">目前沒有衣服，敬請期待 ✦</p>'; return; }
    const list = visibleStyles();
    renderToolbar(list.length);
    if (!list.length) {
      const why = filterCount() ? '符合篩選條件' : '';
      grid.innerHTML = `<div class="empty">目前沒有${state.size ? ` ${esc(state.size)} 號` : ''}${why}的衣服${filterCount() ? '<br><button type="button" class="btn" data-unfilter="all">清除篩選</button>' : ''}</div>`;
      return;
    }
    grid.innerHTML = list.map(st => cardHTML(st, state.size ? pieceOfSize(st, state.size) : null)).join('');
  }

  // 篩選面板：先在面板裡選好，按「顯示結果」才套用
  let draft = { price: '', colors: [] };
  function renderFilterPanel() {
    const bands = PRICE_BANDS.filter(b => styles.some(st => b.test(st.rent)));
    const colors = allColors();
    const matchN = styles.filter(st => (!state.size || pieceOfSize(st, state.size))
      && (!draft.price || bandOf(draft.price).test(st.rent))
      && (!draft.colors.length || st.colors.some(c => draft.colors.includes(c)))).length;
    dlg.filter.innerHTML = `
      <div class="dlg-head"><h2>篩選</h2><button type="button" class="dlg-close" data-close aria-label="關閉">×</button></div>
      <div class="dlg-body">
        <h3 class="sec-title">租金區間</h3>
        <div class="opt-list">${bands.map(b => `<button type="button" class="opt" data-draft-price="${b.key}" aria-pressed="${draft.price === b.key}">${esc(b.label)}</button>`).join('')}</div>
        <h3 class="sec-title">顏色 <small>可以選好幾個</small></h3>
        ${colors.length
          ? `<div class="opt-list">${colors.map(c => `<button type="button" class="opt" data-draft-color="${esc(c)}" aria-pressed="${draft.colors.includes(c)}"><i class="dot" style="background:${swatchOf(c)}"></i>${esc(c)}</button>`).join('')}</div>`
          : '<p class="hint">衣服還沒有設定顏色</p>'}
      </div>
      <div class="dlg-foot filter-foot">
        <button type="button" class="btn" id="filter-reset"${draft.price || draft.colors.length ? '' : ' disabled'}>清除</button>
        <button type="button" class="btn primary" id="filter-apply"${matchN ? '' : ' disabled'}>${matchN ? `顯示 ${matchN} 款` : '沒有符合的衣服'}</button>
      </div>`;
  }
  function openFilter() {
    draft = { price: state.price, colors: state.colors.slice() };
    renderFilterPanel();
    showModal(dlg.filter);
  }

  // ───────── 我的收藏 ─────────
  const HEART = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.6a4.3 4.3 0 0 1 7.5 2.7c0 5.6-7.5 10.2-7.5 10.2z"/></svg>';
  const isFav = key => state.favs.includes(key);
  const favBtn = st => `<button type="button" class="fav-btn" data-fav="${esc(st.key)}" aria-pressed="${isFav(st.key)}" aria-label="${isFav(st.key) ? '從我的收藏移除' : '加入我的收藏'}">${HEART}</button>`;

  function toggleFav(key) {
    const on = !isFav(key);
    state.favs = on ? [key].concat(state.favs) : state.favs.filter(k => k !== key);
    save();
    document.querySelectorAll('[data-fav]').forEach(b => {
      if (b.dataset.fav !== key) return;
      b.setAttribute('aria-pressed', on);
      b.setAttribute('aria-label', on ? '從我的收藏移除' : '加入我的收藏');
    });
    updateFavCount(on);
    if (dlg.fav.open) renderFavs();
    toast(on ? '已加入我的收藏' : '已從我的收藏移除');
  }

  function updateFavCount(bump) {
    const el = $('#fav-count');
    if (!el) return;
    const n = styles.length ? state.favs.filter(k => styles.some(st => st.key === k)).length : state.favs.length;
    el.textContent = n;
    el.classList.toggle('is-empty', !n);
    if (bump) { el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
  }

  function renderFavs() {
    // 下架的衣服不顯示（收藏紀錄先留著，之後重新上架會再出現）
    const list = state.favs.map(k => styles.find(st => st.key === k)).filter(Boolean);
    dlg.fav.innerHTML = `
      <div class="dlg-head"><h2>我的收藏</h2><button type="button" class="dlg-close" data-close aria-label="關閉">×</button></div>
      <div class="dlg-body">
        ${list.length
          ? `<p class="hint">共 ${list.length} 件。點衣服看尺寸和可租日期，再點一次 ♡ 就會移除。</p><div class="grid fav-grid">${list.map(st => cardHTML(st)).join('')}</div>`
          : `<div class="empty-state"><p>還沒有收藏的衣服<br><small>看到喜歡的衣服，點卡片右下角的 ♡ 就能收藏</small></p><button type="button" class="btn primary" data-close>去逛逛</button></div>`}
      </div>`;
  }

  function openFavs() {
    renderFavs();
    showModal(dlg.fav);
  }

  function updateCount(bump) {
    const el = $('#cart-count');
    el.textContent = state.cart.length;
    el.classList.toggle('is-empty', !state.cart.length);
    if (bump) { el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
  }

  // ───────── 日曆 ─────────
  function calendar(container, { isSelectable, isTaken, selected, onPick }) {
    let first = minStart();
    while (first < lastStart() && !isSelectable(first)) first = D.add(first, 1);
    let view = (selected || first).slice(0, 7);
    const firstView = D.today().slice(0, 7);
    const lastView = lastStart().slice(0, 7);
    function draw() {
      const [y, m] = view.split('-').map(Number);
      const startDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
      const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const selEnd = selected ? endOf(selected) : '';
      let cells = '<span></span>'.repeat(startDow);
      for (let d = 1; d <= days; d++) {
        const ds = `${view}-${String(d).padStart(2, '0')}`;
        const ok = isSelectable(ds);
        const sl = slotAt(ds);
        const blocked = periods.some(p => p.type === 'block' && p.start <= ds && ds <= p.end);
        const cls = ['day', ok ? 'ok' : '', !ok && isTaken && inWindow(ds) && isTaken(ds) ? 'taken' : '',
          sl ? 'slot' : '', sl && startProblem(ds) === 'notOpen' ? 'soon' : '', blocked ? 'blocked' : '',
          selected && ds === selected ? 'sel' : '',
          selected && ds > selected && ds <= selEnd ? 'range' : '',
          selected && ds === selEnd ? 'range-end' : ''].filter(Boolean).join(' ');
        const tip = sl ? `${sl.name}${sl.openDate && D.today() < sl.openDate ? `，${D.pretty(sl.openDate)} 開放預約` : ''}` : blocked ? '暫停租借' : '';
        cells += `<button type="button" class="${cls}" data-day="${ds}" ${ok ? '' : 'disabled'} aria-label="${ds}${tip ? ' ' + tip : ''}"${tip ? ` title="${esc(tip)}"` : ''}>${d}</button>`;
      }
      container.innerHTML = `
        <div class="cal">
          <div class="cal-head">
            <button type="button" class="cal-nav" data-nav="-1" ${view <= firstView ? 'disabled' : ''} aria-label="上個月">‹</button>
            <b>${y} 年 ${m} 月</b>
            <button type="button" class="cal-nav" data-nav="1" ${view >= lastView ? 'disabled' : ''} aria-label="下個月">›</button>
          </div>
          <div class="cal-dow">${[...'日一二三四五六'].map(x => `<span>${x}</span>`).join('')}</div>
          <div class="cal-grid">${cells}</div>
          <div class="cal-legend">
            <span><i style="background:var(--rose-deep)"></i>起日</span>
            <span><i style="background:var(--rose-soft)"></i>租借期間</span>
            <span><i style="background:#e6dcd3"></i>不可選</span>
            ${periods.some(p => p.type === 'slot') ? '<span><i class="lg-slot"></i>固定檔期起日</span>' : ''}
          </div>
        </div>`;
    }
    container.onclick = e => {
      const nav = e.target.closest('[data-nav]');
      if (nav && !nav.disabled) { view = D.addMonth(view, Number(nav.dataset.nav)); draw(); return; }
      const day = e.target.closest('[data-day]');
      if (day && !day.disabled) { selected = day.dataset.day; draw(); onPick(selected); }
    };
    draw();
  }

  function rangeText(start) {
    const sl = slotAt(start);
    return `<b>${D.pretty(start)}</b> 起 ～ <b>${D.pretty(endOf(start))}</b> 止${sl ? ` <span class="slot-tag">${esc(sl.name)}</span>` : ''}`;
  }

  // ───────── 商品詳情 ─────────
  function openProduct(key, pieceId) {
    const st = styles.find(x => x.key === key);
    if (!st) return;
    const imgs = st.images.length ? st.images : [placeholder({ id: st.key })];
    let piece = st.pieces.find(p => p.id === pieceId) || (st.pieces.length === 1 ? st.pieces[0] : null);
    dlg.product.innerHTML = `
      <div class="dlg-head"><h2>${esc(st.name)}</h2><div class="dlg-head-actions">${favBtn(st)}<button type="button" class="dlg-close" data-close aria-label="關閉">×</button></div></div>
      <div class="dlg-body">
        <div class="gallery-main">${imgTag(imgs[0], st.name, st.key)}</div>
        ${imgs.length > 1 ? `<div class="thumbs">${imgs.map((src, i) => `<button type="button" data-thumb="${i}" aria-current="${i === 0}">${imgTag(src, st.name, st.key)}</button>`).join('')}</div>` : ''}
        ${st.brand ? `<p class="p-brand">${esc(st.brand)}</p>` : ''}
        <h3 class="p-title">${esc(st.name)}</h3>
        <h3 class="sec-title">選擇尺寸</h3>
        <div class="sizes">${st.pieces.map(p => `<button type="button" class="chip" data-size="${esc(p.id)}" aria-pressed="${p === piece}">${esc(p.size || p.id)}</button>`).join('')}</div>
        <div id="p-detail"></div>
      </div>
      <div class="dlg-foot">
        <button type="button" class="btn primary block" id="p-add"></button>
      </div>`;

    const drawDetail = () => {
      const el = $('#p-detail', dlg.product);
      const btn = $('#p-add', dlg.product);
      if (!piece) {
        el.innerHTML = '<p class="hint" style="margin-top:10px">選擇尺寸後，會顯示租金、押金與可租借日期。</p>';
        btn.disabled = true;
        btn.textContent = '請先選擇尺寸';
        return;
      }
      btn.dataset.id = piece.id;
      // 租借清單不能改日期，所以日期在商品頁就要選好；清單裡已有衣服時，日期固定為清單的期間
      const locked = !!state.start && cartItems().some(x => x.id !== piece.id);
      el.innerHTML = `
        <div class="price-row" style="margin-top:14px">
          <div class="rent" id="p-rent"><span>租金（每次）</span><b>${money(piece.rent)}</b></div>
          <div><span>押金</span><b>${money(piece.deposit)}</b></div>
        </div>
        <p class="hint late-fee" id="p-late">${lateFeeText(piece, state.start)}</p>
        <h3 class="sec-title">選擇租借日期</h3>
        <p class="hint">${locked ? '同一張訂單的租借期間相同，已固定為租借清單的日期。要換日期，請先移除清單裡的衣服。' : `點選起日，迄日自動為起日＋${shop.rentalDays} 天。`}</p>
        ${locked ? '' : `<p class="hint rush-hint">最快可預約 ${D.pretty(minStart())}。想要更早的日期，請先私訊${lineLink()} 客服小幫手詢問${shop.rushFee ? `（急件加收 ${money(shop.rushFee)}）` : ''}。</p>`}
        <div id="p-cal"></div>
        ${periodNotesHTML(piece)}
        <div id="p-status"></div>
        <div id="p-addons"></div>`;
      const p = piece;
      const showStatus = () => {
        const box = $('#p-status', dlg.product);
        const free = !!state.start && canStart([p.id], state.start);
        // 選到固定檔期時，租金換成檔期租金
        const sl = state.start && slotAt(state.start);
        $('#p-rent', dlg.product).innerHTML = `<span>租金（${sl ? esc(sl.name) : '每次'}）</span><b>${money(rentOf(p, state.start))}</b>`;
        $('#p-late', dlg.product).innerHTML = lateFeeText(p, state.start);
        if (state.cart.includes(p.id)) { btn.disabled = false; btn.textContent = '已在清單・前往結帳'; }
        else { btn.disabled = !free; btn.textContent = free ? '加入租借清單' : state.start ? '這段期間無法租借' : '請先選擇租借日期'; }
        if (!state.start) { box.innerHTML = ''; renderAddonPicker(); return; }
        box.innerHTML = `<div class="range-box">${rangeText(state.start)}
          <div class="status-line ${free ? 'ok' : 'bad'}">${free ? '✓ 這段期間可以租借' : locked ? '✕ 這個尺寸在租借清單的期間已被預約' : '✕ 這個尺寸在這段期間已被預約，請換日期或尺寸'}</div></div>`;
        renderAddonPicker();
      };
      calendar($('#p-cal', dlg.product), {
        isSelectable: d => locked ? d === state.start : canStart([p.id], d),
        isTaken: d => !isFree(p.id, d),
        selected: state.start && (locked || canStart([p.id], state.start)) ? state.start : '',
        onPick: d => { if (locked) return; state.start = d; save(); showStatus(); },
      });
      showStatus();
    };
    drawDetail();

    dlg.product.onclick = e => {
      const t = e.target.closest('[data-thumb]');
      if (t) {
        $('.gallery-main', dlg.product).innerHTML = imgTag(imgs[Number(t.dataset.thumb)], st.name, st.key);
        dlg.product.querySelectorAll('[data-thumb]').forEach(b => b.setAttribute('aria-current', b === t));
        return;
      }
      const step = e.target.closest('[data-addon-step]');
      if (step) { stepAddon(step.closest('[data-addon]').dataset.addon, Number(step.dataset.addonStep)); return; }
      const sz = e.target.closest('[data-size]');
      if (sz) {
        piece = st.pieces.find(p => p.id === sz.dataset.size);
        dlg.product.querySelectorAll('[data-size]').forEach(b => b.setAttribute('aria-pressed', b === sz));
        drawDetail();
      }
    };
    showModal(dlg.product);
  }

  // 商品頁的加租配件：選好日期才知道這段期間還剩幾個；選的數量整張訂單共用
  function renderAddonPicker() {
    const box = $('#p-addons', dlg.product);
    if (!box) return;
    if (!addons.length) { box.innerHTML = ''; return; }
    if (!state.start) {
      box.innerHTML = '<h3 class="sec-title">加租配件</h3><p class="hint">選好租借日期後，可以加租配件。</p>';
      return;
    }
    box.innerHTML = `<h3 class="sec-title">加租配件（選填）</h3>
      <p class="hint">跟衣服一起寄出、一起歸還；押金會跟衣服的押金一起退還。</p>
      <div class="addon-list">${addons.map(a => {
        const avail = addonAvail(a, state.start);
        const n = Math.min(state.addons[a.id] || 0, avail);
        return `<div class="addon${avail ? '' : ' off'}" data-addon="${esc(a.id)}">
          <button type="button" class="addon-photo" data-addon-photo="${esc(a.id)}" aria-label="放大看 ${esc(a.name)} 的照片">${imgTag(a.images[0] || placeholder({ id: a.id }), a.name, a.id)}${a.images.length > 1 ? `<span>${a.images.length}</span>` : ''}</button>
          <div class="addon-info"><b>${esc(a.name)}</b><span>${money(a.price)} / 個</span>${a.deposit ? `<small>押金 ${money(a.deposit)} / 個</small>` : ''}<small>${avail ? `這段期間還可以借 ${avail} 個` : '這段期間已借完'}</small></div>
          <div class="stepper">
            <button type="button" data-addon-step="-1" aria-label="減少" ${n ? '' : 'disabled'}>−</button>
            <span>${n}</span>
            <button type="button" data-addon-step="1" aria-label="增加" ${n < avail ? '' : 'disabled'}>＋</button>
          </div>
        </div>`;
      }).join('')}</div>`;
  }

  // 加租配件的照片放大檢視：疊在商品頁／租借清單上面，多張照片可以左右切換
  const photoDlg = document.createElement('dialog');
  photoDlg.className = 'dlg photo-viewer';
  document.body.appendChild(photoDlg);
  function openAddonPhotos(id) {
    const a = addonById(id);
    if (!a) return;
    const imgs = a.images.length ? a.images : [placeholder({ id: a.id })];
    let i = 0;
    const draw = () => {
      photoDlg.innerHTML = `
        <div class="dlg-head"><h2>${esc(a.name)}</h2><button type="button" class="dlg-close" data-photo-close aria-label="關閉">×</button></div>
        <div class="photo-stage">
          ${imgTag(imgs[i], a.name, a.id)}
          ${imgs.length > 1 ? `
            <button type="button" class="photo-nav prev" data-photo-step="-1" aria-label="上一張">‹</button>
            <button type="button" class="photo-nav next" data-photo-step="1" aria-label="下一張">›</button>
            <span class="photo-count">${i + 1} / ${imgs.length}</span>` : ''}
        </div>
        <p class="photo-caption">${money(a.price)} / 個・跟衣服一起寄出、一起歸還</p>`;
    };
    photoDlg.onclick = e => {
      if (e.target === photoDlg || e.target.closest('[data-photo-close]')) { photoDlg.close(); return; }
      const step = e.target.closest('[data-photo-step]');
      if (step) { i = (i + Number(step.dataset.photoStep) + imgs.length) % imgs.length; draw(); }
    };
    // 手機上左右滑動切換
    let x0 = null;
    photoDlg.ontouchstart = e => { x0 = e.touches[0].clientX; };
    photoDlg.ontouchend = e => {
      if (x0 === null || imgs.length < 2) return;
      const dx = e.changedTouches[0].clientX - x0;
      x0 = null;
      if (Math.abs(dx) > 40) { i = (i + (dx < 0 ? 1 : -1) + imgs.length) % imgs.length; draw(); }
    };
    draw();
    showModal(photoDlg);
  }

  function stepAddon(id, d) {
    const a = addonById(id);
    if (!a || !state.start) return;
    const n = Math.max(0, Math.min((state.addons[id] || 0) + d, addonAvail(a, state.start)));
    if (n) state.addons[id] = n; else delete state.addons[id];
    save();
    renderAddonPicker();
    if (d > 0 && !state.cart.length) toast('記得把衣服加入租借清單，加租會一起送出');
  }

  function addToCart(id) {
    if (!state.cart.includes(id)) {
      state.cart.push(id);
      state.coupon = null;
      save();
      updateCount(true);
      renderGrid();
      toast('已加入租借清單');
      $('#p-add', dlg.product).textContent = '已在清單・前往結帳';
      return;
    }
    dlg.product.close();
    openCart();
  }

  // ───────── 租借清單／結帳 ─────────
  function openCart() {
    state.cartStep = 'cart';
    renderCart();
    showModal(dlg.cart);
  }

  // 「官方 LINE」「Facebook 社團」：後台設定有填網址就變成連結
  const extLink = (text, url) => url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${text}</a>` : `<b>${text}</b>`;
  const lineLink = () => extLink('官方 LINE', shop.lineUrl);
  const fbLink = () => extLink('Facebook 社團', shop.fbUrl);

  // 右上角的 LINE、FB、Threads 圖示：後台「設定」有填網址的才顯示
  // 官方標誌圖形取自 Simple Icons（CC0，simple-icons@13.21.0），顏色用各品牌官方色
  const SOCIAL = [
    ['lineUrl', '官方 LINE', '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#06C755" d="M19.365 9.863c.349 0 .63.285.63.631 0 .345-.281.63-.63.63H17.61v1.125h1.755c.349 0 .63.283.63.63 0 .344-.281.629-.63.629h-2.386c-.345 0-.627-.285-.627-.629V8.108c0-.345.282-.63.63-.63h2.386c.346 0 .627.285.627.63 0 .349-.281.63-.63.63H17.61v1.125h1.755zm-3.855 3.016c0 .27-.174.51-.432.596-.064.021-.133.031-.199.031-.211 0-.391-.09-.51-.25l-2.443-3.317v2.94c0 .344-.279.629-.631.629-.346 0-.626-.285-.626-.629V8.108c0-.27.173-.51.43-.595.06-.023.136-.033.194-.033.195 0 .375.104.495.254l2.462 3.33V8.108c0-.345.282-.63.63-.63.345 0 .63.285.63.63v4.771zm-5.741 0c0 .344-.282.629-.631.629-.345 0-.627-.285-.627-.629V8.108c0-.345.282-.63.63-.63.346 0 .628.285.628.63v4.771zm-2.466.629H4.917c-.345 0-.63-.285-.63-.629V8.108c0-.345.285-.63.63-.63.348 0 .63.285.63.63v4.141h1.756c.348 0 .629.283.629.63 0 .344-.282.629-.629.629M24 10.314C24 4.943 18.615.572 12 .572S0 4.943 0 10.314c0 4.811 4.27 8.842 10.035 9.608.391.082.923.258 1.058.59.12.301.079.766.038 1.08l-.164 1.02c-.045.301-.24 1.186 1.049.645 1.291-.539 6.916-4.078 9.436-6.975C23.176 14.393 24 12.458 24 10.314"/></svg>'],
    ['fbUrl', 'Facebook 社團', '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#0866FF" d="M9.101 23.691v-7.98H6.627v-3.667h2.474v-1.58c0-4.085 1.848-5.978 5.858-5.978.401 0 .955.042 1.468.103a8.68 8.68 0 0 1 1.141.195v3.325a8.623 8.623 0 0 0-.653-.036 26.805 26.805 0 0 0-.733-.009c-.707 0-1.259.096-1.675.309a1.686 1.686 0 0 0-.679.622c-.258.42-.374.995-.374 1.752v1.297h3.919l-.386 2.103-.287 1.564h-3.246v8.245C19.396 23.238 24 18.179 24 12.044c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.628 3.874 10.35 9.101 11.647Z"/></svg>'],
    ['threadsUrl', 'Threads', '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#000000" d="M12.186 24h-.007c-3.581-.024-6.334-1.205-8.184-3.509C2.35 18.44 1.5 15.586 1.472 12.01v-.017c.03-3.579.879-6.43 2.525-8.482C5.845 1.205 8.6.024 12.18 0h.014c2.746.02 5.043.725 6.826 2.098 1.677 1.29 2.858 3.13 3.509 5.467l-2.04.569c-1.104-3.96-3.898-5.984-8.304-6.015-2.91.022-5.11.936-6.54 2.717C4.307 6.504 3.616 8.914 3.589 12c.027 3.086.718 5.496 2.057 7.164 1.43 1.783 3.631 2.698 6.54 2.717 2.623-.02 4.358-.631 5.8-2.045 1.647-1.613 1.618-3.593 1.09-4.798-.31-.71-.873-1.3-1.634-1.75-.192 1.352-.622 2.446-1.284 3.272-.886 1.102-2.14 1.704-3.73 1.79-1.202.065-2.361-.218-3.259-.801-1.063-.689-1.685-1.74-1.752-2.964-.065-1.19.408-2.285 1.33-3.082.88-.76 2.119-1.207 3.583-1.291a13.853 13.853 0 0 1 3.02.142c-.126-.742-.375-1.332-.75-1.757-.513-.586-1.308-.883-2.359-.89h-.029c-.844 0-1.992.232-2.721 1.32L7.734 7.847c.98-1.454 2.568-2.256 4.478-2.256h.044c3.194.02 5.097 1.975 5.287 5.388.108.046.216.094.321.142 1.49.7 2.58 1.761 3.154 3.07.797 1.82.871 4.79-1.548 7.158-1.85 1.81-4.094 2.628-7.277 2.65Zm1.003-11.69c-.242 0-.487.007-.739.021-1.836.103-2.98.946-2.916 2.143.067 1.256 1.452 1.839 2.784 1.767 1.224-.065 2.818-.543 3.086-3.71a10.5 10.5 0 0 0-2.215-.221z"/></svg>'],
  ];
  function renderSocial() {
    const el = $('#social-links');
    if (!el || !shop) return;
    el.innerHTML = SOCIAL.filter(([k]) => shop[k])
      .map(([k, label, svg]) => `<a class="social-btn" href="${esc(shop[k])}" target="_blank" rel="noopener" aria-label="${label}" title="${label}">${svg}</a>`).join('');
  }

  // 租借清單下方的說明
  function cartNotesHTML() {
    return `<ul class="cart-notes">
      ${shop.shippingFee ? '' : '<li>租金已包含來回運費。</li>'}
      <li>歸還的衣服經確認無污損後，押金將於 3 個工作天內全額退還至您的帳戶。</li>
    </ul>`;
  }

  function summaryHTML(items, coupon) {
    const rent = items.reduce((a, p) => a + rentOf(p, state.start), 0);
    const dep = items.reduce((a, p) => a + p.deposit, 0);
    const sl = state.start && slotAt(state.start);
    const ship = shop.shippingFee || 0;
    const off = coupon ? coupon.discount : 0;
    const extra = chosenAddons();
    const addonSum = extra.reduce((s, x) => s + x.a.price * x.qty, 0);
    const addonDep = extra.reduce((s, x) => s + (x.a.deposit || 0) * x.qty, 0);
    const depAll = dep + addonDep;
    return `<dl class="summary">
      <div><dt>租借期間</dt><dd>${state.start ? `${D.pretty(state.start)} ～ ${D.pretty(endOf(state.start))}` : '尚未選擇'}${sl ? `<br><span class="slot-tag">${esc(sl.name)}</span>` : ''}</dd></div>
      <div><dt>租金（${items.length} 件${sl ? '・' + esc(sl.name) : ''}）</dt><dd>${money(rent)}</dd></div>
      ${off ? `<div class="discount"><dt>優惠碼 ${esc(coupon.code)}</dt><dd>− ${money(off)}</dd></div>` : ''}
      ${extra.length ? `<div><dt>加租（${extra.reduce((s, x) => s + x.qty, 0)} 個）</dt><dd>${money(addonSum)}</dd></div>` : ''}
      <div><dt>押金${addonDep ? '（含加租）' : ''}</dt><dd>${money(depAll)}</dd></div>
      ${ship ? `<div><dt>順豐運費</dt><dd>${money(ship)}</dd></div>` : ''}
      <div class="total"><dt>應付總額</dt><dd>${money(rent - off + addonSum + depAll + ship)}</dd></div>
    </dl>`;
  }

  // ───────── 優惠碼 ─────────
  function couponBoxHTML() {
    const c = state.coupon;
    return c
      ? `<div class="coupon-applied"><span>✓ 已套用 <b>${esc(c.code)}</b>：${esc(c.label)}${/^折 /.test(c.label) ? '' : `，折抵 ${money(c.discount)}`}</span><button type="button" class="link-btn" id="remove-coupon">移除</button></div>
        ${c.personal ? '<p class="hint coupon-note">這是個人專屬優惠碼，送出訂單時會核對電話。</p>' : ''}`
      : `<div class="coupon-row">
          <input name="coupon" autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="30" placeholder="請輸入優惠碼">
          <button type="button" class="btn" id="apply-coupon">套用</button>
        </div>
        <p class="form-error coupon-error" id="coupon-error" hidden></p>`;
  }

  function refreshCoupon() {
    const items = cartItems();
    $('#coupon-box', dlg.cart).innerHTML = couponBoxHTML();
    $('#order-summary', dlg.cart).innerHTML = summaryHTML(items, state.coupon);
  }

  // 在租借清單套用：還不知道電話，個人專屬的優惠碼先不核對電話，送出訂單時後台會再檢查一次
  async function applyCoupon() {
    const input = $('[name="coupon"]', dlg.cart);
    const code = String(input.value || '').trim();
    const errEl = $('#coupon-error', dlg.cart);
    const btn = $('#apply-coupon', dlg.cart);
    if (!code) { errEl.textContent = '請輸入優惠碼'; errEl.hidden = false; return; }
    btn.disabled = true;
    btn.textContent = '檢查中…';
    try {
      const r = await apiPost({ action: 'coupon', code, items: state.cart, startDate: state.start });
      if (!r.ok) throw new Error(r.error || '這個優惠碼不能使用');
      state.coupon = { code: r.code, label: r.label, discount: r.discount, personal: !!r.personal };
      refreshCoupon();
      toast('已套用優惠碼');
    } catch (e) {
      errEl.textContent = e.message || '網路不穩，請稍後再試';
      errEl.hidden = false;
      btn.disabled = false;
      btn.textContent = '套用';
    }
  }

  function renderCart() {
    const items = cartItems();
    const head = title => `<div class="dlg-head"><h2>${title}</h2><button type="button" class="dlg-close" data-close aria-label="關閉">×</button></div>`;
    if (!items.length) {
      dlg.cart.innerHTML = head('租借清單') + `<div class="dlg-body"><div class="empty-state"><p>清單裡還沒有衣服</p><button type="button" class="btn primary" data-close>去挑衣服</button></div></div>`;
      return;
    }
    const ids = items.map(p => p.id);
    if (state.start && !inWindow(state.start)) state.start = '';
    const allOk = !!state.start && canStart(ids, state.start) && addonsOk(state.start);

    if (state.cartStep === 'cart') {
      dlg.cart.innerHTML = head('租借清單') + `
        <div class="dlg-body">
          ${items.map(p => {
            const bad = state.start && !isFree(p.id, state.start);
            return `<div class="line ${bad ? 'bad' : ''}">
              ${imgTag(styleImg(styleOf(p)), p.name, styleOf(p).key)}
              <div class="line-info">
                ${p.brand ? `<span class="line-brand">${esc(p.brand)}</span>` : ''}
                <b>${esc(p.name)}</b>
                <span>${esc(p.size ? '尺寸 ' + p.size : p.id)}</span>
                <span>租金 ${money(rentOf(p, state.start))}・押金 ${money(p.deposit)}</span>
                ${bad ? '<em>這件在所選期間已被預約，請移除</em>' : ''}
              </div>
              <button type="button" class="icon-btn" data-remove="${esc(p.id)}">移除</button>
            </div>`;
          }).join('')}
          ${chosenAddons().map(({ a, qty }) => {
            const bad = state.start && qty > addonAvail(a, state.start);
            return `<div class="line addon-line ${bad ? 'bad' : ''}">
              <button type="button" class="addon-photo" data-addon-photo="${esc(a.id)}" aria-label="放大看 ${esc(a.name)} 的照片">${imgTag(a.images[0] || placeholder({ id: a.id }), a.name, a.id)}</button>
              <div class="line-info">
                <span class="line-brand">加租配件</span>
                <b>${esc(a.name)} × ${qty}</b>
                <span>加租 ${money(a.price * qty)}${a.deposit ? `・押金 ${money(a.deposit * qty)}` : ''}</span>
                ${bad ? '<em>這段期間不夠借了，請到商品頁減少數量或移除</em>' : ''}
              </div>
              <button type="button" class="icon-btn" data-remove-addon="${esc(a.id)}">移除</button>
            </div>`;
          }).join('')}
          ${state.start ? '' : '<p class="hint">還沒有選擇租借日期，請回到商品頁選好日期。</p>'}
          <div class="coupon-set"><span class="coupon-title">優惠碼（選填）</span><div id="coupon-box">${couponBoxHTML()}</div></div>
          <div id="order-summary">${summaryHTML(items, state.coupon)}</div>
          ${cartNotesHTML()}
        </div>
        <div class="dlg-foot">
          <button type="button" class="btn primary block" id="to-form" ${allOk ? '' : 'disabled'}>${allOk ? '確認，填寫收件資料' : !state.start ? '請先在商品頁選擇租借日期' : !canStart(ids, state.start) ? '有衣服在這段期間無法租借' : '加租配件數量不夠，請調整'}</button>
        </div>`;
      return;
    }

    // 填寫資料
    const f = state.form;
    dlg.cart.innerHTML = head('填寫收件資料') + `
      <form class="dlg-body form" id="order-form" novalidate>
        <label><span>姓名 <span class="req">*</span></span><input name="name" required maxlength="50" autocomplete="name" value="${esc(f.name)}"></label>
        <label><span>電話 <span class="req">*</span></span><input name="phone" type="tel" required inputmode="tel" maxlength="20" autocomplete="tel" placeholder="09xx-xxx-xxx" value="${esc(f.phone)}"><small>之後用這支電話查詢租借紀錄</small></label>
        <label><span>收件地址 <span class="req">*</span></span><input name="address" required maxlength="200" autocomplete="street-address" placeholder="收件地址，或順豐服務站名稱" value="${esc(f.address)}"></label>
        <label>備註<textarea name="note" rows="3" maxlength="500" placeholder="有其他需求，請寫在這裡">${esc(f.note)}</textarea><small>若有需要搭配髮飾，歡迎到 ${fbLink()} 挑選款式，私訊 ${lineLink()}，將有小幫手協助加單。</small></label>
        <fieldset class="refund-set">
          <legend>退押金帳戶 <span class="req">*</span></legend>
          <p class="hint">衣服歸還、確認無損後，押金會退到這個帳戶。</p>
          <div class="form-row">
            <label><span>銀行代碼</span><input name="refundBankCode" required inputmode="numeric" maxlength="3" placeholder="例如 013" value="${esc(f.refundBankCode)}"></label>
            <label><span>銀行名稱</span><input name="refundBank" required maxlength="50" placeholder="例如 國泰世華" value="${esc(f.refundBank)}"></label>
          </div>
          <label><span>帳號</span><input name="refundAccount" required inputmode="numeric" maxlength="30" autocomplete="off" placeholder="帳號數字"></label>
          <label><span>戶名</span><input name="refundHolder" required maxlength="50" value="${esc(f.refundHolder)}"></label>
        </fieldset>
        <input name="website" class="hp" tabindex="-1" autocomplete="off" aria-hidden="true">
        <label class="check"><input type="checkbox" name="agree" required> 我已閱讀並同意 <button type="button" class="link-btn" data-open="notice">租借須知</button></label>
        ${summaryHTML(items, state.coupon)}
        <p class="form-error" id="form-error" hidden></p>
      </form>
      <div class="dlg-foot foot-row">
        <button type="button" class="btn" id="to-cart">上一步</button>
        <button type="submit" class="btn primary" form="order-form" id="submit-order">送出訂單</button>
      </div>`;
    $('#order-form', dlg.cart).addEventListener('input', e => {
      // 退押金帳號不存在手機裡
      if (e.target.name && !['agree', 'website', 'refundAccount'].includes(e.target.name)) { state.form[e.target.name] = e.target.value; save(); }
    });
  }

  async function submitOrder(form) {
    const err = $('#form-error', dlg.cart);
    const fd = new FormData(form);
    const v = k => String(fd.get(k) || '').trim();
    const problem = !v('name') ? '請填寫姓名'
      : v('phone').replace(/\D/g, '').length < 8 ? '請填寫正確的電話號碼'
      : !v('address') ? '請填寫收件地址'
      : !/^\d{3}$/.test(v('refundBankCode')) ? '請填寫 3 碼的退押金銀行代碼'
      : !v('refundBank') ? '請填寫退押金的銀行名稱'
      : v('refundAccount').replace(/\D/g, '').length < 6 ? '請填寫正確的退押金帳號'
      : !v('refundHolder') ? '請填寫退押金帳戶的戶名'
      : !fd.get('agree') ? '請勾選同意租借須知' : '';
    if (problem) { err.textContent = problem; err.hidden = false; err.scrollIntoView({ block: 'nearest' }); return; }

    const btn = $('#submit-order', dlg.cart);
    btn.disabled = true;
    btn.textContent = '送出中…';
    err.hidden = true;
    try {
      const r = await apiPost({
        action: 'order',
        items: state.cart,
        startDate: state.start,
        customer: {
          name: v('name'), phone: v('phone'), address: v('address'), note: v('note'),
          refundBankCode: v('refundBankCode'), refundBank: v('refundBank'), refundAccount: v('refundAccount'), refundHolder: v('refundHolder'),
        },
        coupon: state.coupon ? state.coupon.code : '',
        addons: chosenAddons().map(x => ({ id: x.a.id, qty: x.qty })),
        website: v('website'),
      });
      if (!r.ok) throw new Error(r.error || '送出失敗，請稍後再試');
      const phone = v('phone');
      state.cart = [];
      state.addons = {};
      state.start = '';
      state.coupon = null;
      state.form = { name: v('name'), phone, address: v('address'), refundBankCode: v('refundBankCode'), refundBank: v('refundBank'), refundHolder: v('refundHolder') };
      rememberOrder(r.order.no, phone);
      updateCount();
      renderDone(r, phone);
      loadCatalog().then(renderGrid).catch(() => {});
    } catch (e) {
      err.textContent = e.message || '網路不穩，請稍後再試';
      err.hidden = false;
      btn.disabled = false;
      btn.textContent = '送出訂單';
      // 可能剛好被別人訂走，重新抓檔期
      loadCatalog().then(renderGrid).catch(() => {});
    }
  }

  function orderSummaryHTML(o) {
    return `<dl class="summary">
      <div><dt>租借期間</dt><dd>${D.pretty(o.startDate)} ～ ${D.pretty(o.endDate)}${o.period ? `<br><span class="slot-tag">${esc(o.period)}</span>` : ''}</dd></div>
      ${o.items.map(p => `<div><dt>${esc(fullName(p))}${p.size ? `（${esc(p.size)}）` : ''}</dt><dd>${p.rent != null ? money(p.rent) : ''}</dd></div>`).join('')}
      ${units(o.addons || []).map(a => `<div><dt>加租 ${esc(a.name)}</dt><dd>${money(a.price)}</dd></div>`).join('')}
      ${o.discount ? `<div class="discount"><dt>優惠碼 ${esc(o.coupon)}</dt><dd>− ${money(o.discount)}</dd></div>` : ''}
      <div><dt>押金${o.addonDeposit ? '（含加租）' : ''}</dt><dd>${money(o.depositTotal)}</dd></div>
      ${o.shipping ? `<div><dt>順豐運費</dt><dd>${money(o.shipping)}</dd></div>` : ''}
      <div class="total"><dt>應付總額</dt><dd>${money(o.total)}</dd></div>
    </dl>`;
  }

  // 付款方式下方：加入官方 LINE
  const lineHTML = () => `<p class="line-cta">付款或有任何問題，歡迎加入 ${lineLink()}，將有小幫手為您服務。</p>`;

  // 匯款期限：下單隔天 23:59
  const deadlineHTML = o => o.deadline && !o.remit ? `<p class="hint deadline">請於 <b>${esc(o.deadline)}</b> 前完成匯款並回報，逾期未回報的訂單將自動取消。</p>` : '';

  function paymentHTML(o, bank, phone) {
    // 後台「顯示匯款資訊」填「否」：不顯示帳號，改顯示付款說明；匯款後一樣要在這裡回報
    if (bank && bank.hidden) {
      return `<div class="pay-box">
      <h3>付款方式</h3>
      <p class="notice-text">${esc(bank.message || '我們會盡快與您聯繫，提供付款方式。')}</p>
      <p class="hint">應付總額 <span class="amount">${money(o.total)}</span></p>
      ${deadlineHTML(o)}
      ${reportFormHTML(o, phone)}
      ${lineHTML()}
    </div>`;
    }
    return `<div class="pay-box">
      <h3>匯款資訊</h3>
      <dl class="bank">
        <div><dt>銀行</dt><dd>${esc(bank.bankName)}（${esc(bank.bankCode)}）</dd></div>
        <div><dt>帳號</dt><dd><span class="mono">${esc(bank.account)}</span><button type="button" class="copy" data-copy="${esc(bank.account.replace(/\D/g, ''))}">複製</button></dd></div>
        <div><dt>戶名</dt><dd>${esc(bank.holder)}</dd></div>
        <div><dt>金額</dt><dd><span class="amount">${money(o.total)}</span><button type="button" class="copy" data-copy="${o.total}">複製</button></dd></div>
      </dl>
      ${deadlineHTML(o)}
      ${reportFormHTML(o, phone)}
      ${lineHTML()}
    </div>`;
  }

  // 匯款後回報：店家要看到回報才能確認收款
  function reportFormHTML(o, phone) {
    return `<form class="form report-form" data-no="${esc(o.no)}" data-phone="${esc(phone)}">
        <h4 class="report-title">匯款後，請回報匯款資料</h4>
        <label>匯款戶名<input name="name" required maxlength="50" placeholder="匯款人姓名"></label>
        <label>匯款銀行<input name="bank" required maxlength="50" placeholder="例如：國泰世華"></label>
        <div class="form-row">
          <label>匯款日期<input name="date" type="date" required value="${D.today()}" max="${D.today()}"></label>
          <label>匯款金額<input name="amount" inputmode="numeric" required value="${o.total}"></label>
        </div>
        <label>帳號後五碼<input name="last5" inputmode="numeric" maxlength="5" required placeholder="12345"></label>
        <button type="submit" class="btn primary block">送出匯款資料</button>
      </form>`;
  }

  function remitHTML(r) {
    return `<div class="remit-box">
      <div class="remit-head"><b>匯款回報</b><span class="status-badge ${r.confirmed ? 'ok' : ''}">${r.confirmed ? '已確認收款' : '待確認'}</span></div>
      <dl class="bank">
        <div><dt>戶名</dt><dd>${esc(r.name)}</dd></div>
        <div><dt>銀行</dt><dd>${esc(r.bank)}</dd></div>
        <div><dt>日期</dt><dd>${esc(r.date)}</dd></div>
        <div><dt>金額</dt><dd>${money(r.amount)}</dd></div>
        <div><dt>後五碼</dt><dd class="mono">${esc(r.last5)}</dd></div>
      </dl>
      ${r.confirmed ? '' : '<p class="hint">我們確認入帳後會更新狀態。</p>'}
    </div>`;
  }

  function renderDone(r, phone) {
    const o = r.order;
    dlg.cart.innerHTML = `
      <div class="dlg-head"><h2>預約成功</h2><button type="button" class="dlg-close" data-close aria-label="關閉">×</button></div>
      <div class="dlg-body">
        <div class="done-hero">
          <div class="check-icon">✓</div>
          <p class="hint">訂單編號</p>
          <p class="order-no">${esc(o.no)}</p>
          <p class="hint">請截圖保存。查詢租借紀錄時需要「電話＋訂單編號」。</p>
        </div>
        ${orderSummaryHTML(o)}
        ${paymentHTML(o, r.bank, phone)}
        <p class="hint" style="margin-top:14px">我們確認入帳後會盡快與您聯繫，並於起日前以順豐寄出。謝謝您 ✦</p>
      </div>
      <div class="dlg-foot"><button type="button" class="btn block" data-close>繼續逛逛</button></div>`;
    state.cartStep = 'done';
    dlg.cart.querySelector('.dlg-body').scrollTop = 0;
  }

  async function submitReport(form) {
    const fd = new FormData(form);
    const v = k => String(fd.get(k) || '').trim();
    const remit = { name: v('name'), bank: v('bank'), date: v('date'), amount: Number(v('amount').replace(/[^\d.]/g, '')), last5: v('last5') };
    const problem = !remit.name ? '請填寫匯款戶名'
      : !remit.bank ? '請填寫匯款銀行'
      : !remit.date ? '請選擇匯款日期'
      : !(remit.amount > 0) ? '請填寫匯款金額'
      : !/^\d{5}$/.test(remit.last5) ? '帳號後五碼請輸入 5 位數字' : '';
    if (problem) { toast(problem); return; }
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = '送出中…';
    try {
      const r = await apiPost({ action: 'report', orderNo: form.dataset.no, phone: form.dataset.phone, remit });
      if (!r.ok) throw new Error(r.error);
      const note = form.closest('.record') && form.closest('.record').querySelector('.notice-box');
      if (note) note.remove();
      form.outerHTML = remitHTML(Object.assign({ confirmed: false }, remit));
      toast('已收到您的匯款資料');
    } catch (e) {
      toast(e.message || '送出失敗，請稍後再試');
      btn.disabled = false;
      btn.textContent = '送出匯款資料';
    }
  }

  // ───────── 查詢租借紀錄 ─────────
  // 要「電話＋訂單編號」才查得到；在這台裝置下單的訂單會自動列出
  function openLookup() {
    const saved = state.orders.length;
    dlg.lookup.innerHTML = `
      <div class="dlg-head"><h2>查詢租借紀錄</h2><button type="button" class="dlg-close" data-close aria-label="關閉">×</button></div>
      <div class="dlg-body">
        ${saved ? '<div id="saved-result"><p class="hint">讀取中…</p></div><h3 class="sec-title">查詢其他訂單</h3>' : ''}
        <form class="form" id="lookup-form">
          <label>下單時填寫的電話<input name="phone" type="tel" required inputmode="tel" autocomplete="tel" placeholder="09xx-xxx-xxx" value="${esc(state.form.phone)}"></label>
          <label>訂單編號<input name="no" required autocapitalize="characters" autocomplete="off" spellcheck="false" placeholder="例如 SG1023-K7QF"><small>預約成功畫面上的編號。忘記的話請私訊我們。</small></label>
          <button type="submit" class="btn primary">查詢</button>
        </form>
        <div id="lookup-result"></div>
      </div>`;
    showModal(dlg.lookup);
    if (saved) loadSavedOrders();
  }

  async function loadSavedOrders() {
    const out = $('#saved-result', dlg.lookup);
    const results = await Promise.all(state.orders.map(s =>
      apiPost({ action: 'lookup', phone: s.phone, no: s.no }).then(r => ({ s, r })).catch(() => ({ s, r: null }))));
    // 後台查不到（例如訂單被刪掉）的就不再記住；網路錯誤的先留著
    const gone = results.filter(x => x.r && !x.r.ok).map(x => x.s);
    if (gone.length) { state.orders = state.orders.filter(s => !gone.includes(s)); save(); }
    const ok = results.filter(x => x.r && x.r.ok);
    if (!out) return;
    out.innerHTML = ok.length
      ? ok.map(x => recordHTML(x.r.orders[0], x.r.bank, x.s.phone)).join('')
      : `<p class="hint">${results.some(x => !x.r) ? '網路不穩，請稍後再試。' : '目前沒有可顯示的訂單。'}</p>`;
  }

  async function submitLookup(form) {
    const fd = new FormData(form);
    const phone = String(fd.get('phone') || '').trim();
    const no = String(fd.get('no') || '').trim().toUpperCase();
    const out = $('#lookup-result', dlg.lookup);
    if (phone.replace(/\D/g, '').length < 8) { out.innerHTML = '<p class="form-error" style="margin-top:12px">請輸入正確的電話號碼</p>'; return; }
    if (!/[0-9A-Z]{4}/.test(no.replace(/[^0-9A-Z]/g, ''))) { out.innerHTML = '<p class="form-error" style="margin-top:12px">請輸入訂單編號</p>'; return; }
    out.innerHTML = '<p class="hint" style="margin-top:12px">查詢中…</p>';
    try {
      const r = await apiPost({ action: 'lookup', phone, no });
      if (!r.ok) throw new Error(r.error);
      const o = r.orders[0];
      out.innerHTML = '<p class="hint" style="margin-top:16px">查詢成功</p>' + recordHTML(o, r.bank, phone);
    } catch (e) {
      out.innerHTML = `<p class="form-error" style="margin-top:12px">${esc(e.message || '查詢失敗，請稍後再試')}</p>`;
    }
  }

  // 付款通知裡的連結（#order=訂單編號&tel=電話）：直接打開查詢紀錄並查好這張訂單
  // 用 # 帶參數，不會傳到伺服器；打開後就從網址拿掉
  function openFromLink() {
    const h = new URLSearchParams(location.hash.slice(1));
    const no = (h.get('order') || '').trim(), tel = (h.get('tel') || '').trim();
    if (!no || !tel) return;
    history.replaceState(null, '', location.pathname + location.search);
    // 直接顯示這張訂單，不顯示查詢表單；查不到才改回一般的查詢畫面
    dlg.lookup.innerHTML = `
      <div class="dlg-head"><h2>我的訂單</h2><button type="button" class="dlg-close" data-close aria-label="關閉">×</button></div>
      <div class="dlg-body"><div id="link-result"><p class="hint">讀取中…</p></div></div>`;
    showModal(dlg.lookup);
    apiPost({ action: 'lookup', phone: tel, no }).then(r => {
      if (!r.ok) throw new Error(r.error);
      const out = $('#link-result', dlg.lookup);
      if (out) out.innerHTML = recordHTML(r.orders[0], r.bank, tel) + '<p class="hint" style="margin-top:16px;text-align:center"><button type="button" class="link-btn" data-open="lookup">查詢其他訂單</button></p>';
    }).catch(e => {
      openLookup();
      const form = $('#lookup-form', dlg.lookup);
      form.phone.value = tel;
      form.no.value = no;
      $('#lookup-result', dlg.lookup).innerHTML = `<p class="form-error" style="margin-top:12px">${esc(e.message || '查詢失敗，請稍後再試')}</p>`;
    });
  }

  // 寄出前可以修改姓名、電話、收件地址：帶入原本的資料，送出後以表單內容為準
  function contactFormHTML(o, phone) {
    const c = o.contact || {};
    return `<details class="contact-edit">
      <summary>修改收件資料</summary>
      <form class="form contact-form" data-no="${esc(o.no)}" data-phone="${esc(phone)}">
        <p class="hint">寄出前都可以修改，儲存後以下面的資料為準。</p>
        <label><span>姓名 <span class="req">*</span></span><input name="name" required maxlength="50" autocomplete="name" value="${esc(c.name)}"></label>
        <label><span>電話 <span class="req">*</span></span><input name="newPhone" type="tel" required inputmode="tel" maxlength="30" autocomplete="tel" value="${esc(c.phone || phone)}"><small>改了電話之後，查詢紀錄要用新的電話。</small></label>
        <label><span>收件地址 <span class="req">*</span></span><input name="address" required maxlength="200" autocomplete="street-address" placeholder="收件地址，或順豐服務站名稱" value="${esc(c.address)}"></label>
        <button type="submit" class="btn primary block">儲存修改</button>
      </form>
    </details>`;
  }

  async function submitContact(form) {
    const fd = new FormData(form);
    const v = k => String(fd.get(k) || '').trim();
    const data = { name: v('name'), newPhone: v('newPhone'), address: v('address') };
    if (!data.name || !data.newPhone || !data.address) { toast('姓名、電話、收件地址都要填寫'); return; }
    if (data.newPhone.replace(/\D/g, '').length < 8) { toast('請輸入正確的電話號碼'); return; }
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = '儲存中…';
    try {
      const no = form.dataset.no;
      const r = await apiPost(Object.assign({ action: 'updateContact', no, phone: form.dataset.phone }, data));
      if (!r.ok) throw new Error(r.error);
      // 電話改了的話，這台裝置記住的訂單也換成新電話
      const saved = state.orders.find(s => sameNo(s.no, no));
      if (saved) { saved.phone = r.phone; save(); }
      if (state.form.phone && state.form.phone.replace(/\D/g, '') === form.dataset.phone.replace(/\D/g, '')) { state.form.phone = r.phone; save(); }
      const fresh = await apiPost({ action: 'lookup', phone: r.phone, no });
      const card = form.closest('.record');
      if (fresh.ok && card) card.outerHTML = recordHTML(fresh.orders[0], fresh.bank, r.phone);
      const phoneChanged = r.phone.replace(/\D/g, '') !== form.dataset.phone.replace(/\D/g, '');
      toast(!r.changed ? '資料沒有變動' : phoneChanged ? '已修改，之後查詢請用新的電話' : '已修改收件資料');
    } catch (e) {
      toast(e.message || '儲存失敗，請稍後再試');
      btn.disabled = false;
      btn.textContent = '儲存修改';
    }
  }

  function recordHTML(o, bank, phone) {
    // 還沒回報匯款、或店家查無款項時，再顯示一次匯款資訊和回報表單
    const needPay = o.status === '待付款' && (!o.remit || o.payNote);
    return `<article class="record">
      <div class="record-head"><span>訂單 ${esc(o.no)}</span><span class="status-badge">${esc(o.status)}</span></div>
      <dl class="record-info">
        <div><dt>姓名</dt><dd>${esc(o.name)}</dd></div>
        <div><dt>電話</dt><dd>${esc(o.phone)}</dd></div>
        ${o.address ? `<div><dt>收件地址</dt><dd>${esc(o.address)}</dd></div>` : ''}
        ${o.period ? `<div><dt>檔期</dt><dd><span class="slot-tag">${esc(o.period)}</span></dd></div>` : ''}
        <div><dt>租借起日</dt><dd>${D.full(o.startDate)}</dd></div>
        <div><dt>截止日</dt><dd>${D.full(o.endDate)}</dd></div>
      </dl>
      ${feeHTML(o)}
      ${o.canEditContact ? contactFormHTML(o, phone) : ''}
      ${o.payNote && o.status === '待付款' ? `<div class="notice-box"><b>查帳結果</b><p>${esc(o.payNote)}</p><p class="hint">請確認後重新回報匯款資料，或私訊我們。</p></div>` : ''}
      ${needPay ? paymentHTML(o, bank, phone) : o.remit ? remitHTML(o.remit) : ''}
      ${progressHTML(o)}
    </article>`;
  }

  const units = list => list.flatMap(a => Array.from({ length: a.qty || 1 }, () => a)); // 加租一件一件列（訂 2 個就列兩行）
  // 費用明細：每一項的租金、押金，再列優惠、運費、加急費和應付總額
  function feeHTML(o) {
    const items = o.items || [], addons = o.addons || [], extras = o.extras || [];
    const sum = (list, f) => list.reduce((n, x) => n + (Number(f(x)) || 0), 0);
    const addonDep = sum(addons, a => (a.deposit || 0) * a.qty) + sum(extras, x => x.deposit);
    const itemDep = o.depositTotal != null ? o.depositTotal - addonDep : null;
    // 每件衣服的金額跟訂單合計對得上才分開列（特殊檔期價、之後改過價錢時合併成一行）
    const perItem = items.every(p => p.rent != null && p.deposit != null)
      && (o.rentTotal == null || sum(items, p => p.rent) === o.rentTotal)
      && (itemDep == null || sum(items, p => p.deposit) === itemDep);
    const nm = p => esc(fullName(p)) + (p.size ? `（${esc(p.size)}）` : '');
    const row = (name, rent, dep) => `<div class="fee-row"><span class="fee-name">${name}</span><span>${rent == null ? '' : money(rent)}</span><span>${dep == null ? '' : money(dep)}</span></div>`;
    const rows = perItem
      ? items.map(p => row(nm(p), p.rent, p.deposit))
      : [row(items.map(nm).join('<br>'), o.rentTotal, itemDep)];
    units(addons).forEach(a => rows.push(row(esc(a.name), a.price, a.deposit)));
    extras.forEach(x => rows.push(row(`${x.image ? `<a href="${esc(x.image)}" target="_blank" rel="noopener"><img src="${esc(x.image)}" alt="" referrerpolicy="no-referrer" loading="lazy"></a>` : ''}${esc([x.category, x.note].filter(Boolean).join('・'))}`, x.rent, x.deposit)));
    const rentAll = o.rentTotal != null ? o.rentTotal + (o.addonTotal || 0) : null;
    const extra = [
      o.discount ? `<div class="discount"><dt>優惠碼 ${esc(o.coupon)}</dt><dd>− ${money(o.discount)}</dd></div>` : '',
      o.shipping ? `<div><dt>順豐運費</dt><dd>${money(o.shipping)}</dd></div>` : '',
      o.rushFee ? `<div><dt>加急費</dt><dd>${money(o.rushFee)}</dd></div>` : '',
    ].join('');
    return `<h4 class="record-sec">費用明細</h4>
      <div class="fee-table">
        <div class="fee-row fee-head"><span class="fee-name">項目</span><span>租金</span><span>押金</span></div>
        ${rows.join('')}
        ${rentAll != null && o.depositTotal != null ? `<div class="fee-row fee-sub"><span class="fee-name">小計</span><span>${money(rentAll)}</span><span>${money(o.depositTotal)}</span></div>` : ''}
      </div>
      ${o.addon ? `<p class="hint pre fee-note">${esc(o.addon)}</p>` : ''}
      <dl class="summary fee-sum">${extra}<div class="total"><dt>應付總額</dt><dd>${money(o.total)}</dd></div></dl>
      ${o.depositTotal ? `<p class="hint fee-note">押金在衣服歸還、檢查無誤後退還。</p>` : ''}`;
  }

  // 出貨、歸還、退押金的進度
  function progressHTML(o) {
    const rows = [];
    if (o.tracking) rows.push(`<div><dt>順豐單號</dt><dd><span class="mono">${esc(o.tracking)}</span><button type="button" class="copy" data-copy="${esc(o.tracking)}">複製</button>${o.shippedAt ? `<br><small>${D.full(o.shippedAt)} 寄出</small>` : ''}</dd></div>`);
    if (o.extendFee) rows.push(`<div><dt>延期加收</dt><dd>${money(o.extendFee)}<br><small>會從押金扣除</small></dd></div>`);
    if (o.rushDeposit) rows.push(`<div><dt>加急費</dt><dd>${money(o.rushDeposit)}<br><small>急件，會從押金扣除</small></dd></div>`);
    if (o.returnedAt) rows.push(`<div><dt>歸還驗收</dt><dd>${!o.inspected ? `已收到衣服，檢查中<br><small>${D.full(o.returnedAt)} 收到</small>` : o.deduct ? `扣款 ${money(o.deduct)}<br><small class="pre">${esc(o.deductReason)}</small>` : '衣服完好，謝謝您 ✦'}</dd></div>`);
    // 退款日期＋轉出帳號後五碼，方便客戶對帳（舊資料沒有的話用系統記錄的時間）
    const refundNote = at => o.refundDate ? `<br><small>${D.full(o.refundDate)} 已退回您的帳戶${o.refundLast5 ? `<br>轉出帳號後五碼 ${esc(o.refundLast5)}` : ''}</small>` : at ? `<br><small>${D.full(at)} 已退回您的帳戶</small>` : '';
    if (o.refund != null) rows.push(`<div><dt>退押金</dt><dd><span class="amount">${money(o.refund)}</span>${refundNote(o.refundedAt)}</dd></div>`);
    else if (o.returnedAt && o.inspected) rows.push(`<div><dt>退押金</dt><dd>處理中，退款後會更新</dd></div>`);
    // 已付款後取消的訂單
    if (o.cancelRefund != null) rows.push(`<div><dt>取消退款</dt><dd><span class="amount">${money(o.cancelRefund)}</span>${o.cancelRefundedAt ? refundNote(o.cancelRefundedAt) : '<br><small>訂單已取消，退款處理中</small>'}</dd></div>`);
    return rows.length ? `<dl class="bank progress-box">${rows.join('')}</dl>` : '';
  }

  function openNotice() {
    dlg.notice.innerHTML = `
      <div class="dlg-head"><h2>租借須知</h2><button type="button" class="dlg-close" data-close aria-label="關閉">×</button></div>
      <div class="dlg-body">
        <p class="notice-text">${esc(shop ? shop.notice : '')}</p>
        ${shop ? `<p class="hint" style="margin-top:14px">租期：起日至迄日（起日＋${shop.rentalDays} 天）。最早可預約 ${shop.minLeadDays} 天後的日期。</p>` : ''}
      </div>`;
    showModal(dlg.notice);
  }

  // ───────── 共用 ─────────
  function showModal(d) { if (!d.open) d.showModal(); }

  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    // 有對話框開著時，提示要放進最上層的對話框才看得到
    const open = [...document.querySelectorAll('dialog[open]')].pop();
    (open || document.body).appendChild(el);
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast('已複製'); }
    catch (e) { toast(text); }
  }

  document.addEventListener('change', e => {
    if (e.target.id === 'sort') { state.sort = e.target.value; renderGrid(); }
  });

  document.addEventListener('click', e => {
    const t = e.target;
    if (t.tagName === 'DIALOG') { t.close(); return; } // 點背景關閉
    const el = t.closest('[data-close],[data-open],[data-filter],[data-unfilter],[data-draft-price],[data-draft-color],#filter-reset,#filter-apply,[data-fav],[data-product],[data-remove],[data-remove-addon],[data-addon-photo],[data-copy],#p-add,#to-form,#to-cart,#apply-coupon,#remove-coupon');
    if (!el) return;
    if (el.matches('[data-close]')) { el.closest('dialog').close(); return; }
    if (el.matches('[data-open]')) {
      if (!shop) return;
      ({ cart: openCart, lookup: openLookup, notice: openNotice, fav: openFavs, filter: openFilter })[el.dataset.open]();
      return;
    }
    if (el.matches('[data-filter]')) { state.size = el.dataset.filter; renderFilters(); renderGrid(); return; }
    if (el.matches('[data-unfilter]')) {
      const k = el.dataset.unfilter;
      if (k === 'price' || k === 'all') state.price = '';
      if (k === 'color') state.colors = state.colors.filter(c => c !== el.dataset.value);
      if (k === 'all') state.colors = [];
      renderGrid();
      return;
    }
    if (el.matches('[data-draft-price]')) { draft.price = draft.price === el.dataset.draftPrice ? '' : el.dataset.draftPrice; renderFilterPanel(); return; }
    if (el.matches('[data-draft-color]')) {
      const c = el.dataset.draftColor;
      draft.colors = draft.colors.includes(c) ? draft.colors.filter(x => x !== c) : draft.colors.concat(c);
      renderFilterPanel();
      return;
    }
    if (el.matches('#filter-reset')) { draft = { price: '', colors: [] }; renderFilterPanel(); return; }
    if (el.matches('#filter-apply')) {
      state.price = draft.price; state.colors = draft.colors.slice();
      dlg.filter.close(); renderGrid();
      $('#toolbar').scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (el.matches('[data-fav]')) { toggleFav(el.dataset.fav); return; }
    if (el.matches('[data-product]')) { openProduct(el.dataset.product, el.dataset.piece); return; }
    if (el.matches('[data-addon-photo]')) { openAddonPhotos(el.dataset.addonPhoto); return; }
    if (el.matches('[data-remove-addon]')) {
      delete state.addons[el.dataset.removeAddon];
      save(); renderCart();
      return;
    }
    if (el.matches('[data-remove]')) {
      state.cart = state.cart.filter(id => id !== el.dataset.remove);
      if (!state.cart.length) state.addons = {};
      state.coupon = null;
      save(); updateCount(); renderGrid(); renderCart();
      return;
    }
    if (el.matches('[data-copy]')) { copy(el.dataset.copy); return; }
    if (el.id === 'p-add') { addToCart(el.dataset.id); return; }
    if (el.id === 'apply-coupon') { applyCoupon(); return; }
    if (el.id === 'remove-coupon') { state.coupon = null; refreshCoupon(); return; }
    if (el.id === 'to-form') { state.cartStep = 'form'; renderCart(); return; }
    if (el.id === 'to-cart') { state.cartStep = 'cart'; renderCart(); }
  });

  // 租借清單的優惠碼欄按 Enter ＝ 套用
  document.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.name === 'coupon') { e.preventDefault(); applyCoupon(); }
  });

  document.addEventListener('submit', e => {
    const f = e.target;
    if (f.id === 'order-form') { e.preventDefault(); submitOrder(f); }
    else if (f.id === 'lookup-form') { e.preventDefault(); submitLookup(f); }
    else if (f.classList.contains('report-form')) { e.preventDefault(); submitReport(f); }
    else if (f.classList.contains('contact-form')) { e.preventDefault(); submitContact(f); }
  });

  // ───────── 啟動 ─────────
  // 大 logo 有一半以上捲到頁首後面時，頁首才顯示小洋裝圖示
  // （不等完全捲出畫面，商品少、頁面短的時候大 logo 可能永遠捲不完）
  function watchHeroLogo() {
    const header = $('.site-header');
    const hero = $('.hero-logo');
    if (!hero || !('IntersectionObserver' in window)) { header.classList.add('show-mark'); return; }
    new IntersectionObserver(([en]) => header.classList.toggle('show-mark', en.intersectionRatio < .5),
      { rootMargin: `-${header.offsetHeight}px 0px 0px 0px`, threshold: [0, .5, 1] }).observe(hero);
  }

  // 日期欄：點欄位任何地方就打開日曆，不用剛好點到日曆圖示
  document.addEventListener('click', e => {
    const d = e.target.closest('input[type="date"]');
    if (d && !d.disabled && d.showPicker) { try { d.showPicker(); } catch (err) { /* 有些瀏覽器不支援，維持原本行為 */ } }
  });

  async function init() {
    if (DEMO) $('#demo-banner').hidden = false;
    watchHeroLogo();
    try {
      await loadCatalog();
    } catch (e) {
      console.error(e);
      $('#grid').innerHTML = '<p class="error">衣服載入失敗，請稍後重新整理頁面。</p>';
      openFromLink();
      return;
    }
    renderFilters();
    renderGrid();
    renderSocial();
    updateCount();
    updateFavCount();
    const item = new URLSearchParams(location.search).get('item');
    if (item && byId(item)) openProduct(styleOf(byId(item)).key);
    openFromLink();
  }

  // ───────── 示範模式（還沒設定 API_URL 時使用）─────────
  function demoApi(req) {
    return new Promise(resolve => setTimeout(() => resolve(demoHandle(req)), 350));
  }
  const demoOrders = (() => {
    const t = D.today();
    return [{
      no: 'SG' + D.add(t, -20).slice(5).replace(/-/g, '') + '-K7QF', status: '已退押金', name: '陳小美', phone: '0912345678', address: '高雄市左營區博愛二路 2 號',
      startDate: D.add(t, -14), endDate: D.add(t, -9), items: [{ id: 'SG001', brand: '多霏', name: '粉漾微光', size: '80', rent: 600, deposit: 10000 }],
      rentTotal: 600, depositTotal: 10000, total: 10600, addon: '', remit: { name: '陳小美', bank: '國泰世華', date: D.add(t, -19), amount: 10600, last5: '24680', confirmed: true },
      tracking: 'SF1234567890', shippedAt: D.add(t, -16), returnedAt: D.add(t, -7), inspected: true, deduct: 0, refund: 10000, refundedAt: D.add(t, -6), refundDate: D.add(t, -6), refundLast5: '88123',
    }, {
      no: 'SG' + D.add(t, -2).slice(5).replace(/-/g, '') + '-M3XA', status: '已付款', name: '陳小美', phone: '0912345678', address: '高雄市左營區博愛二路 2 號',
      startDate: D.add(t, 40), endDate: D.add(t, 45), items: [{ id: 'SG005', brand: '多霏', name: '我的羅曼史', size: '90', rent: 600, deposit: 10000 }],
      rentTotal: 600, addonTotal: 150, depositTotal: 10000, coupon: 'WELCOME100', discount: 100, total: 10650, addon: '白色小皮鞋 15cm 借用',
      extras: [{ category: '髮飾', note: '珍珠髮箍', rent: 150, deposit: 0, image: '' }], remit: { name: '陳小美', bank: '中國信託', date: D.add(t, -1), amount: 10650, last5: '13579', confirmed: true },
    }];
  })();
  // 示範模式跟正式後台預設一樣：不顯示匯款帳號（要看有帳號的畫面，把 hidden 拿掉）
  const DEMO_SHOW_ADDONS = false;
  const DEMO_BANK = { hidden: true, message: '訂單成立後，我們會盡快與您聯繫，提供匯款方式與付款期限。請留意訊息，謝謝您 ✦', bankName: '範例銀行', bankCode: '000', account: '0000-0000-0000', holder: '蒔光衣櫥' };
  function demoHandle(req) {
    const t = D.today();
    if (req.action === 'catalog') {
      const extra = {};
      demoOrders.forEach(o => o.items.forEach(p => (extra[p.id] = extra[p.id] || []).push([o.startDate, o.endDate])));
      const base = {
        SG002: [[D.add(t, 9), D.add(t, 14)]],
        SG004: [[D.add(t, 5), D.add(t, 10)], [D.add(t, 24), D.add(t, 29)]],
      };
      const merged = {};
      [base, extra].forEach(m => Object.keys(m).forEach(k => { merged[k] = (merged[k] || []).concat(m[k]); }));
      return {
        ok: true,
        shop: {
          name: '蒔光衣櫥', rentalDays: 2, gapDays: 4, minLeadDays: 4, maxAheadDays: 90, shippingFee: 0, rushFee: 300, lineUrl: '', fbUrl: '',
          notice: '・請於下單隔天 23:59 前完成匯款並回報，逾期未回報的訂單將自動取消。\n・衣服會以順豐寄出，於租借起日前送達。\n・請於租借迄日當天以順豐寄回，包裹內會附上回寄說明。\n・押金於收到衣服並確認無損後全額退還。\n・如有難以清除的污漬或損壞，將視情況從押金扣除清潔或修補費用。\n・衣服皆已專業清洗，歸還前無須自行清洗。',
        },
        products: [
          { id: 'SG001', brand: '多霏', name: '粉漾微光', size: '80', qty: 1, rent: 600, deposit: 10000, images: ['images/rose-lace.jpg'], colors: ['粉色', '白色'] },
          { id: 'SG002', brand: '多霏', name: '粉漾微光', size: '90', qty: 2, rent: 600, deposit: 10000, images: [], colors: ['粉色', '白色'] },
          { id: 'SG003', brand: '多霏', name: '粉漾微光', size: '100', qty: 1, rent: 600, deposit: 10000, images: [], colors: ['粉色', '白色'] },
          { id: 'SG004', brand: '多霏', name: '我的羅曼史', size: '80', qty: 1, rent: 1200, deposit: 10000, images: ['images/lavender-garden.jpg'], colors: ['紫色'] },
          { id: 'SG005', brand: '多霏', name: '我的羅曼史', size: '90', qty: 1, rent: 1200, deposit: 10000, images: [], colors: ['紫色'] },
          { id: 'SG006', brand: '多霏', name: '我的羅曼史', size: '110', qty: 1, rent: 1200, deposit: 10000, images: [], colors: ['紫色'] },
        ],
        bookings: merged,
        // 跟正式後台預設一樣（設定「前台顯示加購」＝否）：前台不顯示加租；要看加租畫面把 DEMO_SHOW_ADDONS 改成 true
        addons: !DEMO_SHOW_ADDONS ? [] : [
          { id: 'AD001', name: '珍珠髮帶', qty: 2, price: 150, deposit: 300, images: [] },
          { id: 'AD002', name: '蕾絲頭紗', qty: 1, price: 200, deposit: 0, images: [] },
        ],
        periods: [
          { name: '過年檔（示範）', type: 'slot', start: D.add(t, 60), end: D.add(t, 68), openDate: '', mult: 1.5, add: 0 },
          { name: '順豐停運（示範）', type: 'block', start: D.add(t, 75), end: D.add(t, 78), openDate: '', mult: 1, add: 0 },
          { name: '春假檔（示範）', type: 'slot', start: D.add(t, 100), end: D.add(t, 106), openDate: D.add(t, 10), mult: 1, add: 200 },
        ],
        addonBookings: demoOrders.reduce((m, o) => {
          (o.addons || []).forEach(a => { for (let i = 0; i < a.qty; i++) (m[a.id] = m[a.id] || []).push([o.startDate, o.endDate]); });
          return m;
        }, { AD002: [[D.add(t, 9), D.add(t, 14)]] }),
      };
    }
    if (req.action === 'coupon' || (req.action === 'order' && req.coupon)) {
      // 示範優惠碼：WELCOME100（共用，折 100）、VIP9（限 0912345678，租金 9 折）
      const code = String((req.action === 'coupon' ? req.code : req.coupon) || '').toUpperCase().replace(/\s+/g, '');
      const rent = (req.items || []).map(byId).filter(Boolean).reduce((a, p) => a + rentOf(p, req.startDate), 0);
      const ph = String((req.customer && req.customer.phone) || req.phone || '').replace(/\D/g, '');
      let c = null;
      if (code === 'WELCOME100') c = { code, label: '折 NT$ 100', discount: Math.min(100, rent) };
      else if (code === 'VIP9') c = ph === '0912345678' || (req.action === 'coupon' && !ph) ? { code, label: '租金 9 折', discount: rent - Math.round(rent * 0.9), personal: true } : 'phone';
      if (!c) return { ok: false, error: '找不到這個優惠碼，請確認有沒有打錯。（示範模式可以試試 WELCOME100）' };
      if (c === 'phone') return { ok: false, error: '這個優惠碼不適用於這支電話。' };
      if (req.action === 'coupon') return Object.assign({ ok: true }, c);
      req.demoCoupon = c;
    }
    if (req.action === 'order') {
      const items = req.items.map(byId);
      const taken = items.filter(p => !isFree(p.id, req.startDate));
      if (taken.length) return { ok: false, error: `很抱歉，${taken.map(p => '「' + fullName(p) + '」').join('、')}在這段期間剛好被預約了。` };
      const rentTotal = items.reduce((a, p) => a + rentOf(p, req.startDate), 0);
      const extra = (req.addons || []).map(x => Object.assign({}, addonById(x.id), { qty: x.qty }));
      for (const a of extra) if (a.qty > addonAvail(addonById(a.id), req.startDate)) return { ok: false, error: `很抱歉，加租的「${a.name}」在這段期間不夠借了，請減少數量或移除。` };
      const addonTotal = extra.reduce((s, a) => s + a.price * a.qty, 0);
      const addonDeposit = extra.reduce((s, a) => s + (a.deposit || 0) * a.qty, 0);
      const depositTotal = items.reduce((a, p) => a + p.deposit, 0) + addonDeposit;
      const order = {
        no: 'SG' + t.slice(5).replace(/-/g, '') + '-' + Array.from({ length: 4 }, () => '23456789ABCDEFGHJKMNPQRSTUVWXYZ'[Math.floor(Math.random() * 31)]).join(''),
        status: '待付款', startDate: req.startDate, endDate: endOf(req.startDate), period: (slotAt(req.startDate) || {}).name || '',
        items: items.map(p => ({ id: p.id, brand: p.brand, name: p.name, size: p.size, rent: rentOf(p, req.startDate), deposit: p.deposit })),
        rentTotal, depositTotal, shipping: 0,
        coupon: req.demoCoupon ? req.demoCoupon.code : '', couponLabel: req.demoCoupon ? req.demoCoupon.label : '',
        discount: req.demoCoupon ? req.demoCoupon.discount : 0,
        addons: extra.map(a => ({ id: a.id, name: a.name, price: a.price, deposit: a.deposit, qty: a.qty })), addonTotal, addonDeposit,
        total: rentTotal - (req.demoCoupon ? req.demoCoupon.discount : 0) + addonTotal + depositTotal,
        deadline: (d => `${d.getMonth() + 1}/${d.getDate()} 23:59`)(new Date(Date.now() + 864e5)),
        name: req.customer.name, phone: req.customer.phone, address: req.customer.address, addon: '', remit: null,
      };
      demoOrders.push(order);
      return { ok: true, order, bank: DEMO_BANK };
    }
    const digits = x => String(x || '').replace(/\D/g, '');
    if (req.action === 'report') {
      const o = demoOrders.find(x => sameNo(x.no, req.orderNo) && digits(x.phone) === digits(req.phone));
      if (!o) return { ok: false, error: '查不到這筆訂單' };
      o.remit = Object.assign({ confirmed: false }, req.remit);
      o.payNote = '';
      return { ok: true };
    }
    if (req.action === 'updateContact') {
      const o = demoOrders.find(x => sameNo(x.no, req.no) && digits(x.phone) === digits(req.phone));
      if (!o) return { ok: false, error: '查不到這筆訂單' };
      if (!['待付款', '已付款'].includes(o.status)) return { ok: false, error: '這筆訂單已經寄出或結束，收件資料不能修改了。' };
      o.name = req.name; o.phone = req.newPhone; o.address = req.address;
      return { ok: true, phone: o.phone, changed: true };
    }
    // 跟正式後台一樣：要電話＋訂單編號都對，姓名、電話、地址遮掉一部分
    const o = demoOrders.find(x => sameNo(x.no, req.no) && digits(x.phone) === digits(req.phone));
    if (!o) return { ok: false, error: `查不到這筆訂單，請確認訂單編號與手機號碼。（示範模式可以試試 0912345678＋${demoOrders[1].no}）` };
    const mask = n => n.length <= 1 ? n : n.length === 2 ? n[0] + '*' : n[0] + '*'.repeat(n.length - 2) + n[n.length - 1];
    const ph = digits(o.phone);
    const view = Object.assign({}, o, {
      name: mask(o.name), phone: ph.slice(0, 4) + '-***-' + ph.slice(-3),
      address: o.address || '',
      canEditContact: ['待付款', '已付款'].includes(o.status),
      contact: ['待付款', '已付款'].includes(o.status) ? { name: o.name, phone: o.phone, address: o.address || '' } : null,
      remit: o.remit && Object.assign({}, o.remit, { name: mask(o.remit.name) }),
    });
    return { ok: true, orders: [view], bank: DEMO_BANK };
  }

  init();
})();
