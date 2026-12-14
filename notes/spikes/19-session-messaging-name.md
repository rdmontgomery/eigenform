# 19 — A session's messaging name follows its AI title; `--name` pins it (claude 2.1.346)

**Claim:** On claude 2.1.346 the name other sessions message a session by (`SendMessage`
`to`, the `ListAgents` row, `name` in `sessions/<pid>.json`) is `<dir>-<2 hex>` until
the session has an AI title, and then the title, on the first turn and again on every
resume. Neither the session uuid nor a prefix of it is accepted as `to`. A name set with
`--name` (`nameSource: "user"`) is written to the transcript as a `custom-title` row and
holds across later turns and across a resume without `--name`.
**Status:** CONFIRMED
**claude version:** 2.1.346 (Claude Code)
**Date:** 2026-12-14

## Why this matters

A peer reports to the name it was told, and an orchestrator sends to the name it read
from `peers.py ls`. A session relaunched from the sessions panel came back under its
title with a new `[ref]`, and a `SendMessage` to its old name failed with "no agent named
… is reachable". Only the transcript uuid survived.

## Procedure

Throwaway sessions in tmux, in this repo (already trusted), `--model haiku`; names read
from `~/.claude/sessions/<pid>.json`.

1. **Name sources across versions.** Tallied `version` × `nameSource` over every live
   pid file.
2. **First turn.** `claude` with no prompt; read the name; typed a one-line prompt;
   polled the name once a second.
3. **Resume.** Killed it; `claude --resume <uuid>`; read the name; grepped the
   transcript for title rows.
4. **Addressing.** From another session, `SendMessage` with `to` = the old derived name,
   the full uuid, an 8-hex prefix, and the current name.
5. **Pinning.** Killed it; `claude --resume <uuid> --name app-32`; sent to `app-32`; ran a
   turn on a new topic; killed it; resumed with no `--name`.
6. **Pinning at birth.** `claude --session-id <new uuid> --name app-4544 '<prompt>'`;
   polled the name through the first turn; counted title rows.
7. **End to end through eigenform** (this branch, a second daemon on port 4399 with a
   scratch `HOME` symlinking only `.claude` and `.claude.json`; run while addresses
   used four hex digits, before the switch to six): `peers.py new`, waited
   for idle, sent, `peers.py stop --force`, reopened through `ws://…/pty?session=<uuid>`
   (the sessions panel's route), sent again, `peers.py ls`, `GET /api/forest`.

## Result

1. ```
     15 2.1.340 derived
      1 2.1.341 auto
      4 2.1.346 auto
   ```
   Every `derived` row is a process started on ≤2.1.340 (`app-de`, `src-8d`); two of
   them share the name `app-de`.
2. `app-32 derived` → `Single word reply auto` within a second of the turn ending.
3. `Single word reply auto idle`; transcript has `"type":"ai-title","aiTitle":"Single word reply"`.
4. ```
   to "app-32"                                  → No agent named 'app-32' is reachable.
   to "6267b769-0e36-4e12-8caa-29f9d9958f24"    → No agent named '6267b769-…' is reachable.
   to "6267b769"                                → No agent named '6267b769' is reachable.
   to "Single word reply"                       → success
   ```
5. `app-32 user idle`; transcript gains `"type":"custom-title","customTitle":"app-32"`;
   send to `app-32` succeeds; `after turn: app-32 user`; `bare resume: app-32 user`.
6. `app-4544 user` from the first poll through the end of the turn; 0 `ai-title` rows, 3
   `custom-title` rows (re-appended alongside `last-prompt`, so a tail read finds it).
7. `peers.py new` → `"name": "eigenform-dfd9"`; after the first turn the pid file still
   says `eigenform-dfd9 user idle`; the relaunched process is
   `claude --resume dfd95649-… --name eigenform-dfd9 --settings …`; `/api/pty`,
   `peers.py ls` and the forest row's `peer` all say `eigenform-dfd9`; both sends
   succeed. The second one notes "messaging a new session for the first time under a
   previously used name".

## Implications

- The uuid can't be the address, so the name has to be made to stay put. eigenform
  launches every claude with `--session-id <uuid> --name <dir>-<uuid[:6]>` and resumes
  with `--name <custom-title, else that same address>` (`crates/forest/src/address.rs`).
  The address is a function of the uuid, so any relaunch recomputes it.
- A `/rename` writes a `custom-title` too, so a resume keeps the user's choice.
- A session named at birth gets no AI title from Claude Code (step 6), and Claude Code
  never retitles one (each transcript checked carries a single `aiTitle`). So the daemon
  titles the sessions it names from the first prompt, and every 10 prompts and after a
  compaction asks Haiku whether the title still fits (`crates/daemon/src/titles.rs`).
  The forest prefers that title, then the `ai-title`, then the last prompt. A session
  that had an `ai-title` before it was pinned keeps it (step 5) until a check replaces it.
- Sessions started outside eigenform still get Claude Code's own name, which can change.
- If a later claude stops writing `custom-title` for `--name`, or starts accepting a uuid
  as `to`, this spike and `address.rs` are what to revisit.
