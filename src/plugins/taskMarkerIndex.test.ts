/* Test-only Node imports and the CodeMirror lexer's test tag table. */
/* eslint-disable import/no-nodejs-modules, import/no-extraneous-dependencies */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ensureSyntaxTree, StreamLanguage, syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { Compartment, EditorState } from '@codemirror/state';
import { tags } from '@lezer/highlight';
import { TaskMarkerIndex } from './taskMarkerIndex';

// Equivalent CM StreamLanguage fixture, not Obsidian's proprietary parser.
// Return separate tokens with the same HyperMD line classification to cover
// the multi-token line shape used by HyperMD editors.
const fixture = StreamLanguage.define({
  startState: () => ({ kind: '', fenced: false }),
  token(stream, state) {
    if (stream.sol()) {
      if (/^[ \t]*```/.test(stream.string)) {
        state.fenced = !state.fenced;
        state.kind = '';
      } else if (state.fenced) state.kind = '';
      else if (/^#{1,6} /.test(stream.string)) state.kind = 'HyperMD-header';
      else if (/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+\[[^\]]\]/.test(stream.string)) state.kind = 'HyperMD-task-line';
      else if (/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+/.test(stream.string)) state.kind = 'HyperMD-list-line';
      else state.kind = '';
    }
    if (stream.sol() && stream.string.length > 1) stream.pos = Math.ceil(stream.string.length / 2);
    else stream.skipToEnd();
    return state.kind || null;
  },
  mergeTokens: false,
  tokenTable: {
    'HyperMD-header': tags.heading,
    'HyperMD-task-line': tags.keyword,
    'HyperMD-list-line': tags.list,
  },
});

const settings = { displayTaskNumber: 3, enableTaskFade: true };

function ready(state: EditorState, upto = state.doc.length): EditorState {
  assert.ok(ensureSyntaxTree(state, upto, 2000));
  return state.update({}).state;
}

function stateOf(lines: string[]): EditorState {
  return ready(EditorState.create({ doc: lines.join('\n'), extensions: [fixture, EditorState.tabSize.of(4)] }));
}

function range(state: EditorState, first: number, last = first) {
  return { from: state.doc.line(first).from, to: state.doc.line(last).to };
}

function classes(index: TaskMarkerIndex, state: EditorState, line: number) {
  return index.marks(state, [range(state, line)], settings).map(mark => mark.className);
}

void test('numbering includes offscreen and folded tasks; one physical task is counted once', () => {
  const state = stateOf(['# Plan', '- [ ] One', '- [ ] Two', '- [ ] Three', '- [ ] Four',
    '# Second section', '- [ ] First again', '- [ ] Second again']);
  // Confirm both tokens really are separately named task-line nodes.
  let tokens = 0;
  syntaxTree(state).iterate({ ...range(state, 2), enter(node) { if (node.name === 'HyperMD-task-line') tokens++; } });
  assert.equal(tokens, 2);
  const index = new TaskMarkerIndex();
  assert.equal(index.refresh(state, 3), 3);
  assert.deepEqual(classes(index, state, 3), ['task-marker-highlight task-num-2']);
  assert.equal(index.refresh(state, 5), 2);
  assert.deepEqual(classes(index, state, 5), ['task-marker-fade']);
  assert.equal(index.refresh(state, 8), 3);
  assert.deepEqual(classes(index, state, 7), ['task-marker-highlight task-num-1']);
  assert.equal(index.refresh(state, 2), 0);
  assert.deepEqual(classes(index, state, 2), ['task-marker-highlight task-num-1']);
  // Discontinuous visible ranges keep the hidden tasks/header's semantics.
  const marks = index.marks(state, [range(state, 3), range(state, 5), range(state, 8)], settings);
  assert.deepEqual(marks.map(mark => mark.className), [
    'task-marker-highlight task-num-2', 'task-marker-fade', 'task-marker-highlight task-num-2',
  ]);
});

void test('only the status marker completes children; both tab/space list types share ancestry', () => {
  const state = stateOf([
    '# tasks', '- [ ] body mentions [x]', '  - child not completed',
    '- [X] done', '\t- [ ] child', '\t  - ordinary grandchild',
    '- ordinary sibling', '\t- ordinary grandchild unrelated',
    '- [ ] leaf', '\t- ordinary child faded',
  ]);
  const index = new TaskMarkerIndex();
  index.refresh(state, 10);
  assert.deepEqual(classes(index, state, 3), []);
  assert.deepEqual(classes(index, state, 5), ['task-marker-highlight task-num-3 task-num-last completed-task-child']);
  assert.deepEqual(classes(index, state, 6), ['completed-task-child-list task-num-last-child']);
  assert.deepEqual(classes(index, state, 8), []);
  assert.deepEqual(classes(index, state, 10), ['task-marker-fade-child']);
  assert.deepEqual(index.marks(state, [range(state, 10)], { ...settings, enableTaskFade: false }), []);
});

void test('empty tasks consume the existing ordinal; headers and fences do not invent tasks', () => {
  const state = stateOf(['# Tasks', '- [ ]', '- [ ] Two', '```md', '- [x] literal', '# literal',
    '```', '- [ ] Three', '- [ ] Four']);
  const index = new TaskMarkerIndex();
  index.refresh(state, 9);
  assert.deepEqual(classes(index, state, 2), []);
  assert.deepEqual(classes(index, state, 3), ['task-marker-highlight task-num-2']);
  assert.deepEqual(classes(index, state, 5), []);
  assert.deepEqual(classes(index, state, 8), ['task-marker-highlight task-num-3 task-num-last']);
  assert.deepEqual(classes(index, state, 9), ['task-marker-fade']);
});

void test('an earlier task edit invalidates its suffix but a bottom edit retains earlier index', () => {
  let state = stateOf(['# Plan', ...Array.from({ length: 2000 }, (_, i) => '- [ ] Task ' + String(i))]);
  const index = new TaskMarkerIndex();
  let initialScanned = 0;
  while (index.throughLine < 2001) initialScanned += index.refresh(state, 2001);
  assert.equal(initialScanned, 2001);
  const final = state.doc.line(2001);
  state = ready(state.update({ changes: { from: final.to, insert: '!' } }).state);
  assert.equal(index.refresh(state, 2001, 2000), 2);
  assert.deepEqual(classes(index, state, 2001), ['task-marker-fade']);
  const old = state.doc.line(2);
  state = ready(state.update({ changes: { from: old.from, to: old.to, insert: '# New section' } }).state);
  assert.equal(index.refresh(state, 4, 1), 4);
  assert.deepEqual(classes(index, state, 4), ['task-marker-highlight task-num-2']);
  assert.equal(index.refresh(state, 5), 1);
  assert.deepEqual(classes(index, state, 5), ['task-marker-highlight task-num-3 task-num-last']);
});

void test('incomplete syntax never numbers an unparsed distant viewport; publication enables it', () => {
  let state = EditorState.create({
    doc: ['# Plan', ...Array.from({ length: 6000 }, (_, i) => '- [ ] Task ' + String(i))].join('\n'),
    extensions: [fixture],
  });
  const index = new TaskMarkerIndex();
  assert.equal(syntaxTreeAvailable(state, state.doc.length), false);
  const initial = index.refresh(state, 6001);
  assert.ok(initial < 6001);
  assert.deepEqual(classes(index, state, 6001), []);
  state = ready(state);
  let scanned = 0;
  while (index.throughLine < 6001) {
    const count = index.refresh(state, 6001);
    assert.ok(count > 0 && count <= 1024);
    scanned += count;
  }
  assert.equal(scanned, 6001 - initial);
  assert.deepEqual(classes(index, state, 6001), ['task-marker-fade']);
  assert.equal(index.refresh(state, 2), 0);
});


void test('edit on the cache boundary and fence edit invalidate only safe earlier prefix', () => {
  let state = stateOf(['# Plan', '- [ ] One', '- [ ] Two', '- [ ] Three', '- [ ] Four',
    'filler', '- [ ] Five', '- [ ] Six']);
  const index = new TaskMarkerIndex();
  assert.equal(index.refresh(state, 5), 5);
  const boundary = state.doc.line(5);
  state = ready(state.update({ changes: { from: boundary.from, to: boundary.to, insert: '# New section' } }).state);
  assert.equal(index.refresh(state, 8, 4), 5);
  assert.deepEqual(classes(index, state, 7), ['task-marker-highlight task-num-1']);
  assert.deepEqual(classes(index, state, 8), ['task-marker-highlight task-num-2']);
  const opener = state.doc.line(3);
  state = ready(state.update({ changes: { from: opener.from, to: opener.to, insert: '```md' } }).state);
  index.refresh(state, 8, 2);
  assert.deepEqual(classes(index, state, 7), []);
  assert.deepEqual(classes(index, state, 8), []);
});

void test('tab size and language/options reconfiguration invalidate old ancestors', () => {
  const indentation = new Compartment();
  const parser = new Compartment();
  let state = ready(EditorState.create({
    doc: ['# Plan', '- [x] Root', '  - [ ] Task', '\t- child'].join('\n'),
    extensions: [parser.of(fixture), indentation.of(EditorState.tabSize.of(4))],
  }));
  const settings2 = { ...settings, displayTaskNumber: 2 };
  const index = new TaskMarkerIndex();
  index.refresh(state, 4);
  const classes2 = () => index.marks(state, [range(state, 4)], settings2).map(mark => mark.className);
  assert.deepEqual(classes2(), ['completed-task-child-list task-num-last-child']);
  state = ready(state.update({ effects: indentation.reconfigure(EditorState.tabSize.of(2)) }).state);
  assert.equal(index.refresh(state, 4, undefined, true), 4);
  assert.deepEqual(classes2(), ['completed-task-child-list']);
  const plain = StreamLanguage.define({ token(stream) { stream.skipToEnd(); return null; } });
  state = ready(state.update({ effects: parser.reconfigure(plain) }).state);
  assert.equal(index.refresh(state, 4, undefined, true), 4);
  assert.deepEqual(classes2(), []);
});
