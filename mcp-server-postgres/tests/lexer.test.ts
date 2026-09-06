/**
 * The lexer is what makes the validator hard to fool, so it gets tested on the
 * confusions the old substring scanner fell for.
 */
import { LexError, tokenize } from "../src/sql-lexer.js";

const kinds = (sql: string) => tokenize(sql).map((t) => t.kind);
const words = (sql: string) =>
  tokenize(sql)
    .filter((t) => t.kind === "word")
    .map((t) => t.text);

describe("comments", () => {
  it("drops line comments", () => {
    expect(words("SELECT id -- DROP TABLE users\nFROM public.t")).toEqual([
      "SELECT",
      "id",
      "FROM",
      "public",
      "t",
    ]);
  });

  it("drops block comments", () => {
    expect(words("SELECT /* DELETE */ id FROM public.t")).toEqual([
      "SELECT",
      "id",
      "FROM",
      "public",
      "t",
    ]);
  });

  it("handles nested block comments the way PostgreSQL does", () => {
    expect(words("SELECT /* a /* b */ c */ id FROM public.t")).toEqual([
      "SELECT",
      "id",
      "FROM",
      "public",
      "t",
    ]);
  });

  it("rejects an unterminated block comment", () => {
    expect(() => tokenize("SELECT id /* nope")).toThrow(LexError);
  });

  it("keeps a comment at the very start from hiding the leading keyword", () => {
    expect(words("/* x */ DELETE FROM public.t")[0]).toBe("DELETE");
  });
});

describe("string literals", () => {
  it("does not leak literal contents as words", () => {
    expect(words("SELECT id FROM public.t WHERE a = 'DROP TABLE x'")).toEqual([
      "SELECT",
      "id",
      "FROM",
      "public",
      "t",
      "WHERE",
      "a",
    ]);
  });

  it("handles doubled quotes inside a literal", () => {
    expect(kinds("SELECT 'it''s fine' AS x")).toEqual(["word", "string", "word", "word"]);
  });

  it("handles E'' escapes", () => {
    expect(kinds("SELECT E'a\\'b' AS x")).toEqual(["word", "string", "word", "word"]);
  });

  it("handles dollar quoting", () => {
    expect(kinds("SELECT $tag$ ; DROP $tag$ AS x")).toEqual(["word", "string", "word", "word"]);
  });

  it("handles anonymous dollar quoting", () => {
    expect(kinds("SELECT $$ ; $$ AS x")).toEqual(["word", "string", "word", "word"]);
  });

  it("rejects an unterminated dollar-quoted string", () => {
    expect(() => tokenize("SELECT $tag$ oops")).toThrow(LexError);
  });

  it("a semicolon inside a literal is not a statement separator", () => {
    expect(kinds("SELECT 'a;b'").filter((k) => k === "semi")).toHaveLength(0);
  });
});

describe("identifiers and parameters", () => {
  it("reads quoted identifiers without their quotes", () => {
    const toks = tokenize('SELECT "Mixed Case" FROM public."T"');
    expect(toks.filter((t) => t.kind === "qident").map((t) => t.text)).toEqual(["Mixed Case", "T"]);
  });

  it("handles doubled quotes inside a quoted identifier", () => {
    expect(tokenize('SELECT "a""b"')[1].text).toBe('a"b');
  });

  it("rejects an unterminated quoted identifier", () => {
    expect(() => tokenize('SELECT "oops')).toThrow(LexError);
  });

  it("reads positional parameters", () => {
    const toks = tokenize("SELECT id FROM public.t WHERE a = $1 AND b = $12");
    expect(toks.filter((t) => t.kind === "param").map((t) => t.text)).toEqual(["$1", "$12"]);
  });

  it("splits qualified names into word dot word", () => {
    expect(kinds("SELECT a FROM public.users")).toEqual([
      "word",
      "word",
      "word",
      "word",
      "dot",
      "word",
    ]);
  });
});

describe("operators and numbers", () => {
  it("marks a bare star", () => {
    expect(kinds("SELECT * FROM public.t")[1]).toBe("star");
  });

  it("reads numbers including decimals", () => {
    const toks = tokenize("SELECT 1, 2.5, 1e3");
    expect(toks.filter((t) => t.kind === "number").map((t) => t.text)).toEqual(["1", "2.5", "1e3"]);
  });

  it("does not swallow a following minus as part of a number", () => {
    expect(kinds("SELECT 1-2")).toEqual(["word", "number", "op", "number"]);
  });
});
