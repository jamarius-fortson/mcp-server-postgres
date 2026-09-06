/**
 * A small, dependency-free PostgreSQL lexer.
 *
 * The validator used to scan raw SQL with substring tests and regexes, which
 * made it trivially confusable: a semicolon inside a string literal looked like
 * statement stacking, the word TRUNCATE inside a literal looked like a
 * TRUNCATE, and a leading comment hid the real leading keyword. Tokenising
 * first removes that entire class of confusion: comments and literal bodies
 * never reach the rules.
 *
 * This is deliberately NOT a parser. It knows how to find token boundaries, not
 * how to build a syntax tree. See README "Limitations" for what that costs.
 */

export type TokenKind =
  | "word" // bare identifier or keyword
  | "qident" // "quoted identifier"
  | "string" // 'literal', E'literal', $tag$literal$tag$
  | "number"
  | "param" // $1
  | "dot"
  | "comma"
  | "lparen"
  | "rparen"
  | "semi"
  | "star"
  | "op";

export interface Token {
  kind: TokenKind;
  /** Source text of the token. For strings the body is discarded. */
  text: string;
  /** Byte offset of the token start in the original SQL. */
  start: number;
}

export class LexError extends Error {}

const isWordStart = (c: string): boolean => /[A-Za-z_]/.test(c) || c.charCodeAt(0) > 127;
const isWordChar = (c: string): boolean => /[A-Za-z0-9_$]/.test(c) || c.charCodeAt(0) > 127;

/**
 * Tokenise `sql`. Comments are dropped. String literal bodies are dropped (the
 * token records only that a literal was present).
 */
export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const c = sql[i];

    // whitespace
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v") {
      i++;
      continue;
    }

    // line comment
    if (c === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? n : nl + 1;
      continue;
    }

    // block comment (PostgreSQL nests them)
    if (c === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth > 0) throw new LexError("Unterminated block comment.");
      continue;
    }

    // dollar-quoted string: $tag$ ... $tag$  (and $$ ... $$)
    if (c === "$") {
      const tag = matchDollarTag(sql, i);
      if (tag !== null) {
        const close = sql.indexOf(tag, i + tag.length);
        if (close === -1) throw new LexError("Unterminated dollar-quoted string.");
        tokens.push({ kind: "string", text: tag, start: i });
        i = close + tag.length;
        continue;
      }
      // positional parameter $1
      if (/[0-9]/.test(sql[i + 1] ?? "")) {
        let j = i + 1;
        while (j < n && /[0-9]/.test(sql[j])) j++;
        tokens.push({ kind: "param", text: sql.slice(i, j), start: i });
        i = j;
        continue;
      }
      throw new LexError(`Unexpected '$' at position ${i}.`);
    }

    // single-quoted string, optionally E'' (backslash escapes) or U&''
    if (c === "'" || ((c === "E" || c === "e") && sql[i + 1] === "'")) {
      const start = i;
      const escapes = c !== "'";
      if (escapes) i++;
      i++; // opening quote
      while (i < n) {
        if (escapes && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      if (i > n) throw new LexError("Unterminated string literal.");
      tokens.push({ kind: "string", text: "'...'", start });
      continue;
    }

    // quoted identifier
    if (c === '"') {
      const start = i;
      i++;
      let value = "";
      let closed = false;
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        value += sql[i];
        i++;
      }
      if (!closed) throw new LexError("Unterminated quoted identifier.");
      tokens.push({ kind: "qident", text: value, start });
      continue;
    }

    // number
    if (/[0-9]/.test(c)) {
      let j = i;
      while (j < n && /[0-9._eE+-]/.test(sql[j])) {
        // stop at a '-' or '+' that is not part of an exponent
        if ((sql[j] === "-" || sql[j] === "+") && !/[eE]/.test(sql[j - 1] ?? "")) break;
        if (sql[j] === "." && sql[j + 1] === ".") break; // slice syntax
        j++;
      }
      tokens.push({ kind: "number", text: sql.slice(i, j), start: i });
      i = j;
      continue;
    }

    // word
    if (isWordStart(c)) {
      let j = i;
      while (j < n && isWordChar(sql[j])) j++;
      tokens.push({ kind: "word", text: sql.slice(i, j), start: i });
      i = j;
      continue;
    }

    const simple: Record<string, TokenKind> = {
      ".": "dot",
      ",": "comma",
      "(": "lparen",
      ")": "rparen",
      ";": "semi",
      "*": "star",
    };
    if (simple[c]) {
      tokens.push({ kind: simple[c], text: c, start: i });
      i++;
      continue;
    }

    tokens.push({ kind: "op", text: c, start: i });
    i++;
  }

  return tokens;
}

function matchDollarTag(sql: string, i: number): string | null {
  // $$ or $tag$
  let j = i + 1;
  while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j++;
  if (sql[j] === "$") return sql.slice(i, j + 1);
  return null;
}

/** Case-insensitive keyword test for a `word` token. */
export function isWord(tok: Token | undefined, ...words: string[]): boolean {
  if (!tok || tok.kind !== "word") return false;
  const t = tok.text.toUpperCase();
  return words.some((w) => w.toUpperCase() === t);
}
