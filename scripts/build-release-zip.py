#!/usr/bin/env python3
"""Build the HeyMuse release zip (cycle 24).

Single shared builder for release.yml and auto-tag.yml so the
include list cannot drift between them again. The old inline
lists omitted package.json, package-lock.json, proxy.ts,
instrumentation.ts and the other root config, so the zip
could not run npm install and a zip deploy lost the proxy
security headers and startup checks (Claude cycle 23 N-1).

Usage: build-release-zip.py <tag> [output.zip]
Tag is passed as an argument (workflows pass it via env),
never interpolated into shell by the workflow.
"""
import re
import sys
import zipfile
from pathlib import Path

# Everything needed to npm ci + npm run build + npm run dev
# from the unzipped tree, plus connector, skills and docs.
INCLUDE = [
    "app", "lib", "custom-connectors", "skills", "docs",
    "assets", "scripts/build-release-zip.py",
    "package.json", "package-lock.json", "proxy.ts",
    "instrumentation.ts", "next.config.ts", "tsconfig.json",
    "next-env.d.ts", ".env.example", "README.md", "LICENSE",
]
# Required entries: the build refuses to ship a zip without
# these, so a future include-list edit fails loudly here and
# in the CI unzip-and-build step instead of at a user.
REQUIRED = [
    "package.json", "package-lock.json", "proxy.ts",
    "instrumentation.ts", "next.config.ts", "tsconfig.json",
]
SKIP_DIRS = {"node_modules", ".next", "data", ".git", "__pycache__"}
SKIP_SUFFIXES = (".db", ".pyc")
SKIP_FILES = {".env", ".env.local", "tsconfig.tsbuildinfo"}


def is_proof_doc(path):
    """Staging proof transcripts carry staging identifiers
    (deployment IDs, Neon project name). They stay in git,
    out of the release zip (Claude cycle 23 N-6)."""
    return path.parent.name == "docs" and (
        path.name.startswith("staging-api-proof")
        or path.name == "round-15-report.md"
    )


def build(tag, out=None, root=Path(".")):
    if not re.fullmatch(r"v[0-9]+(\.[0-9]+)*", tag or ""):
        raise SystemExit(f"refusing unexpected tag shape: {tag!r}")
    out = Path(out) if out else Path(f"heymuse-{tag}.zip")
    written = []
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        for item in INCLUDE:
            p = root / item
            if p.is_file():
                zf.write(p, item)
                written.append(item)
            elif p.is_dir():
                for f in sorted(p.rglob("*")):
                    if not f.is_file():
                        continue
                    rel = f.relative_to(root)
                    if any(part in SKIP_DIRS for part in rel.parts):
                        continue
                    if f.suffix in SKIP_SUFFIXES or f.name in SKIP_FILES:
                        continue
                    if is_proof_doc(rel):
                        continue
                    zf.write(f, rel.as_posix())
                    written.append(rel.as_posix())
            else:
                raise SystemExit(f"include entry missing: {item}")
    missing = [r for r in REQUIRED if r not in written]
    if missing:
        raise SystemExit(f"zip missing required entries: {missing}")
    print(f"built {out} ({len(written)} files)")
    return out


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        raise SystemExit(__doc__)
    build(sys.argv[1], sys.argv[2] if len(sys.argv) == 3 else None)
