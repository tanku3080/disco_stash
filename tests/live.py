"""Disposable lab only. Exercise actual MAS forms, Synapse and the ingress over TLS."""

from contextlib import ExitStack
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import sys
import time
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import build_opener, HTTPCookieProcessor, HTTPSHandler, ProxyHandler

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from community import OPERATOR, invite, room_spec, rooms
from matrix import BASE, DATA, LabConnection, MatrixError, issue, register, registration_code, session


class Loopback(HTTPSHandler):
    def https_open(self, req):
        if req.host != "account.disco.test":
            raise RuntimeError("Unexpected MAS redirect host")
        return self.do_open(LabConnection, req, context=self._context)


class Form(HTMLParser):
    csrf = None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if a.get("name") == "csrf":
            self.csrf = a["value"]
        if "data-csrf-token" in a:
            self.csrf = a["data-csrf-token"]


def signup(name, code, allowed):
    tls = ssl.create_default_context(cafile=str(DATA / "ca.crt"))
    browser = build_opener(ProxyHandler({}), HTTPCookieProcessor(), Loopback(context=tls))

    def page(url, form=None):
        data = urlencode(form).encode() if form else None
        with browser.open(url, data=data, timeout=20) as res:
            html = Form()
            html.feed(res.read().decode())
            return res.url, html.csrf

    url, csrf = page("https://account.disco.test/register")
    assert csrf, "missing registration form"
    password = secrets.token_urlsafe(30) + "A9!"
    url, csrf = page(url, {"csrf": csrf, "username": name, "password": password,
                           "password_confirm": password, "accept_terms": "on"})
    assert urlsplit(url).path.endswith("/token") and csrf, "expected token step"
    url, csrf = page(url, {"csrf": csrf, "token": code})
    if not allowed:
        assert urlsplit(url).path.endswith("/token") and csrf, "invalid token accepted"
        return
    assert urlsplit(url).path.endswith("/display-name") and csrf, "expected display name"
    url, _ = page(url, {"csrf": csrf, "action": "skip"})
    assert not urlsplit(url).path.startswith("/register"), "registration incomplete"


def denied(client, path, body, *, method="POST", statuses=(403,), base=BASE):
    try:
        client.call(method, path, body, base=base)
    except MatrixError as exc:
        if exc.status in statuses:
            return
        raise
    raise AssertionError("Expected the server to reject this request")


def text(body):
    return {"msgtype": "m.text", "body": body}


def chat_flow(owner, user, other, room):
    base = "/rooms/" + quote(room, safe="")
    send = base + "/send/m.room.message/"
    before = other.call("GET", "/sync?timeout=0")["next_batch"]
    first = user.call("PUT", send + "t1", text("first"))["event_id"]
    assert user.call("PUT", send + "t1", text("first"))["event_id"] == first
    reply = owner.call("PUT", send + "reply", text("reply") | {
        "m.relates_to": {"m.in_reply_to": {"event_id": first}}})["event_id"]
    edit = user.call("PUT", send + "t2", text("* fixed") | {
        "m.relates_to": {"rel_type": "m.replace", "event_id": first},
        "m.new_content": text("fixed")})["event_id"]
    sync = other.call("GET", "/sync?timeout=3000&since=" + quote(before, safe=""))
    events = sync["rooms"]["join"][room]["timeline"]["events"]
    assert sum(e["event_id"] == first for e in events) == 1
    contents = {e["event_id"]: e["content"] for e in events}
    assert contents[reply]["m.relates_to"]["m.in_reply_to"]["event_id"] == first
    assert contents[edit]["m.new_content"]["body"] == "fixed"
    assert contents[edit]["m.relates_to"]["event_id"] == first
    user.call("PUT", base + "/redact/" + quote(first, safe="") + "/r1", {})
    redacted = other.call("GET", base + "/event/" + quote(first, safe=""))
    assert "body" not in redacted["content"] and "redacted_because" in redacted["unsigned"]
    denied(user, send + "unscanned", {"msgtype": "m.image", "body": "test", "url": "mxc://disco.test/no"}, method="PUT")
    denied(user, "/upload", b"test", base="/_matrix/media/v3", statuses=(400, 403))


def check_identity(user, other, expected_rooms):
    first = user.call("GET", "/account/whoami")
    second = other.call("GET", "/account/whoami")
    assert first["user_id"] == second["user_id"] == user.mxid
    assert first.get("device_id") and second.get("device_id")
    assert first["device_id"] != second["device_id"], "expected separate Matrix devices"
    assert user.token != other.token, "expected separate login sessions"
    for client in (user, other):
        assert set(client.call("GET", "/joined_rooms")["joined_rooms"]) == expected_rooms
    print("Identity: same account, distinct devices and sessions, shared room membership passed.", flush=True)


def rtc_flow(owner, user, other, room, join):
    v1 = "/_matrix/client/v1"
    path = "/rtc/livekit/get_token"
    transports = user.call("GET", "/rtc/transports", base=v1)["transports"]
    url = next(t["url"] for t in transports if t["type"] == "m.livekit")
    assert url == "wss://mrtc.disco.test"
    body = {"url": url, "room_id": room, "slot_id": "m.call#room", "member_id": "testdevice"}
    second_body = body | {"member_id": "seconddevice"}
    denied(user, path, body, base=v1)
    denied(other, path, second_body, base=v1)
    join("voice")
    assert room in other.call("GET", "/joined_rooms")["joined_rooms"]
    grant = user.call("POST", path, body, base=v1)
    assert len(grant["jwt"].split(".")) == 3
    if os.environ.get("DISCO_MEDIA_TEST") == "1":
        with ExitStack() as stack:
            viewers = [user]
            for i in range(4):
                name = f"viewer{i}"
                register(name)
                peer = stack.enter_context(session(name))
                invite(owner, room, peer.mxid)
                peer.call("POST", "/join/" + quote(room, safe=""), {})
                viewers.append(peer)
            tickets = [
                peer.call("POST", path, body | {"member_id": f"lab{i}"}, base=v1)["jwt"]
                for i, peer in enumerate([owner, *viewers])
            ]
            # Keep the six-user scenario and add a second connection for the same member.
            tickets.append(other.call("POST", path, second_body, base=v1)["jwt"])
            subprocess.run(["node", "tests/media.mjs"], input=json.dumps(tickets), text=True,
                           timeout=110, check=True)
    user.call("POST", "/rooms/" + quote(room, safe="") + "/leave", {})
    denied(user, path, body, base=v1)
    denied(other, path, second_body, base=v1)
    assert room not in other.call("GET", "/joined_rooms")["joined_rooms"]
    print("MatrixRTC: both devices denied before member joins and after member leaves.", flush=True)


def main():
    if os.environ.get("GITHUB_ACTIONS") != "true":
        raise RuntimeError("Only run on a disposable GitHub Actions runner")
    code = registration_code()
    signup("tester", code, True)
    signup("second", code, False)
    short = issue("user-registration-token", "--usage-limit", "1", "--expires-in", "1")
    time.sleep(2)
    signup("expired", short, False)
    print("MAS: single-use registration, replay and expiration passed.", flush=True)
    with session(OPERATOR) as owner, session("tester") as user, ExitStack() as second_session:
        other = second_session.enter_context(session("tester"))
        ids = rooms(owner)
        check_identity(user, other, set())
        denied(user, "/createRoom", room_spec("chat"))

        def join(kind):
            room = ids[kind]
            assert invite(owner, room, user.mxid)
            assert not invite(owner, room, user.mxid)
            user.call("POST", "/join/" + quote(room, safe=""), {})

        join("space")
        for kind in ("chat", "staff"):
            denied(user, "/join/" + quote(ids[kind], safe=""), {})
        chat = "/rooms/" + quote(ids["chat"], safe="")
        owner.call("PUT", chat + "/send/m.room.message/old", text("before membership"))
        join("notice")
        denied(user, "/rooms/" + quote(ids["notice"], safe="") + "/send/m.room.message/notice",
               text("blocked"), method="PUT")
        join("chat")
        history = user.call("GET", chat + "/messages?dir=b&limit=100")
        assert not any(e["content"].get("body") == "before membership" for e in history["chunk"])
        print("Matrix: scoped invites, private history, room creation and notice restrictions passed.", flush=True)
        check_identity(user, other, {ids[kind] for kind in ("space", "notice", "chat")})
        denied(other, "/rooms/" + quote(ids["notice"], safe="") + "/send/m.room.message/notice2",
               text("blocked"), method="PUT")
        chat_flow(owner, user, other, ids["chat"])
        print("Matrix: two sessions, transaction replay, reply, edit, redaction and media restrictions passed.", flush=True)
        rtc_flow(owner, user, other, ids["voice"], join)
        second_session.close()
        assert user.call("GET", "/account/whoami")["user_id"] == user.mxid
        assert ids["chat"] in user.call("GET", "/joined_rooms")["joined_rooms"]
        user.call("PUT", chat + "/send/m.room.message/remaining", text("still signed in"))
        print("Identity: logging out the second device preserves the first session.", flush=True)


if __name__ == "__main__":
    main()
