#!/usr/bin/env python3
"""Cycle 20 staging lifecycle runner with fail-closed bypass cleanup.

Filenames keep their cycle 19 names (renaming would churn the
package.json test wiring and the cycle 19 proof references for
no safety gain); the logic is cycle 20.

Creates a fresh Vercel automation bypass for the private staging
project, runs the 23-check lifecycle script against it, then
revokes the bypass and verifies the revocation before exiting.

Fail-closed rules (GPT F-18-01 / Claude F6, tightened cycle 20
for GPT F19-01 / Claude N19-3, F19-02, N19-4):
- Ours is identified by this run's unique note in the
  generate response bypass map; every other entry in that map
  is pre-existing and is never used or revoked. (Verified on
  the real project: get_project returns a trimmed view with
  no protectionBypass field, while generate/revoke responses
  carry the full map.) After the cycle 20 standing-bypass
  revocation, pre-existing entries are expected to be zero;
  the runner still never touches any pre-existing entry it
  finds during a run, and a nonzero count is not by itself a
  failure. Note on the cycle 17 record: an isEnvVar bypass
  entry from cycle 17 was still present in the cycle 19
  generate map, so any earlier claim that cycle 17 left zero
  bypass entries behind was wrong; the blind get_project list
  view (count 0) never proved that.
- The generate response must carry a protectionBypass map
  that is present, a dict, and well-formed (32-char keys,
  dict values). A missing, wrong-type, or malformed map, an
  error shape, a nonzero exit, an unparseable response, or a
  timeout all make generate "failed": candidates found by
  note are revoked, but because the pre-existing base set is
  then unknown, cleanup can never be confirmed and the run
  exits 10 with recovery info, even if the bypass was in
  fact revoked.
- Revoke is confirmed only when ALL of these hold: the revoke
  call exits 0, its structured response parses with no error
  shape (including a 403 JSON body, success=false, or a
  statusCode >= 400), the response carries a present,
  well-formed protectionBypass dict whose key set is exactly
  the expected remaining set (pre-existing base plus any
  candidates this cleanup has not revoked yet, including the
  empty set), and a fresh get_project re-list does not show
  the secret or any entry outside that expected set. A
  {"success": true} response with no map confirms nothing,
  even when the list view is blind and empty.
- Any unconfirmed revoke makes the whole run exit 10, even
  if the lifecycle passed. Recovery info (including the
  secret) is preserved in a 0600 file outside the temp dir;
  its path is printed, the secret never is. If the recovery
  file cannot be written, the 0700 temp dir is kept and its
  path printed instead. The temp dir (and the secret file in
  it) is deleted only after confirmed cleanup or after
  recovery info was preserved outside it.
- Pre-generate guards (F19-02), all refusing before any
  bypass is generated: EXPECTED_COMMIT is required and
  nonempty and must match the deployment commit exactly;
  the deployment branch must match EXPECTED_BRANCH (default
  fix/round-15) exactly; the deployment state must be READY;
  ssoProtection.enabled must be true; and the unauthenticated
  negative control must be protection-specific, meaning a
  302 redirect to a vercel.com host, or a 401/403 carrying
  an explicit Vercel deployment-protection marker in its
  headers or body. An app-level 302 elsewhere, or a bare
  401/403, refuses.
- Interrupts (N19-4): SIGINT, SIGTERM, SIGHUP, and
  KeyboardInterrupt during the lifecycle, during generate,
  or after generate all attempt fail-closed revoke (or write
  recovery info keyed by the note when no secret was ever
  identified) before exiting nonzero; the secret file is
  never deleted without a revoke attempt or preserved
  recovery. A first signal during cleanup itself lets the
  revoke finish; a second signal forces the recovery path.
  Exit is 10 when cleanup is unconfirmed, otherwise
  128 + signum.

Exit codes: 0 lifecycle passed and cleanup confirmed;
lifecycle exit code when it failed but cleanup is confirmed;
2 usage (including missing EXPECTED_COMMIT); 3 generate
failed, cleanup confirmed; 4 bypass could not be identified,
cleanup confirmed; 5 deployment guard refused (commit,
branch, or READY state; no bypass created); 6 protection
guard refused (SSO disabled or negative control not
protection-specific; no bypass created); 10 cleanup
unconfirmed; 128 + signum when interrupted with cleanup
confirmed.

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
EXPECTED_COMMIT (required, exact deployment commit),
EXPECTED_BRANCH (default fix/round-15),
NEON_PROJECT (recorded in the transcript, operator-supplied),
LIFECYCLE_SCRIPT, RECOVERY_DIR, TOOL_TIMEOUT (default 180).
"""
import contextlib
import datetime
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlparse

VERCEL = os.environ.get("VERCEL_CLI", "/opt/hatch/bin/vercel")
PROJECT = os.environ.get("VERCEL_PROJECT", "heymuse-staging")
SLUG = os.environ.get("VERCEL_TEAM_SLUG")
BASE = os.environ.get("BASE", "https://heymuse-staging.vercel.app")
EXPECTED_COMMIT = (os.environ.get("EXPECTED_COMMIT") or "").strip()
EXPECTED_BRANCH = os.environ.get("EXPECTED_BRANCH", "fix/round-15").strip()
TOOL_TIMEOUT = float(os.environ.get("TOOL_TIMEOUT", "180"))
NOTE = f"cycle20 staging api checks {int(time.time())}"
HERE = os.path.dirname(os.path.abspath(__file__))
LIFECYCLE = os.environ.get(
    "LIFECYCLE_SCRIPT", os.path.join(HERE, "cycle19-staging-api-lifecycle.py")
)
EXIT_CLEANUP_UNCONFIRMED = 10
RECOVERY_WRITE_FAILED = False
INTERRUPTED_SIGNUM = None
ACTIVE_CHILD = None
CLEANUP_DEPTH = 0
# Cleanup obligation for the interrupt / unexpected-error paths.
RUN_STATE = {
    "tmpdir": None,
    "ours": {},
    "base": None,
    "base_known": False,
    "generate_started": False,
    "confirmed_secrets": set(),
    "cleanup_confirmed": False,
    "recovery_written": False,
    "lifecycle_rc": None,
}
PROTECTION_MARKERS = (
    "deployment protection",
    "_vercel_sso",
    "sso-api",
    "vercel.com/sso",
)


class RunnerInterrupted(Exception):
    def __init__(self, signum):
        super().__init__(f"interrupted by signal {signum}")
        self.signum = signum


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log(msg):
    print(f"{stamp()} {msg}", flush=True)


@contextlib.contextmanager
def cleanup_phase():
    """Inside cleanup, a first signal is recorded but does not
    abort the revoke/recovery in flight; the exit code is
    adjusted afterwards. A second signal forces recovery."""
    global CLEANUP_DEPTH
    CLEANUP_DEPTH += 1
    try:
        yield
    finally:
        CLEANUP_DEPTH -= 1


def _kill_child_group(proc, sig):
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, sig)
    except (ProcessLookupError, PermissionError, OSError):
        try:
            proc.send_signal(sig)
        except Exception:
            pass


def _signal_handler(signum, frame):
    global INTERRUPTED_SIGNUM
    first = INTERRUPTED_SIGNUM is None
    if first:
        INTERRUPTED_SIGNUM = signum
    if CLEANUP_DEPTH > 0 and first:
        return
    _kill_child_group(ACTIVE_CHILD, signal.SIGTERM if first else signal.SIGKILL)
    raise RunnerInterrupted(signum)


def install_signal_handlers():
    for name in ("SIGINT", "SIGTERM", "SIGHUP"):
        sig = getattr(signal, name, None)
        if sig is not None:
            signal.signal(sig, _signal_handler)


def _handled_signals():
    return [getattr(signal, n) for n in ("SIGINT", "SIGTERM", "SIGHUP")
            if getattr(signal, n, None) is not None]


@contextlib.contextmanager
def _signals_blocked():
    """Block handled signals across child spawn + registration
    so a signal cannot raise between Popen returning and
    ACTIVE_CHILD being set, orphaning the child. Children
    unblock again in _child_unblock_signals: an inherited
    blocked mask would make the group kill in the signal
    handler a no-op until the SIGKILL reap."""
    sigs = _handled_signals()
    if not hasattr(signal, "pthread_sigmask") or not sigs:
        yield
        return
    old = signal.pthread_sigmask(signal.SIG_BLOCK, sigs)
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, old)


def _child_unblock_signals():
    if hasattr(signal, "pthread_sigmask"):
        signal.pthread_sigmask(signal.SIG_UNBLOCK, _handled_signals())


class ChildResult:
    def __init__(self, returncode, stdout_bytes, stderr_bytes, timed_out=False):
        self.returncode = returncode
        self.stdout_bytes = stdout_bytes or b""
        self.stderr_bytes = stderr_bytes or b""
        self.timed_out = timed_out


def run_child(argv, timeout, input_bytes=None, env=None, stdout_path=None):
    """Run one child in its own process group, registered as
    ACTIVE_CHILD so the signal handler can kill the group.
    RunnerInterrupted / KeyboardInterrupt propagate after the
    child group is killed and reaped."""
    global ACTIVE_CHILD
    out_fh = open(stdout_path, "wb") if stdout_path else None
    proc = None
    try:
        with _signals_blocked():
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.PIPE if input_bytes is not None else subprocess.DEVNULL,
                stdout=out_fh if out_fh else subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                start_new_session=True,
                preexec_fn=_child_unblock_signals,
            )
            ACTIVE_CHILD = proc
        try:
            out, err = proc.communicate(input=input_bytes, timeout=timeout)
            return ChildResult(proc.returncode, out, err)
        except subprocess.TimeoutExpired:
            _kill_child_group(proc, signal.SIGKILL)
            out, err = proc.communicate()
            return ChildResult(None, out, err, timed_out=True)
        except (RunnerInterrupted, KeyboardInterrupt):
            _kill_child_group(proc, signal.SIGTERM)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                _kill_child_group(proc, signal.SIGKILL)
                proc.wait()
            raise
    finally:
        ACTIVE_CHILD = None
        if out_fh:
            out_fh.close()


def sha256_of(path):
    try:
        return hashlib.sha256(open(path, "rb").read()).hexdigest()
    except (RunnerInterrupted, KeyboardInterrupt):
        raise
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
    except (RunnerInterrupted, KeyboardInterrupt):
        raise
    except Exception:
        return None, False
    if isinstance(data, dict) and data.get("isError"):
        return data, False
    if isinstance(data, dict) and isinstance(data.get("content"), list):
        for item in data["content"]:
            if isinstance(item, dict) and item.get("text"):
                try:
                    inner = json.loads(item["text"])
                except (RunnerInterrupted, KeyboardInterrupt):
                    raise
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
    os.close(fd)
    try:
        child = run_child(
            [VERCEL, "call-tool", "--name", name,
             "--arguments-json", json.dumps(arguments)],
            timeout=TOOL_TIMEOUT, stdout_path=outfile,
        )
        raw = open(outfile).read()
        parsed, ok = parse_result_text(raw)
        return ToolResult(child.returncode, parsed, ok,
                          len(child.stderr_bytes), timed_out=child.timed_out)
    except (RunnerInterrupted, KeyboardInterrupt):
        raise
    except Exception as exc:
        log(f"tool {name} ({label}) error: {type(exc).__name__}")
        return ToolResult(None, None, False, 0)


def _collect_bypass_maps(node, found):
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "protectionBypass":
                found.append(value)
            _collect_bypass_maps(value, found)
    elif isinstance(node, list):
        for value in node:
            _collect_bypass_maps(value, found)


def validated_bypass_map(node):
    """Validate every protectionBypass field in a parsed
    response. Returns (status, entries) where status is
    "ok", "missing", or "invalid" and entries maps secret to
    note (None unless status is "ok"). A map is well-formed
    only when present, a dict, every key is a 32-char bypass
    secret, every value is a dict whose note is a string or
    absent, and multiple maps in one response agree exactly.
    Keys are the secrets; callers must never print them."""
    maps = []
    _collect_bypass_maps(node, maps)
    if not maps:
        return "missing", None
    entries = None
    for bypass in maps:
        if not isinstance(bypass, dict):
            return "invalid", None
        current = {}
        for key, meta in bypass.items():
            if not re.fullmatch(r"[a-zA-Z0-9]{32}", key):
                return "invalid", None
            if not isinstance(meta, dict):
                return "invalid", None
            note = meta.get("note")
            if note is not None and not isinstance(note, str):
                return "invalid", None
            current[key] = note
        if entries is None:
            entries = current
        elif entries != current:
            return "invalid", None
    return "ok", entries


def has_error_shape(node, depth=0):
    # Error shapes at the top levels of a generate/revoke/list
    # response: isError, an error field, success=false, a
    # statusCode >= 400 (the 403 JSON body shape), or a
    # forbidden/unauthorized code. The protectionBypass
    # subtree is skipped (entry metadata is not a response
    # error) and deep nesting is ignored so an unrelated
    # nested field in a full project object cannot by itself
    # invalidate an otherwise exact confirmation; anything
    # ambiguous still fails closed through the exact-map rule.
    if depth > 1:
        return False
    if isinstance(node, dict):
        if node.get("isError") or node.get("error"):
            return True
        if node.get("success") is False:
            return True
        for key in ("statusCode", "status_code", "httpStatus"):
            value = node.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and value >= 400:
                return True
        if depth <= 1 and node.get("code") in ("forbidden", "unauthorized"):
            return True
        return any(
            has_error_shape(value, depth + 1)
            for key, value in node.items() if key != "protectionBypass"
        )
    if isinstance(node, list):
        return any(has_error_shape(value, depth + 1) for value in node)
    return False


def list_bypasses(tmpdir, label):
    """Fresh get_project re-list. Returns (entries, project),
    where entries is {} for the blind trimmed view (no
    protectionBypass field at all), or (None, None) when the
    list cannot be confirmed (call failure, error shape, or a
    present-but-malformed bypass map)."""
    res = call_tool("get_project", {"idOrName": PROJECT, "slug": SLUG}, tmpdir, label)
    if res.timed_out or res.returncode != 0 or not res.parse_ok \
            or not isinstance(res.parsed, dict) or has_error_shape(res.parsed):
        log(f"get_project ({label}): exit={res.returncode} parse_ok={res.parse_ok} "
            f"timeout={res.timed_out} stderr_bytes={res.stderr_bytes}")
        return None, None
    status, entries = validated_bypass_map(res.parsed)
    if status == "invalid":
        log(f"get_project ({label}): protectionBypass map malformed")
        return None, None
    return (entries if status == "ok" else {}), res.parsed


def write_recovery(secrets_with_notes, reason, lifecycle_rc):
    """Preserve recovery info in a 0600 file outside tmpdir.
    Returns the path, or None when it could not be written.
    The secret is in the file only, never printed."""
    global RECOVERY_WRITE_FAILED
    recovery_dir = os.environ.get(
        "RECOVERY_DIR",
        os.path.join(os.path.expanduser("~"), ".local", "state",
                     "heymuse-staging-recovery"),
    )
    with cleanup_phase():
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
            RUN_STATE["recovery_written"] = True
            return path
        except (RunnerInterrupted, KeyboardInterrupt):
            RECOVERY_WRITE_FAILED = True
            raise
        except Exception as exc:
            RECOVERY_WRITE_FAILED = True
            log(f"recovery file write failed: {type(exc).__name__}")
            return None


def revoke_and_verify(secret, note, base, tmpdir, label, allowed_extra=()):
    """Revoke one bypass and confirm it, cycle 20 exact-map
    rule: confirmed only when the revoke call exits 0, parses
    with no error shape, carries a present well-formed
    protectionBypass dict whose key set is exactly the
    expected remaining set (base plus allowed_extra, the
    candidates not yet revoked; empty set included), and the
    re-list shows nothing outside that set. When base is
    unknown (None) confirmation is impossible by construction.
    One retry when the first attempt does not confirm, except
    when the map already proves the exact state but the
    response itself was dirty: that fails closed at once.
    Returns True only when confirmed."""
    expected = None if base is None else set(base) | set(allowed_extra)
    for attempt in (1, 2):
        with cleanup_phase():
            res = call_tool(
                "update_project_protection_bypass",
                {"idOrName": PROJECT, "slug": SLUG,
                 "requestBody": {"revoke": {"secret": secret, "regenerate": False}}},
                tmpdir, f"revoke-{label}-{attempt}",
            )
            map_status, map_entries = (
                validated_bypass_map(res.parsed) if res.parse_ok
                else ("missing", None)
            )
            map_exact = (
                map_status == "ok" and expected is not None
                and set(map_entries) == expected and secret not in map_entries
            )
            response_clean = (
                not res.timed_out and res.returncode == 0 and res.parse_ok
                and not has_error_shape(res.parsed) and map_exact
            )
            log(f"bypass revoke ({label} attempt {attempt}): exit={res.returncode} "
                f"parse_ok={res.parse_ok} timeout={res.timed_out} "
                f"map_status={map_status} map_exact={map_exact} "
                f"response_bypass_count="
                f"{len(map_entries) if map_entries is not None else 'unknown'} "
                f"expected_remaining_count="
                f"{len(expected) if expected is not None else 'unknown'} "
                f"stderr_bytes={res.stderr_bytes}")
            entries, _ = list_bypasses(tmpdir, f"after-revoke-{label}-{attempt}")
            if entries is None:
                log(f"bypass re-list after revoke ({label} attempt {attempt}): "
                    f"unconfirmed")
                list_clean = False
            else:
                log(f"bypass list-view count after revoke "
                    f"({label} attempt {attempt}): {len(entries)}")
                list_ceiling = expected if expected is not None else (
                    set(map_entries) if map_entries is not None else set()
                )
                list_clean = secret not in entries and set(entries) <= list_ceiling
        if response_clean and list_clean:
            return True
        if map_exact and list_clean:
            log(f"bypass revoke ({label}): exact map but response unconfirmed, "
                f"failing closed")
            return False
        if attempt == 1:
            log(f"bypass revoke ({label}): not confirmed, retrying once")
    return False


def cleanup_new_entries(new_entries, base, tmpdir, label, reason, lifecycle_rc):
    """Revoke every new entry fail-closed, skipping any already
    confirmed in an earlier cleanup pass (interrupt re-entry).
    Returns True when all confirmed gone; otherwise preserves
    recovery info for the unconfirmed ones and returns False."""
    unconfirmed = []
    ordered = sorted(new_entries.items(), key=lambda kv: str(kv[1]))
    with cleanup_phase():
        for i, (secret, note) in enumerate(ordered):
            if secret in RUN_STATE["confirmed_secrets"]:
                continue
            remaining = [
                s for s, _ in ordered[i + 1:]
                if s not in RUN_STATE["confirmed_secrets"]
            ]
            if revoke_and_verify(secret, note, base, tmpdir, f"{label}{i}",
                                 allowed_extra=remaining):
                RUN_STATE["confirmed_secrets"].add(secret)
            else:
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
    RUN_STATE["cleanup_confirmed"] = True
    return True


def finish(rc):
    """A signal recorded during cleanup (first signal, revoke
    allowed to finish) still makes the run exit nonzero."""
    if INTERRUPTED_SIGNUM is not None and rc != EXIT_CLEANUP_UNCONFIRMED:
        return 128 + INTERRUPTED_SIGNUM
    return rc


def handle_interrupt(signum):
    """Fail-closed cleanup after SIGINT/SIGTERM/SIGHUP or
    KeyboardInterrupt. Attempts revoke for every identified
    bypass, discovery plus revoke when generate had started
    but no secret was identified, and recovery info keyed by
    the note when nothing can be identified. Returns 10 when
    cleanup is unconfirmed, otherwise 128 + signum."""
    log(f"interrupted by signal {signum}; attempting fail-closed cleanup")
    tmpdir = RUN_STATE["tmpdir"]
    if not tmpdir or not (RUN_STATE["ours"] or RUN_STATE["generate_started"]):
        return 128 + signum
    lifecycle_rc = RUN_STATE["lifecycle_rc"]
    try:
        with cleanup_phase():
            if not RUN_STATE["ours"] and RUN_STATE["generate_started"]:
                listed, _ = list_bypasses(tmpdir, "interrupt-discovery")
                if listed:
                    RUN_STATE["ours"] = {
                        k: n for k, n in listed.items() if n == NOTE
                    }
            if RUN_STATE["ours"]:
                base = RUN_STATE["base"] if RUN_STATE["base_known"] else None
                ok = cleanup_new_entries(
                    RUN_STATE["ours"], base, tmpdir, "interrupt",
                    f"interrupted by signal {signum}", lifecycle_rc)
                return EXIT_CLEANUP_UNCONFIRMED if not ok else 128 + signum
            path = write_recovery(
                [], f"interrupted by signal {signum} after generate started "
                    f"and no bypass with this run's note could be identified",
                lifecycle_rc)
            log(f"CLEANUP UNCONFIRMED: interrupt with unidentified bypass; "
                f"recovery info at {path}")
            return EXIT_CLEANUP_UNCONFIRMED
    except (RunnerInterrupted, KeyboardInterrupt):
        # Second signal forced its way through cleanup: preserve
        # recovery info for whatever is still unconfirmed.
        global RECOVERY_WRITE_FAILED
        remaining = [
            (s, n) for s, n in RUN_STATE["ours"].items()
            if s not in RUN_STATE["confirmed_secrets"]
        ]
        try:
            path = write_recovery(
                remaining,
                f"second interrupt during cleanup after signal {signum}",
                lifecycle_rc)
            log(f"CLEANUP UNCONFIRMED: second interrupt during cleanup; "
                f"recovery info at {path}")
        except (RunnerInterrupted, KeyboardInterrupt):
            RECOVERY_WRITE_FAILED = True
            log("CLEANUP UNCONFIRMED: recovery write interrupted; "
                "temp dir will be kept")
        return EXIT_CLEANUP_UNCONFIRMED


def run(tmpdir, invite):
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
    except (RunnerInterrupted, KeyboardInterrupt):
        raise
    except Exception:
        pass
    log(f"schema_version (lib/db.ts)={schema_version}")
    log(f"expected_commit={EXPECTED_COMMIT} expected_branch={EXPECTED_BRANCH}")

    pre_run, project = list_bypasses(tmpdir, "pre-run")
    if pre_run is None:
        log("pre-run bypass list unconfirmed; refusing to generate")
        return EXIT_CLEANUP_UNCONFIRMED
    log(f"bypass list-view count pre-run: {len(pre_run)}")
    sso = project.get("ssoProtection") if isinstance(project, dict) else None
    log(f"ssoProtection={json.dumps(sso)}")
    log(f"passwordProtection={json.dumps(project.get('passwordProtection'))}")
    if not isinstance(sso, dict) or sso.get("enabled") is not True:
        log("ssoProtection.enabled is not true; refusing to generate a bypass")
        return 6

    dep = call_tool(
        "get_deployment",
        {"idOrUrl": BASE.replace("https://", "").replace("http://", "").strip("/"),
         "slug": SLUG, "withGitRepoInfo": "true"},
        tmpdir, "deployment",
    )
    deployment = {}
    if dep.parse_ok and isinstance(dep.parsed, dict) \
            and not has_error_shape(dep.parsed):
        candidate = dep.parsed.get("deployment") or dep.parsed
        if isinstance(candidate, dict):
            deployment = candidate
    meta = deployment.get("meta") if isinstance(deployment.get("meta"), dict) else {}
    state = deployment.get("readyState") or deployment.get("state")
    log(f"deployment id={deployment.get('id')} url={deployment.get('url')} "
        f"state={state} target={deployment.get('target')}")
    log(f"deployment commit={meta.get('githubCommitSha')} "
        f"branch={meta.get('githubCommitRef')}")
    if dep.timed_out or dep.returncode != 0 or not dep.parse_ok or not deployment:
        log("deployment lookup unconfirmed; refusing to generate a bypass")
        return 5
    if state != "READY":
        log(f"deployment state {state!r} is not READY; refusing to generate")
        return 5
    if meta.get("githubCommitSha") != EXPECTED_COMMIT:
        log(f"deployment commit does not match EXPECTED_COMMIT={EXPECTED_COMMIT}; "
            "refusing to generate a bypass")
        return 5
    if meta.get("githubCommitRef") != EXPECTED_BRANCH:
        log(f"deployment branch does not match EXPECTED_BRANCH={EXPECTED_BRANCH}; "
            "refusing to generate a bypass")
        return 5

    # Negative control: unauthenticated request must be gated
    # by Vercel deployment protection specifically, not merely
    # redirected or refused by the app itself.
    headers_path = os.path.join(tmpdir, "unauth-headers")
    body_path = os.path.join(tmpdir, "unauth-body")
    unauth = run_child(
        ["curl", "-s", "-D", headers_path, "-o", body_path,
         "-w", "%{http_code} %{redirect_url}",
         "--max-time", "60", BASE + "/"],
        timeout=90, env=dict(os.environ),
    )
    parts = unauth.stdout_bytes.decode("utf-8", "replace").strip().split(" ", 1)
    code = parts[0] if parts else "?"
    redirect_url = parts[1] if len(parts) > 1 else ""
    redirect_host = urlparse(redirect_url).hostname or ""
    marker_text = ""
    for path in (headers_path, body_path):
        try:
            marker_text += open(path, "rb").read().decode("utf-8", "replace")
        except (RunnerInterrupted, KeyboardInterrupt):
            raise
        except Exception:
            pass
    protection_marker = any(m in marker_text.lower() for m in PROTECTION_MARKERS)
    log(f"unauthenticated GET / status={code} "
        f"redirect_host={redirect_host or 'none'} "
        f"protection_marker={protection_marker}")
    gated = (
        (code == "302" and redirect_host == "vercel.com")
        or (code in ("401", "403") and protection_marker)
    )
    if unauth.timed_out or not gated:
        log("staging does not look protection-gated; refusing to generate a bypass")
        return 6

    if INTERRUPTED_SIGNUM is not None:
        raise RunnerInterrupted(INTERRUPTED_SIGNUM)
    RUN_STATE["generate_started"] = True
    gen = call_tool(
        "update_project_protection_bypass",
        {"idOrName": PROJECT, "slug": SLUG,
         "requestBody": {"generate": {"note": NOTE}}},
        tmpdir, "generate",
    )
    map_status, map_entries = (
        validated_bypass_map(gen.parsed) if gen.parse_ok else ("missing", None)
    )
    log(f"bypass generate: exit={gen.returncode} parse_ok={gen.parse_ok} "
        f"timeout={gen.timed_out} map_status={map_status} "
        f"stderr_bytes={gen.stderr_bytes}")
    generate_failed = (
        gen.timed_out or gen.returncode != 0 or not gen.parse_ok
        or has_error_shape(gen.parsed) or map_status != "ok"
    )
    # Identification is by this run's unique note in the
    # generate response bypass map, and the base set for the
    # exact revoke confirmation comes from that same map.
    # Without a well-formed map the base is unknown and
    # cleanup can never be confirmed (exit 10), however the
    # revoke itself turns out. Pre-existing entries are
    # expected to be zero after the cycle 20 standing-bypass
    # revocation and are never touched either way.
    ours = {}
    pre_existing = {}
    if map_status == "ok":
        ours = {k: n for k, n in map_entries.items() if n == NOTE}
        pre_existing = {k: n for k, n in map_entries.items() if n != NOTE}
        RUN_STATE["ours"] = dict(ours)
        RUN_STATE["base"] = dict(pre_existing)
        RUN_STATE["base_known"] = True
        log(f"generate response bypass entries: {len(map_entries)} "
            f"(ours by note: {len(ours)}, pre-existing: {len(pre_existing)})")
    else:
        log("generate response has no well-formed protectionBypass map; "
            "base set unknown, cleanup cannot be confirmed")

    if generate_failed:
        with cleanup_phase():
            # Secondary discovery: a list view that does expose
            # entries may show ours by note after a timeout or
            # unparseable generate response.
            if not ours:
                listed, _ = list_bypasses(tmpdir, "after-generate-failed")
                if listed:
                    ours = {k: n for k, n in listed.items() if n == NOTE}
                    RUN_STATE["ours"] = dict(ours)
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
                return EXIT_CLEANUP_UNCONFIRMED
            base = pre_existing if RUN_STATE["base_known"] else None
            ok = cleanup_new_entries(
                ours, base, tmpdir, "generate-failed",
                "generate failed after possible creation", None)
            return finish(3 if ok else EXIT_CLEANUP_UNCONFIRMED)
    if len(ours) != 1:
        with cleanup_phase():
            if ours:
                ok = cleanup_new_entries(
                    ours, pre_existing, tmpdir, "candidate",
                    f"expected exactly one bypass with this run's note, "
                    f"found {len(ours)}", None)
                return finish(4 if ok else EXIT_CLEANUP_UNCONFIRMED)
            path = write_recovery(
                [], "generate succeeded but no bypass carries this run's note",
                None)
            log(f"CLEANUP UNCONFIRMED: no bypass identified by note; "
                f"recovery info at {path}")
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
    if INTERRUPTED_SIGNUM is not None:
        raise RunnerInterrupted(INTERRUPTED_SIGNUM)
    child = run_child(
        [sys.executable, LIFECYCLE], timeout=1500,
        input_bytes=(invite + "\n").encode(), env=env,
    )
    lifecycle_rc = 124 if child.timed_out else child.returncode
    RUN_STATE["lifecycle_rc"] = lifecycle_rc
    print("--- lifecycle output ---", flush=True)
    print(child.stdout_bytes.decode("utf-8", "replace"), end="", flush=True)
    if child.timed_out:
        log("lifecycle timed out; revoking bypass fail-closed")
    stderr_text = child.stderr_bytes.decode("utf-8", "replace")
    if stderr_text.strip():
        print("--- lifecycle stderr (tail) ---", flush=True)
        print(stderr_text[-2000:], flush=True)
    log(f"lifecycle exit={lifecycle_rc}")

    ok = cleanup_new_entries(
        {secret: note}, pre_existing, tmpdir, "main",
        "main revoke unconfirmed", lifecycle_rc)
    if not ok:
        return EXIT_CLEANUP_UNCONFIRMED
    with cleanup_phase():
        entries, _ = list_bypasses(tmpdir, "final")
    if entries is None or secret in entries or not set(entries) <= set(pre_existing):
        path = write_recovery(
            [(secret, note)], "final bypass list does not match pre-existing set",
            lifecycle_rc)
        log(f"CLEANUP UNCONFIRMED: final list mismatch; recovery info at {path}")
        return EXIT_CLEANUP_UNCONFIRMED
    log(f"bypass cleanup confirmed: revoke map back to "
        f"{len(pre_existing)} pre-existing entr"
        f"{'y' if len(pre_existing) == 1 else 'ies'}, "
        f"list-view count final {len(entries)} "
        f"(pre-run list-view {len(pre_run)})")
    return finish(lifecycle_rc if lifecycle_rc is not None else 1)


def main():
    install_signal_handlers()
    if not SLUG:
        print("missing VERCEL_TEAM_SLUG env")
        return 2
    if not EXPECTED_COMMIT:
        print("missing EXPECTED_COMMIT env (required, exact deployment commit)")
        return 2
    if not EXPECTED_BRANCH:
        print("empty EXPECTED_BRANCH env")
        return 2
    tmpdir = None
    try:
        invite = sys.stdin.readline().strip()
        if not invite:
            print("missing invite code on stdin")
            return 2
        tmpdir = tempfile.mkdtemp(prefix="heymuse-c20-")
        os.chmod(tmpdir, 0o700)
        RUN_STATE["tmpdir"] = tmpdir
        return run(tmpdir, invite)
    except RunnerInterrupted as exc:
        return handle_interrupt(exc.signum)
    except KeyboardInterrupt:
        return handle_interrupt(signal.SIGINT)
    except Exception as exc:
        # Unexpected failure: never delete the secret file
        # without a revoke attempt or preserved recovery.
        log(f"unexpected runner error: {type(exc).__name__}")
        if RUN_STATE["ours"] or RUN_STATE["generate_started"]:
            return handle_interrupt(INTERRUPTED_SIGNUM or signal.SIGTERM) \
                if INTERRUPTED_SIGNUM is not None else _cleanup_after_error()
        return 1
    finally:
        if tmpdir:
            obligation = bool(RUN_STATE["ours"] or RUN_STATE["generate_started"])
            keep = RECOVERY_WRITE_FAILED or (
                obligation
                and not RUN_STATE["cleanup_confirmed"]
                and not RUN_STATE["recovery_written"]
            )
            if keep:
                log(f"temp dir kept for recovery: {tmpdir}")
            else:
                shutil.rmtree(tmpdir, ignore_errors=True)
                log(f"secret files deleted: {not os.path.exists(tmpdir)}")


def _cleanup_after_error():
    """Unexpected error with a cleanup obligation but no
    signal: attempt revoke/recovery, exit 10 unless cleanup
    is confirmed, in which case the error still exits 1."""
    tmpdir = RUN_STATE["tmpdir"]
    try:
        with cleanup_phase():
            if not RUN_STATE["ours"] and RUN_STATE["generate_started"]:
                listed, _ = list_bypasses(tmpdir, "error-discovery")
                if listed:
                    RUN_STATE["ours"] = {
                        k: n for k, n in listed.items() if n == NOTE
                    }
            if RUN_STATE["ours"]:
                base = RUN_STATE["base"] if RUN_STATE["base_known"] else None
                ok = cleanup_new_entries(
                    RUN_STATE["ours"], base, tmpdir, "error",
                    "unexpected runner error", RUN_STATE["lifecycle_rc"])
                return 1 if ok else EXIT_CLEANUP_UNCONFIRMED
            path = write_recovery(
                [], "unexpected runner error after generate started and no "
                    "bypass with this run's note could be identified",
                RUN_STATE["lifecycle_rc"])
            log(f"CLEANUP UNCONFIRMED: error with unidentified bypass; "
                f"recovery info at {path}")
            return EXIT_CLEANUP_UNCONFIRMED
    except (RunnerInterrupted, KeyboardInterrupt) as exc:
        signum = exc.signum if isinstance(exc, RunnerInterrupted) else signal.SIGINT
        return handle_interrupt(signum)


if __name__ == "__main__":
    sys.exit(main())
