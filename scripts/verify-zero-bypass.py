#!/usr/bin/env python3
"""Standing-bypass revoke and zero-verify procedure (C20-1).

Committed replacement for the ad-hoc cycle 20 standing
revocation, whose transcript had gaps (attempts that were
run but not all logged in one place). This script logs
every attempt in one numbered, gap-free sequence: each log
line carries a UTC timestamp and a sequence number starting
at 001 with no gaps, and every tool call is logged before
it is made and after it returns, including failures,
timeouts, unparseable responses, and interrupts. Secrets
are never printed; entries are identified by note and
count only.

Procedure, fail-closed throughout, reusing the runner's
exact-map logic (scripts/cycle19-staging-api-run.py):
1. Pre-checks, refusing before any generate: get_project
   must parse with no error shape, ssoProtection.enabled
   true and deploymentType exactly "all", project name
   matching where present, and the unauthenticated
   negative control provider-specific (302 to
   vercel.com/sso-api, or 401/403 with a _vercel_sso
   cookie or absolute vercel.com/sso URL; generic
   deployment-protection text refuses, F20-01).
2. Reveal: generate a temporary bypass with this run's
   unique note. The generate response must carry a present
   well-formed protectionBypass map; the map is the full
   entry set (get_project is blind to it). Every entry
   that is not this run's temporary is a standing entry.
3. Revoke every standing entry first, then the temporary,
   each confirmed only by the exact-map rule: exit 0, no
   error shape, response map key set exactly the expected
   remaining set, clean re-list. Every attempt, including
   the one retry, is logged.
4. Final verify: generate a fresh temporary; its map must
   be exactly 1 entry, only the temporary. Revoke it;
   the response map must be exactly 0.
5. Post-checks: get_project protection still on with
   deploymentType "all", negative control still gated.
   Only then log ZERO BYPASS ENTRIES CONFIRMED, exit 0.

Any unconfirmed step exits 10 with recovery info preserved
in a 0600 file (secrets in the file only, path printed),
or keeps the 0700 temp dir when recovery cannot be
written. Interrupts (SIGINT/SIGTERM/SIGHUP,
KeyboardInterrupt) preserve recovery for every
still-unconfirmed known entry, or note-keyed recovery
when generate started but no secret was identified, and
exit 10. A second signal during cleanup forces the same
recovery path with no further revoke calls.

Exit codes: 0 zero confirmed; 2 usage; 6 protection
pre/post-check refused (no bypass created by the
pre-check; the post-check runs after zero is proven, so a
6 there means zero was proven but protection is not as
required); 10 cleanup or verification unconfirmed.

Env: VERCEL_TEAM_SLUG (required), VERCEL_PROJECT (default
heymuse-staging), VERCEL_CLI (default /opt/hatch/bin/vercel),
BASE (default https://heymuse-staging.vercel.app),
RECOVERY_DIR, TOOL_TIMEOUT (default 180). No invite code
is needed or read.

Residual F5, unchanged: the connector CLI accepts tool
arguments only as --arguments-json in argv, so each revoke
call carries its secret in argv for that one call. Nothing
secret is printed or logged.
"""
import datetime
import hashlib
import importlib.util
import json
import os
import shutil
import signal
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER_PATH = os.path.join(HERE, "cycle19-staging-api-run.py")

_seq = 0


def log(msg):
    global _seq
    _seq += 1
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ")
    print(f"{stamp} [{_seq:03d}] {msg}", flush=True)


def load_runner():
    spec = importlib.util.spec_from_file_location(
        "heymuse_staging_runner", RUNNER_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    # Numbered gap-free logging for every runner-internal
    # attempt line as well.
    module.log = log
    module.SLUG = os.environ.get("VERCEL_TEAM_SLUG")
    module.PROJECT = os.environ.get("VERCEL_PROJECT", "heymuse-staging")
    module.BASE = os.environ.get(
        "BASE", "https://heymuse-staging.vercel.app")
    module.VERCEL = os.environ.get("VERCEL_CLI", "/opt/hatch/bin/vercel")
    try:
        module.TOOL_TIMEOUT = float(os.environ.get("TOOL_TIMEOUT", "180"))
    except ValueError:
        module.TOOL_TIMEOUT = 180.0
    return module


R = load_runner()
NOTE = f"cycle21 zero verify {int(time.time())}"
VERIFY_NOTE = NOTE + " final"
# Known entries and cleanup obligation, for interrupt and
# recovery handling. Secrets live here and in 0600 files
# only; they are never printed.
STATE = {
    "tmpdir": None,
    "known": {},          # secret -> note, every identified entry
    "confirmed": set(),   # secrets confirmed revoked
    "generate_started": False,
    "recovery_written": False,
}


def sha256_of(path):
    try:
        return hashlib.sha256(open(path, "rb").read()).hexdigest()
    except Exception:
        return "unreadable"


def protection_checks(tmpdir, label):
    """get_project protection scope plus provider-specific
    negative control. Returns True only when both hold.
    Every attempt is logged before and after."""
    log(f"get_project ({label}) attempt: project={R.PROJECT}")
    entries, project = R.list_bypasses(tmpdir, f"verify-{label}")
    if entries is None or not isinstance(project, dict):
        log(f"get_project ({label}) result: unconfirmed")
        return False
    sso = project.get("ssoProtection")
    log(f"get_project ({label}) result: ssoProtection={json.dumps(sso)} "
        f"passwordProtection={json.dumps(project.get('passwordProtection'))} "
        f"project_name={project.get('name')} "
        f"list_view_bypass_count={len(entries)}")
    if not isinstance(sso, dict) or sso.get("enabled") is not True:
        log(f"protection check ({label}): ssoProtection.enabled is not true")
        return False
    if sso.get("deploymentType") != "all":
        log(f"protection check ({label}): ssoProtection.deploymentType "
            f"is not exactly 'all' (got {sso.get('deploymentType')!r})")
        return False
    if project.get("name") is not None and project.get("name") != R.PROJECT:
        log(f"protection check ({label}): project name does not match "
            f"{R.PROJECT!r}")
        return False
    headers_path = os.path.join(tmpdir, f"unauth-headers-{label}")
    body_path = os.path.join(tmpdir, f"unauth-body-{label}")
    log(f"unauthenticated GET / ({label}) attempt: base={R.BASE}")
    unauth = R.run_child(
        ["curl", "-s", "-D", headers_path, "-o", body_path,
         "-w", "%{http_code} %{redirect_url}",
         "--max-time", "60", R.BASE + "/"],
        timeout=90, env=dict(os.environ),
    )
    parts = unauth.stdout_bytes.decode("utf-8", "replace").strip().split(" ", 1)
    code = parts[0] if parts else "?"
    redirect_url = parts[1] if len(parts) > 1 else ""
    from urllib.parse import urlparse
    parsed = urlparse(redirect_url)
    headers_text = ""
    body_text = ""
    for path, is_headers in ((headers_path, True), (body_path, False)):
        try:
            text = open(path, "rb").read().decode("utf-8", "replace")
        except (R.RunnerInterrupted, KeyboardInterrupt):
            raise
        except Exception:
            text = ""
        if is_headers:
            headers_text = text
        else:
            body_text = text
    marker = R.provider_protection_marker(headers_text, body_text)
    gated = R.protection_gated(code, redirect_url, headers_text, body_text)
    log(f"unauthenticated GET / ({label}) result: status={code} "
        f"redirect_host={parsed.hostname or 'none'} "
        f"redirect_path={parsed.path or 'none'} "
        f"provider_protection_marker={marker} gated={gated} "
        f"timeout={unauth.timed_out}")
    return gated and not unauth.timed_out


def generate_temp(tmpdir, note, label):
    """Generate one temporary bypass and return the full
    validated entry map (secret -> note), or None when the
    outcome is unconfirmed. The attempt and its outcome are
    logged either way; identified entries are recorded in
    STATE for recovery before returning."""
    R.NOTE = note
    STATE["generate_started"] = True
    log(f"generate ({label}) attempt: note={note!r}")
    gen = R.call_tool(
        "update_project_protection_bypass",
        {"idOrName": R.PROJECT, "slug": R.SLUG,
         "requestBody": {"generate": {"note": note}}},
        tmpdir, f"verify-generate-{label}",
    )
    map_status, map_entries = (
        R.validated_bypass_map(gen.parsed) if gen.parse_ok
        else ("missing", None)
    )
    log(f"generate ({label}) result: exit={gen.returncode} "
        f"parse_ok={gen.parse_ok} timeout={gen.timed_out} "
        f"map_status={map_status} "
        f"map_count={len(map_entries) if map_entries is not None else 'unknown'} "
        f"error_shape={R.has_error_shape(gen.parsed) if gen.parse_ok else 'unknown'} "
        f"stderr_bytes={gen.stderr_bytes}")
    if map_status == "ok" and map_entries is not None:
        metadata = R.bypass_map_metadata(gen.parsed) or {}
        for secret, entry_note in sorted(
                map_entries.items(), key=lambda kv: str(kv[1])):
            STATE["known"][secret] = entry_note
            meta = metadata.get(secret) or {}
            log(f"generate ({label}) entry: note={entry_note!r} "
                f"isEnvVar={meta.get('isEnvVar')} "
                f"createdAt={meta.get('createdAt')} "
                f"ours={entry_note == note}")
    failed = (
        gen.timed_out or gen.returncode != 0 or not gen.parse_ok
        or R.has_error_shape(gen.parsed) or map_status != "ok"
    )
    if failed:
        # Secondary discovery: a list view that exposes
        # entries may show ours by note.
        if not any(n == note for n in STATE["known"].values()):
            log(f"generate ({label}) discovery list attempt")
            listed, _ = R.list_bypasses(tmpdir, f"verify-discovery-{label}")
            if listed:
                for secret, entry_note in listed.items():
                    if entry_note == note:
                        STATE["known"][secret] = entry_note
                log(f"generate ({label}) discovery result: "
                    f"list_view_count={len(listed)} "
                    f"ours_identified="
                    f"{sum(1 for n in STATE['known'].values() if n == note)}")
            else:
                log(f"generate ({label}) discovery result: unconfirmed")
        return None
    return map_entries


def revoke_entry(tmpdir, secret, note, expected_remaining, label):
    """One exact-map revoke of a single entry, logged
    before and after (the runner logs each attempt and
    re-list inside). Returns True only when confirmed."""
    log(f"revoke ({label}) attempt: note={note!r} "
        f"expected_remaining_count={len(expected_remaining)}")
    ok = R.revoke_and_verify(
        secret, note, set(expected_remaining), tmpdir, label)
    log(f"revoke ({label}) result: confirmed={ok}")
    if ok:
        STATE["confirmed"].add(secret)
    return ok


def revoke_all(tmpdir, entries, order_notes, label_prefix):
    """Revoke entries in the given note order, expected
    remaining shrinking each time. Attempts every entry
    even after an unconfirmed one, so the transcript shows
    each attempt. Returns the unconfirmed (secret, note)
    list."""
    remaining = dict(entries)
    unconfirmed = []
    ordered = sorted(entries.items(),
                       key=lambda kv: (order_notes(kv[1]), str(kv[1])))
    for i, (secret, note) in enumerate(ordered):
        if secret in STATE["confirmed"]:
            remaining.pop(secret, None)
            continue
        expected = {s for s in remaining if s != secret}
        if revoke_entry(tmpdir, secret, note, expected,
                        f"{label_prefix}{i}"):
            remaining.pop(secret, None)
        else:
            unconfirmed.append((secret, note))
    return unconfirmed


def preserve_recovery(unconfirmed, reason):
    R.NOTE = NOTE
    path = R.write_recovery(unconfirmed, reason, None)
    if path:
        STATE["recovery_written"] = True
        log(f"CLEANUP UNCONFIRMED: recovery info preserved at {path} "
            f"({len(unconfirmed)} bypass(es), secret not printed)")
    else:
        log("CLEANUP UNCONFIRMED and recovery file could not be "
            "written; temp dir will be kept")
    return path


def unconfirmed_known():
    return [(s, n) for s, n in STATE["known"].items()
            if s not in STATE["confirmed"]]


def run(tmpdir):
    log(f"verify-zero start project={R.PROJECT} base={R.BASE} note={NOTE!r}")
    log(f"verify-zero sha256={sha256_of(os.path.abspath(__file__))}")
    log(f"runner sha256={sha256_of(RUNNER_PATH)}")
    if not protection_checks(tmpdir, "pre"):
        log("protection pre-check refused; no bypass generated")
        return 6

    # Reveal and revoke: standing entries first, then ours.
    entries = generate_temp(tmpdir, NOTE, "reveal")
    if entries is None:
        unconfirmed = unconfirmed_known()
        if unconfirmed:
            # Base set unknown: attempt revoke of what was
            # identified, but confirmation is impossible and
            # recovery is preserved either way.
            log("generate outcome unconfirmed; attempting revoke of "
                "identified entries, recovery preserved regardless")
            revoke_all(tmpdir, dict(unconfirmed),
                       lambda n: 0 if n != NOTE else 1, "reveal-failed")
            preserve_recovery(unconfirmed_known() or unconfirmed,
                              "generate outcome unconfirmed")
        else:
            preserve_recovery(
                [], "generate outcome unconfirmed and no bypass with "
                    "this run's note could be identified")
        return 10
    ours = {s: n for s, n in entries.items() if n == NOTE}
    standing = {s: n for s, n in entries.items() if n != NOTE}
    log(f"reveal map: total={len(entries)} ours={len(ours)} "
        f"standing={len(standing)} "
        f"standing_notes={sorted(str(n) for n in standing.values())}")
    if len(ours) != 1:
        log(f"expected exactly one temporary with this run's note, "
            f"found {len(ours)}; revoking every revealed entry and "
            f"failing closed")
        unconfirmed = revoke_all(
            tmpdir, entries, lambda n: 0 if n != NOTE else 1, "reveal")
        preserve_recovery(unconfirmed or unconfirmed_known(),
                          "temporary identification ambiguous")
        return 10
    unconfirmed = revoke_all(
        tmpdir, entries, lambda n: 0 if n != NOTE else 1, "reveal")
    if unconfirmed:
        preserve_recovery(unconfirmed,
                          "standing/temp revoke unconfirmed")
        return 10
    log("reveal phase complete: every revealed entry confirmed "
        "revoked, map back to exactly 0")

    # Final verify: fresh temporary must be the only entry.
    verify_entries = generate_temp(tmpdir, VERIFY_NOTE, "final")
    if verify_entries is None:
        unconfirmed = unconfirmed_known()
        if unconfirmed:
            revoke_all(tmpdir, dict(unconfirmed),
                       lambda n: 0, "final-failed")
        preserve_recovery(unconfirmed_known() or unconfirmed,
                          "final verify generate outcome unconfirmed")
        return 10
    verify_ours = {s: n for s, n in verify_entries.items()
                   if n == VERIFY_NOTE}
    log(f"final verify map: total={len(verify_entries)} "
        f"ours={len(verify_ours)} "
        f"other_notes={sorted(str(n) for s, n in verify_entries.items() if n != VERIFY_NOTE)}")
    if len(verify_entries) != 1 or len(verify_ours) != 1:
        log("final verify map is not exactly the temporary alone; "
            "revoking every revealed entry and failing closed")
        unconfirmed = revoke_all(
            tmpdir, verify_entries, lambda n: 0, "final")
        preserve_recovery(unconfirmed or unconfirmed_known(),
                          "final verify map not exactly 1 temporary")
        return 10
    secret, note = next(iter(verify_ours.items()))
    if not revoke_entry(tmpdir, secret, note, set(), "final-temp"):
        preserve_recovery([(secret, note)],
                          "final verify temp revoke unconfirmed")
        return 10
    log("final verify complete: map exactly 1 (only temporary), "
        "then exactly 0 after revoke")

    if not protection_checks(tmpdir, "post"):
        log("ZERO BYPASS ENTRIES CONFIRMED but protection post-check "
            "refused")
        return 6
    log("ZERO BYPASS ENTRIES CONFIRMED")
    return 0


def handle_interrupt(signum):
    log(f"interrupted by signal {signum}; preserving recovery info")
    if not STATE["generate_started"] and not STATE["known"]:
        return 128 + signum
    unconfirmed = unconfirmed_known()
    try:
        preserve_recovery(
            unconfirmed,
            f"interrupted by signal {signum} during zero verify"
            + ("" if unconfirmed else
               " after generate started and no bypass with this "
               "run's note could be identified"))
    except (R.RunnerInterrupted, KeyboardInterrupt):
        R.RECOVERY_WRITE_FAILED = True
        log("CLEANUP UNCONFIRMED: recovery write interrupted; "
            "temp dir will be kept")
    return 10


def main():
    R.install_signal_handlers()
    if not R.SLUG:
        print("missing VERCEL_TEAM_SLUG env")
        return 2
    tmpdir = None
    try:
        tmpdir = tempfile.mkdtemp(prefix="heymuse-zero-")
        os.chmod(tmpdir, 0o700)
        STATE["tmpdir"] = tmpdir
        R.RUN_STATE["tmpdir"] = tmpdir
        return run(tmpdir)
    except R.RunnerInterrupted as exc:
        return handle_interrupt(exc.signum)
    except KeyboardInterrupt:
        return handle_interrupt(signal.SIGINT)
    except Exception as exc:
        log(f"unexpected verify-zero error: {type(exc).__name__}")
        if STATE["known"] or STATE["generate_started"]:
            return handle_interrupt(signal.SIGTERM)
        return 1
    finally:
        if tmpdir:
            obligation = bool(STATE["known"] or STATE["generate_started"])
            keep = R.RECOVERY_WRITE_FAILED or (
                obligation
                and unconfirmed_known()
                and not STATE["recovery_written"]
            )
            if keep:
                log(f"temp dir kept for recovery: {tmpdir}")
            else:
                shutil.rmtree(tmpdir, ignore_errors=True)
                log(f"secret files deleted: {not os.path.exists(tmpdir)}")


if __name__ == "__main__":
    sys.exit(main())
