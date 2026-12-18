"""Synapse 1.167.1 module for a single, invite-only Matrix community."""

from collections.abc import Mapping
from html.parser import HTMLParser

from synapse.module_api import NOT_SPAM, errors

DENY = errors.Codes.FORBIDDEN


class _MediaTags(HTMLParser):
    found = False

    def handle_starttag(self, tag, attrs):
        if tag in {"img", "video", "audio", "source", "object", "iframe"}:
            self.found = True


def permitted_message(content):
    """Phase 1 has no scanner. Refuse media, including edited references."""
    if not isinstance(content, Mapping):
        return False
    if content.get("msgtype") not in ("m.text", "m.emote", "m.notice"):
        return False
    if any(k in content for k in ("file", "url", "thumbnail_url", "thumbnail_file")):
        return False
    info = content.get("info", {})
    if not isinstance(info, Mapping) or "thumbnail_url" in info or "thumbnail_file" in info:
        return False
    formatted = content.get("formatted_body", "")
    if not isinstance(formatted, str):
        return False
    parser = _MediaTags()
    try:
        parser.feed(formatted)
        parser.close()
    except (AssertionError, ValueError):
        return False
    return not parser.found


class CommunityPolicy:
    def __init__(self, config, api):
        self.server = api.server_name
        self.operator = f"@{config['operator']}:{self.server}"
        api.register_spam_checker_callbacks(
            user_may_create_room=self.create,
            user_may_join_room=self.join,
            user_may_invite=self.invite,
            user_may_publish_room=self.reject,
            federated_user_may_invite=self.reject,
            user_may_send_3pid_invite=self.reject,
            check_media_file_for_spam=self.reject,
            check_event_for_spam=self.event,
        )

    async def reject(self, *args):
        return DENY

    def local(self, user):
        return user.startswith("@") and user.partition(":")[2] == self.server

    async def create(self, user_id, room_config):
        if (user_id == self.operator
                and room_config.get("visibility", "private") == "private"
                and room_config.get("preset") == "private_chat"
                and room_config.get("creation_content", {}).get("m.federate") is False
                and not room_config.get("invite")
                and not room_config.get("invite_3pid")):
            return NOT_SPAM
        return DENY

    async def join(self, user, room, is_invited):
        # Matrix room IDs are opaque. Synapse bypasses this hook for initial creation.
        return NOT_SPAM if is_invited and self.local(user) else DENY

    async def invite(self, inviter, invitee, room_id):
        # Synapse applies the per-room power threshold (50, or 100 in staff).
        return NOT_SPAM if self.local(inviter) and self.local(invitee) else DENY

    async def event(self, event):
        content = event.content
        required = {
            "m.room.join_rules": ("join_rule", "invite"),
            "m.room.history_visibility": ("history_visibility", "joined"),
            "m.room.guest_access": ("guest_access", "forbidden"),
        }
        if event.type in required:
            key, value = required[event.type]
            return NOT_SPAM if content.get(key) == value else DENY
        if event.type in {"m.room.encryption", "m.room.encrypted", "m.sticker",
                          "m.image", "m.video", "m.audio", "m.file"}:
            return DENY
        if event.type == "m.room.message":
            if not permitted_message(content):
                return DENY
            if "m.new_content" in content:
                edit = content["m.new_content"]
                if not permitted_message(edit) or "m.new_content" in edit:
                    return DENY
        # Leave RTC membership, to-device verification and key exchange alone.
        return NOT_SPAM
