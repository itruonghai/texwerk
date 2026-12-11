/**
 * Unit & integration tests for bidirectional SyncTeX box parsing and
 * word-level LaTeX <-> PDF alignment.
 */
import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runLatexmk } from '../src/server/compile.ts';
import { parseSyncEditOutput, parseSyncViewOutput, syncEdit, syncView } from '../src/server/synctex.ts';
import { extractLatexContext, findWordInLatexLine } from '../src/shared/syncMatch.ts';

test('parseSyncViewOutput keeps normal hbox bounds and splits enclosing two-column vboxes by line y', () => {
  // Real SyncTeX output from a two-column document where H=547.9 is the enclosing column vbox.
  const vboxOut = [
    'This is SyncTeX command line utility, version 1.5',
    'SyncTeX result begin',
    'Output:/tmp/p/.texwerk/build/main.pdf',
    'Page:1', 'x:330.8', 'y:225.4', 'h:310.6', 'v:672.7', 'W:228.6', 'H:547.9',
    'Output:/tmp/p/.texwerk/build/main.pdf',
    'Page:1', 'x:335.5', 'y:237.4', 'h:310.6', 'v:672.7', 'W:228.6', 'H:547.9',
    'Output:/tmp/p/.texwerk/build/main.pdf',
    'Page:1', 'x:327.8', 'y:249.3', 'h:310.6', 'v:672.7', 'W:228.6', 'H:547.9',
    'SyncTeX result end',
  ].join('\n');

  const res = parseSyncViewOutput(vboxOut);
  assert.ok(res);
  assert.equal(res.page, 1);
  assert.equal(res.boxes.length, 3, 'one box per visual line instead of one giant column box');
  for (const b of res.boxes) {
    assert.ok(b.x > 300, `box stays in the right column (got x=${b.x})`);
    assert.ok(b.width > 200 && b.width < 240, `box keeps the column width (got W=${b.width})`);
    assert.ok(b.height > 8 && b.height < 20, `box has line height, not column height (got H=${b.height})`);
  }

  // Normal hbox output (left column).
  const hboxOut = [
    'SyncTeX result begin',
    'Output:/tmp/p/.texwerk/build/main.pdf',
    'Page:1', 'x:92.9', 'y:157.4', 'h:72.0', 'v:159.3', 'W:228.6', 'H:8.9',
    'SyncTeX result end',
  ].join('\n');
  const hres = parseSyncViewOutput(hboxOut);
  assert.ok(hres);
  assert.equal(hres.boxes.length, 1);
  assert.ok(hres.boxes[0].x >= 71 && hres.boxes[0].x <= 73);
  assert.ok(hres.boxes[0].y >= 148 && hres.boxes[0].y <= 152);
  assert.ok(hres.boxes[0].height >= 10 && hres.boxes[0].height <= 14);
});

test('parseSyncEditOutput extracts input path, line and column', () => {
  const out = [
    'SyncTeX result begin',
    'Output:/tmp/p/.texwerk/build/main.pdf',
    'Input:/tmp/p/./sec/intro.tex',
    'Line:42',
    'Column:12',
    'SyncTeX result end',
  ].join('\n');
  assert.deepEqual(parseSyncEditOutput(out), { input: '/tmp/p/./sec/intro.tex', line: 42, column: 12 });
  assert.equal(parseSyncEditOutput('SyncTeX result begin\nSyncTeX result end'), null);
});

test('extractLatexContext & findWordInLatexLine pinpoint words and disambiguate duplicates', () => {
  const line = String.raw`The \textbf{model} predicts poses while another model estimates depth % model in comment`;
  const ctx = extractLatexContext(line, line.indexOf('predicts') + 3);
  assert.equal(ctx.word, 'predicts');
  assert.match(ctx.phrase, /model predicts poses/);

  // Command name itself is ignored.
  const cmdCtx = extractLatexContext(line, line.indexOf('textbf') + 2);
  assert.equal(cmdCtx.word, '');

  // Disambiguate first vs second "model" using surrounding PDF words.
  const first = findWordInLatexLine(line, 'model', ['The', 'predicts', 'poses']);
  const second = findWordInLatexLine(line, 'model', ['another', 'estimates', 'depth']);
  assert.ok(first && second);
  assert.equal(line.slice(first.from, first.to), 'model');
  assert.equal(line.slice(second.from, second.to), 'model');
  assert.ok(first.from < second.from, 'disambiguates duplicate words by neighbor context');

  // Commented-out word is not matched.
  assert.equal(findWordInLatexLine(line, 'comment'), null);
});

test('real two-column compile: syncView and syncEdit round-trip across main and included files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'texwerk-synctex-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'sec'), { recursive: true });
  await writeFile(join(dir, 'main.tex'), String.raw`\documentclass[twocolumn]{article}
\usepackage{lipsum}
\begin{document}
\section{Intro}
\input{sec/intro}
\section{Method}
Here is a unique paragraph about focal stacks in the right column after enough filler text.
\end{document}
`);
  await writeFile(join(dir, 'sec', 'intro.tex'), String.raw`Left column paragraph with giraffe in an included file.

\lipsum[1-4]
`);

  const compiled = await runLatexmk(dir, { mainFile: 'main.tex', engine: 'pdflatex', autoCompile: false });
  assert.ok(compiled.pdf, 'document compiled with pdf');

  // Forward sync on included file -> left column boxes.
  const leftView = await syncView(dir, compiled.pdf, 'sec/intro.tex', 1);
  assert.ok(leftView && leftView.boxes.length >= 1, 'synctex view resolves included file');
  assert.equal(leftView.page, 1);
  assert.ok(leftView.boxes[0].x < 150, `included file box is in left column (x=${leftView.boxes[0].x})`);

  // Forward sync on main.tex line 7 -> right column boxes (not a full-height vbox).
  const rightView = await syncView(dir, compiled.pdf, 'main.tex', 7);
  assert.ok(rightView && rightView.boxes.length >= 1, 'synctex view resolves right column');
  assert.ok(rightView.boxes.every((b) => b.height < 40), 'no full-column vbox leakage');

  // Inverse sync from left column box -> back to sec/intro.tex:1 with boxes included.
  const b0 = leftView.boxes[0];
  const backLeft = await syncEdit(dir, compiled.pdf, b0.page, b0.x + 20, b0.y + b0.height / 2);
  assert.ok(backLeft, 'synctex edit resolves left column point');
  assert.equal(backLeft.file, 'sec/intro.tex');
  assert.equal(backLeft.line, 1);
  assert.ok(backLeft.boxes.length >= 1, 'syncEdit also returns corresponding PDF boxes');

  // Inverse sync from right column box -> back to main.tex:7.
  const r0 = rightView.boxes[0];
  const backRight = await syncEdit(dir, compiled.pdf, r0.page, r0.x + 20, r0.y + r0.height / 2);
  assert.ok(backRight, 'synctex edit resolves right column point');
  assert.equal(backRight.file, 'main.tex');
  assert.equal(backRight.line, 7);
  assert.ok(backRight.boxes.length >= 1);
});
