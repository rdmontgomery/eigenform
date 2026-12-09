// Tests for peek.ts — which links the side panel takes, and how PR status reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ago,
  approvers,
  checksChip,
  decisionChip,
  isApproved,
  peekTarget,
  prStateChip,
  prUrlsFromFacets,
  statusChanges,
  type PrStatus,
} from "./peek.ts";

const noChecks = { total: 0, pass: 0, fail: 0, pending: 0, skip: 0, items: [] };

function status(over: Partial<PrStatus> = {}): PrStatus {
  return {
    url: "https://github.com/o/r/pull/1",
    number: 1,
    title: "t",
    state: "OPEN",
    draft: false,
    reviewDecision: "REVIEW_REQUIRED",
    latestReviews: [],
    checks: noChecks,
    updatedAt: null,
    ...over,
  };
}

test("peekTarget: any link into a PR is the PR", () => {
  assert.deepEqual(peekTarget("https://github.com/acme/app/pull/56/files#diff-1"), {
    kind: "pr",
    url: "https://github.com/acme/app/pull/56",
    label: "app#56",
  });
});

test("peekTarget: Jira browse links and board links with selectedIssue", () => {
  assert.deepEqual(peekTarget("https://acme.atlassian.net/browse/ABC-12"), {
    kind: "ticket",
    key: "ABC-12",
    url: "https://acme.atlassian.net/browse/ABC-12",
    label: "ABC-12",
  });
  assert.equal(
    peekTarget("https://acme.atlassian.net/jira/software/projects/ABC/boards/1?selectedIssue=ABC-9")?.url,
    "https://acme.atlassian.net/browse/ABC-9",
  );
  assert.equal(peekTarget("https://jira.corp.example/browse/OPS-3")?.kind, "ticket");
});

test("peekTarget: everything else opens as usual", () => {
  assert.equal(peekTarget("https://github.com/acme/app/issues/3"), null);
  assert.equal(peekTarget("https://example.com/browse/lower-1"), null);
  assert.equal(peekTarget("https://example.com/?selectedIssue=ABC-1"), null);
  assert.equal(peekTarget("not a url"), null);
});

test("decisionChip: the policy's decision, else what reviewers said", () => {
  assert.equal(decisionChip(status({ reviewDecision: "APPROVED" }))?.tone, "ok");
  assert.equal(decisionChip(status({ reviewDecision: "CHANGES_REQUESTED" }))?.label, "Changes requested");
  assert.equal(decisionChip(status({ reviewDecision: null })), null);
  const reviewed = status({
    reviewDecision: null,
    latestReviews: [{ author: "dana", state: "APPROVED", at: null }],
  });
  assert.equal(isApproved(reviewed), true);
  assert.deepEqual(approvers(reviewed), ["dana"]);
});

test("prStateChip: merged and closed outrank draft", () => {
  assert.equal(prStateChip({ state: "MERGED", draft: true }).label, "Merged");
  assert.equal(prStateChip({ state: "OPEN", draft: true }).label, "Draft");
  assert.equal(prStateChip({ state: "OPEN", draft: false }).label, "Open");
});

test("checksChip: failing beats running beats green", () => {
  assert.equal(checksChip(noChecks), null);
  assert.equal(checksChip({ ...noChecks, total: 3, pass: 1, fail: 1, pending: 1 })?.label, "1 failing");
  assert.equal(checksChip({ ...noChecks, total: 2, pass: 1, pending: 1 })?.label, "1 running");
  assert.equal(checksChip({ ...noChecks, total: 2, pass: 2 })?.label, "Checks pass");
});

test("statusChanges: says what moved, nothing on the first read", () => {
  const before = status();
  const after = status({ reviewDecision: "APPROVED", checks: { ...noChecks, total: 1, pass: 1 } });
  assert.deepEqual(statusChanges(null, after), []);
  assert.deepEqual(statusChanges(before, before), []);
  assert.deepEqual(statusChanges(before, after), ["Review required → Approved", "Checks: Checks pass"]);
});

test("ago: coarse relative times", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  assert.equal(ago("2026-12-09T11:59:30Z", now), "just now");
  assert.equal(ago("2026-12-09T11:55:00Z", now), "5m ago");
  assert.equal(ago("2026-12-09T09:00:00Z", now), "3h ago");
  assert.equal(ago("2026-12-05T12:00:00Z", now), "4d ago");
  assert.equal(ago(null, now), "");
});

test("prUrlsFromFacets: pr facets only", () => {
  assert.deepEqual(prUrlsFromFacets(["repo:o/r", "pr:o/r#5", "issue:o/r#6", "ticket:abc-1"]), [
    "https://github.com/o/r/pull/5",
  ]);
});
