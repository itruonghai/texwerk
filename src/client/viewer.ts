// The legacy build: the modern one calls Promise.try, Map#getOrInsertComputed
// and the like unguarded, which older Safari lacks — the worker then dies and
// no PDF ever appears. The legacy build polyfills them.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { extensionOf, IMAGE_EXTENSIONS } from '@shared/files.ts';
import { formatMegabytes, type CompileIssue, type CompileSummary } from '@shared/protocol.ts';
import { h, withName } from './ui.ts';
import { applyDelta, PDF_DELTA_TYPE, PDF_HASH_HEADER } from '@shared/pdfDelta.ts';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

/**
 * The right-hand pane: the compiled PDF by default, the compile log, or the
 * file picked in the tree (images and PDFs rendered, anything else offered
 * as a download). The PDF keeps its scroll position across recompiles and
 * supports SyncTeX both ways.
 */

export type Tab = 'pdf' | 'log' | 'comments' | 'chat' | 'file';

interface TextRun {
  str: string;
  x: number;
  top: number;
  size: number;
  width: number;
  /** The last run of its line. */
  eol: boolean;
}

/** A search hit in the compiled PDF: its boxes, one per run it covers, in PDF points from the page's top-left. */
export interface PdfMatch {
  page: number;
  boxes: Array<{ x: number; y: number; width: number; height: number }>;
}

/** A comment's pin on the PDF, at its SyncTeX position. */
export interface PdfPin {
  id: string;
  page: number;
  /** The commented words' box on the page, in PDF points from the top-left. */
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  title: string;
}

/** Where a quote is printed: its first line's box, in PDF points from the page's top-left. */
export interface TextSpot {
  x: number;
  y: number;
  width: number;
  height: number;
  /** False when only the paragraph was found, not the words themselves. */
  exact: boolean;
}

/**
 * A page that takes this long to draw, or has this many drawing operations,
 * makes the PDF slow to view. Operations are counted the way PDF.js runs them:
 * a scatter plot exported as vectors costs several per point, so 100,000
 * points is the better part of a million.
 */
const SLOW_PAGE_MS = 1500;
const HEAVY_PAGE_OPS = 150_000;

/** A page of the compiled PDF that is slow to draw. */
export interface SlowPage {
  page: number;
  ms: number;
  ops: number;
}

/** A figure on a page: an image or an embedded PDF, in PDF points from the page's top-left. */
interface FigureBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A double-click on a figure in the compiled PDF. */
export interface FigureClick {
  page: number;
  /** The figure's centre, in PDF points from the page's top-left (what SyncTeX takes). */
  x: number;
  y: number;
  /** Its place among the figures side by side with it, counted from the left. */
  index: number;
  count: number;
  /** Where the double-click was, in the window. */
  clientX: number;
  clientY: number;
}

type Matrix = [number, number, number, number, number, number];
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

/**
 * The figures a page draws, from the operator list PDF.js rendered it with:
 * every image, and every embedded PDF (a form XObject, which is how
 * \includegraphics places a PDF), at the top level only, so the plot inside
 * an included PDF is not a figure of its own. Boxes are in PDF user space.
 */
function figureBoxes(fnArray: number[], argsArray: unknown[][]): Array<[number, number, number, number]> {
  const { OPS } = pdfjs;
  const boxes: Array<[number, number, number, number]> = [];
  const stack: Matrix[] = [];
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  let depth = 0;
  // A form with a transparency group carries its bounding box on the group.
  let groupBox: [number, number, number, number] | null = null;
  const place = (m: Matrix, x0: number, y0: number, x1: number, y1: number) => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const [x, y] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
      xs.push(m[0] * x + m[2] * y + m[4]);
      ys.push(m[1] * x + m[3] * y + m[5]);
    }
    boxes.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
  };
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() ?? ctm;
    else if (fn === OPS.transform) ctm = multiply(ctm, args as Matrix);
    else if (fn === OPS.beginGroup) {
      const bbox = (args[0] as { bbox?: ArrayLike<number> | null } | undefined)?.bbox;
      groupBox = bbox ? [bbox[0], bbox[1], bbox[2], bbox[3]] : null;
    } else if (fn === OPS.paintFormXObjectBegin) {
      const [matrix, bbox] = args as [Matrix | null, [number, number, number, number] | null];
      stack.push(ctm);
      if (matrix) ctm = multiply(ctm, [...matrix] as Matrix);
      const box = bbox ?? groupBox;
      groupBox = null;
      if (depth === 0 && box) place(ctm, ...box);
      depth++;
    } else if (fn === OPS.paintFormXObjectEnd) {
      ctm = stack.pop() ?? ctm;
      depth--;
    } else if (depth === 0 && (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject)) {
      place(ctm, 0, 0, 1, 1);
    }
  }
  return boxes;
}

export interface SyncBox {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SyncJumpDetail {
  word?: string;
  contextWords?: string[];
}

export interface ViewerOptions {
  project: () => string;
  onJumpToSource: (file: string, line: number, detail?: SyncJumpDetail) => void;
  onCloseFile: () => void;
  onSyncFromCursor: () => void;
  onPinClick: (id: string, rect: DOMRect) => void;
  /** A new PDF finished loading (pins need fresh positions). */
  onPdfLoaded: () => void;
  /** The visible tab changed (the chat marks itself read). */
  onTabChange?: (tab: Tab) => void;
  /** A figure in the compiled PDF was double-clicked (instead of jumping to the source). */
  onFigureDoubleClick?: (click: FigureClick) => void;
  /** Pages of the compiled PDF found slow to draw so far (empty for a new PDF). */
  onSlowPages?: (pages: SlowPage[]) => void;
}

class PdfView {
  readonly scroll = h('div', { class: 'pdf-scroll' });
  private readonly pagesEl = h('div', { class: 'pdf-pages' });
  private doc: PDFDocumentProxy | null = null;
  private task: PDFDocumentLoadingTask | null = null;
  private pages: Array<{ el: HTMLDivElement; page: PDFPageProxy; rendered: number; drawn?: boolean; figures?: FigureBox[]; width: number; height: number; text?: boolean }> = [];
  private observer: IntersectionObserver;
  scale = 1;
  fitWidth = true;
  private loadToken = 0;
  /** The last load that reached the screen: PDF.js reading the file and its pages, then drawing the pages in view. */
  lastLoad: { parseMs: number; drawMs: number; pages: number } | null = null;
  onZoom: (() => void) | null = null;
  onDoubleClick: ((page: number, x: number, y: number, clientX: number, clientY: number) => void) | null = null;
  onPinClick: ((id: string, rect: DOMRect) => void) | null = null;
  /** Each page's first draw: how long it took and how many operations it ran. */
  onPageDrawn: ((page: number, ms: number, ops: number) => void) | null = null;
  private pins: PdfPin[] = [];

  private textCache = new Map<number, Promise<TextRun[]>>();

  /** The page's text runs: position, size and width in PDF points from the page's top-left. */
  private pageText(pageNumber: number): Promise<TextRun[]> {
    let cached = this.textCache.get(pageNumber);
    if (!cached) {
      const p = this.pages[pageNumber - 1];
      cached = p ? p.page.getTextContent().then((tc) => tc.items.flatMap((item) => {
        if (!('str' in item) || !item.str) return [];
        const size = Math.hypot(item.transform[2], item.transform[3]) || 10;
        return [{ str: item.str, x: item.transform[4], top: p.height - item.transform[5] - size * 0.8, size, width: item.width, eol: Boolean(item.hasEOL) }];
      })) : Promise.resolve([]);
      this.textCache.set(pageNumber, cached);
    }
    return cached;
  }

  /**
   * Where exactly `quote` sits inside the block SyncTeX gave for its source
   * line: search the page's own text for its first words and take the match
   * nearest the block, else the block's top. Null only when the quote has no
   * printed words at all (a TeX comment, a command, the preamble).
   */
  async locate(pageNumber: number, top: number, bottom: number, quote: string, fallbackX = 0): Promise<TextSpot | null> {
    const words = quote
      .replace(/(^|[^\\])%.*$/gm, '$1')
      .replace(/\$[^$]*\$/g, ' ')
      .replace(/\\[a-zA-Z@]+\*?/g, ' ')
      .replace(/[{}\[\]~\\^_&#]/g, ' ')
      .split(/\s+/)
      .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
      .filter((w) => w.length > 1);
    if (!words.length) return null;
    const items = await this.pageText(pageNumber);
    // One string for the page, remembering which run each character came from.
    let text = '';
    const owner: number[] = [];
    items.forEach((item, i) => {
      const piece = `${item.str} `;
      text += piece;
      for (let k = 0; k < piece.length; k++) owner.push(i);
    });
    const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (let n = Math.min(4, words.length); n >= 1; n--) {
      if (n === 1 && words[0].length < 4) break;
      // Words may be hyphenated across lines or split between runs.
      const pattern = new RegExp(words.slice(0, n).map((w) => w.split('').map(esc).join('(?:-?\\s*)?')).join('[\\s\\-]+'), 'giu');
      let best: TextSpot | null = null;
      for (const m of text.matchAll(pattern)) {
        const run = items[owner[m.index!]];
        const y = run.top;
        const distance = y < top - 12 ? top - 12 - y : y > bottom + 4 ? y - bottom - 4 : 0;
        if (distance > 40) continue;
        if (best && Math.abs(best.y - (top + bottom) / 2) <= Math.abs(y - (top + bottom) / 2)) continue;
        // Horizontal position inside the run, assuming even character widths;
        // the highlight covers the match up to the end of its first line.
        const runStart = owner.indexOf(owner[m.index!]);
        const perChar = run.width / Math.max(1, run.str.length);
        const offset = m.index! - runStart;
        const onThisRun = Math.min(m[0].length, run.str.length - offset);
        best = { x: run.x + offset * perChar, y, width: Math.max(8, onThisRun * perChar), height: run.size, exact: true };
      }
      if (best) return best;
    }
    // Printed words we could not find (odd markup, a ligature): the start of
    // the paragraph is close enough.
    return { x: fallbackX, y: top, width: 12, height: 10, exact: false };
  }

  /**
   * Every place `query` is printed, in reading order. Case and runs of
   * spaces are ignored, and a word hyphenated at the end of a line still
   * matches.
   */
  async find(query: string): Promise<PdfMatch[]> {
    const words = query.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const esc = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(words.map((w) => [...w].map(esc).join('(?:-\\s)?')).join('\\s+'), 'giu');
    const matches: PdfMatch[] = [];
    for (let page = 1; page <= this.pages.length; page++) {
      const items = await this.pageText(page);
      // The page as one string: runs of a line joined as they are (PDF.js
      // puts the spaces in), lines joined by a space.
      let text = '';
      const starts: number[] = [];
      for (const item of items) {
        starts.push(text.length);
        text += item.str + (item.eol ? ' ' : '');
      }
      for (const m of text.matchAll(pattern)) {
        const from = m.index!;
        const to = from + m[0].length;
        const boxes = [];
        for (let i = 0; i < items.length; i++) {
          const run = items[i];
          const a = Math.max(from, starts[i]) - starts[i];
          const b = Math.min(to, starts[i] + run.str.length) - starts[i];
          if (b <= a) continue;
          // Even character widths across a run: close enough to see.
          const perChar = run.width / Math.max(1, run.str.length);
          boxes.push({ x: run.x + a * perChar, y: run.top, width: Math.max(2, (b - a) * perChar), height: run.size });
        }
        if (boxes.length) matches.push({ page, boxes });
      }
    }
    return matches;
  }

  private found: PdfMatch[] = [];
  private foundCurrent = -1;

  /** Highlights search hits, the current one stronger, and scrolls to that one. */
  showMatches(matches: PdfMatch[], current: number): void {
    this.found = matches;
    this.foundCurrent = current;
    this.drawMatches();
    const hit = matches[current];
    const p = hit && this.pages[hit.page - 1];
    if (p) {
      const box = hit.boxes[0];
      const top = p.el.offsetTop + box.y * this.scale;
      const left = p.el.offsetLeft + box.x * this.scale;
      if (top < this.scroll.scrollTop + 40 || top > this.scroll.scrollTop + this.scroll.clientHeight - 60) {
        this.scroll.scrollTop = top - this.scroll.clientHeight / 3;
      }
      if (left < this.scroll.scrollLeft || left > this.scroll.scrollLeft + this.scroll.clientWidth - 40) {
        this.scroll.scrollLeft = left - this.scroll.clientWidth / 3;
      }
    }
  }

  private drawMatches(): void {
    for (const el of this.pagesEl.querySelectorAll('.pdf-find-hit')) el.remove();
    this.found.forEach((m, i) => {
      const p = this.pages[m.page - 1];
      if (!p) return;
      for (const b of m.boxes) {
        // In percent of the page, so zooming needs no redraw.
        p.el.append(h('div', {
          class: `pdf-find-hit${i === this.foundCurrent ? ' current' : ''}`,
          style: `left:${(b.x / p.width) * 100}%;top:${(b.y / p.height) * 100}%;width:${(b.width / p.width) * 100}%;height:${(b.height / p.height) * 100}%`,
        }));
      }
    });
  }

  /** The page at the top of the view (1-based). */
  pageInView(): number {
    const top = this.scroll.scrollTop;
    const i = this.pages.findIndex((p) => p.el.offsetTop + p.el.offsetHeight > top);
    return i < 0 ? 1 : i + 1;
  }

  /** The text selected in this PDF, if any. */
  selectedText(): string {
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode || !this.pagesEl.contains(sel.anchorNode)) return '';
    return sel.toString().replace(/\s+/g, ' ').trim();
  }

  /** Pins in the right margin of each page; several on one spot stack. */
  setPins(pins: PdfPin[]): void {
    this.pins = pins;
    this.drawPins();
  }

  /**
   * Each comment as a highlight over its exact words, and a speech bubble in
   * the page's right margin level with them — like margin notes, so nothing
   * printed is covered. Hovering either lights up both.
   */
  private drawPins(): void {
    for (const el of this.pagesEl.querySelectorAll('.pdf-pin, .pdf-comment-mark')) el.remove();
    const stacked = new Map<string, number>();
    for (const pin of this.pins) {
      const p = this.pages[pin.page - 1];
      if (!p) continue;
      const s = this.scale;
      const open = (e: Event, anchor: HTMLElement) => { e.stopPropagation(); this.onPinClick?.(pin.id, anchor.getBoundingClientRect()); };
      const mark = h('div', {
        class: 'pdf-comment-mark', title: pin.title, 'data-thread': pin.id,
        style: `left:${pin.x * s}px;top:${pin.y * s}px;width:${pin.width * s}px;height:${pin.height * s}px;--c:${pin.color}`,
      });
      // Several comments on one line sit side by side in the margin.
      const row = `${pin.page}:${Math.round(pin.y / 6)}`;
      const n = stacked.get(row) ?? 0;
      stacked.set(row, n + 1);
      const bubble = h('button', {
        class: 'pdf-pin', title: pin.title, 'data-thread': pin.id,
        style: `right:${5 + n * 17}px;top:${pin.y * s + Math.max(0, (pin.height * s - 12) / 2)}px;--c:${pin.color}`,
      });
      mark.addEventListener('click', (e) => open(e, mark));
      bubble.addEventListener('click', (e) => open(e, bubble));
      for (const el of [mark, bubble]) {
        el.addEventListener('dblclick', (e) => e.stopPropagation());
        el.addEventListener('mouseenter', () => { mark.classList.add('hot'); bubble.classList.add('hot'); });
        el.addEventListener('mouseleave', () => { mark.classList.remove('hot'); bubble.classList.remove('hot'); });
      }
      p.el.append(mark, bubble);
    }
  }

  constructor() {
    this.scroll.append(this.pagesEl);
    this.observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) void this.renderPage(Number((entry.target as HTMLElement).dataset.index));
      }
    }, { root: this.scroll, rootMargin: '600px 0px' });
    // Observe border-box so a scrollbar appearing/disappearing cannot trigger a resize loop.
    new ResizeObserver(() => { if (this.fitWidth && this.doc) this.applyScale(this.fitScale()); }).observe(this.scroll, { box: 'border-box' });
    this.scroll.addEventListener('wheel', (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      this.zoom(e.deltaY < 0 ? 1.1 : 1 / 1.1);
    }, { passive: false });
  }

  /** Show the PDF (its bytes, or a URL); false if it could not be loaded or a newer load replaced it. */
  async load(source: Uint8Array | string): Promise<boolean> {
    const token = ++this.loadToken;
    const started = performance.now();
    const task = pdfjs.getDocument(typeof source === 'string' ? { url: source } : { data: source });
    const pages: typeof this.pages = [];
    let doc: PDFDocumentProxy;
    try {
      doc = await task.promise;
      if (token !== this.loadToken) { void task.destroy(); return false; }
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const vp = page.getViewport({ scale: 1 });
        const el = h('div', { class: 'pdf-page', 'data-index': String(i - 1) }) as HTMLDivElement;
        el.addEventListener('dblclick', (e) => {
          const rect = el.getBoundingClientRect();
          this.onDoubleClick?.(i, (e.clientX - rect.left) / this.scale, (e.clientY - rect.top) / this.scale, e.clientX, e.clientY);
        });
        pages.push({ el, page, rendered: 0, width: vp.width, height: vp.height });
      }
    } catch {
      void task.destroy();
      return false;
    }
    if (token !== this.loadToken) { void task.destroy(); return false; }
    // Keep the reader's place: same relative scroll position in the new PDF.
    const ratioY = this.scroll.scrollHeight > 0 ? this.scroll.scrollTop / this.scroll.scrollHeight : 0;
    const ratioX = this.scroll.scrollLeft;
    const old = this.task;
    this.observer.disconnect();
    this.doc = doc;
    this.task = task;
    this.textCache.clear();
    this.pages = pages;
    if (this.fitWidth) this.scale = this.fitScale();
    this.layout();
    // Render what will be visible before swapping, so a recompile does not flash white.
    const parsed = performance.now();
    const firstVisible = Math.floor(ratioY * pages.length);
    await Promise.all([firstVisible, firstVisible + 1].filter((i) => i < pages.length).map((i) => this.renderPage(i)));
    if (token !== this.loadToken) return false;
    this.lastLoad = { parseMs: parsed - started, drawMs: performance.now() - parsed, pages: pages.length };
    this.pagesEl.replaceChildren(...pages.map((p) => p.el));
    this.scroll.scrollTop = ratioY * this.scroll.scrollHeight;
    this.scroll.scrollLeft = ratioX;
    for (const p of pages) this.observer.observe(p.el);
    void old?.destroy();
    this.found = [];
    this.syncBoxes = [];
    this.syncWord = null;
    this.drawPins();
    this.onZoom?.();
    return true;
  }

  clear(): void {
    this.loadToken++;
    void this.task?.destroy();
    this.task = null;
    this.doc = null;
    this.pages = [];
    this.pagesEl.replaceChildren();
  }

  get loaded(): boolean {
    return this.doc !== null;
  }

  private fitScale(): number {
    const widest = Math.max(1, ...this.pages.map((p) => p.width));
    // Hidden (another tab is showing): keep the current scale until visible again.
    if (this.scroll.clientWidth < 50) return this.scale;
    return Math.max(0.2, (this.scroll.clientWidth - 28) / widest);
  }

  private layout(): void {
    for (const p of this.pages) {
      p.el.style.width = `${Math.floor(p.width * this.scale)}px`;
      p.el.style.height = `${Math.floor(p.height * this.scale)}px`;
      // The text layer sizes itself, and its text, from this.
      p.el.style.setProperty('--total-scale-factor', String(this.scale));
    }
  }

  private applyScale(scale: number): boolean {
    if (Math.abs(scale - this.scale) < 1e-4) return false;
    const anchor = this.scroll.scrollHeight > 0 ? (this.scroll.scrollTop + this.scroll.clientHeight / 2) / this.scroll.scrollHeight : 0;
    this.scale = scale;
    this.layout();
    this.scroll.scrollTop = anchor * this.scroll.scrollHeight - this.scroll.clientHeight / 2;
    this.drawPins();
    for (const p of this.pages) p.rendered = 0;
    for (const p of this.pages) {
      const r = p.el.getBoundingClientRect();
      const view = this.scroll.getBoundingClientRect();
      if (r.bottom > view.top - 600 && r.top < view.bottom + 600) void this.renderPage(Number(p.el.dataset.index));
    }
    this.onZoom?.();
    return true;
  }

  zoom(factor: number): void {
    const wasFit = this.fitWidth;
    this.fitWidth = false;
    if (!this.applyScale(Math.max(0.2, Math.min(5, this.scale * factor))) && wasFit) this.onZoom?.();
  }

  fit(): void {
    const wasFit = this.fitWidth;
    this.fitWidth = true;
    if (!this.applyScale(this.fitScale()) && !wasFit) this.onZoom?.();
  }

  /** Pages draw one at a time, so each one's time is its own (and the first visible comes first). */
  private drawing: Promise<void> = Promise.resolve();

  private renderPage(index: number): Promise<void> {
    const p = this.pages[index];
    if (!p) return Promise.resolve();
    const scale = this.scale * (window.devicePixelRatio || 1);
    if (p.rendered === scale) return Promise.resolve();
    p.rendered = scale;
    const turn = this.drawing.then(() => this.drawPage(p, index, scale));
    this.drawing = turn.catch(() => {});
    return turn;
  }

  private async drawPage(p: (typeof this.pages)[number], index: number, scale: number): Promise<void> {
    // Zoomed again, or a newer PDF arrived, while this one waited its turn.
    if (p.rendered !== scale || !this.pages.includes(p)) return;
    const viewport = p.page.getViewport({ scale });
    const canvas = h('canvas') as HTMLCanvasElement;
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const first = !p.drawn;
    const started = performance.now();
    try {
      const task = p.page.render({ canvas, viewport });
      await task.promise;
      if (first) {
        p.drawn = true;
        // PDF.js does not publish the operator list a render ran; it is there all the same.
        const list = (task as unknown as { _internalRenderTask?: { operatorList?: { fnArray?: number[]; argsArray?: unknown[][] } } })._internalRenderTask?.operatorList;
        const ops = list?.fnArray?.length ?? 0;
        // Figures, in PDF points from the page's top-left like the clicks.
        const vp = p.page.getViewport({ scale: 1 });
        p.figures = list?.fnArray && list.argsArray ? figureBoxes(list.fnArray, list.argsArray).map(([x0, y0, x1, y1]) => {
          const [ax, ay] = vp.convertToViewportPoint(x0, y0);
          const [bx, by] = vp.convertToViewportPoint(x1, y1);
          return { x0: Math.min(ax, bx), y0: Math.min(ay, by), x1: Math.max(ax, bx), y1: Math.max(ay, by) };
        }).filter((b) => b.x1 - b.x0 >= 4 && b.y1 - b.y0 >= 4) : [];
        this.onPageDrawn?.(index + 1, performance.now() - started, ops);
      }
    } catch {
      p.rendered = 0;
      return;
    }
    if (p.rendered !== scale) return;
    p.el.querySelector('canvas')?.remove();
    p.el.prepend(canvas);
    if (!p.text) this.addTextLayer(p);
  }

  /**
   * Invisible text over the drawn page, positioned like the printed words,
   * so they can be selected and copied. Made once per page; zooming rescales
   * it through --total-scale-factor.
   */
  private addTextLayer(p: (typeof this.pages)[number]): void {
    const el = h('div', { class: 'textLayer' }) as HTMLDivElement;
    p.el.querySelector('canvas')!.after(el);
    p.text = true;
    // The text itself, not streamTextContent(): the legacy build's text layer
    // tests the stream with instanceof against another ReadableStream and
    // then draws nothing.
    void p.page.getTextContent().then((content) => {
      const text = new pdfjs.TextLayer({ textContentSource: content, container: el, viewport: p.page.getViewport({ scale: 1 }) });
      return text.render();
    }).then(() => {
      // Where a drag runs past the last word: without this the selection
      // jumps to the top of the page (what PDF.js's own viewer does too).
      el.append(h('div', { class: 'endOfContent' }));
    }).catch(() => { /* a newer PDF replaced this one */ });
    el.addEventListener('pointerdown', () => {
      el.classList.add('selecting');
      document.addEventListener('pointerup', () => el.classList.remove('selecting'), { once: true });
    });
  }

  /**
   * The figure under a point (PDF points from the page's top-left): the
   * smallest one containing it, with its place among the figures beside it.
   */
  figureAt(pageNumber: number, x: number, y: number): { x: number; y: number; index: number; count: number } | null {
    const figures = this.pages[pageNumber - 1]?.figures ?? [];
    const hits = figures.filter((b) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1);
    if (!hits.length) return null;
    const hit = hits.reduce((a, b) => ((b.x1 - b.x0) * (b.y1 - b.y0) < (a.x1 - a.x0) * (a.y1 - a.y0) ? b : a));
    // Side by side: overlapping the hit vertically by at least half the smaller height.
    const row = figures.filter((b) => Math.min(b.y1, hit.y1) - Math.max(b.y0, hit.y0) >= Math.min(b.y1 - b.y0, hit.y1 - hit.y0) / 2
      && !(b !== hit && b.x0 <= hit.x0 && b.x1 >= hit.x1)) // not a figure that contains this one
      .sort((a, b) => a.x0 - b.x0);
    return { x: (hit.x0 + hit.x1) / 2, y: (hit.y0 + hit.y1) / 2, index: Math.max(0, row.indexOf(hit)), count: row.length };
  }

  private syncBoxes: SyncBox[] = [];
  private syncWord: SyncBox | null = null;

  /**
   * Read the printed word (and its surrounding words + bounding box) at a point
   * on `pageNumber` (PDF points from top-left). Used on PDF double-click so the
   * editor can pinpoint the exact clicked word inside a multi-sentence LaTeX line.
   */
  async textAtPoint(pageNumber: number, x: number, y: number): Promise<{ word: string; contextWords: string[]; box?: SyncBox } | null> {
    const selected = this.selectedText();
    const selWord = selected && !/\s/.test(selected)
      ? selected.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
      : '';
    const items = await this.pageText(pageNumber);
    if (!items.length) return selWord ? { word: selWord, contextWords: [] } : null;

    // Find the text run closest to (x, y).
    let bestRun: TextRun | null = null;
    let bestDist = Infinity;
    for (const run of items) {
      if (!run.str.trim()) continue;
      const dy = y < run.top - 2 ? run.top - 2 - y : y > run.top + run.size + 4 ? y - (run.top + run.size + 4) : 0;
      const dx = x < run.x - 3 ? run.x - 3 - x : x > run.x + run.width + 3 ? x - (run.x + run.width + 3) : 0;
      const d = dy * 4 + dx;
      if (d < bestDist) {
        bestDist = d;
        bestRun = run;
      }
    }
    if (!bestRun || bestDist > 24) {
      return selWord ? { word: selWord, contextWords: [] } : null;
    }

    // Collect runs on roughly the same visual line & column for surrounding context.
    const sameLine = items
      .filter((r) => r.str.trim() && Math.abs(r.top - bestRun!.top) <= Math.max(6, bestRun!.size * 0.85) && Math.abs(r.x - bestRun!.x) < 260)
      .sort((a, b) => a.x - b.x);
    const lineWords = sameLine.map((r) => r.str).join(' ').match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? [];

    // Locate the clicked word inside `bestRun`.
    const perChar = bestRun.width / Math.max(1, bestRun.str.length);
    const charAt = Math.max(0, Math.min(bestRun.str.length, Math.round((x - bestRun.x) / Math.max(0.1, perChar))));
    let word = '';
    let wordBox: SyncBox | undefined;
    for (const m of bestRun.str.matchAll(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)) {
      const start = m.index!;
      const end = start + m[0].length;
      if (charAt >= start - 1 && charAt <= end + 1) {
        word = m[0];
        wordBox = {
          page: pageNumber,
          x: bestRun.x + start * perChar,
          y: bestRun.top - 1,
          width: Math.max(4, m[0].length * perChar),
          height: bestRun.size + 2,
        };
        break;
      }
    }
    if (!word && selWord) {
      word = selWord;
      wordBox = {
        page: pageNumber,
        x: bestRun.x,
        y: bestRun.top - 1,
        width: Math.max(8, bestRun.width),
        height: bestRun.size + 2,
      };
    }
    return word ? { word, contextWords: lineWords, box: wordBox } : null;
  }

  /**
   * Pinpoint `word` (optionally disambiguated by `phrase`) inside the given
   * SyncTeX boxes on `pageNumber`, scoped to the boxes' column and vertical span.
   */
  async locateWordInBoxes(pageNumber: number, boxes: SyncBox[], word: string, phrase?: string): Promise<SyncBox | null> {
    const cleanWord = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (cleanWord.length < 2) return null;
    const onPage = boxes.filter((b) => b.page === pageNumber);
    if (!onPage.length) return null;
    const minX = Math.min(...onPage.map((b) => b.x)) - 12;
    const maxX = Math.max(...onPage.map((b) => b.x + b.width)) + 12;
    const minY = Math.min(...onPage.map((b) => b.y)) - 14;
    const maxY = Math.max(...onPage.map((b) => b.y + b.height)) + 14;

    const allItems = await this.pageText(pageNumber);
    const items = allItems.filter((r) =>
      r.str.trim()
      && r.x + r.width >= minX && r.x <= maxX
      && r.top + r.size >= minY && r.top <= maxY,
    );
    if (!items.length) return null;

    let text = '';
    const starts: number[] = [];
    for (const item of items) {
      starts.push(text.length);
      text += item.str + (item.eol ? ' ' : ' ');
    }
    const esc = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wordRe = new RegExp(`(?<![\\p{L}\\p{N}])${[...cleanWord].map(esc).join('(?:-\\s*)?')}(?![\\p{L}\\p{N}])`, 'giu');
    const phraseTokens = new Set(
      (phrase ?? '').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu)?.filter((w) => w !== cleanWord.toLowerCase()) ?? [],
    );

    let best: { box: SyncBox; score: number } | null = null;
    for (const m of text.matchAll(wordRe)) {
      const from = m.index!;
      const to = from + m[0].length;
      // Score against neighboring words from `phrase`.
      let score = 1;
      if (phraseTokens.size) {
        const ctx = text.slice(Math.max(0, from - 45), Math.min(text.length, to + 45)).toLowerCase();
        for (const t of phraseTokens) if (ctx.includes(t)) score += 3;
      }
      // Compute box across the first run containing the match.
      for (let i = 0; i < items.length; i++) {
        const run = items[i];
        const a = Math.max(from, starts[i]) - starts[i];
        const b = Math.min(to, starts[i] + run.str.length) - starts[i];
        if (b <= a) continue;
        const perChar = run.width / Math.max(1, run.str.length);
        const box: SyncBox = {
          page: pageNumber,
          x: run.x + a * perChar,
          y: run.top - 1,
          width: Math.max(4, (b - a) * perChar),
          height: run.size + 2,
        };
        if (!best || score > best.score) best = { box, score };
        break;
      }
    }
    return best?.box ?? null;
  }

  /**
   * Show bidirectional SyncTeX correspondence boxes (and optional exact word
   * focus box) in percent of the page so zoom/resize keeps them aligned.
   */
  showSync(page: number, y: number, boxes: SyncBox[], focusBox: SyncBox | null = null, scroll = true): void {
    const p = this.pages[page - 1];
    if (!p) return;
    this.syncBoxes = boxes.length ? boxes : [{ page, x: 0, y: Math.max(0, y - 12), width: p.width, height: 16 }];
    this.syncWord = focusBox;
    this.drawSync();
    if (scroll) {
      const anchor = focusBox ?? this.syncBoxes.find((b) => b.page === page) ?? this.syncBoxes[0];
      const ap = this.pages[anchor.page - 1] ?? p;
      const top = ap.el.offsetTop + anchor.y * this.scale;
      const left = ap.el.offsetLeft + anchor.x * this.scale;
      const scrollOpts: ScrollToOptions = { top: Math.max(0, top - this.scroll.clientHeight / 3), behavior: 'smooth' };
      if (this.scroll.scrollWidth > this.scroll.clientWidth + 4) {
        scrollOpts.left = Math.max(0, left - this.scroll.clientWidth / 4);
      }
      this.scroll.scrollTo(scrollOpts);
    }
  }

  clearSync(): void {
    this.syncBoxes = [];
    this.syncWord = null;
    for (const el of this.pagesEl.querySelectorAll('.pdf-sync-box, .pdf-sync-word, .pdf-marker')) el.remove();
  }

  private drawSync(): void {
    for (const el of this.pagesEl.querySelectorAll('.pdf-sync-box, .pdf-sync-word, .pdf-marker')) el.remove();
    this.syncBoxes.forEach((b, idx) => {
      const p = this.pages[b.page - 1];
      if (!p) return;
      p.el.append(h('div', {
        class: idx === 0 ? 'pdf-sync-box pdf-marker' : 'pdf-sync-box',
        style: `left:${(b.x / p.width) * 100}%;top:${(b.y / p.height) * 100}%;width:${(b.width / p.width) * 100}%;height:${(b.height / p.height) * 100}%`,
      }));
    });
    if (this.syncWord) {
      const w = this.syncWord;
      const p = this.pages[w.page - 1];
      if (p) {
        p.el.append(h('div', {
          class: 'pdf-sync-word',
          style: `left:${(w.x / p.width) * 100}%;top:${(w.y / p.height) * 100}%;width:${(w.width / p.width) * 100}%;height:${(w.height / p.height) * 100}%`,
        }));
      }
    }
  }

  /** Point in PDF coordinates for the current text selection, or the center of the visible viewport. */
  selectionOrViewportPoint(): { page: number; x: number; y: number } | null {
    if (!this.pages.length) return null;
    const sel = getSelection();
    if (sel && !sel.isCollapsed && sel.anchorNode && this.pagesEl.contains(sel.anchorNode)) {
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      const pageEl = (sel.anchorNode.nodeType === 1 ? sel.anchorNode as Element : sel.anchorNode.parentElement)?.closest('.pdf-page') as HTMLElement | null;
      if (pageEl && rect.width + rect.height > 0) {
        const idx = Number(pageEl.dataset.index);
        const pr = pageEl.getBoundingClientRect();
        return {
          page: idx + 1,
          x: (rect.left + rect.width / 2 - pr.left) / this.scale,
          y: (rect.top + rect.height / 2 - pr.top) / this.scale,
        };
      }
    }
    const midY = this.scroll.scrollTop + this.scroll.clientHeight / 3;
    const idx = Math.max(0, this.pages.findIndex((p) => p.el.offsetTop + p.el.offsetHeight >= midY));
    const p = this.pages[idx] ?? this.pages[0];
    return {
      page: idx + 1,
      x: p.width / 3,
      y: Math.max(20, Math.min(p.height - 20, (midY - p.el.offsetTop) / this.scale)),
    };
  }

  /** Scroll to a SyncTeX position (PDF points from the page's top-left). */
  reveal(page: number, y: number, boxes: SyncBox[] = []): void {
    this.showSync(page, y, boxes, null, true);
  }
}

export class Viewer {
  readonly root = h('div', { class: 'pane viewer-pane' });
  private readonly tabs = h('div', { class: 'viewer-tabs' });
  private readonly body = h('div', { class: 'viewer-body' });
  private readonly pdf = new PdfView();
  private readonly logView = h('div', { class: 'log-view' });
  private readonly fileView = h('div');
  private readonly empty = h('div', { class: 'viewer-empty' });
  private tab: Tab = 'pdf';
  private file: { path: string; hash: string } | null = null;
  private compile: CompileSummary | null = null;
  private output = '';
  private log = '';
  private showRaw = false;
  private readonly opts: ViewerOptions;
  private lastPdfRev = -1;
  /** This browser asked for a compile (by its user's name), for the timings log. */
  private clicked: { name: string; at: number } | null = null;

  /** Called when this user starts a compile, so its wait can be timed from the click. */
  noteCompileClicked(name: string): void {
    this.clicked = { name, at: performance.now() };
  }
  /** The newest PDF downloaded, so the next compile only needs to send what changed. */
  private have: PdfBytes | null = null;
  private commentsPanel: HTMLElement | null = null;
  private commentCount = 0;
  private chatPanel: HTMLElement | null = null;
  private chatUnread = 0;
  private chatMentioned = false;
  /** The PDF being downloaded, and how far along it is. */
  private pdfLoad: { loaded: number; total: number } | null = null;
  /** The newest PDF could not be loaded, and no older one is showing. */
  private pdfFailed = false;

  constructor(opts: ViewerOptions) {
    this.opts = opts;
    this.root.append(this.tabs, this.body);
    this.pdf.onZoom = () => this.renderTabs();
    this.pdf.onDoubleClick = (page, x, y, clientX, clientY) => {
      const figure = this.opts.onFigureDoubleClick ? this.pdf.figureAt(page, x, y) : null;
      if (figure) this.opts.onFigureDoubleClick!({ page, ...figure, clientX, clientY });
      else void this.syncToSource(page, x, y);
    };
    this.pdf.onPinClick = (id, rect) => this.opts.onPinClick(id, rect);
    this.pdf.onPageDrawn = (page, ms, ops) => {
      if (ms < SLOW_PAGE_MS && ops < HEAVY_PAGE_OPS) return;
      this.slowPages = [...this.slowPages.filter((s) => s.page !== page), { page, ms, ops }].sort((a, b) => a.page - b.page);
      this.opts.onSlowPages?.(this.slowPages);
    };
    this.render();
  }

  private slowPages: SlowPage[] = [];

  setCompile(summary: CompileSummary, output?: string, log?: string): void {
    this.compile = summary;
    if (output !== undefined) this.output = output;
    if (log !== undefined) this.log = log;
    if (summary.state === 'done' && summary.hasPdf && summary.rev !== this.lastPdfRev
      // latexmk found nothing to do: the PDF showing is the new one.
      && !(summary.pdfHash && summary.pdfHash === this.have?.hash && this.pdf.loaded)) {
      this.lastPdfRev = summary.rev;
      const load = { loaded: 0, total: summary.pdfBytes ?? 0 };
      this.pdfLoad = load;
      this.pdfFailed = false;
      if (this.slowPages.length) {
        this.slowPages = [];
        this.opts.onSlowPages?.([]);
      }
      // Over a slow link the download is most of the wait: say how far it is.
      const onProgress = (loaded: number, total: number) => {
        const shown = formatMegabytes(load.loaded);
        load.loaded = loaded;
        if (total) load.total = total;
        if (this.pdfLoad === load && formatMegabytes(loaded) !== shown) this.render();
      };
      const url = `/pdf/${encodeURIComponent(this.opts.project())}/output.pdf?rev=${summary.rev}`;
      // For the timings log: who started this, and when this browser heard it was done.
      const doneAt = performance.now();
      const click = this.clicked && this.clicked.name === summary.by && doneAt - this.clicked.at < 5 * 60_000 ? this.clicked : null;
      if (click) this.clicked = null;
      const timing: Record<string, unknown> = {
        rev: summary.rev, trigger: click ? 'my-compile' : !this.have ? 'open' : summary.by === 'auto' ? 'auto-compile' : 'other-compile',
        compileMs: summary.finishedAt - summary.startedAt, visibility: document.visibilityState, ...connectionInfo(),
        ...(click ? { clickToDoneMs: doneAt - click.at } : {}),
      };
      void fetchPdf(url, this.have, onProgress, timing)
        .then((got) => {
          if (!got || this.pdfLoad !== load) return false;
          if (got.hash) this.have = got;
          // PDF.js takes the bytes over; keep ours for the next delta.
          return this.pdf.load(got.bytes.slice());
        })
        .catch(() => false)
        .then((shown) => {
          if (this.pdfLoad !== load) return;
          this.pdfLoad = null;
          this.pdfFailed = !shown && !this.pdf.loaded;
          this.render();
          if (shown && this.findOpen && this.findQuery) void this.runFind(true);
          this.opts.onPdfLoaded();
          if (shown) {
            const now = performance.now();
            Object.assign(timing, this.pdf.lastLoad, { doneToShownMs: now - doneAt }, click ? { clickToShownMs: now - click.at } : {});
            void fetch(withName(`/api/timing?project=${encodeURIComponent(this.opts.project())}`), { method: 'POST', body: JSON.stringify(timing), keepalive: true }).catch(() => {});
          }
        });
    }
    this.render();
  }

  private pinsNow: PdfPin[] = [];

  setPins(pins: PdfPin[]): void {
    this.pinsNow = pins;
    this.pdf.setPins(pins);
  }

  /** Where each thread's pin is, for the annotated PDF download. */
  pinPositions(): Record<string, { page: number; x: number; y: number; width: number; height: number }> {
    return Object.fromEntries(this.pinsNow.map((p) => [p.id, { page: p.page, x: p.x, y: p.y, width: p.width, height: p.height }]));
  }

  locate(page: number, top: number, bottom: number, quote: string, fallbackX?: number): Promise<TextSpot | null> {
    return this.pdf.locate(page, top, bottom, quote, fallbackX);
  }

  get pdfLoaded(): boolean {
    return this.pdf.loaded;
  }

  setCommentsPanel(panel: HTMLElement, openCount: number): void {
    this.commentsPanel = panel;
    if (openCount !== this.commentCount) {
      this.commentCount = openCount;
      this.renderTabs();
    }
  }

  setChatPanel(panel: HTMLElement, unread: number, mentioned: boolean): void {
    this.chatPanel = panel;
    if (unread !== this.chatUnread || mentioned !== this.chatMentioned) {
      this.chatUnread = unread;
      this.chatMentioned = mentioned;
      this.renderTabs();
    }
  }

  get activeTab(): Tab {
    return this.tab;
  }

  showFile(path: string, hash: string): void {
    this.file = { path, hash };
    this.tab = 'file';
    this.render();
  }

  closeFile(): void {
    this.file = null;
    if (this.tab === 'file') this.tab = 'pdf';
    this.render();
  }

  showTab(tab: Tab): void {
    const changed = tab !== this.tab;
    this.tab = tab;
    this.render();
    if (changed) this.opts.onTabChange?.(tab);
  }

  get viewingFile(): string | null {
    return this.tab === 'file' ? this.file?.path ?? null : null;
  }

  private syncToken = 0;

  async revealInPdf(page: number, y: number, opts?: { boxes?: SyncBox[]; word?: string; phrase?: string }): Promise<void> {
    const token = ++this.syncToken;
    this.showTab('pdf');
    const boxes = opts?.boxes ?? [];
    this.pdf.showSync(page, y, boxes, null, true);
    if (opts?.word && boxes.length) {
      const focus = await this.pdf.locateWordInBoxes(page, boxes, opts.word, opts.phrase);
      if (token === this.syncToken && focus) {
        this.pdf.showSync(page, y, boxes, focus, true);
      }
    }
  }

  clearSync(): void {
    this.syncToken++;
    this.pdf.clearSync();
  }

  /** The source line (and corresponding PDF boxes) SyncTeX gives for a point in the compiled PDF. */
  async sourceAt(page: number, x: number, y: number): Promise<{ file: string; line: number; column?: number; boxes: SyncBox[] } | null> {
    const r = await fetch(withName(`/api/synctex/edit?project=${encodeURIComponent(this.opts.project())}&page=${page}&x=${x}&y=${y}`));
    const data = await r.json() as { file: string | null; line?: number; column?: number; boxes?: SyncBox[] };
    return data.file && data.line ? { file: data.file, line: data.line, column: data.column, boxes: data.boxes ?? [] } : null;
  }

  async syncToSource(page: number, x: number, y: number): Promise<boolean> {
    const token = ++this.syncToken;
    // Capture clicked word & context from the PDF text layer before awaiting network.
    const textInfo = await this.pdf.textAtPoint(page, x, y);
    const at = await this.sourceAt(page, x, y);
    if (token !== this.syncToken || !at) return false;
    this.pdf.showSync(page, y, at.boxes, textInfo?.box ?? null, false);
    this.opts.onJumpToSource(at.file, at.line, textInfo ? { word: textInfo.word, contextWords: textInfo.contextWords } : undefined);
    return true;
  }

  async syncFromPdf(): Promise<boolean> {
    const pt = this.pdf.selectionOrViewportPoint();
    if (!pt) return false;
    return this.syncToSource(pt.page, pt.x, pt.y);
  }

  private renderTabs(): void {
    const c = this.compile;
    const errors = c?.issues.filter((i) => i.level === 'error').length ?? 0;
    const warnings = c?.issues.filter((i) => i.level === 'warning').length ?? 0;
    const tab = (id: Tab, ...content: Array<Node | string | null>) => {
      const b = h('button', { class: `tab${this.tab === id ? ' active' : ''}` }, ...content);
      b.addEventListener('click', () => this.showTab(id));
      return b;
    };
    const items: Node[] = [
      tab('pdf', 'PDF'),
      tab('log', 'Log',
        errors ? h('span', { class: 'count err' }, String(errors)) : null,
        !errors && warnings ? h('span', { class: 'count warn' }, String(warnings)) : null),
      tab('comments', 'Comments', this.commentCount ? h('span', { class: 'count' }, String(this.commentCount)) : null),
      tab('chat', 'Chat', this.chatUnread ? h('span', { class: `count${this.chatMentioned ? ' mention' : ''}`, title: this.chatMentioned ? 'Unread, and you were mentioned' : 'Unread messages' }, String(this.chatUnread)) : null),
    ];
    if (this.file) {
      const close = h('span', { class: 'close', title: 'Close' }, '×');
      close.addEventListener('click', (e) => { e.stopPropagation(); this.opts.onCloseFile(); this.closeFile(); });
      items.push(tab('file', h('span', { class: 'fname' }, this.file.path.split('/').pop()!), close));
    }
    const tools = h('div', { class: 'tools' });
    // A large PDF takes a moment to arrive; until then the old one stays up.
    // (With no PDF up yet, the PDF tab itself says so.)
    if (this.pdfLoad && (this.pdf.loaded || this.tab !== 'pdf')) {
      tools.append(h('span', { class: 'loading', title: 'The new PDF is being downloaded and rendered' }, `loading new PDF… ${this.loadProgress()}`.trim()));
    }
    if (this.tab === 'pdf' && this.pdf.loaded) {
      tools.append(
        h('button', { class: `ghost icon${this.findOpen ? ' on' : ''}`, title: `Search the PDF (${MOD}+F)`, onclick: () => (this.findOpen ? this.closeFind() : this.openFind()) }, '⌕'),
        h('button', { class: 'ghost icon', title: 'Show editor line in PDF (Ctrl+Alt+→, or double-click in editor)', onclick: () => this.opts.onSyncFromCursor() }, '⇢'),
        h('button', { class: 'ghost icon', title: 'Show PDF location in editor (Ctrl+Alt+←, or double-click in PDF)', onclick: () => void this.syncFromPdf() }, '⇠'),
        h('button', { class: 'ghost icon', title: 'Zoom out', onclick: () => this.pdf.zoom(1 / 1.15) }, '−'),
        h('span', { class: 'zoom' }, this.pdf.fitWidth ? 'fit' : `${Math.round(this.pdf.scale * 100)}%`),
        h('button', { class: 'ghost icon', title: 'Zoom in', onclick: () => this.pdf.zoom(1.15) }, '+'),
        h('button', { class: `ghost icon${this.pdf.fitWidth ? ' on' : ''}`, title: 'Fit width', onclick: () => this.pdf.fit() }, '↔'),
      );
    }
    if (this.tab === 'log') {
      tools.append(h('button', { class: `ghost icon${this.showRaw ? ' on' : ''}`, onclick: () => { this.showRaw = !this.showRaw; this.render(); } }, 'raw log'));
    }
    this.tabs.replaceChildren(...items, tools);
  }

  render(): void {
    this.renderTabs();
    const content: Node[] = [];
    if (this.tab === 'pdf') {
      if (this.pdf.loaded) {
        content.push(this.pdf.scroll);
        if (this.findOpen) content.push(this.findBar);
      } else {
        this.empty.replaceChildren(this.emptyMessage());
        content.push(this.empty);
      }
    } else if (this.tab === 'log') {
      this.renderLog();
      content.push(this.logView);
    } else if (this.tab === 'comments' && this.commentsPanel) {
      content.push(this.commentsPanel);
    } else if (this.tab === 'chat' && this.chatPanel) {
      content.push(this.chatPanel);
    } else if (this.file) {
      this.renderFile();
      content.push(this.fileView);
    }
    // Keep the PDF element alive (and scrolled) while other tabs show.
    for (const child of [...this.body.children]) if (!content.includes(child)) child.remove();
    for (const node of content) if (node.parentNode !== this.body) this.body.append(node);
  }

  // ------------------------------------------------------------ search

  private findOpen = false;
  private readonly findInput = h('input', { type: 'search', placeholder: 'Search the PDF', spellcheck: 'false' }) as HTMLInputElement;
  private readonly findCount = h('span', { class: 'count' });
  private readonly findBar = h('div', { class: 'pdf-find' },
    this.findInput, this.findCount,
    h('button', { class: 'ghost icon', title: 'Previous (Shift+Enter)', onclick: () => this.stepFind(-1) }, '↑'),
    h('button', { class: 'ghost icon', title: 'Next (Enter)', onclick: () => this.stepFind(1) }, '↓'),
    h('button', { class: 'ghost icon', title: 'Close (Esc)', onclick: () => this.closeFind() }, '×'));
  private findMatches: PdfMatch[] = [];
  private findCurrent = -1;
  private findQuery = '';
  private findTimer: number | undefined;
  private findRun = 0;
  private findBound = false;

  /** Ctrl+F over the PDF: the search bar, filled with the PDF's selected text if any. */
  openFind(): void {
    if (!this.findBound) {
      this.findBound = true;
      this.findInput.addEventListener('input', () => {
        clearTimeout(this.findTimer);
        this.findTimer = window.setTimeout(() => void this.runFind(), 120);
      });
      this.findInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); if (this.findInput.value.trim() !== this.findQuery) void this.runFind(); else this.stepFind(e.shiftKey ? -1 : 1); }
        else if (e.key === 'Escape') { e.preventDefault(); this.closeFind(); }
        else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); this.findInput.select(); }
        e.stopPropagation();
      });
    }
    const selected = this.pdf.selectedText();
    if (this.tab !== 'pdf') this.showTab('pdf');
    this.findOpen = true;
    this.render();
    if (selected && selected.length < 200) this.findInput.value = selected;
    this.findInput.focus();
    this.findInput.select();
    if (this.findInput.value.trim() && this.findInput.value.trim() !== this.findQuery) void this.runFind();
  }

  closeFind(): void {
    this.findOpen = false;
    this.findQuery = '';
    this.findMatches = [];
    this.pdf.showMatches([], -1);
    this.render();
  }

  private async runFind(keep = false): Promise<void> {
    const run = ++this.findRun;
    const query = this.findInput.value.trim();
    const matches = query ? await this.pdf.find(query) : [];
    if (run !== this.findRun || !this.findOpen) return;
    const before = this.findCurrent;
    this.findQuery = query;
    this.findMatches = matches;
    // A new search starts at the first hit from the page in view; a new PDF keeps the place.
    const inView = this.pdf.pageInView();
    this.findCurrent = !matches.length ? -1 : keep ? Math.min(Math.max(0, before), matches.length - 1)
      : Math.max(0, matches.findIndex((m) => m.page >= inView));
    this.pdf.showMatches(matches, this.findCurrent);
    this.renderFindCount();
  }

  private stepFind(by: number): void {
    if (!this.findMatches.length) return;
    this.findCurrent = (this.findCurrent + by + this.findMatches.length) % this.findMatches.length;
    this.pdf.showMatches(this.findMatches, this.findCurrent);
    this.renderFindCount();
  }

  private renderFindCount(): void {
    this.findCount.textContent = !this.findQuery ? '' : this.findMatches.length ? `${this.findCurrent + 1} of ${this.findMatches.length}` : 'not found';
    this.findCount.classList.toggle('none', Boolean(this.findQuery) && !this.findMatches.length);
  }

  /** "3.1 of 8.6 MB" while the PDF downloads. */
  private loadProgress(): string {
    const l = this.pdfLoad;
    if (!l || !l.loaded) return '';
    return l.total ? `${formatMegabytes(l.loaded)} of ${formatMegabytes(l.total)}` : formatMegabytes(l.loaded);
  }

  private emptyMessage(): HTMLElement {
    const c = this.compile;
    if (this.pdfLoad) {
      return h('div', {},
        h('div', { class: 'big' }, 'Loading the PDF…'),
        h('div', {}, this.loadProgress() || 'Starting the download.'));
    }
    if (this.pdfFailed) {
      const retry = h('button', { class: 'ghost' }, 'Try again');
      retry.addEventListener('click', () => { this.lastPdfRev = -1; if (this.compile) this.setCompile(this.compile); });
      return h('div', {},
        h('div', { class: 'big' }, 'The PDF could not be loaded'),
        h('div', {}, 'The connection may have dropped.'), retry);
    }
    if (c?.state === 'running') return h('div', {}, h('div', { class: 'big' }, 'Compiling…'));
    return h('div', {},
      h('div', { class: 'big' }, 'No PDF yet'),
      h('div', {}, c && c.rev > 0 ? 'The last compile produced no PDF — see the Log tab.' : 'Press Recompile (Ctrl+S).'));
  }

  private renderLog(): void {
    const c = this.compile;
    this.logView.replaceChildren();
    if (!c || c.rev === 0) {
      this.logView.append(h('div', { class: 'log-summary' }, 'Not compiled yet.'));
      return;
    }
    const errors = c.issues.filter((i) => i.level === 'error');
    const summary = c.state === 'running'
      ? h('div', { class: 'log-summary' }, 'Compiling…')
      : h('div', { class: `log-summary ${c.ok ? 'ok' : 'bad'}` },
        c.ok ? `Compiled ${c.mainFile} in ${((c.finishedAt - c.startedAt) / 1000).toFixed(1)} s` : `${errors.length || 'Compile'} error${errors.length === 1 ? '' : 's'} in ${c.mainFile}`,
        h('span', { class: 'muted' }, ` · ${c.by} · ${new Date(c.finishedAt).toLocaleTimeString()}`));
    this.logView.append(summary);
    if (!this.showRaw) {
      const order: Record<CompileIssue['level'], number> = { error: 0, warning: 1, badbox: 2 };
      for (const issue of [...c.issues].sort((a, b) => order[a.level] - order[b.level])) {
        const row = h('div', { class: `issue ${issue.level}` },
          h('span', { class: 'lvl' }, issue.level === 'badbox' ? 'box' : issue.level),
          h('div', {},
            h('div', { class: 'msg' }, issue.message),
            issue.file ? h('div', { class: 'where' }, `${issue.file}${issue.line ? `:${issue.line}` : ''}`) : null));
        if (issue.file && issue.line) row.addEventListener('click', () => this.opts.onJumpToSource(issue.file, issue.line!));
        this.logView.append(row);
      }
      if (!c.issues.length) this.logView.append(h('div', { class: 'log-summary muted' }, 'No errors or warnings.'));
      return;
    }
    this.logView.append(
      h('div', { class: 'log-section' }, 'latexmk output'),
      h('pre', { class: 'log-raw' }, this.output || '(empty)'),
      h('div', { class: 'log-section' }, 'TeX log'),
      h('pre', { class: 'log-raw' }, this.log || '(no log)'));
  }

  private renderFile(): void {
    const { path, hash } = this.file!;
    const url = withName(`/raw/${encodeURIComponent(this.opts.project())}/${path.split('/').map(encodeURIComponent).join('/')}?v=${hash}`);
    const ext = extensionOf(path);
    const key = `${path}|${hash}`;
    if (this.fileView.dataset.key === key) return;
    this.fileView.dataset.key = key;
    if (IMAGE_EXTENSIONS.has(ext)) {
      const img = h('img', { src: url, alt: path });
      const wrap = h('div', { class: 'image-view' }, img);
      img.addEventListener('click', () => wrap.classList.toggle('actual'));
      this.fileView.replaceChildren(wrap);
    } else if (ext === 'pdf') {
      const view = new PdfView();
      this.fileView.replaceChildren(view.scroll);
      void view.load(url);
    } else {
      this.fileView.replaceChildren(h('div', { class: 'file-info' }, h('div', {},
        h('div', { class: 'big' }, path),
        h('p', {}, 'No preview for this kind of file.'),
        h('a', { href: `${url}&download=1` }, h('button', {}, 'Download')))));
    }
  }
}

interface PdfBytes { hash: string; bytes: Uint8Array }

/**
 * The compiled PDF at `url`. Holding an earlier PDF, ask for only what
 * changed since: after a text edit that is ~100 KB of a 10 MB paper, the
 * rest (the figures) being the same bytes as before. A delta that does not
 * rebuild the PDF the server named falls back to the whole file. Null when
 * the download failed.
 */
async function fetchPdf(url: string, have: PdfBytes | null, onProgress: (loaded: number, total: number) => void, timing: Record<string, unknown> = {}): Promise<PdfBytes | null> {
  const started = performance.now();
  const response = await fetch(withName(`${url}&base=${have?.hash ?? ''}`));
  timing.ttfbMs = performance.now() - started;
  if (!response.ok) return null;
  const hash = response.headers.get(PDF_HASH_HEADER) ?? '';
  const body = await readAll(response, onProgress);
  const isDelta = response.headers.get('content-type') === PDF_DELTA_TYPE;
  Object.assign(timing, { fetchMs: performance.now() - started, bytes: body.length, mode: isDelta ? 'delta' : 'full' });
  if (!isDelta) return { hash, bytes: body };
  try {
    if (!have) throw new Error('a delta without a base');
    const bytes = applyDelta(have.bytes, body);
    const digest = await sha256(bytes);
    if (digest !== null && digest !== hash) throw new Error('the delta did not rebuild the PDF');
    return { hash, bytes };
  } catch {
    timing.fellBack = true;
    return have ? fetchPdf(url, null, onProgress, timing) : null;
  }
}

/** What the browser knows of its connection (Chrome and Edge; Safari and Firefox say nothing). */
function connectionInfo(): Record<string, unknown> {
  const c = (navigator as Navigator & { connection?: { effectiveType?: string; downlink?: number; rtt?: number } }).connection;
  return c ? { effectiveType: c.effectiveType, downlinkMbps: c.downlink, rttMs: c.rtt } : {};
}

async function readAll(response: Response, onProgress: (loaded: number, total: number) => void): Promise<Uint8Array> {
  const total = Number(response.headers.get('content-length')) || 0;
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(await response.arrayBuffer());
  const parts: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.length;
    onProgress(loaded, total);
  }
  const bytes = new Uint8Array(loaded);
  let at = 0;
  for (const p of parts) { bytes.set(p, at); at += p.length; }
  return bytes;
}

/** Hex SHA-256, or null where the page has no WebCrypto (plain http on a LAN): the delta's own length checks have to do. */
async function sha256(bytes: Uint8Array): Promise<string | null> {
  if (!crypto.subtle) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}
