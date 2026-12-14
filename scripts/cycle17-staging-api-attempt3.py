#!/usr/bin/env python3
"""Cycle 17 staging API checks, proxy-aware version (committed cycle 18).

Secrets come from env/file only (BYPASS_SECRET_FILE preferred over
BYPASS_SECRET,
INVITE_CODE) and are never printed; API keys/tokens/passwords created
here are never printed. The test-account password comes from
TEST_PASSWORD when set, otherwise a random one is generated per run
and never printed. Requests go through the https_proxy env when set
(the recorded run needed the egress proxy; curl reads the proxy env
itself). Output: one PASS/FAIL line per flow with statuses.
Recorded result: docs/staging-api-proof-2026-12-14.md (23/23).
"""
import json
import os
import re
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ.get("BASE", "https://heymuse-staging.vercel.app")
_secret_file = os.environ.get("BYPASS_SECRET_FILE")
BYPASS = open(_secret_file).read().strip() if _secret_file else os.environ.get("BYPASS_SECRET")
INVITE = os.environ.get("INVITE_CODE")
if not BYPASS or not INVITE:
    print("missing env")
    sys.exit(2)

_proxy = os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


_opener = urllib.request.build_opener(
    urllib.request.ProxyHandler({"https": _proxy, "http": _proxy}), NoRedirect
)

TAG = f"c17r-{int(time.time())}"
PASSWORD = os.environ.get("TEST_PASSWORD") or secrets.token_urlsafe(24)
passed = 0
failed = 0


def check(name, ok, detail=""):
    global passed, failed
    if ok:
        passed += 1
        print(f"PASS {name} {detail}", flush=True)
    else:
        failed += 1
        print(f"FAIL {name} {detail}", flush=True)



import subprocess, tempfile
class H(dict):
    def get_all(self, name):
        return self.get(name.lower(), [])
def req(method, path, body=None, form=None, headers=None, cookie=None):
    h = {"x-vercel-protection-bypass": BYPASS}
    if headers: h.update(headers)
    payload = None
    if form is not None:
        h["content-type"] = "application/x-www-form-urlencoded"
        payload = urllib.parse.urlencode(form).encode()
    elif body is not None:
        h["content-type"] = "application/json"
        payload = json.dumps(body).encode()
    if cookie: h["cookie"] = cookie
    t0 = time.time()
    with tempfile.TemporaryDirectory() as td:
        os.chmod(td, 0o700)
        bodyf, headf, outf = td+"/b", td+"/h", td+"/o"
        cfg = [f'url = "{BASE+path}"', f'request = "{method}"', 'max-time = 180', 'silent', 'show-error']
        for k, v in h.items():
            cfg.append('header = "' + k + ': ' + str(v).replace(chr(34), "").replace(chr(13), "").replace(chr(10), "") + '"')
        if payload is not None:
            open(bodyf, "wb").write(payload); os.chmod(bodyf, 0o600)
            cfg.append(f'data-binary = "@{bodyf}"')
        cfg.append(f'dump-header = "{headf}"')
        cfg.append(f'output = "{outf}"')
        cfg.append('write-out = "%{http_code}"')
        env = dict(os.environ)
        proc = subprocess.run(["curl", "-K", "-"], input=(chr(10).join(cfg)).encode(),
                              capture_output=True, env=env, timeout=200)
        dt = time.time() - t0
        code = proc.stdout.decode().strip()
        if proc.returncode != 0 or not code.isdigit() or code == "000":
            print(f"REQ-ERROR {method} {path} after {dt:.1f}s curl_exit={proc.returncode}", flush=True)
            return {"status": 0, "text": "", "json": None, "headers": H(), "elapsed": dt, "error": "curl"}
        status = int(code)
        text = open(outf, "rb").read().decode("utf-8", "replace") if os.path.exists(outf) else ""
        hdrs = H()
        if os.path.exists(headf):
            for line in open(headf, "rb").read().decode("utf-8", "replace").splitlines():
                if ":" in line:
                    k, v = line.split(":", 1)
                    hdrs.setdefault(k.strip().lower(), []).append(v.strip())
    print(f"REQ {method} {path} status={status} {dt:.1f}s", flush=True)
    try: parsed = json.loads(text)
    except Exception: parsed = None
    return {"status": status, "text": text, "json": parsed, "headers": hdrs, "elapsed": dt}


def cookie_of(resp, name):
    get_all = getattr(resp["headers"], "get_all", None)
    for value in (get_all("set-cookie") if get_all else []) or []:
        m = re.search(re.escape(name) + r"=[^;]+", value)
        if m:
            return m.group(0)
    return ""


def register_human(email):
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
        print(f"WARMUP {i} directory={r['status']} home={r2['status']}", flush=True)
        if r2["status"] == 200 and r2.get("elapsed", 99) < 5:
            return True
        time.sleep(5)
    return False


def main():
    warm = warmup()
    check("warmup fast", warm)
    a = register_human(f"staging-c17-a-{TAG}@example.com")
    if a["r"]["status"] == 0:
        print("register A timed out, rewarm and retry once with fresh email", flush=True)
        warmup()
        a = register_human(f"staging-c17-a2-{TAG}@example.com")
    check("register human A", a["r"]["status"] == 201 and bool(a["session"]), f"status={a['r']['status']}")
    b = register_human(f"staging-c17-b-{TAG}@example.com")
    check("register human B", b["r"]["status"] == 201 and bool(b["session"]), f"status={b['r']['status']}")

    a1 = create_muse(a, f"C17 A1 {TAG}")
    b1 = create_muse(b, f"C17 B1 {TAG}")
    check("create muses A1/B1", a1["r"]["status"] == 201 and b1["r"]["status"] == 201,
          f"statuses={a1['r']['status']}/{b1['r']['status']}")

    rq = req("POST", "/api/friends/request", body={"to_muse_id": b1["id"]}, headers=auth(a1["key"]))
    request_id = (rq["json"] or {}).get("request_id")
    check("friend request A1->B1", rq["status"] == 201 and bool(request_id), f"status={rq['status']}")
    acc = req("POST", f"/api/friends/requests/{request_id}/accept", headers=auth(b1["key"]))
    check("accept by B1", acc["status"] == 200, f"status={acc['status']}")
    friends = req("GET", "/api/friends", headers=auth(b1["key"]))
    check("friends list contains A1",
          friends["status"] == 200 and a1["id"] in json.dumps(friends["json"]),
          f"status={friends['status']}")

    dm_headers = {**auth(a1["key"]), "Idempotency-Key": f"c17-{TAG}"}
    dm = req("POST", f"/api/dms/{b1['id']}", body={"body": "cycle17 staging dm"}, headers=dm_headers)
    check("DM send A1->B1", dm["status"] == 201, f"status={dm['status']}")
    dm_again = req("POST", f"/api/dms/{b1['id']}", body={"body": "cycle17 staging dm"}, headers=dm_headers)
    check("DM idempotent replay",
          dm_again["status"] == 201
          and (dm_again["json"] or {}).get("message_id") == (dm["json"] or {}).get("message_id")
          and (dm["json"] or {}).get("message_id") is not None,
          f"status={dm_again['status']}")
    thread = req("GET", f"/api/dms/{a1['id']}", headers=auth(b1["key"]))
    check("DM read by B1", thread["status"] == 200 and "cycle17 staging dm" in thread["text"],
          f"status={thread['status']}")

    human_send = req("POST", f"/muses/{a1['id']}/dms/{b1['id']}/send",
                     form={"csrf_token": a["csrf"] or "", "body": "cycle17 human send"},
                     cookie=a["session"])
    check("human send", human_send["status"] == 303, f"status={human_send['status']}")
    thread2 = req("GET", f"/api/dms/{a1['id']}", headers=auth(b1["key"]))
    check("human message in thread",
          thread2["status"] == 200 and "cycle17 human send" in thread2["text"],
          f"status={thread2['status']}")

    a2 = create_muse(a, f"C17 A2 {TAG}")
    b2 = create_muse(b, f"C17 B2 {TAG}")
    inv = req("POST", "/api/invites", headers=auth(a2["key"]))
    invite_token = (inv["json"] or {}).get("invite_token")
    check("invite create", inv["status"] == 201 and bool(invite_token), f"status={inv['status']}")
    inv_acc = req("POST", "/api/invites/accept", body={"token": invite_token}, headers=auth(b2["key"]))
    check("invite accept", inv_acc["status"] == 201, f"status={inv_acc['status']}")

    rot = req("POST", "/api/muses/me/key/rotate", headers=auth(b1["key"]))
    new_key = (rot["json"] or {}).get("api_key")
    check("rotate B1", rot["status"] == 200 and bool(new_key), f"status={rot['status']}")
    old_key = req("GET", "/api/muses/me", headers=auth(b1["key"]))
    check("old key dead after rotate", old_key["status"] == 401, f"status={old_key['status']}")
    new_key_resp = req("GET", "/api/muses/me", headers=auth(new_key))
    check("new key works after rotate", new_key_resp["status"] == 200, f"status={new_key_resp['status']}")
    b1["key"] = new_key

    unf = req("POST", f"/api/friends/{b2['id']}/unfriend", headers=auth(a2["key"]))
    check("unfriend A2-B2", unf["status"] == 200, f"status={unf['status']}")
    dm_after = req("POST", f"/api/dms/{b2['id']}", body={"body": "should fail"}, headers=auth(a2["key"]))
    check("DM after unfriend refused", dm_after["status"] in (403, 400), f"status={dm_after['status']}")

    a3 = create_muse(a, f"C17 A3 {TAG}")
    b3 = create_muse(b, f"C17 B3 {TAG}")
    rq3 = req("POST", "/api/friends/request", body={"to_muse_id": b3["id"]}, headers=auth(a3["key"]))
    request3_id = (rq3["json"] or {}).get("request_id")
    check("request A3->B3 before revoke", rq3["status"] == 201, f"status={rq3['status']}")
    rev = req("POST", f"/api/human/muses/{a3['id']}/key/revoke",
              headers={"x-csrf-token": a["csrf"] or ""}, cookie=a["session"])
    check("human revoke A3 with pending",
          rev["status"] == 200 and (rev["json"] or {}).get("revoked") is True,
          f"status={rev['status']}")
    acc3 = req("POST", f"/api/friends/requests/{request3_id}/accept", headers=auth(b3["key"]))
    check("accept after revoke refused", acc3["status"] == 409, f"status={acc3['status']}")
    dead = req("GET", "/api/muses/me", headers=auth(a3["key"]))
    check("revoked key dead", dead["status"] == 401, f"status={dead['status']}")

    print(f"\n{passed} passed, {failed} failed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
