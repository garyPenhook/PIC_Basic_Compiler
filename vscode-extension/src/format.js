'use strict';
// Formatting: canonical case for reserved words and device names, block indentation and trailing whitespace, for a
// whole document, a range, or the line just finished (on Enter) / the word just typed. Edits are
// { range: { start, end }, newText } with 0-based { line, character } positions.

const { scan, caseEdits, indentLevels } = require('./scanner');

const rng = (line, s, e) => ({ start: { line, character: s }, end: { line, character: e } });
const unitOf = (o) => (o.insertSpaces === false ? '\t' : ' '.repeat(o.tabSize || 4));

/**
 * Edits that format `text`. opts: { insertSpaces, tabSize, indent (re-indent and trim), names (device names, lower-case
 * to canonical, or undefined) }.
 */
function formatEdits(text, opts) {
  const o = opts || {};
  const lines = o.lines || scan(text);
  const edits = caseEdits(lines, o.names).map((e) => ({ range: rng(e.line, e.s, e.e), newText: e.text }));
  if (o.indent !== false) {
    const unit = unitOf(o);
    const levels = indentLevels(lines);
    lines.forEach((line, ln) => {
      if (line.raw) return;
      const lead = /^[ \t]*/.exec(line.text)[0];
      const trimmed = line.text.replace(/[ \t]+$/, '');
      if (levels[ln] !== null && line.tokens.length > 0) {
        const want = unit.repeat(levels[ln]);
        if (lead !== want) edits.push({ range: rng(ln, 0, lead.length), newText: want });
      }
      if (trimmed.length !== line.text.length && !line.inComment) edits.push({ range: rng(ln, trimmed.length, line.text.length), newText: '' });
    });
  }
  return edits;
}

/**
 * Edits of `formatEdits` on the lines of `range`. A range that ends at column 0 (whole lines selected, or a pasted
 * block ending in a newline) does not take the line it ends on.
 */
function rangeFormatEdits(text, range, opts) {
  const last = range.end.character === 0 && range.end.line > range.start.line ? range.end.line - 1 : range.end.line;
  return formatEdits(text, opts).filter((e) => e.range.start.line >= range.start.line && e.range.end.line <= last);
}

/**
 * Case edits for one line, leaving alone a word the cursor is inside (`cursor` is the column of the cursor on that
 * line, or null).
 */
function lineCaseEdits(lines, line, names, cursor) {
  return caseEdits(lines, names)
    .filter((e) => e.line === line && !(cursor !== null && cursor > e.s && cursor < e.e))
    .map((e) => ({ range: rng(e.line, e.s, e.e), newText: e.text }));
}

/**
 * Edits after a character was typed at `pos` (the position after it). On Enter (`ch` = '\n') the line just finished is
 * re-indented and its words corrected, and the new line gets the indentation of the block it is in; after a separator
 * (space, `(`, `,`, ...) the words of the line are corrected. opts: formatEdits' plus caseCorrect.
 */
function onTypeEdits(text, pos, ch, opts) {
  const o = opts || {};
  const out = [];
  if (ch === '\n') {
    if (pos.line === 0) return out;
    if (o.indent !== false) {
      const src = text.split(/\r?\n/);
      // An empty new line gets the level of a statement there.
      if (src[pos.line] !== undefined && src[pos.line].trim() === '') src[pos.line] = 'x';
      const lines = scan(src.join('\n'));
      const levels = indentLevels(lines);
      const unit = unitOf(o);
      const real = text.split(/\r?\n/);
      for (const ln of [pos.line - 1, pos.line]) {
        if (levels[ln] === null || levels[ln] === undefined || lines[ln].raw) continue;
        const cur = real[ln] || '';
        const lead = /^[ \t]*/.exec(cur)[0];
        const want = unit.repeat(levels[ln]);
        if (lead !== want && (ln === pos.line || cur.trim().length > 0)) out.push({ range: rng(ln, 0, lead.length), newText: want });
      }
    }
    if (o.caseCorrect) out.push(...lineCaseEdits(scan(text), pos.line - 1, o.names, null));
    return out;
  }
  if (o.caseCorrect) out.push(...lineCaseEdits(scan(text), pos.line, o.names, pos.character));
  return out;
}

module.exports = { formatEdits, rangeFormatEdits, onTypeEdits, lineCaseEdits };
