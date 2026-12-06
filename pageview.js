/* archiveo: show a passage on the pages of the PDF it came from.
 * A text file can have a companion: the page pictures of the PDF and, for every word, its byte range in that text and its box on the page.
 * The companion is used only if the text it was made from has the same SHA-256 as the text being read, so a highlight can only sit on the words it names. */
(function (root) {
  'use strict';
  const base = new URL('.', (document.currentScript && document.currentScript.src) || location.href).href;
  const REG = [{ match: /\/audit-financial-processes\.txt$/, map: 'ohs/pdf/audit-financial-processes.json', passages: 'ohs/pdf/passages-audit-financial-processes.json', pdf: 'https://archive.org/download/nashville-ohs-financial-processes-audit-2026-12-01/OHS-Financial-Processes-Audit-2026-12-01.pdf', pics: 'ohs/pdf/' },
    { match: /\/mhrc-determination-2026-06-30-redacted\.pdf\.txt$/, map: 'ohs/pdf/mhrc-determination-2026-06-30-redacted.json', passages: 'ohs/pdf/passages-mhrc-determination-2026-06-30-redacted.json', pdf: 'https://archive.org/download/nashville-mhrc-title-vi-ohs-determination-2026-06-30/mhrc-determination-2026-06-30-redacted.pdf', pics: 'ohs/pdf/' },
    { match: /\/investigation-CASE2025-001\.txt$/, map: 'ohs/pdf/investigation-CASE2025-001.json', passages: 'ohs/pdf/passages-investigation-CASE2025-001.json', pdf: base + 'ohs/OHS-ARPA-Investigation-Report-CASE2025-001-2026-12-01.pdf', pics: 'ohs/pdf/' }];
  const companion = url => { try { const p = new URL(url).pathname; return REG.find(r => r.match.test(p)) || null; } catch { return null; } };
  const maps = new Map();
  const getMap = r => { if (!maps.has(r.map)) maps.set(r.map, fetch(base + r.map).then(x => { if (!x.ok) throw new Error('The page pictures are not available.'); return x.json(); })); return maps.get(r.map); };
  const el = (t, a = {}, ...k) => { const e = document.createElement(t); for (const [x, v] of Object.entries(a)) { if (x === 'text') e.textContent = v; else if (x === 'class') e.className = v; else if (x.startsWith('on')) e[x] = v; else e.setAttribute(x, v); } e.append(...k); return e; };
  let root_ = null;
  function close() { if (root_) { root_.remove(); root_ = null; document.body.style.overflow = ''; } }
  // opts: { url, name, spans: [{start,end,label}], focus, textSha (sha-256 of the text as read), onClose, setFocus }
  async function open(reg, opts) {
    close();
    const map = await getMap(reg);
    if (map.text_sha256 !== opts.textSha) throw new Error('These page pictures were made from a different text than the one being read, so no highlight is shown.');
    const spans = opts.spans; let focus = opts.focus;
    const hit = (page, a, b) => page.words.filter(w => w[1] >= a && w[0] <= b);
    const lines = ws => { const out = []; for (const w of ws) { const [, , x0, y0, x1, y1] = w, l = out[out.length - 1]; if (l && Math.abs(l.y0 - y0) < 2 && x0 - l.x1 < 14) { l.x1 = Math.max(l.x1, x1); l.y1 = Math.max(l.y1, y1); } else out.push({ x0, y0, x1, y1 }); } return out; };
    const pageOf = i => map.pages.findIndex(p => hit(p, spans[i].start, spans[i].end).length);
    const crumb = el('nav', { class: 'pvcrumb', 'aria-label': 'Where you are' });
    const info = el('span', { class: 'pvinfo' });
    const prev = el('button', { type: 'button', text: '← Previous' }), next = el('button', { type: 'button', text: 'Next →' });
    let zoomPct = 100; const zOut = el('button', { type: 'button', text: 'Zoom out', title: 'Smaller pages, more of them in view' }), zIn = el('button', { type: 'button', text: 'Zoom in', title: 'Larger pages' });
    const applyZoom = () => { scroll.style.setProperty('--pvw', 'min(' + Math.round(9 * zoomPct) + 'px,100%)'); zOut.disabled = zoomPct <= 40; zIn.disabled = zoomPct >= 160; };
    zOut.onclick = () => { zoomPct = Math.max(40, zoomPct - 20); applyZoom(); }; zIn.onclick = () => { zoomPct = Math.min(160, zoomPct + 20); applyZoom(); };
    const back = el('button', { type: 'button', class: 'primary', text: 'Back to the text', onclick: () => { close(); opts.onClose && opts.onClose(); } });
    const top = el('div', { class: 'pvtop' }, el('div', { class: 'pvrow' }, el('strong', { text: 'archiveo' }), crumb), el('div', { class: 'pvrow' }, back, prev, next, zOut, zIn, info,
      reg.pdf ? el('a', { href: reg.pdf, target: '_blank', rel: 'noopener', text: /archive\.org/.test(reg.pdf) ? 'The PDF on archive.org' : 'The PDF' }) : ''));
    const scroll = el('div', { class: 'pvscroll' }); const boxes = [];
    map.pages.forEach((p, i) => {
      const box = el('div', { class: 'pvpage', style: `aspect-ratio:${p.w}/${p.h}` }, el('img', { src: base + reg.pics + p.img, loading: 'lazy', alt: 'Page ' + (i + 1) }), el('span', { class: 'pvnum', text: String(i + 1) }));
      boxes.push(box); scroll.append(box);
    });
    function paint() {
      document.querySelectorAll('.pvhl').forEach(n => n.remove());
      spans.forEach((sp, k) => map.pages.forEach((p, i) => { for (const l of lines(hit(p, sp.start, sp.end))) boxes[i].append(el('div', { class: 'pvhl' + (k === focus ? ' on' : ''), style: `left:${(l.x0 - 1.5) / p.w * 100}%;top:${(l.y0 - 1) / p.h * 100}%;width:${(l.x1 - l.x0 + 3) / p.w * 100}%;height:${(l.y1 - l.y0 + 2) / p.h * 100}%` })); }));
      const pg = pageOf(focus), sp = spans[focus];
      crumb.replaceChildren(el('span', { text: opts.name }), el('span', { text: 'Page ' + (pg + 1) }), el('span', { class: 'cur', text: 'Passage ' + (focus + 1) + ' of ' + spans.length + (sp.label ? ': ' + sp.label : '') }));
      info.textContent = 'Page ' + (pg + 1) + ' of ' + map.pages.length;
      prev.disabled = focus === 0; next.disabled = focus === spans.length - 1;
      const t = boxes[pg], first = lines(hit(map.pages[pg], sp.start, sp.end))[0];
      if (t) requestAnimationFrame(() => scroll.scrollTo({ top: t.offsetTop - 8 + (first ? first.y0 / map.pages[pg].h * t.offsetHeight - 120 : 0) }));
      opts.setFocus && opts.setFocus(focus);
    }
    prev.onclick = () => { focus--; paint(); }; next.onclick = () => { focus++; paint(); };
    root_ = el('div', { class: 'pvroot', role: 'dialog', 'aria-label': 'The PDF pages' }, top, scroll);
    document.body.append(root_); document.body.style.overflow = 'hidden'; applyZoom(); paint();
  }
  const passagesOf = r => r.passages ? fetch(base + r.passages).then(x => x.ok ? x.json() : []).catch(() => []) : Promise.resolve([]);
  root.ArchiveoPageView = { companion, open, close, passagesOf, isOpen: () => !!root_ };
})(self);
