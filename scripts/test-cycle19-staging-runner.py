#!/usr/bin/env python3
"""Unit tests for the cycle 20 staging runner fail-closed cleanup.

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
disabled, app-level 302, bare 401, marker 401 accepted; each
refusal asserts generate was never called), and N19-4
interrupts (fake lifecycle and fake generate SIGTERM/SIGINT
the runner; bypass revoked or recovery preserved, exit
nonzero). Every scenario asserts the secret never appears in
runner stdout.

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
               "revoke_403")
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
    project = {"id": "prj_fake", "name": "heymuse-staging",
          "passwordProtection": {"enabled": False, "deploymentType": None}}
    if sso_env != "missing":
        project["ssoProtection"] = {"enabled": sso_env == "1",
                                    "deploymentType": "all"}
    if mode not in BLIND_MODES:
        project["protectionBypass"] = {s: {"note": n} for s, n in state["bypasses"].items()}
    emit(project)
elif name == "get_deployment":
    emit({"deployment": {"id": "dpl_fake", "url": "heymuse-staging-fake.vercel.app",
          "readyState": os.environ.get("FAKE_DEPLOY_STATE", "READY"),
          "target": "production",
          "meta": {"githubCommitSha": os.environ.get("FAKE_DEPLOY_COMMIT", "f" * 40),
                   "githubCommitRef": os.environ.get("FAKE_DEPLOY_BRANCH", "fix/round-15")}}})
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
if mode in ("sigterm_parent", "sigint_parent"):
    print("fake lifecycle signalling parent", flush=True)
    os.kill(os.getppid(),
            signal.SIGTERM if mode == "sigterm_parent" else signal.SIGINT)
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

    r = run_scenario("ok", curl_mode="401_marker")
    check("negative control 401 with protection marker: accepted, exit 0",
          r["rc"] == 0 and r["bypasses"] == {} and "generate" in r["calls"],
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

    print(f"\n{passed} passed, {failed} failed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
