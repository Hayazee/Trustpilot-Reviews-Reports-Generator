// tp_fetch.js — Trustpilot scraper (all languages), robust pagination, Branded PITS reports
// Node >= 18

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const puppeteer = require('puppeteer');
const { SingleBar, Presets } = require('cli-progress');
const chalk = require('chalk');

/* ---------------- Utils ---------------- */
function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(r => rl.question(q, a => { rl.close(); r(a.trim()); }));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#039;');
const qcsv = v => `"${String(v ?? '').replace(/"/g,'""')}"`;

function toPartsFromISO(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { day:'', mmm:'', yyyy:'', time:'', iso:'' };
  return {
    day: String(d.getUTCDate()), // no leading zero (matches sheet look)
    mmm: d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }), // Jan..Dec
    yyyy: String(d.getUTCFullYear()),
    time: d.toLocaleString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'UTC' }),
    iso: d.toISOString()
  };
}

/* ---------------- Parsers ---------------- */
async function parseNext(page) {
  const txt = await page.evaluate(() => document.getElementById('__NEXT_DATA__')?.textContent || null);
  if (!txt) return { rows: [], totalPages: null };
  let json; try { json = JSON.parse(txt); } catch { return { rows: [], totalPages: null }; }

  const rows = [];
  let totalPages = null;
  const stack = [json];

  const push = arr => {
    for (const r of arr) {
      const name = r?.consumer?.displayName || r?.consumer?.name || r?.consumerName || '';
      const stars = r?.rating || r?.stars || r?.ratingScore || r?.ratingValue || '';
      const iso   = r?.dates?.publishedDate || r?.dates?.created || r?.createdAt || r?.updatedAt || '';
      const reviewId = r?.id || r?.reviewId || r?.reviewUuid || '';
      const consumerId = r?.consumer?.id || r?.consumerId || '';
      const permalink = r?.url || r?.permalink || '';
      if (name && stars) rows.push({ name, stars: String(stars), iso, reviewId, consumerId, permalink });
    }
  };

  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;

    if (typeof cur.totalPages === 'number' && totalPages == null) totalPages = cur.totalPages;
    if (typeof cur.pageCount  === 'number' && totalPages == null) totalPages = cur.pageCount;
    if (cur?.pagination?.totalPages && totalPages == null) totalPages = cur.pagination.totalPages;

    if (Array.isArray(cur.reviews)) push(cur.reviews);
    if (Array.isArray(cur?.serviceReviewList?.reviews)) push(cur.serviceReviewList.reviews);

    for (const k in cur) {
      const v = cur[k];
      if (v && typeof v === 'object') stack.push(v);
    }
  }
  return { rows, totalPages };
}

async function parseDom(page) {
  const rows = await page.evaluate(() => {
    const res = [];
    const cards = document.querySelectorAll('[data-service-review-card-paper], article, div[class*="reviewCard"]');
    cards.forEach(card => {
      const name = card.querySelector('[data-consumer-name], a[href*="/users/"], span[class*="consumer"]')?.textContent?.trim() || '';
      const alt  = card.querySelector('img[alt*="Rated"]')?.alt || '';
      const m    = alt && alt.match(/Rated\s+(\d)\s+out of 5/i);
      const stars = m ? m[1] : '';
      const iso   = card.querySelector('time[datetime]')?.getAttribute('datetime') || '';
      const permalink = card.querySelector('a[href^="https://www.trustpilot.com/reviews/"]')?.href || '';
      res.push({ name, stars, iso, reviewId: '', consumerId: '', permalink });
    });
    return res;
  });
  return { rows, totalPages: null };
}

async function domTotalPages(page) {
  try {
    const last = await page.evaluate(() => {
      const nums = Array.from(document.querySelectorAll('a[aria-label*="Page"], button[aria-label*="Page"], a[href*="page="]'))
        .map(n => parseInt(n.textContent.trim(), 10)).filter(n => Number.isInteger(n));
      if (nums.length) return Math.max(...nums);
      const href = document.querySelector('link[rel="last"]')?.getAttribute('href');
      if (!href) return null;
      const m = href.match(/[?&]page=(\d+)/i);
      return m ? parseInt(m[1], 10) : null;
    });
    return last || null;
  } catch { return null; }
}

/* ---------------- Crawler (uses ?page=N&stars=S) ---------------- */
async function fetchStar(browser, base, star, bar) {
  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });

  // Speed: block heavy assets, keep XHR
  try {
    await page.setRequestInterception(true);
    page.on('request', req => {
      const t = req.resourceType();
      if (['image','media','font','stylesheet'].includes(t)) req.abort();
      else req.continue();
    });
  } catch {}

  const out = [];
  const seen = new Set();

  let pageNum = 1;
  let last = null;
  let noNewRows = 0;

  bar.setTotal(20);
  bar.update(0, { star, page: pageNum });

  while (true) {
    const url = `${base}?page=${pageNum}&stars=${star}`;
    bar.update(null, { star, page: pageNum });

    let attempts = 0;
    while (true) {
      try {
        await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
        await page.evaluate(() => document.querySelector('#onetrust-accept-btn-handler')?.click());
        await sleep(350 + Math.random()*250);
        const blocked = await page.evaluate(() => /unusual traffic|verify you are a human|captcha/i.test(document.body.innerText));
        if (blocked) throw new Error('BotCheck');
        break;
      } catch (e) {
        if (++attempts > 3) throw e;
        await sleep(900 * attempts);
      }
    }

    let { rows, totalPages } = await parseNext(page);
    if (!rows.length) ({ rows } = await parseDom(page));

    if (!last) {
      last = totalPages || await domTotalPages(page) || null;
      if (last) bar.setTotal(last);
    }

    let added = 0;
    for (const r of rows) {
      if (String(r.stars) !== String(star)) continue;
      const key = r.reviewId || `${r.consumerId}|${r.iso}|${r.stars}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const { day, mmm, yyyy, iso } = toPartsFromISO(r.iso);
      out.push({
        name: (r.name || '').replace(/\s+/g,' ').trim(),
        day, month: mmm, year: yyyy, stars: r.stars, iso,
        reviewId: r.reviewId || '', permalink: r.permalink || ''
      });
      added++;
    }
    noNewRows = added === 0 ? noNewRows + 1 : 0;

    const nextExists = await page.evaluate(() => {
      const n = document.querySelector('a[aria-label="Next page"], button[aria-label="Next page"]');
      if (!n) return false;
      const dis = n.getAttribute('aria-disabled') === 'true' || n.hasAttribute('disabled');
      return !dis;
    });

    if ((last && pageNum >= last) || (!nextExists && noNewRows >= 1)) break;
    pageNum++;
    bar.increment();
  }

  await page.close();
  return out;
}

/* ---------------- Sort & Outputs ---------------- */
function sortRows(rows, mode) {
  if (mode === '1') return rows.sort((a,b) => new Date(a.iso||0) - new Date(b.iso||0));         // Date Asc
  if (mode === '2') return rows.sort((a,b) => a.name.localeCompare(b.name));                     // Name A–Z
  if (mode === '3') return rows.sort((a,b) => parseInt(b.stars,10) - parseInt(a.stars,10));      // Stars 5→1
  return rows;
}

function csvWrite(file, rows) {
  const head = ['name','day','month','year','stars','review_id','review_url'].join(',');
  const lines = [head];
  for (const r of rows) {
    lines.push([qcsv(r.name), qcsv(r.day), qcsv(r.month), qcsv(r.year), qcsv(r.stars), qcsv(r.reviewId||''), qcsv(r.permalink||'')].join(','));
  }
  fs.writeFileSync(path.resolve(file), lines.join('\n'), 'utf8');
}

function jsonWrite(file, rows) {
  fs.writeFileSync(path.resolve(file), JSON.stringify(rows, null, 2), 'utf8');
}

function counts(rows) {
  let c5=0,c1=0,c432=0;
  for (const r of rows) {
    const s = +r.stars;
    if (s===5) c5++; else if (s===1) c1++; else if (s===2||s===3||s===4) c432++;
  }
  return { c5,c1,c432 };
}

/* ----- Branded PITS theme (HTML+CSS) ----- */
function buildHtmlCss(company, starsScope, sortMode, rows) {
  const sortLabel = sortMode === '1' ? 'Date (Ascending)' : sortMode === '2' ? 'Name (A–Z)' : 'Stars (5→1)';
  const now = toPartsFromISO(new Date().toISOString());
  const generated = `${now.day}/${now.mmm}/${now.yyyy} ${now.time} (UTC)`;
  const { c5,c1,c432 } = counts(rows);

  const tr = rows.map(r => `
    <tr>
      <td class="name">${esc(r.name)}</td>
      <td class="day">${esc(r.day)}</td>
      <td class="month">${esc(r.month)}</td>
      <td class="year">${esc(r.year)}</td>
      <td class="stars s${esc(String(r.stars))}">${esc(String(r.stars))}</td>
    </tr>
  `).join('');

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${esc(company.toUpperCase())} — Trustpilot Reviews</title>
<link rel="stylesheet" href="${esc(`${company}.pits.css`)}">
</head>
<body>
  <div class="header">
    <h1>${esc(company.toUpperCase())} — Trustpilot Reviews</h1>
    <div class="meta">Stars: <b>${esc(starsScope)}</b> • Sorted by: <b>${esc(sortLabel)}</b> • Generated: ${esc(generated)}</div>
  </div>

  <div class="cards">
    <div class="card green"><div class="t">Total 5-Stars</div><div class="v">${esc(String(c5))}</div></div>
    <div class="card red"><div class="t">Total 1-Stars</div><div class="v">${esc(String(c1))}</div></div>
    <div class="card amber"><div class="t">4/3/2 Stars</div><div class="v">${esc(String(c432))}</div></div>
  </div>

  <table class="grid">
    <thead>
      <tr><th class="name">Name</th><th class="day">Day</th><th class="month">Month</th><th class="year">Year</th><th class="stars">Stars</th></tr>
    </thead>
    <tbody>${tr}</tbody>
  </table>

  <div class="footer">© ${new Date().getUTCFullYear()} ${esc(company.toUpperCase())} • Trustpilot export</div>
</body>
</html>`;

  const css = `
@page { size: A4; margin: 12mm; }
*{box-sizing:border-box}
body{font-family:Arial,Helvetica,sans-serif;color:#0f172a;background:#fff}
.header{margin-bottom:8px}
.header h1{margin:0 0 6px 0;font-size:22px;color:#0f172a}
.meta{font-size:12px;color:#64748b}

.cards{display:flex;gap:12px;margin:14px 0 16px 0}
.card{flex:0 0 180px;border-radius:10px;padding:12px 14px;background:#fff;border:1px solid #e2e8f0;box-shadow:0 1px 2px rgba(0,0,0,.03)}
.card .t{font-size:12px;color:#334155;font-weight:600;margin-bottom:4px}
.card .v{font-size:22px;font-weight:800}
.card.green{border-color:#22c55e;background:linear-gradient(0deg,#ecfdf5,white)}
.card.red{border-color:#ef4444;background:linear-gradient(0deg,#fef2f2,white)}
.card.amber{border-color:#f59e0b;background:linear-gradient(0deg,#fffbeb,white)}

table.grid{width:100%;border-collapse:collapse;table-layout:fixed;font-size:11px}
thead th{background:#0ea5e9;color:#fff;border:1px solid #d0d7e2;padding:8px 6px;text-align:left}
td{border:1px solid #e2e8f0;padding:8px 6px;text-align:left}
.name{width:42%}.day{width:10%}.month{width:16%}.year{width:16%}.stars{width:10%;text-align:center;font-weight:700;border-left:0}

.stars.s5{background:#00b67a;color:#fff}
.stars.s4{background:#73cf11;color:#0f172a}
.stars.s3{background:#ffce00;color:#0f172a}
.stars.s2{background:#ff8622;color:#fff}
.stars.s1{background:#ff3722;color:#fff}

.footer{text-align:center;margin-top:10px;color:#64748b;font-size:10px}
`;
  return { html, css };
}

/* ----- PDF from HTML (inline CSS) ----- */
async function pdfFromHtml(browser, file, html, css) {
  const page = await browser.newPage();
  const inline = html.replace(/<link rel="stylesheet" href="[^"]+">/, `<style>${css}</style>`);
  await page.setContent(inline, { waitUntil: 'load' });
  await page.pdf({
    path: path.resolve(file),
    format: 'A4',
    printBackground: true,
    margin: { top: '12mm', right: '12mm', bottom: '12mm', left: '12mm' }
  });
  await page.close();
}

/* ---------------- Main ---------------- */
(async () => {
  const company = (await ask('Company (e.g., hoster.pk or theserverlicense.com): ')).trim();
  if (!company) { console.error('Company is required.'); process.exit(1); }
  const base = `https://www.trustpilot.com/review/${company}`;
  console.log(chalk.cyan(`\nTarget: ${base}`));

  const starsInput = await ask('\nStar value(s) (e.g., 5 or 1,3,5; blank = 1–5): ');
  const stars = (starsInput || '1,2,3,4,5').split(',').map(s=>s.trim()).filter(s=>/^[1-5]$/.test(s));
  if (!stars.length) { console.error('No valid star values.'); process.exit(1); }

  const sortMode = await ask('Sort by:\n 1) Date Ascending\n 2) Name (A–Z)\n 3) Stars (5→1)\nChoose (1,2,3): ');
  if (!['1','2','3'].includes(sortMode)) { console.error('Invalid sort option.'); process.exit(1); }

  let outputMode = '2';
  if (stars.length > 1) {
    const m = await ask('Output mode:\n 1) Separate per star\n 2) One merged file\nChoose (1,2): ');
    if (!['1','2'].includes(m)) { console.error('Invalid output mode.'); process.exit(1); }
    outputMode = m;
  } else {
    console.log(chalk.gray('Single star → merged output.'));
  }

  console.log('\nOutput types (select any):\n 1) CSV\n 2) PDF\n 3) JSON\n 4) HTML + CSS');
  const types = await ask('Choose by number (comma-separated): ');
  const T = new Set(types.split(',').map(s=>s.trim()).filter(Boolean));
  const wantCSV = T.has('1'), wantPDF = T.has('2'), wantJSON = T.has('3'), wantHTML = T.has('4');
  if (!wantCSV && !wantPDF && !wantJSON && !wantHTML) { console.error('Pick at least one output type.'); process.exit(1); }

  let htmlMode = '2';
  if (wantHTML) {
    const ans = await ask('HTML storage:\n 1) Separate .html + .css\n 2) Single .html (embedded CSS)\nChoose (1,2) [Enter=2]: ');
    if (ans === '1' || ans === '2') htmlMode = ans;
  }

  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage','--no-first-run','--no-default-browser-check'],
    defaultViewport: { width: 1366, height: 768 }
  });

  try {
    const bar = new SingleBar({
      format: `${chalk.gray('Crawl')} ${chalk.yellow('{star}★')} | Page {page} | {bar} {percentage}%`,
      barCompleteChar: '█', barIncompleteChar: '░', hideCursor: true, stopOnComplete: false, clearOnComplete: false
    }, Presets.shades_classic);

    const byStar = new Map();
    for (const s of stars) {
      bar.start(20, 0, { star: s, page: 1 });
      const rows = await fetchStar(browser, base, s, bar);
      bar.stop();
      byStar.set(s, rows);
      console.log(chalk.green(`★ ${s}: ${rows.length} rows`));
    }

    const writeSet = async (label, rows) => {
      const sorted = sortRows(rows, sortMode);
      const baseName = `${company}_${Array.isArray(label)?label.join(''):label}Stars_Reviews`;

      if (wantCSV) { csvWrite(`${baseName}.csv`, sorted); console.log(chalk.green(`✔ CSV: ${baseName}.csv (${sorted.length})`)); }
      if (wantJSON) { jsonWrite(`${baseName}.json`, sorted); console.log(chalk.green(`✔ JSON: ${baseName}.json (${sorted.length})`)); }
      if (wantHTML || wantPDF) {
        const starsScope = Array.isArray(label) ? label.join(', ') : String(label);
        const { html, css } = buildHtmlCss(company, starsScope, sortMode, sorted);

        if (wantHTML) {
          if (htmlMode === '1') {
            const htmlOut = `${baseName}.html`, cssOut = `${company}.pits.css`;
            fs.writeFileSync(htmlOut, html, 'utf8');
            fs.writeFileSync(cssOut, css, 'utf8');
            console.log(chalk.green(`✔ HTML+CSS: ${htmlOut}, ${cssOut}`));
          } else {
            const inline = html.replace(/<link rel="stylesheet" href="[^"]+">/, `<style>${css}</style>`);
            const htmlOut = `${baseName}.html`;
            fs.writeFileSync(htmlOut, inline, 'utf8');
            console.log(chalk.green(`✔ HTML (embedded): ${htmlOut}`));
          }
        }
        if (wantPDF) {
          await pdfFromHtml(browser, `${baseName}.pdf`, html, css);
          console.log(chalk.green(`✔ PDF: ${baseName}.pdf`));
        }
      }
    };

    if (outputMode === '1') {
      for (const s of stars) await writeSet(s, byStar.get(s) || []);
    } else {
      const merged = [];
      const seen = new Set();
      for (const s of stars) {
        for (const r of (byStar.get(s) || [])) {
          const key = r.reviewId || `${r.name}|${r.iso}|${r.stars}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(r);
        }
      }
      const label = stars.length === 5 ? 'All' : stars.slice().sort((a,b)=>b-a).join('');
      await writeSet(label, merged);
    }

    console.log(chalk.cyan('\nDone.'));
  } finally {
    await browser.close();
  }
})();
