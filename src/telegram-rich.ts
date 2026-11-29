/** Model Markdown to Telegram rich messages (`sendRichMessage`): text prepared so ordinary prose is not read as rich syntax, and splitting at rich limits. */
export const RICH_CHARS = 32768;
export const RICH_BLOCKS = 500;

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** A fence closes on a line of the same character, at least as long, and nothing else. */
const closesFence = (line: string, open: string) => new RegExp(`^\\s{0,3}\\${open[0]}{${open.length},}\\s*$`).test(line);
const fenceEnd = (lines: string[], start: number, open: string) => {
  let end = start + 1;
  while (end < lines.length && !closesFence(lines[end], open)) end++;
  return Math.min(end, lines.length - 1);
};
/** A table is a row followed by a rule row (`|---|`); a lone `||spoiler||` line is prose. */
const tableEnd = (lines: string[], start: number) => {
  if (!TABLE_ROW.test(lines[start]) || lines[start + 1] === undefined || !TABLE_RULE.test(lines[start + 1])) return -1;
  let end = start + 1;
  while (end + 1 < lines.length && TABLE_ROW.test(lines[end + 1])) end++;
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

function escapeLine(line: string, inTable: boolean): string {
  return line
    .split(/(`+[^`\n]*`+)/)
    .map((piece, index) => (index % 2 ? piece : escapeProse(piece, inTable)))
    .join("");
}

const startsBlock = (line: string) => /^\s{0,3}(#{1,6}\s|([-*_])(\s*\2){2,}\s*$)/.test(line) || TABLE_ROW.test(line);
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s/;

/** Telegram joins the lines of a paragraph; model text and chat show them as written, so a line break inside a paragraph becomes a hard one. */
export function richMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n"),
    out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i],
      fence = FENCE.exec(line);
    if (fence) {
      const end = fenceEnd(lines, i, fence[1]);
      out.push(fence[2].toLowerCase() === "math" ? line.replace(/math/i, "text") : line, ...lines.slice(i + 1, end + 1));
      // An unterminated fence is closed, so what the caller appends after it is not code.
      if (end === i || !closesFence(lines[end], fence[1])) out.push(fence[1]);
      i = end;
      continue;
    }
    const table = tableEnd(lines, i);
    if (table >= 0) {
      for (; i <= table; i++) out.push(escapeLine(lines[i], true));
      i--;
      continue;
    }
    const escaped = escapeLine(line, false),
      next = lines[i + 1];
    const joined =
      next !== undefined &&
      next.trim() &&
      line.trim() &&
      !startsBlock(line) &&
      !FENCE.test(next) &&
      !startsBlock(next) &&
      !LIST_ITEM.test(next) &&
      !/ {2}$|\\$/.test(line);
    out.push(joined ? `${escaped}  ` : escaped);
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

type Block = { lines: string[]; kind: "fence" | "table" | "text"; count: number };

export function blocksOf(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n"),
    blocks: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const fence = FENCE.exec(lines[i]),
      table = tableEnd(lines, i);
    if (fence) {
      const end = fenceEnd(lines, i, fence[1]);
      blocks.push({ lines: lines.slice(i, end + 1), kind: "fence", count: 1 });
      i = end;
    } else if (table >= 0) {
      blocks.push({ lines: lines.slice(i, table + 1), kind: "table", count: table - i + 1 });
      i = table;
    } else if (lines[i].trim()) {
      const body = [lines[i]];
      while (i + 1 < lines.length && lines[i + 1].trim() && !FENCE.test(lines[i + 1]) && tableEnd(lines, i + 1) < 0) body.push(lines[++i]);
      blocks.push({ lines: body, kind: "text", count: body.length });
    }
  }
  return blocks;
}

const size = (lines: string[]) => lines.join("\n").length;

/** A block bigger than one message is cut by lines; a fence is closed and reopened, a table repeats its header unless that alone is too big. */
function cut(block: Block, chars: number, blocks: number): Block[] {
  const open = block.kind === "fence" ? FENCE.exec(block.lines[0])![1] : "",
    // An opening line that is itself most of a message cannot be repeated: the block is cut as plain lines.
    fenced = block.kind === "fence" && block.lines[0].length + open.length <= chars / 4;
  const closed = fenced && block.lines.length > 1 && closesFence(block.lines.at(-1)!, open);
  const repeat = block.kind === "table" && size(block.lines.slice(0, 2)) <= chars / 4;
  const head = fenced ? [block.lines[0]] : repeat ? block.lines.slice(0, 2) : [],
    tail = fenced ? [open] : [],
    body = block.lines.slice(head.length, closed ? -1 : undefined),
    kind = (block.kind === "table" && !repeat) || (block.kind === "fence" && !fenced) ? "text" : block.kind;
  const room = Math.max(1, chars - size([...head, ...tail]) - 2);
  const out: Block[] = [];
  let current: string[] = [];
  const flush = () => {
    if (!current.length) return;
    out.push({ lines: [...head, ...current, ...tail], kind, count: fenced ? 1 : head.length + current.length });
    current = [];
  };
  for (const line of body) {
    for (let at = 0, end = 0, first = true; first || at < line.length; at = end, first = false) {
      end = Math.min(line.length, at + room);
      // Half of a surrogate pair is not text.
      if (end < line.length && end - at > 1 && /[\uD800-\uDBFF]/.test(line[end - 1])) end--;
      // A media placeholder (\uE000n\uE001) is never cut either.
      const open = line.lastIndexOf("\uE000", end - 1);
      if (end < line.length && open > at && line.indexOf("\uE001", open) >= end) end = open;
      const piece = line.slice(at, end);
      if (current.length && (size(current) + piece.length + 1 > room || head.length + current.length + 1 > blocks)) flush();
      current.push(piece);
    }
  }
  flush();
  return out;
}

export type RichPart = { source: string; markdown: string };

/**
 * Splits Markdown into parts that each fit a rich message after preparation: `reserve` characters stay free for a header and footer added
 * by the caller. Splits fall between blocks, never inside a code fence or a table unless one alone exceeds a message.
 */
export function splitRich(source: string, reserve = 0, blocks = RICH_BLOCKS - 4): RichPart[] {
  const limit = RICH_CHARS - reserve;
  const fit = (text: string, budget: number): RichPart[] => {
    const parts: RichPart[] = [];
    let current: Block[] = [],
      length = 0,
      count = 0;
    const flush = () => {
      if (!current.length) return;
      const joined = current.map((block) => block.lines.join("\n")).join("\n\n"),
        markdown = richMarkdown(joined);
      // Escaping can grow a part past the limit: split that part's source again, smaller in proportion.
      if (markdown.length > limit && budget > 8) parts.push(...fit(joined, Math.floor((budget * limit * 0.9) / markdown.length)));
      else parts.push({ source: joined, markdown });
      current = [];
      length = count = 0;
    };
    for (const block of blocksOf(text)) {
      for (const piece of size(block.lines) > budget || block.count > blocks ? cut(block, budget, blocks) : [block]) {
        const add = size(piece.lines) + 2;
        if (current.length && (length + add > budget || count + piece.count > blocks)) flush();
        current.push(piece);
        length += add;
        count += piece.count;
      }
    }
    flush();
    return parts;
  };
  return fit(source, limit);
}
