/**
 * @fileoverview Markdown tokenizer and ANSI terminal renderer for `--markdown` output.
 * @packageDocumentation
 *
 * Tokenizes markdown with `marked` and renders the token stream to ANSI-colored
 * terminal text that mirrors Claude Code's terminal markdown rendering (dark theme).
 *
 * Layout rules:
 * - There is no left/right padding. Every block is laid out for the available width
 *   (terminal columns minus a 1-column safety margin) and never exceeds it.
 * - Containers (lists, blockquotes) render their children at a reduced width and then
 *   prefix every line, so hanging indents stay aligned at any nesting depth.
 * - Text is wrapped with `wrap-ansi` (ANSI/OSC-8 aware, hard-wraps over-long words such
 *   as URLs) and measured with `string-width` (CJK, emoji, combining marks).
 * - Tables use box-drawing borders. Columns shrink and cells wrap to fit; when a table
 *   cannot fit sensibly (too narrow, or rows would get too tall) it falls back to a
 *   vertical `Header: value` layout, which works at any width.
 * - Output is buffered and rendered once at end-of-run (no streaming).
 */

import { stripVTControlCharacters } from "node:util";
import chalk from "chalk";
import hljs from "highlight.js";
import { marked, type Token, type Tokens } from "marked";
import stringWidth from "string-width";
import supportsHyperlinks from "supports-hyperlinks";
import wrapAnsi from "wrap-ansi";

/** Columns left unused at the right edge so the cursor never auto-wraps. */
export const RIGHT_MARGIN = 1;

/** Tables whose wrapped rows would exceed this many lines use the vertical layout. */
const MAX_ROW_LINES = 4;

/** Longest word a table column is forced to keep unbroken before hard-wrapping. */
const MAX_MIN_COLUMN_WIDTH = 20;

/** Maximum width of the top/bottom border of a code block. */
const CODE_BORDER_MAX = 60;

/** Options for {@link renderMarkdownToAnsi}. */
export interface RenderOptions {
  /** Total columns the output may use. Defaults to {@link contentWidth}. */
  width?: number;
  /** Emit OSC-8 hyperlinks. Defaults to auto-detection of terminal support. */
  hyperlinks?: boolean;
}

/**
 * Terminal width in columns. Falls back to `$COLUMNS`, then 80, when stdout is
 * not a TTY (e.g. piped output).
 */
export function terminalWidth(): number {
  const columns = process.stdout?.columns;
  if (typeof columns === "number" && columns > 0) {
    return columns;
  }
  const fromEnv = Number.parseInt(process.env["COLUMNS"] ?? "", 10);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 80;
}

/** Width available for content: the terminal width minus the safety margin. */
export function contentWidth(): number {
  return Math.max(1, terminalWidth() - RIGHT_MARGIN);
}

/**
 * Claude Code dark theme RGB values used as the base palette for markdown
 * element styling.
 */
const palette = {
  body: [255, 255, 255] as const,
  heading: [37, 99, 235] as const,
  strong: [255, 255, 255] as const,
  em: [177, 185, 249] as const,
  codespan: [22, 163, 74] as const,
  code: [153, 153, 153] as const,
  blockquote: [153, 153, 153] as const,
  blockquoteBar: [102, 102, 102] as const,
  hyperlink: [215, 119, 87] as const,
  hr: [102, 102, 102] as const,
  tableBorder: [102, 102, 102] as const,
  listMarker: [8, 145, 178] as const,

  // Syntax highlighting (Claude Code dark theme)
  keyword: [86, 156, 214] as const, // #569CD6
  string: [206, 145, 120] as const, // #CE9178
  comment: [106, 153, 85] as const, // #6A9955
  function: [220, 220, 170] as const, // #DCDCAA
  number: [181, 206, 168] as const, // #B5CEA8
  operator: [212, 212, 212] as const, // #D4D4D4
  variable: [156, 220, 254] as const, // #9CDCFE
  literal: [86, 156, 214] as const, // #569CD6
  tag: [78, 201, 176] as const, // #4EC9B0
  attr: [156, 220, 254] as const, // #9CDCFE
  builtin: [220, 220, 170] as const, // #DCDCAA
  params: [156, 220, 254] as const, // #9CDCFE
  class: [78, 201, 176] as const, // #4EC9B0
  regexp: [206, 145, 120] as const, // #CE9178
  meta: [156, 220, 254] as const, // #9CDCFE
  symbol: [220, 220, 170] as const, // #DCDCAA
} as const;

function ansi(color: (typeof palette)[keyof typeof palette]): ReturnType<typeof chalk.rgb> {
  const [r, g, b] = color;
  return chalk.rgb(r, g, b);
}

const styles = {
  body: ansi(palette.body),
  heading: ansi(palette.heading).bold,
  headingTop: ansi(palette.heading).bold.italic.underline,
  strong: ansi(palette.strong).bold,
  em: ansi(palette.em).italic,
  del: chalk.strikethrough,
  codespan: ansi(palette.codespan),
  code: ansi(palette.code),
  blockquote: ansi(palette.blockquote).dim,
  blockquoteBar: ansi(palette.blockquoteBar).dim,
  hyperlink: ansi(palette.hyperlink),
  hyperlinkUrl: ansi(palette.hyperlink).dim,
  hr: ansi(palette.hr),
  tableBorder: ansi(palette.tableBorder),
  listMarker: ansi(palette.listMarker),

  // Syntax highlighting styles
  keyword: ansi(palette.keyword),
  string: ansi(palette.string),
  comment: ansi(palette.comment).italic,
  function: ansi(palette.function),
  number: ansi(palette.number),
  operator: ansi(palette.operator),
  variable: ansi(palette.variable),
  literal: ansi(palette.literal),
  tag: ansi(palette.tag),
  attr: ansi(palette.attr),
  builtin: ansi(palette.builtin),
  params: ansi(palette.params),
  class: ansi(palette.class),
  regexp: ansi(palette.regexp),
  meta: ansi(palette.meta).dim,
  symbol: ansi(palette.symbol),
} as const;

const EOL = "\n";
const BLANK = EOL + EOL;
const BLOCKQUOTE_BAR = "▌";

type Style = (text: string) => string;

interface RenderContext {
  /** Columns available to the block being rendered. Always >= 1. */
  readonly width: number;
  /** Base text style (body color, or dimmed inside blockquotes). */
  readonly style: Style;
  /** List nesting depth, used to pick ordered-list label styles. */
  readonly depth: number;
  /** Whether to emit OSC-8 hyperlinks. */
  readonly hyperlinks: boolean;
}

/** Returns a context with `by` fewer columns (never below 1). */
function narrow(
  ctx: RenderContext,
  by: number,
  overrides: Partial<RenderContext> = {},
): RenderContext {
  return { ...ctx, width: Math.max(1, ctx.width - by), ...overrides };
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#x27;": "'",
};

/** marked HTML-escapes inline text tokens; undo that for terminal output. */
function decodeEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39|#x27);/g, (match) => ENTITIES[match] ?? match);
}

/** ANSI-aware wrap that hard-breaks words longer than the width. */
function wrap(
  text: string,
  width: number,
  options: { trim?: boolean; wordWrap?: boolean } = {},
): string {
  return wrapAnsi(text, Math.max(1, width), { hard: true, trim: true, ...options });
}

/** Pads already-rendered content to a target width, respecting alignment. */
function padAligned(
  content: string,
  displayWidth: number,
  targetWidth: number,
  align: "left" | "center" | "right" | null | undefined,
): string {
  const padding = Math.max(0, targetWidth - displayWidth);
  if (align === "center") {
    const leftPad = Math.floor(padding / 2);
    return " ".repeat(leftPad) + content + " ".repeat(padding - leftPad);
  }
  if (align === "right") {
    return " ".repeat(padding) + content;
  }
  return content + " ".repeat(padding);
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function toLetters(n: number): string {
  if (n <= 0) {
    return String(n);
  }
  let result = "";
  let value = n;
  while (value > 0) {
    value -= 1;
    result = String.fromCharCode(97 + (value % 26)) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

function toRoman(n: number): string {
  if (n <= 0 || n >= 4000) {
    return String(n);
  }
  const numerals: ReadonlyArray<readonly [number, string]> = [
    [1000, "m"],
    [900, "cm"],
    [500, "d"],
    [400, "cd"],
    [100, "c"],
    [90, "xc"],
    [50, "l"],
    [40, "xl"],
    [10, "x"],
    [9, "ix"],
    [5, "v"],
    [4, "iv"],
    [1, "i"],
  ];
  let result = "";
  let value = n;
  for (const [amount, symbol] of numerals) {
    while (value >= amount) {
      result += symbol;
      value -= amount;
    }
  }
  return result;
}

/** Ordered-list label by nesting depth: 1. -> a. -> i. -> 1. */
function orderedLabel(n: number, depth: number): string {
  if (depth === 1) {
    return toLetters(n);
  }
  if (depth === 2) {
    return toRoman(n);
  }
  return String(n);
}

// ---------------------------------------------------------------------------
// Inline rendering (no wrapping; blocks wrap the combined result)
// ---------------------------------------------------------------------------

function renderInline(tokens: readonly Token[] | undefined, ctx: RenderContext): string {
  return (tokens ?? []).map((token) => renderInlineToken(token, ctx)).join("");
}

function osc8(text: string, url: string): string {
  return `\u001B]8;;${url}\u0007${text}\u001B]8;;\u0007`;
}

function renderLink(token: Tokens.Link, ctx: RenderContext): string {
  const href = decodeEntities(token.href);
  const text = renderInline(token.tokens, ctx);
  const plain = stripVTControlCharacters(text);
  const sameAsHref = plain === "" || plain === href || plain === href.replace(/^mailto:/, "");

  if (ctx.hyperlinks) {
    return styles.hyperlink(osc8(sameAsHref ? href : text, href));
  }
  if (sameAsHref) {
    return styles.hyperlink(href);
  }
  return styles.hyperlink(text) + styles.hyperlinkUrl(` (${href})`);
}

function renderInlineToken(token: Token, ctx: RenderContext): string {
  switch (token.type) {
    case "text": {
      const text = token as Tokens.Text;
      if (text.tokens) {
        return renderInline(text.tokens, ctx);
      }
      // A soft line break is whitespace in markdown; let wrapping decide.
      return decodeEntities(text.text).replace(/\n/g, " ");
    }
    case "escape":
      return decodeEntities((token as Tokens.Escape).text);
    case "strong":
      return styles.strong(renderInline((token as Tokens.Strong).tokens, ctx));
    case "em":
      return styles.em(renderInline((token as Tokens.Em).tokens, ctx));
    case "del":
      return styles.del(renderInline((token as Tokens.Del).tokens, ctx));
    case "codespan":
      return styles.codespan(decodeEntities((token as Tokens.Codespan).text));
    case "link":
      return renderLink(token as Tokens.Link, ctx);
    case "image": {
      const image = token as Tokens.Image;
      const label = decodeEntities(image.text) || decodeEntities(image.href);
      return styles.hyperlink(`[image: ${label}]`);
    }
    case "br":
      return EOL;
    case "html":
      return /^<br\s*\/?>$/i.test((token as Tokens.HTML).text.trim()) ? EOL : "";
    default: {
      const generic = token as Tokens.Generic;
      if (generic.tokens) {
        return renderInline(generic.tokens, ctx);
      }
      return typeof generic.text === "string" ? decodeEntities(generic.text) : "";
    }
  }
}

// ---------------------------------------------------------------------------
// Block rendering. Every renderer returns text without a trailing newline and
// guarantees no line is wider than ctx.width.
// ---------------------------------------------------------------------------

function renderBlocks(tokens: readonly Token[], ctx: RenderContext, separator: string): string {
  const parts: string[] = [];
  for (const token of tokens) {
    const rendered = renderBlock(token, ctx);
    if (rendered !== "") {
      parts.push(rendered);
    }
  }
  return parts.join(separator);
}

function renderBlock(token: Token, ctx: RenderContext): string {
  switch (token.type) {
    case "space":
    case "def":
      return "";

    case "paragraph":
    case "text": {
      const block = token as Tokens.Paragraph | Tokens.Text;
      const inner = block.tokens ? renderInline(block.tokens, ctx) : decodeEntities(block.text);
      return inner === "" ? "" : ctx.style(wrap(inner, ctx.width));
    }

    case "heading": {
      const heading = token as Tokens.Heading;
      const inner = renderInline(heading.tokens, ctx);
      const style = heading.depth === 1 ? styles.headingTop : styles.heading;
      return inner === "" ? "" : style(wrap(inner, ctx.width));
    }

    case "code":
      return renderCode(token as Tokens.Code, ctx);

    case "blockquote": {
      const quote = token as Tokens.Blockquote;
      const inner = renderBlocks(quote.tokens, narrow(ctx, 2, { style: styles.blockquote }), BLANK);
      const bar = styles.blockquoteBar(BLOCKQUOTE_BAR);
      return inner
        .split(EOL)
        .map((line) => (line === "" ? bar : `${bar} ${line}`))
        .join(EOL);
    }

    case "list":
      return renderList(token as Tokens.List, ctx);

    case "hr":
      return styles.hr("─".repeat(ctx.width));

    case "table":
      return renderTable(token as Tokens.Table, ctx);

    case "html": {
      const html = (token as Tokens.HTML).text.replace(/<!--[\s\S]*?-->/g, "").trim();
      return html === "" ? "" : ctx.style(wrap(html, ctx.width));
    }

    default: {
      const inner = renderInlineToken(token, ctx);
      return inner === "" ? "" : ctx.style(wrap(inner, ctx.width));
    }
  }
}

function renderCode(token: Tokens.Code, ctx: RenderContext): string {
  const innerWidth = Math.max(1, ctx.width - 2); // room for "│ "
  const lang = (token.lang ?? "").split(/\s+/)[0] ?? "";
  const label = /^[\w.+#-]{1,16}$/.test(lang) ? ` ${lang} ` : "";

  // Syntax-highlight the whole block, then split into lines for wrapping.
  const highlighted =
    lang === ""
      ? { value: token.text }
      : (() => {
          const origError = console.error;
          console.error = () => {};
          try {
            return hljs.highlight(token.text, { language: lang });
          } finally {
            console.error = origError;
          }
        })();
  const segments = parseHighlightedHtml(highlighted.value);
  const full = segments.map((seg) => (seg.style ? seg.style(seg.text) : seg.text)).join("");

  const body = full
    .split(EOL)
    .flatMap((line) =>
      wrapAnsi(line, innerWidth, { hard: true, wordWrap: false, trim: false }).split(EOL),
    )
    .map((line) => styles.code(`│ ${line}`));

  const borderLength = Math.min(ctx.width, CODE_BORDER_MAX);
  const top =
    label !== "" && borderLength >= label.length + 3
      ? "┌─" + label + "─".repeat(borderLength - 2 - label.length)
      : "┌" + "─".repeat(borderLength - 1);
  const bottom = "└" + "─".repeat(borderLength - 1);

  return [styles.tableBorder(top), ...body, styles.tableBorder(bottom)].join(EOL);
}

/** Map highlight.js CSS class names to our style keys. */
const hljsClassToStyle: Record<string, keyof typeof styles> = {
  "hljs-keyword": "keyword",
  "hljs-string": "string",
  "hljs-comment": "comment",
  "hljs-function": "function",
  "hljs-title": "function",
  "hljs-title.class_": "class",
  "hljs-title.class": "class",
  "hljs-title.function_": "function",
  "hljs-title.function": "function",
  "hljs-number": "number",
  "hljs-operator": "operator",
  "hljs-variable": "variable",
  "hljs-literal": "literal",
  "hljs-tag": "tag",
  "hljs-attr": "attr",
  "hljs-attribute": "attr",
  "hljs-builtin": "builtin",
  "hljs-builtin_": "builtin",
  "hljs-params": "params",
  "hljs-class": "class",
  "hljs-regexp": "regexp",
  "hljs-meta": "meta",
  "hljs-symbol": "symbol",
};

/** Parses highlight.js HTML output into (text, style) segments. */
function parseHighlightedHtml(html: string): Array<{ text: string; style?: Style }> {
  const segments: Array<{ text: string; style?: Style }> = [];
  let i = 0;
  const n = html.length;
  let currentStyle: Style | undefined = styles.code;

  while (i < n) {
    const openMatch = html.slice(i).match(/^<span class="([^"]+)">/);
    if (openMatch) {
      const className = openMatch[1] ?? "";
      const styleKey = hljsClassToStyle[className];
      currentStyle = styleKey ? styles[styleKey] : styles.code;
      i += openMatch[0].length;
      continue;
    }
    if (html.slice(i).startsWith("</span>")) {
      currentStyle = styles.code;
      i += 7;
      continue;
    }
    const nextTag = html.indexOf("<", i);
    const text = nextTag === -1 ? html.slice(i) : html.slice(i, nextTag);
    if (text !== "") {
      segments.push(
        currentStyle
          ? { text: decodeEntities(text), style: currentStyle }
          : { text: decodeEntities(text) },
      );
    }
    i = nextTag === -1 ? n : nextTag;
  }

  return segments;
}

function renderList(list: Tokens.List, ctx: RenderContext): string {
  const start = typeof list.start === "number" ? list.start : 1;
  const labels = list.items.map((_, index) =>
    list.ordered ? `${orderedLabel(start + index, ctx.depth)}.` : "-",
  );
  const labelWidth = Math.max(0, ...labels.map((label) => stringWidth(label)));

  const rendered = list.items.map((item, index) => {
    const label = (labels[index] ?? "-").padEnd(labelWidth);
    const checkbox = item.task ? (item.checked ? " [x]" : " [ ]") : "";
    const prefixText = `${label}${checkbox} `;
    const prefixWidth = stringWidth(prefixText);
    const prefix = styles.listMarker(prefixText);

    const body = renderBlocks(
      item.tokens,
      narrow(ctx, prefixWidth, { depth: ctx.depth + 1 }),
      list.loose ? BLANK : EOL,
    );
    if (body === "") {
      return prefix.trimEnd();
    }
    const indent = " ".repeat(prefixWidth);
    return body
      .split(EOL)
      .map((line, lineIndex) =>
        lineIndex === 0 ? prefix + line : line === "" ? "" : indent + line,
      )
      .join(EOL);
  });

  return rendered.join(list.loose ? BLANK : EOL);
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

type Align = "left" | "center" | "right" | null | undefined;

/**
 * Chooses a width for every column so the whole table (borders and cell padding
 * included) fits in `totalWidth`, or returns `null` when it cannot.
 *
 * 1. Everything fits at natural width -> natural widths.
 * 2. Otherwise start at each column's longest word and hand out the spare space
 *    in proportion to how much wrapping each column would still need.
 * 3. If even the minimums do not fit -> `null` (caller uses the vertical layout).
 */
function computeColumnWidths(
  matrix: readonly (readonly string[])[],
  totalWidth: number,
): number[] | null {
  const columns = matrix[0]?.length ?? 0;
  if (columns === 0) {
    return null;
  }
  const available = totalWidth - (3 * columns + 1);
  if (available < columns) {
    return null;
  }

  const ideal: number[] = new Array<number>(columns).fill(1);
  const minimum: number[] = new Array<number>(columns).fill(1);
  for (const row of matrix) {
    row.forEach((cell, column) => {
      for (const line of cell.split(EOL)) {
        ideal[column] = Math.max(ideal[column]!, stringWidth(line));
      }
      for (const word of stripVTControlCharacters(cell).split(/\s+/)) {
        minimum[column] = Math.max(
          minimum[column]!,
          Math.min(MAX_MIN_COLUMN_WIDTH, stringWidth(word)),
        );
      }
    });
  }
  for (let column = 0; column < columns; column++) {
    minimum[column] = Math.min(minimum[column]!, ideal[column]!);
  }

  if (sum(ideal) <= available) {
    return ideal;
  }
  if (sum(minimum) > available) {
    return null;
  }

  const widths = [...minimum];
  const extra = available - sum(minimum);
  const need = ideal.map((value, column) => value - minimum[column]!);
  const totalNeed = sum(need);
  for (let column = 0; column < columns; column++) {
    const share = Math.floor((extra * need[column]!) / totalNeed);
    widths[column] = widths[column]! + Math.min(need[column]!, share);
  }

  let leftover = available - sum(widths);
  while (leftover > 0) {
    let progressed = false;
    for (let column = 0; column < columns && leftover > 0; column++) {
      if (widths[column]! < ideal[column]!) {
        widths[column] = widths[column]! + 1;
        leftover -= 1;
        progressed = true;
      }
    }
    if (!progressed) {
      break;
    }
  }
  return widths;
}

function renderTable(table: Tokens.Table, ctx: RenderContext): string {
  if (table.header.length === 0) {
    return "";
  }
  const headers = table.header.map((cell) => renderInline(cell.tokens, ctx));
  const rows = table.rows.map((row) =>
    table.header.map((_, column) => renderInline(row[column]?.tokens, ctx)),
  );

  const widths = computeColumnWidths([headers, ...rows], ctx.width);
  if (widths) {
    const horizontal = renderTableBoxed(headers, rows, widths, table.align, ctx);
    if (horizontal !== null) {
      return horizontal;
    }
  }
  return renderTableVertical(headers, rows, ctx);
}

function renderTableBoxed(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  widths: readonly number[],
  aligns: readonly Align[],
  ctx: RenderContext,
): string | null {
  const wrapRow = (cells: readonly string[]): string[][] =>
    cells.map((cell, column) => wrap(cell, widths[column]!).split(EOL));

  const headerCells = wrapRow(headers);
  const bodyCells = rows.map(wrapRow);
  const tooTall = [headerCells, ...bodyCells].some((row) =>
    row.some((lines) => lines.length > MAX_ROW_LINES),
  );
  if (tooTall) {
    return null;
  }

  const bar = styles.tableBorder("│");
  const rule = (left: string, middle: string, right: string): string =>
    styles.tableBorder(left + widths.map((w) => "─".repeat(w + 2)).join(middle) + right);

  const renderRow = (cells: string[][], isHeader: boolean): string[] => {
    const height = Math.max(1, ...cells.map((lines) => lines.length));
    const out: string[] = [];
    for (let lineIndex = 0; lineIndex < height; lineIndex++) {
      const parts = cells.map((lines, column) => {
        const raw = lines[lineIndex] ?? "";
        const styled = isHeader ? styles.strong(raw) : ctx.style(raw);
        return padAligned(styled, stringWidth(raw), widths[column]!, aligns[column]);
      });
      out.push(`${bar} ${parts.join(` ${bar} `)} ${bar}`);
    }
    return out;
  };

  const multiLine = bodyCells.some((row) => row.some((lines) => lines.length > 1));
  const out: string[] = [rule("┌", "┬", "┐"), ...renderRow(headerCells, true), rule("├", "┼", "┤")];
  bodyCells.forEach((row, index) => {
    if (multiLine && index > 0) {
      out.push(rule("├", "┼", "┤"));
    }
    out.push(...renderRow(row, false));
  });
  out.push(rule("└", "┴", "┘"));
  return out.join(EOL);
}

/** Fallback for tables that cannot be drawn as a grid: one `Header: value` block per row. */
function renderTableVertical(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  ctx: RenderContext,
): string {
  const labels = headers.map((header) =>
    stripVTControlCharacters(header).replace(/\s+/g, " ").trim(),
  );
  const separator = styles.tableBorder("─".repeat(ctx.width));

  const blocks = rows.map((row) => {
    const lines = row.flatMap((cell, column) => {
      const text = `${styles.strong(`${labels[column] ?? ""}:`)} ${cell}`;
      return wrap(text, ctx.width - 2)
        .split(EOL)
        .map((line, index) => (index === 0 ? line : `  ${line}`));
    });
    return ctx.style(lines.join(EOL));
  });
  return blocks.join(`${EOL}${separator}${EOL}`);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Tokenizes markdown and renders it to a single ANSI-colored string.
 *
 * The result never has a line wider than `options.width` (default: terminal width
 * minus {@link RIGHT_MARGIN}) for widths >= 10, and degrades gracefully below that.
 *
 * @param content - Raw markdown text.
 * @param options - Optional width / hyperlink overrides (mainly for tests).
 * @returns ANSI-colored terminal render of the markdown.
 */
export function renderMarkdownToAnsi(content: string, options: RenderOptions = {}): string {
  const width = Math.max(1, Math.floor(options.width ?? contentWidth()));
  const ctx: RenderContext = {
    width,
    style: styles.body,
    depth: 0,
    hyperlinks: options.hyperlinks ?? Boolean(supportsHyperlinks.stdout),
  };

  // Tabs have no reliable display width; normalize them (and CRLF) up front.
  const normalized = content.replace(/\r\n?/g, EOL).replace(/\t/g, "    ");
  const tokens = marked.lexer(normalized, { gfm: true });
  return renderBlocks(tokens, ctx, BLANK).trimEnd();
}
