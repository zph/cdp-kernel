# cdp-kernel audit fixes — EARS spec

Base: tlockney/cdp-kernel 6413f7f (v0.16.0), local branch `audit-fixes`.
Scope: audit findings S1, S2, S4, S5, S6, S7, C1, C2, C3. Out of scope: S3 (IOPub
readable without key; inherent to ZMQ PUB), C4 (sucrase ASI), all LOW correctness
items C5–C10, and anything needing Bun upstream changes.

## Trusted directories (S1, S2)

- AUDITFIX-001: The kernel SHALL treat a directory as trusted only WHEN it is owned
  by the kernel's effective uid or by root AND it is not writable by group or other.
- AUDITFIX-002: WHEN searching ancestors of the notebook directory for project
  files (node_modules/typescript, wrangler config and package, deno.json/deno.jsonc,
  npm lockfile), the kernel SHALL stop at the first untrusted directory and SHALL NOT
  use any candidate located in or above it.
- AUDITFIX-003: WHEN the notebook directory itself is untrusted, the kernel SHALL
  load no project file from the ancestor search and SHALL fall back to its own
  cached/bundled tooling.
- AUDITFIX-004: WHEN the kernel writes the npm lockfile, it SHALL NOT follow a
  symlink at the destination path; it SHALL write a new file and atomically rename
  it into place.
- AUDITFIX-005: WHERE the platform has no POSIX uid (Windows), the kernel SHALL keep
  the existing search behaviour.

## celld target (S4, S6)

- AUDITFIX-006: The kernel SHALL NOT send the celld token, cell code, or module
  source to a celld peer until that peer has proven knowledge of the token without
  the kernel disclosing it.
- AUDITFIX-007: IF the celld peer fails that proof, THEN the kernel SHALL close the
  connection and report the target as failed to start.
- AUDITFIX-008: WHEN the kernel uses the `.celld/cdp-kernel` project directory, it
  SHALL verify it is a private directory owned by the kernel's uid (the same check
  the workerd target uses); IF the check fails, THEN it SHALL NOT use that directory,
  SHALL fall back to the bare driver in a private temporary directory, and SHALL
  print a notice.

## Wire protocol (S5, S7)

- AUDITFIX-009: WHEN a signed message arrives whose signature equals one already
  accepted in this kernel session, the kernel SHALL drop it without dispatching.
- AUDITFIX-010: The signature history SHALL be bounded in memory.
- AUDITFIX-011: WHILE a message's signature has not been verified, the kernel SHALL
  NOT buffer more than a fixed maximum number of bytes for that message; IF the
  maximum is exceeded, THEN it SHALL close that peer's connection.
- AUDITFIX-012: The maximum SHALL be a named constant large enough for normal
  widget/comm buffers.

## Bun target and cell semantics (C1, C2, C3)

- AUDITFIX-013: WHEN a later cell redefines a top-level function on a target that
  evaluates cells in-process (Bun, workerd, celld), calls from functions defined in
  earlier cells SHALL resolve to the latest definition, as on Node and Deno.
- AUDITFIX-014: A top-level function SHALL remain callable before its declaration
  within the same cell and SHALL keep its declared `name`.
- AUDITFIX-015: IF writing to the Bun child's stdin fails (EPIPE or closed stream),
  THEN the kernel host SHALL NOT crash; the pending input reply SHALL be discarded.
- AUDITFIX-016: WHEN a cell beginning with `{` fails, the kernel SHALL retry it as a
  block only IF the failure is a syntax error from parsing it as an expression; a
  runtime error SHALL be reported once, without re-running the cell.
- AUDITFIX-017: WHEN a message arrives on shell, control or stdin whose
  `header.session` equals the kernel's own session id, the kernel SHALL drop it
  without dispatching.
- AUDITFIX-018: WHEN a cell is an object literal followed by a trailing line
  comment (e.g. `{a:1} // note`), the kernel SHALL return the object.

- AUDITFIX-019: WHEN the kernel runs `deno info` from a temporary directory, it
  SHALL pass `--no-config` so no config file outside the project is read.
- AUDITFIX-020: A candidate project file SHALL be used only IF its real path
  (symlinks resolved) is a safe path: every directory from the file's parent up to
  `/` is trusted (AUDITFIX-001), except that a root-owned directory with the sticky
  bit set MAY be group/other-writable WHEN the next directory below it on the path is
  trusted. This applies to modules resolved for wrangler and miniflare before they
  are loaded.
- AUDITFIX-021: The celld driver SHALL answer at most one handshake challenge per
  session, so a captured proof cannot be relayed or replayed.
- AUDITFIX-022: WHEN `.celld` (the parent of `.celld/cdp-kernel`) is untrusted, the
  kernel SHALL apply the AUDITFIX-008 fallback.

## Known gaps (accepted, not fixed)

- Unverified messages may queue without a count bound (only per-message size is
  capped).
- macOS ACLs are not considered by the trust check.
- A project `main` bundled into the celld driver may import modules from untrusted
  ancestors.
- Engine-level compile SyntaxErrors (not parser) are no longer retried as a block.
- S3 (IOPub readable without key) and C4 (sucrase ASI).

## Decisions (user, 2026-11-27)

- Group- or other-writable directories are never trusted (AUDITFIX-001 strict).
- Trust check follows symlinks per ancestor; reported paths unchanged.
- AUDITFIX-012 cap: 256 MiB.
