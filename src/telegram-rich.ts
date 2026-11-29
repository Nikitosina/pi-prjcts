/** Model Markdown to Telegram rich messages (`sendRichMessage`): text prepared so ordinary prose is not read as rich syntax, and splitting at rich limits. */
export const RICH_CHARS = 32768;
export const RICH_BLOCKS = 500;

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;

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
      out.push(fence[2].toLowerCase() === "math" ? line.replace(/math/i, "text") : line);
      for (i++; i < lines.length; i++) {
        out.push(lines[i]);
        if (lines[i].trim().startsWith(fence[1])) break;
      }
      continue;
    }
    const table = TABLE_ROW.test(line),
      escaped = escapeLine(line, table),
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

function blocksOf(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n"),
    blocks: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const fence = FENCE.exec(lines[i]);
    if (fence) {
      const body = [lines[i]];
      for (i++; i < lines.length; i++) {
        body.push(lines[i]);
        if (lines[i].trim().startsWith(fence[1])) break;
      }
      blocks.push({ lines: body, kind: "fence", count: 1 });
    } else if (TABLE_ROW.test(lines[i])) {
      const rows = [lines[i]];
      while (i + 1 < lines.length && TABLE_ROW.test(lines[i + 1])) rows.push(lines[++i]);
      blocks.push({ lines: rows, kind: "table", count: rows.length });
    } else if (lines[i].trim()) {
      const body = [lines[i]];
      while (i + 1 < lines.length && lines[i + 1].trim() && !FENCE.test(lines[i + 1]) && !TABLE_ROW.test(lines[i + 1]))
        body.push(lines[++i]);
      blocks.push({ lines: body, kind: "text", count: body.length });
    }
  }
  return blocks;
}

const size = (lines: string[]) => lines.join("\n").length;

/** A block bigger than one message is cut by lines; a fence is closed and reopened, a table repeats its header. */
function cut(block: Block, chars: number, blocks: number): Block[] {
  const head = block.kind === "fence" ? [block.lines[0]] : block.kind === "table" ? block.lines.slice(0, 2) : [],
    closed = block.kind === "fence" && block.lines.length > 1 && block.lines.at(-1)!.trim().startsWith(FENCE.exec(block.lines[0])![1]),
    body =
      block.kind === "fence" ? block.lines.slice(1, closed ? -1 : undefined) : block.kind === "table" ? block.lines.slice(2) : block.lines,
    fenceClose = block.kind === "fence" ? [FENCE.exec(block.lines[0])![1]] : [];
  const out: Block[] = [];
  let current: string[] = [];
  const room = () => size([...head, ...current, ...fenceClose]);
  const flush = () => {
    if (!current.length) return;
    out.push({
      lines: [...head, ...current, ...fenceClose],
      kind: block.kind,
      count: block.kind === "fence" ? 1 : head.length + current.length,
    });
    current = [];
  };
  for (let line of body) {
    // A single line longer than a message is cut at the room left.
    while (size([...head, line, ...fenceClose]) > chars) {
      flush();
      const at = Math.max(1, chars - size([...head, ...fenceClose]) - 1);
      current = [line.slice(0, at)];
      flush();
      line = line.slice(at);
    }
    if (current.length && (room() + line.length + 1 > chars || (head.length + current.length + 1 > blocks && block.kind !== "fence")))
      flush();
    current.push(line);
  }
  flush();
  return out;
}

export type RichPart = { source: string; markdown: string };

/**
 * Splits Markdown into parts that each fit a rich message after preparation: `reserve` characters stay free for a header and footer added
 * by the caller. Splits fall between blocks, never inside a code fence or a table unless one alone exceeds a message.
 */
export function splitRich(source: string, reserve = 0, chars = RICH_CHARS - reserve, blocks = RICH_BLOCKS - 4): RichPart[] {
  const parts: RichPart[] = [];
  let current: Block[] = [],
    length = 0,
    count = 0;
  const flush = () => {
    if (!current.length) return;
    const text = current.map((block) => block.lines.join("\n")).join("\n\n");
    parts.push({ source: text, markdown: richMarkdown(text) });
    current = [];
    length = count = 0;
  };
  for (const block of blocksOf(source)) {
    const pieces = size(block.lines) > chars || block.count > blocks ? cut(block, chars, blocks) : [block];
    for (const piece of pieces) {
      const add = size(piece.lines) + 2;
      if (current.length && (length + add > chars || count + piece.count > blocks)) flush();
      current.push(piece);
      length += add;
      count += piece.count;
    }
  }
  flush();
  // Escaping can grow a part past the limit: cut the source finer until every prepared part fits.
  return parts.flatMap((part) =>
    part.markdown.length > chars && chars > 1 ? splitRich(part.source, reserve, Math.floor(chars / 2), blocks) : [part],
  );
}
