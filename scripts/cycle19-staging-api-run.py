#!/usr/bin/env python3
"""Cycle 19 staging lifecycle runner with fail-closed bypass cleanup.

Creates a fresh Vercel automation bypass for the private staging
project, runs the 23-check lifecycle script against it, then
revokes the bypass and verifies the revocation before exiting.

Fail-closed rules (GPT F-18-01 / Claude F6):
- Ours is identified by this run's unique note in the
  generate response bypass map; every other entry in that map
  is pre-existing and is never used or revoked. (Verified on
  the real project: get_project returns a trimmed view with
  no protectionBypass field, while generate/revoke responses
  carry the full map.)
- Revoke is confirmed only when ALL of these hold: the revoke
  call exits 0, its structured response parses and does not
  contain the secret or an error, and a fresh get_project
  re-list shows the secret gone with the bypass set back to
  exactly the pre-run set.
- Any unconfirmed revoke (nonzero exit, unparseable response,
  secret still listed, re-list failure, timeout) makes the
  whole run exit 10, even if the lifecycle passed. Recovery
  info (including the secret) is preserved in a 0600 file
  outside the temp dir; its path is printed, the secret never
  is. If the recovery file cannot be written, the 0700 temp
  dir is kept and its path printed instead.
- The same rule covers candidate cleanup and generate failures
  after a bypass may have been created, including a timeout
  during generate: entries carrying this run's note are
  revoked and verified the same way, and when none can be
  identified the run fails closed with recovery info keyed
  by the note (exit 10) instead of assuming nothing was
  created.

Exit codes: 0 lifecycle passed and cleanup confirmed;
lifecycle exit code when it failed but cleanup is confirmed;
2 usage; 3 generate failed, cleanup confirmed; 4 bypass could
not be identified, cleanup confirmed; 5 deployment commit does
not match EXPECTED_COMMIT (no bypass created); 6 staging does
not look protection-gated (no bypass created); 10 cleanup
unconfirmed.

Secrets: invite code on stdin, forwarded to the lifecycle on
its stdin; bypass secret only in 0600 files inside a 0700 temp
dir (deleted after confirmed cleanup) and in the recovery
file when cleanup is unconfirmed. Nothing secret is printed
or logged. One residual, verified 14 Dec 2026: the Vercel
connector CLI (/opt/hatch/bin/vercel call-tool) accepts tool
arguments only as --arguments-json in argv; it has no stdin,
environment, or arguments-file input (--arguments-json -,
--arguments-json @file, stdin, and ARGUMENTS_JSON were all
tested and do not work), so the revoke call carries the
secret in its argv for the duration of that one call. No
other call carries a secret. See docs/round-15-report.md
cycle 19.

Env: VERCEL_TEAM_SLUG (required), VERCEL_PROJECT (default
heymuse-staging), VERCEL_CLI (default /opt/hatch/bin/vercel),
BASE (default https://heymuse-staging.vercel.app),
EXPECTED_COMMIT (optional deployment commit assertion),
NEON_PROJECT (recorded in the transcript, operator-supplied),
LIFECYCLE_SCRIPT, RECOVERY_DIR, TOOL_TIMEOUT (default 180).
"""
import datetime
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

VERCEL = os.environ.get("VERCEL_CLI", "/opt/hatch/bin/vercel")
PROJECT = os.environ.get("VERCEL_PROJECT", "heymuse-staging")
SLUG = os.environ.get("VERCEL_TEAM_SLUG")
BASE = os.environ.get("BASE", "https://heymuse-staging.vercel.app")
EXPECTED_COMMIT = os.environ.get("EXPECTED_COMMIT")
TOOL_TIMEOUT = float(os.environ.get("TOOL_TIMEOUT", "180"))
NOTE = f"cycle19 staging api checks {int(time.time())}"
HERE = os.path.dirname(os.path.abspath(__file__))
LIFECYCLE = os.environ.get(
    "LIFECYCLE_SCRIPT", os.path.join(HERE, "cycle19-staging-api-lifecycle.py")
)
EXIT_CLEANUP_UNCONFIRMED = 10
RECOVERY_WRITE_FAILED = False


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log(msg):
    print(f"{stamp()} {msg}", flush=True)


def sha256_of(path):
    try:
        return hashlib.sha256(open(path, "rb").read()).hexdigest()
    except Exception:
        return "unreadable"


class ToolResult:
    def __init__(self, returncode, parsed, parse_ok, stderr_bytes, timed_out=False):
        self.returncode = returncode
        self.parsed = parsed
        self.parse_ok = parse_ok
        self.stderr_bytes = stderr_bytes
        self.timed_out = timed_out


def parse_result_text(raw):
    """Parse a connector CLI response. Returns (value, ok).
    The connector wraps MCP results as
    {"content":[{"text":"<json>"}]}; the inner text may itself
    be {"result": {...}}. Anything else is not structured."""
    try:
        data = json.loads(raw)
    except Exception:
        return None, False
    if isinstance(data, dict) and data.get("isError"):
        return data, False
    if isinstance(data, dict) and isinstance(data.get("content"), list):
        for item in data["content"]:
            if isinstance(item, dict) and item.get("text"):
                try:
                    inner = json.loads(item["text"])
                except Exception:
                    continue
                if isinstance(inner, dict) and isinstance(inner.get("result"), (dict, list)):
                    return inner["result"], True
                return inner, True
        return None, False
    if isinstance(data, dict) and isinstance(data.get("result"), (dict, list)):
        return data["result"], True
    return data, isinstance(data, (dict, list))


def call_tool(name, arguments, tmpdir, label):
    """Run one connector tool call. Response goes to a 0600 file
    in tmpdir (it may contain bypass secrets as keys) and is
    parsed from there; stderr is counted, never echoed, because
    error text can echo arguments."""
    outfile = os.path.join(tmpdir, f"tool-{label}.json")
    fd = os.open(outfile, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "wb") as out:
            proc = subprocess.run(
                [VERCEL, "call-tool", "--name", name,
                 "--arguments-json", json.dumps(arguments)],
                stdout=out, stderr=subprocess.PIPE, timeout=TOOL_TIMEOUT,
            )
        raw = open(outfile).read()
        parsed, ok = parse_result_text(raw)
        return ToolResult(proc.returncode, parsed, ok, len(proc.stderr))
    except subprocess.TimeoutExpired as exc:
        return ToolResult(None, None, False, len(exc.stderr or b""), timed_out=True)
    except Exception as exc:
        log(f"tool {name} ({label}) error: {type(exc).__name__}")
        return ToolResult(None, None, False, 0)


def bypass_entries(node):
    """Map of bypass secret -> note, from every protectionBypass
    object in a parsed response. Keys are the secrets; callers
    must never print them."""
    found = {}
    if isinstance(node, dict):
        bypass = node.get("protectionBypass")
        if isinstance(bypass, dict):
            for key, meta in bypass.items():
                if re.fullmatch(r"[a-zA-Z0-9]{32}", key):
                    note = meta.get("note") if isinstance(meta, dict) else None
                    found[key] = note
        for key, value in node.items():
            if key == "protectionBypass":
                continue
            found.update(bypass_entries(value))
    elif isinstance(node, list):
        for value in node:
            found.update(bypass_entries(value))
    return found


def has_error_shape(node, depth=0):
    # Top levels only: a nested unrelated "error" field inside
    # a project object must not invalidate a revoke that the
    # re-list confirms; the re-list is the state proof.
    if depth > 1:
        return False
    if isinstance(node, dict):
        if node.get("isError") or node.get("error"):
            return True
        return any(has_error_shape(v, depth + 1) for v in node.values())
    if isinstance(node, list):
        return any(has_error_shape(v, depth + 1) for v in node)
    return False


def list_bypasses(tmpdir, label):
    """Fresh get_project re-list. Returns (entries, project) or
    (None, None) when the list cannot be confirmed."""
    res = call_tool("get_project", {"idOrName": PROJECT, "slug": SLUG}, tmpdir, label)
    if res.timed_out or res.returncode != 0 or not res.parse_ok:
        log(f"get_project ({label}): exit={res.returncode} parse_ok={res.parse_ok} "
            f"timeout={res.timed_out} stderr_bytes={res.stderr_bytes}")
        return None, None
    project = res.parsed if isinstance(res.parsed, dict) else {}
    return bypass_entries(res.parsed), project


def write_recovery(secrets_with_notes, reason, lifecycle_rc):
    """Preserve recovery info in a 0600 file outside tmpdir.
    Returns the path, or None when it could not be written.
    The secret is in the file only, never printed."""
    recovery_dir = os.environ.get(
        "RECOVERY_DIR",
        os.path.join(os.path.expanduser("~"), ".local", "state",
                     "heymuse-staging-recovery"),
    )
    try:
        os.makedirs(recovery_dir, mode=0o700, exist_ok=True)
        os.chmod(recovery_dir, 0o700)
        path = os.path.join(
            recovery_dir,
            f"recovery-{datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{os.getpid()}.json",
        )
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as fh:
            json.dump({
                "reason": reason,
                "project": PROJECT,
                "slug": SLUG,
                "base": BASE,
                "note": NOTE,
                "lifecycle_exit": lifecycle_rc,
                "created_utc": stamp(),
                "bypasses": [
                    {"secret": secret, "note": note}
                    for secret, note in secrets_with_notes
                ],
                "how_to_revoke": (
                    "Revoke each secret with the Vercel connector tool "
                    "update_project_protection_bypass (requestBody.revoke "
                    "with regenerate false), or in the Vercel dashboard "
                    "under project Settings, Deployment Protection, "
                    "Protection Bypass for Automation. Then delete "
                    "this file. When bypasses is empty, the secret was "
                    "never identified: find the entry with the note "
                    "above in the same dashboard list and revoke it."
                ),
            }, fh, indent=2)
            fh.write("\n")
        return path
    except Exception as exc:
        global RECOVERY_WRITE_FAILED
        RECOVERY_WRITE_FAILED = True
        log(f"recovery file write failed: {type(exc).__name__}")
        return None


def revoke_and_verify(secret, note, base, tmpdir, label, allowed_extra=()):
    """Revoke one bypass and confirm it. Confirmed only when the
    revoke call exits 0, its structured response parses without
    the secret or an error, the response bypass map is back to
    exactly the pre-existing set (base, when known) plus any
    candidates this cleanup has not revoked yet, and a
    get_project re-list does not show the secret (that list
    view is blind to bypass entries on the real project, so an
    empty list is recorded but the revoke response map is the
    state proof). One retry when the first attempt leaves the
    secret listed. Returns True only when confirmed."""
    for attempt in (1, 2):
        res = call_tool(
            "update_project_protection_bypass",
            {"idOrName": PROJECT, "slug": SLUG,
             "requestBody": {"revoke": {"secret": secret, "regenerate": False}}},
            tmpdir, f"revoke-{label}-{attempt}",
        )
        response_entries = bypass_entries(res.parsed) if res.parse_ok else {}
        response_clean = (
            not res.timed_out and res.returncode == 0 and res.parse_ok
            and secret not in response_entries
            and not has_error_shape(res.parsed)
        )
        log(f"bypass revoke ({label} attempt {attempt}): exit={res.returncode} "
            f"parse_ok={res.parse_ok} timeout={res.timed_out} "
            f"response_clean={response_clean} "
            f"response_bypass_count={len(response_entries)} "
            f"stderr_bytes={res.stderr_bytes}")
        entries, _ = list_bypasses(tmpdir, f"after-revoke-{label}-{attempt}")
        if entries is None:
            log(f"bypass re-list after revoke ({label}): unconfirmed")
            return False
        log(f"bypass list-view count after revoke ({label} attempt {attempt}): "
            f"{len(entries)}")
        map_clean = secret not in response_entries and (
            base is None
            or (set(base) <= set(response_entries)
                and set(response_entries) <= set(base) | set(allowed_extra))
        )
        list_clean = secret not in entries and (
            not entries or base is None
            or set(entries) <= set(base) | set(allowed_extra)
        )
        state_clean = map_clean and list_clean
        if response_clean and state_clean:
            return True
        if state_clean:
            # State is clean but the revoke response itself was
            # not structured confirmation. Fail closed: the
            # caller preserves recovery info and exits 10.
            log(f"bypass revoke ({label}): state clean but response unconfirmed")
            return False
        if attempt == 1:
            log(f"bypass revoke ({label}): still listed, retrying once")
    return False


def cleanup_new_entries(new_entries, base, tmpdir, label, reason, lifecycle_rc):
    """Revoke every new entry fail-closed. Returns True when all
    confirmed gone; otherwise preserves recovery info for the
    unconfirmed ones and returns False."""
    unconfirmed = []
    ordered = sorted(new_entries.items(), key=lambda kv: str(kv[1]))
    for i, (secret, note) in enumerate(ordered):
        remaining = [s for s, _ in ordered[i + 1:]]
        if not revoke_and_verify(secret, note, base, tmpdir, f"{label}{i}",
                                 allowed_extra=remaining):
            unconfirmed.append((secret, note))
    if unconfirmed:
        path = write_recovery(unconfirmed, reason, lifecycle_rc)
        if path:
            log(f"CLEANUP UNCONFIRMED: recovery info preserved at {path} "
                f"({len(unconfirmed)} bypass(es), secret not printed)")
        else:
            log("CLEANUP UNCONFIRMED and recovery file could not be written; "
                "temp dir will be kept")
        return False
    return True


def main():
    if not SLUG:
        print("missing VERCEL_TEAM_SLUG env")
        return 2
    invite = sys.stdin.readline().strip()
    if not invite:
        print("missing invite code on stdin")
        return 2
    tmpdir = tempfile.mkdtemp(prefix="heymuse-c19-")
    os.chmod(tmpdir, 0o700)
    keep_tmpdir = False
    try:
        log(f"runner start project={PROJECT} base={BASE} note={NOTE!r}")
        log(f"runner sha256={sha256_of(os.path.abspath(__file__))}")
        log(f"lifecycle sha256={sha256_of(LIFECYCLE)} script={os.path.basename(LIFECYCLE)}")
        log(f"neon_project (operator env)={os.environ.get('NEON_PROJECT', 'heymuse-r15-verify')}")
        schema_version = "unknown"
        try:
            db_ts = open(os.path.join(HERE, "..", "lib", "db.ts")).read()
            m = re.search(r"export const SCHEMA_VERSION = (\d+)", db_ts)
            if m:
                schema_version = m.group(1)
        except Exception:
            pass
        log(f"schema_version (lib/db.ts)={schema_version}")

        pre_run, project = list_bypasses(tmpdir, "pre-run")
        if pre_run is None:
            log("pre-run bypass list unconfirmed; refusing to generate")
            return EXIT_CLEANUP_UNCONFIRMED
        log(f"bypass list-view count pre-run: {len(pre_run)}")
        sso = project.get("ssoProtection") if isinstance(project, dict) else None
        log(f"ssoProtection={json.dumps(sso)}")
        log(f"passwordProtection={json.dumps(project.get('passwordProtection'))}")

        dep = call_tool(
            "get_deployment",
            {"idOrUrl": BASE.replace("https://", "").replace("http://", "").strip("/"),
             "slug": SLUG, "withGitRepoInfo": "true"},
            tmpdir, "deployment",
        )
        deployment = {}
        if dep.parse_ok and isinstance(dep.parsed, dict):
            deployment = dep.parsed.get("deployment") or dep.parsed
        meta = deployment.get("meta") or {}
        log(f"deployment id={deployment.get('id')} url={deployment.get('url')} "
            f"state={deployment.get('readyState') or deployment.get('state')} "
            f"target={deployment.get('target')}")
        log(f"deployment commit={meta.get('githubCommitSha')} "
            f"branch={meta.get('githubCommitRef')}")
        if EXPECTED_COMMIT and meta.get("githubCommitSha") != EXPECTED_COMMIT:
            log(f"deployment commit does not match EXPECTED_COMMIT={EXPECTED_COMMIT}; "
                "refusing to generate a bypass")
            return 5

        # Negative control: unauthenticated request must be gated.
        unauth = subprocess.run(
            ["curl", "-s", "-o", os.devnull, "-w", "%{http_code} %{redirect_url}",
             "--max-time", "60", BASE + "/"],
            capture_output=True, text=True, timeout=90,
            env=dict(os.environ),
        )
        parts = unauth.stdout.strip().split(" ", 1)
        code = parts[0] if parts else "?"
        location_host = ""
        if len(parts) > 1 and parts[1]:
            location_host = re.sub(r"^(https?://[^/]+).*$", r"\1", parts[1])
        log(f"unauthenticated GET / status={code} redirect_host={location_host or 'none'}")
        if code not in ("302", "401", "403"):
            log("staging does not look protection-gated; refusing to generate a bypass")
            return 6

        gen = call_tool(
            "update_project_protection_bypass",
            {"idOrName": PROJECT, "slug": SLUG,
             "requestBody": {"generate": {"note": NOTE}}},
            tmpdir, "generate",
        )
        log(f"bypass generate: exit={gen.returncode} parse_ok={gen.parse_ok} "
            f"timeout={gen.timed_out} stderr_bytes={gen.stderr_bytes}")
        generate_failed = gen.timed_out or gen.returncode != 0 or not gen.parse_ok
        gen_entries = bypass_entries(gen.parsed) if gen.parse_ok else {}
        # Identification is by this run's unique note in the
        # generate response bypass map. Verified on the real
        # project 14 Dec 2026: get_project returns a trimmed
        # view with no protectionBypass field at all, while
        # generate/revoke responses carry the full map,
        # including pre-existing entries (an isEnvVar bypass
        # from cycle 17). Entries without our note are
        # pre-existing and are never used or revoked; they
        # form the base set the revoke response map must
        # return to.
        ours = {k: n for k, n in gen_entries.items() if n == NOTE}
        pre_existing = {k: n for k, n in gen_entries.items() if n != NOTE}
        log(f"generate response bypass entries: {len(gen_entries)} "
            f"(ours by note: {len(ours)}, pre-existing: {len(pre_existing)})")

        if generate_failed:
            # Secondary discovery: a list view that does expose
            # entries may show ours by note after a timeout or
            # unparseable generate response.
            listed, _ = list_bypasses(tmpdir, "after-generate-failed")
            if listed:
                for k, n in listed.items():
                    if n == NOTE:
                        ours.setdefault(k, n)
            if not ours:
                # Nothing identifiable. That cannot prove
                # nothing was created (the list view may be
                # blind), so fail closed with recovery info
                # keyed by the note for manual revocation.
                path = write_recovery(
                    [], "generate failed and no bypass with this run's note "
                        "could be identified", None)
                log(f"CLEANUP UNCONFIRMED: generate outcome unknown; "
                    f"recovery info at {path}")
                keep_tmpdir = path is None
                return EXIT_CLEANUP_UNCONFIRMED
            base = pre_existing if gen_entries else None
            ok = cleanup_new_entries(
                ours, base, tmpdir, "generate-failed",
                "generate failed after possible creation", None)
            return 3 if ok else EXIT_CLEANUP_UNCONFIRMED
        if len(ours) != 1:
            if ours:
                ok = cleanup_new_entries(
                    ours, pre_existing, tmpdir, "candidate",
                    f"expected exactly one bypass with this run's note, "
                    f"found {len(ours)}", None)
                return 4 if ok else EXIT_CLEANUP_UNCONFIRMED
            path = write_recovery(
                [], "generate succeeded but no bypass carries this run's note",
                None)
            log(f"CLEANUP UNCONFIRMED: no bypass identified by note; "
                f"recovery info at {path}")
            keep_tmpdir = path is None
            return EXIT_CLEANUP_UNCONFIRMED
        secret, note = next(iter(ours.items()))
        log("bypass identified by unique note in generate response map")

        secret_file = os.path.join(tmpdir, "bypass-secret")
        fd = os.open(secret_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as fh:
            fh.write(secret)

        env = dict(os.environ)
        env["BYPASS_SECRET_FILE"] = secret_file
        env.pop("INVITE_CODE", None)
        lifecycle_rc = None
        try:
            run = subprocess.run(
                [sys.executable, LIFECYCLE], env=env, input=invite + "\n",
                capture_output=True, text=True, timeout=1500,
            )
            lifecycle_rc = run.returncode
            print("--- lifecycle output ---", flush=True)
            print(run.stdout, end="", flush=True)
            if run.stderr.strip():
                print("--- lifecycle stderr (tail) ---", flush=True)
                print(run.stderr[-2000:], flush=True)
        except subprocess.TimeoutExpired as exc:
            lifecycle_rc = 124
            print("--- lifecycle output (timeout) ---", flush=True)
            if exc.stdout:
                print(exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else exc.stdout, flush=True)
            log("lifecycle timed out; revoking bypass fail-closed")
        log(f"lifecycle exit={lifecycle_rc}")

        ok = cleanup_new_entries(
            {secret: note}, pre_existing, tmpdir, "main",
            "main revoke unconfirmed", lifecycle_rc)
        if not ok:
            return EXIT_CLEANUP_UNCONFIRMED
        entries, _ = list_bypasses(tmpdir, "final")
        if entries is None or secret in entries or (
            entries and set(entries) != set(pre_existing)
        ):
            path = write_recovery(
                [(secret, note)], "final bypass list does not match pre-existing set",
                lifecycle_rc)
            log(f"CLEANUP UNCONFIRMED: final list mismatch; recovery info at {path}")
            keep_tmpdir = path is None
            return EXIT_CLEANUP_UNCONFIRMED
        log(f"bypass cleanup confirmed: revoke map back to "
            f"{len(pre_existing)} pre-existing entr"
            f"{'y' if len(pre_existing) == 1 else 'ies'}, "
            f"list-view count final {len(entries)} "
            f"(pre-run list-view {len(pre_run)})")
        return lifecycle_rc if lifecycle_rc is not None else 1
    finally:
        if keep_tmpdir or RECOVERY_WRITE_FAILED:
            log(f"temp dir kept for recovery: {tmpdir}")
        else:
            shutil.rmtree(tmpdir, ignore_errors=True)
            log(f"secret files deleted: {not os.path.exists(tmpdir)}")


if __name__ == "__main__":
    sys.exit(main())
