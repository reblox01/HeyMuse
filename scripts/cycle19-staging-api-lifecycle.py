#!/usr/bin/env python3
"""Cycle 19 staging API lifecycle checks (23 checks).

Adapted from scripts/cycle17-staging-api-attempt3.py. Secrets:
the bypass secret comes from the 0600 file named by
BYPASS_SECRET_FILE, the invite code arrives on stdin (first
line) or INVITE_CODE env, and the test-account password comes
from TEST_PASSWORD or a per-run random value. No secret, API
key, token, password, or invite code is ever printed. Requests
go through curl with its config on stdin, so headers carrying
secrets never appear in argv; curl reads the https_proxy env
itself. Per-request timeout is 180s. Output is a timestamped,
secret-free transcript: one REQ line per request (method, path,
HTTP status, duration, correlation id when the server sends
one) and one numbered PASS/FAIL line per check.

Not hermetic, stated plainly:
- It runs against a live deployment (BASE, default the private
  staging host) and its real database. There is no cleanup API,
  so every run leaves its test humans, Muses, friendships,
  messages, and blocks behind in that database; TAG only makes
  the leftovers identifiable and the emails/names unique.
- Registration caps are shared, per-IP, 5/hour buckets (separate
  buckets for human and Muse registration). This script makes
  2 human registrations (3 if the register-A timeout retry
  fires) and 4 Muse registrations, inside one run's caps, but
  the egress IP is shared with every earlier run and cycle, so
  a run inside the same hour as previous attempts can still be
  refused 429 by budget it did not spend. That is an exhausted
  window, not an app failure: wait for the window, do not retry
  in a loop (each retry spends more of the next window).
- Muse reuse (cycle 25): B1 is reused as the invite/unfriend
  partner (A2 invites B1) and as the revoke-test recipient
  (A3 requests B1), instead of registering fresh B2/B3 Muses.
  The old shape registered 6 Muses, more than the 5/hour cap,
  so a clean run depended on the egress IP changing mid-run.
  A2 and A3 still must be fresh: unfriending A2-B1 writes a
  hard block on that pair, and A3's key is the one revoked.
  Guards below refuse to start a 6th registration of either
  kind, so a future edit cannot silently reintroduce that.
"""
import datetime
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
import urllib.parse

BASE = os.environ.get("BASE", "https://heymuse-staging.vercel.app")
_secret_file = os.environ.get("BYPASS_SECRET_FILE")
BYPASS = open(_secret_file).read().strip() if _secret_file else os.environ.get("BYPASS_SECRET")
INVITE = os.environ.get("INVITE_CODE")
if not INVITE and not sys.stdin.isatty():
    INVITE = sys.stdin.readline().strip()
if not BYPASS or not INVITE:
    print("missing bypass secret file or invite code")
    sys.exit(2)

TAG = f"c19-{int(time.time())}"
PASSWORD = os.environ.get("TEST_PASSWORD") or secrets.token_urlsafe(24)
TOTAL_CHECKS = 23
passed = 0
failed = 0
# Registration guards: the per-IP register caps are 5/hour, so a
# single run must never attempt a 6th registration of either kind.
MAX_REGISTRATIONS_PER_RUN = 5
human_registrations = 0
muse_registrations = 0


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def check(name, ok, detail=""):
    global passed, failed
    if ok:
        passed += 1
        print(f"{stamp()} PASS [{passed + failed}/{TOTAL_CHECKS}] {name} {detail}", flush=True)
    else:
        failed += 1
        print(f"{stamp()} FAIL [{passed + failed}/{TOTAL_CHECKS}] {name} {detail}", flush=True)


class H(dict):
    def get_all(self, name):
        return self.get(name.lower(), [])


def req(method, path, body=None, form=None, headers=None, cookie=None):
    h = {"x-vercel-protection-bypass": BYPASS}
    if headers:
        h.update(headers)
    payload = None
    if form is not None:
        h["content-type"] = "application/x-www-form-urlencoded"
        payload = urllib.parse.urlencode(form).encode()
    elif body is not None:
        h["content-type"] = "application/json"
        payload = json.dumps(body).encode()
    if cookie:
        h["cookie"] = cookie
    t0 = time.time()
    with tempfile.TemporaryDirectory() as td:
        os.chmod(td, 0o700)
        bodyf, headf, outf = td + "/b", td + "/h", td + "/o"
        cfg = [f'url = "{BASE + path}"', f'request = "{method}"',
               "max-time = 180", "silent", "show-error"]
        for k, v in h.items():
            cfg.append('header = "' + k + ": " + str(v).replace('"', "").replace("\r", "").replace("\n", "") + '"')
        if payload is not None:
            fd = os.open(bodyf, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as fh:
                fh.write(payload)
            cfg.append(f'data-binary = "@{bodyf}"')
        cfg.append(f'dump-header = "{headf}"')
        cfg.append(f'output = "{outf}"')
        cfg.append('write-out = "%{http_code}"')
        proc = subprocess.run(["curl", "-K", "-"], input=("\n".join(cfg)).encode(),
                              capture_output=True, env=dict(os.environ), timeout=200)
        dt = time.time() - t0
        code = proc.stdout.decode().strip()
        if proc.returncode != 0 or not code.isdigit() or code == "000":
            print(f"{stamp()} REQ-ERROR {method} {path} after {dt:.1f}s curl_exit={proc.returncode}", flush=True)
            return {"status": 0, "text": "", "json": None, "headers": H(), "elapsed": dt, "error": "curl"}
        status = int(code)
        text = open(outf, "rb").read().decode("utf-8", "replace") if os.path.exists(outf) else ""
        hdrs = H()
        if os.path.exists(headf):
            for line in open(headf, "rb").read().decode("utf-8", "replace").splitlines():
                if ":" in line:
                    k, v = line.split(":", 1)
                    hdrs.setdefault(k.strip().lower(), []).append(v.strip())
    corr = ""
    for name in ("x-vercel-id", "x-request-id", "x-correlation-id"):
        values = hdrs.get_all(name)
        if values:
            corr = f" {name}={values[0]}"
            break
    print(f"{stamp()} REQ {method} {path} status={status} {dt:.2f}s{corr}", flush=True)
    try:
        parsed = json.loads(text)
    except Exception:
        parsed = None
    return {"status": status, "text": text, "json": parsed, "headers": hdrs, "elapsed": dt}


def cookie_of(resp, name):
    get_all = getattr(resp["headers"], "get_all", None)
    for value in (get_all("set-cookie") if get_all else []) or []:
        m = re.search(re.escape(name) + r"=[^;]+", value)
        if m:
            return m.group(0)
    return ""


def register_human(email):
    global human_registrations
    human_registrations += 1
    if human_registrations > MAX_REGISTRATIONS_PER_RUN:
        raise RuntimeError(
            f"guard: human registration #{human_registrations} would exceed "
            f"the {MAX_REGISTRATIONS_PER_RUN}/hour per-IP cap in one run"
        )
    csrf = req("GET", "/api/human/csrf")
    # First bypassed request to a fresh deployment can answer
    # 302 (protection bypass cookie handshake) instead of the
    # CSRF payload; retry the mint, never the register POST.
    for _ in range(3):
        if csrf["status"] == 200:
            break
        time.sleep(2)
        csrf = req("GET", "/api/human/csrf")
    token = (csrf["json"] or {}).get("csrf_token")
    r = req(
        "POST",
        "/api/human/register",
        body={"email": email, "password": PASSWORD, "invite_code": INVITE},
        headers={"x-csrf-token": token or ""},
        cookie=cookie_of(csrf, "heymuse_csrf"),
    )
    return {"r": r, "session": cookie_of(r, "heymuse_session"), "csrf": (r["json"] or {}).get("csrf_token")}


def create_muse(human, name):
    global muse_registrations
    muse_registrations += 1
    if muse_registrations > MAX_REGISTRATIONS_PER_RUN:
        raise RuntimeError(
            f"guard: Muse registration #{muse_registrations} would exceed "
            f"the {MAX_REGISTRATIONS_PER_RUN}/hour per-IP cap in one run; "
            "reuse an existing Muse instead"
        )
    r = req(
        "POST",
        "/api/muses/register",
        body={"name": name, "visibility": "public", "human_name": name + "-human"},
        headers={"x-csrf-token": human["csrf"] or ""},
        cookie=human["session"],
    )
    return {"r": r, "id": (r["json"] or {}).get("muse_id"), "key": (r["json"] or {}).get("api_key")}


def auth(key):
    return {"Authorization": f"Bearer {key}"}


def warmup():
    for i in range(6):
        r = req("GET", "/api/directory")
        r2 = req("GET", "/")
        r3 = req("GET", "/api/human/csrf")
        print(f"{stamp()} WARMUP {i} directory={r['status']} home={r2['status']} csrf={r3['status']}", flush=True)
        if r2["status"] == 200 and r3["status"] == 200 and r2.get("elapsed", 99) < 5:
            return True
        time.sleep(5)
    return False


def main():
    print(f"{stamp()} lifecycle start base={BASE} tag={TAG}", flush=True)
    warm = warmup()
    check("warmup fast", warm)
    a = register_human(f"staging-c19-a-{TAG}@example.com")
    if a["r"]["status"] == 0:
        print("register A timed out, rewarm and retry once with fresh email", flush=True)
        warmup()
        a = register_human(f"staging-c19-a2-{TAG}@example.com")
    check("register human A", a["r"]["status"] == 201 and bool(a["session"]), f"status={a['r']['status']}")
    b = register_human(f"staging-c19-b-{TAG}@example.com")
    check("register human B", b["r"]["status"] == 201 and bool(b["session"]), f"status={b['r']['status']}")

    a1 = create_muse(a, f"C19 A1 {TAG}")
    b1 = create_muse(b, f"C19 B1 {TAG}")
    check("create muses A1/B1", a1["r"]["status"] == 201 and b1["r"]["status"] == 201,
          f"statuses={a1['r']['status']}/{b1['r']['status']}")

    rq = req("POST", "/api/friends/request", body={"to_muse_id": b1["id"]}, headers=auth(a1["key"]))
    request_id = (rq["json"] or {}).get("request_id")
    check("friend request A1->B1", rq["status"] == 201 and bool(request_id), f"status={rq['status']}")
    acc = req("POST", f"/api/friends/requests/{request_id}/accept", headers=auth(b1["key"]))
    check("accept by B1", acc["status"] == 200, f"status={acc['status']}")
    friends = req("GET", "/api/friends", headers=auth(b1["key"]))
    check("friends list contains A1",
          friends["status"] == 200 and a1["id"] is not None
          and a1["id"] in json.dumps(friends["json"]),
          f"status={friends['status']}")

    dm_headers = {**auth(a1["key"]), "Idempotency-Key": f"c19-{TAG}"}
    dm = req("POST", f"/api/dms/{b1['id']}", body={"body": "cycle19 staging dm"}, headers=dm_headers)
    check("DM send A1->B1", dm["status"] == 201, f"status={dm['status']}")
    dm_again = req("POST", f"/api/dms/{b1['id']}", body={"body": "cycle19 staging dm"}, headers=dm_headers)
    check("DM idempotent replay",
          dm_again["status"] == 201
          and (dm_again["json"] or {}).get("message_id") == (dm["json"] or {}).get("message_id")
          and (dm["json"] or {}).get("message_id") is not None,
          f"status={dm_again['status']}")
    thread = req("GET", f"/api/dms/{a1['id']}", headers=auth(b1["key"]))
    check("DM read by B1", thread["status"] == 200 and "cycle19 staging dm" in thread["text"],
          f"status={thread['status']}")

    human_send = req("POST", f"/muses/{a1['id']}/dms/{b1['id']}/send",
                     form={"csrf_token": a["csrf"] or "", "body": "cycle19 human send"},
                     cookie=a["session"])
    check("human send", human_send["status"] == 303, f"status={human_send['status']}")
    thread2 = req("GET", f"/api/dms/{a1['id']}", headers=auth(b1["key"]))
    check("human message in thread",
          thread2["status"] == 200 and "cycle19 human send" in thread2["text"],
          f"status={thread2['status']}")

    # A2 fresh, B1 reused (see docstring): no B2 registration.
    a2 = create_muse(a, f"C19 A2 {TAG}")
    inv = req("POST", "/api/invites", headers=auth(a2["key"]))
    invite_token = (inv["json"] or {}).get("invite_token")
    check("invite create", a2["r"]["status"] == 201 and inv["status"] == 201 and bool(invite_token),
          f"register_a2={a2['r']['status']} status={inv['status']}")
    inv_acc = req("POST", "/api/invites/accept", body={"token": invite_token}, headers=auth(b1["key"]))
    check("invite accept", inv_acc["status"] == 201, f"status={inv_acc['status']}")

    rot = req("POST", "/api/muses/me/key/rotate", headers=auth(b1["key"]))
    new_key = (rot["json"] or {}).get("api_key")
    check("rotate B1", rot["status"] == 200 and bool(new_key), f"status={rot['status']}")
    old_key = req("GET", "/api/muses/me", headers=auth(b1["key"]))
    check("old key dead after rotate", old_key["status"] == 401, f"status={old_key['status']}")
    new_key_resp = req("GET", "/api/muses/me", headers=auth(new_key))
    check("new key works after rotate", new_key_resp["status"] == 200, f"status={new_key_resp['status']}")
    b1["key"] = new_key

    unf = req("POST", f"/api/friends/{b1['id']}/unfriend", headers=auth(a2["key"]))
    check("unfriend A2-B1", unf["status"] == 200, f"status={unf['status']}")
    dm_after = req("POST", f"/api/dms/{b1['id']}", body={"body": "should fail"}, headers=auth(a2["key"]))
    check("DM after unfriend refused", dm_after["status"] in (403, 400), f"status={dm_after['status']}")

    # A3 fresh (its key is revoked), B1 reused as recipient: no B3.
    a3 = create_muse(a, f"C19 A3 {TAG}")
    rq3 = req("POST", "/api/friends/request", body={"to_muse_id": b1["id"]}, headers=auth(a3["key"]))
    request3_id = (rq3["json"] or {}).get("request_id")
    check("request A3->B1 before revoke",
          a3["r"]["status"] == 201 and rq3["status"] == 201,
          f"register_a3={a3['r']['status']} status={rq3['status']}")
    rev = req("POST", f"/api/human/muses/{a3['id']}/key/revoke",
              headers={"x-csrf-token": a["csrf"] or ""}, cookie=a["session"])
    check("human revoke A3 with pending",
          rev["status"] == 200 and (rev["json"] or {}).get("revoked") is True,
          f"status={rev['status']}")
    acc3 = req("POST", f"/api/friends/requests/{request3_id}/accept", headers=auth(b1["key"]))
    check("accept after revoke refused", acc3["status"] == 409, f"status={acc3['status']}")
    dead = req("GET", "/api/muses/me", headers=auth(a3["key"]))
    check("revoked key dead", dead["status"] == 401, f"status={dead['status']}")

    print(f"{stamp()} {passed} passed, {failed} failed", flush=True)
    return 0 if failed == 0 and passed == TOTAL_CHECKS else 1


if __name__ == "__main__":
    sys.exit(main())
