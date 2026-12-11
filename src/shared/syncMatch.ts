/**
 * Word-level alignment helpers between LaTeX source lines and printed PDF text.
 *
 * SyncTeX maps to a whole source line (which in LaTeX is often an entire
 * paragraph). When a user double-clicks a word on either side, these helpers
 * pinpoint that exact word inside the corresponding line or SyncTeX box.
 */

const WORD_RE = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;

/** Normalize a token for loose comparison (case-insensitive, smart quotes/hyphens unified). */
function norm(s: string): string {
  return s.toLowerCase().replace(/[’‘]/g, "'").replace(/[\u00ad‐‑–—]/g, '-');
}

/** Strip LaTeX commands and markup from a snippet to obtain plain words for PDF lookup. */
export function latexSnippetWords(snippet: string): string[] {
  return snippet
    .replace(/(^|[^\\])%.*$/gm, '$1')
    .replace(/\\(?:cite|ref|eqref|autoref|cref|label|includegraphics|input|include)\*?(?:\[[^\]]*\])?\{[^}]*\}/g, ' ')
    .replace(/\$[^$]*\$/g, ' ')
    .replace(/\\[a-zA-Z@]+\*?/g, ' ')
    .replace(/[{}\[\]~\\^_&#]/g, ' ')
    .match(WORD_RE) ?? [];
}

/**
 * Extract the clicked word and a small surrounding phrase from a LaTeX line at
 * `col` (0-based character offset inside `lineText`).
 */
export function extractLatexContext(lineText: string, col: number): { word: string; phrase: string } {
  const safeCol = Math.max(0, Math.min(col, lineText.length));
  // Ignore comment portion after unescaped %.
  const commentAt = lineText.search(/(^|[^\\])%/);
  const code = commentAt >= 0 ? lineText.slice(0, commentAt + (lineText[commentAt] === '%' ? 0 : 1)) : lineText;
  if (safeCol > code.length) return { word: '', phrase: '' };

  let word = '';
  for (const m of code.matchAll(WORD_RE)) {
    const start = m.index!;
    const end = start + m[0].length;
    if (safeCol >= start && safeCol <= end) {
      // Skip TeX command names like \section or \textbf.
      if (start > 0 && code[start - 1] === '\\') break;
      word = m[0];
      break;
    }
  }

  // Grab a ~80-char window centered on the click and clean LaTeX commands out.
  const winStart = Math.max(0, safeCol - 45);
  const winEnd = Math.min(code.length, safeCol + 45);
  const rawWin = code.slice(winStart, winEnd);
  const words = latexSnippetWords(rawWin);
  // Keep up to 5 words centered around `word` if found.
  if (word && words.length) {
    const nw = norm(word);
    const idx = words.findIndex((w) => norm(w) === nw);
    if (idx >= 0) {
      const a = Math.max(0, idx - 2);
      const b = Math.min(words.length, idx + 3);
      return { word, phrase: words.slice(a, b).join(' ') };
    }
  }
  return { word, phrase: words.slice(0, 5).join(' ') };
}

/**
 * Locate a PDF-clicked word (with optional surrounding PDF words for
 * disambiguation) inside a LaTeX source line. Returns 0-based `[from, to]`
 * offsets within `lineText`, or `null` if not found.
 */
export function findWordInLatexLine(
  lineText: string,
  word: string,
  contextWords: string[] = [],
): { from: number; to: number } | null {
  const target = norm(word.trim());
  if (!target || target.length < 2) return null;

  const commentAt = lineText.search(/(^|[^\\])%/);
  const searchable = commentAt >= 0 ? lineText.slice(0, commentAt + (lineText[commentAt] === '%' ? 0 : 1)) : lineText;

  const tokens: Array<{ text: string; norm: string; from: number; to: number }> = [];
  for (const m of searchable.matchAll(WORD_RE)) {
    const from = m.index!;
    // Skip command names like \textbf, \emph, \section.
    if (from > 0 && searchable[from - 1] === '\\') continue;
    tokens.push({ text: m[0], norm: norm(m[0]), from, to: from + m[0].length });
  }
  if (!tokens.length) return null;

  const candidates: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].norm === target) candidates.push(i);
  }
  // Soft prefix/hyphen fallback (e.g. PDF split a hyphenated word across lines).
  if (!candidates.length && target.length >= 4) {
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].norm.includes(target) || target.includes(tokens[i].norm) && tokens[i].norm.length >= 4) {
        candidates.push(i);
      }
    }
  }
  if (!candidates.length) return null;
  if (candidates.length === 1 || !contextWords.length) {
    const t = tokens[candidates[0]];
    return { from: t.from, to: t.to };
  }

  // Disambiguate multiple occurrences using surrounding PDF words.
  const ctxSet = new Set(contextWords.map(norm).filter((w) => w.length >= 2 && w !== target));
  let bestIdx = candidates[0];
  let bestScore = -1;
  for (const idx of candidates) {
    let score = 0;
    for (let d = -4; d <= 4; d++) {
      if (d === 0) continue;
      const nb = tokens[idx + d];
      if (nb && ctxSet.has(nb.norm)) score += 5 - Math.abs(d);
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  }
  const best = tokens[bestIdx];
  return { from: best.from, to: best.to };
}
