#!/usr/bin/env node
// Rebuilds vendor/MANIFEST.json: every vendored file with its SHA-256 and size, and the npm package it came from.
// The page checks these hashes before it reads a PDF, and the provenance of every reading names them.
//   node vendor/make-manifest.cjs
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const here = __dirname;
const PACKAGES = {
  'pdfjs': { package: 'pdfjs-dist', version: '6.5.438', license: 'Apache-2.0', npm: 'https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-6.5.438.tgz',
             integrity: 'sha512-vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==' },
  'tesseract/tesseract.min.js': { package: 'tesseract.js', version: '7.0.0', license: 'Apache-2.0', npm: 'https://registry.npmjs.org/tesseract.js/-/tesseract.js-7.0.0.tgz',
             integrity: 'sha512-exPBkd+z+wM1BuMkx/Bjv43OeLBxhL5kKWsz/9JY+DXcXdiBjiAch0V49QR3oAJqCaL5qURE0vx9Eo+G5YE7mA==' },
  'tesseract/worker.min.js': { package: 'tesseract.js', version: '7.0.0', license: 'Apache-2.0' },
  'tesseract/LICENSE.tesseract.js.md': { package: 'tesseract.js', version: '7.0.0', license: 'Apache-2.0' },
  'tesseract/tesseract-core-lstm.wasm.js': { package: 'tesseract.js-core', version: '7.0.0', license: 'Apache-2.0', npm: 'https://registry.npmjs.org/tesseract.js-core/-/tesseract.js-core-7.0.0.tgz',
             integrity: 'sha512-WnNH518NzmbSq9zgTPeoF8c+xmilS8rFIl1YKbk/ptuuc7p6cLNELNuPAzcmsYw450ca6bLa8j3t0VAtq435Vw==' },
  'tesseract/LICENSE.tesseract.js-core': { package: 'tesseract.js-core', version: '7.0.0', license: 'Apache-2.0' },
  'tesseract/eng.traineddata.gz': { package: '@tesseract.js-data/eng', version: '1.0.0', path_in_package: '4.0.0_best_int/eng.traineddata.gz', license: 'npm package: MIT; the model is Tesseract’s tessdata_best_int, an Apache-2.0 project', npm: 'https://registry.npmjs.org/@tesseract.js-data/eng/-/eng-1.0.0.tgz',
             integrity: 'sha512-mbTumm6KQPUHyzTPQaF3ObXYnx0SqqfV2nabqFVQBwD6Kl7PhGSLSzOlfFTWy0P3BjghaSKA2W9GB19Jk+ZcTg==' },
  'alhazen.js': { package: 'scores-patch-points/Alhazen', version: 'git 5ca3278', license: 'see vendor/ALHAZEN.txt' },
};
function walk(dir) { return fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]); }
const files = {};
for (const f of walk(here).sort()) {
  const rel = path.relative(here, f).split(path.sep).join('/');
  if (rel === 'MANIFEST.json' || rel === 'make-manifest.cjs' || rel === 'ALHAZEN.txt') continue;
  const bytes = fs.readFileSync(f);
  const key = Object.keys(PACKAGES).filter(k => rel === k || rel.startsWith(k + '/')).sort((a, b) => b.length - a.length)[0];
  const pkg = key ? PACKAGES[key] : null;
  files[rel] = { bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
                 ...(pkg ? { package: pkg.package, version: pkg.version, license: pkg.license, ...(pkg.path_in_package ? { path_in_package: pkg.path_in_package } : {}) } : {}) };
}
const packages = Object.fromEntries(Object.values(PACKAGES).filter(p => p.npm).map(p => [p.package + '@' + p.version, { npm: p.npm, integrity: p.integrity }]));
fs.writeFileSync(path.join(here, 'MANIFEST.json'), JSON.stringify({
  schema: 'archiveo.vendor-manifest@1',
  note: 'Files are unmodified copies from the npm packages named here (minified builds, assets and licenses). Rebuild with: node vendor/make-manifest.cjs',
  pinned: { tesseractCore: 'tesseract-core-lstm.wasm.js (the plain build, no SIMD) so OCR output does not depend on the visitor’s CPU' },
  packages, files }, null, 2) + '\n');
console.log('wrote vendor/MANIFEST.json,', Object.keys(files).length, 'files');
