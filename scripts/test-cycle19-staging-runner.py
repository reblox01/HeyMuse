#!/usr/bin/env python3
"""Unit tests for the cycle 23 staging runner fail-closed cleanup.

Drives the real runner (scripts/cycle19-staging-api-run.py,
filename kept from cycle 19) as a subprocess against a fake
Vercel connector CLI (state file), a fake lifecycle script,
and a fake curl for the negative control. Scenarios: success,
revoke nonzero / still listed / unparseable, cycle 20 exact-map
regressions (revoke {"success": true} with no map and the
bypass still active under a blind list view, revoke 403 JSON,
revoke map missing but actually revoked, wrong-type and
incomplete and extra-entry maps, generate map missing or
wrong-type), generate unparseable/timeout after creation
(now exit 10: the base set is unknown so cleanup cannot be
confirmed), multiple new candidates, pre-existing bypass
preserved, lifecycle failure with and without confirmed
cleanup, F19-02 pre-generate guards (missing/empty/mismatched
EXPECTED_COMMIT, branch mismatch, deployment not READY, SSO
disabled, app-level 302, bare 401; each refusal asserts
generate was never called), F20-01 guards (generic
deployment-protection text in body or headers refuses,
bare _vercel_sso body text refuses, _vercel_sso cookie and
absolute vercel.com/sso URL markers accept, 302 to a
non-SSO vercel.com path refuses, ssoProtection
deploymentType not exactly all refuses, deployment target
not production refuses, project/deployment name and id
mismatches refuse), F21-01 forged markers (fake 302
/ssoevil, /sso and /sso-api-evil prefixes, HTTP
downgrade, fake/short/prefix cookies, body and header
SSO URLs on 401/403, stale Date, missing/bad
x-vercel-id, url-param mismatch, short nonce, extra
query parameter, userinfo trick, Location/redirect
mismatch; cycle 23 F22-01: HTTP shape is supplementary
only, so each proceeds on provider state with a warning,
while a fully forged exact SSO shape with provider
state off/narrower refuses with generate never called),
F21-03 curl transport errors (supplementary mismatch,
warned, provider state decides), F22-02 random UUID
bypass notes (1000 unique, same-second collision proof),
Claude F1 non-ASCII Max-Age refuse, F2 malformed marker
input returns False without raising,
F21-02 missing identity (project name/id, deployment
id/url/name, deployment project name/id/project),
staging allowlist refusal and explicit override, safe
TOOL_TIMEOUT parsing, C20-6 nested error shape over an exact
map, and N19-4/F20-02 interrupts (SIGTERM/SIGINT/SIGHUP
during lifecycle, SIGTERM during generate, single signal
during cleanup revoke finishes with 128+signum, second
signal during cleanup forces recovery with no further
revoke, second signal during interrupt cleanup preserves
recovery, KeyboardInterrupt and recovery-write
interruption unit paths). Every scenario asserts the
secret never appears in runner stdout.

Mutation check (manual, recorded in the cycle 19 report):
making the runner ignore the revoke result (returning the
lifecycle exit code regardless) must fail the revoke-nonzero
and still-listed scenarios here. Cycle 20 mutation: treating
a missing revoke map as an empty map must fail the
success-no-map scenarios.

Wired into npm test. No real secret anywhere: fake bypass
values are built dynamically, never written as literals.
"""
import json
import os
import stat
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER = os.path.join(HERE, "cycle19-staging-api-run.py")
FAKE_COMMIT = "f" * 40

FAKE_CLI = r'''
import json, os, signal, sys, time
state_path = os.environ["FAKE_STATE"]
mode = os.environ.get("FAKE_MODE", "ok")
BLIND_MODES = ("list_blind", "ok_pre_blind", "revoke_success_no_map_active",
               "revoke_map_missing_revoked", "revoke_map_wrong_type",
               "revoke_403", "revoke_nested_error_exact_map",
               "revoke_sigterm_parent", "revoke_double_sigterm_parent")
def load():
    return json.load(open(state_path))
def save(s):
    json.dump(s, open(state_path, "w"))
def emit(result):
    print(json.dumps({"content": [{"text": json.dumps({"result": result})}]}))
def bypass_map(state):
    return {"protectionBypass": {s: {"note": n} for s, n in state["bypasses"].items()}}
args = sys.argv[1:]
name = args[args.index("--name") + 1]
arguments = json.loads(args[args.index("--arguments-json") + 1])
state = load()
# Record call shapes (tool name, plus generate/revoke kind) for
# assertions; never argument values.
call = name
if name == "update_project_protection_bypass":
    body = arguments["requestBody"]
    call = "generate" if "generate" in body else "revoke"
state.setdefault("calls", []).append(call)
save(state)
if name == "get_project":
    sso_env = os.environ.get("FAKE_SSO", "1")
    project = {"passwordProtection": {"enabled": False, "deploymentType": None}}
    if os.environ.get("FAKE_PROJECT_ID", "prj_fake") != "missing":
        project["id"] = os.environ.get("FAKE_PROJECT_ID", "prj_fake")
    if os.environ.get("FAKE_PROJECT_NAME", "heymuse-staging") != "missing":
        project["name"] = os.environ.get("FAKE_PROJECT_NAME", "heymuse-staging")
    if sso_env != "missing":
        sso = {"enabled": sso_env == "1"}
        sso_type = os.environ.get("FAKE_SSO_TYPE", "all")
        if sso_type != "missing":
            sso["deploymentType"] = sso_type
        project["ssoProtection"] = sso
    if mode not in BLIND_MODES:
        project["protectionBypass"] = {s: {"note": n} for s, n in state["bypasses"].items()}
    emit(project)
elif name == "get_deployment":
    deployment = {"readyState": os.environ.get("FAKE_DEPLOY_STATE", "READY"),
          "meta": {"githubCommitSha": os.environ.get("FAKE_DEPLOY_COMMIT", "f" * 40),
                   "githubCommitRef": os.environ.get("FAKE_DEPLOY_BRANCH", "fix/round-15")}}
    if os.environ.get("FAKE_DEPLOY_ID", "dpl_fake") != "missing":
        deployment["id"] = os.environ.get("FAKE_DEPLOY_ID", "dpl_fake")
    if os.environ.get("FAKE_DEPLOY_URL", "heymuse-staging-fake.vercel.app") != "missing":
        deployment["url"] = os.environ.get("FAKE_DEPLOY_URL", "heymuse-staging-fake.vercel.app")
    if os.environ.get("FAKE_DEPLOY_NAME", "heymuse-staging") != "missing":
        deployment["name"] = os.environ.get("FAKE_DEPLOY_NAME", "heymuse-staging")
    if os.environ.get("FAKE_DEPLOY_PROJECT", "present") != "missing":
        dep_project = {}
        if os.environ.get("FAKE_DEPLOY_PROJECT_ID", "prj_fake") != "missing":
            dep_project["id"] = os.environ.get("FAKE_DEPLOY_PROJECT_ID", "prj_fake")
        if os.environ.get("FAKE_DEPLOY_PROJECT_NAME", "heymuse-staging") != "missing":
            dep_project["name"] = os.environ.get("FAKE_DEPLOY_PROJECT_NAME", "heymuse-staging")
        deployment["project"] = dep_project
    target = os.environ.get("FAKE_DEPLOY_TARGET", "production")
    if target != "missing":
        deployment["target"] = target
    emit({"deployment": deployment})
elif name == "update_project_protection_bypass":
    body = arguments["requestBody"]
    if "generate" in body:
        if mode == "generate_fail_clean":
            print("generate refused", file=sys.stderr)
            sys.exit(1)
        note = body["generate"].get("note")
        secret = state["next_secret"]
        state["bypasses"][secret] = note
        if mode == "generate_two":
            state["bypasses"][state["second_secret"]] = note
        save(state)
        if mode == "generate_garbage":
            print("this is not json")
        elif mode == "generate_map_missing":
            emit({"success": True})
        elif mode == "generate_map_wrong_type":
            emit({"protectionBypass": ["not", "a", "dict"]})
        elif mode == "generate_timeout":
            time.sleep(10)
            emit(bypass_map(state))
        elif mode == "generate_sigterm_parent":
            os.kill(os.getppid(), signal.SIGTERM)
            time.sleep(30)
            emit(bypass_map(state))
        else:
            emit(bypass_map(state))
    elif "revoke" in body:
        secret = body["revoke"]["secret"]
        if mode in ("revoke_sigterm_parent", "revoke_double_sigterm_parent"):
            os.kill(os.getppid(), signal.SIGTERM)
            time.sleep(0.3)
            if mode == "revoke_double_sigterm_parent":
                os.kill(os.getppid(), signal.SIGTERM)
                time.sleep(30)
        if mode == "revoke_nested_error_exact_map":
            state["bypasses"].pop(secret, None)
            save(state)
            result = bypass_map(state)
            result["wrapper"] = {"inner": {"error": {"code": "forbidden"}}}
            emit(result)
            sys.exit(0)
        if mode == "revoke_nonzero":
            print("revoke failed", file=sys.stderr)
            sys.exit(1)
        if mode == "revoke_still_listed":
            emit(bypass_map(state))
            sys.exit(0)
        if mode == "revoke_success_no_map_active":
            # Claims success, sends no map, bypass stays active.
            emit({"success": True})
            sys.exit(0)
        if mode == "revoke_403":
            emit({"error": {"code": "forbidden", "message": "nope"},
                  "statusCode": 403})
            sys.exit(0)
        state["bypasses"].pop(secret, None)
        save(state)
        if mode == "revoke_garbage":
            print("not json either")
        elif mode == "revoke_map_missing_revoked":
            emit({"success": True})
        elif mode == "revoke_map_wrong_type":
            emit({"protectionBypass": "none"})
        elif mode == "revoke_map_incomplete":
            emit({"protectionBypass": {}})
        elif mode == "revoke_error_exact_map":
            result = bypass_map(state)
            result["error"] = {"code": "forbidden", "message": "nope"}
            result["statusCode"] = 403
            emit(result)
        elif mode == "revoke_map_extra":
            extra = dict(state["bypasses"])
            extra[state["second_secret"]] = "unknown extra entry"
            emit({"protectionBypass": {s: {"note": n} for s, n in extra.items()}})
        else:
            emit(bypass_map(state))
else:
    print("unknown tool", file=sys.stderr); sys.exit(2)
'''

FAKE_LIFECYCLE = r'''
import os, signal, sys, time
invite = sys.stdin.readline().strip()
secret = open(os.environ["BYPASS_SECRET_FILE"]).read().strip()
assert invite, "invite missing on stdin"
assert len(secret) == 32, "bypass secret file wrong shape"
mode = os.environ.get("FAKE_LIFECYCLE_MODE", "ok")
if mode in ("sigterm_parent", "sigint_parent", "sighup_parent"):
    print("fake lifecycle signalling parent", flush=True)
    os.kill(os.getppid(),
            {"sigterm_parent": signal.SIGTERM,
             "sigint_parent": signal.SIGINT,
             "sighup_parent": signal.SIGHUP}[mode])
    time.sleep(30)
print("fake lifecycle ran")
sys.exit(int(os.environ.get("FAKE_LIFECYCLE_RC", "0")))
'''

FAKE_CURL = r'''
import email.utils, os, sys, time
mode = os.environ.get("FAKE_CURL_MODE", "vercel302")
args = sys.argv[1:]
headers_path = args[args.index("-D") + 1] if "-D" in args else None
body_path = args[args.index("-o") + 1] if "-o" in args else None
BASE_URL = os.environ.get("BASE", "https://heymuse-staging.vercel.app").rstrip("/") + "/"
from urllib.parse import quote
NONCE = "a" * 64
def sso_url(path="/sso-api", scheme="https", host="vercel.com",
            url_param=None, nonce=NONCE, extra=""):
    return (f"{scheme}://{host}{path}?url={quote(url_param or BASE_URL, safe='')}"
            f"&nonce={nonce}{extra}")
GOOD_COOKIE = ("_vercel_sso_nonce=" + "A" * 48 +
               "; Max-Age=3600; Path=/; Secure; HttpOnly; SameSite=Lax")
def headers(status, location=None, cookie=GOOD_COOKIE, date_offset=0,
            x_vercel_id="iad1::fake1234-1797353914769-2fbed9b34d5d",
            server="Vercel", extra_lines=()):
    lines = [f"HTTP/2 {status}"]
    if location:
        lines.append(f"location: {location}")
    if cookie:
        lines.append(f"set-cookie: {cookie}")
    if server:
        lines.append(f"server: {server}")
    if x_vercel_id:
        lines.append(f"x-vercel-id: {x_vercel_id}")
    lines.append("date: " + email.utils.formatdate(
        time.time() + date_offset, usegmt=True))
    lines.extend(extra_lines)
    return "\r\n".join(lines) + "\r\n\r\n"
GOOD = sso_url()
# mode -> (code, redirect, headers, body, curl_exit)
responses = {
    "vercel302": ("302", GOOD, headers(302, GOOD), "", 0),
    "app302": ("302", "https://heymuse-staging.vercel.app/login",
               headers(302, "https://heymuse-staging.vercel.app/login"), "", 0),
    "401_nomarker": ("401", "", headers(401), "Unauthorized", 0),
    "401_marker": ("401", "", headers(401), "Vercel Deployment Protection", 0),
    "403_marker": ("403", "", headers(403), "Deployment Protection enabled", 0),
    "401_generic_header": ("401", "",
                   headers(401, extra_lines=["x-note: deployment protection"]),
                   "Unauthorized", 0),
    "401_sso_text": ("401", "", headers(401),
                   "_vercel_sso deployment protection sso-api", 0),
    "401_cookie": ("401", "", headers(401), "Unauthorized", 0),
    "403_sso_url_body": ("403", "", headers(403),
                   '<a href="https://vercel.com/sso-api?nonce=fake">login</a>', 0),
    "401_location_sso": ("401", "", headers(401, GOOD), "Unauthorized", 0),
    "vercel302_nonsso": ("302", "https://vercel.com/login",
                   headers(302, "https://vercel.com/login"), "", 0),
    "200": ("200", "", headers(200), "ok", 0),
    # F21-01 forged markers: each must refuse.
    "302_ssoevil": ("302", sso_url("/ssoevil"),
                    headers(302, sso_url("/ssoevil")), "", 0),
    "302_sso": ("302", sso_url("/sso"), headers(302, sso_url("/sso")), "", 0),
    "302_sso_api_evil": ("302", sso_url("/sso-api-evil"),
                    headers(302, sso_url("/sso-api-evil")), "", 0),
    "302_http": ("302", sso_url(scheme="http"),
                    headers(302, sso_url(scheme="http")), "", 0),
    "302_fake_cookie_short": ("302", GOOD,
                    headers(302, GOOD, cookie="_vercel_sso_nonce=fake; Max-Age=3600; Path=/; Secure; HttpOnly; SameSite=Lax"), "", 0),
    "302_fake_cookie_prefix": ("302", GOOD,
                    headers(302, GOOD, cookie="_vercel_sso_evil=" + "A" * 48 + "; Max-Age=3600; Path=/; Secure; HttpOnly; SameSite=Lax"), "", 0),
    "302_fake_cookie_noattrs": ("302", GOOD,
                    headers(302, GOOD, cookie="_vercel_sso_nonce=" + "A" * 48), "", 0),
    "302_no_cookie": ("302", GOOD, headers(302, GOOD, cookie=None), "", 0),
    "302_stale_date": ("302", GOOD,
                    headers(302, GOOD, date_offset=-3600), "", 0),
    "302_future_date": ("302", GOOD,
                    headers(302, GOOD, date_offset=3600), "", 0),
    "302_no_x_vercel_id": ("302", GOOD,
                    headers(302, GOOD, x_vercel_id=None), "", 0),
    "302_bad_x_vercel_id": ("302", GOOD,
                    headers(302, GOOD, x_vercel_id="forged"), "", 0),
    "302_wrong_server": ("302", GOOD,
                    headers(302, GOOD, server="nginx"), "", 0),
    "302_url_mismatch": ("302", sso_url(url_param="https://other.vercel.app/"),
                    headers(302, sso_url(url_param="https://other.vercel.app/")), "", 0),
    "302_short_nonce": ("302", sso_url(nonce="abc123"),
                    headers(302, sso_url(nonce="abc123")), "", 0),
    "302_extra_param": ("302", sso_url(extra="&next=/evil"),
                    headers(302, sso_url(extra="&next=/evil")), "", 0),
    "302_userinfo": ("302", sso_url(host="vercel.com@evil.example"),
                    headers(302, sso_url(host="vercel.com@evil.example")), "", 0),
    "302_location_mismatch": ("302", GOOD,
                    headers(302, sso_url(nonce="b" * 64)), "", 0),
    "302_body_url_only": ("302", "https://heymuse-staging.vercel.app/login",
                    headers(302, "https://heymuse-staging.vercel.app/login",
                            cookie=None, x_vercel_id=None),
                    f'<a href="{GOOD}">login</a>', 0),
    # F21-03 curl transport errors with gated-looking output.
    "curl_error_perfect": ("302", GOOD, headers(302, GOOD), "", 7),
    "curl_partial": ("302", GOOD, headers(302, GOOD)[:40], "", 18),
    "curl_timeout_partial": ("302", GOOD, headers(302, GOOD), "", 28),
}
code, redirect, hdrs, body, curl_exit = responses[mode]
if headers_path:
    open(headers_path, "w").write(hdrs)
if body_path:
    open(body_path, "w").write(body)
print(f"{code} {redirect}".strip())
sys.exit(curl_exit)
'''

passed = 0
failed = 0


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"PASS {name}")
    else:
        failed += 1
        print(f"FAIL {name} {detail}")


def run_scenario(mode, pre_existing=None, lifecycle_rc="0", tool_timeout="30",
                 expected_commit=FAKE_COMMIT, expected_branch=None,
                 curl_mode="vercel302", lifecycle_mode="ok", extra_env=None):
    td = tempfile.mkdtemp(prefix="c20-test-")
    secret = "A" * 31 + "1"
    second = "B" * 31 + "2"
    pre = pre_existing or {}
    state = {"bypasses": dict(pre), "next_secret": secret, "second_secret": second}
    state_path = os.path.join(td, "state.json")
    json.dump(state, open(state_path, "w"))
    fake_cli = os.path.join(td, "fake-vercel")
    open(fake_cli, "w").write("#!/usr/bin/env python3\n" + FAKE_CLI)
    os.chmod(fake_cli, 0o755)
    fake_lifecycle = os.path.join(td, "fake-lifecycle.py")
    open(fake_lifecycle, "w").write(FAKE_LIFECYCLE)
    recovery_dir = os.path.join(td, "recovery")
    stub_dir = os.path.join(td, "bin")
    os.makedirs(stub_dir)
    curl_stub = os.path.join(stub_dir, "curl")
    open(curl_stub, "w").write("#!/usr/bin/env python3\n" + FAKE_CURL)
    os.chmod(curl_stub, 0o755)
    env = dict(os.environ)
    env.update({
        "VERCEL_TEAM_SLUG": "fake-team",
        "VERCEL_CLI": fake_cli,
        "LIFECYCLE_SCRIPT": fake_lifecycle,
        "RECOVERY_DIR": recovery_dir,
        "FAKE_STATE": state_path,
        "FAKE_MODE": mode,
        "FAKE_LIFECYCLE_RC": lifecycle_rc,
        "FAKE_LIFECYCLE_MODE": lifecycle_mode,
        "FAKE_CURL_MODE": curl_mode,
        "TOOL_TIMEOUT": tool_timeout,
        "PATH": stub_dir + os.pathsep + env.get("PATH", ""),
    })
    if expected_commit is None:
        env.pop("EXPECTED_COMMIT", None)
    else:
        env["EXPECTED_COMMIT"] = expected_commit
    if expected_branch is None:
        env.pop("EXPECTED_BRANCH", None)
    else:
        env["EXPECTED_BRANCH"] = expected_branch
    if extra_env:
        env.update(extra_env)
    start = time.monotonic()
    proc = subprocess.run(
        [sys.executable, RUNNER], input="fake-invite\n",
        capture_output=True, text=True, env=env, timeout=120,
    )
    elapsed = time.monotonic() - start
    final_state = json.load(open(state_path))
    recovery_files = []
    if os.path.isdir(recovery_dir):
        recovery_files = [os.path.join(recovery_dir, f)
                          for f in os.listdir(recovery_dir)]
    return {
        "rc": proc.returncode, "out": proc.stdout, "err": proc.stderr,
        "secret": secret, "second": second,
        "bypasses": final_state["bypasses"],
        "calls": final_state.get("calls", []),
        "recovery_files": recovery_files,
        "elapsed": elapsed,
    }


def recovery_ok(result):
    if len(result["recovery_files"]) != 1:
        return False
    path = result["recovery_files"][0]
    if stat.S_IMODE(os.stat(path).st_mode) != 0o600:
        return False
    data = json.load(open(path))
    return any(b.get("secret") == result["secret"] for b in data.get("bypasses", []))


def no_generate(result):
    return "generate" not in result["calls"]


def _unit_snippet(code):
    env = dict(os.environ)
    env.update({"VERCEL_TEAM_SLUG": "fake-team",
                "EXPECTED_COMMIT": FAKE_COMMIT})
    proc = subprocess.run([sys.executable, "-c", code],
                          capture_output=True, text=True, env=env,
                          timeout=60)
    return proc.returncode == 0


def unit_keyboard_interrupt():
    # SIGINT normally goes through the signal handler, so the
    # KeyboardInterrupt catch in main is exercised directly:
    # run() raises it with no cleanup obligation, main must
    # return 128 + SIGINT.
    return _unit_snippet(r"""
import importlib.util, io, sys
spec = importlib.util.spec_from_file_location(
    "runner", r"%s")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.run = lambda tmpdir, invite: (_ for _ in ()).throw(KeyboardInterrupt())
sys.stdin = io.StringIO("fake-invite\n")
rc = mod.main()
assert rc == 130, rc
""" % RUNNER)


def unit_recovery_write_interrupted():
    # Second signal lands while recovery itself is being
    # written: handle_interrupt must exit 10 and set the
    # keep-temp-dir flag instead of deleting the secret file.
    return _unit_snippet(r"""
import importlib.util, signal
spec = importlib.util.spec_from_file_location(
    "runner", r"%s")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.RUN_STATE["tmpdir"] = "/tmp"
mod.RUN_STATE["ours"] = {"A" * 32: "note"}
mod.RUN_STATE["generate_started"] = True
mod.SIGNAL_COUNT = 2
def boom(*args, **kwargs):
    raise mod.RunnerInterrupted(signal.SIGTERM)
mod.write_recovery = boom
rc = mod.handle_interrupt(signal.SIGTERM)
assert rc == 10, rc
assert mod.RECOVERY_WRITE_FAILED is True
""" % RUNNER)


def unit_cycle23():
    return _unit_snippet(r"""
import email.utils, importlib.util, re, time
from urllib.parse import quote
spec = importlib.util.spec_from_file_location("runner", r"%s")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
# F22-02: random UUID notes, same-second collision proof.
notes = [mod.make_bypass_note("cycle23 staging api checks")
         for _ in range(1000)]
assert len(set(notes)) == 1000
assert all(re.fullmatch(r"cycle23 staging api checks [0-9a-f]{32}", n)
           for n in notes)
# F22-01 decision: forged exact HTTP cannot authorise,
# missing HTTP cannot veto provider state.
base = "https://heymuse-staging.vercel.app"
loc = ("https://vercel.com/sso-api?url=" + quote(base + "/", safe="")
       + "&nonce=" + "a" * 64)
def hdrs(max_age="3600", location=loc, date=None):
    return ("HTTP/2 302\r\nlocation: " + location
            + "\r\nset-cookie: _vercel_sso_nonce=" + "A" * 48
            + "; Max-Age=" + max_age
            + "; Path=/; Secure; HttpOnly; SameSite=Lax"
            + "\r\nserver: Vercel"
            + "\r\nx-vercel-id: iad1::fake1234-1-abc"
            + "\r\ndate: " + (date or email.utils.formatdate(
                time.time(), usegmt=True)) + "\r\n\r\n")
forged = mod.protection_gated("302", loc, hdrs(), "", base=base)
assert forged is True  # app can reproduce exact shape
off = {"name": "heymuse-staging", "id": "prj_fake",
       "ssoProtection": {"enabled": False, "deploymentType": "all"}}
narrow = {"name": "heymuse-staging", "id": "prj_fake",
          "ssoProtection": {"enabled": True, "deploymentType": "preview"}}
on = {"name": "heymuse-staging", "id": "prj_fake",
      "ssoProtection": {"enabled": True, "deploymentType": "all"}}
assert mod.protection_decision(off, http_supplementary_gated=forged)[0] is False
assert mod.protection_decision(narrow, http_supplementary_gated=forged)[0] is False
assert mod.protection_decision(None, http_supplementary_gated=forged)[0] is False
assert mod.protection_decision(on, http_supplementary_gated=False)[0] is True
assert mod.protection_decision(on, http_supplementary_gated=forged) == (True, "provider_api_state")
# Claude F1: non-ASCII Max-Age digits refuse.
assert mod.provider_protection_marker(
    hdrs(max_age="\u0663\u0666\u0660\u0660"),
    redirect_url=loc, base=base) is False
# Claude F2: malformed input returns False, never raises.
bad_port = loc.replace("vercel.com", "vercel.com:99999")
assert mod.provider_protection_marker(
    hdrs(location=bad_port), redirect_url=bad_port, base=base) is False
assert mod.provider_protection_marker(
    hdrs(max_age="9" * 5000), redirect_url=loc, base=base) is False
assert mod.provider_protection_marker(None, redirect_url=None, base=base) is False
assert mod.provider_protection_marker(
    hdrs(date="Thu, 01 Jan 99999 00:00:00 GMT"),
    redirect_url=loc, base=base) is False
assert mod.provider_protection_marker(12345, redirect_url=object(), base=base) is False
""" % RUNNER)


def main():
    r = run_scenario("ok")
    check("success: exit 0, bypass revoked, no recovery, secret not printed",
          r["rc"] == 0 and r["bypasses"] == {} and not r["recovery_files"]
          and r["secret"] not in r["out"] and "fake lifecycle ran" in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("revoke_nonzero")
    check("revoke nonzero: exit 10 despite lifecycle pass, recovery 0600 with secret",
          r["rc"] == 10 and recovery_ok(r) and r["secret"] not in r["out"]
          and "recovery" in r["out"],
          f"rc={r['rc']}")

    r = run_scenario("revoke_still_listed")
    check("revoke exit 0 but still listed: exit 10, recovery preserved",
          r["rc"] == 10 and recovery_ok(r) and r["secret"] not in r["out"],
          f"rc={r['rc']}")

    r = run_scenario("revoke_garbage")
    check("revoke response unparseable: exit 10 even though list is clean",
          r["rc"] == 10 and r["bypasses"] == {} and recovery_ok(r)
          and r["secret"] not in r["out"],
          f"rc={r['rc']}")

    # Cycle 20 F19-01 regressions: a missing map confirms nothing.
    r = run_scenario("revoke_success_no_map_active")
    check("revoke success-no-map, blind list, bypass still active: exit 10 + recovery",
          r["rc"] == 10 and recovery_ok(r) and r["secret"] in r["bypasses"]
          and r["secret"] not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("revoke_403")
    check("revoke 403 JSON body: exit 10 + recovery",
          r["rc"] == 10 and recovery_ok(r) and r["secret"] not in r["out"],
          f"rc={r['rc']}")

    r = run_scenario("revoke_map_missing_revoked")
    check("revoke map missing but actually revoked: still exit 10 (fail closed)",
          r["rc"] == 10 and r["bypasses"] == {} and recovery_ok(r)
          and r["secret"] not in r["out"],
          f"rc={r['rc']}")

    r = run_scenario("revoke_map_wrong_type")
    check("revoke map wrong type: exit 10 + recovery",
          r["rc"] == 10 and recovery_ok(r) and r["secret"] not in r["out"],
          f"rc={r['rc']}")

    pre_secret = "C" * 31 + "3"
    r = run_scenario("revoke_map_incomplete",
                     pre_existing={pre_secret: "someone elses bypass"})
    check("revoke map incomplete (pre-existing missing): exit 10, pre-existing kept",
          r["rc"] == 10 and recovery_ok(r)
          and r["bypasses"] == {pre_secret: "someone elses bypass"}
          and pre_secret not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("revoke_map_extra")
    check("revoke map with unknown extra entry: exit 10 + recovery",
          r["rc"] == 10 and recovery_ok(r) and r["secret"] not in r["out"]
          and r["second"] not in r["out"],
          f"rc={r['rc']}")

    r = run_scenario("revoke_error_exact_map")
    check("revoke exact map but error shape: exit 10 + recovery (error wins)",
          r["rc"] == 10 and r["bypasses"] == {} and recovery_ok(r)
          and r["secret"] not in r["out"],
          f"rc={r['rc']}")

    r = run_scenario("generate_map_missing")
    check("generate map missing: discovered, revoked, but exit 10 + recovery (base unknown)",
          r["rc"] == 10 and r["bypasses"] == {} and recovery_ok(r)
          and r["secret"] not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("generate_map_wrong_type")
    check("generate map wrong type: exit 10 + recovery, bypass revoked",
          r["rc"] == 10 and r["bypasses"] == {} and recovery_ok(r)
          and r["secret"] not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("generate_garbage")
    check("generate unparseable after creation: revoked but exit 10 + recovery (base unknown)",
          r["rc"] == 10 and r["bypasses"] == {} and recovery_ok(r)
          and r["secret"] not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("generate_timeout", tool_timeout="2")
    check("generate timeout after creation: discovered and revoked, exit 10 + recovery",
          r["rc"] == 10 and r["bypasses"] == {} and recovery_ok(r)
          and r["secret"] not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("generate_two")
    check("multiple new candidates: all revoked, exit 4",
          r["rc"] == 4 and r["bypasses"] == {}
          and r["secret"] not in r["out"] and r["second"] not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("ok", pre_existing={pre_secret: "someone elses bypass"})
    check("pre-existing bypass preserved, count back to pre-run",
          r["rc"] == 0 and r["bypasses"] == {pre_secret: "someone elses bypass"}
          and pre_secret not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("generate_garbage",
                     pre_existing={pre_secret: "someone elses bypass"})
    check("generate unparseable with pre-existing: only the new one revoked, exit 10",
          r["rc"] == 10 and r["bypasses"] == {pre_secret: "someone elses bypass"}
          and recovery_ok(r),
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("ok", lifecycle_rc="1")
    check("lifecycle failure with confirmed cleanup: lifecycle exit code",
          r["rc"] == 1 and r["bypasses"] == {} and not r["recovery_files"],
          f"rc={r['rc']}")

    r = run_scenario("revoke_nonzero", lifecycle_rc="1")
    check("lifecycle failure plus unconfirmed cleanup: exit 10 wins",
          r["rc"] == 10 and recovery_ok(r),
          f"rc={r['rc']}")

    r = run_scenario("list_blind")
    check("list view blind to bypasses: generate response identifies, revoke confirmed",
          r["rc"] == 0 and r["bypasses"] == {} and r["secret"] not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("generate_fail_clean")
    check("generate failed, nothing discovered: fail closed exit 10 with recovery",
          r["rc"] == 10 and len(r["recovery_files"]) == 1
          and r["secret"] not in r["out"],
          f"rc={r['rc']}")

    r = run_scenario("ok_pre_blind",
                     pre_existing={pre_secret: "cycle17 bypass env rotation fake"})
    check("blind list view with pre-existing entry: only ours revoked, pre-existing kept",
          r["rc"] == 0
          and r["bypasses"] == {pre_secret: "cycle17 bypass env rotation fake"}
          and pre_secret not in r["out"] and r["secret"] not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    # F19-02 pre-generate guards: generate must never be called.
    r = run_scenario("ok", expected_commit=None)
    check("EXPECTED_COMMIT missing: exit 2, generate never called",
          r["rc"] == 2 and no_generate(r) and r["bypasses"] == {},
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario("ok", expected_commit="")
    check("EXPECTED_COMMIT empty: exit 2, generate never called",
          r["rc"] == 2 and no_generate(r),
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario("ok", expected_commit="e" * 40)
    check("deployment commit mismatch: exit 5, generate never called",
          r["rc"] == 5 and no_generate(r) and r["bypasses"] == {},
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario("ok", expected_branch="main")
    check("deployment branch mismatch: exit 5, generate never called",
          r["rc"] == 5 and no_generate(r),
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario("ok", extra_env={"FAKE_DEPLOY_STATE": "BUILDING"})
    check("deployment not READY: exit 5, generate never called",
          r["rc"] == 5 and no_generate(r),
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario("ok", extra_env={"FAKE_SSO": "0"})
    check("F22-01 fully forged exact SSO shape + ssoProtection disabled: exit 6, generate never called",
          r["rc"] == 6 and no_generate(r),
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario("ok", extra_env={"FAKE_SSO": "missing"})
    check("ssoProtection missing: exit 6, generate never called",
          r["rc"] == 6 and no_generate(r),
          f"rc={r['rc']} calls={r['calls']}")

    for curl_mode, label in (("app302", "app-level 302"),
                             ("401_nomarker", "bare 401"),
                             ("200", "200")):
        r = run_scenario("ok", curl_mode=curl_mode)
        check(f"F22-01 supplementary HTTP {label} + provider on: proceeds with warning, exit 0",
              r["rc"] == 0 and "generate" in r["calls"]
              and r["bypasses"] == {}
              and "supplementary_http_negative_control match=False" in r["out"]
              and "WARNING: supplementary HTTP" in r["out"]
              and "basis=provider_api_state" in r["out"],
              f"rc={r['rc']} calls={r['calls']}")

    # F22-01: generic text and every forged/mismatched
    # HTTP marker is supplementary mismatch only. Provider
    # state is on in these scenarios, so the run proceeds
    # with a warning; the forged exact shape cannot
    # authorise when provider state is off (above).
    for curl_mode, label in (
            ("401_marker", "401 generic 'Vercel Deployment Protection' body"),
            ("403_marker", "403 generic 'Deployment Protection' body"),
            ("401_generic_header", "401 generic deployment-protection header"),
            ("401_sso_text", "401 bare _vercel_sso/sso-api body text"),
            ("401_cookie", "401 with exact _vercel_sso_nonce cookie"),
            ("403_sso_url_body", "403 with SSO URL in body"),
            ("401_location_sso", "401 with exact SSO Location header"),
            ("vercel302_nonsso", "302 to non-SSO vercel.com path"),
            ("302_ssoevil", "forged 302 to /ssoevil"),
            ("302_sso", "forged 302 to /sso"),
            ("302_sso_api_evil", "forged 302 to /sso-api-evil"),
            ("302_http", "forged 302 HTTP downgrade"),
            ("302_fake_cookie_short", "forged 302 short cookie value"),
            ("302_fake_cookie_prefix", "forged 302 prefix cookie name"),
            ("302_fake_cookie_noattrs", "forged 302 cookie without attrs"),
            ("302_no_cookie", "forged 302 without cookie"),
            ("302_stale_date", "forged 302 stale Date marker"),
            ("302_future_date", "forged 302 future Date marker"),
            ("302_no_x_vercel_id", "forged 302 missing x-vercel-id"),
            ("302_bad_x_vercel_id", "forged 302 bad x-vercel-id"),
            ("302_wrong_server", "forged 302 wrong Server header"),
            ("302_url_mismatch", "forged 302 url param mismatch"),
            ("302_short_nonce", "forged 302 short nonce"),
            ("302_extra_param", "forged 302 extra query parameter"),
            ("302_userinfo", "forged 302 userinfo host trick"),
            ("302_location_mismatch", "forged 302 Location/redirect mismatch"),
            ("302_body_url_only", "302 with SSO URL only in body")):
        r = run_scenario("ok", curl_mode=curl_mode)
        check(f"F22-01 supplementary {label} + provider on: proceeds with warning, exit 0",
              r["rc"] == 0 and "generate" in r["calls"]
              and r["bypasses"] == {}
              and "supplementary_http_negative_control match=False" in r["out"],
              f"rc={r['rc']} calls={r['calls']}")

    # F21-03/F22-01: curl transport errors are
    # supplementary mismatch, warned, not a veto.
    for curl_mode, label in (
            ("curl_error_perfect", "curl exit 7 with perfect partial 302"),
            ("curl_partial", "curl exit 18 partial transfer"),
            ("curl_timeout_partial", "curl exit 28 timeout partial")):
        r = run_scenario("ok", curl_mode=curl_mode)
        check(f"F22-01 supplementary {label} + provider on: proceeds with warning, exit 0",
              r["rc"] == 0 and "generate" in r["calls"]
              and r["bypasses"] == {}
              and "supplementary_http_negative_control match=False" in r["out"],
              f"rc={r['rc']} calls={r['calls']}")

    for sso_type in ("preview", "all_except_custom_domains", "missing"):
        r = run_scenario("ok", extra_env={"FAKE_SSO_TYPE": sso_type})
        check(f"ssoProtection deploymentType {sso_type}: exit 6, generate never called",
              r["rc"] == 6 and no_generate(r),
              f"rc={r['rc']} calls={r['calls']}")

    for target in ("preview", "missing"):
        r = run_scenario("ok", extra_env={"FAKE_DEPLOY_TARGET": target})
        check(f"deployment target {target}: exit 5, generate never called",
              r["rc"] == 5 and no_generate(r),
              f"rc={r['rc']} calls={r['calls']}")

    for env, label in (
            ({"FAKE_PROJECT_NAME": "other-project"}, "project name mismatch"),
            ({"FAKE_DEPLOY_NAME": "other-project"}, "deployment name mismatch"),
            ({"FAKE_DEPLOY_PROJECT_NAME": "other-project"},
             "deployment project name mismatch"),
            ({"FAKE_DEPLOY_PROJECT_ID": "prj_other"},
             "deployment project id mismatch")):
        r = run_scenario("ok", extra_env=env)
        check(f"{label}: exit 5, generate never called",
              r["rc"] == 5 and no_generate(r),
              f"rc={r['rc']} calls={r['calls']}")

    # F21-02: missing identity refuses, not conditional.
    for env, label in (
            ({"FAKE_PROJECT_NAME": "missing"}, "project name missing"),
            ({"FAKE_PROJECT_ID": "missing"}, "project id missing"),
            ({"FAKE_DEPLOY_ID": "missing"}, "deployment id missing"),
            ({"FAKE_DEPLOY_URL": "missing"}, "deployment url missing"),
            ({"FAKE_DEPLOY_NAME": "missing"}, "deployment name missing"),
            ({"FAKE_DEPLOY_PROJECT": "missing"}, "deployment project missing"),
            ({"FAKE_DEPLOY_PROJECT_NAME": "missing"},
             "deployment project name missing"),
            ({"FAKE_DEPLOY_PROJECT_ID": "missing"},
             "deployment project id missing")):
        r = run_scenario("ok", extra_env=env)
        check(f"{label}: exit 5, generate never called",
              r["rc"] == 5 and no_generate(r) and r["bypasses"] == {},
              f"rc={r['rc']} calls={r['calls']}")

    # Staging allowlist: non-staging project/base refuse
    # without the explicit override, proceed with it.
    r = run_scenario("ok", extra_env={"VERCEL_PROJECT": "other-project"})
    check("non-staging project without override: exit 2, generate never called",
          r["rc"] == 2 and no_generate(r) and r["bypasses"] == {},
          f"rc={r['rc']} calls={r['calls']}")
    r = run_scenario("ok", extra_env={
        "BASE": "https://other-staging.vercel.app"})
    check("non-staging base without override: exit 2, generate never called",
          r["rc"] == 2 and no_generate(r),
          f"rc={r['rc']} calls={r['calls']}")
    r = run_scenario("ok", extra_env={
        "VERCEL_PROJECT": "other-project",
        "FAKE_PROJECT_NAME": "other-project",
        "FAKE_DEPLOY_NAME": "other-project",
        "FAKE_DEPLOY_PROJECT_NAME": "other-project",
        "BASE": "https://other-staging.vercel.app",
        "ALLOW_NON_STAGING": "1"})
    check("non-staging with ALLOW_NON_STAGING=1 override: exit 0",
          r["rc"] == 0 and r["bypasses"] == {} and "generate" in r["calls"],
          f"rc={r['rc']} calls={r['calls']}")

    # Safe TOOL_TIMEOUT parsing: garbage falls back, no crash.
    for bad_timeout in ("garbage", "-5", "nan", "inf", "0", "99999"):
        r = run_scenario("ok", tool_timeout=bad_timeout)
        check(f"TOOL_TIMEOUT={bad_timeout}: falls back, exit 0",
              r["rc"] == 0 and r["bypasses"] == {},
              f"rc={r['rc']}")

    # C20-6: error shape nested past the old depth bound, over an
    # otherwise exact map, fails closed with no retry.
    r = run_scenario("revoke_nested_error_exact_map")
    check("revoke nested error shape over exact map: exit 10 + recovery, one revoke attempt",
          r["rc"] == 10 and r["bypasses"] == {} and recovery_ok(r)
          and r["calls"].count("revoke") == 1
          and r["secret"] not in r["out"],
          f"rc={r['rc']} calls={r['calls']}")

    # N19-4 interrupts.
    r = run_scenario("ok", lifecycle_mode="sigterm_parent")
    check("SIGTERM during lifecycle: bypass revoked, exit 143, no recovery",
          r["rc"] == 143 and r["bypasses"] == {} and not r["recovery_files"]
          and r["secret"] not in r["out"] and r["elapsed"] < 25,
          f"rc={r['rc']} bypasses={len(r['bypasses'])} elapsed={r['elapsed']:.1f}")

    r = run_scenario("ok", lifecycle_mode="sigint_parent")
    check("SIGINT during lifecycle: bypass revoked, exit 130, no recovery",
          r["rc"] == 130 and r["bypasses"] == {} and not r["recovery_files"]
          and r["secret"] not in r["out"] and r["elapsed"] < 25,
          f"rc={r['rc']} bypasses={len(r['bypasses'])} elapsed={r['elapsed']:.1f}")

    r = run_scenario("ok", lifecycle_mode="sigterm_parent",
                     pre_existing={pre_secret: "someone elses bypass"})
    check("SIGTERM during lifecycle with pre-existing: only ours revoked, exit 143",
          r["rc"] == 143
          and r["bypasses"] == {pre_secret: "someone elses bypass"}
          and pre_secret not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("generate_sigterm_parent")
    check("SIGTERM during generate: discovered, revoked, exit 10 + recovery (base unknown)",
          r["rc"] == 10 and r["bypasses"] == {} and recovery_ok(r)
          and r["secret"] not in r["out"] and r["elapsed"] < 25,
          f"rc={r['rc']} bypasses={len(r['bypasses'])} elapsed={r['elapsed']:.1f}")

    r = run_scenario("ok", lifecycle_mode="sighup_parent")
    check("SIGHUP during lifecycle: bypass revoked, exit 129, no recovery",
          r["rc"] == 129 and r["bypasses"] == {} and not r["recovery_files"]
          and r["secret"] not in r["out"] and r["elapsed"] < 25,
          f"rc={r['rc']} bypasses={len(r['bypasses'])} elapsed={r['elapsed']:.1f}")

    r = run_scenario("revoke_sigterm_parent")
    check("single SIGTERM during cleanup revoke: revoke finishes, exit 143, no recovery",
          r["rc"] == 143 and r["bypasses"] == {} and not r["recovery_files"]
          and r["secret"] not in r["out"] and r["elapsed"] < 25,
          f"rc={r['rc']} bypasses={len(r['bypasses'])} elapsed={r['elapsed']:.1f}")

    r = run_scenario("revoke_double_sigterm_parent")
    check("second SIGTERM during cleanup revoke: exit 10, recovery, no further revoke",
          r["rc"] == 10 and recovery_ok(r) and r["secret"] in r["bypasses"]
          and r["calls"].count("revoke") == 1
          and r["secret"] not in r["out"] and r["elapsed"] < 25,
          f"rc={r['rc']} calls={r['calls']} elapsed={r['elapsed']:.1f}")

    r = run_scenario("revoke_sigterm_parent", lifecycle_mode="sigterm_parent")
    check("second SIGTERM during interrupt cleanup: exit 10, recovery preserved",
          r["rc"] == 10 and recovery_ok(r) and r["secret"] in r["bypasses"]
          and r["secret"] not in r["out"] and r["elapsed"] < 25,
          f"rc={r['rc']} bypasses={len(r['bypasses'])} elapsed={r['elapsed']:.1f}")

    check("cycle23 unit: F22-01 forged decision, F22-02 UUID notes, F1/F2 hardening",
          unit_cycle23())
    check("KeyboardInterrupt path: main exits 130 with no cleanup obligation",
          unit_keyboard_interrupt())
    check("recovery-write interruption: exit 10, temp kept flag set",
          unit_recovery_write_interrupted())

    print(f"\n{passed} passed, {failed} failed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
