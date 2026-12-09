// Session references in a terminal's output become links: a peer name or session id
// (see session-refs.ts) underlines on hover, and a click brings that session forward
// in this window. xterm asks for one buffer line at a time as the pointer moves over
// it, so the cost is one line's scan per hover, whatever the scrollback holds.

import type { IBufferCell, IDisposable, ILink, Terminal } from "@xterm/xterm";
import { findSessionRefs, type SessionRefIndex } from "./session-refs.ts";

/** One buffer line as a string, with the 1-based column each UTF-16 unit sits in
 *  (wide glyphs take two columns; their spacer cell contributes nothing). */
function lineText(term: Terminal, y: number): { text: string; cols: number[] } | null {
  const line = term.buffer.active.getLine(y - 1);
  if (!line) return null;
  let text = "";
  const cols: number[] = [];
  let cell: IBufferCell | undefined;
  for (let x = 0; x < line.length; x++) {
    cell = line.getCell(x, cell);
    if (!cell || cell.getWidth() === 0) continue;
    const chars = cell.getChars() || " ";
    text += chars;
    for (let i = 0; i < chars.length; i++) cols.push(x + 1);
  }
  return { text, cols };
}

export function registerSessionLinks(
  term: Terminal,
  index: () => SessionRefIndex,
  open: (uuid: string) => void,
): IDisposable {
  return term.registerLinkProvider({
    provideLinks(y, callback) {
      const line = lineText(term, y);
      const matches = line ? findSessionRefs(line.text, index()) : [];
      if (!line || matches.length === 0) return callback(undefined);
      const links: ILink[] = matches.map((m) => ({
        range: {
          start: { x: line.cols[m.start]!, y },
          end: { x: line.cols[m.end - 1]!, y },
        },
        text: m.text,
        decorations: { underline: true, pointerCursor: true },
        activate: (e) => {
          if (e.button === 0) open(m.uuid);
        },
      }));
      callback(links);
    },
  });
}

const URL_IN_LINE = /https?:\/\/[^\s<>"'`]+/g;

/**
 * Pull request and Jira links in a terminal's output open in the side panel (see
 * peek.ts): a plain click reads it there, a click with a modifier opens the browser.
 * Covers URLs printed as text (one buffer line at a time, like the session links
 * above) and OSC 8 hyperlinks, whose other targets open in the browser as before.
 */
export function registerPeekLinks(
  term: Terminal,
  target: (url: string) => unknown | null,
  open: (url: string) => void,
): IDisposable {
  const modified = (e: MouseEvent) => e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
  term.options.linkHandler = {
    activate: (e, uri) => {
      if (e.button !== 0) return;
      if (!modified(e) && target(uri)) open(uri);
      else window.open(uri, "_blank", "noopener,noreferrer");
    },
  };
  return term.registerLinkProvider({
    provideLinks(y, callback) {
      const line = lineText(term, y);
      if (!line) return callback(undefined);
      const links: ILink[] = [];
      for (const m of line.text.matchAll(URL_IN_LINE)) {
        // Trailing punctuation belongs to the sentence, not the URL.
        const url = m[0].replace(/[.,;:!?)\]}]+$/, "");
        if (!target(url)) continue;
        const start = m.index;
        const end = start + url.length - 1;
        links.push({
          range: { start: { x: line.cols[start]!, y }, end: { x: line.cols[end]!, y } },
          text: url,
          decorations: { underline: true, pointerCursor: true },
          activate: (e) => {
            if (e.button !== 0) return;
            if (modified(e)) window.open(url, "_blank", "noopener,noreferrer");
            else open(url);
          },
        });
      }
      callback(links.length ? links : undefined);
    },
  });
}
