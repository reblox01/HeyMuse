#!/usr/bin/env python3
"""Standing-bypass revoke and zero-verify procedure (C20-1,
hardened cycle 23).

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

Default mode is standing-entries list-only (Claude
cycle 22, wording clarified cycle 23 N3): it is NOT
read-only overall, because it generates and revokes its
own temporary to reveal the map. Standing entries are
listed by note and count, left untouched, and refused
revocation, exiting 7, unless the operator passes
--revoke-standing explicitly. Project/base must
be the staging allowlist (heymuse-staging,
https://heymuse-staging.vercel.app) unless the operator
passes --allow-non-staging explicitly. See
docs/staging-bypass-runbook.md.

Procedure, fail-closed throughout, reusing the runner's
exact-map logic (scripts/cycle19-staging-api-run.py):
1. Pre-checks, refusing before any generate: get_project
   must parse with no error shape and provider-side
   protection state must authorise (ssoProtection.enabled
   true, deploymentType exactly "all", project name/id
   present and matching). That provider API state is the
   sole protection decision (GPT F22-01). The
   unauthenticated HTTP request is supplementary evidence
   only: exact SSO shape, a fully application-forged copy,
   200/401/403, or curl error is logged/warned, never
   authorises when provider state is off and never vetoes
   when provider state is on.
2. Reveal: generate a temporary bypass with this run's
   unique note. The generate response must carry a present
   well-formed protectionBypass map; the map is the full
   entry set (get_project is blind to it). Every entry
   that is not this run's temporary is a standing entry.
3. With --revoke-standing, revoke every standing entry
   first, then the temporary, each confirmed only by the
   exact-map rule: exit 0, no error shape, response map
   key set exactly the expected remaining set, clean
   re-list. Every attempt, including the one retry, is
   logged. Without the flag, standing entries are listed
   and left untouched; only the temporary is revoked and
   the run exits 7 without claiming zero.
4. Final verify (zero standing, or standing revoked):
   generate a fresh temporary; its map must be exactly 1
   entry, only the temporary. Revoke it; the response
   map must be exactly 0. Standing entries appearing
   here are likewise only revoked with the flag.
5. Post-checks: get_project provider protection still on
   with deploymentType "all" (HTTP shape logged only).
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

Exit codes: 0 zero confirmed; 2 usage (including
project/base outside the staging allowlist without
--allow-non-staging); 6 protection pre/post-check refused
(no bypass created by the pre-check; the post-check runs
after zero is proven, so a 6 there means zero was proven
but protection is not as required); 7 standing entries
present and listed but not revoked (default list-only
mode; temporary revoked, zero not claimed); 10 cleanup
or verification unconfirmed.

Env: VERCEL_TEAM_SLUG (required), VERCEL_PROJECT (default
heymuse-staging), VERCEL_CLI (default /opt/hatch/bin/vercel),
BASE (default https://heymuse-staging.vercel.app),
RECOVERY_DIR, TOOL_TIMEOUT (default 180; invalid values
fall back to 180). Flags: --revoke-standing,
--allow-non-staging. No invite code is needed or read.

Residual F5, unchanged: the connector CLI accepts tool
arguments only as --arguments-json in argv, so each revoke
call carries its secret in argv for that one call. Nothing
secret is printed or logged.
"""
import argparse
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
    module.TOOL_TIMEOUT = module.parse_tool_timeout(
        os.environ.get("TOOL_TIMEOUT", "180"))
    return module


R = load_runner()
NOTE = R.make_bypass_note("cycle23 zero verify")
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
    "revoke_standing": False,
    "allow_non_staging": False,
}


def sha256_of(path):
    try:
        return hashlib.sha256(open(path, "rb").read()).hexdigest()
    except Exception:
        return "unreadable"


def protection_checks(tmpdir, label):
    """Provider-side protection decision (F22-01/F23-01).

    Returns True only when provider API state authorises:
    ssoProtection.enabled true, deploymentType exactly
    "all", project name/id present and matching. The
    unauthenticated HTTP shape is supplementary evidence
    only, logged as http_shape_matches; it never authorises
    and never vetoes, because app code can forge it. Do not
    reinstate an HTTP gate here. Every attempt is logged
    before and after."""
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
    # F21-02: identity present and matching, not conditional.
    if project.get("name") != R.PROJECT:
        log(f"protection check ({label}): project name missing or "
            f"does not match {R.PROJECT!r}")
        return False
    if not isinstance(project.get("id"), str) or not project.get("id"):
        log(f"protection check ({label}): project id missing")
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
    marker = R.provider_protection_marker(
        headers_text, body_text, redirect_url=redirect_url, base=R.BASE)
    gated = R.protection_gated(code, redirect_url, headers_text,
                               body_text, base=R.BASE)
    http_shape_matches = gated and not unauth.timed_out \
        and unauth.returncode == 0
    allow, basis = R.protection_decision(
        project, http_supplementary_gated=http_shape_matches,
        expected_project=R.PROJECT)
    log(f"unauthenticated GET / ({label}) result: status={code} "
        f"redirect_host={parsed.hostname or 'none'} "
        f"redirect_path={parsed.path or 'none'} "
        f"http_sso_shape_supplementary_only={marker} "
        f"http_shape_matches={http_shape_matches} "
        f"protection_decision_allow={allow} basis={basis} "
        f"curl_exit={unauth.returncode} timeout={unauth.timed_out} "
        f"stderr_bytes={len(unauth.stderr_bytes)}")
    if not http_shape_matches:
        log(f"WARNING ({label}): supplementary HTTP negative "
            f"control mismatch or curl failed; decision rests "
            f"on provider-side state only (F22-01)")
    # F22-01: provider state alone decides; HTTP shape,
    # forged or missing, neither authorises nor vetoes.
    return allow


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


def revoke_ours_only(tmpdir, entries, our_note, label_prefix):
    """Standing-entries standing-list-only mode (not read-only: own
    temporary is generated/revoked): revoke only entries carrying
    this run's note, expected remaining keeping every
    standing entry. Standing entries are never touched.
    Returns the unconfirmed (secret, note) list among ours."""
    remaining = dict(entries)
    unconfirmed = []
    ours = [(secret, note) for secret, note in entries.items()
            if note == our_note]
    for i, (secret, note) in enumerate(ours):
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
    log(f"verify-zero start project={R.PROJECT} base={R.BASE} note={NOTE!r} "
        f"revoke_standing={STATE['revoke_standing']} "
        f"allow_non_staging={STATE['allow_non_staging']}")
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
            # identified (standing entries only with
            # --revoke-standing), but confirmation is
            # impossible and recovery is preserved either way.
            log("generate outcome unconfirmed; attempting revoke of "
                "identified entries, recovery preserved regardless")
            if STATE["revoke_standing"]:
                revoke_all(tmpdir, dict(unconfirmed),
                           lambda n: 0 if n != NOTE else 1, "reveal-failed")
            else:
                revoke_ours_only(tmpdir, dict(unconfirmed), NOTE,
                                 "reveal-failed")
            # Recovery carries only entries this run may
            # revoke; standing secrets are not copied into
            # a recovery file in standing-standing-list-only mode.
            preserve_recovery(
                [(sec, n) for sec, n in unconfirmed_known()
                 if n == NOTE or STATE["revoke_standing"]],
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
            f"found {len(ours)}; revoking "
            f"{'every revealed entry' if STATE['revoke_standing'] else 'only this run entries'} "
            f"and failing closed")
        if STATE["revoke_standing"]:
            unconfirmed = revoke_all(
                tmpdir, entries, lambda n: 0 if n != NOTE else 1, "reveal")
        else:
            unconfirmed = revoke_ours_only(tmpdir, entries, NOTE, "reveal")
        preserve_recovery(unconfirmed or
                          [(sec, n) for sec, n in unconfirmed_known()
                           if n == NOTE],
                          "temporary identification ambiguous")
        return 10
    if standing and not STATE["revoke_standing"]:
        # Standing-entries list-only: list standing, revoke only the
        # temporary, refuse to revoke standing, claim no zero.
        log(f"standing entries present ({len(standing)}) and "
            f"--revoke-standing not given: standing-entries list-only, refusing to "
            f"revoke standing entries")
        unconfirmed = revoke_ours_only(tmpdir, entries, NOTE, "reveal")
        if unconfirmed:
            preserve_recovery(unconfirmed,
                              "temporary revoke unconfirmed in "
                              "standing-list-only mode")
            return 10
        log("STANDING BYPASS ENTRIES PRESENT: listed above, left "
            "untouched; re-run with --revoke-standing to revoke "
            "them; zero not claimed")
        return 7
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
            if STATE["revoke_standing"]:
                revoke_all(tmpdir, dict(unconfirmed),
                           lambda n: 0, "final-failed")
            else:
                revoke_ours_only(tmpdir, dict(unconfirmed),
                                 VERIFY_NOTE, "final-failed")
        preserve_recovery(
            [(sec, n) for sec, n in unconfirmed_known()
             if n == VERIFY_NOTE or STATE["revoke_standing"]],
            "final verify generate outcome unconfirmed")
        return 10
    verify_ours = {s: n for s, n in verify_entries.items()
                   if n == VERIFY_NOTE}
    log(f"final verify map: total={len(verify_entries)} "
        f"ours={len(verify_ours)} "
        f"other_notes={sorted(str(n) for s, n in verify_entries.items() if n != VERIFY_NOTE)}")
    if len(verify_entries) != 1 or len(verify_ours) != 1:
        others = {s: n for s, n in verify_entries.items()
                  if n != VERIFY_NOTE}
        if others and len(verify_ours) == 1 \
                and not STATE["revoke_standing"]:
            log("final verify map has standing entries and "
                "--revoke-standing not given: standing-entries list-only, "
                "revoking only the temporary")
            unconfirmed = revoke_ours_only(
                tmpdir, verify_entries, VERIFY_NOTE, "final")
            if unconfirmed:
                preserve_recovery(unconfirmed,
                                  "final temporary revoke "
                                  "unconfirmed in standing-standing-list-only mode")
                return 10
            log("STANDING BYPASS ENTRIES PRESENT: listed above, "
                "left untouched; zero not claimed")
            return 7
        log("final verify map is not exactly the temporary alone; "
            "revoking "
            f"{'every revealed entry' if STATE['revoke_standing'] else 'only this run entries'} "
            "and failing closed")
        if STATE["revoke_standing"]:
            unconfirmed = revoke_all(
                tmpdir, verify_entries, lambda n: 0, "final")
        else:
            unconfirmed = revoke_ours_only(
                tmpdir, verify_entries, VERIFY_NOTE, "final")
        preserve_recovery(
            unconfirmed or [(sec, n) for sec, n in unconfirmed_known()
                            if n == VERIFY_NOTE
                            or STATE["revoke_standing"]],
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
    # Recovery preserves only entries this run may revoke:
    # its own temporaries, plus standing entries only when
    # --revoke-standing authorised touching them.
    unconfirmed = [(sec, n) for sec, n in unconfirmed_known()
                   if n in (NOTE, VERIFY_NOTE)
                   or STATE["revoke_standing"]]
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


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Standing-bypass list/revoke and zero-verify. "
                    "Default: standing entries list-only (not read-only; own temporary generated/revoked).")
    parser.add_argument("--revoke-standing", action="store_true",
                        help="revoke standing bypass entries "
                             "(default: standing list-only, own temp generated/revoked, exit 7)")
    parser.add_argument("--allow-non-staging", action="store_true",
                        help="allow project/base outside the "
                             "staging allowlist")
    args = parser.parse_args(argv)
    STATE["revoke_standing"] = args.revoke_standing
    STATE["allow_non_staging"] = args.allow_non_staging
    R.install_signal_handlers()
    if not R.SLUG:
        print("missing VERCEL_TEAM_SLUG env")
        return 2
    if not R.staging_allowlist_ok(
            R.PROJECT, R.BASE,
            allow_non_staging=args.allow_non_staging):
        log("project/base outside the staging allowlist; "
            "pass --allow-non-staging to override explicitly; "
            "no tool call made")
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
            # Standing entries intentionally left in list-only
            # mode are not a cleanup obligation.
            ours_unconfirmed = [
                (sec, n) for sec, n in unconfirmed_known()
                if n in (NOTE, VERIFY_NOTE) or STATE["revoke_standing"]]
            keep = R.RECOVERY_WRITE_FAILED or (
                obligation
                and ours_unconfirmed
                and not STATE["recovery_written"]
            )
            if keep:
                log(f"temp dir kept for recovery: {tmpdir}")
            else:
                shutil.rmtree(tmpdir, ignore_errors=True)
                log(f"secret files deleted: {not os.path.exists(tmpdir)}")


if __name__ == "__main__":
    sys.exit(main())
