import { closesFence, codeSpans, fenceEnd, fenceOpener, inlineBreak } from "./markdown-code.ts";

/** Model Markdown to Telegram rich messages (`sendRichMessage`): text prepared so ordinary prose is not read as rich syntax, and splitting at rich limits. */
export const RICH_CHARS = 32768;
export const RICH_BLOCKS = 500;

const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s/;
const BLOCK_START = /^\s{0,3}(#{1,6}\s|>|([-*_])(\s*\2){2,}\s*$)/;

const cellsOf = (line: string) => {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  return row.split(/(?<!\\)\|/);
};
/** A GFM table is a header row and a delimiter row (`---`, `:-:`) with as many cells; its body runs to a blank line or another block. */
const tableEnd = (lines: string[], start: number) => {
  const header = lines[start],
    rule = lines[start + 1];
  if (rule === undefined || !header.includes("|") || !rule.includes("|") || fenceOpener(header)) return -1;
  const cells = cellsOf(rule);
  if (!cells.every((cell) => /^\s*:?-+:?\s*$/.test(cell)) || cellsOf(header).length !== cells.length) return -1;
  let end = start + 1;
  while (
    end + 1 < lines.length &&
    lines[end + 1].trim() &&
    !fenceOpener(lines[end + 1]) &&
    !BLOCK_START.test(lines[end + 1]) &&
    !LIST_ITEM.test(lines[end + 1])
  )
    end++;
  return end;
};

/** Rich syntax that ordinary text trips on: `$` formulas, `==` marks, `||` spoilers, raw tags. Escapes already written by the model stay as they are. */
function escapeProse(text: string, inTable: boolean): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i],
      next = text[i + 1];
    if (char === "\\" && next !== undefined && /[!-/:-@[-`{-~]/.test(next)) {
      out += char + next;
      i++;
    } else if (char === "$") out += "\\$";
    else if (char === "[" && next === "^") out += "\\[";
    else if (char === "=" && next === "=") {
      out += "=\\=";
      i++;
    } else if (char === "|" && next === "|" && !inTable) {
      out += "|\\|";
      i++;
    } else if (char === "<" && next !== undefined && /[A-Za-z/!?]/.test(next)) out += "\\<";
    else out += char;
  }
  return out;
}

function escapeText(line: string, inTable: boolean): string {
  let out = "",
    at = 0;
  for (const [from, to] of codeSpans(line)) {
    out += escapeProse(line.slice(at, from), inTable) + line.slice(from, to);
    at = to;
  }
  return out + escapeProse(line.slice(at), inTable);
}

/** Telegram joins the lines of a paragraph; model text and chat show them as written, so a line break inside a paragraph becomes a hard one. */
export function richMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n"),
    out: string[] = [],
    escaped: string[] = [],
    insideCode = new Set<number>();
  // A code span may cross a line break, so prose is escaped a paragraph at a time.
  for (let i = 0; i < lines.length;) {
    const fence = fenceOpener(lines[i]),
      table = tableEnd(lines, i);
    if (fence) i = fenceEnd(lines, i, fence.marker) + 1;
    else if (table >= 0) for (; i <= table; i++) escaped[i] = escapeText(lines[i], true);
    else if (!lines[i].trim()) escaped[i++] = "";
    else {
      let end = i;
      while (
        end + 1 < lines.length &&
        lines[end + 1].trim() &&
        !fenceOpener(lines[end + 1]) &&
        tableEnd(lines, end + 1) < 0 &&
        !inlineBreak(lines[i], lines[end], lines[end + 1])
      )
        end++;
      const paragraph = lines.slice(i, end + 1).join("\n"),
        spans = codeSpans(paragraph);
      escapeText(paragraph, false)
        .split("\n")
        .forEach((line, k) => (escaped[i + k] = line));
      for (let k = 0, at = 0, span = 0; k < end - i; k++) {
        at += lines[i + k].length;
        while (span < spans.length && spans[span][1] <= at) span++;
        if (span < spans.length && at > spans[span][0]) insideCode.add(i + k);
        at++;
      }
      i = end + 1;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i],
      fence = fenceOpener(line);
    if (fence) {
      const end = fenceEnd(lines, i, fence.marker),
        math = /^math(?:\s|$)/i.test(fence.info);
      out.push(math ? line.replace(/math/i, "text") : line);
      for (let k = i + 1; k <= end; k++) out.push(lines[k]);
      // An unterminated fence is closed, so what the caller appends after it is not code.
      if (end === i || !closesFence(lines[end], fence.marker)) out.push(fence.marker);
      i = end;
      continue;
    }
    const table = tableEnd(lines, i);
    if (table >= 0) {
      for (; i <= table; i++) out.push(escaped[i]);
      i--;
      continue;
    }
    const next = lines[i + 1];
    const joined =
      next !== undefined &&
      next.trim() &&
      line.trim() &&
      !insideCode.has(i) &&
      !BLOCK_START.test(line) &&
      !fenceOpener(next) &&
      !BLOCK_START.test(next) &&
      !LIST_ITEM.test(next) &&
      tableEnd(lines, i + 1) < 0 &&
      !/ {2}$|\\$/.test(line);
    out.push(joined ? `${escaped[i]}  ` : escaped[i]);
  }
  return out.join("\n");
}

/** Plain text (command replies, progress) as Markdown that renders exactly as written. */
export const richPlain = (text: string): string =>
  text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[\\`*_~|=$<>#[\]()!&+.-]/g, "\\$&"))
    .join("  \n");

type Room = { chars: number; blocks: number };
type Block = { lines: string[]; kind: "fence" | "table" | "text"; count: number };

export function blocksOf(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n"),
    blocks: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const fence = fenceOpener(lines[i]),
      table = tableEnd(lines, i);
    if (fence) {
      const end = fenceEnd(lines, i, fence.marker);
      blocks.push({ lines: lines.slice(i, end + 1), kind: "fence", count: 1 });
      i = end;
    } else if (table >= 0) {
      blocks.push({ lines: lines.slice(i, table + 1), kind: "table", count: table - i + 1 });
      i = table;
    } else if (lines[i].trim()) {
      const body = [lines[i]];
      while (i + 1 < lines.length && lines[i + 1].trim() && !fenceOpener(lines[i + 1]) && tableEnd(lines, i + 1) < 0) body.push(lines[++i]);
      blocks.push({ lines: body, kind: "text", count: body.length });
    }
  }
  return blocks;
}

const size = (lines: string[]) => lines.join("\n").length;

/**
 * A table bigger than one message is cut by rows measured as prepared; each part repeats the header. A row that does not fit beside the
 * header is left to the line cutter, so it never makes a fitting row be cut. Null when the header alone leaves no room for a row.
 */
function cutTable(block: Block, weigh: (line: string) => number, lead: Room, rest: Room): Block[] | null {
  const [first, rule, ...rows] = block.lines,
    header = weigh(first) + weigh(rule) + 1;
  if (header + 2 > rest.chars) return null;
  const out: Block[] = [];
  let current: string[] = [],
    length = header;
  // When no row fits the first message beside the header, the table starts in a message of its own.
  let start = lead;
  const room = () => (out.length ? rest : start);
  const flush = () => {
    if (current.length || !out.length) out.push({ lines: [first, rule, ...current], kind: "table", count: 2 + current.length });
    current = [];
    length = header;
  };
  for (const row of rows) {
    const add = weigh(row) + 1;
    if (header + add > rest.chars) {
      flush();
      out.push({ lines: [row], kind: "text", count: 1 });
      continue;
    }
    if (current.length && (length + add > room().chars || 2 + current.length + 1 > room().blocks)) flush();
    else if (!current.length && !out.length && length + add > start.chars) start = rest;
    current.push(row);
    length += add;
  }
  if (current.length || !out.length) flush();
  return out;
}

/** A block bigger than one message is cut by lines; a fence is closed and reopened. */
function cut(block: Block, chars: number, blocks: number, lead: Room = { chars, blocks }): Block[] {
  const fence = block.kind === "fence" ? fenceOpener(block.lines[0]) : null,
    open = fence?.marker ?? "",
    // An opening line that is itself most of a message cannot be repeated: the block is cut as plain lines.
    fenced = fence !== null && block.lines[0].length + open.length <= chars / 4;
  const closed = fenced && block.lines.length > 1 && closesFence(block.lines.at(-1)!, open);
  const head = fenced ? [block.lines[0]] : [],
    tail = fenced ? [open] : [],
    body = block.lines.slice(head.length, closed ? -1 : undefined),
    kind = block.kind === "table" || (block.kind === "fence" && !fenced) ? "text" : block.kind;
  const fixed = size([...head, ...tail]) + 2,
    room = Math.max(1, chars - fixed),
    leadRoom = Math.max(1, lead.chars - fixed);
  const out: Block[] = [];
  let current: string[] = [];
  const flush = () => {
    if (!current.length) return;
    out.push({ lines: [...head, ...current, ...tail], kind, count: fenced ? 1 : head.length + current.length });
    current = [];
  };
  for (const line of body) {
    for (let at = 0, end = 0, first = true; first || at < line.length; at = end, first = false) {
      const limit = out.length ? room : leadRoom;
      end = Math.min(line.length, at + limit);
      // Half of a surrogate pair is not text.
      if (end < line.length && end - at > 1 && /[\uD800-\uDBFF]/.test(line[end - 1])) end--;
      // A media placeholder (\uE000n\uE001) is never cut either.
      const open = line.lastIndexOf("\uE000", end - 1);
      if (end < line.length && open > at && line.indexOf("\uE001", open) >= end) end = open;
      const piece = line.slice(at, end);
      if (
        current.length &&
        (size(current) + piece.length + 1 > limit || head.length + current.length + 1 > (out.length ? blocks : lead.blocks))
      )
        flush();
      current.push(piece);
    }
  }
  flush();
  return out;
}

export type RichPart = { source: string; markdown: string };
type Piece = { block: Block; markdown: string };

/**
 * Splits Markdown into parts that each fit a rich message after preparation. The caller adds `head` characters before the first part and
 * `foot` after the last; `expand` turns placeholders of the source into the text that replaces them, so they count at their final size.
 * Splits fall between blocks, never inside a code fence or a table unless one alone exceeds a message. Blocks are measured as prepared,
 * so escaping never cuts a block that fits whole.
 */
export function splitRich(
  source: string,
  { head = 0, foot = 0, expand = (text: string) => text }: { head?: number; foot?: number; expand?: (text: string) => string } = {},
): RichPart[] {
  // What the caller adds: its header is two lines, its footer one.
  const headBlocks = head > 0 ? 2 : 0,
    footBlocks = foot > 0 ? 1 : 0;
  const weigh = (line: string) => escapeText(expand(line), true).length;
  const prepare = (block: Block): Piece => ({ block, markdown: richMarkdown(expand(block.lines.join("\n"))) });
  const full: Room = { chars: RICH_CHARS, blocks: RICH_BLOCKS };
  // The first block is cut with the header's room kept free in its first piece, so the header never stands alone before a cut block.
  const pieces = (block: Block, lead: Room = full): Piece[] => {
    const piece = prepare(block);
    if (piece.markdown.length <= RICH_CHARS && block.count <= RICH_BLOCKS) return [piece];
    const rows = block.kind === "table" ? cutTable(block, weigh, lead, full) : null;
    // A cut that returns the block whole (the preparation changed its shape) goes to the line cutter.
    if (rows && !(rows.length === 1 && rows[0].lines.length === block.lines.length))
      return rows.flatMap((row, index) => pieces(row, index ? full : lead));
    const plain = size(block.lines),
      chars = Math.max(8, Math.floor(Math.min(RICH_CHARS, (RICH_CHARS * plain) / piece.markdown.length))),
      cutBlocks = cut(block, chars, RICH_BLOCKS, { chars: Math.max(8, chars - (RICH_CHARS - lead.chars)), blocks: lead.blocks });
    // A cut that makes no progress (a tiny limit) is taken as it is.
    if (cutBlocks.length === 1 && size(cutBlocks[0].lines) >= plain) return [prepare(cutBlocks[0])];
    return cutBlocks.flatMap((cutBlock, index) => pieces(cutBlock, index ? full : lead));
  };
  const parts: Piece[][] = [];
  let current: Piece[] = [],
    length = 0,
    count = 0;
  const flush = () => {
    if (current.length) parts.push(current);
    current = [];
    length = count = 0;
  };
  for (const block of blocksOf(source))
    for (const piece of pieces(
      block,
      parts.length || current.length ? undefined : { chars: RICH_CHARS - head, blocks: RICH_BLOCKS - headBlocks },
    )) {
      const add = piece.markdown.length + (current.length ? 2 : 0),
        cap = RICH_CHARS - (parts.length ? 0 : head),
        blockCap = RICH_BLOCKS - (parts.length ? 0 : headBlocks);
      if (current.length && (length + add > cap || count + piece.block.count > blockCap)) flush();
      // A block that fits a message whole but not with the header goes to the next message; the header then stands alone.
      else if (head > 0 && !current.length && !parts.length && (piece.markdown.length > cap || piece.block.count > blockCap))
        parts.push([]);
      length += piece.markdown.length + (current.length ? 2 : 0);
      count += piece.block.count;
      current.push(piece);
    }
  flush();
  const last = parts.at(-1);
  const alone = parts.length === 1;
  if (
    last &&
    (last.reduce((sum, piece) => sum + piece.markdown.length + 2, -2) > RICH_CHARS - foot - (alone ? head : 0) ||
      last.reduce((sum, piece) => sum + piece.block.count, 0) + footBlocks > RICH_BLOCKS - (alone ? headBlocks : 0))
  )
    parts.push([]);
  return parts.map((part) => ({
    source: part.map((piece) => piece.block.lines.join("\n")).join("\n\n"),
    markdown: part.map((piece) => piece.markdown).join("\n\n"),
  }));
}
