#!/usr/bin/env python3
"""Unit tests for scripts/verify-zero-bypass.py (C20-1).

Drives the real procedure as a subprocess against a fake
Vercel connector CLI (state file) and a fake curl for the
negative control. Scenarios: already zero (reveal temp,
revoke to 0, final verify exactly 1 then 0), one standing
entry revoked before the temporary, standing revoke
unconfirmed (exit 10, recovery 0600, no final verify),
generate map missing (exit 10, recovery), ssoProtection
deploymentType not all and generic deployment-protection
negative control (both refuse before generate). Every
scenario asserts secrets never appear in stdout and the
numbered log sequence is gap-free from 001.

Wired into npm test. Fake bypass values are built
dynamically, never written as literals.
"""
import json
import os
import re
import stat
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "verify-zero-bypass.py")

FAKE_CLI = r'''
import json, os, sys
state_path = os.environ["FAKE_STATE"]
mode = os.environ.get("FAKE_MODE", "ok")
def load():
    return json.load(open(state_path))
def save(s):
    json.dump(s, open(state_path, "w"))
def emit(result):
    print(json.dumps({"content": [{"text": json.dumps({"result": result})}]}))
def bypass_map(state):
    return {"protectionBypass": {
        s: {"note": n, "isEnvVar": n.startswith("standing")}
        for s, n in state["bypasses"].items()}}
args = sys.argv[1:]
name = args[args.index("--name") + 1]
arguments = json.loads(args[args.index("--arguments-json") + 1])
state = load()
call = name
if name == "update_project_protection_bypass":
    body = arguments["requestBody"]
    call = "generate" if "generate" in body else "revoke"
state.setdefault("calls", []).append(call)
save(state)
if name == "get_project":
    sso_type = os.environ.get("FAKE_SSO_TYPE", "all")
    emit({"id": "prj_fake", "name": "heymuse-staging",
          "ssoProtection": {"enabled": True, "deploymentType": sso_type},
          "passwordProtection": {"enabled": False, "deploymentType": None}})
elif name == "update_project_protection_bypass":
    body = arguments["requestBody"]
    if "generate" in body:
        note = body["generate"].get("note")
        secret = state["next_secrets"].pop(0)
        state["bypasses"][secret] = note
        save(state)
        if mode == "generate_map_missing":
            emit({"success": True})
        else:
            emit(bypass_map(state))
    elif "revoke" in body:
        secret = body["revoke"]["secret"]
        note = state["bypasses"].get(secret, "")
        if mode == "standing_revoke_fail" and str(note).startswith("standing"):
            emit({"success": True})
            sys.exit(0)
        state["bypasses"].pop(secret, None)
        save(state)
        emit(bypass_map(state))
else:
    print("unknown tool", file=sys.stderr); sys.exit(2)
'''

FAKE_CURL = r'''
import os, sys
mode = os.environ.get("FAKE_CURL_MODE", "vercel302")
args = sys.argv[1:]
headers_path = args[args.index("-D") + 1] if "-D" in args else None
body_path = args[args.index("-o") + 1] if "-o" in args else None
responses = {
    "vercel302": ("302", "https://vercel.com/sso-api?nonce=redacted",
                  "HTTP/2 302\r\nserver: Vercel\r\n"
                  "location: https://vercel.com/sso-api?nonce=redacted\r\n"
                  "set-cookie: _vercel_sso_nonce=fake; Path=/\r\n\r\n", ""),
    "401_generic": ("401", "",
                    "HTTP/2 401\r\nserver: Vercel\r\n\r\n",
                    "Vercel Deployment Protection"),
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


def gap_free(out):
    seqs = [int(m) for m in re.findall(r"\[(\d{3})\]", out)]
    return seqs == list(range(1, len(seqs) + 1)) and len(seqs) > 0


def run_scenario(mode="ok", standing=None, curl_mode="vercel302",
                 extra_env=None):
    td = tempfile.mkdtemp(prefix="c21-zero-test-")
    temp1 = "D" * 31 + "4"
    temp2 = "E" * 31 + "5"
    state = {"bypasses": dict(standing or {}),
             "next_secrets": [temp1, temp2]}
    state_path = os.path.join(td, "state.json")
    json.dump(state, open(state_path, "w"))
    fake_cli = os.path.join(td, "fake-vercel")
    open(fake_cli, "w").write("#!/usr/bin/env python3\n" + FAKE_CLI)
    os.chmod(fake_cli, 0o755)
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
        "RECOVERY_DIR": recovery_dir,
        "FAKE_STATE": state_path,
        "FAKE_MODE": mode,
        "FAKE_CURL_MODE": curl_mode,
        "TOOL_TIMEOUT": "30",
        "PATH": stub_dir + os.pathsep + env.get("PATH", ""),
    })
    if extra_env:
        env.update(extra_env)
    proc = subprocess.run(
        [sys.executable, SCRIPT], capture_output=True, text=True,
        env=env, timeout=120,
    )
    final_state = json.load(open(state_path))
    recovery_files = []
    if os.path.isdir(recovery_dir):
        recovery_files = [os.path.join(recovery_dir, f)
                          for f in os.listdir(recovery_dir)]
    return {
        "rc": proc.returncode, "out": proc.stdout, "err": proc.stderr,
        "temp1": temp1, "temp2": temp2,
        "bypasses": final_state["bypasses"],
        "calls": final_state.get("calls", []),
        "recovery_files": recovery_files,
    }


def recovery_has(result, secret):
    if len(result["recovery_files"]) != 1:
        return False
    path = result["recovery_files"][0]
    if stat.S_IMODE(os.stat(path).st_mode) != 0o600:
        return False
    data = json.load(open(path))
    return any(b.get("secret") == secret for b in data.get("bypasses", []))


def main():
    r = run_scenario()
    check("already zero: reveal 1, revoke 0, final exactly 1 then 0, exit 0",
          r["rc"] == 0 and r["bypasses"] == {}
          and "ZERO BYPASS ENTRIES CONFIRMED" in r["out"]
          and r["calls"].count("generate") == 2
          and r["calls"].count("revoke") == 2
          and not r["recovery_files"]
          and r["temp1"] not in r["out"] and r["temp2"] not in r["out"]
          and gap_free(r["out"]),
          f"rc={r['rc']} calls={r['calls']}")

    standing_secret = "F" * 31 + "6"
    r = run_scenario(standing={standing_secret: "standing cycle17 fake"})
    check("standing entry: revoked before temp, final verify 1 then 0, exit 0",
          r["rc"] == 0 and r["bypasses"] == {}
          and "ZERO BYPASS ENTRIES CONFIRMED" in r["out"]
          and r["calls"].count("generate") == 2
          and r["calls"].count("revoke") == 3
          and standing_secret not in r["out"]
          and r["temp1"] not in r["out"] and r["temp2"] not in r["out"]
          and gap_free(r["out"]),
          f"rc={r['rc']} calls={r['calls']} bypasses={len(r['bypasses'])}")

    r = run_scenario(mode="standing_revoke_fail",
                     standing={standing_secret: "standing cycle17 fake"})
    check("standing revoke unconfirmed: exit 10, recovery 0600, temp still revoked, no final verify",
          r["rc"] == 10 and recovery_has(r, standing_secret)
          and r["bypasses"] == {standing_secret: "standing cycle17 fake"}
          and r["calls"].count("generate") == 1
          and standing_secret not in r["out"]
          and r["temp1"] not in r["out"]
          and gap_free(r["out"]),
          f"rc={r['rc']} calls={r['calls']} bypasses={len(r['bypasses'])}")

    r = run_scenario(mode="generate_map_missing")
    check("generate map missing: exit 10, recovery preserved, secret not printed",
          r["rc"] == 10 and len(r["recovery_files"]) == 1
          and r["temp1"] not in r["out"] and gap_free(r["out"]),
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario(extra_env={"FAKE_SSO_TYPE": "preview"})
    check("ssoProtection deploymentType preview: exit 6, generate never called",
          r["rc"] == 6 and "generate" not in r["calls"]
          and r["bypasses"] == {} and gap_free(r["out"]),
          f"rc={r['rc']} calls={r['calls']}")

    r = run_scenario(curl_mode="401_generic")
    check("generic deployment-protection negative control: exit 6, generate never called",
          r["rc"] == 6 and "generate" not in r["calls"]
          and r["bypasses"] == {} and gap_free(r["out"]),
          f"rc={r['rc']} calls={r['calls']}")

    print(f"\n{passed} passed, {failed} failed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
