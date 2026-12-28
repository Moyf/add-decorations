import { language, syntaxTree, ensureSyntaxTree, StreamLanguage, type Language } from '@codemirror/language';
import type { EditorState, Text } from '@codemirror/state';
import type { Tree } from '@lezer/common';
import type { DecoratorPluginSettings } from '../settings';

type Kind = 'header' | 'task' | 'list';
interface Span { from: number; to: number }
interface SemanticLine { kind: Kind; ranges: Span[] }

interface TaskAncestor {
  ordinal: number;
  hasContent: boolean;
  completedChain: boolean;
  parent: TaskAncestor | null;
}
interface ListFrame {
  indent: number;
  task: TaskAncestor | null;
  parent: ListFrame | null;
}
interface Entry extends SemanticLine {
  line: number;
  ordinal: number;
  hasContent: boolean;
  ancestor: TaskAncestor | null;
  frame: ListFrame | null;
}

const TASK_PREFIX = /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+\[([^\]\r\n])\][ \t]*(.*)$/;
const MAX_INDEX_LINES = 1024;
const MIN_INDEX_LINES = 128;
const TARGET_INDEX_MS = 8;

// Use the editor's tab width for both task and ordinary list entries.
function indentation(text: string, tabSize: number): number {
  let column = 0;
  for (const char of text) {
    if (char === ' ') column++;
    else if (char === '\t') column += tabSize - column % tabSize;
    else break;
  }
  return column;
}

function lowerBound(entries: readonly Entry[], line: number): number {
  let low = 0, high = entries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const entry = entries[mid];
    if (entry && entry.line < line) low = mid + 1;
    else high = mid;
  }
  return low;
}

function afterLine(doc: Text, line: number): number {
  return line === 0 ? 0 : Math.min(doc.length, doc.line(line).to + 1);
}

function semanticKind(name: string): Kind | null {
  if (name.startsWith('HyperMD-header')) return 'header';
  if (name.includes('HyperMD-task-line')) return 'task';
  if (name.includes('HyperMD-list-line') && !name.includes('task')) return 'list';
  return null;
}

function mergeSpans(spans: Span[]): Span[] {
  spans.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: Span[] = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (prev && span.from <= prev.to) prev.to = Math.max(prev.to, span.to);
    else merged.push({ ...span });
  }
  return merged;
}

export function visibleLastLine(state: EditorState, ranges: readonly Span[]): number {
  let end = 0;
  for (const { from, to } of ranges) end = Math.max(end, from, to - 1);
  return state.doc.lineAt(Math.min(end, state.doc.length)).number;
}

function classFor(entry: Entry, settings: DecoratorPluginSettings): string {
  const classes: string[] = [];
  const { displayTaskNumber: limit, enableTaskFade } = settings;
  if (entry.kind === 'task') {
    if (entry.ordinal <= limit && entry.hasContent) {
      classes.push('task-marker-highlight', 'task-num-' + String(entry.ordinal));
      if (entry.ordinal === limit) classes.push('task-num-last');
    } else if (entry.ordinal > limit && enableTaskFade) classes.push('task-marker-fade');
    if (entry.ancestor?.completedChain) classes.push('completed-task-child');
  } else if (entry.kind === 'list') {
    if (entry.ancestor?.completedChain) classes.push('completed-task-child-list');
    if (entry.ancestor && entry.ancestor.ordinal > limit && enableTaskFade) classes.push('task-marker-fade-child');
    for (let parent = entry.ancestor; parent; parent = parent.parent) {
      if (parent.ordinal === limit && parent.hasContent) {
        classes.push('task-num-last-child');
        break;
      }
    }
  }
  return classes.join(' ');
}

/**
 * Per-editor prefix index. Entries are line-numbered and contain only
 * structural/decoration metadata, not copied note text. Viewport moves reuse
 * the prefix and select visible entries; edits invalidate the changed suffix.
 */
export class TaskMarkerIndex {
  private entries: Entry[] = [];
  private indexedThrough = 0;
  private doc: Text | null = null;
  private tree: Tree | null = null;
  private lang: Language | null = null;
  private tabSize = 0;
  private chunkLines = MAX_INDEX_LINES;
  private parsePending = false;

  get throughLine() { return this.indexedThrough; }
  get needsParsing() { return this.parsePending; }

  nextGoal(wanted: number) {
    return Math.min(wanted, this.indexedThrough + this.chunkLines);
  }

  private truncate(line: number) {
    this.entries.length = lowerBound(this.entries, line);
    this.indexedThrough = Math.min(this.indexedThrough, line - 1);
  }

  // Returns the number of newly indexed physical lines for deterministic tests.
  refresh(state: EditorState, wanted: number, firstChangedLine?: number, reconfigured = false): number {
    const began = performance.now();
    const nextTree = syntaxTree(state);
    const nextLanguage = state.facet(language);
    const forwardStream = nextLanguage instanceof StreamLanguage;
    if (reconfigured || nextLanguage !== this.lang || state.tabSize !== this.tabSize) {
      this.truncate(1);
    } else if (this.doc !== state.doc) {
      // Stream parsing is forward-only; retain unchanged earlier lines, with
      // a one-line lookbehind supplied by the caller for adjacent headings.
      this.truncate(forwardStream ? firstChangedLine ?? 1 : 1);
    } else if (!forwardStream && this.tree !== nextTree) {
      // An unknown parser need not have StreamLanguage's forward-only
      // semantics. Invalidate conservatively rather than trust old labels.
      this.truncate(1);
    }
    // A published contiguous StreamLanguage prefix of an unchanged document
    // is already verified. Later parse publications can extend it, skip
    // distant regions temporarily, or rebalance its Tree objects without
    // changing its token meaning. Do not throw away that semantic prefix.
    this.doc = state.doc;
    this.tree = nextTree;
    this.lang = nextLanguage;
    this.tabSize = state.tabSize;
    this.parsePending = false;
    const through = this.nextGoal(wanted);
    if (through <= this.indexedThrough) return 0;
    // syntaxTreeAvailable alone is insufficient: StreamLanguage can mark
    // distant viewport gaps as skipped while publishing a tree that spans
    // them. ensureSyntaxTree requests a contiguous prefix from zero, asking
    // CM to invalidate any such skipped range, with a zero-ms work budget.
    // Defer actual missing parse work rather than counting a sparse tree.
    const verified = ensureSyntaxTree(state, afterLine(state.doc, through), 0);
    if (!verified) {
      this.parsePending = true;
      return 0;
    }

    const start = this.indexedThrough + 1;
    const lines = new Map<number, SemanticLine>();
    // HyperMD stream tokens may be split within one physical line. Count
    // that line once, retaining the union of the original semantic spans.
    verified.iterate({
      from: state.doc.line(start).from,
      to: afterLine(state.doc, through),
      enter(node) {
        const kind = semanticKind(node.name);
        if (!kind || node.from === node.to) return;
        const line = state.doc.lineAt(node.from);
        if (line.number < start || line.number > through) return;
        const span = { from: Math.max(node.from, line.from) - line.from,
          to: Math.min(node.to, line.to) - line.from };
        const row = lines.get(line.number);
        if (!row) {
          lines.set(line.number, { kind, ranges: [span] });
        } else {
          if (kind === 'header' || (kind === 'task' && row.kind === 'list')) row.kind = kind;
          row.ranges.push(span);
        }
      },
    });

    const last = this.entries[this.entries.length - 1];
    let count = last?.ordinal ?? 0;
    let frame = last?.frame ?? null;
    for (const [line, row] of [...lines].sort((a, b) => a[0] - b[0])) {
      if (row.kind === 'header') {
        count = 0;
        frame = null;
        this.entries.push({ ...row, line, ordinal: count, hasContent: false, ancestor: null, frame });
        continue;
      }
      const text = state.doc.line(line).text;
      const indent = indentation(text, state.tabSize);
      while (frame && frame.indent >= indent) frame = frame.parent;
      const ancestor = frame?.task ?? null;
      const marker = row.kind === 'task' ? TASK_PREFIX.exec(text) : null;
      const hasContent = !!marker?.[2]?.trim();
      const completed = marker?.[1] === 'x' || marker?.[1] === 'X';
      let task = ancestor;
      if (row.kind === 'task') {
        count++;
        task = { ordinal: count, hasContent, parent: ancestor,
          completedChain: completed || !!ancestor?.completedChain };
      }
      frame = { indent, task, parent: frame };
      this.entries.push({ ...row, ranges: mergeSpans(row.ranges), line, ordinal: count, hasContent, ancestor, frame });
    }
    this.indexedThrough = through;
    const scanned = through - start + 1;
    // A long note needs more than one pass. Shrink the next slice on
    // slower devices; do not learn from small edits or cached scrolls.
    if (scanned >= this.chunkLines / 2) {
      const elapsed = performance.now() - began;
      if (elapsed > TARGET_INDEX_MS) {
        this.chunkLines = Math.max(MIN_INDEX_LINES, Math.floor(this.chunkLines * TARGET_INDEX_MS / elapsed));
      } else if (elapsed < TARGET_INDEX_MS / 2) {
        this.chunkLines = Math.min(MAX_INDEX_LINES, Math.ceil(this.chunkLines * 1.25));
      }
    }
    return scanned;
  }

  marks(state: EditorState, ranges: readonly Span[], settings: DecoratorPluginSettings): (Span & { className: string })[] {
    const result: (Span & { className: string })[] = [];
    let previous = -1;
    for (const { from, to } of ranges) {
      const first = state.doc.lineAt(from).number;
      const last = state.doc.lineAt(Math.max(from, to - 1)).number;
      for (let i = Math.max(previous + 1, lowerBound(this.entries, first)); i < this.entries.length; i++) {
        const entry = this.entries[i];
        if (!entry || entry.line > last) break;
        previous = i;
        const className = classFor(entry, settings);
        if (className) {
          const start = state.doc.line(entry.line).from;
          for (const span of entry.ranges) {
            if (span.from < span.to) result.push({ from: start + span.from, to: start + span.to, className });
          }
        }
      }
    }
    return result;
  }
}
