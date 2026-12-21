#!/usr/bin/env python3
"""Build the HeyMuse release zip.

Single shared builder for release.yml, auto-tag.yml and the CI
zip check, so the include list cannot drift between them. The
old inline lists omitted package.json, package-lock.json,
proxy.ts, instrumentation.ts and the other root config, so the
zip could not run npm install and a zip deploy lost the proxy
security headers and startup checks (Claude cycle 23 N-1).

Contents: everything needed to npm ci + npm test + npm run
build + npm run dev from the unzipped tree (app, lib including
lib/schema.sql, tests, and the scripts npm test drives), plus
connector, skills, assets and docs/openapi.yaml. Staging proof
transcripts, the staging bypass runbook, round reports and
probe records carry staging identifiers (deployment IDs, Neon
project name) and stay in git, out of the zip: docs/ ships
openapi.yaml only.

Tracked files only: when run inside a git checkout (the
release and CI checkouts are clean), the candidate list is
`git ls-files`, so an untracked local file can never leak into
a release. File contents come from the working tree, so a
local build still reflects uncommitted edits to tracked files.
If git is present but ls-files fails, the build fails rather
than silently falling back to a filesystem walk. The walk is
only a fallback for a tree with no .git at all (e.g. rebuilding
from an unzipped release), and it applies the same include,
exclude, symlink and secret-like rules.

Deterministic: entries are sorted by archive name, every entry
gets the fixed 1980-01-01 zip epoch mtime, permissions are
normalized to 0644/0755 (executable bit only), and compression
is deflate level 9, so the same tree builds a byte-identical
zip. CI builds twice and compares.

Usage: build-release-zip.py <tag> [output.zip]
Tag is passed as an argument (workflows pass it via env),
never interpolated into shell by the workflow.
"""
import re
import subprocess
import sys
import zipfile
from pathlib import Path, PurePosixPath

# Directories shipped whole (tracked files under them).
INCLUDE_DIRS = ["app", "lib", "tests", "custom-connectors",
                "skills", "assets"]
# Individual files shipped. scripts/ is an allowlist, not the
# whole directory: npm test drives test-cycle19-staging-runner
# and test-verify-zero-bypass, which in turn load
# cycle19-staging-api-run and verify-zero-bypass, so those four
# plus this builder are the scripts a zip needs. The cycle17
# attempts and the cycle19 lifecycle script are staging
# one-offs and stay out. docs/ likewise ships openapi.yaml
# only; every other doc is a proof, runbook, report or probe
# record (see module docstring).
INCLUDE_FILES = [
    "package.json", "package-lock.json", "proxy.ts",
    "instrumentation.ts", "next.config.ts", "tsconfig.json",
    "next-env.d.ts", ".env.example", "README.md", "LICENSE",
    "docs/openapi.yaml",
    "scripts/build-release-zip.py",
    "scripts/cycle19-staging-api-run.py",
    "scripts/test-cycle19-staging-runner.py",
    "scripts/test-verify-zero-bypass.py",
    "scripts/verify-zero-bypass.py",
]
# Required entries: the build refuses to ship a zip without
# these, so a future include-list edit fails loudly here and
# in the CI unzip step instead of at a user. lib/schema.sql is
# read from disk at startup (lib/db.ts ensureSchema), and
# tests/tsconfig.json plus the script tests are what npm test
# compiles and runs.
REQUIRED = [
    "package.json", "package-lock.json", "proxy.ts",
    "instrumentation.ts", "next.config.ts", "tsconfig.json",
    "lib/schema.sql", "tests/tsconfig.json",
    "docs/openapi.yaml",
    "scripts/build-release-zip.py",
    "scripts/cycle19-staging-api-run.py",
    "scripts/test-cycle19-staging-runner.py",
    "scripts/test-verify-zero-bypass.py",
    "scripts/verify-zero-bypass.py",
]
SKIP_DIRS = {"node_modules", ".next", "data", ".git",
             "__pycache__", ".test-out"}
SKIP_SUFFIXES = (".db", ".sqlite", ".sqlite3", ".pyc",
                 ".pem", ".key", ".p12", ".pfx", ".keystore")
SKIP_FILES = {".env", ".env.local", "tsconfig.tsbuildinfo",
              ".npmrc", ".netrc"}
# Fixed zip-epoch timestamp for every entry (determinism).
FIXED_DATE_TIME = (1980, 1, 1, 0, 0, 0)


def is_secret_like(rel):
    """Names that must never ship, even if tracked by mistake.
    .env.example is the one env file that ships (template with
    dummy values)."""
    name = rel.name.lower()
    if name == ".env.example":
        return False
    if name == ".env" or name.startswith(".env."):
        return True
    if name in SKIP_FILES:
        return True
    if name.startswith(("id_rsa", "id_ed25519", "id_ecdsa",
                        "credentials")):
        return True
    return name.endswith(SKIP_SUFFIXES)


def is_excluded_doc(rel):
    """docs/ ships openapi.yaml only. This is the explicit
    proof/runbook/staging-identifier exclusion, kept as a
    named check (not just absence from the include list) so
    the post-build assertion below can enforce it."""
    return rel.parts[0] == "docs" and rel.as_posix() != "docs/openapi.yaml"


def is_included(rel):
    if rel.as_posix() in INCLUDE_FILES:
        return True
    return rel.parts[0] in INCLUDE_DIRS


def tracked_candidates(root):
    """[(mode, PurePosixPath)] from git ls-files, or None when
    root has no .git (fallback walk). A present-but-broken git
    checkout is a hard error, never a silent fallback."""
    if not (root / ".git").exists():
        return None
    proc = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-s", "-z"],
        capture_output=True)
    if proc.returncode != 0:
        raise SystemExit(
            "git ls-files failed in a git checkout, refusing "
            "to fall back to a filesystem walk: "
            + proc.stderr.decode(errors="replace").strip())
    candidates = []
    for entry in proc.stdout.split(b"\0"):
        if not entry:
            continue
        meta, _, path = entry.partition(b"\t")
        mode = meta.split(b" ")[0].decode()
        candidates.append((mode, PurePosixPath(path.decode())))
    return candidates


def walk_candidates(root, out):
    """Fallback for a tree without .git: walk the include
    dirs/files. Same filters apply downstream, and the output
    zip itself is never a candidate."""
    out_path = out if out.is_absolute() else root / out
    out_resolved = out_path.resolve()
    candidates = []
    for item in INCLUDE_DIRS + INCLUDE_FILES:
        p = root / item
        if p.is_dir() and not p.is_symlink():
            for f in sorted(p.rglob("*")):
                if f.is_dir() and not f.is_symlink():
                    continue
                if f.resolve() == out_resolved:
                    continue
                candidates.append(
                    (None, PurePosixPath(
                        f.relative_to(root).as_posix())))
        elif p.exists() or p.is_symlink():
            candidates.append((None, PurePosixPath(item)))
    return candidates


def build(tag, out=None, root=Path(".")):
    if not re.fullmatch(r"v[0-9]+(\.[0-9]+)*", tag or ""):
        raise SystemExit(f"refusing unexpected tag shape: {tag!r}")
    out = Path(out) if out else Path(f"heymuse-{tag}.zip")
    candidates = tracked_candidates(root)
    if candidates is None:
        print("no .git found, falling back to filesystem walk")
        candidates = walk_candidates(root, out)

    selected = []
    for mode, rel in candidates:
        if not is_included(rel):
            continue
        if any(part in SKIP_DIRS for part in rel.parts):
            continue
        if is_secret_like(rel) or is_excluded_doc(rel):
            continue
        # Symlinks (git mode 120000) and submodules (160000)
        # never ship; the walk fallback checks the disk below.
        if mode in ("120000", "160000"):
            print(f"skipping symlink/submodule: {rel}")
            continue
        selected.append(rel)
    # Deterministic order regardless of git/walk order.
    selected = sorted(set(selected), key=lambda r: r.as_posix())

    written = []
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED,
                         compresslevel=9) as zf:
        for rel in selected:
            f = root / rel.as_posix()
            if f.is_symlink():
                print(f"skipping symlink: {rel}")
                continue
            if not f.is_file():
                # Tracked (or allowlisted) but missing on disk:
                # in a clean release checkout this means the
                # tree is broken, so fail instead of shipping
                # a zip that is silently short a file.
                raise SystemExit(
                    f"included file missing on disk: {rel}")
            info = zipfile.ZipInfo(rel.as_posix(),
                                   date_time=FIXED_DATE_TIME)
            info.create_system = 3  # unix, for external_attr
            info.compress_type = zipfile.ZIP_DEFLATED
            executable = bool(f.stat().st_mode & 0o111)
            info.external_attr = (0o755 if executable else 0o644) << 16
            zf.writestr(info, f.read_bytes())
            written.append(rel.as_posix())

    missing = [r for r in REQUIRED if r not in written]
    if missing:
        raise SystemExit(f"zip missing required entries: {missing}")
    if not any(w.startswith("tests/") and w.endswith(".test.ts")
               for w in written):
        raise SystemExit("zip contains no tests/*.test.ts")
    forbidden = [w for w in written
                 if is_excluded_doc(PurePosixPath(w))
                 or is_secret_like(PurePosixPath(w))]
    if forbidden:
        raise SystemExit(f"zip contains forbidden entries: {forbidden}")
    print(f"built {out} ({len(written)} files)")
    return out


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        raise SystemExit(__doc__)
    build(sys.argv[1], sys.argv[2] if len(sys.argv) == 3 else None)
