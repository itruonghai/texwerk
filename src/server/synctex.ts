import { realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { synctex } from './compile.ts';

/**
 * Bidirectional SyncTeX helpers:
 * - `syncView`: source (file, line, optional column) -> PDF page + column-scoped boxes
 * - `syncEdit`: PDF (page, x, y) -> source (file, line, column) + corresponding PDF boxes
 */

export interface SyncBox {
  page: number;
  /** PDF points from the page's top-left (PDF.js viewport scale=1 coordinates). */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SyncViewResult {
  page: number;
  x: number;
  y: number;
  boxes: SyncBox[];
}

export interface SyncEditResult {
  file: string;
  line: number;
  column: number;
  boxes: SyncBox[];
}

interface RawRecord {
  page: number;
  x: number;
  y: number;
  h: number;
  v: number;
  W: number;
  H: number;
}

/** Parse raw `synctex view` stdout into `Output:` records. */
export function parseSyncViewOutput(out: string): SyncViewResult | null {
  const raw: RawRecord[] = [];
  for (const chunk of out.split(/^Output:/m).slice(1)) {
    const num = (key: string) => {
      const m = new RegExp(`^${key}:(-?[\\d.]+)`, 'm').exec(chunk);
      return m ? Number(m[1]) : NaN;
    };
    const page = num('Page');
    if (!Number.isFinite(page) || page < 1) continue;
    const x = num('x');
    const y = num('y');
    const h = num('h');
    const v = num('v');
    const W = num('W');
    const H = num('H');
    if (!Number.isFinite(x) && !Number.isFinite(h)) continue;
    raw.push({
      page,
      x: Number.isFinite(x) ? x : h,
      y: Number.isFinite(y) ? y : v,
      h: Number.isFinite(h) ? h : x,
      v: Number.isFinite(v) ? v : y,
      W: Number.isFinite(W) ? W : 0,
      H: Number.isFinite(H) ? H : 0,
    });
  }
  if (!raw.length) return null;

  // Detect column/page vboxes: in two-column TeX layouts, SyncTeX sometimes
  // reports the entire enclosing column vbox (huge H, identical v/H across
  // multiple visual lines) while `y` still gives each visual line's baseline.
  const vboxKeys = new Map<string, Set<number>>();
  for (const r of raw) {
    if (r.H > 36) {
      const key = `${r.page}:${Math.round(r.h)}:${Math.round(r.v)}:${Math.round(r.H)}`;
      const ys = vboxKeys.get(key) ?? new Set<number>();
      ys.add(Math.round(r.y));
      vboxKeys.set(key, ys);
    }
  }

  // Estimate line height from consecutive y positions on the same page/column.
  const lineSpacingFor = (page: number, h: number): number => {
    const ys = [...new Set(raw.filter((r) => r.page === page && Math.abs(r.h - h) < 8).map((r) => r.y))].sort((a, b) => a - b);
    let best = 12;
    for (let i = 1; i < ys.length; i++) {
      const d = ys[i] - ys[i - 1];
      if (d >= 8 && d <= 22 && (best === 12 || d < best)) best = d;
    }
    return best;
  };

  const boxes: SyncBox[] = [];
  for (const r of raw) {
    const key = `${r.page}:${Math.round(r.h)}:${Math.round(r.v)}:${Math.round(r.H)}`;
    const isColumnVbox = r.H > 220 || (r.H > 36 && (vboxKeys.get(key)?.size ?? 0) > 1);
    let box: SyncBox;
    if (!isColumnVbox && r.H > 0 && r.W > 0) {
      // Normal line hbox (or equation/figure box): v is baseline/bottom, H is height above it.
      const padY = r.H < 30 ? 1.5 : 1;
      const top = Math.max(0, r.v - r.H - padY);
      box = { page: r.page, x: Math.max(0, r.h), y: top, width: r.W, height: r.H + padY * 2 };
    } else {
      // Fall back to the line's baseline `y` while keeping the column's `[h, h + W]`.
      const lh = lineSpacingFor(r.page, r.h);
      const width = r.W > 0 ? r.W : 200;
      const x = r.W > 0 ? Math.max(0, r.h) : Math.max(0, r.x - 10);
      box = { page: r.page, x, y: Math.max(0, r.y - lh * 0.8), width, height: lh * 1.1 };
    }
    boxes.push(box);
  }

  const merged = mergeSyncBoxes(boxes);
  const first = raw[0];
  return {
    page: first.page,
    x: first.x,
    y: first.y,
    boxes: merged,
  };
}

/** Deduplicate and merge boxes that sit on the same visual line. */
function mergeSyncBoxes(boxes: SyncBox[]): SyncBox[] {
  const sorted = [...boxes].sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x);
  const out: SyncBox[] = [];
  for (const b of sorted) {
    const prev = out[out.length - 1];
    if (prev && prev.page === b.page) {
      // Nearly identical box?
      if (Math.abs(prev.x - b.x) < 1.5 && Math.abs(prev.y - b.y) < 1.5
        && Math.abs(prev.width - b.width) < 2 && Math.abs(prev.height - b.height) < 2) {
        continue;
      }
      // Same visual line (strong vertical overlap & horizontally touching/overlapping)?
      const overlapY = Math.min(prev.y + prev.height, b.y + b.height) - Math.max(prev.y, b.y);
      const minH = Math.min(prev.height, b.height);
      const gapX = Math.max(b.x - (prev.x + prev.width), prev.x - (b.x + b.width));
      if (minH > 0 && overlapY >= minH * 0.6 && gapX <= 6) {
        const x0 = Math.min(prev.x, b.x);
        const y0 = Math.min(prev.y, b.y);
        const x1 = Math.max(prev.x + prev.width, b.x + b.width);
        const y1 = Math.max(prev.y + prev.height, b.y + b.height);
        prev.x = x0;
        prev.y = y0;
        prev.width = x1 - x0;
        prev.height = y1 - y0;
        continue;
      }
    }
    out.push({ ...b });
  }
  return out;
}

/** Parse raw `synctex edit` stdout into `{ input, line, column }`. */
export function parseSyncEditOutput(out: string): { input: string; line: number; column: number } | null {
  const input = /^Input:(.*)$/m.exec(out)?.[1]?.trim();
  const line = Number(/^Line:(\d+)/m.exec(out)?.[1] ?? 0);
  const colMatch = /^Column:(-?\d+)/m.exec(out)?.[1];
  const column = colMatch !== undefined ? Number(colMatch) : -1;
  if (!input || !line) return null;
  return { input, line, column };
}

function realDir(projectDir: string): string {
  try { return realpathSync(projectDir); } catch { return projectDir; }
}

/** Source (file, line, optional column) -> PDF page + boxes. */
export async function syncView(
  projectDir: string,
  pdfPath: string,
  file: string,
  line: number,
  column = 0,
): Promise<SyncViewResult | null> {
  if (!pdfPath || !Number.isFinite(line) || line < 1) return null;
  const baseDir = realDir(projectDir);
  const col = Number.isFinite(column) && column > 0 ? Math.floor(column) : 0;

  const tryView = async (c: number, inputPath: string) => {
    const out = await synctex(baseDir, ['view', '-i', `${line}:${c}:${inputPath}`, '-o', pdfPath]);
    return parseSyncViewOutput(out);
  };

  const absInput = join(baseDir, file);
  let result = await tryView(col, absInput);
  if (!result && col > 0) result = await tryView(0, absInput);
  if (!result) result = await tryView(0, `./${file}`);
  return result;
}

/** PDF (page, x, y) -> source (file, line, column) + corresponding PDF boxes. */
export async function syncEdit(
  projectDir: string,
  pdfPath: string,
  page: number,
  x: number,
  y: number,
): Promise<SyncEditResult | null> {
  if (!pdfPath || !Number.isFinite(page) || page < 1 || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  const baseDir = realDir(projectDir);
  const out = await synctex(baseDir, ['edit', '-o', `${page}:${x}:${y}:${pdfPath}`]);
  const parsed = parseSyncEditOutput(out);
  if (!parsed) return null;

  const resolvedInput = resolve(baseDir, parsed.input);
  let rel = relative(baseDir, resolvedInput).replace(/\\/g, '/');
  if (rel.startsWith('..')) {
    rel = relative(projectDir, resolve(projectDir, parsed.input)).replace(/\\/g, '/');
  }
  if (rel.startsWith('..') || !rel) return null;
  const file = rel.replace(/^\.\//, '');

  // Also return the PDF boxes for that source line so both sides highlight together.
  const view = await syncView(baseDir, pdfPath, file, parsed.line);
  return {
    file,
    line: parsed.line,
    column: parsed.column,
    boxes: view?.boxes ?? [],
  };
}
