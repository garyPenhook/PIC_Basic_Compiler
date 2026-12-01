'use strict';
// Folding ranges from the block structure (Sub ... End Sub, If ... Else ... End If, Select / Case, loops, Asm, Save),
// multi-line block comments, runs of comment lines, `' region` ... `' endregion`, #if ... #endif and runs of Include
// lines. Pure: the VS Code extension and the language server both use it.

const { code, lower } = require('./scanner');

const MODIFIERS = new Set(['public', 'private', 'inline', 'noinline', 'reentrant', 'export']);
const ROUTINE = new Set(['sub', 'function', 'proc', 'interrupt', 'event', 'structure']);
const END_KIND = { sub: 'sub', function: 'function', if: 'if', select: 'select', structure: 'structure', interrupt: 'interrupt', event: 'event', asm: 'asm', proc: 'proc' };
const SINGLE_CLOSE = { endif: 'if', endselect: 'select', endproc: 'proc', wend: 'while', next: 'for', until: 'repeat', loop: 'do', restore: 'save' };
const REGION = /^('|\/\/)\s*#?region\b/i;
const END_REGION = /^('|\/\/)\s*#?end\s?region\b/i;

/**
 * Folding ranges of scanned `lines`: [{ startLine, endLine, kind }], kind 'comment', 'region', 'imports' or undefined.
 * A block folds from its first line to the line before its closing word, so `End Sub` stays in view.
 */
function foldingRanges(lines) {
  const out = [];
  const add = (startLine, endLine, kind) => {
    if (endLine > startLine) out.push(kind ? { startLine, endLine, kind } : { startLine, endLine });
  };
  const stack = []; // { kind, line }: open blocks; an If, Select or #if also holds the line its current branch started on
  const popTo = (kind, endLine) => {
    const at = stack.map((b) => b.kind).lastIndexOf(kind);
    if (at < 0) return false;
    while (stack.length > at) {
      const b = stack.pop();
      add(b.branch === undefined ? b.line : b.branch, endLine - 1);
    }
    return true;
  };
  const regions = [];
  const pp = [];
  let commentRun = null; // [first, last] of consecutive comment-only lines
  let includeRun = null;
  const flushComments = () => {
    if (commentRun) add(commentRun[0], commentRun[1], 'comment');
    commentRun = null;
  };
  const flushIncludes = () => {
    if (includeRun) add(includeRun[0], includeRun[1], 'imports');
    includeRun = null;
  };

  lines.forEach((line, ln) => {
    // Multi-line block comment: from the line that opens it to the line that closes it.
    if (!line.inComment && lines[ln + 1] && lines[ln + 1].inComment) {
      let j = ln + 1;
      while (lines[j + 1] && lines[j + 1].inComment) j += 1;
      add(ln, j, 'comment');
    }
    if (line.raw || line.inComment) {
      flushComments();
      flushIncludes();
      return;
    }
    const toks = code(line);
    const comment = line.tokens.find((t) => t.t === 'comment');
    if (toks.length === 0) {
      flushIncludes();
      if (comment && REGION.test(comment.text)) {
        flushComments();
        regions.push(ln);
      } else if (comment && END_REGION.test(comment.text)) {
        flushComments();
        if (regions.length) add(regions.pop(), ln, 'region');
      } else if (comment && comment.s === line.text.search(/\S/)) {
        if (commentRun && commentRun[1] === ln - 1) commentRun[1] = ln;
        else {
          flushComments();
          commentRun = [ln, ln];
        }
      } else flushComments();
      return;
    }
    flushComments();
    if (toks[0].t === 'pp') {
      flushIncludes();
      const d = (/^\s*#(\w+)/.exec(line.text) || [])[1];
      const w = d ? d.toLowerCase() : '';
      if (w === 'if' || w === 'ifdef' || w === 'ifndef') pp.push({ line: ln, branch: ln });
      else if ((w === 'else' || w === 'elseif') && pp.length) {
        const b = pp[pp.length - 1];
        add(b.branch, ln - 1);
        b.branch = ln;
      } else if (w === 'endif' && pp.length) add(pp.pop().branch, ln - 1);
      return;
    }
    if (lower(toks[0]) === 'include') {
      if (includeRun && includeRun[1] === ln - 1) includeRun[1] = ln;
      else {
        flushIncludes();
        includeRun = [ln, ln];
      }
    } else flushIncludes();

    let k = 0;
    while (k < toks.length - 1 && toks[k].t === 'word' && MODIFIERS.has(lower(toks[k]))) k += 1;
    const head = toks[k];
    if (!head || head.t !== 'word' || head.member) return;
    const word = lower(head);
    const w2 = lower(toks[k + 1]);
    const top = stack[stack.length - 1];
    if (word === 'end' && END_KIND[w2]) {
      if (END_KIND[w2] === 'select' && top && top.kind === 'case') popTo('case', ln);
      popTo(END_KIND[w2], ln);
    } else if (SINGLE_CLOSE[word]) {
      if (word === 'endselect' && top && top.kind === 'case') popTo('case', ln);
      popTo(SINGLE_CLOSE[word], ln);
    } else if (word === 'case' || (word === 'else' && top && (top.kind === 'case' || top.kind === 'select'))) {
      if (top && top.kind === 'case') popTo('case', ln);
      if (stack.length && stack[stack.length - 1].kind === 'select') stack.push({ kind: 'case', line: ln });
    } else if ((word === 'else' || word === 'elseif') && stack.some((b) => b.kind === 'if')) {
      const b = stack[stack.map((x) => x.kind).lastIndexOf('if')];
      // Blocks still open inside the branch end with it.
      while (stack[stack.length - 1] !== b) {
        const inner = stack.pop();
        add(inner.branch === undefined ? inner.line : inner.branch, ln - 1);
      }
      add(b.branch, ln - 1);
      b.branch = ln;
    } else if (ROUTINE.has(word) && toks[k + 1] && toks[k + 1].t === 'word') {
      stack.push({ kind: word, line: ln });
    } else if (word === 'if' && lower(toks[toks.length - 1]) === 'then') {
      stack.push({ kind: 'if', line: ln, branch: ln });
    } else if (word === 'select') {
      stack.push({ kind: 'select', line: ln });
    } else if (word === 'while' || word === 'for' || word === 'repeat' || word === 'do') {
      stack.push({ kind: word, line: ln });
    } else if (word === 'save' && toks[k + 1] && toks[k + 1].text === '(') {
      stack.push({ kind: 'save', line: ln });
    } else if (word === 'asm' && head.stmtStart) {
      stack.push({ kind: 'asm', line: ln });
    }
  });
  flushComments();
  flushIncludes();
  return out.sort((x, y) => x.startLine - y.startLine || y.endLine - x.endLine);
}

module.exports = { foldingRanges };
