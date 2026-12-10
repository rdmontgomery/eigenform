// notes.ts — notes to self on sessions: what has to happen before it's worth coming
// back. A session with a note is parked: its tab sits back (muted, with a glyph),
// its forest row shows the note in place of its meta line, and coming back to it
// raises the note over the terminal. Keyed by session uuid, kept in localStorage
// like the rail's renames. Pure store, no DOM; tested with node --test.

export const LS_NOTES = "eigenform:term:notes:v1";

export interface SessionNote {
  text: string;
  /** When it was last written, epoch ms. */
  at: number;
}

export interface NoteStorage {
  get(): string | null;
  set(v: string): void;
}

export interface NotesHandle {
  get(uuid: string | null | undefined): SessionNote | null;
  /** Write a note; empty (or only whitespace) removes it. */
  set(uuid: string, text: string): void;
  /** Another window wrote the notes: re-read them. */
  reload(): void;
}

function parse(raw: string | null): Record<string, SessionNote> {
  try {
    const v = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    const out: Record<string, SessionNote> = {};
    for (const [k, n] of Object.entries(v ?? {})) {
      const note = n as Partial<SessionNote> | null;
      if (note && typeof note.text === "string" && note.text.trim()) {
        out[k] = { text: note.text, at: typeof note.at === "number" ? note.at : 0 };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function createNotes(deps: {
  onChange: () => void;
  storage?: NoteStorage;
  now?: () => number;
}): NotesHandle {
  const storage: NoteStorage = deps.storage ?? {
    get: () => localStorage.getItem(LS_NOTES),
    set: (v) => {
      try {
        localStorage.setItem(LS_NOTES, v);
      } catch {
        // A note that doesn't persist still holds for this page.
      }
    },
  };
  const now = deps.now ?? Date.now;
  let notes = parse(storage.get());

  return {
    get: (uuid) => (uuid ? (notes[uuid] ?? null) : null),
    set(uuid, text) {
      const clean = text.replace(/\s+$/, "");
      const before = notes[uuid]?.text ?? "";
      if (clean.trim() === before.trim()) return;
      if (clean.trim()) notes[uuid] = { text: clean, at: now() };
      else delete notes[uuid];
      storage.set(JSON.stringify(notes));
      deps.onChange();
    },
    reload() {
      notes = parse(storage.get());
      deps.onChange();
    },
  };
}

/** A note on one line, for a row or a tooltip's first glance. */
export function noteLine(text: string): string {
  return text.trim().split(/\s*\n\s*/).filter(Boolean).join(" · ");
}
