// Script text → lines of tokens, `def` blocks and `fn` page functions
// (docs/design.md §6). One grammar for all of them: a definition is called
// exactly like a primitive (Steele), so the prelude and an agent's script read
// the same way.
//
//   line   := head (token)*            one step; blank lines and `# …` skipped
//   def    := "def" name (param:type)*  then its body, each line indented
//   fn     := "fn" name <js>            a page function `call` can name
//
// Tokens split on spaces. "double quotes" group (\" and \\ escape); `/re/flags`
// is a regex, `{…}` or `[…]` JSON (balanced, strings respected), `$3` / `$_` a
// step's result, `$name` a parameter, `--name` a flag, `e52` / `f1e33` a ref.

export type TokKind = "word" | "str" | "num" | "re" | "json" | "ref" | "step" | "param" | "flag";

export interface Tok {
  kind: TokKind;
  /** The token's value: the unquoted string, the regex source, the JSON text, ... */
  text: string;
  /** 1-based column of its first character. */
  col: number;
}

export interface Line {
  line: number;
  /** The whole source line, for a `rest` parameter and for the transcript. */
  src: string;
  head: Tok;
  toks: Tok[];
}

export interface Param {
  name: string;
  type: string;
  col: number;
}

export interface Def {
  name: string;
  params: Param[];
  body: Line[];
  line: number;
  /** Where it came from: "prelude" or "script". */
  origin: string;
}

export interface Fn {
  name: string;
  src: string;
  line: number;
  origin: string;
}

export interface Source {
  defs: Def[];
  fns: Fn[];
  lines: Line[];
}

export class SyntaxErr extends Error {
  readonly line: number;
  readonly col: number;
  constructor(line: number, col: number, message: string) {
    super(message);
    this.line = line;
    this.col = col;
  }
}

const KIND_OF: [RegExp, TokKind][] = [
  [/^\d+$/, "num"],
  [/^(?:f\d+)?e\d+$/, "ref"],
  [/^\$(?:\d+|_)$/, "step"],
  [/^\$[A-Za-z][\w]*$/, "param"],
  [/^--[a-z][\w-]*$/, "flag"],
];

/** The tokens of one line; a `#` that starts a token ends the line. */
export function tokenize(src: string, line: number): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const at = (msg: string, col: number) => new SyntaxErr(line, col, msg);
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i]!)) i++;
    if (i >= src.length) break;
    const col = i + 1;
    const c = src[i]!;
    if (c === "#") break;
    if (c === '"') {
      let text = "";
      for (i++; ; i++) {
        if (i >= src.length) throw at("unterminated quote", col);
        const d = src[i]!;
        if (d === '"') break;
        if (d === "\\" && (src[i + 1] === '"' || src[i + 1] === "\\")) text += src[++i];
        else text += d;
      }
      i++;
      out.push({ kind: "str", text, col });
      continue;
    }
    if (c === "{" || c === "[") {
      const end = balanced(src, i);
      if (end < 0) throw at(`unbalanced ${c}`, col);
      out.push({ kind: "json", text: src.slice(i, end), col });
      i = end;
      continue;
    }
    if (c === "/") {
      const end = regexEnd(src, i);
      if (end > 0) {
        const close = src.lastIndexOf("/", end - 1);
        const flags = src.slice(close + 1, end);
        out.push({ kind: "re", text: src.slice(i + 1, close), col });
        if (flags) out.at(-1)!.text = `${out.at(-1)!.text}\u0000${flags}`;
        i = end;
        continue;
      }
    }
    const start = i;
    while (i < src.length && !/\s/.test(src[i]!)) i++;
    const text = src.slice(start, i);
    const kind = KIND_OF.find(([re]) => re.test(text))?.[1] ?? "word";
    out.push({ kind, text, col });
  }
  return out;
}

/** End (exclusive) of the JSON value starting at `i`, or -1. */
function balanced(src: string, i: number): number {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const c = src[j]!;
    if (c === '"') {
      for (j++; j < src.length && src[j] !== '"'; j++) if (src[j] === "\\") j++;
      continue;
    }
    if (c === "{" || c === "[") depth++;
    if (c === "}" || c === "]") depth--;
    if (depth === 0) return j + 1;
  }
  return -1;
}

/** End (exclusive) of `/re/flags` starting at `i`, or -1 when it is not one (`/cart` is a word). */
function regexEnd(src: string, i: number): number {
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === "\\") {
      j++;
      continue;
    }
    if (src[j] === "/") {
      let k = j + 1;
      while (k < src.length && /[a-z]/.test(src[k]!)) k++;
      if (k < src.length && !/\s/.test(src[k]!)) return -1;
      return j > i + 1 ? k : -1;
    }
  }
  return -1;
}

/** A regex token's pattern and flags. */
export function regexOf(t: Tok): RegExp {
  const [source, flags] = t.text.split("\u0000");
  return new RegExp(source!, flags ?? "");
}

/** Script text → defs, fns and top-level lines. Throws SyntaxErr (every problem is collected by the caller). */
export function readSource(text: string, origin: string): { source: Source; errors: SyntaxErr[] } {
  const source: Source = { defs: [], fns: [], lines: [] };
  const errors: SyntaxErr[] = [];
  let open: Def | null = null;
  text.split(/\r?\n/).forEach((src, i) => {
    const line = i + 1;
    try {
      const toks = tokenize(src, line);
      if (!toks.length) return;
      const indented = /^\s/.test(src);
      const [head, ...rest] = toks as [Tok, ...Tok[]];
      if (indented) {
        if (!open)
          throw new SyntaxErr(line, head.col, "an indented line belongs to a def above it");
        open.body.push({ line, src, head, toks: rest });
        return;
      }
      open = null;
      if (head.kind === "word" && head.text === "def") {
        open = readDef(rest, line, origin);
        source.defs.push(open);
        return;
      }
      if (head.kind === "word" && head.text === "fn") {
        source.fns.push(readFn(src, rest, line, origin));
        return;
      }
      if (head.kind !== "word")
        throw new SyntaxErr(line, head.col, `a line starts with a command, not ${head.text}`);
      source.lines.push({ line, src, head, toks: rest });
    } catch (e) {
      if (!(e instanceof SyntaxErr)) throw e;
      errors.push(e);
    }
  });
  for (const d of source.defs)
    if (!d.body.length) errors.push(new SyntaxErr(d.line, 1, `def ${d.name} has no body`));
  return { source, errors };
}

const NAME = /^[a-z][\w-]*$/;

function readDef(toks: Tok[], line: number, origin: string): Def {
  const [name, ...ps] = toks;
  if (!name || name.kind !== "word" || !NAME.test(name.text))
    throw new SyntaxErr(line, name?.col ?? 4, "def needs a lower-case name");
  const params = ps.map((p) => {
    const m = /^([A-Za-z]\w*):([a-z]+)$/.exec(p.text);
    if (p.kind !== "word" || !m)
      throw new SyntaxErr(line, p.col, `a parameter is name:type, got ${p.text}`);
    return { name: m[1]!, type: m[2]!, col: p.col };
  });
  return { name: name.text, params, body: [], line, origin };
}

function readFn(src: string, toks: Tok[], line: number, origin: string): Fn {
  const [name, body] = toks;
  if (!name || name.kind !== "word" || !NAME.test(name.text))
    throw new SyntaxErr(line, name?.col ?? 3, "fn needs a lower-case name");
  if (!body) throw new SyntaxErr(line, src.length + 1, `fn ${name.text} needs its JavaScript`);
  return {
    name: name.text,
    src: body.kind === "str" ? body.text : src.slice(body.col - 1).trim(),
    line,
    origin,
  };
}
