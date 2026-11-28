#!/usr/bin/env node
/* ==========================================================================
   STARGROUND — daily environment & circular-economy news picker

   Runs once a day from .github/workflows/news.yml (Node 20+, no packages).
   1. Reads publisher RSS feeds (headline + link + the publisher's own excerpt).
   2. Optionally adds Naver News search results when NAVER_CLIENT_ID and
      NAVER_CLIENT_SECRET are set — this widens 고물상 coverage a lot.
   3. Scores every item for relevance, drops incidents/crime and duplicates,
      and keeps 4–5 per day: up to 3 자원순환·고물상 + the rest 환경·기후.
   4. Looks up each pick's own og:image so the page can show a small thumbnail
      linking back to the article (the image URL is stored, never re-hosted).
   5. Writes data/news.json (source of truth) and data/news.js, which the
      page loads with a plain <script> tag so it also works from file://.

   Usage:  node scripts/update-news.mjs              # today's picks
           node scripts/update-news.mjs --backfill 3 # also fill the 3 previous days
           node scripts/update-news.mjs --dry        # print, don't write
   ========================================================================== */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_JSON = join(ROOT, 'data', 'news.json');
const OUT_JS = join(ROOT, 'data', 'news.js');

const PER_DAY = 5;          // target picks per day
const MIN_PER_DAY = 4;      // widen the window until at least this many
const CIRCULAR_MAX = 3;     // at most this many 자원순환·고물상 picks per day
const PER_SOURCE_MAX = 2;   // diversity: at most this many per outlet per day
const KEEP_DAYS = 30;       // archive length

/* env: true  → environment-focused outlet; its env-keyword items qualify easily.
   env: false → general/industry outlet; only strong keyword matches qualify. */
const FEEDS = [
  { name: '환경일보',         url: 'https://www.hkbs.co.kr/rss/allArticle.xml',          env: true  },
  { name: '그린포스트코리아', url: 'https://www.greenpostkorea.co.kr/rss/allArticle.xml', env: true  },
  { name: '한국환경신문',     url: 'https://www.ecotiger.co.kr/rss/allArticle.xml',      env: true  },
  { name: '워터저널',         url: 'https://www.waterjournal.co.kr/rss/allArticle.xml',  env: true  },
  { name: '임팩트온',         url: 'https://www.impacton.net/rss/allArticle.xml',        env: true  },
  { name: '이투뉴스',         url: 'https://www.e2news.com/rss/allArticle.xml',          env: true  },
  { name: '투데이에너지',     url: 'https://www.todayenergy.kr/rss/allArticle.xml',      env: true  },
  { name: '에너지데일리',     url: 'https://www.energydaily.co.kr/rss/allArticle.xml',   env: true  },
  { name: 'ESG경제',          url: 'https://www.esgeconomy.com/rss/allArticle.xml',      env: true  },
  { name: '녹색경제신문',     url: 'https://www.greened.kr/rss/allArticle.xml',          env: false },
  { name: '철강금속신문',     url: 'https://www.snmnews.com/rss/allArticle.xml',         env: false },
];

const NAVER_QUERIES = [
  { q: '고물상',           cat: 'circular' },
  { q: '폐지 수집',        cat: 'circular' },
  { q: '고철 시세',        cat: 'circular' },
  { q: '자원순환',         cat: 'circular' },
  { q: '재활용 정책',      cat: 'circular' },
  { q: '탄소배출권',       cat: 'env' },
  { q: '기후에너지환경부', cat: 'env' },
];

/* ---------- relevance ---------- */
const CIRCULAR_TERMS = [
  [/고물상/, 7],
  [/폐지\s?(수집|줍|가격|값|단가|수거|압축)|폐지값|폐지 줍/, 5],
  [/고철|철스크랩|스크랩/, 4],
  [/비철/, 2],
  [/재활용|재사용|자원순환|순환경제|재자원화|업사이클/, 3],
  [/재생원료|도시광산|폐배터리|폐플라스틱|폐비닐|폐의류|폐섬유|폐가전|폐금속|폐자원/, 3],
  [/폐기물|분리배출|분리수거|EPR|생산자책임/, 2],
];
const ENV_TERMS = [
  [/배출권|탄소시장|자발적\s?탄소|MRV|탄소크레딧|탄소 크레딧/, 5],
  [/온실가스|탄소중립|넷제로|감축/, 3],
  [/기후에너지환경부|환경부|기후위기|기후변화|기후/, 2],
  [/탄소|미세먼지|대기오염|수질|오염|생태|생물다양성|플라스틱|폭염|가뭄|홍수/, 2],
  [/재생에너지|친환경|녹색|ESG|환경/, 1],
];
const NOT_CIRCULAR = /핵폐기물|방사성|사용후핵연료/;
/* corporate site: keep incidents, crime and personnel notices out of the feed */
const EXCLUDE = /절도|훔치|훔쳐|살인|살해|폭행|검거|체포|구속|송치|사기|마약|숨진|숨져|사망|시신|성폭|성추행|추락|화재|불이 나|불나|\[인사\]|\[부고\]|부음|\[동정\]|\[알림\]|\[표\]|사고\(社告\)/;
/* company award / CSR press releases: allowed, but ranked below real news */
const PR = /수상|시상|선정|봉사활동|기부|후원|협약식|캠페인/;

function score(terms, text){
  let s = 0;
  for (const [re, w] of terms) if (re.test(text)) s += w;
  return s;
}

/* ---------- text helpers ---------- */
const ENTITIES = { amp:'&', lt:'<', gt:'>', quot:'"', apos:"'", nbsp:' ', middot:'·', hellip:'…', lsquo:'‘', rsquo:'’', ldquo:'“', rdquo:'”' };
function decode(s){
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}
function clean(s){
  /* decode twice: some feeds double-escape (&amp;quot;) */
  return decode(decode(s)).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
function tag(block, name){
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? m[1] : '';
}
function excerpt(s, n = 120){
  /* drop leading bylines: "[에너지데일리 변국영 기자 ]", "【서울=뉴시스】", "(서울=연합뉴스) 홍길동 기자 =" */
  s = clean(s)
    .replace(/^(\s*[\[【(][^\]】)]{0,40}[\]】)]\s*)+/, '')
    .replace(/^[가-힣]{2,4}\s?기자\s?=\s*/, '');
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  const sp = cut.lastIndexOf(' ');
  return (sp > n * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.·…]+$/, '') + '…';
}
/* "2026-11-28 15:37:47" (KST, no zone — common in Korean CMS feeds) or RFC 822 */
function parseDate(s){
  s = clean(s);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (m) return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}+09:00`);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : NaN;
}
function kstDate(ts){
  return new Date(ts + 9 * 3600e3).toISOString().slice(0, 10);
}
function kstIso(ts){
  return new Date(ts + 9 * 3600e3).toISOString().slice(0, 19) + '+09:00';
}
function normTitle(t){
  return t.replace(/\[[^\]]*\]|\([^)]*\)/g, '').replace(/[^0-9a-zA-Z가-힣]/g, '').toLowerCase();
}
function bigrams(s){
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}
function similar(a, b){
  const A = bigrams(a), B = bigrams(b);
  if (!A.size || !B.size) return false;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  /* Jaccard catches rewrites; overlap catches a short headline inside a long one
     ("환경산업기술원, 제주 탄소중립 실현에 힘보태" vs "한국환경산업기술원-제주도, 탄소중립 실현…") */
  return inter / (A.size + B.size - inter) > 0.5 || (Math.min(A.size, B.size) >= 10 && inter / Math.min(A.size, B.size) > 0.55);
}
function idOf(url){
  return createHash('sha1').update(url).digest('hex').slice(0, 12);
}
function safeUrl(u){
  u = clean(u);
  return /^https?:\/\//i.test(u) ? u.replace(/^http:\/\//i, 'https://') : '';
}

/* ---------- fetch ---------- */
async function get(url, headers = {}){
  const r = await fetch(url, {
    signal: AbortSignal.timeout(20000),
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; StargroundNewsBot/1.0; +https://jy3266.github.io/Starground_Inc/)', ...headers },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const head = buf.subarray(0, 200).toString('latin1');
  const enc = (head.match(/encoding=["']([^"']+)["']/i) || [])[1];
  return enc && !/utf-?8/i.test(enc) ? new TextDecoder(enc).decode(buf) : buf.toString('utf8');
}

async function readFeed(feed){
  const xml = await get(feed.url);
  return xml.split(/<item[\s>]/i).slice(1).map(block => {
    const link = safeUrl(tag(block, 'link')) || safeUrl(tag(block, 'guid'));
    return {
      title: clean(tag(block, 'title')),
      url: link,
      source: feed.name,
      ts: parseDate(tag(block, 'pubDate') || tag(block, 'dc:date')),
      desc: excerpt(tag(block, 'description')),
      envOutlet: feed.env,
    };
  });
}

const DOMAIN_NAMES = {
  'yna.co.kr':'연합뉴스', 'newsis.com':'뉴시스', 'news1.kr':'뉴스1', 'chosun.com':'조선일보', 'joongang.co.kr':'중앙일보',
  'donga.com':'동아일보', 'hani.co.kr':'한겨레', 'khan.co.kr':'경향신문', 'hankookilbo.com':'한국일보', 'seoul.co.kr':'서울신문',
  'kmib.co.kr':'국민일보', 'munhwa.com':'문화일보', 'segye.com':'세계일보', 'hankyung.com':'한국경제', 'mk.co.kr':'매일경제',
  'sedaily.com':'서울경제', 'edaily.co.kr':'이데일리', 'mt.co.kr':'머니투데이', 'fnnews.com':'파이낸셜뉴스', 'asiae.co.kr':'아시아경제',
  'heraldcorp.com':'헤럴드경제', 'etnews.com':'전자신문', 'zdnet.co.kr':'지디넷코리아', 'nocutnews.co.kr':'노컷뉴스', 'ohmynews.com':'오마이뉴스',
  'kbs.co.kr':'KBS', 'imbc.com':'MBC', 'sbs.co.kr':'SBS', 'ytn.co.kr':'YTN', 'jtbc.co.kr':'JTBC', 'mbn.co.kr':'MBN',
  'hkbs.co.kr':'환경일보', 'greenpostkorea.co.kr':'그린포스트코리아', 'ecotiger.co.kr':'한국환경신문', 'impacton.net':'임팩트온',
  'e2news.com':'이투뉴스', 'todayenergy.kr':'투데이에너지', 'energydaily.co.kr':'에너지데일리', 'esgeconomy.com':'ESG경제',
  'greened.kr':'녹색경제신문', 'snmnews.com':'철강금속신문', 'waterjournal.co.kr':'워터저널', 'newspim.com':'뉴스핌', 'dt.co.kr':'디지털타임스',
};
function outletOf(url){
  try {
    const host = new URL(url).hostname.replace(/^(www|m|news|n)\./, '');
    for (const d in DOMAIN_NAMES) if (host === d || host.endsWith('.' + d)) return DOMAIN_NAMES[d];
    return host;
  } catch { return ''; }
}

async function readNaver(){
  const id = process.env.NAVER_CLIENT_ID, secret = process.env.NAVER_CLIENT_SECRET;
  if (!id || !secret) return [];
  const out = [];
  for (const { q } of NAVER_QUERIES){
    try {
      const body = await get(`https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(q)}&display=30&sort=date`,
        { 'X-Naver-Client-Id': id, 'X-Naver-Client-Secret': secret });
      for (const it of JSON.parse(body).items || []){
        const url = safeUrl(it.originallink) || safeUrl(it.link);
        if (!url) continue;
        out.push({ title: clean(it.title), url, source: outletOf(url), ts: parseDate(it.pubDate), desc: excerpt(it.description), envOutlet: false });
      }
      console.log(`  naver "${q}": ${(JSON.parse(body).items || []).length}`);
    } catch (e){
      console.log(`  naver "${q}" failed: ${e.message}`);
    }
  }
  return out;
}

/* ---------- classify & pick ---------- */
function classify(it){
  const text = it.title;
  if (!text || !it.url || EXCLUDE.test(text)) return null;
  const c = NOT_CIRCULAR.test(text) ? 0 : score(CIRCULAR_TERMS, text);
  const e = score(ENV_TERMS, text);
  const pr = PR.test(text) ? 3 : 0;
  if (c >= 3) return { ...it, cat: 'circular', score: c + Math.min(e, 3) - pr };
  if (e >= (it.envOutlet ? 2 : 5)) return { ...it, cat: 'env', score: e + (it.envOutlet ? 1 : 0) - pr };
  return null;
}

function pick(pool, from, to, taken){
  const cands = pool
    .filter(it => it.score > 0 && Number.isFinite(it.ts) && it.ts >= from && it.ts < to)
    .sort((a, b) => b.score - a.score || b.ts - a.ts);
  const out = [], perSource = {};
  const isDup = it => taken.urls.has(it.url) || taken.titles.some(t => similar(t, normTitle(it.title)));
  const take = it => {
    out.push(it);
    taken.urls.add(it.url);
    taken.titles.push(normTitle(it.title));
    perSource[it.source] = (perSource[it.source] || 0) + 1;
  };
  for (const it of cands){
    if (out.filter(x => x.cat === 'circular').length >= CIRCULAR_MAX) break;
    if (it.cat !== 'circular' || isDup(it) || (perSource[it.source] || 0) >= PER_SOURCE_MAX) continue;
    take(it);
  }
  for (const it of cands){
    if (out.length >= PER_DAY) break;
    if (it.cat !== 'env' || isDup(it) || (perSource[it.source] || 0) >= PER_SOURCE_MAX) continue;
    take(it);
  }
  /* still short (thin news day): relax the per-outlet cap and allow more circular */
  for (const it of cands){
    if (out.length >= PER_DAY) break;
    if (isDup(it)) continue;
    take(it);
  }
  return out.sort((a, b) => (a.cat === b.cat ? b.ts - a.ts : a.cat === 'circular' ? -1 : 1));
}

function shape(it){
  return { id: idOf(it.url), cat: it.cat, title: it.title, source: it.source, url: it.url, published: kstIso(it.ts), excerpt: it.desc };
}

/* The article's own representative image (og:image), shown as a small thumbnail
   that links back to the article. Stored as a URL only — never re-hosted.
   '' means "looked, found none" so the page is not fetched again. */
async function ogImage(url){
  try {
    const html = await get(url);
    const head = html.slice(0, 200000);
    const tagM = head.match(/<meta\b[^>]*(?:property|name)=["'](?:og:image|twitter:image)["'][^>]*>/i);
    const src = tagM && (tagM[0].match(/content=["']([^"']+)["']/i) || [])[1];
    if (!src) return '';
    const abs = new URL(decode(src).trim(), url).href;
    return /^https?:\/\//i.test(abs) ? abs.replace(/^http:\/\//i, 'https://') : '';
  } catch { return ''; }
}
async function addImages(items, limit = 60){
  const todo = items.filter(it => it.image === undefined).slice(0, limit);
  for (let i = 0; i < todo.length; i += 6){
    await Promise.all(todo.slice(i, i + 6).map(async it => { it.image = await ogImage(it.url); }));
  }
  return todo.length;
}

/* ---------- main ---------- */
async function main(){
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const bi = args.indexOf('--backfill');
  const backfill = bi >= 0 ? Math.max(0, Math.min(7, parseInt(args[bi + 1], 10) || 0)) : 0;

  let store = { updated: null, days: [] };
  try { store = JSON.parse(await readFile(OUT_JSON, 'utf8')); } catch { /* first run */ }

  console.log('Reading feeds');
  const raw = [];
  const results = await Promise.allSettled(FEEDS.map(readFeed));
  results.forEach((r, i) => {
    if (r.status === 'fulfilled'){ raw.push(...r.value); console.log(`  ${FEEDS[i].name}: ${r.value.length}`); }
    else console.log(`  ${FEEDS[i].name} failed: ${r.reason && r.reason.message}`);
  });
  const naver = await readNaver();
  raw.push(...naver);

  const pool = raw.map(classify).filter(Boolean);
  console.log(`Pool: ${raw.length} items → ${pool.length} relevant (${pool.filter(x => x.cat === 'circular').length} circular)`);

  const now = Date.now();
  const today = kstDate(now);
  const dayStart = d => Date.parse(`${d}T00:00:00+09:00`);

  /* days being (re)built this run are excluded from the "already shown" set */
  const rebuild = new Set([today]);
  for (let k = 1; k <= backfill; k++) rebuild.add(kstDate(now - k * 86400e3));
  const kept = store.days.filter(d => !rebuild.has(d.date));
  const taken = { urls: new Set(), titles: [] };
  kept.forEach(d => d.items.forEach(it => { taken.urls.add(it.url); taken.titles.push(normTitle(it.title)); }));

  const fresh = [];
  for (let k = backfill; k >= 1; k--){
    const d = kstDate(now - k * 86400e3);
    const items = pick(pool, dayStart(d), dayStart(d) + 86400e3, taken);
    if (items.length) fresh.push({ date: d, items: items.map(shape) });
  }
  /* today: the last 36 h, widened on thin days */
  let items = [];
  for (const hours of [36, 72, 120]){
    const trial = { urls: new Set(taken.urls), titles: taken.titles.slice() };
    items = pick(pool, now - hours * 3600e3, now + 3600e3, trial);
    if (items.length >= MIN_PER_DAY || hours === 120){ taken.urls = trial.urls; taken.titles = trial.titles; break; }
  }
  if (items.length) fresh.push({ date: today, items: items.map(shape) });

  const days = [...kept, ...fresh].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, KEEP_DAYS);
  const looked = dry ? 0 : await addImages(days.flatMap(d => d.items));
  if (looked) console.log(`Looked up thumbnails for ${looked} item(s)`);
  const sources = FEEDS.filter((f, i) => results[i].status === 'fulfilled').map(f => f.name);
  if (naver.length) sources.push('네이버 뉴스 검색');
  const next = { updated: kstIso(now), sources, days };

  for (const d of fresh){
    console.log(`\n${d.date} — ${d.items.length} picks`);
    d.items.forEach(it => console.log(`  [${it.cat}] ${it.title}  · ${it.source} ${it.published.slice(5, 16)}`));
  }
  if (!fresh.length && !looked){
    console.log('\nNo relevant items found; leaving the archive untouched.');
    return;
  }
  if (dry) return;

  await mkdir(dirname(OUT_JSON), { recursive: true });
  const json = JSON.stringify(next, null, 2);
  await writeFile(OUT_JSON, json + '\n');
  await writeFile(OUT_JS,
    '/* Generated by scripts/update-news.mjs — do not edit by hand. */\n' +
    'window.SG_NEWS = ' + json + ';\n');
  console.log(`\nWrote ${days.length} day(s) to data/news.json and data/news.js`);
}

main().catch(e => { console.error(e); process.exit(1); });
