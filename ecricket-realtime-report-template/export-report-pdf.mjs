import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function exportPdf(input, output, browser = process.env.REPORT_CHROMIUM) {
  const chromium = browser || [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(existsSync) || 'chromium';
  const destination = resolve(output);
  if (existsSync(destination)) throw new Error('PDF already exists. Choose a new output path.');
  const temp = mkdtempSync(join(tmpdir(), 'ecricket-print-'));
  try {
    const expanded = join(temp, 'report.html');
    const source = readFileSync(input, 'utf8');
    const printSource = source.replace(/<details\b([^>]*)>/gi, (tag, attributes) =>
      /\sopen(?:\s|=|$)/i.test(attributes) ? tag : '<details open' + attributes + '>');
    writeFileSync(expanded, printSource);
    const pdf = join(temp, 'report.pdf');
    const result = spawnSync(chromium, [
      '--headless', '--disable-gpu', '--no-first-run', '--no-pdf-header-footer',
      '--user-data-dir=' + join(temp, 'profile'), '--print-to-pdf=' + pdf,
      pathToFileURL(expanded).href,
    ], { windowsHide: true, encoding: 'utf8', timeout: 60000 });
    if (result.error) throw result.error;
    if (result.status !== 0 || !existsSync(pdf)) throw new Error('Chromium did not produce a PDF.');
    const bytes = readFileSync(pdf);
    if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Invalid PDF output.');
    writeFileSync(destination, bytes, { flag: 'wx' });
    return destination;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [input, output] = process.argv.slice(2);
    if (!input || !output) throw new Error('Usage: node export-report-pdf.mjs INPUT.html OUTPUT.pdf');
    console.log(exportPdf(input, output));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
