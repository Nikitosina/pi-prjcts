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

/** Inline code spans of one line as [start, end) ranges: a backslash-escaped backtick opens nothing, a span closes on a run of the same length. */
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

/** Character ranges of a document that are code: fenced blocks (to the end when never closed) and inline spans. */
export function codeRanges(markdown: string): [number, number][] {
  const ranges: [number, number][] = [],
    lines = markdown.split("\n");
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const fence = fenceOpener(lines[i]);
    if (fence) {
      const end = fenceEnd(lines, i, fence.marker);
      let length = 0;
      for (let k = i; k <= end; k++) length += lines[k].length + 1;
      ranges.push([offset, offset + length]);
      offset += length;
      i = end;
      continue;
    }
    for (const [from, to] of codeSpans(lines[i])) ranges.push([offset + from, offset + to]);
    offset += lines[i].length + 1;
  }
  return ranges;
}
