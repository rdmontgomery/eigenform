// Pure logic for the outbox gate (crates/daemon/src/outbox.rs): the shape
// `GET /api/outboxes` answers, which outboxes need the operator, and how a call's
// input reads. DOM lives in outbox-view.ts.

export interface OutboxItem {
  label: string;
  tool: string;
  input: Record<string, unknown>;
  files: string[];
  sent: boolean;
}

export interface Outbox {
  id: string;
  title: string;
  status: "pending" | "approved";
  sessionId: string | null;
  ptyId: string;
  cwd: string;
  dir: string;
  brief: string | null;
  createdAt: string;
  /** False once the session behind it has ended: it can no longer be decided. */
  live: boolean;
  files: string[];
  items: OutboxItem[];
}

/** Outboxes waiting on the operator, oldest first. */
export function pendingOutboxes(list: Outbox[]): Outbox[] {
  return list
    .filter((o) => o.status === "pending" && o.live)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** Ids in `next` that weren't in `seen`, recording them: what deserves a notification. */
export function freshIds(seen: Set<string>, next: Outbox[]): string[] {
  const fresh = next.map((o) => o.id).filter((id) => !seen.has(id));
  for (const id of fresh) seen.add(id);
  return fresh;
}

/** The URL of a file in an outbox's snapshot (what the operator approves, not disk). */
export function outboxFileUrl(o: Pick<Outbox, "id">, name: string): string {
  return `/api/outboxes/${encodeURIComponent(o.id)}/file/${encodeURIComponent(name)}`;
}

/**
 * A call input as a person reads it: one `key:` line per field, string values printed
 * as-is (a message's newlines are newlines, not `\n`), nested objects indented, and
 * arrays as `-` items (a review's inline comments read one per item).
 */
export function readableInput(input: Record<string, unknown>): string {
  return Object.entries(input)
    .map(([k, v]) => {
      const text = readableValue(v);
      return text.includes("\n") || isBlock(v) ? `${k}:\n${indent(text)}` : `${k}: ${text}`;
    })
    .join("\n");
}

function isBlock(v: unknown): boolean {
  return (Array.isArray(v) && v.length > 0) || (isRecord(v) && Object.keys(v).length > 0);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readableValue(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.length > 0) {
    return v.map((item) => `- ${readableValue(item).replace(/\n/g, "\n  ")}`).join("\n");
  }
  if (isRecord(v) && Object.keys(v).length > 0) return readableInput(v);
  return JSON.stringify(v);
}

/** A JSON file's text with its string values unescaped, else the text unchanged. */
export function readableFile(name: string, text: string): string {
  if (!name.endsWith(".json")) return text;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v)
      ? readableInput(v as Record<string, unknown>)
      : JSON.stringify(v, null, 2);
  } catch {
    return text;
  }
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n");
}
