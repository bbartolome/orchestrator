// Code graph indexer (U12; spec 8.2, 8.3, 10.5). Pure: no I/O, no clock, no model call, no network. It turns repo-relative file
// contents into a fact graph. The fact graph depends only on the set of files, not on their order.
//
// LIMITS (deliberate):
// (1) JavaScript only (.js, .mjs, .cjs). Other files get File facts only.
// (2) The lexer is not a parser: no TypeScript, no JSX; a regex literal can confuse it; declarations are found only at brace depth 0.
// (2b) The lexer counts (), [] and {} depth; a declaration is found only at depth 0. An unterminated string ends at its line end,
//     and a backtick inside a template's ${} ends the template early. export default someIdentifier gives no exports fact.
// (3) A symbol's testCount is a heuristic: a TestFile that imports the symbol's file and contains the name as a whole identifier.
//     The match runs on the raw text, so a name in a comment or a string counts too.
// (4) Dynamic import() and computed require() are not followed.
// (5) The engine does not call update on a file change yet; the caller does (spec 10.5 bullet 4 is a recorded limit of U12).

import { makeGraph } from './code-graph.js';

export const INDEXED_EXTENSIONS = Object.freeze(['.js', '.mjs', '.cjs']);

// A repo-relative POSIX path. TypeError for an absolute path, a backslash, or an empty, "." or ".." segment.
export function normalizePath(p) {
  if (typeof p !== 'string' || p === '') throw new TypeError('path is a non-empty string');
  if (p.startsWith('/') || p.includes('\\')) throw new TypeError('path is repo-relative and POSIX');
  if (p.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) throw new TypeError('path has an empty, "." or ".." segment');
  return p;
}

// The fact graph of a set of files: { path, content } with a string content. A duplicate path is a TypeError.
export function indexFiles(files, { source }) {
  if (!Array.isArray(files)) throw new TypeError('files is an array');
  const contents = new Map();
  for (const file of files) {
    if (file === null || typeof file !== 'object' || typeof file.content !== 'string') {
      throw new TypeError('a file is { path, content } with a string content');
    }
    const path = normalizePath(file.path);
    if (contents.has(path)) throw new TypeError(`duplicate path: ${path}`);
    contents.set(path, file.content);
  }
  return makeGraph({ name: 'fact', kind: 'fact', source, triples: factsFor(contents) });
}

// An empty index for a source label: no files and an empty fact graph.
export function createIndex(source) {
  return Object.freeze({ source, files: new Map(), graph: indexFiles([], { source }) });
}

// The index after a batch of changes ({ path, content }; content null deletes). Returns a new state and does not change the input.
// The graph is built from the final set of files, so its revision is the one indexFiles gives for that set.
export function applyChanges(index, changes) {
  if (index === null || typeof index !== 'object' || !(index.files instanceof Map)) throw new TypeError('index is an index state');
  if (!Array.isArray(changes)) throw new TypeError('changes is an array');
  const files = new Map(index.files);
  const seen = new Set();
  for (const change of changes) {
    if (change === null || typeof change !== 'object') throw new TypeError('a change is { path, content }');
    const path = normalizePath(change.path);
    if (seen.has(path)) throw new TypeError(`duplicate path in changes: ${path}`);
    seen.add(path);
    if (change.content === null) {
      if (!files.has(path)) throw new TypeError(`cannot delete an absent path: ${path}`);
      files.delete(path);
    } else if (typeof change.content === 'string') files.set(path, change.content);
    else throw new TypeError('content is a string, or null to delete');
  }
  const graph = indexFiles([...files].map(([path, content]) => ({ path, content })), { source: index.source });
  return Object.freeze({ source: index.source, files, graph });
}

// ---- Lexer (limit 2) ----

const ID_START = /[\p{ID_Start}$_]/u;
const ID_PART = /[\p{ID_Continue}$‌‍]/u;
const OPENERS = '({[', CLOSERS = ')}]';

// True for a JavaScript identifier name, with the same character classes as the lexer, so a name the indexer declares can be located.
export function isIdentifierName(name) {
  if (typeof name !== 'string' || name === '') return false;
  const [first, ...rest] = [...name];
  return ID_START.test(first) && rest.every((c) => ID_PART.test(c));
}

// Tokens are { kind: 'ident' | 'str' | 'num' | 'tmpl' | 'punct', value, depth }. depth is the bracket depth outside any bracket the
// token opens or closes. Comments are skipped; a template is one token; a string ends at its quote or at a line end.
function tokenize(text) {
  const tokens = [];
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    let j = i + 1;
    if (c === '/' && n === '/') {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
    } else if (c === '/' && n === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else if (/\s/.test(c)) {
      i = j;
    } else if (c === '"' || c === "'") {
      let value = '';
      for (; j < text.length && text[j] !== c && text[j] !== '\n'; j += text[j] === '\\' ? 2 : 1) {
        value += text[j] === '\\' ? (text[j + 1] ?? '') : text[j];
      }
      tokens.push({ kind: 'str', value, depth });
      i = j + 1;
    } else if (c === '`') {
      while (j < text.length && text[j] !== '`') j += text[j] === '\\' ? 2 : 1;
      tokens.push({ kind: 'tmpl', value: '', depth });
      i = j + 1;
    } else if (ID_START.test(c)) {
      while (j < text.length && ID_PART.test(text[j])) j++;
      tokens.push({ kind: 'ident', value: text.slice(i, j), depth });
      i = j;
    } else if (/[0-9]/.test(c)) {
      while (j < text.length && /[0-9A-Za-z_.]/.test(text[j])) j++;
      tokens.push({ kind: 'num', value: '', depth });
      i = j;
    } else {
      if (CLOSERS.includes(c) && depth > 0) depth--;
      tokens.push({ kind: 'punct', value: c, depth });
      if (OPENERS.includes(c)) depth++;
      i = j;
    }
  }
  return tokens;
}

const isWord = (t, word) => t?.kind === 'ident' && t.value === word, isPunct = (t, mark) => t?.kind === 'punct' && t.value === mark;

// A keyword after one of these leaves an expression open, so it is no statement start (const f = function g() {}).
const EXPRESSION_WORDS = new Set(['return', 'typeof', 'await', 'yield', 'new', 'void', 'delete', 'in', 'of', 'instanceof', 'case', 'throw', 'extends']);
const DECL_WORDS = new Set(['function', 'class', 'const', 'let', 'var']);
const STATEMENT_WORDS = new Set([...DECL_WORDS, 'import', 'export']);

// True when the token at i starts a statement: nothing comes before it, or a token that can end one. A leading async is skipped.
function startsStatement(tokens, i) {
  let j = i - 1;
  while (isWord(tokens[j], 'async')) j--;
  const t = tokens[j];
  if (t === undefined) return true;
  if (t.kind === 'punct') return ';)]}'.includes(t.value);
  return t.kind !== 'ident' || !EXPRESSION_WORDS.has(t.value);
}

// The names a const, let or var statement declares, from its keyword. Each depth-0 comma starts another declarator.
// A destructuring pattern declares no name (not in the brief).
function declaratorNames(tokens, i) {
  const names = [];
  let expectName = true;
  for (let j = i + 1; j < tokens.length; j++) {
    const u = tokens[j];
    const ends = isPunct(u, ';') || (!expectName && u.kind === 'ident' && STATEMENT_WORDS.has(u.value) && startsStatement(tokens, j));
    if (u.depth === 0 && ends) break;
    if (expectName) {
      if (u.kind === 'ident') names.push(u.value);
      else if (!isPunct(u, '{') && !isPunct(u, '[')) break;
      expectName = false;
    } else if (u.depth === 0 && isPunct(u, ',')) expectName = true;
  }
  return names;
}

// Top-level declarations: { name, keyword } for each function, class, const, let or var at depth 0 that starts a statement.
function declarations(tokens) {
  const found = [];
  tokens.forEach((t, i) => {
    if (t.kind !== 'ident' || t.depth !== 0 || !DECL_WORDS.has(t.value) || !startsStatement(tokens, i)) return;
    if (t.value === 'const' || t.value === 'let' || t.value === 'var') {
      for (const name of declaratorNames(tokens, i)) found.push({ name, keyword: i });
      return;
    }
    const name = tokens[isPunct(tokens[i + 1], '*') ? i + 2 : i + 1];
    if (name?.kind === 'ident' && name.value !== 'extends') found.push({ name: name.value, keyword: i });
  });
  return found;
}

// True when a declaration keyword follows export, with default or async between them.
function isExported(tokens, keyword) {
  let j = keyword - 1;
  while (isWord(tokens[j], 'async') || isWord(tokens[j], 'default')) j--;
  return isWord(tokens[j], 'export');
}

// The local names of export { a, b as c }. A list followed by `from` re-exports and names no local symbol.
function exportListNames(tokens) {
  const names = [];
  tokens.forEach((t, i) => {
    if (!isWord(t, 'export') || t.depth !== 0 || !isPunct(tokens[i + 1], '{')) return;
    let close = i + 2;
    while (close < tokens.length && !(isPunct(tokens[close], '}') && tokens[close].depth === 0)) close++;
    if (isWord(tokens[close + 1], 'from')) return;
    for (let j = i + 2; j < close; j++) if (tokens[j].kind === 'ident' && (j === i + 2 || isPunct(tokens[j - 1], ','))) names.push(tokens[j].value);
  });
  return names;
}

// The specifier after `from` at depth 0, scanning until the statement ends. Null when there is none.
function fromSpecifier(tokens, start) {
  for (let j = start; j < tokens.length; j++) {
    const u = tokens[j];
    if (u.depth === 0 && (isPunct(u, ';') || (u.kind === 'ident' && u.value !== 'from' && STATEMENT_WORDS.has(u.value)))) return null;
    if (u.kind === 'str') return null;
    if (u.depth === 0 && isWord(u, 'from') && tokens[j + 1]?.kind === 'str') return tokens[j + 1].value;
  }
  return null;
}

// The import link specifiers in the order written: import and export-from forms, and a top-level require('m').
function linkSpecifiers(tokens) {
  const specs = [];
  tokens.forEach((t, i) => {
    if (t.kind !== 'ident' || t.depth !== 0) return;
    const next = tokens[i + 1];
    if ((t.value === 'import' || t.value === 'export') && startsStatement(tokens, i)) {
      const spec = t.value === 'import' && next?.kind === 'str' ? next.value : fromSpecifier(tokens, i + 1);
      if (spec !== null) specs.push(spec);
    } else if (t.value === 'require' && isPunct(next, '(') && tokens[i + 2]?.kind === 'str' && isPunct(tokens[i + 3], ')')
      && !isPunct(tokens[i - 1], '.')) {
      specs.push(tokens[i + 2].value);
    }
  });
  return specs;
}

// What one file contributes: its declared names, the exported ones, and its specifiers. Only JavaScript is analysed.
function analyze(file, text) {
  if (!INDEXED_EXTENSIONS.some((ext) => file.endsWith(ext))) return { isJs: false, isTest: false, names: [], exported: new Set(), specs: [] };
  const tokens = tokenize(text);
  const decls = declarations(tokens);
  const names = [...new Set(decls.map((d) => d.name))];
  const exported = new Set(decls.filter((d) => isExported(tokens, d.keyword)).map((d) => d.name));
  for (const name of exportListNames(tokens)) {
    if (names.includes(name)) exported.add(name);
  }
  const specs = linkSpecifiers(tokens);
  return { isJs: true, isTest: specs.includes('node:test'), names, exported, specs };
}

// ---- Facts ----

const fileNode = (file) => `file:${file}`;
const symbolNode = (file, name) => `symbol:${file}#${name}`;
const isRelative = (spec) => spec.startsWith('./') || spec.startsWith('../');

// The file a relative specifier names, from the importing file's directory: the exact path, then + .js, .mjs, .cjs, /index.js.
// Null when none is in the set, or when the specifier leaves the repo.
function resolveRelative(from, spec, contents) {
  const dirs = from.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg !== '..') dirs.push(seg);
    else if (dirs.length > 0) dirs.pop();
    else return null;
  }
  const base = dirs.join('/');
  if (base === '') return null;
  return [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}/index.js`].find((c) => contents.has(c)) ?? null;
}

// The name as a whole identifier in a text (limit 3: a heuristic).
function identifierPattern(name) {
  const escaped = name.replace(/\$/g, '\\$');
  return new RegExp(`(?<![\\p{ID_Continue}$])${escaped}(?![\\p{ID_Continue}$])`, 'u');
}

function addToSet(map, key, value) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

// The fact triples for a set of files (path -> content). Every count is written, 0 included.
function factsFor(contents) {
  const facts = [];
  const add = (s, p, o) => facts.push({ s, p, o });
  const info = new Map([...contents].map(([file, text]) => [file, analyze(file, text)]));
  const importers = new Map(); // file -> Set of other files that import it
  const testers = new Map(); // file -> Set of TestFiles that import it
  for (const [file, a] of info) {
    const node = fileNode(file);
    for (const spec of a.specs) {
      const target = isRelative(spec) ? resolveRelative(file, spec, contents) : null;
      if (!isRelative(spec)) add(node, spec.startsWith('.') ? 'importsUnresolved' : 'importsExternal', spec);
      else if (target === null) add(node, 'importsUnresolved', spec);
      else {
        add(node, 'imports', fileNode(target));
        if (target !== file) addToSet(importers, target, file);
        if (a.isTest) {
          add(node, 'tests', fileNode(target));
          addToSet(testers, target, file);
        }
      }
    }
  }
  for (const [file, a] of info) {
    const node = fileNode(file);
    const testFiles = testers.get(file) ?? new Set();
    add(node, 'isA', 'File');
    if (a.isJs) add(node, 'isA', 'JsFile');
    if (a.isTest) add(node, 'isA', 'TestFile');
    add(node, 'fanIn', (importers.get(file) ?? new Set()).size);
    add(node, 'testCount', testFiles.size);
    for (const name of a.names) {
      const sym = symbolNode(file, name);
      const pattern = identifierPattern(name);
      add(node, 'declares', sym);
      add(sym, 'isA', 'Symbol');
      add(sym, 'testCount', [...testFiles].filter((t) => pattern.test(contents.get(t))).length);
      if (a.exported.has(name)) add(node, 'exports', sym);
    }
  }
  return facts;
}
