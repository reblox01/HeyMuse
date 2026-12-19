#!/usr/bin/env python3
"""Cycle 23 staging lifecycle runner with fail-closed bypass cleanup.

Filenames keep their cycle 19 names (renaming would churn the
package.json test wiring and the cycle 19 proof references for
no safety gain); the logic is cycle 23.

Creates a fresh Vercel automation bypass for the private staging
project, runs the 23-check lifecycle script against it, then
revokes the bypass and verifies the revocation before exiting.

Fail-closed rules (GPT F-18-01 / Claude F6, tightened cycle 20
for GPT F19-01 / Claude N19-3, F19-02, N19-4, and cycle 21
for GPT F20-01 / F20-02 and Claude C20-6, and cycle 22
for GPT F21-01 / F21-02 / F21-03):
- Ours is identified by this run's unique note in the
  generate response bypass map; every other entry in that map
  is pre-existing and is never used or revoked. (Verified on
  the real project: get_project returns a trimmed view with
  no protectionBypass field, while generate/revoke responses
  carry the full map.) After the cycle 20 standing-bypass
  revocation, pre-existing entries are expected to be zero
  (scripts/verify-zero-bypass.py is the committed standing-
  revoke and zero-verify procedure, Claude C20-1); the runner
  still never touches any pre-existing entry it finds during
  a run, and a nonzero count is not by itself a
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
- Pre-generate guards (F19-02, tightened F20-01), all
  refusing before any bypass is generated: EXPECTED_COMMIT
  is required and nonempty and must match the deployment
  commit exactly; the deployment branch must match
  EXPECTED_BRANCH (default fix/round-15) exactly; the
  deployment state must be READY and its target must be
  exactly production; ssoProtection.enabled must be true
  AND ssoProtection.deploymentType must be exactly "all"
  (enabled with a narrower scope refuses). That
  provider-side API state is the sole protection
  decision (GPT F22-01): application code can reproduce
  every HTTP header/cookie in an SSO-looking response,
  so HTTP shape proves no provenance. Project and
  deployment identity must be present and match exactly
  (get_project name and id, deployment id, name and url,
  deployment project name and id; missing identity refuses,
  project/base must be the staging allowlist
  unless ALLOW_NON_STAGING=1. The unauthenticated HTTP
  request is supplementary evidence only (GPT F22-01):
  its exact fresh SSO shape (or a forged copy, a 200, a
  401/403, or a curl transport error) is logged and a
  mismatch is warned about, but it neither authorises
  generate when provider state is off/missing/narrower
  nor refuses when provider state is on/all. A fully
  application-forged exact SSO response therefore
  cannot satisfy the protection decision.
- Interrupts (N19-4): SIGINT, SIGTERM, SIGHUP, and
  KeyboardInterrupt during the lifecycle, during generate,
  or after generate all attempt fail-closed revoke (or write
  recovery info keyed by the note when no secret was ever
  identified) before exiting nonzero; the secret file is
  never deleted without a revoke attempt or preserved
  recovery. A first signal during cleanup itself lets the
  revoke finish and still exits 128 + signum; a second
  signal forces the recovery path: no further revoke calls
  are attempted, recovery info for every still-unconfirmed
  bypass is preserved, and the exit is 10. Exit is 10 when
  cleanup is unconfirmed, otherwise 128 + signum.

Exit codes: 0 lifecycle passed and cleanup confirmed;
lifecycle exit code when it failed but cleanup is confirmed;
2 usage (including missing EXPECTED_COMMIT); 3 generate
failed, cleanup confirmed; 4 bypass could not be identified,
cleanup confirmed; 5 deployment guard refused (commit,
branch, or READY state; no bypass created); 6 protection
guard refused (provider-side SSO state off/missing/
narrower; HTTP shape never decides; no bypass created); 10 cleanup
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
ALLOW_NON_STAGING=1 (explicit override of the staging
project/base allowlist), EXPECTED_COMMIT (required, exact
deployment commit), EXPECTED_BRANCH (default fix/round-15),
NEON_PROJECT (recorded in the transcript, operator-supplied),
LIFECYCLE_SCRIPT, RECOVERY_DIR, TOOL_TIMEOUT (default 180;
invalid, non-finite, or out-of-range values fall back to
180 instead of crashing or hanging).
"""
import contextlib
import datetime
import email.utils
import math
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
import uuid
from urllib.parse import parse_qs, urlparse

VERCEL = os.environ.get("VERCEL_CLI", "/opt/hatch/bin/vercel")
PROJECT = os.environ.get("VERCEL_PROJECT", "heymuse-staging")
SLUG = os.environ.get("VERCEL_TEAM_SLUG")
BASE = os.environ.get("BASE", "https://heymuse-staging.vercel.app")
EXPECTED_COMMIT = (os.environ.get("EXPECTED_COMMIT") or "").strip()
EXPECTED_BRANCH = os.environ.get("EXPECTED_BRANCH", "fix/round-15").strip()
def parse_tool_timeout(value, default=180.0):
    """Safe TOOL_TIMEOUT parsing: invalid, non-finite,
    non-positive, or absurd values fall back to the
    default instead of crashing the import or hanging a
    tool call forever."""
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(parsed) or parsed <= 0 or parsed > 3600:
        return default
    return parsed


TOOL_TIMEOUT = parse_tool_timeout(os.environ.get("TOOL_TIMEOUT", "180"))
def make_bypass_note(prefix):
    """Cryptographically random per-execution note (GPT
    F22-02). Second-resolution timestamps collided for
    concurrent runs in the same second, so cleanup could
    identify/revoke another run's temporary. UUID4 gives
    122 random bits; the note is an identifier, not a
    secret, and is safe to log."""
    return f"{prefix} {uuid.uuid4().hex}"


NOTE = make_bypass_note("cycle23 staging api checks")
HERE = os.path.dirname(os.path.abspath(__file__))
LIFECYCLE = os.environ.get(
    "LIFECYCLE_SCRIPT", os.path.join(HERE, "cycle19-staging-api-lifecycle.py")
)
EXIT_CLEANUP_UNCONFIRMED = 10
RECOVERY_WRITE_FAILED = False
INTERRUPTED_SIGNUM = None
SIGNAL_COUNT = 0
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
# F22-01: even the exact cycle 22 marker is forgeable
# by application code (shape, not provenance), so it is
# supplementary evidence only; provider API state decides.
# F21-01: the cycle 21 marker was forgeable (any
# vercel.com/sso* prefix, HTTP allowed, any _vercel_sso*
# cookie name, SSO URLs in body or headers accepted as
# 401/403 evidence, no freshness). Cycle 22 accepts only
# the exact provider shape observed on real staging
# (checked 15 Dec 2026): 302, Location
# https://vercel.com/sso-api?url=<requested base URL>&
# nonce=<64 lowercase hex>, Set-Cookie
# _vercel_sso_nonce=<48 alnum>; Max-Age=3600; Path=/;
# Secure; HttpOnly; SameSite=Lax, Server: Vercel,
# X-Vercel-Id: iad1::<id>, fresh Date. Everything else
# refuses, including 401/403 with any marker: body and
# header URLs are not evidence, and the cookie only
# corroborates the exact redirect. This is still a
# sanity check beside the authoritative API-side guards
# (ssoProtection scope, target, identity); it no longer
# trusts app-forgeable wording, prefixes, or stale
# replays. Claude F1/F2 cycle 22: Max-Age is ASCII
# digits only (non-ASCII digits refuse) and malformed
# input returns False cleanly instead of raising.
# Claude N4: if Vercel changes x-vercel-id shape the
# supplementary check may mismatch, but that no longer
# blocks a provider-authorised run.
STAGING_PROJECT = "heymuse-staging"
STAGING_BASE = "https://heymuse-staging.vercel.app"
_MARKER_MAX_AGE_SECONDS = 300
_X_VERCEL_ID_RE = re.compile(r"[a-z]{3}[0-9]::[A-Za-z0-9][A-Za-z0-9-]*")
_NONCE_RE = re.compile(r"[0-9a-f]{64}")
_COOKIE_VALUE_RE = re.compile(r"[A-Za-z0-9]{48}")


def staging_allowlist_ok(project, base, allow_non_staging=False):
    """Project/base allowlist: exact staging pair unless
    the operator explicitly overrides for non-staging."""
    if allow_non_staging:
        return True
    return project == STAGING_PROJECT and \
        (base or "").rstrip("/") == STAGING_BASE


def _parse_header_block(headers_text):
    """Parse the last HTTP header block (curl -D through
    the egress proxy prepends a CONNECT block). Returns
    (status_code_str, [(name_lower, value), ...]) or
    (None, []) when malformed or partial."""
    blocks = re.split(r"\r\n\r\n|\n\n", headers_text or "")
    blocks = [b for b in blocks if b.strip()]
    if not blocks:
        return None, []
    lines = blocks[-1].splitlines()
    if not lines:
        return None, []
    m = re.fullmatch(r"HTTP/[0-9.]+ ([0-9]{3})(?: .*)?", lines[0].strip())
    if not m:
        return None, []
    headers = []
    for line in lines[1:]:
        if not line.strip():
            continue
        if line[:1] in (" ", "\t") or ":" not in line:
            return None, []
        name, value = line.split(":", 1)
        headers.append((name.strip().lower(), value.strip()))
    return m.group(1), headers


def _header_values(headers, name):
    return [v for n, v in headers if n == name]


def _exact_sso_cookie(headers):
    """Exactly one Set-Cookie, the exact provider cookie:
    name _vercel_sso_nonce (prefix tricks refuse), 48-char
    alphanumeric value, Secure, HttpOnly, Path=/,
    SameSite=Lax, and a positive Max-Age."""
    cookies = _header_values(headers, "set-cookie")
    if len(cookies) != 1:
        return False
    parts = [part.strip() for part in cookies[0].split(";")]
    if "=" not in parts[0]:
        return False
    name, value = parts[0].split("=", 1)
    if name != "_vercel_sso_nonce" or not _COOKIE_VALUE_RE.fullmatch(value):
        return False
    attrs = {}
    for part in parts[1:]:
        if not part:
            return False
        key, _, attr_value = part.partition("=")
        key = key.strip().lower()
        if key in attrs:
            return False
        attrs[key] = attr_value.strip()
    if set(attrs) != {"max-age", "path", "secure", "httponly", "samesite"}:
        return False
    if attrs["path"] != "/" or attrs["samesite"].lower() != "lax":
        return False
    if attrs["secure"] != "" or attrs["httponly"] != "":
        return False
    max_age = attrs["max-age"]
    return bool(re.fullmatch(r"[0-9]{1,6}", max_age)) \
        and 0 < int(max_age) <= 86400


def _provider_protection_marker(headers_text, body_text=None,
                               redirect_url=None, base=None,
                               now=None):
    """True only for the exact, fresh provider SSO
    redirect shape. body_text is accepted for call-site
    compatibility and deliberately ignored: body or
    header URLs are not evidence."""
    status, headers = _parse_header_block(headers_text)
    if status != "302":
        return False
    locations = _header_values(headers, "location")
    if len(locations) != 1:
        return False
    location = locations[0]
    if redirect_url is not None and redirect_url != location:
        return False
    parsed = urlparse(location)
    if parsed.scheme != "https" or parsed.hostname != "vercel.com" \
            or parsed.port is not None or parsed.username is not None \
            or parsed.password is not None \
            or parsed.path != "/sso-api" or parsed.fragment:
        return False
    query = parse_qs(parsed.query, keep_blank_values=True)
    if set(query) != {"url", "nonce"} \
            or len(query["url"]) != 1 or len(query["nonce"]) != 1:
        return False
    expected_url = (base or BASE).rstrip("/") + "/"
    if query["url"][0] != expected_url:
        return False
    if not _NONCE_RE.fullmatch(query["nonce"][0]):
        return False
    ids = _header_values(headers, "x-vercel-id")
    if len(ids) != 1 or not _X_VERCEL_ID_RE.fullmatch(ids[0]):
        return False
    servers = _header_values(headers, "server")
    if len(servers) != 1 or servers[0].lower() != "vercel":
        return False
    dates = _header_values(headers, "date")
    if len(dates) != 1:
        return False
    try:
        date_value = email.utils.parsedate_to_datetime(dates[0])
    except (TypeError, ValueError):
        return False
    if date_value is None or date_value.tzinfo is None:
        return False
    current = now if now is not None else time.time()
    if abs(current - date_value.timestamp()) > _MARKER_MAX_AGE_SECONDS:
        return False
    return _exact_sso_cookie(headers)


def provider_protection_marker(headers_text, body_text=None,
                               redirect_url=None, base=None,
                               now=None):
    """Supplementary HTTP shape check; malformed input
    (bad port, overflow date, huge Max-Age, wrong types)
    returns False cleanly, never raises (Claude F2)."""
    try:
        return _provider_protection_marker(
            headers_text, body_text, redirect_url=redirect_url,
            base=base, now=now)
    except (RunnerInterrupted, KeyboardInterrupt):
        raise
    except Exception:
        return False


def provider_protection_state_ok(project, expected_project=None):
    """Authoritative provider-side protection state (GPT
    F22-01): the only protection decision input. True
    only when get_project shows ssoProtection enabled
    with deploymentType exactly "all" for the expected
    project identity (name match, nonempty id). HTTP
    responses are never consulted here."""
    if not isinstance(project, dict):
        return False
    sso = project.get("ssoProtection")
    if not isinstance(sso, dict) or sso.get("enabled") is not True:
        return False
    if sso.get("deploymentType") != "all":
        return False
    expected = PROJECT if expected_project is None else expected_project
    if project.get("name") != expected:
        return False
    return isinstance(project.get("id"), str) and bool(project.get("id"))


def protection_decision(project, http_supplementary_gated=None,
                        expected_project=None):
    """Protection decision: provider state alone decides.
    http_supplementary_gated is accepted only so callers
    and tests can prove a forged exact SSO shape cannot
    authorise (provider off -> refuse) and a missing/
    forged HTTP shape cannot veto (provider on -> allow,
    mismatch warned in logs). Returns (allow, basis)."""
    allow = provider_protection_state_ok(project, expected_project)
    return allow, "provider_api_state"


def protection_gated(code, redirect_url, headers_text, body_text=None,
                     base=None, now=None):
    """Supplementary HTTP negative-control shape: only the
    exact fresh 302 SSO shape counts as matching
    supplementary evidence. This never decides
    protection (F22-01); see protection_decision."""
    if code != "302":
        return False
    return provider_protection_marker(
        headers_text, body_text, redirect_url=redirect_url,
        base=base, now=now)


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
    global INTERRUPTED_SIGNUM, SIGNAL_COUNT
    SIGNAL_COUNT += 1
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


def bypass_map_metadata(node):
    """Full entry metadata for a validated bypass map:
    secret to meta dict, or None when the map is missing or
    malformed. Keys are secrets; callers must never print
    them. Used by scripts/verify-zero-bypass.py to log
    standing-entry notes and isEnvVar flags."""
    status, _ = validated_bypass_map(node)
    if status != "ok":
        return None
    maps = []
    _collect_bypass_maps(node, maps)
    return {key: dict(meta) for key, meta in maps[0].items()}


def has_error_shape(node, depth=0):
    # Error shapes in a generate/revoke/list response:
    # isError, an error field, success=false, a statusCode
    # >= 400 (the 403 JSON body shape), or a forbidden/
    # unauthorized code. The protectionBypass subtree is
    # skipped (entry metadata is not a response error).
    # C20-6: the depth bound is 6, not 1, so an error shape
    # nested a few wrappers deep (for example
    # {"wrapper": {"inner": {"error": ...}}}) still fails
    # closed instead of confirming over an exact map; the
    # bound only stops unbounded recursion on pathological
    # nesting. The real trimmed get_project/get_deployment
    # responses carry no error-shaped keys at any depth
    # (checked 15 Dec 2026), and anything ambiguous still
    # fails closed through the exact-map rule. An exact map
    # with an error shape fails closed at once in
    # revoke_and_verify, without a retry, so the deeper
    # check adds no retry noise.
    if depth > 6:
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
        if node.get("code") in ("forbidden", "unauthorized"):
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
    global RECOVERY_WRITE_FAILED
    log(f"interrupted by signal {signum}; attempting fail-closed cleanup")
    tmpdir = RUN_STATE["tmpdir"]
    if not tmpdir or not (RUN_STATE["ours"] or RUN_STATE["generate_started"]):
        return 128 + signum
    lifecycle_rc = RUN_STATE["lifecycle_rc"]
    if SIGNAL_COUNT >= 2:
        # F20-02: a second signal already forced its way
        # through cleanup once. Do not start another round
        # of revoke calls that a further signal could cut
        # across; preserve recovery info for everything
        # still unconfirmed and exit 10.
        remaining = [
            (s, n) for s, n in RUN_STATE["ours"].items()
            if s not in RUN_STATE["confirmed_secrets"]
        ]
        try:
            path = write_recovery(
                remaining,
                f"second interrupt (signal {signum}) during cleanup; "
                f"no further revoke attempted",
                lifecycle_rc)
            log(f"CLEANUP UNCONFIRMED: second interrupt during cleanup; "
                f"recovery info at {path}")
        except (RunnerInterrupted, KeyboardInterrupt):
            RECOVERY_WRITE_FAILED = True
            log("CLEANUP UNCONFIRMED: recovery write interrupted; "
                "temp dir will be kept")
        return EXIT_CLEANUP_UNCONFIRMED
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
    if sso.get("deploymentType") != "all":
        log("ssoProtection.deploymentType is not exactly 'all' "
            f"(got {sso.get('deploymentType')!r}); refusing to generate a bypass")
        return 6
    project_name = project.get("name") if isinstance(project, dict) else None
    project_id = project.get("id") if isinstance(project, dict) else None
    log(f"project name={project_name} id_present={bool(project_id)}")
    # F21-02: identity must be present and match, not
    # conditional on the fields happening to be there.
    if not isinstance(project_name, str) or project_name != PROJECT:
        log(f"project name missing or does not match {PROJECT!r}; "
            "refusing to generate")
        return 5
    if not isinstance(project_id, str) or not project_id:
        log("project id missing; refusing to generate")
        return 5

    allow, basis = protection_decision(project, expected_project=PROJECT)
    log(f"protection_decision allow={allow} basis={basis} "
        f"(HTTP shape is supplementary only, F22-01)")
    if not allow:
        log("provider-side protection state does not authorise; "
            "refusing to generate a bypass")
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
    if deployment.get("target") != "production":
        log(f"deployment target {deployment.get('target')!r} is not exactly "
            "'production'; refusing to generate a bypass")
        return 5
    dep_project = deployment.get("project") \
        if isinstance(deployment.get("project"), dict) else {}
    dep_project_id = dep_project.get("id") or deployment.get("projectId")
    log(f"deployment name={deployment.get('name')} "
        f"project_name={dep_project.get('name')} "
        f"project_id_match={dep_project_id == project_id}")
    # F21-02: every identity field must be present and
    # match exactly; a missing field refuses.
    if not isinstance(deployment.get("id"), str) or not deployment.get("id"):
        log("deployment id missing; refusing to generate")
        return 5
    if not isinstance(deployment.get("url"), str) or not deployment.get("url"):
        log("deployment url missing; refusing to generate")
        return 5
    if deployment.get("name") != PROJECT:
        log(f"deployment name missing or does not match {PROJECT!r}; "
            "refusing to generate")
        return 5
    if dep_project.get("name") != PROJECT:
        log(f"deployment project name missing or does not match "
            f"{PROJECT!r}; refusing to generate")
        return 5
    if not isinstance(dep_project_id, str) or not dep_project_id \
            or dep_project_id != project_id:
        log("deployment project id missing or does not match "
            "get_project id; refusing to generate")
        return 5

    # Supplementary negative control only (F22-01): log the
    # unauthenticated HTTP shape; provider API state above
    # already decided. A forged exact shape cannot
    # authorise, and a mismatch/curl error cannot veto.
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
    headers_text = ""
    body_text = ""
    for path, attr in ((headers_path, "headers"), (body_path, "body")):
        try:
            text = open(path, "rb").read().decode("utf-8", "replace")
        except (RunnerInterrupted, KeyboardInterrupt):
            raise
        except Exception:
            text = ""
        if attr == "headers":
            headers_text = text
        else:
            body_text = text
    protection_marker = provider_protection_marker(
        headers_text, body_text, redirect_url=redirect_url, base=BASE)
    redirect_path = urlparse(redirect_url).path or ""
    log(f"unauthenticated GET / status={code} "
        f"redirect_host={redirect_host or 'none'} "
        f"redirect_path={redirect_path or 'none'} "
        f"supplementary_http_sso_shape={protection_marker} "
        f"curl_exit={unauth.returncode} timeout={unauth.timed_out} "
        f"stderr_bytes={len(unauth.stderr_bytes)}")
    gated = protection_gated(code, redirect_url, headers_text, body_text,
                             base=BASE)
    supplementary_match = gated and not unauth.timed_out \
        and unauth.returncode == 0
    log(f"supplementary_http_negative_control match={supplementary_match} "
        f"basis=supplementary_only protection_decision_basis=provider_api_state")
    if not supplementary_match:
        log("WARNING: supplementary HTTP negative control does not "
            "match the exact SSO shape (or curl failed); proceeding "
            "on authoritative provider-side protection state only "
            "(F22-01). Investigate staging exposure separately.")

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
    if not staging_allowlist_ok(
            PROJECT, BASE,
            allow_non_staging=os.environ.get("ALLOW_NON_STAGING") == "1"):
        print("project/base outside the staging allowlist; "
              "set ALLOW_NON_STAGING=1 to override explicitly")
        return 2
    tmpdir = None
    try:
        invite = sys.stdin.readline().strip()
        if not invite:
            print("missing invite code on stdin")
            return 2
        tmpdir = tempfile.mkdtemp(prefix="heymuse-c23-")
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
