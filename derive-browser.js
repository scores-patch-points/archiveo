/* archiveo: the browser side of reading a PDF.
 *
 * Loads the vendored pdf.js and Tesseract only when a PDF is read, checks every file it is about to run against vendor/MANIFEST.json
 * (SHA-256), and hands derive.js what it needs. If a file does not match the manifest, nothing runs.
 * pdf.js, its worker, Tesseract and its worker run from blobs made from the checked bytes. Tesseract's core and language data have to be
 * fetched by Tesseract itself from vendor/ after being checked here, so a server that changed them between the two requests could slip past.
 */
(function (root) {
  'use strict';
  const here = (document.currentScript && document.currentScript.src) || location.href;
  const base = new URL('.', here).href;
  const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  const sha = async bytes => hex(await crypto.subtle.digest('SHA-256', bytes));
  let manifest = null, engines = null;

  async function getManifest() {
    if (manifest) return manifest;
    const r = await fetch(base + 'vendor/MANIFEST.json', { cache: 'no-cache' });
    if (!r.ok) throw Object.assign(new Error('Could not read vendor/MANIFEST.json, so the reading tools cannot be checked.'), { code: 'setup' });
    return (manifest = await r.json());
  }
  async function checked(rel) {                        // fetch a vendored file and prove it is the one the manifest names
    const m = (await getManifest()).files[rel];
    if (!m) throw Object.assign(new Error(`${rel} is not in vendor/MANIFEST.json.`), { code: 'setup' });
    const r = await fetch(base + 'vendor/' + rel);
    if (!r.ok) throw Object.assign(new Error(`Could not load vendor/${rel} (HTTP ${r.status}).`), { code: 'setup' });
    const bytes = new Uint8Array(await r.arrayBuffer());
    const got = await sha(bytes);
    if (got !== m.sha256) throw Object.assign(new Error(`vendor/${rel} does not match vendor/MANIFEST.json (expected ${m.sha256.slice(0, 12)}…, got ${got.slice(0, 12)}…). Nothing was run.`), { code: 'setup' });
    return { bytes, sha256: got, meta: m, url: base + 'vendor/' + rel };
  }
  const blobUrl = (bytes, type) => URL.createObjectURL(new Blob([bytes], { type }));

  async function load(onStatus = () => {}) {
    if (engines) return engines;
    onStatus('Checking the reading tools…');
    const [pdfMain, pdfWorker, tessMain, tessWorker, core, lang, alh] = await Promise.all(
      ['pdfjs/pdf.min.mjs', 'pdfjs/pdf.worker.min.mjs', 'tesseract/tesseract.min.js', 'tesseract/worker.min.js', 'tesseract/tesseract-core-lstm.wasm.js', 'tesseract/eng.traineddata.gz', 'alhazen.js'].map(checked));
    onStatus('Starting the reading tools…');
    const pdfjs = await import(/* webpackIgnore: true */ blobUrl(pdfMain.bytes, 'text/javascript'));
    pdfjs.GlobalWorkerOptions.workerSrc = blobUrl(pdfWorker.bytes, 'text/javascript');
    const s = document.createElement('script');
    await new Promise((ok, bad) => { s.onload = ok; s.onerror = () => bad(new Error('Tesseract would not start.')); s.src = blobUrl(tessMain.bytes, 'text/javascript'); document.head.append(s); });
    if (!root.Tesseract) throw Object.assign(new Error('Tesseract did not load.'), { code: 'setup' });
    const D = root.ArchiveoDerive, alhazen = root.Alhazen || root.alhazen;
    if (!D || !alhazen) throw Object.assign(new Error('derive.js or Alhazen is missing from the page.'), { code: 'setup' });
    const v = (rel, name) => ({ name, version: (manifest.files[rel] || {}).version || '', sha256: (manifest.files[rel] || {}).sha256 || '', file: 'vendor/' + rel });
    const tools = [v('pdfjs/pdf.min.mjs', 'pdf.js'), v('pdfjs/pdf.worker.min.mjs', 'pdf.js worker'), v('tesseract/tesseract.min.js', 'tesseract.js'),
      v('tesseract/worker.min.js', 'tesseract.js worker'), v('tesseract/tesseract-core-lstm.wasm.js', 'tesseract-core (lstm, no SIMD)'),
      v('tesseract/eng.traineddata.gz', 'tesseract eng traineddata (best_int)'), v('alhazen.js', 'Alhazen')];
    const workerBlob = blobUrl(tessWorker.bytes, 'text/javascript'), coreUrl = core.url;     // must end in .js to be used as the file itself; a blob address would be read as a folder
    const assets = { cMapUrl: base + 'vendor/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: base + 'vendor/pdfjs/standard_fonts/', iccUrl: base + 'vendor/pdfjs/iccs/', wasmUrl: base + 'vendor/pdfjs/wasm/' };
    return (engines = { pdfjs, alhazen, D, tools, assets, workerBlob, coreUrl, langPath: base + 'vendor/tesseract/', langBytes: lang.bytes, tesseractVersion: tools[2].version });
  }

  async function renderPage(page, scale) {              // a page as a picture for OCR, and a small copy for Alhazen to classify
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
    const k = 700 / Math.max(canvas.width, canvas.height), w = Math.max(1, Math.round(canvas.width * k)), h = Math.max(1, Math.round(canvas.height * k));
    const small = document.createElement('canvas'); small.width = w; small.height = h;
    const sc = small.getContext('2d', { willReadFrequently: true }); sc.drawImage(canvas, 0, 0, w, h);
    const id = sc.getImageData(0, 0, w, h);
    const image = await new Promise((ok, bad) => canvas.toBlob(b => b ? ok(b) : bad(new Error('Could not draw the page.')), 'image/png'));
    canvas.width = canvas.height = 0;
    return { image, scene: { data: id.data, width: w, height: h } };
  }

  // Read a PDF. opts: { name, url, contentType, onProgress, onStatus, signal }. Returns what ArchiveoDerive.readPdf returns.
  async function readPdf(bytes, opts = {}) {
    const E = await load(opts.onStatus);
    const ocr = E.D.tesseractOcr(root.Tesseract, {
      workerOptions: { workerPath: E.workerBlob, corePath: E.coreUrl, langPath: E.langPath, gzip: true, workerBlobURL: false },
      engineInfo: { version: E.tesseractVersion },
    });
    try {
      return await E.D.readPdf(bytes, {
        pdfjs: E.pdfjs, alhazen: E.alhazen, ocr, renderPage, docOptions: E.assets, tools: E.tools,
        rawContext: { name: opts.name || 'document.pdf', url: opts.url || null, contentType: opts.contentType || null },
        onProgress: opts.onProgress, signal: opts.signal,
      });
    } finally { try { await ocr.close(); } catch { /* already gone */ } }
  }

  root.ArchiveoBrowser = { readPdf, load, getManifest };
})(typeof self !== 'undefined' ? self : this);
