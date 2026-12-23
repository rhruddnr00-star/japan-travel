'use strict';
/* ---------- 도우미 ---------- */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const b64d = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(9)), b => b.toString(16).padStart(2, '0')).join('');
// 주소 끝에 ?now=2030-05-05T11:40 을 붙이면 그 시각의 화면을 미리 볼 수 있어요.
const fake = new URLSearchParams(location.search).get('now');
const shift = fake && !isNaN(Date.parse(fake + '+09:00')) ? Date.parse(fake + '+09:00') - Date.now() : 0;
const now = () => Date.now() + shift;
const jst = (t = now()) => new Date(t + 9 * 3600e3).toISOString(); // 한국 시각 기준
const ymd = t => jst(t).slice(0, 10), hm = t => jst(t).slice(11, 16);
const when = t => { const d = new Date(t + 9 * 3600e3); return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 ${hm(t)}`; };
let toastT;
function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 3200); }

/* ---------- 휴대폰 저장소 ---------- */
let DB;
const openDB = () => new Promise((ok, no) => {
  const r = indexedDB.open('duo-trip', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('items', { keyPath: 'id' }); r.result.createObjectStore('blobs'); r.result.createObjectStore('kv'); };
  r.onsuccess = () => ok(DB = r.result); r.onerror = () => no(r.error);
});
const tx = (store, mode, f) => new Promise((ok, no) => {
  const t = DB.transaction(store, mode), q = f(t.objectStore(store));
  t.oncomplete = () => ok(q && q.result); t.onerror = t.onabort = () => no(t.error);
});
const kvGet = k => tx('kv', 'readonly', s => s.get(k));
const kvSet = (k, v) => tx('kv', 'readwrite', s => v === undefined ? s.delete(k) : s.put(v, k));

/* ---------- 상태 ---------- */
let T = null, who = null, tab = 'today', day = 0, seg = '일정', cat = '식당', sync = { state: 'idle' };
const items = new Map(), urls = new Map(), getting = new Set();
let favs = [];
const get = id => { const i = items.get(id); return i && !i.data.del ? i.data : null; };
async function put(id, data) {
  const it = { id, ts: Date.now(), data, dirty: true, file: items.get(id)?.file || false };
  await tx('items', 'readwrite', s => s.put(it));
  items.set(id, it);
  render(); soon();
}
const list = p => [...items.values()].filter(i => i.id.startsWith(p) && !i.data.del);
const other = () => who === '남편' ? '아내' : '남편';

/* ---------- 잠금 ---------- */
async function derive(pw, e) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: b64d(e.salt), iterations: e.iter }, k, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
}
async function decrypt(key, e) {
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64d(e.iv) }, key, b64d(e.ct))));
}
async function loadEnc() {
  const r = await fetch('trip.enc.json', { cache: 'no-cache' });
  if (!r.ok) throw new Error('none');
  return r.json();
}

/* ---------- 드라이브와 맞추기 ---------- */
let soonT, busy = false, again = false;
const soon = () => { clearTimeout(soonT); soonT = setTimeout(doSync, 1200); };
async function call(body) {
  const r = await fetch(T.sync.url, { method: 'POST', body: JSON.stringify({ key: T.sync.key, ...body }), headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'fail');
  return j;
}
async function doSync() {
  if (!T?.sync?.url) return;
  if (busy) { again = true; return; }
  busy = true; again = false; sync.state = 'ing';
  let changed = false;
  try {
    const mine = [...items.values()].filter(i => i.dirty);
    const res = await call({ op: 'sync', items: mine.map(({ id, ts, data }) => ({ id, ts, data })) });
    const sent = new Map(mine.map(i => [i.id, i.ts]));
    const save = [];
    for (const s of res.items) {
      const l = items.get(s.id);
      const clean = !l || !l.dirty || sent.get(s.id) === l.ts;
      if (l && !clean) continue;            // 보내는 사이에 또 고친 것은 다음에 보냅니다
      if (l && l.ts > s.ts) continue;
      let data = s.data;
      if (data.locked && l?.data.body) data = l.data; // 내가 쓴 쪽지는 내 폰에 있는 내용을 유지
      const n = { id: s.id, ts: s.ts, data, file: s.file, dirty: false };
      if (!l || l.dirty || l.file !== n.file || JSON.stringify(l.data) !== JSON.stringify(data)) { save.push(n); changed = true; }
    }
    if (save.length) { await tx('items', 'readwrite', s => { save.forEach(n => s.put(n)); }); save.forEach(n => items.set(n.id, n)); }
    for (const p of list('photo:')) {
      if (p.file || p.dirty) continue;
      const b = await tx('blobs', 'readonly', s => s.get(p.id));
      if (!b) continue;
      await call({ op: 'photo', id: p.id, name: `${p.data.date} ${p.data.place}`, b64: await toB64(b) });
      p.file = true; await tx('items', 'readwrite', s => s.put(p)); changed = true;
    }
    sync = { state: 'ok', at: Date.now() };
  } catch (e) {
    sync = { state: 'fail', msg: e.message === 'key' ? '연결 코드가 서로 달라요' : '인터넷이 되면 다시 올릴게요' };
  }
  busy = false;
  const st = $('#syncst'); if (st) st.textContent = syncText();
  if (changed) render();
  if (again) soon();
}
const toB64 = b => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result.split(',')[1]); r.onerror = no; r.readAsDataURL(b); });
const syncText = () => !T.sync?.url ? '드라이브 연결 전이에요. 기록은 이 휴대폰에만 저장돼요.' : sync.state === 'ok' ? `드라이브와 맞춤 (${hm(sync.at)})` : sync.state === 'fail' ? sync.msg : '맞추는 중…';

/* ---------- 사진 ---------- */
let photoFor = null, misFor = null;
async function addPhotos(files) {
  let n = 0;
  for (const f of files) {
    try {
      const bmp = await createImageBitmap(f), k = Math.min(1, 1800 / Math.max(bmp.width, bmp.height));
      const c = Object.assign(document.createElement('canvas'), { width: Math.round(bmp.width * k), height: Math.round(bmp.height * k) });
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close();
      const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', .84));
      const id = 'photo:' + uid(), t = f.lastModified || Date.now(), row = photoFor && findRow(photoFor), mis = misFor && findMis(misFor);
      await tx('blobs', 'readwrite', s => s.put(blob, id));
      const D = mis ? mis.day : row ? row.day : T.days.find(d => d.date === ymd(t)) || T.days[day];
      await put(id, { row: row ? row.r.id : '', day: D.n, date: D.date, place: mis ? mis.m.place : row ? pick(row.r).name : '우리 둘', by: who, taken: t, cap: mis ? mis.m.text : '', ...(mis ? { mission: mis.m.id } : {}) });
      n++;
    } catch (e) { toast('열 수 없는 사진이 있어요'); }
  }
  if (n) toast(misFor ? '인증 완료! 도장 참!' : `사진 ${n}장을 저장했어요`);
  if (n && $('#place')) placeSheet($('#place').dataset.id, true);
}
async function fillImgs() {
  for (const im of document.querySelectorAll('[data-photo]')) {
    const id = im.dataset.photo;
    if (!urls.has(id)) {
      let b = await tx('blobs', 'readonly', s => s.get(id));
      if (!b && items.get(id)?.file && T.sync?.url && !getting.has(id)) {
        getting.add(id);
        try { b = new Blob([b64d((await call({ op: 'getphoto', id })).b64)], { type: 'image/jpeg' }); await tx('blobs', 'readwrite', s => s.put(b, id)); } catch (e) {}
        getting.delete(id);
      }
      if (b && !urls.has(id)) urls.set(id, URL.createObjectURL(b));
    }
    document.querySelectorAll(`[data-photo="${id}"]`).forEach(x => {
      if (!urls.has(id)) return;
      const g = document.createElement('img'); g.src = urls.get(id); g.alt = get(id)?.place || '사진'; x.replaceWith(g);
    });
  }
}

/* ---------- 그림 조각 ---------- */
const sisa = (shut, mane) => `<svg class="sis" viewBox="0 0 120 130" aria-hidden="true"><path d="M88 112c18 4 24-10 15-17-6-4-12 2-8 6" fill="none" stroke="#4A2B36" stroke-width="10" stroke-linecap="round"/><path d="M88 112c18 4 24-10 15-17-6-4-12 2-8 6" fill="none" stroke="${mane}" stroke-width="5" stroke-linecap="round"/><ellipse cx="60" cy="104" rx="31" ry="22" fill="#FFE9C7" stroke="#4A2B36" stroke-width="3"/><g fill="${mane}" stroke="#4A2B36" stroke-width="3">${[[60, 18], [81, 25], [94, 43], [94, 65], [81, 83], [60, 90], [39, 83], [26, 65], [26, 43], [39, 25]].map(p => `<circle cx="${p[0]}" cy="${p[1]}" r="14"/>`).join('')}</g><circle cx="60" cy="54" r="38" fill="${mane}"/><path d="M33 40c-6-12 0-19 13-12M87 40c6-12 0-19-13-12" fill="#FFE9C7" stroke="#4A2B36" stroke-width="3"/><ellipse cx="60" cy="57" rx="32" ry="29" fill="#FFE9C7" stroke="#4A2B36" stroke-width="3"/><path d="M39 43c2-5 9-5 10-1M81 43c-2-5-9-5-10-1" fill="none" stroke="#4A2B36" stroke-width="3" stroke-linecap="round"/><g fill="#4A2B36"><circle cx="45" cy="54" r="4.5"/><circle cx="75" cy="54" r="4.5"/></g><g fill="#fff"><circle cx="46.6" cy="52.4" r="1.5"/><circle cx="76.6" cy="52.4" r="1.5"/></g><g fill="#FF9FA0"><ellipse cx="38" cy="64" rx="5.5" ry="3.5"/><ellipse cx="82" cy="64" rx="5.5" ry="3.5"/></g><path d="M54 58h12c0 5-12 5-12 0Z" fill="#4A2B36" stroke="#4A2B36" stroke-width="2" stroke-linejoin="round"/>${shut ? '<path d="M49 68c3 6 9 6 11 0 2 6 8 6 11 0" fill="none" stroke="#4A2B36" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>' : '<path d="M49 67c7-2 15-2 22 0-1 11-5 15-11 15s-10-4-11-15Z" fill="#C23B4E" stroke="#4A2B36" stroke-width="3" stroke-linejoin="round"/><path d="M54 78c3-4 9-4 12 0-3 3-9 3-12 0Z" fill="#FF9FA0"/>'}<g fill="#FFE9C7" stroke="#4A2B36" stroke-width="3"><ellipse cx="46" cy="119" rx="11" ry="8"/><ellipse cx="74" cy="119" rx="11" ry="8"/></g>${shut ? '<g stroke="#4A2B36" stroke-width="2.5"><g fill="#fff"><circle cx="84" cy="16" r="6.5"/><circle cx="93" cy="23" r="6.5"/><circle cx="89" cy="33" r="6.5"/><circle cx="78" cy="33" r="6.5"/><circle cx="75" cy="22" r="6.5"/></g><circle cx="84" cy="25" r="5" fill="#FFD66B"/></g>' : ''}</svg>`;
const pair = `<div class="pair"><div>${sisa(0, '#FF8C86')}</div><div>${sisa(1, '#FFD66B')}</div></div>`;
const heart = (on, s = 26) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="${on ? '#C23B4E' : 'none'}" stroke="#C23B4E" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 20.5s-8.5-5.3-8.5-11.7A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 8.5 1.8c0 6.4-8.5 11.7-8.5 11.7Z"/></svg>`;
const ICON = { today: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6 19 19M5 19l1.4-1.4M17.6 6.4 19 5', plan: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01', talk: 'M4 5h16v11h-9l-5 4v-4H4Z', us: 'M12 20s-8-5-8-11a4 4 0 0 1 8-1.5A4 4 0 0 1 20 9c0 6-8 11-8 11Z', memory: 'M4 8h4l1.5-2.5h5L16 8h4v11H4ZM12 10.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z' };
const TABS = [['today', '오늘'], ['plan', '일정'], ['talk', '회화'], ['us', '둘이서'], ['memory', '추억']];

/* ---------- 일정 계산 ---------- */
function findRow(id) { for (const d of T.days) for (const r of d.rows) if (r.id === id) return { day: d, r }; return null; }
function findMis(id) { for (const d of T.days) for (const m of d.missions) if (m.id === id) return { day: d, m }; return null; }
// 도장은 인증사진이 있으면 찍히고, 사진을 지우면 사라집니다.
const misPics = id => list('photo:').filter(p => p.data.mission === id).sort((a, b) => a.data.taken - b.data.taken);
const isB = r => !!(r.b && get('plan:' + r.id)?.b);
const pick = r => isB(r) ? r.b : r.a;
const linkOK = u => /^https:\/\//.test(u || '');
function links(p, r) {
  const a = [];
  if (linkOK(p.map)) a.push(`<a class="btn red" href="${esc(p.map)}" target="_blank" rel="noopener">지도 열기</a>`);
  if (p.tel) a.push(`<a class="btn" href="tel:${esc(p.tel.replace(/[^+\d]/g, ''))}">전화하기</a>`);
  if (r) a.push(`<button data-a="talkhere" data-v="${r.id}">여기서 쓸 말</button>`);
  return a.length ? `<div class="g${a.length > 2 ? 3 : 2}">${a.join('')}</div>` : '';
}
const myNotes = () => list('note:').filter(n => n.data.from !== who).sort((a, b) => a.data.openAt - b.data.openAt);
const arrived = () => myNotes().filter(n => n.data.body && !get('seen:' + n.id + ':' + who));

/* ---------- 루트 지도 ---------- */
let mapAll = false;
const DAYC = ['#C23B4E', '#B86A00', '#0F8F80', '#2F4B7C', '#8A4FA3'];
const km = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) * .01112;
const kmT = k => k < 1 ? '1km 안쪽' : `약 ${Math.round(k)}km`;
function stops(D) {
  const s = [];
  const add = (p, t) => { if (!p?.xy) return; const l = s.at(-1); if (l && km(l.xy, p.xy) < .05) return; s.push({ name: p.name, xy: p.xy, home: !!p.home, t }); };
  add(D.start); D.rows.forEach(r => add(pick(r), r.t)); add(D.end);
  let n = 0; s.forEach(x => x.no = x.home ? 0 : ++n);
  return s;
}
const total = s => s.slice(1).reduce((k, x, i) => k + km(s[i].xy, x.xy), 0);
const mix = t => `rgb(${[[15, 143, 128], [194, 59, 78]].reduce((a, b) => a.map((v, i) => Math.round(v + (b[i] - v) * t))).join()})`;
function mapSVG(ds) {
  const all = ds.length > 1, R = ds.map(stops), P = R.flat();
  let x0 = Math.min(...P.map(p => p.xy[0])), x1 = Math.max(...P.map(p => p.xy[0])), y0 = Math.min(...P.map(p => p.xy[1])), y1 = Math.max(...P.map(p => p.xy[1]));
  let w = Math.max(x1 - x0, 340) * 1.3, h = Math.max(y1 - y0, 340) * 1.24;
  if (h < w * .8) h = w * .8; if (h > w * 1.35) w = h / 1.35;
  const vx = (x0 + x1) / 2 - w / 2, vy = (y0 + y1) / 2 - h / 2, u = w / 360, f = v => v.toFixed(1);
  // 겹치는 번호는 살짝 떼어 놓습니다
  const M = [];
  for (const s of P) { let m = M.find(m => m.name === s.name || km(m.at, s.xy) < .05); if (!m) M.push(m = { name: s.name, at: s.xy, x: s.xy[0], y: s.xy[1], home: s.home, nos: [] }); if (s.no) m.nos.push(s.no); s.m = m; }
  const gap = (all ? 12 : 27) * u;
  for (let k = 0; k < 300; k++) for (let i = 0; i < M.length; i++) {
    for (let j = i + 1; j < M.length; j++) {
      const a = M[i], b = M[j]; let dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
      if (d >= gap) continue;
      if (d < 1e-6) { dx = Math.cos(i * 2 + j); dy = Math.sin(i * 2 + j); d = 1; }
      const q = (gap - Math.min(d, gap)) / 2 * .6 / d; a.x -= dx * q; a.y -= dy * q; b.x += dx * q; b.y += dy * q;
    }
    M[i].x = Math.min(vx + w - 15 * u, Math.max(vx + 15 * u, M[i].x)); M[i].y = Math.min(vy + h - 24 * u, Math.max(vy + 15 * u, M[i].y));
  }
  const line = [], cap = [];
  R.forEach((s, di) => s.slice(1).forEach((b, i) => {
    const a = s[i].m, c = b.m; if (a === c) return;
    const dx = c.x - a.x, dy = c.y - a.y, L = Math.hypot(dx, dy), bow = all ? .07 + .03 * di : .13;
    const qx = (a.x + c.x) / 2 - dy * bow, qy = (a.y + c.y) / 2 + dx * bow, col = all ? DAYC[ds[di].n - 1] : mix(s.length < 3 ? 0 : i / (s.length - 2));
    const d = `M${f(a.x)} ${f(a.y)}Q${f(qx)} ${f(qy)} ${f(c.x)} ${f(c.y)}`;
    line.push(`<path d="${d}" stroke="#fff" stroke-width="${f(7 * u)}"/><path d="${d}" stroke="${col}" stroke-width="${f((all ? 3 : 3.6) * u)}"/>`);
    if (L > (all ? 46 : 34) * u) {
      const mx = (a.x + 2 * qx + c.x) / 4, my = (a.y + 2 * qy + c.y) / 4;
      cap.push(`<path transform="translate(${f(mx)} ${f(my)}) rotate(${f(Math.atan2(dy, dx) * 180 / Math.PI)}) scale(${u.toFixed(3)})" d="M-6-7 8 0-6 7-3 0Z" fill="${col}" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>`);
    }
  }));
  const pins = M.map(m => {
    const g = `translate(${f(m.x)} ${f(m.y)}) scale(${u.toFixed(3)})`, lead = Math.hypot(m.x - m.at[0], m.y - m.at[1]) > 6 * u && !all ? `<path d="M${f(m.x)} ${f(m.y)}L${f(m.at[0])} ${f(m.at[1])}" stroke="#4A2B36" stroke-width="${f(1.2 * u)}"/><circle cx="${f(m.at[0])}" cy="${f(m.at[1])}" r="${f(2.4 * u)}" fill="#4A2B36"/>` : '';
    if (m.home) return lead + `<g transform="${g}"><circle r="13" fill="#FFD66B" stroke="#4A2B36" stroke-width="2"/><path d="M-6.5 0 0-6.5 6.5 0M-4.5-1v6.5h9V-1" fill="none" stroke="#4A2B36" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></g>`;
    if (all) return `<circle cx="${f(m.x)}" cy="${f(m.y)}" r="${f(4 * u)}" fill="#fff" stroke="#4A2B36" stroke-width="${f(1.8 * u)}"/>`;
    const t = m.nos.join('·');
    return lead + `<g transform="${g}"><circle r="12" fill="#fff" stroke="#4A2B36" stroke-width="2"/><text y="5" text-anchor="middle" font-size="${t.length > 2 ? 11 : 15}" fill="#4A2B36" class="j">${t}</text></g>`;
  });
  const towns = T.towns.filter(t => t[1] > vx + 20 * u && t[1] < vx + w - 20 * u && t[2] > vy + 14 * u && t[2] < vy + h - 14 * u && !M.some(m => Math.abs(m.x - t[1]) < 34 * u && Math.abs(m.y - t[2]) < 20 * u)).map(t => `<text x="${t[1]}" y="${t[2]}" font-size="${f(13 * u)}" fill="#5F6B4A" stroke="#FFF6DC" stroke-width="${f(3.5 * u)}" stroke-linejoin="round" paint-order="stroke" text-anchor="middle" class="j">${esc(t[0])}</text>`);
  return `<svg class="map" viewBox="${f(vx)} ${f(vy)} ${f(w)} ${f(h)}" role="img" aria-label="${ds.length > 1 ? '5일 전체' : ds[0].n + '일차'} 이동 루트 지도"><rect x="${f(vx)}" y="${f(vy)}" width="${f(w)}" height="${f(h)}" fill="#BFEAE0"/><path d="${esc(T.land)}" fill="#FFF6DC" stroke="#4A2B36" stroke-width="${f(1.6 * u)}" stroke-linejoin="round"/>${towns.join('')}<g fill="none" stroke-linecap="round">${line.join('')}</g>${cap.join('')}${pins.join('')}<text x="${f(vx + w - 6 * u)}" y="${f(vy + h - 6 * u)}" text-anchor="end" font-size="${f(9 * u)}" fill="#4A2B36">일본 국토교통성 국토수치정보 가공</text></svg>`;
}
function mapCard(D) {
  if (!T.land || !T.towns) return ''; // 예전 일정 파일이면 지도를 숨깁니다
  const s = stops(D);
  const dayRows = T.days.map(d => `<div class="leg"><span class="no" style="background:${DAYC[d.n - 1]};color:#fff">${d.n}</span><span class="b">${d.n}일차 <span class="s" style="font-weight:400">${esc(d.title)}</span></span><span class="s">${kmT(total(stops(d)))}</span></div>`).join('');
  const stopRows = s.map((x, i) => `<div class="leg"><span class="no ${x.home ? 'hm' : ''}">${x.home ? '<svg width="16" height="16" viewBox="-8 -8 16 16" aria-label="숙소"><path d="M-6.5 0 0-6.5 6.5 0M-4.5-1v6.5h9V-1" fill="none" stroke="#4A2B36" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' : x.no}</span><span>${esc(x.name)}</span><span class="s">${i ? kmT(km(s[i - 1].xy, x.xy)) : '출발'}</span></div>`).join('');
  return `<section class="card ink" style="margin-top:8px"><h2>얼마나 움직일까?</h2><div class="chips g2"><button data-a="mapmode" data-v="day" aria-pressed="${!mapAll}">${D.n}일차</button><button data-a="mapmode" data-v="all" aria-pressed="${mapAll}">5일 전체</button></div>
<button class="mapbtn" data-a="mapbig" aria-label="지도 크게 보기">${mapSVG(mapAll ? T.days : [D])}</button><p class="s" style="text-align:center">지도를 누르면 크게 보여요</p>
<div>${mapAll ? dayRows : stopRows}</div><p class="b">직선으로 모두 더하면 ${kmT(mapAll ? T.days.reduce((k, d) => k + total(stops(d)), 0) : total(s))}</p><p class="s">장소를 직선으로 이은 그림이라 실제 찻길은 더 길어요.</p></section>`;
}

/* ---------- 화면 ---------- */
const V = {
  today() {
    const d0 = ymd(), first = T.days[0], last = T.days.at(-1);
    let D = T.days.find(d => d.date === d0), h, sub, mainH = '';
    if (D) { h = `둘만의 ${D.n}일차`; sub = `${D.md} (${D.dow})<br>${esc(D.title)}`; }
    else if (d0 < first.date) {
      const left = Math.round((Date.parse(first.date) - Date.parse(d0)) / 864e5);
      h = `둘이 떠나기까지<br>${left}일`; sub = `${esc(T.title)}에서 만나요`;
    } else { h = '우리 잘<br>다녀왔어요'; sub = '추억에서 다시 만나요'; }
    const notes = arrived();
    if (notes.length) mainH += `<button class="row red" style="min-height:62px;border-radius:22px;padding:12px 18px;font-size:19px" data-a="note" data-v="${notes[0].id}"><span>비밀 쪽지가 도착했어요</span>${env(38)}</button>`;
    if (D) {
      const t = hm(), rs = D.rows;
      let i = rs.findLastIndex(r => r.t <= t), lab = '지금';
      if (i < 0) { i = 0; lab = '첫 일정'; }
      while (i < rs.length && get('visit:' + rs[i].id)) { i++; lab = '다음'; }
      const r = rs[i];
      if (r) {
        const p = pick(r), b = isB(r);
        mainH += `<section class="card ink now"><div class="row"><span class="tag">${b ? '괜찮아, 여기도 좋대!' : `${lab} ${r.t}`}</span>${p.hours ? `<span class="s" style="font-weight:500;text-align:right">${/^\d/.test(p.hours) ? '영업 ' : ''}${esc(p.hours)}</span>` : ''}</div>
<div><h2>${esc(p.name)}</h2><p>${esc(p.memo)}</p></div>${links(p, r)}
${r.b ? `<button class="dash" data-a="flip" data-v="${r.id}">${b ? `다시 ${esc(r.a.name)}` : `${esc(r.when)}? 플랜 B로`}</button>` : ''}
<div class="g2"><button class="pinkb" data-a="visit" data-v="${r.id}">다녀왔어요</button><button class="pinkb" data-a="place" data-v="${r.id}">사진·한 줄 평</button></div></section>`;
      } else mainH += `<section class="card ink"><h2>오늘 일정 끝!</h2><p>오늘도 고생했어요. 둘이서 푹 쉬어요.</p></section>`;
      D.must.filter(m => m.t ? m.t >= t : m.text !== '-').forEach(m => mainH += `<div class="must row"><span style="font-size:15px;flex:none">꼭 지킬 시간</span><span class="j" style="font-size:17px;text-align:right">${esc(m.text)}</span></div>`);
      const nx = rs.slice(i + 1).filter(x => !get('visit:' + x.id)).slice(0, 3);
      if (nx.length) mainH += `<div>${nx.map(x => `<button class="next" data-a="place" data-v="${x.id}"><span class="j">${x.t}</span><span class="b">${esc(pick(x).name)}</span></button>`).join('')}</div>`;
      const m = D.missions.find(m => !misPics(m.id).length);
      if (m) mainH += `<button class="pinkb" style="border-radius:22px;padding:14px 18px;display:block;text-align:left" data-a="tab" data-v="us"><span class="s">오늘의 커플 미션</span><br><span style="font-size:20px">${esc(m.text)}</span></button>`;
    } else if (d0 < first.date) {
      const todo = T.check.filter(c => !get('check:' + c.id));
      mainH += `<section class="card ink"><h2>${todo.length ? `떠나기 전 할 일 ${todo.length}개` : '준비 끝! 떠날 일만 남았어요'}</h2>${todo.slice(0, 4).map(c => `<p class="b">${esc(c.title)}</p>`).join('')}<button class="red" data-a="seg" data-v="준비물">준비물 보기</button></section>
<section class="card"><span class="s">첫날 일정</span>${first.rows.map(r => `<div class="next"><span class="j">${r.t}</span><span class="b">${esc(pick(r).name)}</span></div>`).join('')}</section>`;
    } else mainH += `<button class="red" data-a="tab" data-v="memory">교환일기 펼치기</button>`;
    return `<header class="sea"><button class="gear" data-a="settings">설정</button><h1>${h}</h1><p>${sub}</p><svg class="wave" viewBox="0 0 390 40" preserveAspectRatio="none" aria-hidden="true"><path d="M0 22q24-22 49 0t49 0 49 0 49 0 49 0 49 0 49 0 49 0V40H0Z" fill="#FFEDEB"/></svg>${pair}</header><main>${mainH}</main>`;
  },
  plan() {
    const D = T.days[day]; let body;
    const segs = `<div class="chips seg">${['일정', '식당', '준비물'].map(s => `<button data-a="seg" data-v="${s}" aria-pressed="${s === seg}">${s}</button>`).join('')}</div>`;
    const days = `<div class="chips days">${T.days.map((d, i) => `<button data-a="day" data-v="${i}" aria-pressed="${i === day}">${d.md}<span class="s">${d.dow}</span></button>`).join('')}</div>`;
    if (seg === '준비물') body = T.check.map(c => { const on = !!get('check:' + c.id); return `<button class="chk" data-a="check" data-v="${c.id}" aria-pressed="${on}"><span class="box">${on ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#4A2B36" stroke-width="4" stroke-linecap="round" aria-hidden="true"><path d="m4 13 5 5L20 6"/></svg>' : ''}</span><span><b>${esc(c.title)}</b><br><span class="s">${esc(c.desc)}</span></span></button>`; }).join('');
    else body = (seg === '식당' ? D.rows.filter(r => r.kind === '식사') : D.rows).map(r => {
      const b = isB(r), p = pick(r);
      return `<button class="item" data-a="place" data-v="${r.id}"><span class="j">${r.t}</span><span><b>${esc(p.name)}</b>${seg === '식당' && (p.food || p.hours) ? `<span class="bb">${esc([p.food, p.hours].filter(Boolean).join(', '))}</span>` : ''}${r.b ? `<span class="bb"><em>${b ? 'A' : 'B'}</em>${esc((b ? r.a : r.b).name)}</span>` : ''}</span>${get('visit:' + r.id) ? '<span class="stamp">참!</span>' : ''}</button>`;
    }).join('');
    return `<header>${segs}${seg === '준비물' ? '<h1>떠나기 전에</h1>' : `<div><h1>둘만의 ${D.n}일차</h1><p style="font-weight:500">${esc(D.title)}</p></div>${days}`}</header><main>${body}${seg === '일정' ? mapCard(D) : ''}</main>`;
  },
  talk() {
    const cs = ['기본', '식당', '관광지', '렌터카', '숙소', '쇼핑', '긴급', '찜'];
    const ps = cat === '찜' ? Object.values(PHRASES).flat().filter(p => favs.includes(p[0])).filter((p, i, a) => a.findIndex(q => q[0] === p[0]) === i) : PHRASES[cat];
    return `<header><h1>이렇게 말해봐요</h1><div class="chips cats">${cs.map(c => `<button data-a="cat" data-v="${c}" aria-pressed="${c === cat}">${c}</button>`).join('')}</div></header><main>${cat === '긴급' ? '<div class="g2"><a class="btn red" href="tel:110">경찰 110</a><a class="btn red" href="tel:119">구급·화재 119</a></div>' : ''}${ps.map(phrase).join('') || '<div class="card"><p>자주 쓸 말의 하트를 누르면 여기에 모여요.</p></div>'}</main>`;
  },
  us() {
    const D = T.days[day], n = D.missions.filter(m => misPics(m.id).length).length;
    const got = myNotes(), sent = list('note:').filter(x => x.data.from === who).sort((a, b) => a.data.openAt - b.data.openAt);
    return `<header style="padding-bottom:0"><div class="chips days">${T.days.map((d, i) => `<button data-a="day" data-v="${i}" aria-pressed="${i === day}">${d.md}<span class="s">${d.dow}</span></button>`).join('')}</div><div class="row" style="align-items:flex-end"><div style="padding-bottom:14px"><h1>${D.n}일차<br>커플 미션</h1><p style="font-weight:500">${n === D.missions.length ? '모두 성공! 최고의 짝꿍' : `사진 올리면 도장 참! ${n}/${D.missions.length}`}</p></div><div style="margin-bottom:-6px">${pair}</div></div></header>
<main style="padding-top:0"><section class="card ink" style="gap:0;padding:6px 16px">${D.missions.map(m => { const p = misPics(m.id).at(-1); return `<button class="mis" data-a="${p ? 'view' : 'mission'}" data-v="${p ? p.id : m.id}"><span><small>${esc(m.place)}</small><span class="t">${esc(m.text)}</span></span>${p ? `<span class="proof"><span class="ph" data-photo="${p.id}"></span><span class="stamp">참!</span></span>` : `<span class="stamp no" style="flex-direction:column;font-size:13px;line-height:1.1"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" aria-hidden="true"><path d="${ICON.memory}"/></svg>인증</span>`}</button>`; }).join('')}</section>
<div class="row" style="margin-top:10px"><h2>비밀 쪽지</h2><button class="red" style="border-radius:99px;padding:0 20px" data-a="write">쪽지 쓰기</button></div>
${got.map(x => x.data.body ? `<button class="row ${get('seen:' + x.id + ':' + who) ? '' : 'red'}" style="${get('seen:' + x.id + ':' + who) ? 'background:#fff;' : ''}min-height:60px;border-radius:22px;padding:12px 18px;font-size:18px" data-a="note" data-v="${x.id}"><span>${get('seen:' + x.id + ':' + who) ? `${when(x.data.openAt)}의 쪽지` : '쪽지가 도착했어요'}</span>${env(36)}</button>` : `<div class="card row" style="flex-direction:row;background:#FFEDEB"><span class="j" style="font-size:18px">잠긴 쪽지</span><span class="s b">${when(x.data.openAt)}에 열려요</span></div>`).join('')}
${sent.length ? `<p class="s b" style="margin-top:6px">내가 보낸 쪽지</p>` + sent.map(x => `<div class="card"><p class="hand" style="font-size:20px;line-height:1.35">${esc((x.data.body || '이 휴대폰에는 내용이 없어요').slice(0, 60))}</p><div class="row"><span class="s">${when(x.data.openAt)} ${x.dirty ? '· 아직 안 보냈어요' : ''}</span><button class="plain s" data-a="delnote" data-v="${x.id}" style="min-height:44px;color:#A82F42">지우기</button></div></div>`).join('') : ''}
${!got.length && !sent.length ? '<div class="card" style="background:#FFEDEB"><p>정한 시간에 열리는 편지를 몰래 남겨보세요.</p></div>' : ''}</main>`;
  },
  memory() {
    const out = [];
    for (const d of T.days) {
      const ph = list('photo:').filter(p => p.data.day === d.n).sort((a, b) => a.data.taken - b.data.taken);
      const groups = [...d.rows.map(r => ({ r, name: pick(r).name, ph: ph.filter(p => p.data.row === r.id) })), { name: '커플 미션', ph: ph.filter(p => p.data.mission) }, { name: '우리 둘', ph: ph.filter(p => !p.data.row && !p.data.mission) }]
        .filter(g => g.ph.length || (g.r && ['남편', '아내'].some(w => get(`rate:${g.r.id}:${w}`))));
      if (!groups.length) continue;
      out.push(`<h2 class="hand" style="font-size:24px;margin-top:8px">${d.n}일차, ${d.md} (${d.dow})</h2>` + groups.map(g => `<article class="diary">${g.ph.length ? `<div class="pics">${g.ph.map(pol).join('')}</div>` : ''}<div class="row"><h2>${esc(g.name)}</h2>${g.r ? `<button data-a="place" data-v="${g.r.id}" style="min-height:44px">기록하기</button>` : ''}</div>${g.r ? `<div class="g2">${['남편', '아내'].map(w => { const x = get(`rate:${g.r.id}:${w}`); return x ? `<div class="say ${w === '아내' ? 'w' : ''}"><span class="j">${w}</span><div class="hearts" role="img" aria-label="하트 ${+x.h || 0}개">${[1, 2, 3, 4, 5].map(i => heart(i <= x.h, 20)).join('')}</div><p class="hand">${esc(x.t)}</p></div>` : ''; }).join('')}</div>` : ''}</article>`).join(''));
    }
    return `<header><div class="row"><h1>우리 교환일기</h1><button class="red" style="border-radius:99px;padding:0 20px;flex:none" data-a="photo" data-v="">사진 추가</button></div></header><main>${out.join('') || `<div class="card ink" style="align-items:center;text-align:center;padding:30px 20px">${pair}<h2>첫 장이 비어 있어요</h2><p>사진을 추가하거나 일정에서 한 줄 평을 남기면 일기가 채워져요.</p></div>`}</main>`;
  }
};
const env = w => `<svg width="${w}" height="${w * .8}" viewBox="0 0 38 30" aria-hidden="true" style="flex:none"><rect x="2" y="2" width="34" height="26" rx="6" fill="#fff" stroke="#C23B4E" stroke-width="2"/><path d="M4 6l15 12L34 6" fill="none" stroke="#C23B4E" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const pol = p => `<button class="pol" data-a="view" data-v="${p.id}"><span class="ph" data-photo="${p.id}">사진 불러오는 중</span>${p.data.cap ? `<span class="cap">${esc(p.data.cap)}</span>` : ''}<span class="st ${p.file ? '' : 'w'}">${p.file ? '드라이브에 저장됨' : T.sync?.url ? '인터넷 되면 올릴게요' : '이 휴대폰에만 있어요'}</span></button>`;
const phrase = p => `<article class="card"><div class="row" style="align-items:flex-start"><div><span style="font-weight:500">${esc(p[2])}</span><p class="ja" lang="ja">${esc(p[0])}</p><p class="yomi">${esc(p[1])}</p></div><button class="fav" data-a="fav" data-v="${esc(p[0])}" aria-pressed="${favs.includes(p[0])}" aria-label="찜">${heart(favs.includes(p[0]))}</button></div><div class="g2"><button class="pinkb" data-a="big" data-v="${esc(p[0])}" data-k="${esc(p[2])}">크게 보여주기</button><button data-a="say" data-v="${esc(p[0])}">소리 듣기</button></div></article>`;

function render() {
  if (!T || !who) return;
  const y = scrollY, dot = arrived().length;
  $('#app').innerHTML = `<div class="page p-${tab}">${V[tab]()}</div><nav aria-label="주 메뉴">${TABS.map(([k, l]) => `<button data-a="tab" data-v="${k}" ${k === tab ? 'aria-current="page"' : ''}><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICON[k]}"/></svg>${l}${k === 'us' && dot ? '<i></i>' : ''}</button>`).join('')}</nav>`;
  scrollTo(0, y); fillImgs();
}

/* ---------- 겹쳐 뜨는 창 ---------- */
let layered = false;
function layer(h) { $('#layer').innerHTML = h; document.body.style.overflow = 'hidden'; if (!layered) { layered = true; history.pushState({ l: 1 }, ''); } fillImgs(); }
function clearLayer() { layered = false; $('#layer').innerHTML = ''; document.body.style.overflow = ''; try { speechSynthesis.cancel(); } catch (e) {} }
const close = () => layered && history.back();
addEventListener('popstate', () => { if (layered) clearLayer(); });
const sheet = h => layer(`<div class="shade" data-a="shade"><div class="sheet" role="dialog" aria-modal="true">${h}<button class="plain" data-a="close">닫기</button></div></div>`);

function placeSheet(id, keep) {
  const { day: D, r } = findRow(id), b = isB(r), rate = get(`rate:${id}:${who}`) || { h: 0, t: '' };
  const typed = keep ? $('#rt')?.value : null, hearts = keep && $('#hs') ? +$('#hs').dataset.h : +rate.h || 0, top = keep ? $('.sheet')?.scrollTop : 0;
  const block = (p, k) => `<div class="plan ${k} ${r.b && (k === 'B') === b ? 'sel' : ''}">${r.b ? `<span class="s b">플랜 ${k}${k === 'B' ? `: ${esc(r.when)}일 때` : ''}</span>` : ''}<h3 style="font-size:22px">${esc(p.name)}</h3>${p.memo ? `<p>${esc(p.memo)}</p>` : ''}${p.note ? `<p class="s">${esc(p.note)}</p>` : ''}${p.hours ? `<p class="s b">${esc(p.hours)}</p>` : ''}${links(p)}${p.ja ? `<button style="background:#fff" data-a="big" data-v="${esc(p.ja)}" data-k="${esc(p.name)}">일본어 이름 크게 보기</button>` : ''}</div>`;
  const ph = list('photo:').filter(p => p.data.row === id);
  sheet(`<div id="place" data-id="${id}"><span class="s b">${D.n}일차 ${r.t}</span><h2>${esc(pick(r).name)}</h2></div>
<div class="g2"><button class="${get('visit:' + id) ? 'red' : 'pinkb'}" data-a="visit" data-v="${id}">${get('visit:' + id) ? '참! 다녀왔어요' : '다녀왔어요 도장'}</button><button data-a="talkhere" data-v="${id}">여기서 쓸 말</button></div>
${block(r.a, 'A')}${r.b ? block(r.b, 'B') + `<button class="dash" data-a="flip" data-v="${id}">${b ? '플랜 A로 되돌리기' : '플랜 B로 바꾸기'}</button>` : ''}
<div class="col" style="gap:8px"><h3 style="font-size:21px">나의 한 줄 평</h3><div class="hearts" id="hs" data-h="${hearts}">${[1, 2, 3, 4, 5].map(i => `<button data-a="h" data-v="${i}" aria-label="하트 ${i}개">${heart(i <= hearts, 30)}</button>`).join('')}</div><input id="rt" maxlength="80" aria-label="한 줄 평" placeholder="여기 어땠어요?" value="${esc(typed ?? rate.t)}"><button class="red" data-a="rate" data-v="${id}">한 줄 평 저장</button></div>
${ph.length ? `<div class="pics" style="padding-top:12px">${ph.map(pol).join('')}</div>` : ''}<button class="sunb" data-a="photo" data-v="${id}">여기 사진 추가</button>`);
  if (keep) $('.sheet').scrollTop = top;
}
const A = {
  tab(v) { tab = v; if (v === 'us' || v === 'plan') day = todayIdx(); render(); scrollTo(0, 0); },
  seg(v) { tab = 'plan'; seg = v; render(); scrollTo(0, 0); }, day(v) { day = +v; render(); }, cat(v) { cat = v; render(); },
  async flip(v) { await put('plan:' + v, { b: !get('plan:' + v)?.b }); if ($('#place')) placeSheet(v, true); },
  async visit(v) { const on = !get('visit:' + v); await put('visit:' + v, on ? { v: 1 } : { del: 1 }); if (on) toast('도장 참!'); if ($('#place')) placeSheet(v, true); },
  mission(v) { photoFor = null; misFor = v; $('#file').click(); },
  mapmode(v) { mapAll = v === 'all'; render(); },
  mapbig() { layer(`<div class="full mapfull"><h2>${mapAll ? '5일 전체 루트' : `${T.days[day].n}일차 루트`}</h2>${mapSVG(mapAll ? T.days : [T.days[day]])}<button class="red" data-a="close" style="width:100%;max-width:420px">닫기</button></div>`); },
  check(v) { put('check:' + v, get('check:' + v) ? { del: 1 } : { v: 1 }); },
  place(v) { placeSheet(v); },
  talkhere(v) { const { r } = findRow(v), own = r.say || [], base = PHRASES[r.cat].filter(p => !own.some(o => o[0] === p[0])); sheet(`<h2>${esc(pick(r).name)}<br>에서 쓸 말</h2>${[...(isB(r) ? [] : own), ...(isB(r) && r.b.name !== r.a.name ? PHRASES[r.cat] : base)].map(phrase).join('')}`); },
  big(v, el) { const o = document.createElement('div'); o.innerHTML = `<button class="full big" data-a="unbig"><span class="ja" lang="ja">${esc(v)}</span><span style="font-size:20px">${esc(el.dataset.k)}</span><span>화면을 누르면 닫혀요</span></button>`; document.body.append(o); o.firstChild.focus(); },
  unbig(v, el) { el.parentNode.remove(); },
  say(v) {
    if (!('speechSynthesis' in window)) return toast('이 브라우저는 소리를 지원하지 않아요');
    const u = new SpeechSynthesisUtterance(v), ja = speechSynthesis.getVoices().find(x => x.lang.replace('_', '-').startsWith('ja'));
    u.lang = 'ja-JP'; u.rate = .85; if (ja) u.voice = ja; u.onerror = e => { if (!['canceled', 'interrupted'].includes(e.error)) toast('휴대폰에 일본어 음성이 없어요. 크게 보여주기를 써주세요.'); };
    speechSynthesis.cancel(); speechSynthesis.speak(u);
  },
  async fav(v, el) { favs = favs.includes(v) ? favs.filter(x => x !== v) : [...favs, v]; await kvSet('favs', favs); const on = favs.includes(v); if (layered) { el.innerHTML = heart(on); el.setAttribute('aria-pressed', on); } render(); },
  h(v) { const n = +v === +$('#hs').dataset.h ? 0 : +v; $('#hs').dataset.h = n; document.querySelectorAll('#hs button').forEach((b, i) => b.innerHTML = heart(i < n, 30)); },
  async rate(v) { await put(`rate:${v}:${who}`, { h: +$('#hs').dataset.h, t: $('#rt').value.trim() }); toast('일기에 적었어요'); },
  photo(v) { misFor = null; photoFor = v || null; $('#file').click(); },
  view(v) {
    const p = items.get(v);
    layer(`<div class="full view"><span class="ph" data-photo="${v}">사진 불러오는 중</span><p class="hand" style="font-size:24px">${esc(p.data.place)}</p><input id="cap" maxlength="60" style="max-width:420px;color:var(--ink)" aria-label="사진 메모" placeholder="사진에 한마디" value="${esc(p.data.cap)}"><div class="g3" style="width:100%;max-width:420px"><button data-a="cap" data-v="${v}">메모 저장</button><button class="pinkb" data-a="delphoto" data-v="${v}">지우기</button><button class="sunb" data-a="close">닫기</button></div></div>`);
  },
  async cap(v) { await put(v, { ...get(v), cap: $('#cap').value.trim() }); toast('저장했어요'); close(); },
  async delphoto(v) { if (!confirm(T.sync?.url ? '이 사진을 지울까요? 두 사람 앱에서 모두 사라지고, 드라이브에서는 휴지통으로 가요.' : '이 사진을 지울까요? 되돌릴 수 없어요.')) return; await put(v, { del: 1 }); await tx('blobs', 'readwrite', s => s.delete(v)); close(); },
  write() {
    if (!T.sync?.url) return toast('비밀 쪽지는 드라이브를 연결한 뒤에 쓸 수 있어요');
    const t = new Date(Math.max(now(), Date.now()) + 864e5 + 9 * 3600e3).toISOString().slice(0, 10) + 'T21:00';
    sheet(`<h2>${other()}에게 비밀 쪽지</h2><label>언제 열릴까요?<input id="nt" type="datetime-local" value="${t}"></label><label>쪽지 내용<textarea id="nb" class="hand" rows="7" maxlength="2000" style="font-size:22px"></textarea></label><p class="s">정한 시간이 되기 전에는 ${other()}의 휴대폰으로 내용이 전달되지 않아요.</p><button class="red" data-a="send">몰래 보내기</button>`);
  },
  async send() {
    const body = $('#nb').value.trim(), at = Date.parse($('#nt').value + '+09:00');
    if (!body) return toast('쪽지 내용을 적어주세요');
    if (isNaN(at)) return toast('열리는 시간을 정해주세요');
    await put('note:' + uid(), { from: who, openAt: at, body }); toast('쪽지를 봉투에 넣었어요'); close();
  },
  delnote(v) { if (confirm('이 쪽지를 지울까요?')) put(v, { del: 1 }); },
  note(v) { layer(`<div class="full night"><h2 style="font-size:32px">${esc(get(v).from)}이 보낸<br>비밀 쪽지</h2><button class="env" data-a="open" data-v="${v}" aria-label="쪽지 열기"><svg viewBox="0 0 290 200" style="width:100%" aria-hidden="true"><rect x="4" y="4" width="282" height="192" rx="24" fill="#FFC9C6" stroke="#4A2B36" stroke-width="4"/><path d="M10 188 112 98M280 188 178 98" stroke="#4A2B36" stroke-width="4" stroke-linecap="round"/><path d="M10 14 130 112q15 12 30 0L280 14" fill="#FFEDEB" stroke="#4A2B36" stroke-width="4" stroke-linejoin="round"/><path d="M145 142s-31-19-31-42a16 16 0 0 1 31-6 16 16 0 0 1 31 6c0 23-31 42-31 42Z" fill="#C23B4E" stroke="#4A2B36" stroke-width="4" stroke-linejoin="round"/></svg></button><p>하트를 누르면 열려요</p><button class="plain" data-a="close">나중에 읽기</button></div>`); },
  open(v) { const n = get(v); put('seen:' + v + ':' + who, { v: 1 }); layer(`<div class="full night" style="justify-content:safe center"><div class="letter"><p>${esc(n.body)}</p><div class="row" style="align-items:flex-end"><span class="hand" style="font-size:22px">${when(n.openAt)}<br>${esc(n.from)}이</span><div style="width:70px;flex:none">${sisa(n.from === '아내', n.from === '아내' ? '#FFD66B' : '#FF8C86')}</div></div></div><button class="sunb" style="width:100%;max-width:420px" data-a="close">다시 접어두기</button></div>`); },
  settings() { sheet(`<h2>설정</h2><div class="card"><span>지금 이 휴대폰은 <b>${who}</b> 것이에요.</span><button data-a="swap">${other()} 휴대폰으로 바꾸기</button></div><div class="card"><span id="syncst">${esc(syncText())}</span>${T.sync?.url ? '<button data-a="syncnow">지금 맞추기</button>' : ''}</div><div class="card"><span>휴대폰을 다른 사람에게 줄 때는 잠가두세요.</span><button class="pinkb" data-a="lock">앱 잠그기</button></div>`); },
  async swap() { who = other(); await kvSet('who', who); close(); render(); toast(`${who} 휴대폰으로 바꿨어요`); },
  syncnow() { doSync(); $('#syncst').textContent = '맞추는 중…'; },
  async lock() { await kvSet('key'); location.replace(location.pathname); },
  async who(v) { who = v; await kvSet('who', v); render(); doSync(); },
  close, shade(v, el, e) { if (e.target === el) close(); }
};
const todayIdx = () => { const i = T.days.findIndex(d => d.date === ymd()); return i < 0 ? day : i; };
document.addEventListener('click', e => { const el = e.target.closest('[data-a]'); if (el && A[el.dataset.a]) A[el.dataset.a](el.dataset.v, el, e); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') { const b = $('.big'); b ? b.parentNode.remove() : close(); } });
$('#file').addEventListener('change', async e => { const f = [...e.target.files]; e.target.value = ''; await addPhotos(f); });

/* ---------- 시작 ---------- */
function start() {
  if (!who) { $('#app').innerHTML = `<div class="lock">${pair}<h1>누구 휴대폰인가요?</h1><p>한 줄 평과 쪽지에 쓰여요.</p><div class="g2"><button style="min-height:72px;font-size:22px;background:var(--pink)" data-a="who" data-v="남편">남편</button><button style="min-height:72px;font-size:22px;background:var(--sun)" data-a="who" data-v="아내">아내</button></div></div>`; return; }
  day = Math.max(0, T.days.findIndex(d => d.date === ymd())); render(); doSync();
}
function lockScreen(enc, msg) {
  $('#app').innerHTML = `<div class="lock">${pair}<h1>둘만의 여행</h1>${enc ? `<form id="lf"><input type="text" name="username" autocomplete="username" value="둘만의 여행" hidden><label>우리만의 비밀번호<input id="pw" type="password" autocomplete="current-password" required></label><p id="lm" role="alert" style="min-height:24px;font-weight:700">${esc(msg || '')}</p><button class="red" style="font-size:19px">열기</button></form>` : `<p>${esc(msg)}</p>`}</div>`;
  if (!enc) return;
  $('#lf').addEventListener('submit', async e => {
    e.preventDefault(); $('#lm').textContent = '여는 중…';
    try { const k = await derive($('#pw').value, enc); T = await decrypt(k, enc); await kvSet('key', k); start(); }
    catch (x) { $('#lm').textContent = '비밀번호가 달라요. 다시 해볼까요?'; $('#pw').select(); }
  });
}
(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  try {
    await openDB(); (await tx('items', 'readonly', s => s.getAll())).forEach(i => items.set(i.id, i));
    who = await kvGet('who') || null; favs = await kvGet('favs') || [];
    navigator.storage?.persist?.();
  } catch (e) { return lockScreen(null, '이 브라우저에서는 저장이 안 돼요. 비공개 창이 아닌 크롬에서 열어주세요.'); }
  let enc; try { enc = await loadEnc(); } catch (e) { return lockScreen(null, '일정 파일이 아직 없어요. 비밀번호 설정 도구에서 만든 trip.enc.json을 같이 올려주세요.'); }
  const k = await kvGet('key');
  if (k) { try { T = await decrypt(k, enc); return start(); } catch (e) { return lockScreen(enc, '일정이 새로 바뀌었어요. 비밀번호를 다시 넣어주세요.'); } }
  lockScreen(enc);
})();
addEventListener('online', () => T && doSync());
document.addEventListener('visibilitychange', () => { if (!document.hidden && T && who) { if (!layered) render(); doSync(); } });
setInterval(() => { if (!document.hidden && T && who) { if (tab === 'today' && !layered) render(); doSync(); } }, 60000);
