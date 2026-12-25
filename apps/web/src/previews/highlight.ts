/**
 * Resaltado básico de código para el visor (change 13). Solo trocea el texto en fragmentos con una
 * clase (comentario, cadena, número, palabra clave); la vista los pinta como nodos de texto de
 * React, nunca como HTML. Heurístico y acotado: con textos grandes no se resalta.
 */
export type TokenKind = 'comment' | 'string' | 'number' | 'keyword' | 'plain';

export interface Token {
  kind: TokenKind;
  text: string;
}

/** Por encima de esto, texto plano (el resaltado es O(n) pero crea muchos nodos). */
export const HIGHLIGHT_MAX_CHARS = 200_000;

const KEYWORDS = new Set(
  (
    'abstract as async await break case catch class const continue def default del delete do elif ' +
    'else enum export extends false final finally fn for from func function go if impl import in ' +
    'instanceof interface is let match module mut new nil none null package private protected ' +
    'pub public return self static struct super switch this throw true try type typeof undefined ' +
    'use var void while with yield True False None SELECT FROM WHERE INSERT UPDATE DELETE CREATE ' +
    'TABLE JOIN AND OR NOT NULL select from where insert update delete create table join and or not'
  ).split(' '),
);

const HASH_COMMENT = new Set([
  'py',
  'rb',
  'sh',
  'bash',
  'zsh',
  'yml',
  'yaml',
  'toml',
  'ini',
  'env',
  'dockerfile',
]);
const CODE = new Set([
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'json',
  'css',
  'scss',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'php',
  'sh',
  'bash',
  'zsh',
  'sql',
  'yml',
  'yaml',
  'toml',
  'swift',
  'lua',
  'dart',
  'ini',
  'env',
  'dockerfile',
  'html',
  'htm',
  'xml',
  'vue',
  'svelte',
]);

export function isCode(ext: string): boolean {
  return CODE.has(ext);
}

/** Trocea `text` según la extensión. Sin extensión de código, un único fragmento plano. */
export function highlight(text: string, ext: string): Token[] {
  if (!CODE.has(ext) || text.length > HIGHLIGHT_MAX_CHARS) return [{ kind: 'plain', text }];
  const hash = HASH_COMMENT.has(ext);
  const sqlDash = ext === 'sql' || ext === 'lua';
  const markup =
    ext === 'html' || ext === 'htm' || ext === 'xml' || ext === 'vue' || ext === 'svelte';
  const out: Token[] = [];
  let plain = '';
  const push = (kind: TokenKind, t: string) => {
    if (plain) {
      out.push({ kind: 'plain', text: plain });
      plain = '';
    }
    out.push({ kind, text: t });
  };
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    const two = text.slice(i, i + 2);
    let end = -1;
    let kind: TokenKind | null = null;
    if (markup && text.startsWith('<!--', i)) {
      const close = text.indexOf('-->', i + 4);
      end = close < 0 ? n : close + 3;
      kind = 'comment';
    } else if (!markup && !hash && two === '//') {
      const nl = text.indexOf('\n', i);
      end = nl < 0 ? n : nl;
      kind = 'comment';
    } else if (!markup && !hash && two === '/*') {
      const close = text.indexOf('*/', i + 2);
      end = close < 0 ? n : close + 2;
      kind = 'comment';
    } else if ((hash && ch === '#') || (sqlDash && two === '--')) {
      const nl = text.indexOf('\n', i);
      end = nl < 0 ? n : nl;
      kind = 'comment';
    } else if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < n && text[j] !== ch && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      end = Math.min(n, j + 1);
      kind = 'string';
    } else if (/[0-9]/.test(ch) && (i === 0 || !/[\w$]/.test(text[i - 1]!))) {
      const m = /^(0x[0-9a-fA-F_]+|\d[\d_]*(\.\d+)?([eE][+-]?\d+)?)/.exec(text.slice(i, i + 64));
      if (m) {
        end = i + m[0].length;
        kind = 'number';
      }
    } else if (/[A-Za-z_$]/.test(ch) && (i === 0 || !/[\w$]/.test(text[i - 1]!))) {
      const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 128))!;
      end = i + m[0].length;
      kind = KEYWORDS.has(m[0]) ? 'keyword' : null;
      if (!kind) {
        plain += m[0];
        i = end;
        continue;
      }
    }
    if (kind && end > i) {
      push(kind, text.slice(i, end));
      i = end;
    } else {
      plain += ch;
      i++;
    }
  }
  if (plain) out.push({ kind: 'plain', text: plain });
  return out;
}
