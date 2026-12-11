import { Compartment, EditorSelection, EditorState, type Extension } from '@codemirror/state';
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection,
  dropCursor, rectangularSelection, crosshairCursor, highlightSpecialChars, Decoration, type DecorationSet,
  gutter, GutterMarker, showTooltip, type Tooltip, ViewPlugin,
} from '@codemirror/view';
import { RangeSet, StateEffect, StateField, type EditorState as State } from '@codemirror/state';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { searchKeymap, highlightSelectionMatches, openSearchPanel } from '@codemirror/search';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import {
  StreamLanguage, HighlightStyle, syntaxHighlighting, bracketMatching, indentOnInput, foldGutter, foldKeymap,
} from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { tags as t } from '@lezer/highlight';
import * as Y from 'yjs';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { vim, Vim, CodeMirror as VimCM } from '@replit/codemirror-vim';
import type { Awareness } from 'y-protocols/awareness';
import { extensionOf } from '@shared/files.ts';
import { latexSupport, type LatexProject } from './latex.ts';
import { spellcheck } from './spellcheck.ts';
import { isDark, THEME_EVENT } from './ui.ts';
import { isProseFile } from '@shared/prose.ts';
import { extractLatexContext, findWordInLatexLine } from '@shared/syncMatch.ts';

/**
 * A CodeMirror view bound to one Y.Text. Remote carets and selections come
 * from y-codemirror's awareness integration; undo is per person (Y.UndoManager
 * only tracks this client's own edits), so undo never reverts a collaborator.
 */

// The colours are CSS variables (style.css), so they follow the theme.
const tokyo = HighlightStyle.define([
  { tag: [t.keyword, t.tagName], color: 'var(--syn-keyword)' },
  { tag: [t.atom, t.bool, t.special(t.variableName)], color: 'var(--syn-atom)' },
  { tag: [t.number], color: 'var(--syn-atom)' },
  { tag: [t.string, t.special(t.string)], color: 'var(--syn-string)' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: [t.bracket, t.brace, t.squareBracket, t.paren], color: 'var(--syn-bracket)' },
  { tag: [t.variableName, t.typeName], color: 'var(--syn-variable)' },
  { tag: [t.definition(t.variableName), t.function(t.variableName)], color: 'var(--syn-variable)' },
  { tag: [t.heading], color: 'var(--syn-heading)', fontWeight: 'bold' },
  { tag: [t.meta, t.processingInstruction], color: 'var(--syn-heading)' },
  { tag: [t.operator], color: 'var(--syn-operator)' },
  { tag: [t.invalid], color: 'var(--danger)' },
]);

/** CodeMirror's own light or dark defaults, switched with the page theme. */
export function themeMode(): Extension {
  const mode = new Compartment();
  const of = () => EditorView.theme({}, { dark: isDark() });
  return [
    mode.of(of()),
    ViewPlugin.define((view) => {
      const onTheme = () => view.dispatch({ effects: mode.reconfigure(of()) });
      window.addEventListener(THEME_EVENT, onTheme);
      return { destroy: () => window.removeEventListener(THEME_EVENT, onTheme) };
    }),
  ];
}

// Flash a line after a jump (from the log or following someone).
const flashEffect = StateEffect.define<number | null>();
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(flashEffect)) {
        if (e.value === null) deco = Decoration.none;
        else {
          const line = tr.state.doc.line(Math.max(1, Math.min(e.value, tr.state.doc.lines)));
          deco = Decoration.set([Decoration.line({ class: 'cm-flash-line' }).range(line.from)]);
        }
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// Bidirectional SyncTeX correspondence highlight: marks the synced line and,
// when a word matched, the exact word inside it. Clears on document edits.
interface SyncHighlightState {
  line: number;
  from?: number;
  to?: number;
  seq: number;
}
const setSyncHighlightEffect = StateEffect.define<SyncHighlightState | null>();
const syncHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    if (tr.docChanged) deco = Decoration.none;
    for (const e of tr.effects) {
      if (e.is(setSyncHighlightEffect)) {
        if (!e.value) { deco = Decoration.none; continue; }
        const doc = tr.state.doc;
        const line = doc.line(Math.max(1, Math.min(e.value.line, doc.lines)));
        const items = [
          Decoration.line({
            class: `cm-sync-line ${e.value.seq % 2 === 0 ? 'cm-sync-pulse-a' : 'cm-sync-pulse-b'}`,
          }).range(line.from),
        ];
        const from = e.value.from;
        const to = e.value.to;
        if (from !== undefined && to !== undefined && from >= 0 && to > from && to <= doc.length) {
          items.push(Decoration.mark({ class: 'cm-sync-word' }).range(from, to));
        }
        deco = Decoration.set(items, true);
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export interface SyncClick {
  line: number;
  col: number;
  word: string;
  phrase: string;
  from?: number;
  to?: number;
}

// ------------------------------------------------------------ comments

/** A comment thread as the editor draws it. */
export interface CommentMark {
  id: string;
  from: number;
  to: number;
  color: string;
  replies: number;
}

const setCommentsEffect = StateEffect.define<CommentMark[]>();

class CommentMarker extends GutterMarker {
  readonly ids: string[];
  readonly color: string;
  readonly count: number;
  constructor(ids: string[], color: string, count: number) {
    super();
    this.ids = ids;
    this.color = color;
    this.count = count;
  }
  eq(other: CommentMarker): boolean {
    return other.ids.join() === this.ids.join() && other.color === this.color && other.count === this.count;
  }
  toDOM(): Node {
    const el = document.createElement('span');
    el.className = 'cm-comment-marker';
    el.dataset.threads = this.ids.join(' ');
    el.style.setProperty('--c', this.color);
    el.title = this.ids.length > 1 ? `${this.ids.length} comment threads` : `Comment${this.count > 1 ? ` · ${this.count} messages` : ''}`;
    if (this.ids.length > 1) el.textContent = String(this.ids.length);
    return el;
  }
}

const commentsField = StateField.define<{ marks: CommentMark[]; deco: DecorationSet; gutter: RangeSet<GutterMarker> }>({
  create: () => ({ marks: [], deco: Decoration.none, gutter: RangeSet.empty }),
  update(value, tr) {
    let marks = value.marks;
    for (const e of tr.effects) if (e.is(setCommentsEffect)) marks = e.value;
    if (marks === value.marks && !tr.docChanged) return value;
    if (marks === value.marks) {
      // Follow typing until the next authoritative update from the Y.Doc.
      return { marks, deco: value.deco.map(tr.changes), gutter: value.gutter.map(tr.changes) };
    }
    return build(marks, tr.state);
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.deco),
    gutter({ class: 'cm-comment-gutter', markers: (view) => view.state.field(f).gutter }),
  ],
});

function build(marks: CommentMark[], state: State) {
  const len = state.doc.length;
  const ranges = [];
  const byLine = new Map<number, { ids: string[]; color: string; count: number }>();
  for (const m of marks) {
    const from = Math.max(0, Math.min(m.from, len));
    const to = Math.max(from, Math.min(m.to, len));
    if (to > from) {
      ranges.push(Decoration.mark({
        class: 'cm-comment-range',
        attributes: { 'data-thread': m.id, style: `--c:${m.color}` },
      }).range(from, to));
    }
    const line = state.doc.lineAt(from).from;
    const entry = byLine.get(line) ?? { ids: [], color: m.color, count: 0 };
    entry.ids.push(m.id);
    entry.count += m.replies;
    byLine.set(line, entry);
  }
  const gutterMarks = [...byLine.entries()].sort((a, b) => a[0] - b[0])
    .map(([pos, e]) => new CommentMarker(e.ids, e.color, e.count).range(pos));
  return { marks, deco: Decoration.set(ranges, true), gutter: RangeSet.of(gutterMarks, true) };
}

/** The little Comment button beside a non-empty selection. */
function commentTooltip(onComment: () => void) {
  return StateField.define<readonly Tooltip[]>({
    create: () => [],
    update(_value, tr) {
      const sel = tr.state.selection.main;
      if (sel.empty) return [];
      return [{
        pos: sel.head,
        above: sel.head < sel.anchor,
        strictSide: false,
        arrow: false,
        create: () => {
          const dom = document.createElement('div');
          dom.className = 'cm-comment-tip';
          const b = document.createElement('button');
          b.textContent = '💬 Comment';
          b.title = 'Comment on the selected text (Ctrl+Alt+M)';
          b.addEventListener('mousedown', (e) => { e.preventDefault(); onComment(); });
          dom.append(b);
          return { dom };
        },
      }];
    },
    provide: (f) => showTooltip.computeN([f], (state) => state.field(f)),
  });
}

// ------------------------------------------------------------ provenance

/** A run of text and who last wrote it, as the Authors view draws it. */
export interface AuthorMark {
  from: number;
  to: number;
  color: string;
  label: string;
}

const setAuthorsEffect = StateEffect.define<AuthorMark[] | null>();

const authorsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) {
      if (e.is(setAuthorsEffect)) {
        if (!e.value) return Decoration.none;
        const len = tr.state.doc.length;
        return Decoration.set(e.value
          .filter((m) => m.to > m.from && m.from < len)
          .map((m) => Decoration.mark({
            class: 'cm-author',
            attributes: { title: m.label, style: `--c:${m.color}` },
          }).range(m.from, Math.min(m.to, len))), true);
      }
    }
    return tr.docChanged ? deco.map(tr.changes) : deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ------------------------------------------------------------ vim

// Vim's u / Ctrl-R go through CodeMirror's own history, which the editor
// doesn't have: undo is the Y.UndoManager's (per person).
const [yUndo, yRedo] = [yUndoManagerKeymap[0].run!, yUndoManagerKeymap[1].run!];
VimCM.commands.undo = (cm: { cm6: EditorView }) => { yUndo(cm.cm6); };
VimCM.commands.redo = (cm: { cm6: EditorView }) => { yRedo(cm.cm6); };
// :w compiles, like Ctrl+S.
const vimSave = new WeakMap<EditorView, () => void>();
Vim.defineEx('write', 'w', (cm: { cm6: EditorView }) => vimSave.get(cm.cm6)?.());

export interface CodeEditorOptions {
  path: string;
  ytext: Y.Text;
  awareness: Awareness;
  onCursor: (line: number, col: number) => void;
  onCompile: () => void;
  /** Show the cursor's line (or double-clicked position) in the PDF. */
  onSyncToPdf: (target?: SyncClick) => void;
  /** Jump from the current PDF selection/position back to source. */
  onSyncFromPdf?: () => void;
  /** Called when the document changes locally (e.g. typing). */
  onEdit?: () => void;
  readOnly?: boolean;
  /** The rest of the project, for completing labels, citations and files. */
  project?: Omit<LatexProject, 'path'>;
  /** Vim keybindings. */
  vim?: boolean;
  /** Spelling and grammar checking (prose files only). */
  spellcheck?: boolean;
  /** Start a comment on the selection. */
  onComment?: (from: number, to: number, rect: DOMRect) => void;
  /** Open the given thread(s), shown next to `rect`. */
  onOpenThread?: (ids: string[], rect: DOMRect) => void;
}

/** Wrap each selection in `cmd{…}`, or insert `cmd{}` with the caret inside. */
function wrapWith(cmd: string) {
  return (view: EditorView): boolean => {
    if (view.state.readOnly) return false;
    view.dispatch(view.state.changeByRange((r) => ({
      changes: [{ from: r.from, insert: `${cmd}{` }, { from: r.to, insert: '}' }],
      range: r.empty
        ? EditorSelection.cursor(r.from + cmd.length + 1)
        : EditorSelection.range(r.from + cmd.length + 1, r.to + cmd.length + 1),
    })));
    return true;
  };
}

export class CodeEditor {
  readonly view: EditorView;
  readonly path: string;
  private readonly undo: Y.UndoManager;
  private readonly vimMode = new Compartment();
  private readonly spellMode = new Compartment();
  private readonly prose: boolean;

  constructor(parent: HTMLElement, opts: CodeEditorOptions) {
    this.path = opts.path;
    this.undo = new Y.UndoManager(opts.ytext);
    this.prose = isProseFile(opts.path);
    const ext = extensionOf(opts.path);
    const language: Extension[] = ['tex', 'sty', 'cls', 'ltx', 'bib', 'bbx', 'cbx', 'dtx', 'tikz'].includes(ext)
      ? [
          StreamLanguage.define(stex), latexSupport({ path: opts.path, texts: () => [], files: () => [], ...opts.project }),
          keymap.of([
            { key: 'Mod-i', preventDefault: true, run: wrapWith('\\emph') },
            { key: 'Mod-b', preventDefault: true, run: wrapWith('\\textbf') },
          ]),
        ]
      : [];
    const state = EditorState.create({
      doc: opts.ytext.toString(),
      extensions: [
        // Vim goes before every other keymap.
        this.vimMode.of(opts.vim ? vim({ status: true }) : []),
        lineNumbers(),
        foldGutter(),
        highlightSpecialChars(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        highlightSelectionMatches(),
        syntaxHighlighting(tokyo),
        EditorView.lineWrapping,
        // Read-only refuses edits but keeps the caret and keyboard selection,
        // so viewers can still select text to comment on.
        EditorState.readOnly.of(Boolean(opts.readOnly)),
        flashField,
        syncHighlightField,
        authorsField,
        commentsField,
        commentTooltip(() => this.startComment()),
        EditorView.domEventHandlers({
          click: (e) => {
            const range = (e.target as HTMLElement).closest('.cm-comment-range') as HTMLElement | null;
            if (range && this.view.state.selection.main.empty) {
              opts.onOpenThread?.([range.dataset.thread!], range.getBoundingClientRect());
            }
            return false;
          },
          // Double-click still selects the word, and also shows its correspondence in the PDF.
          dblclick: (e, view) => {
            const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
            if (pos !== null) opts.onSyncToPdf(this.syncContextAt(pos));
            return false;
          },
        }),
        ...language,
        this.spellMode.of(opts.spellcheck && this.prose ? spellcheck() : []),
        keymap.of([
          { key: 'Mod-s', preventDefault: true, run: () => { opts.onCompile(); return true; } },
          { key: 'Mod-Enter', preventDefault: true, run: () => { opts.onCompile(); return true; } },
          { key: 'Mod-Alt-ArrowRight', preventDefault: true, run: () => { opts.onSyncToPdf(); return true; } },
          { key: 'Mod-Alt-ArrowLeft', preventDefault: true, run: () => { opts.onSyncFromPdf?.(); return true; } },
          { key: 'Mod-Alt-m', preventDefault: true, run: () => { this.startComment(); return true; } },
          ...closeBracketsKeymap,
          ...yUndoManagerKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...foldKeymap,
          indentWithTab,
        ]),
        yCollab(opts.ytext, opts.awareness, { undoManager: this.undo }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) opts.onEdit?.();
          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head;
            const line = update.state.doc.lineAt(head);
            opts.onCursor(line.number, head - line.from + 1);
          }
        }),
        themeMode(),
      ],
    });
    this.view = new EditorView({ state, parent });
    vimSave.set(this.view, opts.onCompile);
    this.onComment = opts.onComment;
    // Gutter markers sit outside the content DOM that CodeMirror's own
    // handlers cover, so listen on the whole editor.
    this.view.dom.addEventListener('mousedown', (e) => {
      const marker = (e.target as HTMLElement).closest('.cm-comment-marker') as HTMLElement | null;
      if (!marker) return;
      e.preventDefault();
      opts.onOpenThread?.(marker.dataset.threads!.split(' '), marker.getBoundingClientRect());
    });
  }

  private readonly onComment?: (from: number, to: number, rect: DOMRect) => void;

  private startComment(): void {
    const sel = this.view.state.selection.main;
    if (sel.empty || !this.onComment) return;
    const coords = this.view.coordsAtPos(sel.to) ?? this.view.coordsAtPos(sel.from);
    const rect = coords ? new DOMRect(coords.left, coords.top, 1, coords.bottom - coords.top) : this.view.dom.getBoundingClientRect();
    this.onComment(sel.from, sel.to, rect);
  }

  setVim(on: boolean): void {
    this.view.dispatch({ effects: this.vimMode.reconfigure(on ? vim({ status: true }) : []) });
  }

  setSpellcheck(on: boolean): void {
    this.view.dispatch({ effects: this.spellMode.reconfigure(on && this.prose ? spellcheck() : []) });
  }

  /** Colour the text by author; null turns the view off. */
  setAuthors(marks: AuthorMark[] | null): void {
    this.view.dispatch({ effects: setAuthorsEffect.of(marks) });
  }

  setComments(marks: CommentMark[]): void {
    this.view.dispatch({ effects: setCommentsEffect.of(marks) });
  }

  private flashTimer: number | undefined;
  private syncSeq = 0;

  private scheduleFlashClear(): void {
    window.clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => {
      this.view.dispatch({ effects: flashEffect.of(null) });
    }, 1500);
  }

  currentLine(): number {
    return this.view.state.doc.lineAt(this.view.state.selection.main.head).number;
  }

  syncContextAt(pos: number): SyncClick {
    const doc = this.view.state.doc;
    const clamped = Math.max(0, Math.min(pos, doc.length));
    const docLine = doc.lineAt(clamped);
    const col = clamped - docLine.from;
    const { word, phrase } = extractLatexContext(docLine.text, col);
    let from: number | undefined;
    let to: number | undefined;
    if (word) {
      const m = findWordInLatexLine(docLine.text, word, phrase.split(/\s+/));
      if (m) {
        // Prefer the exact occurrence containing `col` if the word appears more than once.
        let at = docLine.text.indexOf(word);
        let picked = m;
        while (at >= 0) {
          if (col >= at && col <= at + word.length) {
            picked = { from: at, to: at + word.length };
            break;
          }
          at = docLine.text.indexOf(word, at + 1);
        }
        from = docLine.from + picked.from;
        to = docLine.from + picked.to;
      }
    }
    return { line: docLine.number, col, word, phrase, from, to };
  }

  currentSyncContext(): SyncClick {
    return this.syncContextAt(this.view.state.selection.main.head);
  }

  setSyncHighlight(target: { line: number; from?: number; to?: number } | null): void {
    if (!target) {
      this.view.dispatch({ effects: setSyncHighlightEffect.of(null) });
      return;
    }
    this.view.dispatch({
      effects: setSyncHighlightEffect.of({ ...target, seq: ++this.syncSeq }),
    });
  }

  clearSyncHighlight(): void {
    this.setSyncHighlight(null);
  }

  /** Jump to a SyncTeX target line, pinpointing the clicked PDF word when present. */
  goToSyncTarget(line: number, word?: string, contextWords?: string[], focus = true): void {
    const doc = this.view.state.doc;
    const clampedLine = Math.max(1, Math.min(line, doc.lines));
    let targetLine = doc.line(clampedLine);
    let match: { from: number; to: number } | null = null;
    if (word) {
      // Check the SyncTeX line first, then immediate neighbors (TeX occasionally
      // attributes a wrapped paragraph or macro argument to ±1 line).
      for (const delta of [0, -1, 1]) {
        const n = clampedLine + delta;
        if (n < 1 || n > doc.lines) continue;
        const candidate = doc.line(n);
        const found = findWordInLatexLine(candidate.text, word, contextWords);
        if (found) {
          targetLine = candidate;
          match = { from: candidate.from + found.from, to: candidate.from + found.to };
          break;
        }
      }
    }
    const anchor = match ? match.from : targetLine.from;
    this.view.dispatch({
      selection: { anchor },
      effects: [
        EditorView.scrollIntoView(anchor, { y: 'center' }),
        setSyncHighlightEffect.of({ line: targetLine.number, from: match?.from, to: match?.to, seq: ++this.syncSeq }),
      ],
    });
    if (focus) this.view.focus();
  }

  /** The file's search bar (what Ctrl+F opens inside the editor). */
  openSearch(): void {
    this.view.focus();
    openSearchPanel(this.view);
  }

  goToLine(line: number, focus = true): void {
    const doc = this.view.state.doc;
    const target = doc.line(Math.max(1, Math.min(line, doc.lines)));
    this.view.dispatch({
      selection: { anchor: target.from },
      effects: [EditorView.scrollIntoView(target.from, { y: 'center' }), flashEffect.of(target.number)],
    });
    this.scheduleFlashClear();
    if (focus) this.view.focus();
  }

  /** Put the caret at a comment's text, scroll it to the middle and flash it. */
  selectRange(from: number, to: number): void {
    const len = this.view.state.doc.length;
    const a = Math.max(0, Math.min(from, len));
    const b = Math.max(a, Math.min(to, len));
    this.view.dispatch({
      // A caret, not a selection: the commented text is already highlighted,
      // and a selection would pop up the Comment button.
      selection: { anchor: a },
      effects: [EditorView.scrollIntoView(b > a ? a : a, { y: 'center' }), flashEffect.of(this.view.state.doc.lineAt(a).number)],
    });
    this.scheduleFlashClear();
    this.view.focus();
  }

  revealPosition(pos: number): void {
    const clamped = Math.max(0, Math.min(pos, this.view.state.doc.length));
    const line = this.view.state.doc.lineAt(clamped).number;
    this.view.dispatch({ effects: [EditorView.scrollIntoView(clamped, { y: 'center' }), flashEffect.of(line)] });
    this.scheduleFlashClear();
  }

  destroy(): void {
    window.clearTimeout(this.flashTimer);
    this.view.destroy();
    this.undo.destroy();
  }
}
