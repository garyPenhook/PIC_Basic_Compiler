'use strict';
// The compiler's readable listing (`<program>.lst`, written beside the .hex). A debug build (`basil -g`, which gives
// the same .hex) puts `; file.bas:N  statement` above the instructions each BASIC line became; from the instruction
// addresses that follow, this counts the program words of every line. Pure apart from reading the file.

const fs = require('fs');
const path = require('path');

const SRC = /^ {6}; (.+?):(\d+)(?: {2}|$)/; // `      ; blink.bas:12  DelayMs(500)`
const INS = /^([0-9A-F]{4,}) {6}\S/; // `0024      movlw   0x01`
const BANNER = /^; ---- /; // a routine, helper, section or ORG starts

/**
 * Words per BASIC line in a listing: { device, words, unit, files: Map<lower-case file name, Map<line (1-based), words>> },
 * or null when the text is not a listing with addresses (a dsPIC listing, or a build linked with C code).
 * `unit` is the address step of one word: 2 on the PIC18 (byte addresses), 1 on the PIC16.
 */
function parseListing(text) {
  const lines = text.split(/\r?\n/);
  const head = /^; (\S+)\s+(\d+) words(?: \((\d+) bytes\))?/.exec(lines[0] || '');
  if (!head) return null;
  const unit = head[3] ? 2 : 1;
  const total = +head[2];
  const files = new Map();
  let cur = null; // { file, line } of the statement the next instructions belong to
  let prev = null; // { addr, at } the previous instruction and the statement it belongs to
  let any = false;
  const credit = (at, words) => {
    if (!at) return;
    if (!files.has(at.file)) files.set(at.file, new Map());
    const m = files.get(at.file);
    m.set(at.line, (m.get(at.line) || 0) + words);
  };
  for (const l of lines) {
    let m;
    if ((m = SRC.exec(l))) {
      cur = { file: path.basename(m[1]).toLowerCase(), line: +m[2] };
    } else if (BANNER.test(l)) {
      cur = null;
    } else if ((m = INS.exec(l))) {
      any = true;
      const addr = parseInt(m[1], 16);
      if (prev) {
        const d = (addr - prev.addr) / unit;
        credit(prev.at, Number.isInteger(d) && d >= 1 && d <= 4 ? d : 1);
      }
      prev = { addr, at: cur };
    }
  }
  if (prev) {
    const d = total - prev.addr / unit;
    credit(prev.at, Number.isInteger(d) && d >= 1 && d <= 4 ? d : 1);
  }
  return any ? { device: head[1], words: total, unit, files } : null;
}

const cache = new Map(); // path -> { mtime, size, parsed }

/** The parsed listing at `file` (cached by modification time), or null. */
function loadListing(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  const hit = cache.get(file);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.parsed && { ...hit.parsed, mtime: st.mtimeMs, file };
  let parsed = null;
  try {
    parsed = parseListing(fs.readFileSync(file, 'utf8'));
  } catch {
    /* unreadable */
  }
  cache.set(file, { mtime: st.mtimeMs, size: st.size, parsed });
  return parsed && { ...parsed, mtime: st.mtimeMs, file };
}

/**
 * The newest listing that counts the lines of `source` and is not older than it: the program's own
 * (`output/<name>.lst` or `<name>.lst`), or for a module any listing beside it, in its `output` folder or, for a module in
 * a `lib` folder, in the folder above. `listDir(dir)` gives the file names of a folder. Null when there is none.
 */
function listingFor(source, isModule, listDir) {
  let st;
  try {
    st = fs.statSync(source);
  } catch {
    return null;
  }
  const dir = path.dirname(source);
  const stem = path.basename(source).replace(/\.bas$/i, '');
  const key = path.basename(source).toLowerCase();
  const cands = [];
  if (!isModule) cands.push(path.join(dir, 'output', stem + '.lst'), path.join(dir, stem + '.lst'));
  else {
    const dirs = [dir, path.join(dir, 'output')];
    if (path.basename(dir).toLowerCase() === 'lib') dirs.push(path.dirname(dir), path.join(path.dirname(dir), 'output'));
    for (const d of dirs) for (const f of listDir(d)) if (/\.lst$/i.test(f)) cands.push(path.join(d, f));
  }
  let best = null;
  for (const c of cands) {
    const l = loadListing(c);
    if (!l || l.mtime < st.mtimeMs || !l.files.has(key)) continue;
    if (!best || l.mtime > best.mtime) best = l;
  }
  return best && { ...best, lines: best.files.get(key) };
}

module.exports = { parseListing, loadListing, listingFor };
