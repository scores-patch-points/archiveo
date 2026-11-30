// End-to-end test of derive.js with the real libraries: pdf.js, Tesseract and Alhazen, on the PDFs in test/fixtures.
//   cd test && npm install && node derive-e2e.mjs        (or ARCHIVEO_DEPS=/path/to/node_modules node test/derive-e2e.mjs)
// It needs pdfjs-dist, tesseract.js, @tesseract.js-data/eng and @napi-rs/canvas, which are not part of the page, so they are not committed.
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const depsDir = [process.env.ARCHIVEO_DEPS, path.join(here, 'node_modules')].filter(Boolean).find(d => fs.existsSync(path.join(d, 'pdfjs-dist')));
if (!depsDir) { console.log('derive-e2e: skipped (no pdfjs-dist found; run npm install in test/ or set ARCHIVEO_DEPS)'); process.exit(0); }
const dreq = createRequire(path.join(depsDir, 'x.js'));
const pdfjs = await import(pathToFileURL(path.join(depsDir, 'pdfjs-dist/legacy/build/pdf.mjs')).href);
const { createCanvas } = dreq('@napi-rs/canvas');
const Tesseract = dreq('tesseract.js');
const langPath = path.join(depsDir, '@tesseract.js-data/eng/4.0.0_best_int');
const require = createRequire(import.meta.url);
const alhazen = require(path.join(root, 'vendor/alhazen.js'));
const D = require(path.join(root, 'derive.js'));
const pkgVersion = n => JSON.parse(fs.readFileSync(path.join(depsDir, n, 'package.json'), 'utf8')).version;

const fx = n => new Uint8Array(fs.readFileSync(path.join(here, 'fixtures', n)));
const tools = [{ name: 'pdf.js', version: pkgVersion('pdfjs-dist'), sha256: 'test' }, { name: 'tesseract.js', version: pkgVersion('tesseract.js'), sha256: 'test' }];
const renderPage = async (page, scale) => {
  const vp = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
  await page.render({ canvasContext: canvas.getContext('2d'), canvas, viewport: vp }).promise;
  const k = 700 / Math.max(canvas.width, canvas.height), w = Math.max(1, Math.round(canvas.width * k)), h = Math.max(1, Math.round(canvas.height * k));
  const small = createCanvas(w, h), sc = small.getContext('2d'); sc.drawImage(canvas, 0, 0, w, h);
  const id = sc.getImageData(0, 0, w, h);
  return { image: canvas.toBuffer('image/png'), scene: { data: id.data, width: w, height: h } };
};
const newOcr = () => D.tesseractOcr(Tesseract, { workerOptions: { langPath }, engineInfo: { version: pkgVersion('tesseract.js') } });
const run = (name, extra = {}) => D.readPdf(fx(name), { pdfjs, alhazen, tools, renderPage, rawContext: { name }, ...extra });
const file = (out, role) => out.files.find(f => f.role === role);
const dec = new TextDecoder();

let n = 0;
const test = async (name, fn) => { try { await fn(); n++; console.log('  ok   ' + name); } catch (e) { console.log('  FAIL ' + name); console.log(e); process.exitCode = 1; } };

const ocr = newOcr();
try {
  await test('a PDF with a text layer is read without OCR, page by page, with a table found', async () => {
    const out = await run('text.pdf', { ocr });
    const p = out.provenance;
    assert.equal(p.summary.pages, 2); assert.equal(p.summary.fromTextLayer, 2); assert.equal(p.summary.fromOcr, 0);
    assert.ok(p.pages.every(x => x.ocr === null && x.whyOcr.length === 0), 'no OCR for pages that have words');
    assert.match(out.text, /The river was low that morning/);
    assert.equal(out.text.split('\f').length, 2);
    assert.deepEqual(p.summary.tablePages, [2]);
    assert.deepEqual(p.pages[1].grid, { columns: ['Item', 'Count', 'Cost'], rows: 3 });
    assert.equal(p.raw.sniff.kind, 'pdf'); assert.deepEqual(p.raw.sniff.eyes, ['text', 'grid', 'raster']);
  });

  await test('every line in the line map is at the byte offset it says, and every page span holds its page', async () => {
    for (const name of ['text.pdf', 'unicode.pdf']) {
      const out = await run(name, { ocr });
      const bytes = file(out, 'text').bytes;
      for (const l of out.linemap.lines) {
        assert.equal(bytes[l.start + l.length], 0x0a, 'a newline follows the line');
        const got = dec.decode(bytes.subarray(l.start, l.start + l.length));
        assert.ok(out.text.split(/[\n\f]/).includes(got), 'the bytes are a whole line of the text: ' + JSON.stringify(got));
        assert.ok(l.bbox[2] > l.bbox[0] && l.bbox[3] > l.bbox[1], 'a box with area');
        const pg = out.provenance.pages[l.page - 1];
        assert.ok(l.bbox[0] >= 0 && l.bbox[2] <= pg.width + 1 && l.bbox[3] <= pg.height + 1, 'inside the page');
      }
      for (const pg of out.provenance.pages) {
        const part = dec.decode(bytes.subarray(pg.text.start, pg.text.start + pg.text.length));
        assert.equal(out.text.split('\f')[pg.page - 1], part, 'page span');
        assert.equal(pg.text.span, `${pg.text.start}+${pg.text.length}`);
      }
    }
  });

  await test('offsets are bytes, not characters: non-ASCII text and expanded ligatures', async () => {
    const out = await run('unicode.pdf', { ocr });
    assert.match(out.text, /Café, naïve, Zoë — “quoted” words\./);
    assert.match(out.text, /The office file flow was effective\./);
    assert.equal(out.provenance.method.policy.characters.ligaturesExpanded, 0, 'pdf.js expands ligatures itself, so none reached derive.js');
    const t = D.newTally();
    assert.equal(D.tidy('o\uFB03ce \uFB01le \uFB02ow e\uFB00ect \uFB05 \uFB06', t), 'office file flow effect st st');
    assert.equal(t.ligatures, 6);
    assert.equal(D.tidy('a\u0000b\fc\nd', D.newTally()), 'ab c d', 'controls dropped; a form feed (our page break) never survives inside a line');
    const bytes = file(out, 'text').bytes;
    assert.ok(bytes.length > out.text.length, 'multi-byte characters make the file longer than its character count');
    const first = out.linemap.lines[0];
    assert.equal(first.length, new TextEncoder().encode('Café, naïve, Zoë — “quoted” words.').length);
  });

  await test('a scanned page is read by OCR, with confidence, boxes and Alhazen’s reason', async () => {
    const out = await run('scan.pdf', { ocr });
    const pg = out.provenance.pages[0];
    assert.equal(pg.chosen, 'ocr');
    assert.ok(pg.whyOcr[0].includes('needs_ocr'), pg.whyOcr[0]);
    assert.ok(pg.ocr.ran && pg.ocr.meanWordConfidence > 80 && pg.ocr.words > 10, JSON.stringify(pg.ocr));
    assert.ok(pg.scene && pg.scene.kind, 'Alhazen described the page picture');
    assert.match(out.text.replace(/\s+/g, ' '), /There is no text layer here at all,/);
    assert.match(out.text.replace(/\s+/g, ' '), /read from pixels/);
    assert.ok(out.linemap.lines.every(l => l.source === 'ocr' && l.confidence > 50));
    assert.equal(out.provenance.method.steps.find(s => s.id === 'ocr').ran, true);
    assert.equal(out.provenance.method.steps.find(s => s.id === 'ocr').engine.lang, 'eng');
  });

  await test('a mixed PDF uses the text layer where there is one and OCR where there is not', async () => {
    const out = await run('mixed.pdf', { ocr });
    assert.deepEqual(out.provenance.pages.map(p => p.chosen), ['text-layer', 'ocr', 'text-layer']);
    assert.deepEqual([out.provenance.summary.fromTextLayer, out.provenance.summary.fromOcr, out.provenance.summary.withoutText], [2, 1, 0]);
    assert.equal(new Set(out.linemap.lines.map(l => l.source + ':' + l.page)).size, out.linemap.lines.filter((l, i, a) => a.findIndex(m => m.source === l.source && m.page === l.page) === i).length);
    assert.deepEqual([...new Set(out.linemap.lines.filter(l => l.page === 2).map(l => l.source))], ['ocr']);
  });

  await test('reading the same file again gives the same text and map, byte for byte, and the same recipe', async () => {
    const a = await run('mixed.pdf', { ocr }), b = await run('mixed.pdf', { ocr });
    assert.equal(a.textSha256, b.textSha256);
    assert.equal(file(a, 'linemap').sha256, file(b, 'linemap').sha256);
    assert.equal(a.provenance.method.recipeSha256, b.provenance.method.recipeSha256);
    const strip = p => JSON.stringify({ ...p, createdAt: 0 });
    assert.equal(strip(a.provenance), strip(b.provenance), 'the provenance differs only by its timestamp');
  });

  await test('the provenance names the raw file, both derived files and their hashes, and they are right', async () => {
    const out = await run('mixed.pdf', { ocr });
    const sha = async b => D.sha256Hex(b);
    assert.equal(out.provenance.raw.sha256, await sha(fx('mixed.pdf')));
    assert.equal(file(out, 'raw').sha256, out.provenance.raw.sha256);
    assert.deepEqual(file(out, 'raw').bytes, fx('mixed.pdf'), 'the raw file is returned untouched');
    for (const d of out.provenance.derived) {
      const f = out.files.find(x => x.name === d.name);
      assert.equal(d.sha256, await sha(f.bytes)); assert.equal(d.bytes, f.bytes.length); assert.equal(d.derivedFrom, out.provenance.raw.sha256);
    }
    assert.equal(out.linemap.text.sha256, out.provenance.derived[0].sha256);
    assert.equal(file(out, 'provenance').sha256, await sha(file(out, 'provenance').bytes));
    assert.equal(JSON.parse(dec.decode(file(out, 'provenance').bytes)).schema, 'archiveo.provenance@1');
    assert.match(out.provenance.reproduce, new RegExp(out.textSha256));
  });

  await test('the zip holds the raw PDF and the three derived files, unchanged, and is the same bytes every time', async () => {
    const out = await run('mixed.pdf', { ocr });
    const z1 = D.zipStore(out.files), z2 = D.zipStore(out.files);
    assert.deepEqual(z1, z2);
    const tmp = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'zip-')), 'a.zip'); fs.writeFileSync(tmp, z1);
    const { execFileSync } = require('child_process');
    const py = `import zipfile,sys,hashlib,json; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(json.dumps({i.filename: hashlib.sha256(z.read(i)).hexdigest() for i in z.infolist()}))`;
    const got = JSON.parse(execFileSync('python3', ['-c', py, tmp]).toString());
    for (const f of out.files) assert.equal(got[f.name], f.sha256, f.name);
    assert.equal(Object.keys(got).length, 4);
  });

  await test('without an OCR engine the scanned page is reported as having no text, not silently dropped', async () => {
    const out = await run('mixed.pdf', {});
    assert.deepEqual(out.provenance.pages.map(p => p.chosen), ['text-layer', 'none', 'text-layer']);
    assert.equal(out.provenance.summary.withoutText, 1);
    assert.ok(out.provenance.warnings.some(w => /^Page 2:/.test(w) && /no OCR engine/.test(w)));
    assert.equal(out.provenance.pages[1].ocr.ran, false);
  });

  await test('a file that is not a PDF, a damaged PDF and a stopped read each fail with a clear code', async () => {
    await assert.rejects(D.readPdf(new TextEncoder().encode('hello'), { pdfjs, alhazen }), e => e.code === 'not-pdf');
    await assert.rejects(D.readPdf(new TextEncoder().encode('%PDF-1.4\nthis is not a pdf'), { pdfjs, alhazen }), e => e.code === 'invalid');
    const ac = new AbortController(); ac.abort();
    await assert.rejects(run('text.pdf', { signal: ac.signal }), e => e.name === 'AbortError');
  });
} finally { await ocr.close(); }
console.log(`${n} end-to-end tests passed`);
