// Peek — pure core of the side panel's PR / ticket view (peek-pane.ts draws it).
// Which links it takes, the wire shapes of GET /api/peek/pr and /api/peek/ticket
// (crates/daemon/src/peek.rs), and how a PR's review status reads and changes.

import { pullRequestUrl } from "./links.ts";

export type PeekTarget =
  | { kind: "pr"; url: string; label: string }
  | { kind: "ticket"; key: string; url: string; label: string };

const JIRA_BROWSE = /^\/browse\/([A-Z][A-Z0-9_]+-\d+)\/?$/;
const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

/** The PR or Jira ticket a link points at, else null (the link opens as usual). */
export function peekTarget(href: string): PeekTarget | null {
  const pr = pullRequestUrl(href);
  if (pr) {
    const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(pr);
    return { kind: "pr", url: pr, label: m ? `${m[2]}#${m[3]}` : pr };
  }
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const browse = JIRA_BROWSE.exec(u.pathname);
  const selected = u.searchParams.get("selectedIssue");
  const key =
    browse?.[1] ??
    (u.hostname.endsWith(".atlassian.net") && selected && JIRA_KEY.test(selected) ? selected : null);
  if (!key) return null;
  return { kind: "ticket", key, url: `${u.origin}/browse/${key}`, label: key };
}

/** A stable identity for a target (history, dedup). */
export function targetId(t: PeekTarget): string {
  return t.kind === "pr" ? t.url : `ticket:${t.key}`;
}

export interface PrChecks {
  total: number;
  pass: number;
  fail: number;
  pending: number;
  skip: number;
  items: { name: string; outcome: "pass" | "fail" | "pending" | "skip"; url: string | null }[];
}

export interface PrReviewState {
  author: string | null;
  state: string | null;
  at: string | null;
}

/** `GET /api/peek/pr?light=1`. */
export interface PrStatus {
  url: string | null;
  number: number | null;
  title: string | null;
  /** OPEN | CLOSED | MERGED */
  state: string | null;
  draft: boolean;
  /** APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | null (no review policy) */
  reviewDecision: string | null;
  latestReviews: PrReviewState[];
  checks: PrChecks;
  updatedAt: string | null;
  fetchedAt?: string;
}

export interface PrTimelineEntry {
  kind: "comment" | "review";
  state?: string;
  author: string | null;
  at: string | null;
  bodyHtml: string | null;
}

/** `GET /api/peek/pr`. */
export interface PrView extends PrStatus {
  repo: string;
  author: string | null;
  headRef: string | null;
  baseRef: string | null;
  createdAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  mergeable: string | null;
  mergeState: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  bodyHtml: string | null;
  labels: string[];
  assignees: string[];
  reviewRequests: string[];
  timeline: PrTimelineEntry[];
  files: { path: string | null; additions: number; deletions: number }[];
}

/** `GET /api/peek/ticket`. A CLI that printed no JSON leaves only `text`. */
export interface TicketView {
  key: string;
  url: string | null;
  text?: string;
  summary?: string | null;
  status?: string | null;
  /** Jira's status category: new | indeterminate | done */
  statusCategory?: string | null;
  type?: string | null;
  priority?: string | null;
  assignee?: string | null;
  reporter?: string | null;
  created?: string | null;
  updated?: string | null;
  labels?: string[];
  descriptionHtml?: string | null;
  comments?: { author: string | null; at: string | null; bodyHtml: string | null }[];
  fetchedAt?: string;
}

export type Tone = "ok" | "bad" | "wait" | "muted" | "merged";

/** The PR's headline state as a chip: merged and closed outrank review status. */
export function prStateChip(p: Pick<PrStatus, "state" | "draft">): { label: string; tone: Tone } {
  if (p.state === "MERGED") return { label: "Merged", tone: "merged" };
  if (p.state === "CLOSED") return { label: "Closed", tone: "bad" };
  if (p.draft) return { label: "Draft", tone: "muted" };
  return { label: "Open", tone: "ok" };
}

/** The review decision as a chip, or null when the repo has no review policy and
 *  nobody has reviewed. */
export function decisionChip(p: Pick<PrStatus, "reviewDecision" | "latestReviews">): { label: string; tone: Tone } | null {
  switch (p.reviewDecision) {
    case "APPROVED":
      return { label: "Approved", tone: "ok" };
    case "CHANGES_REQUESTED":
      return { label: "Changes requested", tone: "bad" };
    case "REVIEW_REQUIRED":
      return { label: "Review required", tone: "wait" };
  }
  // No branch protection: say what the reviewers said, if anything.
  const states = p.latestReviews.map((r) => r.state);
  if (states.includes("CHANGES_REQUESTED")) return { label: "Changes requested", tone: "bad" };
  if (states.includes("APPROVED")) return { label: "Approved", tone: "ok" };
  return null;
}

/** Is it approved? With no review policy, an approving review counts. */
export function isApproved(p: Pick<PrStatus, "reviewDecision" | "latestReviews">): boolean {
  return decisionChip(p)?.label === "Approved";
}

/** The checks as one chip: failures, then pending, then all green. */
export function checksChip(c: PrChecks): { label: string; tone: Tone } | null {
  if (c.total === 0) return null;
  if (c.fail > 0) return { label: `${c.fail} failing`, tone: "bad" };
  if (c.pending > 0) return { label: `${c.pending} running`, tone: "wait" };
  return { label: "Checks pass", tone: "ok" };
}

/** Who approved, by name, from the latest reviews. */
export function approvers(p: Pick<PrStatus, "latestReviews">): string[] {
  return p.latestReviews.filter((r) => r.state === "APPROVED" && r.author).map((r) => r.author!);
}

/**
 * What changed between two reads of a PR that is worth flashing: the review decision,
 * the state, or the checks' verdict. Empty when nothing did (or there's no previous).
 */
export function statusChanges(prev: PrStatus | null, next: PrStatus): string[] {
  if (!prev) return [];
  const out: string[] = [];
  const pd = decisionChip(prev)?.label ?? "No reviews";
  const nd = decisionChip(next)?.label ?? "No reviews";
  if (pd !== nd) out.push(`${pd} → ${nd}`);
  const ps = prStateChip(prev).label;
  const ns = prStateChip(next).label;
  if (ps !== ns) out.push(`${ps} → ${ns}`);
  const pc = checksChip(prev.checks)?.label ?? null;
  const nc = checksChip(next.checks)?.label ?? null;
  if (pc !== nc && nc !== null) out.push(`Checks: ${nc}`);
  return out;
}

/** "3m ago" / "2h ago" / "5d ago" from an ISO time, relative to `now`. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/** The PRs a session worked on, from its digest facets (`pr:owner/repo#N`), as URLs. */
export function prUrlsFromFacets(work: readonly string[]): string[] {
  const out: string[] = [];
  for (const f of work) {
    const m = /^pr:([^/\s]+)\/([^#\s]+)#(\d+)$/.exec(f);
    if (m) out.push(`https://github.com/${m[1]}/${m[2]}/pull/${m[3]}`);
  }
  return out;
}
