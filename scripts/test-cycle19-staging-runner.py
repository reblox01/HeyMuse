#!/usr/bin/env python3
"""Unit tests for the cycle 21 staging runner fail-closed cleanup.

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
mismatches refuse), C20-6 nested error shape over an exact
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
    project = {"id": os.environ.get("FAKE_PROJECT_ID", "prj_fake"),
          "name": os.environ.get("FAKE_PROJECT_NAME", "heymuse-staging"),
          "passwordProtection": {"enabled": False, "deploymentType": None}}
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
    deployment = {"id": "dpl_fake", "url": "heymuse-staging-fake.vercel.app",
          "name": os.environ.get("FAKE_DEPLOY_NAME", "heymuse-staging"),
          "project": {"id": os.environ.get("FAKE_DEPLOY_PROJECT_ID", "prj_fake"),
                      "name": os.environ.get("FAKE_DEPLOY_PROJECT_NAME", "heymuse-staging")},
          "readyState": os.environ.get("FAKE_DEPLOY_STATE", "READY"),
          "meta": {"githubCommitSha": os.environ.get("FAKE_DEPLOY_COMMIT", "f" * 40),
                   "githubCommitRef": os.environ.get("FAKE_DEPLOY_BRANCH", "fix/round-15")}}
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
import os, sys
mode = os.environ.get("FAKE_CURL_MODE", "vercel302")
args = sys.argv[1:]
headers_path = args[args.index("-D") + 1] if "-D" in args else None
body_path = args[args.index("-o") + 1] if "-o" in args else None
responses = {
    "vercel302": ("302", "https://vercel.com/sso-api?nonce=redacted",
                  "HTTP/2 302\r\nserver: Vercel\r\n\r\n", ""),
    "app302": ("302", "https://heymuse-staging.vercel.app/login",
               "HTTP/2 302\r\nserver: Vercel\r\n\r\n", ""),
    "401_nomarker": ("401", "",
                     "HTTP/2 401\r\nserver: Vercel\r\n\r\n", "Unauthorized"),
    "401_marker": ("401", "",
                   "HTTP/2 401\r\nserver: Vercel\r\n\r\n",
                   "Vercel Deployment Protection"),
    "403_marker": ("403", "",
                   "HTTP/2 403\r\nserver: Vercel\r\n\r\n",
                   "Deployment Protection enabled"),
    "401_generic_header": ("401", "",
                   "HTTP/2 401\r\nserver: Vercel\r\nx-note: deployment protection\r\n\r\n",
                   "Unauthorized"),
    "401_sso_text": ("401", "",
                   "HTTP/2 401\r\nserver: Vercel\r\n\r\n",
                   "_vercel_sso deployment protection sso-api"),
    "401_cookie": ("401", "",
                   "HTTP/2 401\r\nserver: Vercel\r\nset-cookie: _vercel_sso_nonce=fake; Path=/\r\n\r\n",
                   "Unauthorized"),
    "403_sso_url_body": ("403", "",
                   "HTTP/2 403\r\nserver: Vercel\r\n\r\n",
                   '<a href="https://vercel.com/sso-api?nonce=fake">login</a>'),
    "401_location_sso": ("401", "",
                   "HTTP/2 401\r\nserver: Vercel\r\nlocation: https://vercel.com/sso-api?nonce=fake\r\n\r\n",
                   "Unauthorized"),
    "vercel302_nonsso": ("302", "https://vercel.com/login",
                   "HTTP/2 302\r\nserver: Vercel\r\nlocation: https://vercel.com/login\r\n\r\n", ""),
    "200": ("200", "", "HTTP/2 200\r\nserver: Vercel\r\n\r\n", "ok"),
}
code, redirect, headers, body = responses[mode]
if headers_path:
    open(headers_path, "w").write(headers)
if body_path:
    open(body_path, "w").write(body)
print(f"{code} {redirect}".strip())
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
    check("ssoProtection disabled: exit 6, generate never called",
          r["rc"] == 6 and no_generate(r),
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario("ok", extra_env={"FAKE_SSO": "missing"})
    check("ssoProtection missing: exit 6, generate never called",
          r["rc"] == 6 and no_generate(r),
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario("ok", curl_mode="app302")
    check("negative control app-level 302: exit 6, generate never called",
          r["rc"] == 6 and no_generate(r),
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario("ok", curl_mode="401_nomarker")
    check("negative control bare 401: exit 6, generate never called",
          r["rc"] == 6 and no_generate(r),
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario("ok", curl_mode="200")
    check("negative control 200: exit 6, generate never called",
          r["rc"] == 6 and no_generate(r),
          f"rc={r['rc']} calls={r['calls']}")

    # F20-01: generic app-generated text must refuse, provider
    # markers must accept. Refusals assert generate never called.
    for curl_mode, label in (
            ("401_marker", "401 generic 'Vercel Deployment Protection' body"),
            ("403_marker", "403 generic 'Deployment Protection' body"),
            ("401_generic_header", "401 generic deployment-protection header"),
            ("401_sso_text", "401 bare _vercel_sso/sso-api body text"),
            ("vercel302_nonsso", "302 to non-SSO vercel.com path")):
        r = run_scenario("ok", curl_mode=curl_mode)
        check(f"negative control {label}: exit 6, generate never called",
              r["rc"] == 6 and no_generate(r) and r["bypasses"] == {},
              f"rc={r['rc']} calls={r['calls']}")

    for curl_mode, label in (
            ("401_cookie", "401 with _vercel_sso_nonce Set-Cookie"),
            ("403_sso_url_body", "403 with absolute vercel.com/sso-api URL in body"),
            ("401_location_sso", "401 with vercel.com/sso-api Location header")):
        r = run_scenario("ok", curl_mode=curl_mode)
        check(f"negative control {label}: accepted, exit 0",
              r["rc"] == 0 and r["bypasses"] == {} and "generate" in r["calls"]
              and r["secret"] not in r["out"],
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

    check("KeyboardInterrupt path: main exits 130 with no cleanup obligation",
          unit_keyboard_interrupt())
    check("recovery-write interruption: exit 10, temp kept flag set",
          unit_recovery_write_interrupted())

    print(f"\n{passed} passed, {failed} failed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
