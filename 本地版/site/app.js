/* 火焰纹章 · 封印之剑 —— 触屏操作层
 * 内核：EmulatorJS 4.2.3 + mGBA (WebAssembly)
 *
 * 交互原则：
 *   一次点击 = 一个动作，不双击、不补第二刀；
 *   点格子 / 点菜单项 → 直接写游戏内存状态，再用游戏自己的 A/B 确认。
 */
(function () {
  'use strict';

  const BTN = { A: 8, B: 0, L: 10, R: 11, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7 };
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let emu = null;
  let started = false;

  // 桌面浏览器（精确指针、无触摸）走 PC 布局
  const isDesktop = !!(window.matchMedia && window.matchMedia('(hover:hover) and (pointer:fine)').matches) && !('ontouchstart' in window);
  if (isDesktop) document.body.classList.add('desktop');

  // EJS 会去 CDN 检查版本，离线时该 Promise 会失败，这里静默掉
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    const s = (r && (r.message || String(r))) || '';
    if (s.includes('emulatorjs.org') || s.includes('Failed to fetch') || s.includes('Load failed')) e.preventDefault();
  });

  function resumeAudio() {
    try {
      const a = emu && emu.Module && emu.Module.SDL2 && emu.Module.SDL2.audio && emu.Module.SDL2.audio.audioContext;
      if (a && a.state === 'suspended') a.resume();
    } catch (e) {}
  }

  /* ---------------- 设置 ---------------- */
  const DEFAULTS = { volume: 50, hints: true, filter: 'gba' };
  let settings;
  try { settings = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('fe6.settings') || '{}')); }
  catch (e) { settings = Object.assign({}, DEFAULTS); }
  function saveSettings() { try { localStorage.setItem('fe6.settings', JSON.stringify(settings)); } catch (e) {} }

  /* ---------------- 简易 KV (IndexedDB) ---------------- */
  let dbPromise = null;
  function db() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('fe6-touch', 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv'); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }
  function kvSet(k, v) {
    return db().then((d) => new Promise((res, rej) => {
      const tx = d.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(v, k);
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    })).catch(() => {});
  }
  function kvGet(k) {
    return db().then((d) => new Promise((res, rej) => {
      const tx = d.transaction('kv', 'readonly');
      const r = tx.objectStore('kv').get(k);
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    })).catch(() => null);
  }

  /* ---------------- 提示 ---------------- */
  let toastTimer = null;
  function toast(msg, ms) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), ms || 1700);
  }

  /* ================= 输入 ================= */
  function sim(id, v) {
    if (!emu || !emu.gameManager) return;
    try { emu.gameManager.simulateInput(0, id, v); } catch (e) {}
  }
  // 按一下键：按下 hold 毫秒再松开。方向键要短（避免游戏连发），A/B 稍长（保证被采样）
  function pressKey(name, hold) {
    return new Promise((resolve) => {
      const id = BTN[name];
      if (!emu || !emu.gameManager || id === undefined) return resolve();
      sim(id, 1);
      setTimeout(() => { sim(id, 0); setTimeout(resolve, 8); }, Math.max(24, hold || 90));
    });
  }
  function keyDown(name) { const id = BTN[name]; if (id !== undefined && emu && emu.gameManager) sim(id, 1); }
  function keyUp(name) { const id = BTN[name]; if (id !== undefined && emu && emu.gameManager) sim(id, 0); }
  // 按住方向键直到 read() 变化（最多 maxMs），一变化立刻松开 —— 高亮几乎只闪一帧
  async function pressUntil(name, read, maxMs) {
    const before = read();
    keyDown(name);
    const t0 = performance.now();
    let now = before;
    while (performance.now() - t0 < (maxMs || 140)) {
      await sleep(5);
      now = read();
      if (now !== before) break;
    }
    keyUp(name);
    await sleep(30);                 // 让游戏至少看到一帧“松开”，否则下一次按会被当成按住连发
    return now !== before ? now : null;
  }
  // 兼容旧测试脚本的同步接口
  function press(name, ms) { pressKey(name, ms && ms > 150 ? ms : 100); }
  function pressRaw(name, ms) { pressKey(name, ms || 34); }

  /* ================= 内存直读（mGBA wasm 堆） ================= */
  const BMST = 0x0202AA08;          // gBmSt
  const ACTIVE_UNIT_PTR = 0x030044B0;
  let MEM = null;

  function heap() { return emu && emu.Module ? emu.Module.HEAPU8 : null; }

  function rd16(a) {
    const h = heap(), o = off(a);
    if (o < 0) return 0;
    const v = h[o] | (h[o + 1] << 8);
    return v >= 0x8000 ? v - 0x10000 : v;
  }
  function wr16(a, v) {
    const h = heap(), o = off(a);
    if (o < 0) return;
    h[o] = v & 0xff;
    h[o + 1] = (v >> 8) & 0xff;
  }
  function off(a) {
    if (!MEM) return -1;
    if (a >= 0x02000000 && a < 0x02040000) return MEM.w + (a - 0x02000000);
    if (a >= 0x03000000 && a < 0x03008000) return MEM.iw + (a - 0x03000000);
    return -1;
  }
  function u8(a) { const o = off(a); return o < 0 ? 0 : heap()[o]; }
  function u16(a) { const o = off(a); return o < 0 ? 0 : (heap()[o] | (heap()[o + 1] << 8)); }
  function u32(a) { const o = off(a); return o < 0 ? 0 : ((heap()[o] | (heap()[o + 1] << 8) | (heap()[o + 2] << 16) | (heap()[o + 3] << 24)) >>> 0); }

  // 在 wasm 堆里定位 IWRAM/EWRAM：用 IRQ 处理函数字节 + 0x03007FFC 指针双重校验
  function findMem() {
    const h = heap();
    if (!h) return null;
    const pat = [0x01, 0x33, 0xA0, 0xE3, 0x02, 0x3C, 0x83, 0xE2, 0x00, 0x20, 0x93, 0xE5];
    for (let i = 0; i + 12 < h.length; i++) {
      if (h[i] !== pat[0]) continue;
      let ok = true;
      for (let j = 1; j < 12; j++) { if (h[i + j] !== pat[j]) { ok = false; break; } }
      if (!ok) continue;
      const iw = i - 0x3790;
      if (iw <= 0 || iw + 0x8000 > h.length) continue;
      if (!(h[iw + 0x7FFC] === 0x90 && h[iw + 0x7FFD] === 0x37 && h[iw + 0x7FFE] === 0x00 && h[iw + 0x7FFF] === 0x03)) continue;
      const w = iw - 0x40000;
      if (w <= 0) continue;
      return { w: w, iw: iw };
    }
    return null;
  }

  function readCursor() {
    if (!MEM) MEM = findMem();
    if (!MEM) return null;
    return { x: rd16(BMST + 0x14), y: rd16(BMST + 0x16), camX: rd16(BMST + 0x0C), camY: rd16(BMST + 0x0E) };
  }

  // 与游戏内 SetMapCursorPosition() 保持一致：cursor / previous / sprite_target / sprite
  function writeCursor(x, y) {
    if (!MEM) MEM = findMem();
    if (!MEM) return false;
    wr16(BMST + 0x14, x); wr16(BMST + 0x16, y);
    wr16(BMST + 0x18, x); wr16(BMST + 0x1A, y);
    wr16(BMST + 0x1C, x * 16); wr16(BMST + 0x1E, y * 16);
    wr16(BMST + 0x20, x * 16); wr16(BMST + 0x22, y * 16);
    return true;
  }

  // 直接写光标到「单位所在格」再按 A，游戏的“光标下单位”缓存会错乱：
  // 上一个被指着的小人精灵会消失、错位。所以先写到旁边一格，再用方向键走一步进目标格。
  async function stepCursorTo(tx, ty) {
    const cur = readCursor();
    const dirs = [];
    if (cur) {
      if (cur.x < tx) dirs.push(['RIGHT', -1, 0]);
      else if (cur.x > tx) dirs.push(['LEFT', 1, 0]);
      if (cur.y < ty) dirs.push(['DOWN', 0, -1]);
      else if (cur.y > ty) dirs.push(['UP', 0, 1]);
    }
    for (const d of [['RIGHT', -1, 0], ['LEFT', 1, 0], ['DOWN', 0, -1], ['UP', 0, 1]]) {
      if (!dirs.some((x) => x[0] === d[0])) dirs.push(d);
    }
    for (const d of dirs) {
      const key = d[0], ax = tx + d[1], ay = ty + d[2];
      if (ax < 0 || ax > 63 || ay < 0 || ay > 63) continue;
      const c0 = readCursor();
      if (!(c0 && c0.x === ax && c0.y === ay)) { writeCursor(ax, ay); await sleep(34); }
      const ok = await pressUntil(key, () => {
        const c = readCursor();
        return c && c.x === tx && c.y === ty ? 1 : 0;
      }, 160);
      if (ok) return true;
    }
    return false;
  }

  // gBmSt.lock：菜单/对话等占用输入时为 1
  function lock() { return u8(BMST + 0x01); }
  // gBmSt.flags：bit0=有行动单位，bit1=正在选落点（移动范围已显示）
  function flags() { return u8(BMST + 0x04); }

  function mapReady() {
    if (!MEM) MEM = findMem();
    if (!MEM) return false;
    const mx = u16(BMST + 0x28), my = u16(BMST + 0x2A);
    const c = readCursor();
    return (mx + my) > 0 || !!(c && (c.x + c.y) > 0);
  }

  function activeUnitPtr() { return u32(ACTIVE_UNIT_PTR); }

  /* ---------------- 单位 ---------------- */
  const UNIT_ARRAYS = [
    [0x202AB78, 24, 'blue'],
    [0x202BCE8, 64, 'red'],
    [0x202CAF8, 30, 'green'],
    [0x202D098, 8, 'purple'],
  ];

  function readUnit(addr) {
    const h = heap(), o = off(addr);
    if (o < 0 || o + 0x14 >= h.length) return null;
    // 角色/职业两个指针必须在 ROM 区，用来过滤空槽与垃圾数据
    const pc = (h[o] | (h[o + 1] << 8) | (h[o + 2] << 16) | (h[o + 3] << 24)) >>> 0;
    const pd = (h[o + 4] | (h[o + 5] << 8) | (h[o + 6] << 16) | (h[o + 7] << 24)) >>> 0;
    if (!(pc >= 0x08000000 && pc < 0x0A000000) || !(pd >= 0x08000000 && pd < 0x0A000000)) return null;
    const id = h[o + 0x0B], hp = h[o + 0x11], mx = h[o + 0x10];
    const x = h[o + 0x0E], y = h[o + 0x0F], lv = h[o + 0x12];
    const state = h[o + 0x0C];
    if (!id || !hp || id > 200 || x > 62 || y > 62 || hp > 99 || mx > 99 || mx < hp || lv > 30) return null;
    return { addr: addr, id: id, x: x, y: y, hp: hp, mx: mx, lv: lv, state: state };
  }

  // 动态扫描全部单位：不依赖固定数组长度以外的数据（存档里单位会被搬地址）
  function findAllUnits() {
    if (!MEM) MEM = findMem();
    if (!MEM) return [];
    const out = [];
    for (const [addr, n, fac] of UNIT_ARRAYS) {
      let empty = 0;
      for (let i = 0; i < n; i++) {
        const u = readUnit(addr + i * 72);
        if (!u) { empty++; if (empty >= 3) break; continue; }
        empty = 0;
        u.fac = fac;
        out.push(u);
      }
    }
    return out;
  }

  function unitFactionAt(tx, ty) {
    const us = findAllUnits();
    let red = null;
    for (const u of us) {
      if (u.x !== tx || u.y !== ty) continue;
      if (u.fac === 'blue' || u.fac === 'green' || u.fac === 'purple') return u.fac;
      if (!red && u.fac === 'red') red = 'red';
    }
    return red;
  }

  function unitAt(tx, ty, fac) {
    const us = findAllUnits();
    for (const u of us) {
      if (u.x === tx && u.y === ty && (!fac || u.fac === fac)) return u;
    }
    return null;
  }

  function selectedUnit() {
    const p = activeUnitPtr();
    if (!p) return null;
    const u = readUnit(p);
    if (!u) return null;
    return u;
  }

  // 这个单位本回合还能行动吗（state 位：0x02=已移动/0x40=已行动）
  function canAct(u) { return u && (u.state & 0x42) === 0; }

  /* ---------------- 菜单（MenuProc） ---------------- */
  // rect@+0x2C，entries@+0x34，count@+0x60，active@+0x61；项 x@+0x2A、y@+0x2C、id@+0x3C
  function findMenus() {
    if (!MEM) MEM = findMem();
    if (!MEM) return [];
    const h = heap();
    const out = [];
    const wBase = MEM.w, iBase = MEM.iw;
    // 指针可能是 EWRAM 或 IWRAM
    const offOf = (p) => (p >= 0x02000000 && p < 0x02040000) ? wBase + (p - 0x02000000)
      : (p >= 0x03000000 && p < 0x03008000) ? iBase + (p - 0x03000000) : -1;
    const scan = (base, size, gbaBase) => {
      for (let o = 0; o + 0x64 < size; o += 2) {
        const cnt = h[base + o + 0x60];
        if (cnt < 1 || cnt > 11) continue;
        const act = h[base + o + 0x61];
        if (act >= cnt) continue;
        const rx = h[base + o + 0x2C], ry = h[base + o + 0x2D], rw = h[base + o + 0x2E], rh = h[base + o + 0x2F];
        if (rw < 3 || rw > 31 || rh < 2 || rh > 31 || rx > 31 || ry > 31) continue;
        const entries = [];
        let ok = true;
        for (let i = 0; i < cnt; i++) {
          const q = base + o + 0x34 + i * 4;
          const p = (h[q] | (h[q + 1] << 8) | (h[q + 2] << 16) | (h[q + 3] << 24)) >>> 0;
          const po = offOf(p);
          if (po < 0) { ok = false; break; }
          const ex = (h[po + 0x2A] | (h[po + 0x2B] << 8)) << 16 >> 16;
          const ey = (h[po + 0x2C] | (h[po + 0x2D] << 8)) << 16 >> 16;
          if (ex < -8 || ex > 40 || ey < -8 || ey > 30) { ok = false; break; }
          if (ex < rx - 2 || ex > rx + rw + 1 || ey < ry - 2 || ey > ry + rh + 1) { ok = false; break; }
          entries.push({ x: ex, y: ey, id: h[po + 0x3C] });
        }
        if (!ok) continue;
        out.push({ addr: gbaBase + o, rect: [rx, ry, rw, rh], entries: entries, active: act });
      }
    };
    scan(wBase, 0x40000, 0x02000000);
    scan(iBase, 0x8000, 0x03000000);
    return out;
  }

  // 用像素坐标判断点在菜单的第几行：项 y 是行顶（8px 单位）
  function menuRowAt(m, gy) {
    const es = m.entries.map((e, i) => ({ e: e, i: i })).sort((a, b) => a.e.y - b.e.y);
    for (let k = 0; k < es.length; k++) {
      const top = es[k].e.y * 8;
      const bot = k + 1 < es.length ? es[k + 1].e.y * 8 : top + 16;
      if (gy >= top - 4 && gy < bot) return es[k].i;
    }
    return -1;
  }
  // 点是否落在菜单里（gx/gy 是游戏像素，菜单矩形是 8px 单位）
  function pointInMenu(m, gx, gy) {
    return gx >= m.rect[0] * 8 && gx < (m.rect[0] + m.rect[2]) * 8 &&
      gy >= m.rect[1] * 8 && gy < (m.rect[1] + m.rect[3]) * 8;
  }
  function menuActive(addr) {
    const o = off(addr);
    return o < 0 ? -1 : heap()[o + 0x61];
  }
  // 只用方向键把高亮走到目标项：读 active → 判断目标在上/下 → 按住方向键，一变就松
  async function navToEntry(m, targetIdx) {
    for (let k = 0; k < 16; k++) {
      const cur = menuActive(m.addr);
      if (cur === targetIdx) return true;
      const rows = m.entries.map((e, i) => ({ i: i, y: e.y })).sort((a, b) => a.y - b.y);
      const curRow = rows.findIndex((r) => r.i === cur);
      const tgtRow = rows.findIndex((r) => r.i === targetIdx);
      if (curRow < 0 || tgtRow < 0) return false;
      const key = tgtRow > curRow ? 'DOWN' : 'UP';
      const now = await pressUntil(key, () => menuActive(m.addr), 420);
      if (now === null) return false;         // 按了没反应：停手，别乱按 A
    }
    return menuActive(m.addr) === targetIdx;
  }
  function menusFingerprint() {
    return lock() + '#' + findMenus().map((m) => m.addr + ':' + m.active + ':' + m.entries.map((e) => e.id).join('.')).join('|');
  }

  // 按一下方向键，看哪个菜单的 active 跟着变 —— 变了的就是当前真正在吃输入的菜单。
  // 变化一出现就立刻换反方向键恢复（同一 tick 内切键），高亮最多只偏离 1~2 帧。
  async function liveMenus() {
    const cands = findMenus();
    if (!cands.length) return [];
    const before = new Map(cands.map((m) => [m.addr, m.active]));
    const changed = () => findMenus().filter((m) => before.has(m.addr) && before.get(m.addr) !== m.active);
    for (const dir of ['DOWN', 'UP']) {
      const rev = dir === 'DOWN' ? 'UP' : 'DOWN';
      let hit = [];
      keyDown(dir);
      const t0 = performance.now();
      while (performance.now() - t0 < 150) { await sleep(5); hit = changed(); if (hit.length) break; }
      keyUp(dir);
      if (hit.length) {
        // 立刻反向恢复
        keyDown(rev);
        const t1 = performance.now();
        while (performance.now() - t1 < 200) { await sleep(5); if (changed().length === 0) break; }
        keyUp(rev);
        await sleep(24);               // 让游戏看到松开
        return hit;
      }
      await sleep(24);
    }
    return [];
  }

  /* ---- 用画面像素判断“哪个菜单真的画在屏幕上”：不用按键，零闪烁 ---- */
  let shotCanvas = null;
  let liveCache = { addr: 0, sig: '' };
  function menuSig(m) {
    return m.rect.join(',') + '|' + m.entries.map((e) => e.id + '@' + e.y).join(';');
  }
  async function framePixels() {
    try {
      if (!emu || !emu.gameManager || typeof emu.gameManager.screenshot !== 'function') return null;
      const raw = await emu.gameManager.screenshot();
      if (!raw) return null;
      const url = URL.createObjectURL(new Blob([raw], { type: 'image/png' }));
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
      if (!shotCanvas) { shotCanvas = document.createElement('canvas'); shotCanvas.width = 240; shotCanvas.height = 160; }
      const ctx = shotCanvas.getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, 240, 160);
      ctx.drawImage(img, 0, 0, 240, 160);
      URL.revokeObjectURL(url);
      return ctx.getImageData(0, 0, 240, 160).data;
    } catch (e) { return null; }
  }
  // 菜单框底色（深蓝）占比
  function menuBlueScore(d, m) {
    const x0 = m.rect[0] * 8 + 2, y0 = m.rect[1] * 8 + 2;
    const x1 = (m.rect[0] + m.rect[2]) * 8 - 2, y1 = (m.rect[1] + m.rect[3]) * 8 - 2;
    let hit = 0, tot = 0;
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
      const i = (y * 240 + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
      tot++;
      if (r < 90 && g > 80 && g < 140 && b > 130 && b < 200) hit++;
    }
    return tot ? hit / tot : 0;
  }
  // 菜单框的深色描边：在矩形上沿找一条几乎整行都黑的线
  function menuBorderScore(d, m) {
    const x0 = m.rect[0] * 8 + 3, x1 = (m.rect[0] + m.rect[2]) * 8 - 3;
    const y0 = m.rect[1] * 8;
    let best = 0;
    for (let dy = 1; dy <= 8; dy++) {
      const y = y0 + dy;
      if (y < 0 || y > 159) continue;
      let dark = 0, tot = 0;
      for (let x = x0; x < x1; x += 2) {
        const i = (y * 240 + x) * 4;
        tot++;
        if (d[i] < 110 && d[i + 1] < 110 && d[i + 2] < 110) dark++;
      }
      const r = tot ? dark / tot : 0;
      if (r > best) best = r;
    }
    return best;
  }
  function areasOf(m) { return m.rect[2] * m.rect[3]; }
  // 菜单 proc 的 +0x00（脚本指针）：被释放的残留块会被清成 0，活着的 proc 一定非 0
  function procAlive(m) {
    const o = off(m.addr);
    if (o < 0) return false;
    const h = heap();
    return (h[o] | (h[o + 1] << 8) | (h[o + 2] << 16) | (h[o + 3] << 24)) !== 0;
  }
  // 这一行里有没有内容（物品图标/文字/数值都算），用来区分“有东西的行”和“空白行”
  function rowHasContent(d, x0, y0, x1, y1) {
    if (!d) return true;
    let n = 0;
    for (let y = y0 + 1; y < y1 - 1; y++) {
      for (let x = x0 + 4; x < x1 - 4; x++) {
        const i = (y * 240 + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
        const blue = r < 95 && g > 75 && g < 155 && b > 110 && b < 215;
        if (!blue) n++;
      }
    }
    return n >= 6;
  }
  // 交换界面（两块物品面板，没有 MenuProc）：第一阶段点有物品的行 = 拿起来；第二阶段点哪一格 = 放到哪一格
  let swapHeld = false;          // 手里是否已经拿着待放置的物品
  let swapCurAddr = 0;           // 交换界面“光标行号”的内存地址（0 未知，-1 试过但没找到）
  // 找光标行号：按一下 DOWN，看 EWRAM 里哪个字节 +1；再按 UP，看它是否回到原值
  async function findSwapCursor() {
    swapCurAddr = -1;
    try {
      const h = heap();
      const base = off(0x02000000);
      if (base < 0) return;
      const N = 0x40000;
      const s0 = h.slice(base, base + N);
      await pressKey('DOWN', 70); await sleep(400);
      const s1 = h.slice(base, base + N);
      await pressKey('UP', 70); await sleep(400);
      const s2 = h.slice(base, base + N);
      for (let i = 0; i < N; i++) {
        if (s1[i] === s0[i] + 1 && s1[i] >= 1 && s1[i] <= 6 && s2[i] === s0[i]) { swapCurAddr = 0x02000000 + i; return; }
      }
    } catch (e) { swapCurAddr = -1; }
  }
  async function swapTap(gx, gy) {
    const d = await framePixels();
    if (!d) return false;
    const cols = [];
    for (let x = 0; x < 240; x++) {
      let n = 0;
      for (let y = 60; y < 156; y += 2) {
        const i = (y * 240 + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
        if (r < 90 && g > 80 && g < 150 && b > 120 && b < 210) n++;
      }
      cols.push(n);
    }
    const segs = [];
    for (let x = 0; x < 240; x++) {
      if (cols[x] >= 18) {
        const s = segs[segs.length - 1];
        if (s && x - s.x1 <= 4) s.x1 = x; else segs.push({ x0: x, x1: x });
      }
    }
    const wide = segs.filter((s) => s.x1 - s.x0 >= 40);
    DBG.swapScan = { segs: segs.map((s) => [s.x0, s.x1]), wide: wide.map((s) => [s.x0, s.x1]) };
    if (wide.length !== 2) { swapHeld = false; return false; }
    const [pa, pb] = wide;
    // 两块面板必须并排、宽度接近、中间只隔一小段
    const wa = pa.x1 - pa.x0, wb = pb.x1 - pb.x0;
    if (Math.min(wa, wb) / Math.max(wa, wb) < 0.7) return false;
    if (pb.x0 - pa.x1 > 24) return false;
    const panels = [pa, pb];
    // 每块面板的蓝色起始行必须一致（同一排两栏）
    const topOf = (p) => {
      for (let y = 40; y < 120; y++) {
        let blue = 0;
        for (let x = p.x0; x <= p.x1; x += 2) {
          const i = (y * 240 + x) * 4;
          if (d[i] < 90 && d[i + 1] > 80 && d[i + 1] < 150 && d[i + 2] > 120 && d[i + 2] < 210) blue++;
        }
        if (blue > (p.x1 - p.x0) / 4) return y;
      }
      return -1;
    };
    const topA = topOf(pa), topB = topOf(pb);
    if (topA < 0 || topB < 0 || Math.abs(topA - topB) > 6) return false;
    if (topA < 55) return false;                 // 交换界面的两栏都在屏幕下半部分
    // 面板要足够高（连续蓝色行数 ≥ 60），普通菜单/属性栏会被排除
    for (const p of [pa, pb]) {
      let rows = 0;
      for (let y = topA; y < 160; y++) {
        let blue = 0;
        for (let x = p.x0; x <= p.x1; x += 2) {
          const i = (y * 240 + x) * 4;
          if (d[i] < 90 && d[i + 1] > 80 && d[i + 1] < 150 && d[i + 2] > 120 && d[i + 2] < 210) blue++;
        }
        if (blue > (p.x1 - p.x0) / 4) rows++;
      }
      if (rows < 60) return false;
    }
    const top = topA;
    const rowTop = top + 4, pitch = 16;
    // 手光标位置：扫“左栏边缘 / 右栏边缘 / 中间缝隙”，取白像素最多的那条
    let hand = { panel: -1, row: 0, n: 4 };
    const strips = [
      { p: 0, x0: panels[0].x0, x1: panels[0].x0 + 6 },
      { p: 1, x0: panels[1].x0, x1: panels[1].x0 + 6 },
    ];
    for (const s of strips) {
      for (let r = 0; r < 6; r++) {
        let n = 0;
        const y0 = rowTop + r * pitch, y1 = y0 + pitch;
        for (let y = y0; y < y1; y++) for (let x = s.x0; x <= s.x1; x++) if (isBright(d, x, y)) n++;
        if (n > hand.n) hand = { panel: s.p, row: r, n: n };
      }
    }
    const pi = gx <= panels[0].x1 ? 0 : 1;
    const row = Math.min(5, Math.max(0, Math.floor((gy - rowTop) / pitch)));
    const hasItem = (q, r) => rowHasContent(d, panels[q].x0, rowTop + r * pitch, panels[q].x1, rowTop + r * pitch + pitch);
    // 点在面板矩形外面（上下左右、两栏之间的缝）→ 直接 B
    {
      const p = panels[pi];
      const insideX = gx >= p.x0 - 3 && gx <= p.x1 + 3;
      const insideY = gy >= rowTop - 2 && gy <= rowTop + 5 * pitch + 2;
      if (!insideX || !insideY) {
        DBG.swap = { panels: panels.map((s) => [s.x0, s.x1]), top: top, tap: [pi, row], outside: true };
        await pressKey('B', 140);
        return true;
      }
    }
    const handRowNow = async () => {
      const dd = await framePixels();
      if (!dd) return { panel: -2, row: -1 };
      let best = { panel: -2, row: -1, n: 4 };
      for (const s of strips) {
        for (let r = 0; r < 6; r++) {
          let n = 0;
          const y0 = rowTop + r * pitch, y1 = y0 + pitch;
          for (let y = y0; y < y1; y++) for (let x = s.x0; x <= s.x1; x++) if (isBright(dd, x, y)) n++;
          if (n > best.n) best = { panel: s.p, row: r, n: n };
        }
      }
      return best;
    };
    // 规则：
    //  - 点到“有物品的行” = 选这件（如果手里正拿着别的，先按 B 放回去，再选你点的这件）
    //  - 点到“空位” = 手里拿着东西就放下（A），没拿就 B
    //  - 面板外 = B
    const onItem = hasItem(pi, row);
    if (!onItem && !swapHeld) {
      DBG.swap = { panels: panels.map((s) => [s.x0, s.x1]), top: top, tap: [pi, row], empty: true };
      await pressKey('B', 140);
      return true;
    }
    if (!onItem) {
      // 空位 + 手里有东西 → 直接放下
      DBG.swap = { panels: panels.map((s) => [s.x0, s.x1]), top: top, tap: [pi, row], drop: true };
      await pressKey('A', 200);
      swapHeld = false;
      return true;
    }
    // 点到有物品的行
    const trail = [];
    DBG.swap = { panels: panels.map((s) => [s.x0, s.x1]), top: top, hand: hand, tap: [pi, row], pick: true, trail: trail };
    if (swapHeld) {                       // 手里拿着东西：先取消，再选你点的这件
      await pressKey('B', 140);
      await sleep(260);
      swapHeld = false;
      trail.push(['cancel-hold']);
    }
    {
      // 只读一次光标位置，然后一次性朝一个方向走完（不再中途重新判断，避免来回跳）
      let cur = hand;
      if (cur.panel >= 0 && cur.panel !== pi) {
        await pressKey(pi > cur.panel ? 'RIGHT' : 'LEFT', 60);
        await sleep(90);
        cur = { panel: pi, row: cur.row };
      }
      const n = Math.abs(row - cur.row);
      if (n > 0) {
        const dir = row > cur.row ? 'DOWN' : 'UP';
        for (let i = 0; i < n; i++) {
          await pressKey(dir, 60);
          await sleep(60);
        }
        trail.push(['move', dir, n, cur.row, '->', row]);
        await sleep(120);
      } else {
        trail.push(['already', row]);
      }
      await pressKey('A', 200);
      swapHeld = true;
      return true;
    }
  }

  // 一个菜单矩形是不是真的画在屏幕上（深蓝底色 + 上沿深色描边）
  function menuOnScreen(d, m) {
    return !!d && menuBlueScore(d, m) >= 0.18 && menuBorderScore(d, m) >= 0.45;
  }
  // 白字像素（FE 菜单文字/数值都是近白色）
  function isBright(d, x, y) {
    const i = (y * 240 + x) * 4;
    return d[i] > 200 && d[i + 1] > 195 && d[i + 2] > 175;
  }
  // 点是否落在这一行的“文字”上（文字包围盒外扩 2px）
  function hitText(d, gx, gy, x0, y0, x1, y1) {
    if (!d) return true;                       // 拿不到画面就别拦
    let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        if (isBright(d, x, y)) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return false;                // 这一行没有文字
    return gx >= minX - 2 && gx <= maxX + 2 && gy >= minY - 2 && gy <= maxY + 2;
  }
  // 挑出这次点击最可能命中的菜单；挑不出就交给按键探活
  async function pickMenu(cands, gx, gy) {
    const inside = cands.filter((m) => pointInMenu(m, gx, gy));
    if (!inside.length) return { best: null, outside: true };
    if (liveCache.addr) {
      const c = inside.find((m) => m.addr === liveCache.addr && menuSig(m) === liveCache.sig);
      if (c) return { best: c };
    }
    if (inside.length === 1) {
      const d = await framePixels();
      if (menuOnScreen(d, inside[0])) {
        liveCache = { addr: inside[0].addr, sig: menuSig(inside[0]) };
        return { best: inside[0] };
      }
    }
    return { best: null };
  }

  // 点菜单：必须点在这一行的“文字”上 → 方向键走到该行再按 A；
  // 点在菜单里但没点中文字（蓝色空白/边框）、或者点到菜单外 → 按一次 B
  async function tapMenu(gx, gy) {
    const found = findMenus();
    if (!found.length) return false;
    let cands = found.filter(procAlive);
    if (!cands.length) cands = found;
    const inside = cands.filter((m) => pointInMenu(m, gx, gy));
    if (!inside.length) return false;            // 不在任何菜单里：交给上层（点菜单外 → B）
    const d = await framePixels();
    inside.sort((a, b) => areasOf(a) - areasOf(b));
    for (const m of inside) {
      const idx = menuRowAt(m, gy);
      if (idx < 0) continue;
      const e = m.entries[idx];
      if (!e) continue;
      const ry = e.y * 8;
      // 这一行有内容（文字/数字）就算选中；空白行/蓝色空白 → B
      if (!rowHasContent(d, m.rect[0] * 8, ry, (m.rect[0] + m.rect[2]) * 8, ry + 16)) continue;
      DBG.tap = { gx: gx, gy: gy, addr: m.addr, rect: m.rect, idx: idx, onText: true };
      if (!(await navToEntry(m, idx))) return 'item';
      liveCache = { addr: m.addr, sig: menuSig(m) };
      await pressKey('A', 200);
      await sleep(320);
      return 'item';
    }
    DBG.tap = { gx: gx, gy: gy, onText: false };
    await pressKey('B', 140);                    // 没点中文字 → 等于按 B
    return 'cancel';
  }

  // 兼容旧测试脚本：点某一项（game 像素坐标）
  async function clickMenu(gx, gy) {
    const cands = findMenus().filter((m) => pointInMenu(m, gx, gy));
    if (!cands.length) { pressKey('B', 90); return false; }
    const best = cands.sort((a, b) => a.rect[2] * a.rect[3] - b.rect[2] * b.rect[3])[0];
    const i = menuRowAt(best, gy);
    if (i < 0) { pressKey('B', 90); return false; }
    if (!(await navToEntry(best, i))) return false;
    await pressKey('A', 100);
    await sleep(300);
    return true;
  }

  /* ---------------- 标题 / 存档菜单（SaveMenuProc） ---------------- */
  function findSaveMenu() {
    if (!MEM) MEM = findMem();
    if (!MEM) return null;
    for (let a = 0x02000000; a < 0x0203FFC0; a += 2) {
      const scr = u32(a);
      if (scr < 0x08000000 || scr > 0x0A000000) continue;
      const pc = u32(a + 4);
      if (pc < 0x08000000 || pc > 0x0A000000) continue;
      const label = u8(a + 0x2D), cnt = u8(a + 0x31), idx = u8(a + 0x2A), mask = u8(a + 0x30);
      const sel = u8(a + 0x2B), act = u8(a + 0x2E);
      if (label !== 1 || cnt < 1 || cnt > 8 || idx >= cnt || mask === 0) continue;
      if (sel > 3) continue;
      if (act !== 0 && (act & (act - 1)) !== 0) continue;
      let bits = 0, t = mask;
      while (t) { bits += t & 1; t >>= 1; }
      if (bits !== cnt) continue;
      return { addr: a, idx: idx, cnt: cnt, label: label };
    }
    return null;
  }

  // 存档菜单行高 24px，起点 (6-count)*8；点行外 = B
  function clickSaveMenu(gx, gy, m) {
    const r4 = (6 - m.cnt) * 8;
    const i = Math.floor((gy - r4) / 24);
    if (gy < r4 - 2 || i < 0 || i >= m.cnt || gx < 0x38 || gx > 0xB8) { press('B', 90); return; }
    const n = m.cnt;
    const down = (i - m.idx + n) % n;
    const up = (m.idx - i + n) % n;
    const key = down <= up ? 'DOWN' : 'UP';
    let k = Math.min(down, up), j = 0;
    (function step() {
      if (j >= k) { setTimeout(() => pressKey('A', 100), 160); return; }
      pressRaw(key, 40); j++;
      setTimeout(step, 120);
    })();
  }

  /* ================= 点击 ================= */
  function tileX(gx) { const c = readCursor(); return Math.max(0, Math.min(63, Math.floor((c.camX + gx) / 16))); }
  function tileY(gy) { const c = readCursor(); return Math.max(0, Math.min(63, Math.floor((c.camY + gy) / 16))); }

  // 选中单位后点地图：占格/范围外 → 一次 B；空格 → 直接走过去
  async function tapWhileSelected(tx, ty) {
    const u = selectedUnit();
    if (u && tx === u.x && ty === u.y) { await pressKey('A', 200); return; }   // 点自己：原地开行动菜单
    if (unitFactionAt(tx, ty)) { await pressKey('B', 120); return; }            // 被占格 → 取消
    writeCursor(tx, ty);
    await sleep(20);
    await pressKey('A', 120);
    // 能走的话，游戏 1~2 帧内就进入移动/菜单（lock=1）；没进入就是射程外/走不过去 → 立刻 B
    let started = false;
    for (let i = 0; i < 5; i++) {
      await sleep(16);
      if (lock() !== 0) { started = true; break; }
    }
    if (!started && (flags() & 2)) await pressKey('B', 100);
  }

  // 自由光标下点地图：友军 → 选中；其他 → 只把光标移过去
  async function tapFree(tx, ty) {
    const fac = unitFactionAt(tx, ty);
    const u = fac === 'blue' ? unitAt(tx, ty, 'blue') : null;
    if (!u || !canAct(u)) { writeCursor(tx, ty); return; }   // 空地/敌人/已行动单位：只移光标
    if (!(await stepCursorTo(tx, ty))) writeCursor(tx, ty);
    await sleep(40);
    await pressKey('A', 200);
    await sleep(340);
    if (flags() & 2) return;                 // 选中成功
    if (lock() !== 0) {
      const live = await liveMenus();
      if (live.length) await pressKey('B', 90);   // 意外开了回合菜单 → 关掉
    }
  }

  // 屏幕/对话类界面：点有单位的格子 = 确认（A）；点空地 = 先试取消（B），没反应再按 A
  // —— 战斗预测里点地图就是想取消，而对话里按 B 没反应，再补 A 就能继续推进
  async function tapLocked(gx, gy) {
    const tx = tileX(gx), ty = tileY(gy);
    const fac = unitFactionAt(tx, ty);
    if (fac) { DBG.locked = { tx: tx, ty: ty, fac: fac, key: 'A' }; await pressKey('A', 150); return; }
    const sig = () => lock() + '|' + flags() + '|' + menusFingerprint();
    const fp = sig();
    await pressKey('B', 140);
    await sleep(170);
    let changed = sig() !== fp;
    if (!changed) {                    // 第一次 B 没生效（可能被漏采样）：再补一次更长的 B
      await pressKey('B', 250);
      await sleep(200);
      changed = sig() !== fp;
    }
    DBG.locked = { tx: tx, ty: ty, fac: null, key: changed ? 'B' : 'B+A', changed: changed };
    if (!changed) {
      // B 没反应：只有“画面上确实没有菜单”（对话/过场）才补 A；
      // 如果菜单还画在屏幕上，说明游戏不吃这个 B，这时按 A 会误执行菜单项（比如装备/丢弃）
      const cands = findMenus();
      let onScreen = false;
      if (cands.length) {
        const d = await framePixels();
        if (d) { for (const m of cands) if (menuOnScreen(d, m)) { onScreen = true; break; } }
      }
      if (!onScreen) await pressKey('A', 150);
      return;
    }
    episode.kind = '';        // B 生效了（比如取消了战斗预测）→ 重新判断当前界面
    episode.on = false;
  }

  // 一次「锁输入」的片段里，先判断是菜单还是对话，之后同一片段不必重复探测
  const episode = { on: false, kind: '', sig: '' };
  // 长按打开回合菜单后，点进去的画面（部队 / 状态 / 设定）只认 B 退出
  let mapMenuArmed = false;
  let infoScreen = false;
  function noteEpisode() {
    if (lock() === 0) {
      episode.on = false; episode.kind = ''; episode.sig = '';
      mapMenuArmed = false; infoScreen = false;
      liveCache = { addr: 0, sig: '' };
      swapHeld = false;
      return;
    }
    if (!episode.on) { episode.on = true; episode.kind = ''; episode.sig = ''; swapHeld = false; }
  }

  async function handleTap(gx, gy) {
    if (!MEM) MEM = findMem();
    if (!MEM) { toast('内存定位失败，请重进一次'); return; }

    noteEpisode();
    DBG.path = 'start';

    // 标题 / 存档菜单（行高与地图菜单不同，单独处理）
    if (lock() !== 0 || !mapReady()) {
      const sm = findSaveMenu();
      if (sm) { DBG.path = 'save'; clickSaveMenu(gx, gy, sm); return; }
    }
    if (!mapReady()) { DBG.path = 'notReady'; await pressKey('A', 100); return; }

    if (lock() !== 0) {
      if (episode.kind === 'dialog' && !infoScreen && menusFingerprint() === episode.sig) { DBG.path = 'dialog'; await tapLocked(gx, gy); return; }
      if (!infoScreen && (await swapTap(gx, gy))) {       // 交换界面：两块物品面板，没有 MenuProc
        DBG.path = 'swap';
        episode.kind = 'menu';
        return;
      }
      const r = await tapMenu(gx, gy);
      DBG.path = 'menu:' + r;
      if (r === 'item') {
        episode.kind = 'menu';
        infoScreen = false;
        if (mapMenuArmed) { infoScreen = true; mapMenuArmed = false; }
        return;
      }
      if (r === 'cancel') { episode.kind = 'menu'; infoScreen = false; mapMenuArmed = false; return; }
      mapMenuArmed = false;
      if (infoScreen) { await pressKey('B', 90); return; }   // 情报画面（部队/状态/设定）：B 退出
      episode.kind = 'dialog';
      episode.sig = menusFingerprint();
      await tapLocked(gx, gy);                     // 对话 / 过场 / 战报
      return;
    }

    const tx = tileX(gx), ty = tileY(gy);
    if (flags() & 2) { await tapWhileSelected(tx, ty); return; }
    await tapFree(tx, ty);
  }

  let busy = false;
  const DBG = { tap: null };
  async function tapTileAt(cx, cy) {
    if (!started || !emu) return;
    const scr = $('#screen');
    if (!scr) return;
    const r = scr.getBoundingClientRect();
    if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return;
    const gx = (cx - r.left) / r.width * 240;
    const gy = (cy - r.top) / r.height * 160;
    if (busy) return;                    // 上一次点击还没处理完：忽略，不叠加
    busy = true;
    const rec = tapSnapshot(gx, gy);
    try { await handleTap(gx, gy); }
    catch (e) { if (window.__FE6_DEBUG) console.warn('tap error', e); }
    finally { busy = false; }
    rec.after = tapSnapshot(gx, gy).s;
    tapLogPush(rec);
  }

  /* ---- 点击记录（内存里留最近 300 条，导出时才落盘） ---- */
  const TAPLOG = [];
  let tapSaveTimer = 0;
  function tapSnapshot(gx, gy) {
    let s = {};
    try {
      const c = readCursor();
      s = {
        lk: lock(), fl: flags(), cur: c ? [c.x, c.y] : null,
        menus: findMenus().map((m) => m.rect.concat([m.active])),
      };
    } catch (e) { s = { err: String(e) }; }
    return { t: Date.now(), gx: Math.round(gx), gy: Math.round(gy), s: s };
  }
  function tapLogPush(rec) {
    try {
      TAPLOG.push(rec);
      if (TAPLOG.length > 300) TAPLOG.splice(0, TAPLOG.length - 300);
      clearTimeout(tapSaveTimer);
      tapSaveTimer = setTimeout(function () {
        try { localStorage.setItem('fe6.taplog', JSON.stringify(TAPLOG)); } catch (e) {}
      }, 1200);
    } catch (e) {}
  }

  /* ================= 手势层 ================= */
  const dot = $('#touchdot');
  let dotTimer = null;
  function showDot(x, y) {
    if (!dot) return;
    dot.style.left = x + 'px';
    dot.style.top = y + 'px';
    dot.classList.add('on');
    clearTimeout(dotTimer);
    dotTimer = setTimeout(() => dot.classList.remove('on'), 320);
  }
  function flashDot() {
    if (!dot) return;
    dot.classList.add('tap');
    setTimeout(() => dot.classList.remove('tap'), 160);
  }
  function shimmerAt(gx, gy, color) {
    const layer = $('#ripple');
    if (!layer) return;
    const el = document.createElement('div');
    el.className = 'rp';
    el.style.left = (gx / 240 * 100) + '%';
    el.style.top = (gy / 160 * 100) + '%';
    if (color) el.style.borderColor = color;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 650);
  }

  const G = {
    pts: new Map(), active: false, multi: false, bCandidate: false, multiT0: 0,
    anchor: null, moved: false, t0: 0, sx: 0, sy: 0, inScreen: false,
    pan: false, panDir: 0, holdTimer: 0, longFired: false,
  };

  function blockedTarget(el) {
    return !!(el && el.closest && el.closest('#hud,#sheet,#topbar,#rotate,button,a,input,label,.ejs_start_button,.ejs_popup_container'));
  }

  function stopPan() {
    if (G.panDir) {
      sim(BTN[dirName(G.panDir)], 0);
      G.panDir = 0;
    }
    G.pan = false;
  }
  function dirName(id) {
    if (id === 4) return 'UP';
    if (id === 5) return 'DOWN';
    if (id === 6) return 'LEFT';
    return 'RIGHT';
  }

  // 长按：地图空闲 → 回合菜单（部队/状态/设定/中断/结束）；其他状态不动作，避免误确认
  function onLongPress() {
    if (!started || G.moved || G.longFired || !G.inScreen) return;
    G.longFired = true;
    if (mapReady() && lock() === 0 && (flags() & 3) === 0) {
      mapMenuArmed = true;
      pressKey('SELECT', 100);
    }
  }

  function resetGesture() {
    stopPan();
    if (G.holdTimer) { clearTimeout(G.holdTimer); G.holdTimer = 0; }
    G.active = false; G.multi = false; G.bCandidate = false;
    G.anchor = null; G.moved = false; G.longFired = false;
    G.pts.clear();
  }

  function onDown(e) {
    if (!started) return;
    if (blockedTarget(e.target)) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    resumeAudio();
    G.pts.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t0: Date.now() });
    showDot(e.clientX, e.clientY);
    if (G.pts.size === 1) {
      G.active = true; G.multi = false; G.moved = false; G.longFired = false;
      G.t0 = Date.now();
      G.sx = e.clientX; G.sy = e.clientY;
      const scr = $('#screen');
      G.inScreen = !!(scr && (function () {
        const r = scr.getBoundingClientRect();
        return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      })());
      if (G.inScreen) G.holdTimer = setTimeout(onLongPress, 620);
    } else if (G.pts.size === 2) {
      G.active = false; G.multi = true; G.multiT0 = Date.now();
      G.bCandidate = !G.moved && (Date.now() - G.t0) < 320;
      G.anchor = null;
      if (G.holdTimer) { clearTimeout(G.holdTimer); G.holdTimer = 0; }
    }
  }

  function onMove(e) {
    const p = G.pts.get(e.pointerId);
    if (!p) return;
    e.preventDefault();
    p.x = e.clientX; p.y = e.clientY;
    showDot(e.clientX, e.clientY);
    const dx = p.x - p.x0, dy = p.y - p.y0;
    if (Math.hypot(dx, dy) > 9) {
      G.moved = true;
      if (G.pts.size > 1) G.bCandidate = false;
      if (G.holdTimer) { clearTimeout(G.holdTimer); G.holdTimer = 0; }
    }
    // 按住拖动 = 移动光标（连带镜头滚动）
    if (G.inScreen && G.pts.size === 1 && !G.multi && lock() === 0) {
      if (!G.pan && Math.hypot(dx, dy) > 14) G.pan = true;
      if (G.pan) {
        let dir = 0;
        if (Math.abs(dx) > Math.abs(dy)) dir = dx > 0 ? 6 : 7;
        else dir = dy > 0 ? 4 : 5;
        if (dir !== G.panDir) {
          if (G.panDir) sim(BTN[dirName(G.panDir)], 0);
          sim(BTN[dirName(dir)], 1);
          G.panDir = dir;
        }
      }
    }
  }

  function onUp(e) {
    const p = G.pts.get(e.pointerId);
    if (!p) return;
    G.pts.delete(e.pointerId);
    if (G.multi) {
      if (G.pts.size === 0) {
        if (G.bCandidate && !G.moved && Date.now() - G.multiT0 < 420) { pressKey('B', 90); flashDot(); }
        resetGesture();
      }
      return;
    }
    if (G.pts.size !== 0) return;
    stopPan();
    if (G.holdTimer) { clearTimeout(G.holdTimer); G.holdTimer = 0; }
    const quick = Date.now() - G.t0 < 420 && !G.moved && !G.longFired;
    if (quick && G.inScreen) {
      shimmerAt((G.sx - $('#screen').getBoundingClientRect().left) / $('#screen').getBoundingClientRect().width * 240,
        (G.sy - $('#screen').getBoundingClientRect().top) / $('#screen').getBoundingClientRect().height * 160);
      tapTileAt(G.sx, G.sy);
    }
    resetGesture();
  }

  function onCancel(e) {
    if (G.pts.has(e.pointerId)) G.pts.delete(e.pointerId);
    if (G.pts.size === 0) resetGesture();
  }

  // 用 window 捕获阶段监听：EmulatorJS 在 document/canvas 上也会注册 pointerdown 并 stopImmediatePropagation，
  // 绑在 document 上会被它拦掉（表现为“点了没反应”）。window 捕获最先执行，谁也拦不住。
  window.addEventListener('pointerdown', onDown, { passive: false, capture: true });
  window.addEventListener('pointerdown', resumeAudio, { capture: true, passive: true });
  window.addEventListener('pointermove', onMove, { passive: false, capture: true });
  window.addEventListener('pointerup', onUp, { passive: false, capture: true });
  window.addEventListener('pointercancel', onCancel, { passive: false, capture: true });
  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (isDesktop && started) press('B', 90);
  });
  document.addEventListener('gesturestart', (e) => e.preventDefault());
  document.addEventListener('dblclick', (e) => e.preventDefault());
  document.addEventListener('touchmove', (e) => {
    if (e.target && e.target.closest && e.target.closest('#sheet')) return;
    if (e.touches.length === 1) e.preventDefault();
  }, { passive: false });

  /* ---------------- 键盘（桌面调试） ---------------- */
  const KEYMAP = {
    ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
    z: 'A', Z: 'A', x: 'B', X: 'B', Enter: 'START', v: 'SELECT', V: 'SELECT',
    q: 'L', Q: 'L', e: 'R', E: 'R'
  };
  document.addEventListener('keydown', (e) => {
    const k = KEYMAP[e.key];
    if (!k || e.repeat) return;
    if (e.target && /input|textarea/i.test(e.target.tagName)) return;
    e.preventDefault();
    press(k, 90);
  });

  /* ---------------- 存档 / 面板 ---------------- */
  async function saveState(slot, silent) {
    if (!started || !emu || !emu.gameManager) { if (!silent) toast('游戏还没开始'); return; }
    try {
      const raw = emu.gameManager.getState();
      if (!raw) { if (!silent) toast('存档失败'); return; }
      const bytes = raw instanceof Uint8Array ? new Uint8Array(raw) : new Uint8Array(raw);
      if (bytes.length < 1000) { if (!silent) toast('存档失败：内核无响应'); return; }
      await kvSet(slot, { bytes: bytes, ts: Date.now() });
      if (!silent) toast('已存档');
    } catch (e) { if (!silent) toast('存档失败'); }
  }

  function exportStateFile() {
    if (!started || !emu || !emu.gameManager) { toast('游戏还没开始'); return; }
    try {
      const raw = emu.gameManager.getState();
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      if (!bytes || bytes.length < 1000) { toast('导出失败：内核无响应'); return; }
      const blob = new Blob([bytes], { type: 'application/octet-stream' });
      const a = document.createElement('a');
      const d = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      a.download = 'fe6-save-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.state';
      a.href = URL.createObjectURL(blob);
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
      toast('已导出存档文件');
    } catch (e) { toast('导出失败'); }
  }

  function importStateFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function () {
      try {
        emu.gameManager.loadState(new Uint8Array(reader.result));
        toast('已导入存档');
        closeSheet();
      } catch (e) { toast('导入失败：文件不对'); }
    };
    reader.readAsArrayBuffer(file);
  }

  async function loadState(slot, silent) {
    if (!started || !emu || !emu.gameManager) { if (!silent) toast('游戏还没开始'); return false; }
    const rec = await kvGet(slot);
    if (!rec || !rec.bytes) { if (!silent) toast(slot === 'auto' ? '没有自动存档' : '还没有手动存档'); return false; }
    try {
      emu.gameManager.loadState(new Uint8Array(rec.bytes));
      if (!silent) toast('已读档');
      return true;
    } catch (e) { if (!silent) toast('读档失败'); return false; }
  }

  // 底部「存档」：点一下 = 一键存档；按住 0.6 秒 = 打开存档面板（导入/导出/读档/日志）
  const btnSave = $('#btnSave');
  let saveHoldT = 0, saveHeld = false;
  btnSave.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    saveHeld = false;
    clearTimeout(saveHoldT);
    saveHoldT = setTimeout(() => { saveHeld = true; saveMenuHTML().then((html) => openSheet(html)); }, 620);
  });
  btnSave.addEventListener('pointerup', (e) => {
    e.preventDefault(); e.stopPropagation();
    clearTimeout(saveHoldT);
    if (!saveHeld) saveState('manual');
  });
  btnSave.addEventListener('pointercancel', () => clearTimeout(saveHoldT));
  btnSave.addEventListener('pointerleave', () => clearTimeout(saveHoldT));
  // 快速读档：点一下 = 立刻读取手动存档
  const btnLoad = $('#btnLoad');
  if (btnLoad) {
    btnLoad.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); });
    btnLoad.addEventListener('pointerup', (e) => {
      e.preventDefault(); e.stopPropagation();
      loadState('manual').then((ok) => { if (ok) toast('已读档'); });
    });
  }

  const sheet = $('#sheet'), sheetBody = $('#sheetBody');
  let sheetOpenTs = 0;
  function openSheet(html) { sheetBody.innerHTML = html; sheet.classList.remove('hidden'); sheetOpenTs = Date.now(); }
  function closeSheet() { sheet.classList.add('hidden'); }

  sheet.addEventListener('click', (e) => {
    if (Date.now() - sheetOpenTs < 320) return;
    if (e.target.classList.contains('sheet-mask')) closeSheet();
    if (e.target.id === 'closeSheet') closeSheet();
    if (e.target.id === 'tutok') { try { localStorage.setItem('fe6.seen', '1'); } catch (err) {} closeSheet(); }
    if (e.target.id === 'btnTut2') openSheet(tutorialHTML());
    if (e.target.id === 'btnSavePkg') saveMenuHTML().then((html) => openSheet(html));
    if (e.target.id === 'btnWipe') wipeAll();
    if (e.target.id === 'btnRestart') { if (confirm('重新开始游戏？未保存的进度会丢失。')) location.reload(); }
    if (e.target.id === 'doSave') { saveState('manual').then(() => { closeSheet(); }); }
    if (e.target.id === 'doExport') { exportStateFile(); }
    if (e.target.id === 'doImportBtn') { const inp = document.getElementById('doImportFile'); if (inp) inp.click(); }
    if (e.target.id === 'doLog') {
      try {
        const data = JSON.stringify(TAPLOG);
        const blob = new Blob([data], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'fe6-tap-' + Date.now() + '.json';
        document.body.appendChild(a); a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
        toast('已导出点击记录');
      } catch (err) { toast('导出失败'); }
    }
    if (e.target.id === 'doLoad') { loadState('manual').then((ok) => { if (ok) closeSheet(); }); }
    if (!e.target.closest('button,input,.switch,.seg,a')) closeSheet();
  });

  document.addEventListener('change', (e) => {
    if (e.target && e.target.id === 'doImportFile') {
      const f = e.target.files && e.target.files[0];
      if (f) importStateFile(f);
    }
  });

  function fmtTs(ts) {
    if (!ts) return '暂无';
    const d = new Date(ts);
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  async function saveMenuHTML() {
    const m = await kvGet('manual');
    return `
      <span class="close-x" id="closeSheet">✕</span>
      <h3>进度存档</h3>
      <p>手动存档：想存就存，不会自动覆盖。</p>
      <div class="row"><div><div class="lbl">手动存档</div><div class="sub">${fmtTs(m && m.ts)}</div></div><span class="val">${m ? '已保存' : '空'}</span></div>
      <button class="btn gold" id="doSave">保存当前进度</button>
      <button class="btn" id="doExport">导出存档文件（发给我）</button>
      <button class="btn" id="doImportBtn">导入存档文件</button>
      <input type="file" id="doImportFile" accept=".state,.sav,application/octet-stream" style="display:none">
      <button class="btn" id="doLog">导出操作记录（发给我）</button>
      <button class="btn" id="doLoad">读取手动存档</button>
    `;
  }

  async function wipeAll() {
    if (!confirm('清除本机全部存档与设置？')) return;
    await kvSet('auto', null); await kvSet('manual', null);
    try { localStorage.removeItem('fe6.settings'); localStorage.removeItem('fe6.seen'); } catch (e) {}
    toast('已清除，请重新打开');
  }

  function tutorialHTML() {
    return `
      <span class="close-x" id="closeSheet">✕</span>
      <h3>触屏操作说明</h3>
      <p>不是虚拟手柄。所有操作都直接点在画面上，点一次就生效。</p>
      <h4>地图</h4>
      <div class="row"><div><div class="lbl">点空地</div><div class="sub">光标跳过去，底栏显示地形与单位信息。</div></div></div>
      <div class="row"><div><div class="lbl">点自己人</div><div class="sub">选中并显示移动范围。</div></div></div>
      <div class="row"><div><div class="lbl">选中后点范围内的空格</div><div class="sub">直接走过去；点范围外或别人身上 = 取消。</div></div></div>
      <div class="row"><div><div class="lbl">长按画面</div><div class="sub">打开回合菜单（部队 / 状态 / 设定 / 中断 / 结束）。</div></div></div>
      <h4>菜单与对话</h4>
      <div class="row"><div><div class="lbl">点菜单项</div><div class="sub">直接执行该项，不替你做选择。</div></div></div>
      <div class="row"><div><div class="lbl">点菜单外</div><div class="sub">关闭菜单（等于按一次 B）。</div></div></div>
      <div class="row"><div><div class="lbl">对话 / 过场</div><div class="sub">点画面继续；双指轻点也可取消。</div></div></div>
      <button class="btn gold" id="tutok">明白了，开始玩</button>
    `;
  }

  function settingsHTML() {
    return `
      <span class="close-x" id="closeSheet">✕</span>
      <h3>设置</h3>
      <div class="row">
        <div><div class="lbl">画面滤镜</div><div class="sub">原生 GBA 色彩偏淡，LCD 模式带轻微残影</div></div>
      </div>
      <div class="seg" id="filterSeg">
        <button data-f="off" class="${(settings.filter || 'gba') === 'off' ? 'on' : ''}">关闭</button>
        <button data-f="gba" class="${(settings.filter || 'gba') === 'gba' ? 'on' : ''}">GBA 色彩</button>
        <button data-f="gba_lcd" class="${(settings.filter || 'gba') === 'gba_lcd' ? 'on' : ''}">GBA + LCD</button>
      </div>
      <div class="row">
        <div><div class="lbl">音量</div><div class="sub">游戏音乐与音效</div></div>
        <div style="display:flex;align-items:center;gap:8px">
          <input type="range" id="setVol" min="0" max="100" step="5" value="${settings.volume}">
          <span class="val" id="setVolVal">${settings.volume}%</span>
        </div>
      </div>
      <div class="row">
        <div><div class="lbl">显示手势提示</div><div class="sub">触控区的说明卡片</div></div>
        <div class="switch ${settings.hints ? 'on' : ''}" id="setHints"></div>
      </div>
      <h4>存档管理</h4>
      <button class="btn" id="btnSavePkg">存档文件（导入 / 导出 / 读取）</button>
      <button class="btn" id="btnTut2">查看操作说明</button>
      <button class="btn" id="btnRestart">重新开始游戏</button>
      <button class="btn danger" id="btnWipe">清除本机全部存档</button>
      <p style="margin-top:14px;font-size:10.5px;color:#636873">内核 mGBA (WebAssembly) · 外壳 EmulatorJS 4.2.3 · 手势层自研</p>
    `;
  }

  function bindSettings() {
    const seg = $('#filterSeg');
    if (seg) seg.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-f]');
      if (!b) return;
      settings.filter = b.getAttribute('data-f');
      saveSettings();
      Array.from(seg.querySelectorAll('button')).forEach((x) => x.classList.toggle('on', x === b));
      applyFilter();
    });
    const vo = $('#setVol');
    if (vo) vo.addEventListener('input', () => {
      settings.volume = +vo.value;
      const v = $('#setVolVal'); if (v) v.textContent = vo.value + '%';
      saveSettings();
      if (emu) try { emu.setVolume(settings.volume / 100); } catch (e) {}
    });
    const h = $('#setHints');
    if (h) h.addEventListener('click', () => { settings.hints = !settings.hints; h.classList.toggle('on', settings.hints); saveSettings(); applyHints(); });
  }

  $('#btnSet').addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); openSheet(settingsHTML()); bindSettings(); });
  $('#btnTutorial').addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); openSheet(tutorialHTML()); });

  function applyHints() {
    const d = $('#deck');
    if (d) d.style.display = settings.hints ? '' : 'none';
  }

  function applyFilter() {
    if (!emu || !emu.gameManager || !started) return;
    const mode = settings.filter || 'gba';
    try {
      const f = emu.gameManager.functions;
      f.setVariable('mgba_color_correction', mode === 'off' ? 'OFF' : 'GBA');
      f.setVariable('mgba_interframe_blending', mode === 'gba_lcd' ? 'lcd_ghosting' : 'OFF');
    } catch (e) {}
  }

  /* ---------------- 启动 ---------------- */
  let startedOnce = false;
  function markStarted() {
    if (!started) { started = true; document.body.classList.add('playing'); }
    if (startedOnce) return;
    startedOnce = true;
    applyHints();
    resumeAudio();
    setTimeout(resumeAudio, 1200);
    try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {}); } catch (e) {}
    setTimeout(applyFilter, 1600);
    let memTries = 0;
    (function tryMem() {
      MEM = findMem();
      if (MEM) return;
      memTries++;
      if (memTries >= 14) { toast('内存定位失败', 2000); return; }
      setTimeout(tryMem, 1500);
    })();
    if (!localStorage.getItem('fe6.seen')) setTimeout(() => openSheet(tutorialHTML()), 900);
    setTimeout(async () => {
      // 启动时只恢复「手动存档」；没有就进入测试地图
      try {
        const rec = await kvGet('manual');
        if (rec && rec.bytes) {
          emu.gameManager.loadState(new Uint8Array(rec.bytes));
          return;
        }
      } catch (e) {}
      try {
        const r = await fetch('demo.state');
        if (r.ok) {
          const buf = new Uint8Array(await r.arrayBuffer());
          emu.gameManager.loadState(buf);
        }
      } catch (e) {}
    }, 2500);
  }

  function boot() {
    emu = window.EJS_emulator;
    if (!emu) { setTimeout(boot, 120); return; }
    try { emu.on('start', markStarted); } catch (e) {}
    const t = setInterval(() => {
      if (emu.started) { clearInterval(t); markStarted(); }
    }, 400);
    // 不要“开始游戏”那一步：EJS 有时仍会画出开始按钮，自动点掉它
    let autoTries = 0;
    const autoStart = setInterval(() => {
      if (emu.started || ++autoTries > 40) { clearInterval(autoStart); return; }
      try {
        const cand = document.querySelector('.ejs_start_button, .ejs_startButton, [class*="start"][class*="button"]');
        if (cand && cand.offsetParent !== null) { cand.click(); return; }
        const btns = Array.from(document.querySelectorAll('button, div[role="button"], .ejs_button'));
        const hit = btns.find((b) => b.offsetParent !== null && /开始|start/i.test(b.textContent || ''));
        if (hit) hit.click();
      } catch (e) {}
    }, 250);
    setTimeout(() => { try { emu.setVolume(settings.volume / 100); } catch (e) {} }, 1600);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
  }

  window.__fe6 = {
    press, pressRaw, findAllUnits, saveState, loadState, G,
    readCursor, writeCursor, tapTileAt, findMem, findMenus, clickMenu,
    activeUnitPtr, unitFactionAt, findSaveMenu, liveMenus, lock, flags, DBG,
    framePixels, menuBlueScore, menuBorderScore,
    get busy() { return busy; },
    get mem() { return MEM; }, get emu() { return emu; }, get started() { return started; },
  };
})();
