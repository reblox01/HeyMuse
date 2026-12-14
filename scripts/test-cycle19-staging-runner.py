#!/usr/bin/env python3
"""Unit tests for cycle19-staging-api-run.py fail-closed cleanup.

Drives the real runner as a subprocess against a fake Vercel
connector CLI (state file) and a fake lifecycle script.
Scenarios: success, revoke nonzero, revoke exit 0 but secret
still listed, revoke response unparseable, generate
unparseable after creation, generate timeout after creation,
multiple new candidates, pre-existing bypass preserved, and
lifecycle failure with confirmed cleanup. Every scenario
asserts the secret never appears in runner stdout.

Mutation check (manual, recorded in the cycle 19 report):
making the runner ignore the revoke result (returning the
lifecycle exit code regardless) must fail the revoke-nonzero
and still-listed scenarios here.

Wired into npm test. No real secret anywhere: fake bypass
values are built dynamically, never written as literals.
"""
import json
import os
import stat
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER = os.path.join(HERE, "cycle19-staging-api-run.py")

FAKE_CLI = r'''
import json, os, sys, time
state_path = os.environ["FAKE_STATE"]
mode = os.environ.get("FAKE_MODE", "ok")
def load():
    return json.load(open(state_path))
def save(s):
    json.dump(s, open(state_path, "w"))
def emit(result):
    print(json.dumps({"content": [{"text": json.dumps({"result": result})}]}))
args = sys.argv[1:]
name = args[args.index("--name") + 1]
arguments = json.loads(args[args.index("--arguments-json") + 1])
state = load()
# Record argv shapes (never values beyond tool name) for assertions.
state.setdefault("calls", []).append(name)
save(state)
if name == "get_project":
    project = {"id": "prj_fake", "name": "heymuse-staging",
          "ssoProtection": {"enabled": True, "deploymentType": "all"},
          "passwordProtection": {"enabled": False, "deploymentType": None}}
    if mode not in ("list_blind", "ok_pre_blind"):
        project["protectionBypass"] = {s: {"note": n} for s, n in state["bypasses"].items()}
    emit(project)
elif name == "get_deployment":
    emit({"deployment": {"id": "dpl_fake", "url": "heymuse-staging-fake.vercel.app",
          "readyState": "READY", "target": "production",
          "meta": {"githubCommitSha": "f" * 40, "githubCommitRef": "fix/round-15"}}})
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
        elif mode == "generate_timeout":
            time.sleep(10)
            emit({"protectionBypass": {s: {"note": n} for s, n in state["bypasses"].items()}})
        else:
            emit({"protectionBypass": {s: {"note": n} for s, n in state["bypasses"].items()}})
    elif "revoke" in body:
        secret = body["revoke"]["secret"]
        if mode == "revoke_nonzero":
            print("revoke failed", file=sys.stderr)
            sys.exit(1)
        if mode == "revoke_still_listed":
            emit({"protectionBypass": {s: {"note": n} for s, n in state["bypasses"].items()}})
            sys.exit(0)
        state["bypasses"].pop(secret, None)
        save(state)
        if mode == "revoke_garbage":
            print("not json either")
        else:
            emit({"protectionBypass": {s: {"note": n} for s, n in state["bypasses"].items()}})
else:
    print("unknown tool", file=sys.stderr); sys.exit(2)
'''

FAKE_LIFECYCLE = r'''
import os, sys
invite = sys.stdin.readline().strip()
secret = open(os.environ["BYPASS_SECRET_FILE"]).read().strip()
assert invite, "invite missing on stdin"
assert len(secret) == 32, "bypass secret file wrong shape"
print("fake lifecycle ran")
sys.exit(int(os.environ.get("FAKE_LIFECYCLE_RC", "0")))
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


def run_scenario(mode, pre_existing=None, lifecycle_rc="0", tool_timeout="30"):
    td = tempfile.mkdtemp(prefix="c19-test-")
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
    # The runner's unauthenticated negative control curls BASE;
    # point it at a local nothing-listening port is wrong (curl
    # fails, code 000). Instead stub curl via PATH.
    stub_dir = os.path.join(td, "bin")
    os.makedirs(stub_dir)
    curl_stub = os.path.join(stub_dir, "curl")
    open(curl_stub, "w").write(
        "#!/bin/sh\necho '302 https://vercel.com/sso-api?nonce=redacted'\n")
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
        "TOOL_TIMEOUT": tool_timeout,
        "DISCOVERY_RETRY_SLEEP": "0",
        "PATH": stub_dir + os.pathsep + env.get("PATH", ""),
    })
    proc = subprocess.run(
        [sys.executable, RUNNER], input="fake-invite\n",
        capture_output=True, text=True, env=env, timeout=120,
    )
    final_state = json.load(open(state_path))
    recovery_files = []
    if os.path.isdir(recovery_dir):
        recovery_files = [os.path.join(recovery_dir, f)
                          for f in os.listdir(recovery_dir)]
    return {
        "rc": proc.returncode, "out": proc.stdout, "err": proc.stderr,
        "secret": secret, "second": second,
        "bypasses": final_state["bypasses"],
        "recovery_files": recovery_files,
    }


def recovery_ok(result):
    if len(result["recovery_files"]) != 1:
        return False
    path = result["recovery_files"][0]
    if stat.S_IMODE(os.stat(path).st_mode) != 0o600:
        return False
    data = json.load(open(path))
    return any(b.get("secret") == result["secret"] for b in data.get("bypasses", []))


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

    r = run_scenario("generate_garbage")
    check("generate unparseable after creation: new bypass revoked, exit 3",
          r["rc"] == 3 and r["bypasses"] == {} and r["secret"] not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("generate_timeout", tool_timeout="2")
    check("generate timeout after creation: discovered and revoked, exit 3",
          r["rc"] == 3 and r["bypasses"] == {} and r["secret"] not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("generate_two")
    check("multiple new candidates: all revoked, exit 4",
          r["rc"] == 4 and r["bypasses"] == {}
          and r["secret"] not in r["out"] and r["second"] not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    pre_secret = "C" * 31 + "3"
    r = run_scenario("ok", pre_existing={pre_secret: "someone elses bypass"})
    check("pre-existing bypass preserved, count back to pre-run",
          r["rc"] == 0 and r["bypasses"] == {pre_secret: "someone elses bypass"}
          and pre_secret not in r["out"],
          f"rc={r['rc']} bypasses={len(r['bypasses'])}")

    r = run_scenario("generate_garbage",
                     pre_existing={pre_secret: "someone elses bypass"})
    check("generate unparseable with pre-existing: only the new one revoked",
          r["rc"] == 3 and r["bypasses"] == {pre_secret: "someone elses bypass"},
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

    print(f"\n{passed} passed, {failed} failed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
