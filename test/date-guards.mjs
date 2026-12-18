/**
 * 빈 날짜, 빠른 날짜 전환, 손상된 행, 단골 목록이
 * rows 루트를 덮어쓰거나 로딩에 멈추지 않는지 확인한다.
 * Firebase 는 가짜 모듈이라 운영 데이터베이스에는 쓰지 않는다.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright';

const ROOT = new URL('..', import.meta.url).pathname;
const failures = [];

function todayKey() {
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

function good(name, extra = {}) {
  return {
    seq: 1,
    date: '2026-12-01',
    store: '영광상회',
    name,
    phone: '010-0000-0000',
    goods: '배추',
    item: '농산물',
    amt: 3000,
    box: '1',
    addr: '동구 삼성동',
    gu: '동구',
    time: '오전 9:10',
    groupId: 11,
    groupFirst: true,
    groupSize: 1,
    ...extra
  };
}

function nestedDays(count) {
  const dump = [];
  for (let i = 0; i < count; i++) dump.push([good('중첩' + i, { date: '2026-01-01' })]);
  return dump;
}

const TODAY = todayKey();
const seed = {
  ['rows/' + TODAY]: [good('오늘고객', { date: TODAY })],
  'rows/2026-12-01': [
    good('김단골', { date: '2026-12-01' }),
    null,
    ['행이아님'],
    { name: undefined, store: '이름없음', addr: '서구', goods: '무', groupFirst: true }
  ],
  'rows/2026-12-02': [good('박단골', { date: '2026-12-02', store: '바다상회', addr: '중구 은행동' })],
  'rows/2026-12-03': [good('삼월고객', { date: '2026-12-03', store: '산들', addr: '유성구 봉명동', goods: '사과' })],
  'rows/2026-12-04': nestedDays(150),
  'rows/2026-12-05': [
    ...nestedDays(4),
    good('혼합고객', { date: '2026-12-05', store: '문창', addr: '중구 보문로', goods: '고등어' })
  ],
  'config/stores': ['영광상회', '바다상회', '산들', '문창']
};

const appMock = `export function initializeApp(){ return {}; }`;
const msgMock = `
export function getMessaging(){ return {}; }
export function getToken(){ return Promise.resolve(''); }
export function onMessage(){}
`;
const dbMock = `
const store = {};
const seed = window.__FB_SEED || {};
Object.keys(seed).forEach(k => { store[k] = seed[k]; });
const listeners = new Set();
window.__fbOps = [];
function record(op, path, data){
  window.__fbOps.push({ op, path, data });
}
function read(path){
  if(path === 'rows'){
    const all = {};
    Object.keys(store).forEach(k => {
      if(k.startsWith('rows/')) all[k.slice(5)] = store[k];
    });
    return Object.keys(all).length ? all : null;
  }
  return Object.prototype.hasOwnProperty.call(store, path) ? store[path] : null;
}
function snapOf(path){
  const v = read(path);
  return { exists: () => v != null, val: () => v };
}
export function getDatabase(){ return {}; }
export function ref(_db, path){ return { path: String(path) }; }
export function set(r, data){
  record('set', r.path, data);
  if(data === null) delete store[r.path];
  else store[r.path] = JSON.parse(JSON.stringify(data));
  listeners.forEach(l => { if(l.alive && l.path === r.path) l.cb(snapOf(r.path)); });
  return Promise.resolve();
}
export function get(r){
  record('get', r.path, null);
  const ms = (window.__FB_DELAY && window.__FB_DELAY[r.path]) || 0;
  return new Promise(resolve => {
    setTimeout(() => resolve(snapOf(r.path)), ms);
  });
}
export function onValue(r, cb){
  record('watch', r.path, null);
  const l = { path: r.path, cb, alive: true };
  listeners.add(l);
  setTimeout(() => { if(l.alive) cb(snapOf(r.path)); }, 0);
  return () => {
    l.alive = false;
    listeners.delete(l);
    record('unwatch', r.path, null);
  };
}
window.__fbListenerPaths = () => [...listeners].filter(l => l.alive).map(l => l.path);
`;

const stubJs = `window.kakao = window.kakao || { maps: { load(){}, LatLng: function(){}, Map: function(){}, event: { addListener(){}, trigger(){} }, services: {} } };`;

function check(name, cond, detail = '') {
  if (cond) {
    console.log('PASS', name);
  } else {
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.error('FAIL', name, detail);
  }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json'
};

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rel = decodeURIComponent(url.pathname === '/' ? 'index.html' : url.pathname).replace(/^\/+/, '');
      const body = await readFile(join(ROOT, rel));
      res.writeHead(200, { 'content-type': TYPES[extname(rel)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function setDate(page, value) {
  await page.evaluate(v => {
    const el = document.getElementById('fDate');
    el.value = v;
    el.dispatchEvent(new Event('change'));
  }, value);
}

async function waitRows(page, pred, label) {
  try {
    await page.waitForFunction(pred, null, { timeout: 4000 });
  } catch (e) {
    const text = await page.locator('#tbody').innerText().catch(() => '');
    throw new Error(label + ' timeout. table=' + text.slice(0, 300));
  }
}

async function main() {
  const server = await startServer();
  const port = server.address().port;
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const logs = [];
  page.on('pageerror', err => logs.push('pageerror: ' + err.message));
  page.on('console', msg => {
    if (msg.type() === 'error') logs.push('console: ' + msg.text());
  });

  await page.addInitScript(seedData => {
    sessionStorage.setItem('ds_auth', 'ok');
    window.__FB_SEED = seedData;
    window.__FB_DELAY = {};
  }, seed);
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.includes('firebase-app.js')) return route.fulfill({ contentType: 'application/javascript', body: appMock });
    if (url.includes('firebase-database.js')) return route.fulfill({ contentType: 'application/javascript', body: dbMock });
    if (url.includes('firebase-messaging.js')) return route.fulfill({ contentType: 'application/javascript', body: msgMock });
    if (url.includes('xlsx') || url.includes('jszip') || url.includes('kakao') || url.includes('dapi.kakao')) {
      return route.fulfill({ contentType: 'application/javascript', body: stubJs });
    }
    return route.continue();
  });

  await page.goto('http://127.0.0.1:' + port + '/index.html', { waitUntil: 'domcontentloaded' });
  await waitRows(page, `() => (document.getElementById('tbody')||{}).innerText && document.getElementById('tbody').innerText.includes('오늘고객')`, 'initial');

  const initialText = await page.locator('#tbody').innerText();
  check('정상 행이 표에 표시된다', initialText.includes('오늘고객') && initialText.includes('영광상회') && initialText.includes('배추'));
  check('초기 표에 undefined 행이 없다', !initialText.includes('undefined'));

  const guard = await page.evaluate(() => {
    const dump = normalizeRows({
      '2026-01-01': [{ name: 'a', store: 's', goods: 'g' }],
      '2026-01-02': [{ name: 'b', store: 's', goods: 'g' }]
    });
    const mixed = normalizeRows([
      [{ name: '중첩', store: 's' }],
      { name: '정상', store: '문창', addr: '중구', goods: '고등어' }
    ]);
    return {
      empty: isValidDateKey(''),
      bad: isValidDateKey('2026-02-31'),
      slash: isValidDateKey('2026-12-04/'),
      ok: isValidDateKey('2026-12-04'),
      dumpRows: dump.rows.length,
      dumpDropped: dump.dropped,
      mixedName: mixed.rows.map(r => r.name),
      mixedDropped: mixed.dropped,
      allowRootGet: _fbPathAllowed('rows', 'get'),
      denyRootWatch: _fbPathAllowed('rows', 'watch'),
      denyRootSet: _fbPathAllowed('rows', 'set'),
      denySlash: _fbPathAllowed('rows/', 'get'),
      denyBad: _fbPathAllowed('rows/2026-13-01', 'get'),
      allowDay: _fbPathAllowed('rows/2026-12-04', 'set'),
      allowConfig: _fbPathAllowed('config/stores', 'get')
    };
  });
  check('빈 날짜는 거부', guard.empty === false);
  check('없는 달력 날짜는 거부', guard.bad === false && guard.slash === false);
  check('정상 날짜는 허용', guard.ok === true);
  check('날짜 맵은 행으로 풀지 않는다', guard.dumpRows === 0 && guard.dumpDropped === 2);
  check('배열 원소 중 정상 행만 남긴다', guard.mixedDropped === 1 && guard.mixedName.length === 1 && guard.mixedName[0] === '정상');
  check('rows 루트 읽기만 허용하고 저장·감지는 막는다', guard.allowRootGet === true && guard.denyRootWatch === false && guard.denyRootSet === false);
  check('슬래시·잘못된 날짜 경로는 막는다', guard.denySlash === false && guard.denyBad === false && guard.allowDay === true && guard.allowConfig === true);

  await page.evaluate(() => { window.__fbOps = []; });
  await setDate(page, '');
  await page.waitForTimeout(200);
  const emptyOps = await page.evaluate(async () => {
    await loadRows('');
    await loadRows('2026-13-40');
    const before = window.__fbOps.length;
    const saved = await saveRows();
    const watched = window._fbWatch('rows/', () => {});
    const watchedRoot = window._fbWatch('rows', () => {});
    watched(); watchedRoot();
    return {
      saved,
      rows: rows.length,
      ops: window.__fbOps.slice(before),
      paths: window.__fbListenerPaths(),
      status: document.getElementById('syncStatus').textContent
    };
  });
  const badPaths = emptyOps.ops.map(o => o.path);
  check('빈 날짜 저장은 실패한다', emptyOps.saved === false, JSON.stringify(emptyOps.saved));
  check('빈 날짜는 목록을 비운다', emptyOps.rows === 0);
  check('빈 날짜로 rows 루트에 접근하지 않는다', badPaths.every(p => p !== 'rows' && p !== 'rows/' && !String(p).endsWith('/')), badPaths.join(','));
  check('빈 날짜에는 실시간 감지가 남지 않는다', emptyOps.paths.length === 0, emptyOps.paths.join(','));

  await page.evaluate(() => {
    window.__FB_DELAY = { 'rows/2026-12-01': 400 };
    window.__fbOps = [];
  });
  await page.evaluate(() => {
    const el = document.getElementById('fDate');
    el.value = '2026-12-01';
    el.dispatchEvent(new Event('change'));
    el.value = '2026-12-03';
    el.dispatchEvent(new Event('change'));
  });
  await waitRows(page, `() => document.getElementById('tbody').innerText.includes('삼월고객')`, 'fast-switch');
  await page.waitForTimeout(500);
  const switched = await page.evaluate(() => ({
    text: document.getElementById('tbody').innerText,
    names: rows.map(r => r && r.name),
    date: document.getElementById('fDate').value,
    paths: window.__fbListenerPaths()
  }));
  check('빠른 날짜 전환 후 마지막 날짜만 보인다', switched.text.includes('삼월고객') && !switched.text.includes('김단골') && !switched.names.includes('김단골'), switched.names.join(','));
  check('이전 날짜 리스너는 해제된다',
    switched.paths.some(p => p === 'rows/2026-12-03') && !switched.paths.some(p => p.includes('2026-12-01') || p === 'rows' || p === 'rows/'),
    switched.paths.join(','));

  const stale = await page.evaluate(async () => {
    await window._fbSet('rows/2026-12-01', [{ name: '덮어쓰기', store: '산들', addr: '유성구 봉명동', goods: '사과', groupFirst: true }]);
    const text = document.getElementById('tbody').innerText;
    await window._fbSet('rows/2026-12-01', [{
      seq: 1, date: '2026-12-01', store: '영광상회', name: '김단골', phone: '010-0000-0000',
      goods: '배추', item: '농산물', amt: 3000, box: '1', addr: '동구 삼성동', gu: '동구',
      time: '오전 9:10', groupId: 11, groupFirst: true, groupSize: 1
    }]);
    return text;
  });
  check('이전 날짜 저장이 현재 표를 덮어쓰지 않는다', stale.includes('삼월고객') && !stale.includes('덮어쓰기'));

  await page.evaluate(() => {
    localStorage.setItem('ds2_rows_2026-12-04', JSON.stringify([{
      seq: 1, date: '2026-12-04', store: '백업상점', name: '로컬백업', phone: '',
      goods: '파', item: '-', amt: '', box: '-', addr: '대덕구 오정동', gu: '대덕구',
      time: '오후 1:10', groupFirst: true, groupId: 9, groupSize: 1
    }]));
    window.__fbOps = [];
  });
  await setDate(page, '2026-12-04');
  await waitRows(page, `() => document.getElementById('tbody').innerText.includes('로컬백업')`, 'corrupt-backup');
  await page.waitForTimeout(200);
  const corrupt = await page.evaluate(() => ({
    text: document.getElementById('tbody').innerText,
    len: rows.length,
    sets: window.__fbOps.filter(o => o.op === 'set' && String(o.path).startsWith('rows'))
  }));
  const undefCount = (corrupt.text.match(/undefined/g) || []).length;
  check('손상된 150건은 undefined 행으로 보이지 않는다', undefCount === 0 && corrupt.len === 1 && corrupt.text.includes('로컬백업'), 'len=' + corrupt.len + ' undef=' + undefCount);
  check('손상 데이터를 불러올 때 서버를 덮어쓰지 않는다', corrupt.sets.length === 0, JSON.stringify(corrupt.sets));
  await page.screenshot({ path: '/opt/cursor/artifacts/corrupt-date-table.png', fullPage: false });

  await page.evaluate(() => { window.__fbOps = []; });
  await setDate(page, '2026-12-05');
  await waitRows(page, `() => document.getElementById('tbody').innerText.includes('혼합고객')`, 'mixed');
  const mixedView = await page.evaluate(async () => {
    const text = document.getElementById('tbody').innerText;
    const len = rows.length;
    const saved = await saveRows();
    const setOp = [...window.__fbOps].reverse().find(o => o.op === 'set' && o.path === 'rows/2026-12-05');
    const data = setOp && setOp.data;
    return {
      text, len, saved,
      isArray: Array.isArray(data),
      nested: Array.isArray(data) && data.some(r => Array.isArray(r) || !r || typeof r.name !== 'string'),
      names: Array.isArray(data) ? data.map(r => r.name) : []
    };
  });
  check('섞인 손상 원소는 표에서 빠진다', mixedView.len === 1 && mixedView.text.includes('혼합고객') && !mixedView.text.includes('undefined'));
  check('저장 시 정상 행만 기록된다', mixedView.saved === true && mixedView.isArray && !mixedView.nested && mixedView.names.join() === '혼합고객', JSON.stringify(mixedView.names));

  const blockedDump = await page.evaluate(async () => {
    const before = window.__fbOps.length;
    rows = {
      '2026-01-01': [{ name: '전체', store: 's', goods: 'g' }],
      '2026-01-02': [{ name: '덤프', store: 's', goods: 'g' }]
    };
    const saved = await saveRows();
    const ops = window.__fbOps.slice(before).filter(o => o.op === 'set');
    return { saved, sets: ops.length, len: rows.length, text: document.getElementById('tbody').innerText };
  });
  check('날짜 전체 덤프는 저장하지 않는다', blockedDump.saved === false && blockedDump.sets === 0, JSON.stringify(blockedDump));

  await setDate(page, '2026-12-03');
  await waitRows(page, `() => document.getElementById('tbody').innerText.includes('삼월고객')`, 'back-to-valid');

  await page.locator('button.hdr-btn', { hasText: '📂' }).click();
  await page.locator('#htab1').click();
  await page.waitForFunction(() => {
    const t = document.getElementById('histContent').innerText;
    return t && !t.includes('로드 중');
  }, null, { timeout: 4000 });
  const regulars = await page.locator('#histContent').innerText();
  check('단골 목록이 로딩에서 벗어난다', !regulars.includes('로드 중') && !regulars.includes('불러오지 못했습니다'), regulars.slice(0, 200));
  check('정상 단골만 가나다 순으로 보인다', regulars.includes('김단골') && regulars.includes('박단골') && regulars.indexOf('김단골') < regulars.indexOf('박단골'), regulars.slice(0, 300));
  check('이름 없는 행과 손상된 날짜는 단골에 없다', !regulars.includes('undefined') && !regulars.includes('중첩') && !regulars.includes('이름없음'));
  await page.screenshot({ path: '/opt/cursor/artifacts/regulars-list.png', fullPage: false });

  const errored = await page.evaluate(async () => {
    const orig = renderHistRegulars;
    renderHistRegulars = () => { throw new Error('boom'); };
    await renderHistContent();
    const text = document.getElementById('histContent').innerText;
    renderHistRegulars = orig;
    await renderHistContent();
    const recovered = document.getElementById('histContent').innerText;
    return { text, recovered };
  });
  check('예기치 않은 오류는 오류 안내로 바뀐다', errored.text.includes('불러오지 못했습니다') && !errored.text.includes('로드 중'));
  check('다시 열면 단골 목록이 복구된다', errored.recovered.includes('김단골') && errored.recovered.includes('박단골') && !errored.recovered.includes('로드 중'), errored.recovered.slice(0, 180));

  await page.locator('#htab0').click();
  await page.waitForFunction(() => !document.getElementById('histContent').innerText.includes('로드 중'));
  const datesTab = await page.locator('#histContent').innerText();
  check('날짜 탭도 손상 날짜 없이 표시된다', datesTab.includes('2026-12-01') && datesTab.includes('2026-12-02') && !datesTab.includes('undefined'));

  if (logs.length) console.log('browser logs:\n' + logs.join('\n'));
  await browser.close();
  server.close();
  if (failures.length) {
    console.error('\n' + failures.length + ' failed');
    failures.forEach(f => console.error(' - ' + f));
    process.exit(1);
  }
  console.log('\nAll checks passed');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
