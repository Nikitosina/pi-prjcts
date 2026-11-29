/** CommonMark code: fenced blocks (line based) and inline code spans, shared by media extraction and rich formatting. */

export type Fence = { marker: string; info: string };

/** An opening fence sits at the start of a line (up to three spaces); a backtick fence has no backtick in its info string. */
export function fenceOpener(line: string): Fence | null {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*?)[ \t]*\r?$/.exec(line);
  if (!match || (match[1][0] === "`" && match[2].includes("`"))) return null;
  return { marker: match[1], info: match[2] };
}

/** A closing fence uses the same character, is at least as long as the opening one, and carries nothing else. */
export const closesFence = (line: string, marker: string) => new RegExp(`^ {0,3}\\${marker[0]}{${marker.length},}[ \\t]*\\r?$`).test(line);

/** Index of the closing line of the fence opened at `start`, or of the last line when it never closes. */
export function fenceEnd(lines: string[], start: number, marker: string): number {
  let end = start + 1;
  while (end < lines.length && !closesFence(lines[end], marker)) end++;
  return Math.min(end, lines.length - 1);
}

const HEADING = /^ {0,3}#{1,6}(?:\s|$)/,
  RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/,
  ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/,
  INTERRUPTING_ITEM = /^\s*(?:[-*+]|0{0,8}1[.)])(?:\s|$)/;
/**
 * An inline context (where a code span may reach) ends after a heading or rule and starts at a heading, rule or list item. Inside a plain
 * paragraph only a bullet or an ordered item whose number is 1 (`01.` too) interrupts it; `first` is the first line of the paragraph.
 */
export const inlineBreak = (first: string, previous: string, line: string) =>
  HEADING.test(previous) ||
  RULE.test(previous) ||
  HEADING.test(line) ||
  RULE.test(line) ||
  (ITEM.test(first) ? ITEM.test(line) : INTERRUPTING_ITEM.test(line));

/** Inline code spans of text as [start, end) ranges: a backslash-escaped backtick opens nothing, a span closes on a run of the same length. */
export function codeSpans(line: string): [number, number][] {
  const spans: [number, number][] = [];
  for (let i = 0; i < line.length;) {
    if (line[i] === "\\") i += 2;
    else if (line[i] !== "`") i++;
    else {
      let open = i;
      while (line[open] === "`") open++;
      const length = open - i;
      let close = -1;
      for (let at = open; at < line.length && close < 0;) {
        if (line[at] !== "`") at++;
        else {
          let run = at;
          while (line[run] === "`") run++;
          if (run - at === length) close = run;
          at = run;
        }
      }
      if (close < 0) i = open;
      else {
        spans.push([i, close]);
        i = close;
      }
    }
  }
  return spans;
}

/** Character ranges of a document that are code: fenced blocks (to the end when never closed) and inline spans, which may cross a line break inside a paragraph. */
export function codeRanges(markdown: string): [number, number][] {
  // A lone CR is a line break too; the replacement keeps every offset.
  const lines = markdown.replace(/\r(?!\n)/g, "\n").split("\n"),
    ranges: [number, number][] = [];
  let offset = 0,
    run: { start: number; lines: string[] } | null = null;
  const endRun = () => {
    if (run) for (const [from, to] of codeSpans(run.lines.join("\n"))) ranges.push([run.start + from, run.start + to]);
    run = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const fence = fenceOpener(lines[i]);
    if (fence) {
      endRun();
      const end = fenceEnd(lines, i, fence.marker);
      let length = 0;
      for (let k = i; k <= end; k++) length += lines[k].length + 1;
      ranges.push([offset, offset + length]);
      offset += length;
      i = end;
    } else {
      if (!lines[i].trim()) endRun();
      else {
        if (run && inlineBreak(run.lines[0], lines[i - 1], lines[i])) endRun();
        (run ??= { start: offset, lines: [] }).lines.push(lines[i]);
      }
      offset += lines[i].length + 1;
    }
  }
  endRun();
  return ranges;
}
