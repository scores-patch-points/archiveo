/*! archiveo derive: read a PDF into text (and OCR where a page has none), next to the raw file, with the provenance of every step.
 *
 * Nothing here touches the page or the network. The caller passes in everything it needs, so the same code runs in the browser and in Node:
 *
 *   const out = await ArchiveoDerive.readPdf(bytes, {
 *     pdfjs,            the pdf.js module (getDocument, version)
 *     alhazen,          vendor/alhazen.js: decides what the file is, whether a page needs OCR, whether a page is a table
 *     ocr,              optional: { async recognize(image, { dpi, scale, page }), async close(), describe() }  (see tesseractOcr below)
 *     renderPage,       optional async (page, scale) -> { image, scene } for OCR; scene is pixels for Alhazen's sniff
 *     docOptions,       extra pdf.js getDocument options (asset urls)
 *     tools,            the vendored tools as the manifest names them, for the provenance
 *     rawContext,       what the caller knows about the file: { name, url, contentType, ... }
 *     params,           see DEFAULTS
 *     onProgress, signal
 *   });
 *   out.files   [{ role: 'raw' | 'text' | 'linemap' | 'provenance', name, bytes, sha256, media }]
 *
 * The text file keeps every page's words in the order the PDF (or the OCR engine) gives them, pages separated by U+000C. Offsets in the
 * line map and in the provenance are BYTES of that text file, the same unit archiveo links use, so a highlighted passage can be traced
 * back to a page and a box on it. Nothing in the text file or the line map depends on the time or the machine, so the same raw file read
 * with the same tools and parameters gives the same bytes, and the link to a passage can be checked by reading the file again.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ArchiveoDerive = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SCHEMA = { provenance: 'archiveo.provenance@1', linemap: 'archiveo.linemap@1' };
  const DEFAULTS = {
    ocrScale: 3,             // render a page to OCR at 3x its size in points (216 dpi for a letter page)
    minTextChars: 12,        // a text layer with fewer letters than this is not trusted as the page's words
    suspectRatio: 0.2,       // a text layer where this share of letters is U+FFFD or private-use is not trusted either
    lowWordConfidence: 60,   // an OCR word below this is counted as doubtful
    lowPageConfidence: 80,   // an OCR page whose words average below this gets a warning
    wideGap: 3,              // a gap wider than this many characters becomes two or more spaces (keeps columns apart)
    maxPad: 40,
    psm: '3',                // Tesseract page segmentation: 3, fully automatic
    lang: 'eng',
  };

  const te = new TextEncoder();
  const blen = s => te.encode(s).length;
  const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
  async function sha256Hex(bytes) { return hex(await crypto.subtle.digest('SHA-256', bytes)); }
  const r2 = n => Math.round(n * 100) / 100;
  const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

  /* ---------- cleaning ---------- */
  const LIGATURES = { 'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };
  const newTally = () => ({ ligatures: 0, controls: 0, lineBreaksInRuns: 0 });
  // Presentation ligatures become letters so a search for "office" finds it; control characters (and a form feed, which is our page break) are dropped.
  function tidy(s, tally) {
    let out = String(s);
    out = out.replace(/[ﬀ-ﬆ]/g, c => { tally.ligatures++; return LIGATURES[c]; });
    out = out.replace(/[\r\n\u2028\u2029\f\v]/g, () => { tally.lineBreaksInRuns++; return ' '; });
    out = out.replace(/[\u0000-\u0008\u000E-\u001F\u007F]/g, () => { tally.controls++; return ''; });
    return out;
  }
  const letters = s => (s.match(/\S/g) || []).length;
  const suspectShare = s => { const l = letters(s); if (!l) return 0; return (s.match(/[�-]/g) || []).length / l; };

  /* ---------- the text layer of one page, as lines with boxes ---------- */
  // Boxes are in PDF points at scale 1 measured from the top left of the page as it is shown (rotation applied).
  function textLayerLines(items, viewport, P, tally) {
    const T = viewport.transform;
    const map = (x, y) => [T[0] * x + T[2] * y + T[4], T[1] * x + T[3] * y + T[5]];
    const lines = [];
    let cur = null, prev = null;
    const flush = () => { if (cur && cur.text.trim()) lines.push({ text: cur.text.trimEnd(), bbox: cur.bbox.map(r2), source: 'text-layer' }); cur = null; prev = null; };
    for (const it of items) {
      if (!it || typeof it.str !== 'string') continue;           // marked-content markers carry no text
      const str = tidy(it.str, tally);
      // A run of only spaces is how pdf.js writes a gap (its width spans the whole gap), so gaps are measured by position between the
      // real runs below; an explicit space still guarantees at least one space.
      if (str.trim() === '') { if (cur && str) cur.sawSpace = true; if (it.hasEOL) flush(); continue; }
      const t = it.transform || [1, 0, 0, 1, 0, 0];
      const len = Math.hypot(t[0], t[1]) || 1, dir = [t[0] / len, t[1] / len];
      const w = it.width || 0, h = it.height || len;
      const p0 = [t[4], t[5]], p1 = [p0[0] + dir[0] * w, p0[1] + dir[1] * w];
      const nrm = [-dir[1], dir[0]];
      const p2 = [p0[0] + nrm[0] * h, p0[1] + nrm[1] * h], p3 = [p1[0] + nrm[0] * h, p1[1] + nrm[1] * h];
      const c = [map(...p0), map(...p1), map(...p2), map(...p3)];
      const xs = c.map(q => q[0]), ys = c.map(q => q[1]);
      const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const start = c[0], end = c[1];
      const dv = (() => { const dx = end[0] - start[0], dy = end[1] - start[1], l = Math.hypot(dx, dy); return l > 1e-6 ? [dx / l, dy / l] : [1, 0]; })();
      const hv = Math.hypot(c[2][0] - c[0][0], c[2][1] - c[0][1]) || h;
      let newLine = !cur;
      if (cur) {
        const off = (start[0] - prev.start[0]) * -prev.dv[1] + (start[1] - prev.start[1]) * prev.dv[0];
        if (Math.abs(off) > 0.5 * Math.max(hv, prev.hv)) newLine = true;
      }
      if (newLine) { flush(); cur = { text: str, bbox: box.slice(), chars: str.length, from: start, dv }; }
      else {
        const gap = (start[0] - prev.end[0]) * prev.dv[0] + (start[1] - prev.end[1]) * prev.dv[1];
        const charW = Math.max(0.1, Math.hypot(prev.end[0] - cur.from[0], prev.end[1] - cur.from[1]) / Math.max(1, cur.chars));
        let n = gap > P.wideGap * charW ? clamp(Math.round(gap / charW), 2, P.maxPad) : gap > 0.2 * charW ? 1 : 0;
        n = Math.max(0, n - (/\s$/.test(cur.text) ? 1 : 0) - (/^\s/.test(str) ? 1 : 0));
        if (cur.sawSpace && n === 0 && !/\s$/.test(cur.text) && !/^\s/.test(str)) n = 1;
        cur.sawSpace = false;
        cur.text += ' '.repeat(n) + str; cur.chars += n + str.length;
        cur.bbox = [Math.min(cur.bbox[0], box[0]), Math.min(cur.bbox[1], box[1]), Math.max(cur.bbox[2], box[2]), Math.max(cur.bbox[3], box[3])];
      }
      prev = { start, end, dv, hv };
      if (it.hasEOL) flush();
    }
    flush();
    return lines;
  }

  /* ---------- the OCR result of one page, as lines with boxes ---------- */
  // ocr.recognize returns { confidence, paragraphs: [[{ text, confidence, bbox: [x0,y0,x1,y1] in pixels, words: [{ text, confidence }] }]] }
  function ocrLines(res, scale, tally) {
    const lines = [], wordConf = [];
    (res.paragraphs || []).forEach((para, pi) => {
      let any = false;
      for (const ln of para) {
        const text = tidy(ln.text || '', tally).trim();
        if (!text) continue;
        if (!any && lines.length) lines.push({ blank: true });   // a paragraph break, kept as an empty line
        any = true;
        lines.push({ text, bbox: (ln.bbox || [0, 0, 0, 0]).map(v => r2(v / scale)), source: 'ocr', confidence: Math.round(ln.confidence || 0) });
        for (const w of ln.words || []) if (typeof w.confidence === 'number' && String(w.text || '').trim()) wordConf.push(w.confidence);
      }
    });
    return { lines, wordConf };
  }

  /* ---------- the document ---------- */
  const hasPdfHeader = bytes => {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
    const i = head.indexOf('%PDF-');
    return i < 0 ? null : { offset: i, header: head.slice(i, i + 8).replace(/[^\x20-\x7e]/g, '') };
  };
  const abortIf = signal => { if (signal && signal.aborted) { const e = new Error('Stopped.'); e.name = 'AbortError'; throw e; } };
  const fail = (code, message) => { const e = new Error(message); e.code = code; return e; };

  async function readPdf(rawBytes, o = {}) {
    const P = { ...DEFAULTS, ...(o.params || {}) };
    const { pdfjs, alhazen, signal } = o;
    const progress = o.onProgress || (() => {});
    if (!pdfjs || !pdfjs.getDocument) throw fail('setup', 'pdf.js was not provided.');
    if (!alhazen || !alhazen.sniff || !alhazen.EYES) throw fail('setup', 'Alhazen was not provided.');

    // What is this file? Alhazen sniffs the magic bytes; a few bytes of junk before %PDF- are allowed by the PDF spec, so we also look further in.
    const sniff = alhazen.sniff({ bytes: rawBytes.subarray(0, 64) });
    const hdr = hasPdfHeader(rawBytes);
    if (sniff.kind !== 'pdf' && !hdr) throw fail('not-pdf', 'This does not look like a PDF.');
    const rawSha = await sha256Hex(rawBytes);
    const rawName = (o.rawContext && o.rawContext.name) || 'document.pdf';
    const base = rawName.replace(/\.pdf$/i, '') || 'document';

    progress({ phase: 'open', message: 'Opening the PDF' });
    let doc;
    try {
      doc = await pdfjs.getDocument({ data: rawBytes.slice(), isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0, ...(o.docOptions || {}) }).promise;
    } catch (e) {
      if (e && e.name === 'PasswordException') throw fail('password', 'This PDF is protected by a password, so it cannot be read here.');
      throw fail('invalid', 'This PDF could not be opened: ' + (e && e.message ? e.message : e));
    }
    const meta = await doc.getMetadata().catch(() => ({ info: {} }));
    const info = meta.info || {};

    const tally = newTally();
    const pages = [], lineRecs = [], warnings = [];
    const parts = []; let pos = 0;
    let usedOcr = false;

    for (let n = 1; n <= doc.numPages; n++) {
      abortIf(signal);
      progress({ phase: 'page', page: n, pages: doc.numPages, message: `Reading page ${n} of ${doc.numPages}` });
      const page = await doc.getPage(n);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent({ includeMarkedContent: false });
      let tl = textLayerLines(tc.items, vp, P, tally);
      const tlText = tl.map(l => l.text).join('\n');
      const tlChars = letters(tlText), suspect = suspectShare(tlText);
      const eye = alhazen.EYES.text({ text: tlText });

      const why = [];
      if (eye.gap === 'needs_ocr') why.push('the PDF has no text layer on this page (Alhazen text eye: needs_ocr)');
      else if (tlChars < P.minTextChars) why.push(`the text layer has only ${tlChars} letters, fewer than ${P.minTextChars}`);
      if (tlChars > 0 && suspect > P.suspectRatio) why.push(`${Math.round(suspect * 100)}% of the text layer is unmapped or private-use characters`);

      const rec = {
        page: n, width: r2(vp.width), height: r2(vp.height), rotation: page.rotate || 0,
        textLayer: { items: tc.items.filter(i => typeof i.str === 'string' && i.str !== '').length, letters: tlChars, suspectShare: r2(suspect) },
        ocr: null, chosen: 'none', whyOcr: why, scene: null, grid: null, text: null,
      };
      let chosen = tl, chosenKind = tlChars ? 'text-layer' : 'none';

      if (why.length) {
        if (!o.ocr || !o.renderPage) {
          warnings.push(`Page ${n}: ${why.join('; ')}, and no OCR engine was available, so ${tlChars ? 'the text layer was used as it is' : 'this page has no text'}.`);
          rec.ocr = { ran: false, reason: 'no OCR engine was available' };
        } else {
          abortIf(signal);
          progress({ phase: 'ocr', page: n, pages: doc.numPages, message: `Page ${n} of ${doc.numPages}: reading the picture of the page` });
          const rendered = await o.renderPage(page, P.ocrScale);
          if (rendered.scene && alhazen.sniff) {
            try { const s = alhazen.sniff(rendered.scene); rec.scene = { kind: s.kind, why: s.why }; } catch { /* the scene note is optional */ }
          }
          const res = await o.ocr.recognize(rendered.image, { dpi: Math.round(72 * P.ocrScale), scale: P.ocrScale, page: n });
          if (rendered.dispose) rendered.dispose();
          usedOcr = true;
          const { lines: ol, wordConf } = ocrLines(res, P.ocrScale, tally);
          const olText = ol.filter(l => !l.blank).map(l => l.text).join('\n');
          const olChars = letters(olText);
          const mean = wordConf.length ? wordConf.reduce((a, b) => a + b, 0) / wordConf.length : 0;
          rec.ocr = { ran: true, scale: P.ocrScale, dpi: Math.round(72 * P.ocrScale), letters: olChars, words: wordConf.length,
                      meanWordConfidence: r2(mean), doubtfulWords: wordConf.filter(c => c < P.lowWordConfidence).length, engineConfidence: res.confidence != null ? Math.round(res.confidence) : null };
          if (olChars > tlChars) {
            chosen = ol; chosenKind = 'ocr';
            if (mean < P.lowPageConfidence) warnings.push(`Page ${n}: the OCR words average ${r2(mean)} out of 100 in confidence, so some may be wrong.`);
            if (rec.scene && rec.scene.kind === 'photo') warnings.push(`Page ${n}: Alhazen reads this page as a photograph (${rec.scene.why}), which OCR handles poorly.`);
          } else {
            warnings.push(`Page ${n}: OCR found ${olChars} letters against ${tlChars} in the text layer, so the text layer was kept.`);
          }
        }
      }
      rec.chosen = chosenKind;

      // table check: Alhazen reads columns out of text that has runs of spaces between them
      try {
        const g = alhazen.readGridFromText(chosen.filter(l => !l.blank).map(l => l.text));
        if (g.columns.length >= 2 && g.records.length >= 2) rec.grid = { columns: g.columns, rows: g.records.length };
      } catch { /* a page without a table is the usual case */ }

      // append this page to the text file, tracking bytes
      if (n > 1) { parts.push('\f'); pos += 1; }
      const pageStart = pos;
      for (const l of chosen) {
        if (l.blank) { parts.push('\n'); pos += 1; continue; }
        const b = blen(l.text);
        lineRecs.push({ page: n, start: pos, length: b, bbox: l.bbox, source: l.source, ...(l.confidence != null ? { confidence: l.confidence } : {}) });
        parts.push(l.text + '\n'); pos += b + 1;
      }
      rec.text = { start: pageStart, length: pos - pageStart, span: `${pageStart}+${pos - pageStart}` };
      if (chosenKind === 'none' && !why.length) warnings.push(`Page ${n}: no text was found.`);
      else if (chosenKind === 'none') warnings.push(`Page ${n}: no text was found, by the text layer${rec.ocr && rec.ocr.ran ? ' or by OCR' : ''}.`);
      pages.push(rec);
      page.cleanup();
    }
    abortIf(signal);

    const text = parts.join('');
    const textBytes = te.encode(text);
    const textSha = await sha256Hex(textBytes);
    const textName = `${base}.txt`, mapName = `${base}.linemap.json`, provName = `${base}.provenance.json`;

    const linemap = { schema: SCHEMA.linemap, text: { name: textName, sha256: textSha, bytes: textBytes.length },
      coordinates: 'PDF points at scale 1 from the top left of the page as displayed (rotation applied); bbox is [left, top, right, bottom]',
      offsets: 'start and length are bytes of the text file; the line itself is the text at [start, start+length), then a newline',
      lines: lineRecs };
    const mapBytes = te.encode(JSON.stringify(linemap, null, 1) + '\n');
    const mapSha = await sha256Hex(mapBytes);

    // the tools and the recipe
    const tools = (o.tools || []).map(t => ({ ...t }));
    const recipe = { tools: tools.map(t => ({ name: t.name, version: t.version, sha256: t.sha256 })), params: P,
                     ocr: o.ocr && usedOcr ? (o.ocr.describe ? o.ocr.describe() : null) : null };
    const recipeSha = await sha256Hex(te.encode(JSON.stringify(recipe)));

    const byMethod = k => pages.filter(p => p.chosen === k).length;
    const ocrPages = pages.filter(p => p.chosen === 'ocr');
    const words = ocrPages.reduce((a, p) => a + p.ocr.words, 0);
    const meanAll = words ? r2(ocrPages.reduce((a, p) => a + p.ocr.meanWordConfidence * p.ocr.words, 0) / words) : null;
    if (info.EncryptFilterName) warnings.push('The PDF is marked as encrypted (it opens without a password). Its permissions may restrict copying text; the text was read anyway for citation.');
    if (tally.ligatures) warnings.push(`${tally.ligatures} ligature character(s) were expanded into letters so the words can be searched.`);

    const provenance = {
      schema: SCHEMA.provenance,
      createdAt: new Date().toISOString(),
      statement: 'The text file is a machine reading of the raw PDF. It is not the original. Offsets in the text file and the line map are bytes of the text file, not of the PDF. To cite the original, cite the raw file by its sha-256 and give the page.',
      raw: {
        name: rawName, sha256: rawSha, bytes: rawBytes.length,
        context: o.rawContext ? { ...o.rawContext, name: undefined } : null,
        sniff: { kind: sniff.kind, why: sniff.why, eyes: sniff.eyes, headerAt: hdr ? hdr.offset : null, header: hdr ? hdr.header : null },
        pdf: { formatVersion: info.PDFFormatVersion || null, pages: doc.numPages, fingerprint: (doc.fingerprints && doc.fingerprints[0]) || null,
               encrypted: Boolean(info.EncryptFilterName), producer: info.Producer || null, creator: info.Creator || null,
               title: info.Title || null, author: info.Author || null, created: info.CreationDate || null, modified: info.ModDate || null },
      },
      derived: [
        { role: 'text', name: textName, sha256: textSha, bytes: textBytes.length, media: 'text/plain; charset=utf-8', derivedFrom: rawSha, pageBreak: 'U+000C', lineEnd: 'U+000A' },
        { role: 'linemap', name: mapName, sha256: mapSha, bytes: mapBytes.length, media: 'application/json', derivedFrom: rawSha, describes: textSha },
      ],
      method: {
        recipeSha256: recipeSha,
        recipeNote: 'The same raw file read with the same recipe gives the same text file. recipeSha256 covers the tools, their file hashes and the parameters below.',
        steps: [
          { id: 'identify', tool: 'alhazen', does: 'sniffed the first bytes of the file', result: { kind: sniff.kind, eyes: sniff.eyes } },
          { id: 'text-layer', tool: 'pdf.js', does: 'read each page’s text runs with their positions and joined them into lines', params: { includeMarkedContent: false, isEvalSupported: false } },
          { id: 'ocr-decision', tool: 'alhazen', does: 'asked the text eye whether each page has words; a page with none (needs_ocr), fewer than minTextChars letters, or mostly unmapped characters is sent to OCR',
            params: { minTextChars: P.minTextChars, suspectRatio: P.suspectRatio } },
          { id: 'ocr', tool: 'tesseract.js', does: 'drew each such page to a picture and read the words from the pixels', ran: usedOcr, params: { renderScale: P.ocrScale, lang: P.lang, psm: P.psm }, engine: usedOcr && o.ocr.describe ? o.ocr.describe() : null },
          { id: 'choose', does: 'per page, kept the OCR words if they have more letters than the text layer, else the text layer', },
          { id: 'tables', tool: 'alhazen', does: 'read each page’s lines for columns (runs of two or more spaces) and noted pages that hold a table' },
          { id: 'assemble', does: 'wrote the lines to the text file and recorded each line’s byte offset and box' },
        ],
        tools,
        policy: {
          readingOrder: 'text-layer lines follow the order the PDF draws them, not re-sorted; OCR lines follow Tesseract’s block order. Two-column pages may therefore read across or down depending on how the PDF was made.',
          hyphenation: 'kept as printed: a word split at the end of a line stays split',
          spacing: `a gap wider than ${P.wideGap} characters between two runs becomes two or more spaces (up to ${P.maxPad}) so columns stay apart; narrower gaps become one space or none`,
          characters: { ligaturesExpanded: tally.ligatures, controlCharactersRemoved: tally.controls, lineBreaksInsideRunsMadeSpaces: tally.lineBreaksInRuns, note: 'pdf.js already turns presentation ligatures (U+FB00 to U+FB06) into letters; derive.js does the same for any that reach it (OCR output, say) and counts them above. Control characters are dropped. Nothing else is normalised.' },
          blankLines: 'OCR paragraph breaks are kept as an empty line; a blank line has no entry in the line map',
        },
      },
      summary: {
        pages: doc.numPages, fromTextLayer: byMethod('text-layer'), fromOcr: byMethod('ocr'), withoutText: byMethod('none'),
        tablePages: pages.filter(p => p.grid).map(p => p.page), ocrMeanWordConfidence: meanAll, textBytes: textBytes.length, lines: lineRecs.length,
      },
      pages,
      warnings,
      reproduce: `Open the raw file (sha-256 ${rawSha}) in archiveo with vendor/MANIFEST.json at the same commit. Reading it again must give a text file whose sha-256 is ${textSha}.`,
      limits: [
        'OCR can misread characters; the confidence figures are the engine’s own estimate, not a measurement of accuracy.',
        'Boxes are the PDF’s or the engine’s, and are approximate for rotated or skewed text.',
        'Only the words are kept: images, drawings and fonts are not. Use the raw file for those.',
      ],
    };
    const provBytes = te.encode(JSON.stringify(provenance, (k, v) => v === undefined ? undefined : v, 2) + '\n');
    const provSha = await sha256Hex(provBytes);

    const files = [
      { role: 'raw', name: rawName, bytes: rawBytes, sha256: rawSha, media: 'application/pdf' },
      { role: 'text', name: textName, bytes: textBytes, sha256: textSha, media: 'text/plain; charset=utf-8' },
      { role: 'linemap', name: mapName, bytes: mapBytes, sha256: mapSha, media: 'application/json' },
      { role: 'provenance', name: provName, bytes: provBytes, sha256: provSha, media: 'application/json' },
    ];
    progress({ phase: 'done', pages: doc.numPages, message: 'Done' });
    try { await doc.destroy(); } catch { /* already gone */ }
    return { files, text, provenance, linemap, summary: provenance.summary, rawSha256: rawSha, textSha256: textSha };
  }

  /* ---------- a zip of the files, stored not compressed, so there is nothing to go wrong and the bytes are the same every time ---------- */
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  function zipStore(files) {
    const parts = [], central = []; let off = 0;
    const u16 = n => [n & 255, (n >>> 8) & 255], u32 = n => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
    for (const f of files) {
      const name = te.encode(f.name), crc = crc32(f.bytes), size = f.bytes.length;
      if (size > 0xFFFFFFFE || files.length > 0xFFFE) throw fail('too-big', 'Too large for a zip file.');
      const flags = 0x0800;                                   // names are UTF-8
      const local = new Uint8Array([0x50, 0x4b, 3, 4, ...u16(20), ...u16(flags), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(size), ...u32(size), ...u16(name.length), ...u16(0)]);
      parts.push(local, name, f.bytes);
      central.push(new Uint8Array([0x50, 0x4b, 1, 2, ...u16(20), ...u16(20), ...u16(flags), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(size), ...u32(size),
        ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(off)]), name);
      off += local.length + name.length + size;
    }
    const cdSize = central.reduce((a, b) => a + b.length, 0);
    const end = new Uint8Array([0x50, 0x4b, 5, 6, 0, 0, 0, 0, ...u16(files.length), ...u16(files.length), ...u32(cdSize), ...u32(off), 0, 0]);
    const all = [...parts, ...central, end], out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
    let o = 0; for (const b of all) { out.set(b, o); o += b.length; }
    return out;
  }

  /* ---------- Tesseract, behind the small interface readPdf wants ---------- */
  function tesseractOcr(Tesseract, o = {}) {
    const P = { ...DEFAULTS, ...(o.params || {}) };
    let worker = null, starting = null;
    const ensure = async () => {
      if (worker) return worker;
      if (!starting) starting = (async () => {
        const w = await Tesseract.createWorker(P.lang, 1 /* LSTM only */, { cacheMethod: 'none', gzip: true, logger: o.logger || (() => {}), ...(o.workerOptions || {}) });
        await w.setParameters({ tessedit_pageseg_mode: String(P.psm), preserve_interword_spaces: '1' });
        worker = w; return w;
      })();
      return starting;
    };
    return {
      describe: () => ({ engine: 'tesseract.js', ...(o.engineInfo || {}), lang: P.lang, oem: 'LSTM only', psm: String(P.psm), preserveInterwordSpaces: true, cache: 'none' }),
      async recognize(image, ctx) {
        const w = await ensure();
        await w.setParameters({ user_defined_dpi: String(ctx.dpi) });
        const r = await w.recognize(image, {}, { text: true, blocks: true });
        const paragraphs = [];
        for (const b of r.data.blocks || []) for (const p of b.paragraphs || []) {
          paragraphs.push((p.lines || []).map(l => ({ text: l.text, confidence: l.confidence, bbox: [l.bbox.x0, l.bbox.y0, l.bbox.x1, l.bbox.y1],
            words: (l.words || []).map(x => ({ text: x.text, confidence: x.confidence })) })));
        }
        return { confidence: r.data.confidence, paragraphs };
      },
      async close() { const w = worker || (starting && await starting); worker = null; starting = null; if (w) await w.terminate(); },
    };
  }

  return { readPdf, tesseractOcr, zipStore, crc32, sha256Hex, tidy, textLayerLines, ocrLines, DEFAULTS, SCHEMA, newTally, hasPdfHeader };
});
