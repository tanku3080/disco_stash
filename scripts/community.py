"""Provision managed Matrix rooms and grant invitations separately from sign-up."""

import argparse
import fcntl
import os
import re
import sys
from urllib.parse import quote

from matrix import DATA, OPERATOR, SERVER, register, registration_code, session

KINDS = {"space": "Disco Stash", "notice": "お知らせ", "chat": "雑談",
         "files": "共有", "voice": "通話", "staff": "運営"}
PUBLIC_ROOMS = ("notice", "chat", "files", "voice")
MARKER = "io.github.disco_stash.room"
NOTICE = "招待制の検証環境。投稿は運営が確認可能。個人情報・機密情報は投稿しないで。添付は現在停止中。"
# The different clients in the test matrix can use legacy or stable RTC event names.
RTC = ("org.matrix.msc3401.call.member", "m.call.member", "org.matrix.msc4143.rtc.member",
       "m.rtc.member", "org.matrix.msc3401.call", "m.call")
GUARDS = {
    "m.room.guest_access": {"guest_access": "forbidden"},
    "m.room.history_visibility": {"history_visibility": "joined"},
    "m.room.join_rules": {"join_rule": "invite"},
}


def levels(kind):
    events = {key: 100 for key in (*GUARDS, MARKER, "m.room.power_levels", "m.room.tombstone",
                                  "m.room.server_acl", "m.room.encryption", "m.space.child",
                                  "m.space.parent", "m.room.canonical_alias")}
    if kind != "space":
        events.update(dict.fromkeys(RTC, 0))
    return {
        "users_default": 0, "state_default": 50,
        "events_default": 50 if kind in {"notice", "space"} else 0,
        "invite": 100 if kind == "staff" else 50,
        "ban": 50, "kick": 50, "redact": 50, "events": events,
    }


def room_spec(kind):
    data = {"m.federate": False}
    if kind == "space":
        data["type"] = "m.space"
    initial = {**GUARDS, MARKER: {"kind": kind}}
    return {
        "name": KINDS[kind], "topic": NOTICE, "preset": "private_chat",
        "visibility": "private", "room_version": "11", "creation_content": data,
        "power_level_content_override": levels(kind),
        "initial_state": [{"type": t, "state_key": "", "content": c} for t, c in initial.items()],
    }


def check_room(kind, state, operator):
    def get(key):
        return state.get((key, ""), {}).get("content", {})

    create = state["m.room.create", ""]
    if (create["sender"] != operator or get("m.room.create").get("m.federate") is not False
            or get("m.room.create").get("type") != ("m.space" if kind == "space" else None)
            or ("m.room.encryption", "") in state):
        raise RuntimeError(f"Unexpected creator, type, federation or encryption in {kind}")
    for key, expected in GUARDS.items():
        if get(key) != expected:
            raise RuntimeError(f"Unexpected {key} in {kind}")
    power = get("m.room.power_levels")
    if power.get("users", {}).get(operator) != 100:
        raise RuntimeError(f"Operator power mismatch in {kind}")
    for key, expected in levels(kind).items():
        if power.get(key) != expected:
            raise RuntimeError(f"Unexpected power level {key} in {kind}")


def rooms(client, create=False):
    """Discover from Matrix state, not local files. Resume interrupted setup safely."""
    found, states = {}, {}
    for room in client.call("GET", "/joined_rooms")["joined_rooms"]:
        state = client.state(room)
        marker = state.get((MARKER, ""))
        if not marker or marker["sender"] != client.mxid:
            continue
        kind = marker["content"]["kind"]
        if kind not in KINDS or kind in found:
            raise RuntimeError("Unknown or duplicate managed room. Inspect the lab before continuing.")
        check_room(kind, state, client.mxid)
        found[kind], states[kind] = room, state

    for kind in KINDS:
        if kind in found:
            continue
        if not create:
            raise RuntimeError("Run bootstrap before sending invitations.")
        room = client.call("POST", "/createRoom", room_spec(kind))["room_id"]
        state = client.state(room)
        check_room(kind, state, client.mxid)
        found[kind], states[kind] = room, state

    # Staff must never appear as a child of the community Space.
    children = {k for (t, k), v in states["space"].items()
                if t == "m.space.child" and v["content"].get("via")}
    if not children <= {found[k] for k in PUBLIC_ROOMS}:
        raise RuntimeError("Unexpected child room. Refusing to invite.")
    for index, kind in enumerate(PUBLIC_ROOMS):
        for source, relation, target, extra in (
            ("space", "m.space.child", kind, {"order": str(index)}),
            (kind, "m.space.parent", "space", {"canonical": True}),
        ):
            relation_key = (relation, found[target])
            expected = {"via": [SERVER], **extra}
            if states[source].get(relation_key, {}).get("content") == expected:
                continue
            if not create:
                raise RuntimeError("Space links need repair. Run bootstrap.")
            url = f"/rooms/{quote(found[source], safe='')}/state/{relation}/{quote(found[target], safe='')}"
            client.call("PUT", url, expected)
    return found


def invite(client, room, target):
    if not re.fullmatch(r"@[a-z0-9._=/-]+:" + re.escape(SERVER), target) or target == client.mxid:
        raise ValueError("Expected another local Matrix ID")
    member = client.state(room).get(("m.room.member", target), {})
    status = member.get("content", {}).get("membership")
    if status == "ban":
        raise RuntimeError("Member is banned")
    if status in {"join", "invite"}:
        return False
    client.call("POST", f"/rooms/{quote(room, safe='')}/invite", {"user_id": target})
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("bootstrap")
    commands.add_parser("code")
    add = commands.add_parser("invite")
    add.add_argument("mxid")
    add.add_argument("rooms", nargs="+", choices=("space", *PUBLIC_ROOMS))
    args = parser.parse_args()
    with (DATA / "provision.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args.command == "bootstrap":
            register(OPERATOR)
        with session(OPERATOR) as client:
            ids = rooms(client, create=args.command == "bootstrap")
            if args.command == "bootstrap":
                print("Space and five private rooms verified.")
            elif args.command == "invite":
                for kind in dict.fromkeys(args.rooms):
                    changed = invite(client, ids[kind], args.mxid)
                    print(kind, "invited" if changed else "already invited or joined")
            elif args.command == "code":
                if os.getenv("CI") or not sys.stdout.isatty():
                    raise RuntimeError("Only issue registration codes in a private terminal")
                print(NOTICE)
                print("1回限り、24時間有効", registration_code())


if __name__ == "__main__":
    main()
