// Drives the real page in Chrome: upload a PDF, read it, check the derived files. Needs puppeteer-core and a Chrome.
//   PUPPETEER_DIR=/path/to/node_modules CHROME=/usr/bin/google-chrome node test/browser-e2e.cjs
const path = require('path'), fs = require('fs'), http = require('http'), assert = require('assert');
const pdir = process.env.PUPPETEER_DIR || path.join(__dirname, 'node_modules');
let puppeteer; try { puppeteer = require(path.join(pdir, 'puppeteer-core')); } catch { console.log('browser-e2e: skipped (no puppeteer-core)'); process.exit(0); }
const chrome = process.env.CHROME || '/usr/bin/google-chrome';
const root = path.join(__dirname, '..');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.gz': 'application/gzip', '.pdf': 'application/pdf' };
const server = http.createServer((q, r) => {
  const f = path.join(root, decodeURIComponent(q.url.split('?')[0]).replace(/^\/$/, '/index.html'));
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'access-control-allow-origin': '*' }); fs.createReadStream(f).pipe(r);
});
(async () => {
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox'] });
  let failed = 0;
  const t = async (name, fn) => { try { await fn(); console.log('  ok   ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n', e.message); } };
  const readOne = async (file) => {
    const page = await browser.newPage(); const logs = [];
    page.on('console', m => logs.push(m.text())); page.on('pageerror', e => logs.push('PAGEERROR ' + e.message));
    await page.goto(url, { waitUntil: 'load' });
    const input = await page.$('#filein'); await input.uploadFile(path.join(root, 'test/fixtures', file));
    await page.waitForFunction(() => document.querySelector('.pdfpanel button.primary'), { timeout: 15000 });
    await page.click('.pdfpanel button.primary');
    await page.waitForFunction(() => document.querySelector('.derived') || (document.querySelector('.pdfpanel .muted') && /could not|does not match|did not|would not|Error|Nothing was run/i.test(document.querySelector('.pdfpanel .muted').textContent)), { timeout: 180000 });
    const res = await page.evaluate(() => ({ derived: !!document.querySelector('.derived'), banner: document.querySelector('.derived')?.innerText, status: document.querySelector('.pdfpanel .muted')?.textContent, hash: location.hash, textSha: (/u=local:([0-9a-f]{64})&n=[^&]*&d=/.exec(location.hash) || [])[1] }));
    return { page, res, logs };
  };
  await t('a text PDF is read in Chrome and the derived text is a source of its own', async () => {
    const { res, logs, page } = await readOne('text.pdf');
    assert.ok(res.derived, 'no banner: ' + res.status + '\n' + logs.join('\n'));
    assert.match(res.banner, /2 pages: 2 from the PDF’s own text/);
    assert.match(res.hash, /u=local:[0-9a-f]{64}/); assert.match(res.hash, /d=[0-9a-f]{64}/);
    await page.close();
  });
  await t('a scanned PDF is read by OCR in Chrome', async () => {
    const { res, logs, page } = await readOne('scan.pdf');
    assert.ok(res.derived, 'no banner: ' + res.status + '\n' + logs.join('\n'));
    assert.match(res.banner, /by OCR/);
    await page.close();
  });
  await t('the text from Chrome is byte for byte the text Node makes (same recipe, same OCR core), for text, scanned and mixed PDFs', async () => {
    const { createRequire } = require('module'), deps = process.env.ARCHIVEO_DEPS;
    if (!deps) { console.log('       (skipped: set ARCHIVEO_DEPS to compare with Node)'); return; }
    const dreq = createRequire(path.join(deps, 'x.js')), { execFileSync } = require('child_process');
    for (const f of ['text.pdf', 'scan.pdf', 'mixed.pdf']) {
      const { res, page } = await readOne(f); await page.close();
      const sha = execFileSync('node', ['-e', `
        (async()=>{const D=require(${JSON.stringify(path.join(root, 'derive.js'))}),alh=require(${JSON.stringify(path.join(root, 'vendor/alhazen.js'))});
        const pdfjs=await import(${JSON.stringify(require('url').pathToFileURL(path.join(deps, 'pdfjs-dist/legacy/build/pdf.mjs')).href)});
        const {createCanvas}=require(${JSON.stringify(path.join(deps, '@napi-rs/canvas'))});const T=require(${JSON.stringify(path.join(deps, 'tesseract.js'))});
        const rp=async(pg,sc)=>{const vp=pg.getViewport({scale:sc});const c=createCanvas(Math.ceil(vp.width),Math.ceil(vp.height));await pg.render({canvasContext:c.getContext('2d'),canvas:c,viewport:vp}).promise;const k=700/Math.max(c.width,c.height),w=Math.max(1,Math.round(c.width*k)),h=Math.max(1,Math.round(c.height*k));const s=createCanvas(w,h);s.getContext('2d').drawImage(c,0,0,w,h);const id=s.getContext('2d').getImageData(0,0,w,h);return{image:c.toBuffer('image/png'),scene:{data:id.data,width:w,height:h}}};
        const ocr=D.tesseractOcr(T,{workerOptions:{langPath:${JSON.stringify(path.join(deps, '@tesseract.js-data/eng/4.0.0_best_int'))}}});
        const o=await D.readPdf(new Uint8Array(require('fs').readFileSync(${JSON.stringify(path.join(root, 'test/fixtures', f))})),{pdfjs,alhazen:alh,ocr,renderPage:rp,rawContext:{name:${JSON.stringify(f)}}});
        await ocr.close();console.log(o.textSha256)})()`], { encoding: 'utf8' }).trim();
      assert.strictEqual(res.textSha, sha, `${f}: Chrome ${res.textSha} vs Node ${sha}`);
    }
  });
  await t('a link to the derived text asks for the PDF, reads it again, and says the text matches byte for byte', async () => {
    const { res, page } = await readOne('mixed.pdf'); await page.close();
    const p2 = await browser.newPage();
    await p2.goto(url + res.hash, { waitUntil: 'load' });
    await p2.waitForFunction(() => /Upload the PDF/.test(document.querySelector('#stage').innerText), { timeout: 10000 });
    await (await p2.$('#filein')).uploadFile(path.join(root, 'test/fixtures/mixed.pdf'));
    await p2.waitForFunction(() => /matches the link byte for byte|not the text this link/.test(document.querySelector('#stage').innerText), { timeout: 180000 });
    const txt = await p2.evaluate(() => document.querySelector('#stage').innerText);
    assert.match(txt, /The text matches the link byte for byte/);
    await p2.close();
  });
  await t('a vendored file that does not match vendor/MANIFEST.json is refused and nothing runs', async () => {
    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'arch-'));
    for (const f of ['index.html', 'derive.js', 'derive-browser.js']) fs.copyFileSync(path.join(root, f), path.join(tmp, f));
    fs.cpSync(path.join(root, 'vendor'), path.join(tmp, 'vendor'), { recursive: true });
    const w = path.join(tmp, 'vendor/tesseract/worker.min.js'); fs.appendFileSync(w, '\n//x');
    const srv = http.createServer((q, r) => { const f = path.join(tmp, decodeURIComponent(q.url.split('?')[0]).replace(/^\/$/, '/index.html')); if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); } r.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r); });
    await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
    const p3 = await browser.newPage();
    await p3.goto(`http://127.0.0.1:${srv.address().port}/`);
    await (await p3.$('#filein')).uploadFile(path.join(root, 'test/fixtures/text.pdf'));
    await p3.waitForSelector('.pdfpanel button.primary'); await p3.click('.pdfpanel button.primary');
    await p3.waitForFunction(() => /does not match vendor\/MANIFEST/.test(document.querySelector('.pdfpanel')?.innerText || ''), { timeout: 20000 });
    assert.ok(!(await p3.$('.derived')));
    await p3.close(); srv.close();
  });
  await browser.close(); server.close();
  if (failed) process.exit(1); console.log('browser tests passed');
})();
