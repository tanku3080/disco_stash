#!/usr/bin/env python3
"""環境変数から各コンポーネントの設定ファイルを生成する。

entrypoint.sh から呼ばれる。生成先:
  /data/synapse/homeserver.yaml   (0600、DBパスワード含む)
  /data/synapse/mas_secret        (0600、MAS共有シークレット)
  /data/synapse/log.config
  /data/mas/config.yaml           (0600、mas-cli generate 済みファイルへマージ)
  /run/disco/Caddyfile
  /run/disco/element-config.json
  /run/disco/supervisord.conf     (非root実行時は user= 行を除去)

シークレットは環境変数で渡すか、entrypoint が /data/secrets.env に自動生成した
値を環境変数として渡す。ここでは値をログに出力しない。
"""

import json
import os
import sys

import yaml

CONFIG_DIR = "/opt/disco/config"
RUN_DIR = "/run/disco"


def env(name, default=""):
    return os.environ.get(name, default)


def require(name):
    value = env(name)
    if not value:
        sys.exit(f"render-config: 環境変数 {name} が未設定です")
    return value


def render(template_name, replacements):
    with open(os.path.join(CONFIG_DIR, template_name), encoding="utf-8") as f:
        text = f.read()
    for key, value in replacements.items():
        text = text.replace(f"__{key}__", value)
    if "__" in text:
        # 未置換プレースホルダが残っていたら気づけるようにする
        leftovers = sorted({tok for tok in text.split() if tok.startswith("__")})
        print(f"render-config: 警告: {template_name} に未置換 {leftovers}", file=sys.stderr)
    return text


def write(path, content, mode=0o600):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    try:
        os.chmod(path, mode)
    except PermissionError:
        # 既存ファイルの所有者が異なる場合（root起動→非root起動の切替等）。
        # 書き込み自体は成功しているので警告のみで続行する。
        print(f"render-config: 警告: {path} の chmod に失敗しました", file=sys.stderr)
    print(f"render-config: wrote {path}")


def deep_merge(base, override):
    """dict は再帰マージ、それ以外（list含む）は override で置換する。"""
    if isinstance(base, dict) and isinstance(override, dict):
        merged = dict(base)
        for key, value in override.items():
            merged[key] = deep_merge(merged.get(key), value)
        return merged
    return override


def media_storage_block():
    if env("MEDIA_S3_ENABLED", "false").lower() != "true":
        return (
            "# MEDIA_S3_ENABLED=false のためメディアは /data 内に保存する。\n"
            "# 本番では U3 へ逃がすこと（15GB disk の逼迫回避）。"
        )
    bucket = require("U3_MEDIA_BUCKET")
    endpoint = require("U3_ENDPOINT")
    region = env("U3_REGION", "auto")
    # 認証情報は boto3 が環境変数 AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY から読む。
    # entrypoint が U3_* から写像するので、ここには書かない。
    return f"""media_storage_providers:
  - module: s3_storage_provider.S3StorageProviderBackend
    store_local: true
    store_remote: true
    store_synchronous: true
    config:
      bucket: "{bucket}"
      endpoint_url: "{endpoint}"
      region_name: "{region}"
      # ローカルはキャッシュとして残る。定期GCは backup.sh とは別に
      # s3_media_upload の実行を検討すること（README 参照）。"""


def email_block():
    if env("SMTP_ENABLED", "false").lower() != "true":
        return ""
    return f"""email:
  from: '"Disco Stash" <{require("SMTP_FROM")}>'
  transport: smtp
  mode: {env("SMTP_MODE", "tls")}
  hostname: "{require("SMTP_HOST")}"
  port: {env("SMTP_PORT", "465")}
  username: "{env("SMTP_USERNAME")}"
  password: "{env("SMTP_PASSWORD")}\""""


def apex_block(server_name, matrix_domain, auth_domain, server_port):
    apex = env("APEX_DOMAIN")
    if not apex or apex == matrix_domain:
        return "# apex ドメイン未設定（server_name = matrix ドメイン想定）"
    return f"""# --- apex 委任: {apex}（server_name を apex にする場合） ---
# このホスト名も Altare アプリへドメイン接続しておくこと。
http://{apex}:{server_port} {{
\thandle /.well-known/matrix/client {{
\t\theader Content-Type application/json
\t\theader Access-Control-Allow-Origin *
\t\trespond `{{"m.homeserver":{{"base_url":"https://{matrix_domain}"}},"org.matrix.msc2965.authentication":{{"issuer":"https://{auth_domain}/","account":"https://{auth_domain}/account/"}}}}` 200
\t}}
\thandle /.well-known/matrix/server {{
\t\theader Content-Type application/json
\t\trespond `{{"m.server":"{matrix_domain}:443"}}` 200
\t}}
\thandle {{
\t\tredir https://{matrix_domain}{{uri}} permanent
\t}}
}}"""


def main():
    server_name = require("SERVER_NAME")
    matrix_domain = require("MATRIX_DOMAIN")
    auth_domain = require("AUTH_DOMAIN")
    server_port = env("SERVER_PORT", "8080")
    call_port = env("CALL_PORT", "8090")
    smtp_on = env("SMTP_ENABLED", "false").lower() == "true"

    common = {
        "SERVER_NAME": server_name,
        "MATRIX_DOMAIN": matrix_domain,
        "AUTH_DOMAIN": auth_domain,
        "SERVER_PORT": server_port,
        "CALL_PORT": call_port,
    }

    # --- Synapse ---
    homeserver = render(
        "homeserver.yaml.tmpl",
        {
            **common,
            "SYNAPSE_DB_PASSWORD": require("SYNAPSE_DB_PASSWORD"),
            "REGISTRATION_SHARED_SECRET": require("REGISTRATION_SHARED_SECRET"),
            "MACAROON_SECRET_KEY": require("MACAROON_SECRET_KEY"),
            "FORM_SECRET": require("FORM_SECRET"),
            "MAX_UPLOAD_SIZE": env("MAX_UPLOAD_SIZE", "50M"),
            "MEDIA_STORAGE_PROVIDERS": media_storage_block(),
        },
    )
    yaml.safe_load(homeserver)  # 壊れた YAML を書く前に落とす
    write("/data/synapse/homeserver.yaml", homeserver)
    write("/data/synapse/mas_secret", require("MAS_SHARED_SECRET") + "\n")
    with open(os.path.join(CONFIG_DIR, "synapse-log.config"), encoding="utf-8") as f:
        write("/data/synapse/log.config", f.read(), mode=0o644)

    # --- MAS: generate 済み config へ上書きをマージ（鍵は保持） ---
    mas_path = "/data/mas/config.yaml"
    if not os.path.exists(mas_path):
        sys.exit(
            "render-config: /data/mas/config.yaml がありません。"
            "entrypoint が mas-cli config generate を先に実行する想定です"
        )
    with open(mas_path, encoding="utf-8") as f:
        mas_base = yaml.safe_load(f) or {}
    mas_override_text = render(
        "mas-config.yaml.tmpl",
        {
            **common,
            "MAS_DB_PASSWORD": require("MAS_DB_PASSWORD"),
            "MAS_SHARED_SECRET": require("MAS_SHARED_SECRET"),
            "PASSWORD_RECOVERY_ENABLED": "true" if smtp_on else "false",
            "EMAIL_BLOCK": email_block(),
        },
    )
    mas_override = yaml.safe_load(mas_override_text) or {}
    mas_merged = deep_merge(mas_base, mas_override)
    if smtp_on:
        # メールが使えるなら登録時メール必須に戻す
        mas_merged.setdefault("account", {})["password_registration_email_required"] = True
    else:
        mas_merged.pop("email", None)
    write(mas_path, yaml.safe_dump(mas_merged, allow_unicode=True, sort_keys=False))

    # --- Caddy ---
    caddyfile = render(
        "Caddyfile.tmpl",
        {
            **common,
            "CADDY_MAX_BODY": env("CADDY_MAX_BODY", "55MB"),
            "APEX_BLOCK": apex_block(server_name, matrix_domain, auth_domain, server_port),
        },
    )
    write(os.path.join(RUN_DIR, "Caddyfile"), caddyfile, mode=0o644)

    # --- Element Web ---
    element_config = render("element-config.json.tmpl", common)
    json.loads(element_config)
    write(os.path.join(RUN_DIR, "element-config.json"), element_config, mode=0o644)

    # --- 通話ページ設定（call/config.js の代わりに Caddy が配信） ---
    call_config = {
        "tokenEndpoint": "/call/token",
        "homeserverUrl": f"https://{matrix_domain}",
        "oidcIssuer": f"https://{auth_domain}",
        "oidcClientId": env("CALL_OIDC_CLIENT_ID"),
        "oidcRedirectUri": f"https://{matrix_domain}/call/",
        "oidcScope": "",
        "skywaySdkUrl": env(
            "SKYWAY_SDK_URL",
            "https://cdn.jsdelivr.net/npm/@skyway-sdk/room/dist/skyway_room-latest.js",
        ),
        "tokenRefreshMarginSec": 300,
        "maxAutoRejoin": 3,
    }
    write(
        os.path.join(RUN_DIR, "call-config.js"),
        "window.__DISCO_CALL_CONFIG__ = "
        + json.dumps(call_config, ensure_ascii=False, indent=2)
        + ";\n",
        mode=0o644,
    )

    # --- supervisord ---
    with open("/opt/disco/supervisord.conf.tmpl", encoding="utf-8") as f:
        supervisord = f.read()
    if os.geteuid() != 0:
        # 非root実行では setuid できないため user= 行を外し、全プロセス同一ユーザーで動かす
        supervisord = "\n".join(
            line for line in supervisord.splitlines()
            if not line.strip().startswith("user=")
        ) + "\n"
        print("render-config: 非root実行のため supervisord の user= を除去しました")
    write(os.path.join(RUN_DIR, "supervisord.conf"), supervisord, mode=0o644)


if __name__ == "__main__":
    main()
