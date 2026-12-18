import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch
from urllib.parse import unquote

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import community as app
import matrix

TARGET = "@guest:disco.test"


class Model:
    """Small in-memory model. The separate live test exercises actual server enforcement."""
    mxid = "@steward:disco.test"

    def __init__(self):
        self.states = {}
        self.writes = 0

    def state(self, room):
        return self.states[room]

    def call(self, method, path, data=None):
        if (method, path) == ("GET", "/joined_rooms"):
            return {"joined_rooms": list(self.states)}
        self.writes += 1
        if path == "/createRoom":
            room = f"!r{len(self.states)}:disco.test"
            init = {(e["type"], ""): e["content"] for e in data["initial_state"]}
            init["m.room.create", ""] = data["creation_content"]
            init["m.room.power_levels", ""] = {"users": {self.mxid: 100}} | data["power_level_content_override"]
            self.states[room] = {k: {"sender": self.mxid, "content": v} for k, v in init.items()}
            return {"room_id": room}
        _, _, room, op, *key = unquote(path).split("/")
        if op == "state":
            self.states[room][tuple(key)] = {"content": data}
        elif op == "invite":
            self.states[room]["m.room.member", data["user_id"]] = {"content": {"membership": "invite"}}
        else:
            raise AssertionError(path)


class CommunityTests(unittest.TestCase):
    def setUp(self):
        self.client = Model()
        self.ids = app.rooms(self.client, create=True)

    def test_bootstrap_and_resume(self):
        self.assertEqual(len(self.ids), 6)
        self.assertEqual(self.client.writes, 14)
        self.assertEqual(app.rooms(self.client, True), self.ids)
        self.assertEqual(self.client.writes, 14)
        space = self.client.state(self.ids["space"])
        self.assertNotIn(("m.space.child", self.ids["staff"]), space)
        del space["m.space.child", self.ids["voice"]]
        with self.assertRaises(RuntimeError):
            app.rooms(self.client)
        self.assertEqual(app.rooms(self.client, True), self.ids)
        self.assertEqual(self.client.writes, 15)

    def test_detect_drift_before_invites(self):
        room = self.client.state(self.ids["notice"])
        room["m.room.power_levels", ""]["content"]["events_default"] = 0
        with self.assertRaisesRegex(RuntimeError, "power level"):
            app.rooms(self.client)
        self.assertEqual(self.client.writes, 14)

    def test_no_staff_discovery(self):
        space = self.client.state(self.ids["space"])
        space["m.space.child", self.ids["staff"]] = {"content": {"via": ["disco.test"]}}
        with self.assertRaisesRegex(RuntimeError, "child"):
            app.rooms(self.client)

    def test_invite_specific_rooms_only(self):
        room = self.ids["space"]
        self.assertTrue(app.invite(self.client, room, TARGET))
        self.assertFalse(app.invite(self.client, room, TARGET))
        for label in (*app.PUBLIC_ROOMS, "staff"):
            self.assertNotIn(("m.room.member", TARGET), self.client.state(self.ids[label]))
        self.client.state(room)["m.room.member", TARGET]["content"]["membership"] = "ban"
        with self.assertRaisesRegex(RuntimeError, "banned"):
            app.invite(self.client, room, TARGET)
        with self.assertRaises(ValueError):
            app.invite(self.client, room, "@guest:elsewhere.test")

    def test_token_lifetime_and_no_output_leak(self):
        with patch.object(matrix, "mas", return_value="Created user registration token: FAKE") as log:
            self.assertEqual(matrix.registration_code(), "FAKE")
            log.assert_called_once_with("issue-user-registration-token", "--usage-limit", "1", "--expires-in", "86400")
        result = subprocess.CompletedProcess([], 1, "sensitive details")
        with patch("subprocess.run", return_value=result), self.assertRaises(RuntimeError) as err:
            matrix.mas("issue-compatibility-token", "nobody")
        self.assertNotIn("sensitive", str(err.exception))

    def test_logout_even_after_error(self):
        with patch.object(matrix, "issue", return_value="fake"), patch.object(matrix, "Client") as factory:
            send = factory.return_value.call
            factory.return_value.mxid = TARGET
            send.return_value = {"user_id": TARGET}
            with self.assertRaises(ValueError), matrix.session("guest"):
                raise ValueError
            send.assert_called_with("POST", "/logout", {})

    def test_room_shapes(self):
        for name in app.KINDS:
            spec = app.room_spec(name)
            self.assertIs(json.loads(json.dumps(spec))["creation_content"]["m.federate"], False)
            self.assertNotIn("invite", spec)
            self.assertEqual(spec["visibility"], "private")
            pl = spec["power_level_content_override"]
            self.assertEqual(pl["events_default"], 50 if name in ("space", "notice") else 0)
            self.assertEqual(pl["events"]["m.room.power_levels"], 100)
        self.assertEqual(app.levels("voice")["events"]["m.call.member"], 0)
