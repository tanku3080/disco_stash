import asyncio
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

# Keep the same callback surface without installing a second homeserver here.
api = SimpleNamespace(NOT_SPAM="NOT_SPAM", errors=SimpleNamespace(Codes=SimpleNamespace(FORBIDDEN="M_FORBIDDEN")))
with patch.dict(sys.modules, {"synapse": SimpleNamespace(), "synapse.module_api": api}):
    from deploy.disco_policy import CommunityPolicy, NOT_SPAM, DENY

OWNER = "@steward:disco.test"
MEMBER = "@member:disco.test"


class PolicyTests(unittest.TestCase):
    def setUp(self):
        self.callbacks = {}
        CommunityPolicy({"operator": "steward"}, SimpleNamespace(
            server_name="disco.test", register_spam_checker_callbacks=self.callbacks.update))

    def call(self, name, *args):
        return asyncio.run(self.callbacks[name](*args))

    def event(self, kind, content):
        return self.call("check_event_for_spam", SimpleNamespace(type=kind, content=content))

    def test_room_creation(self):
        private = {"preset": "private_chat", "creation_content": {"m.federate": False}}
        self.assertEqual(self.call("user_may_create_room", OWNER, private), NOT_SPAM)
        self.assertEqual(self.call("user_may_create_room", MEMBER, private), DENY)
        for change in ({"visibility": "public"}, {"creation_content": {}},
                       {"invite": [MEMBER]}, {"preset": "public_chat"}):
            self.assertEqual(self.call("user_may_create_room", OWNER, private | change), DENY)

    def test_local_invitation_required(self):
        other = "@member:other.test"
        self.assertEqual(self.call("user_may_invite", OWNER, MEMBER, "!room"), NOT_SPAM)
        for sender, target in [(other, MEMBER), (OWNER, other)]:
            self.assertEqual(self.call("user_may_invite", sender, target, "!room"), DENY)
        for who, invited, result in ((MEMBER, True, NOT_SPAM), (MEMBER, False, DENY),
                                     (other, True, DENY)):
            self.assertEqual(self.call("user_may_join_room", who, "!room", invited), result)
        for name in ("user_may_publish_room", "federated_user_may_invite", "user_may_send_3pid_invite"):
            self.assertEqual(self.call(name, OWNER, "!room"), DENY)

    def test_state_and_call_events(self):
        for kind, key, ok, bad in (("join_rules", "join_rule", "invite", "public"),
                                   ("guest_access", "guest_access", "forbidden", "can_join"),
                                   ("history_visibility", "history_visibility", "joined", "shared")):
            self.assertEqual(self.event(f"m.room.{kind}", {key: ok}), NOT_SPAM)
            self.assertEqual(self.event(f"m.room.{kind}", {key: bad}), DENY)
        for kind in ("m.room.encryption", "m.room.encrypted", "m.sticker"):
            self.assertEqual(self.event(kind, {}), DENY)
        for kind in ("m.call.member", "org.matrix.msc3401.call.member", "m.reaction", "m.room.redaction"):
            self.assertEqual(self.event(kind, {}), NOT_SPAM)

    def test_attachment_free_stage(self):
        self.assertEqual(self.call("check_media_file_for_spam", None, None), DENY)
        msg = {"msgtype": "m.text", "body": "hi", "formatted_body": "<b>hi</b>"}
        self.assertEqual(self.event("m.room.message", msg | {"m.new_content": msg}), NOT_SPAM)
        for patch_content in ({"msgtype": "m.file"}, {"msgtype": "m.image"}, {"file": {}},
                              {"url": "mxc://disco.test/x"}, {"info": {"thumbnail_url": "x"}},
                              {"formatted_body": "<IMG SRC='x'>"}, {"info": None}):
            bad = msg | patch_content
            self.assertEqual(self.event("m.room.message", bad), DENY)
            self.assertEqual(self.event("m.room.message", msg | {"m.new_content": bad}), DENY)
