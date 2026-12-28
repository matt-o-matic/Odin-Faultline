#!/usr/bin/env python3
"""Render Faultline production configuration without emitting secret values."""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import shlex
import tempfile
from pathlib import Path


PUBLIC_ORIGIN = "https://faultline.example.com"
IDENTITY_ISSUER = f"{PUBLIC_ORIGIN}/identity/realms/faultline"
CLIENT_ID = "faultline-portal"
EMAIL_OAUTH_REDIRECT_URI = f"{PUBLIC_ORIGIN}/settings?email_oauth=1"
CONFIG_ROOT = Path("/etc/faultline")
SECRET_ROOT = CONFIG_ROOT / "secrets"
MAIL_ENV = SECRET_ROOT / "smtp.env"
RELEASE_PATTERN = re.compile(r"^[a-f0-9]{40}$")
EMAIL_PATTERN = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@"
    r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$"
)


def main() -> None:
    arguments = parse_arguments()
    require_safe_layout(arguments.release_id)
    mail = load_dotenv(MAIL_ENV)
    require_mail(mail)
    group_id = os.stat(CONFIG_ROOT).st_gid

    postgres_password = ensure_secret("postgres_password", 32, group_id)
    session_secret = ensure_secret("session_secret", 48, group_id)
    oidc_client_secret = ensure_secret("oidc_client_secret", 48, group_id)
    pairing_secret = ensure_secret("pairing_display_secret", 48, group_id)
    ensure_secret("email_credential_key", 32, group_id)
    require_secret("email_classifier_api_key", group_id)
    ensure_optional_secret("jev_api_key", group_id)
    ensure_optional_secret("gmail_oauth_client_secret", group_id)
    bootstrap_password = ensure_secret(
        "keycloak_bootstrap_password",
        48,
        group_id,
    )
    del session_secret, pairing_secret, bootstrap_password

    write_private(
        SECRET_ROOT / "database_url",
        f"postgresql://faultline:{postgres_password}@postgres:5432/faultline\n",
        group_id,
    )
    realm = realm_configuration(
        mail,
        arguments.initial_admin_email,
        oidc_client_secret,
    )
    write_private(
        SECRET_ROOT / "keycloak-realm.json",
        json.dumps(realm, indent=2) + "\n",
        group_id,
    )
    previous_runtime = (
        load_dotenv(CONFIG_ROOT / "runtime.env")
        if (CONFIG_ROOT / "runtime.env").is_file()
        else {}
    )
    runtime_lines = [
        f"FAULTLINE_RELEASE_ID={arguments.release_id}",
        f"FAULTLINE_SERVICE_GID={group_id}",
        f"FAULTLINE_PUBLIC_URL={PUBLIC_ORIGIN}",
        f"FAULTLINE_OIDC_ISSUER={IDENTITY_ISSUER}",
        f"FAULTLINE_OIDC_CLIENT_ID={CLIENT_ID}",
        f"FAULTLINE_OIDC_MOBILE_CLIENT_ID={CLIENT_ID}",
        f"FAULTLINE_OIDC_AUDIENCE={CLIENT_ID}",
        f"FAULTLINE_OIDC_REDIRECT_URI={PUBLIC_ORIGIN}/api/auth/oidc/callback",
        "FAULTLINE_OIDC_DEFAULT_ROLE=tenant-admin",
        "FAULTLINE_PORTAL_REFRESH_SECONDS=2592000",
        "FAULTLINE_PUBLIC_PROTOCOL=https",
        "FAULTLINE_EMAIL_CLASSIFIER_RESPONSES_URL=https://api.openai.com/v1/responses",
        "FAULTLINE_EMAIL_CLASSIFIER_MODEL=gpt-5.6-luna",
        "FAULTLINE_EMAIL_CLASSIFIER_REASONING_EFFORT=high",
        f"FAULTLINE_EMAIL_OAUTH_REDIRECT_URI={EMAIL_OAUTH_REDIRECT_URI}",
        "LOG_LEVEL=info",
        "",
    ]
    gmail_client_id = previous_runtime.get("FAULTLINE_GMAIL_OAUTH_CLIENT_ID", "")
    jev_mode = previous_runtime.get("JEV_RECOMMENDATION_MODE", "shadow")
    if jev_mode not in {"off", "shadow", "on"}:
        raise SystemExit("JEV_RECOMMENDATION_MODE must be off, shadow, or on.")
    runtime_lines.insert(-1, f"JEV_RECOMMENDATION_MODE={jev_mode}")
    if gmail_client_id:
        if not re.fullmatch(r"[A-Za-z0-9._-]{20,512}", gmail_client_id):
            raise SystemExit("Faultline Gmail OAuth client ID is invalid.")
        runtime_lines.insert(-1, f"FAULTLINE_GMAIL_OAUTH_CLIENT_ID={gmail_client_id}")
    runtime = "\n".join(runtime_lines)
    write_private(CONFIG_ROOT / "runtime.env", runtime, group_id)


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--release-id", required=True)
    parser.add_argument("--initial-admin-email", required=True)
    arguments = parser.parse_args()
    if not RELEASE_PATTERN.fullmatch(arguments.release_id):
        parser.error("release ID must be a full lowercase Git commit")
    if not EMAIL_PATTERN.fullmatch(arguments.initial_admin_email):
        parser.error("initial administrator email is invalid")
    return arguments


def require_safe_layout(release_id: str) -> None:
    expected = Path("/opt/faultline/releases") / release_id
    if not expected.is_dir() or expected.is_symlink():
        raise SystemExit("Faultline release is missing or unsafe.")
    marker = expected / ".faultline-release"
    if marker.is_symlink() or marker.read_text(encoding="utf-8").strip() != release_id:
        raise SystemExit("Faultline release marker is invalid.")
    if not CONFIG_ROOT.is_dir() or CONFIG_ROOT.is_symlink():
        raise SystemExit("Faultline configuration root is unsafe.")
    if not SECRET_ROOT.is_dir() or SECRET_ROOT.is_symlink():
        raise SystemExit("Faultline secret root is unsafe.")
    if not MAIL_ENV.is_file() or MAIL_ENV.is_symlink():
        raise SystemExit("Production mail configuration is unavailable.")


def load_dotenv(path: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    for line_number, raw_line in enumerate(
        path.read_text(encoding="utf-8").splitlines(),
        start=1,
    ):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        if "=" not in line:
            continue
        key, raw_value = line.split("=", 1)
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            continue
        try:
            values = shlex.split(raw_value, comments=True, posix=True)
        except ValueError as error:
            raise SystemExit(
                f"Mail setting {key} is malformed at line {line_number}."
            ) from error
        result[key] = " ".join(values) if values else ""
    return result


def require_mail(mail: dict[str, str]) -> None:
    required = (
        "SMTP_HOST",
        "SMTP_PORT",
        "SMTP_USER",
        "SMTP_PASS",
        "SMTP_STARTTLS",
        "MAIL_FROM_ADDRESS",
        "MAIL_FROM_NAME",
    )
    missing = [name for name in required if not mail.get(name)]
    if missing:
        raise SystemExit("Production mail configuration is incomplete.")
    try:
        port = int(mail["SMTP_PORT"])
    except ValueError as error:
        raise SystemExit("SMTP port is invalid.") from error
    if port < 1 or port > 65535:
        raise SystemExit("SMTP port is invalid.")
    if mail["SMTP_STARTTLS"].lower() not in ("1", "true", "yes", "on"):
        raise SystemExit("SMTP must use STARTTLS.")
    if not EMAIL_PATTERN.fullmatch(mail["MAIL_FROM_ADDRESS"]):
        raise SystemExit("Mail sender address is invalid.")


def ensure_secret(name: str, byte_count: int, group_id: int) -> str:
    path = SECRET_ROOT / name
    if path.is_symlink():
        raise SystemExit(f"Faultline secret target {name} is unsafe.")
    if path.exists():
        value = path.read_text(encoding="utf-8").strip()
        if len(value) < 32 or not re.fullmatch(r"[a-f0-9]+", value):
            raise SystemExit(f"Faultline secret target {name} is invalid.")
        os.chown(path, 0, group_id)
        os.chmod(path, 0o640)
        return value
    value = secrets.token_hex(byte_count)
    write_private(path, value + "\n", group_id)
    return value


def require_secret(name: str, group_id: int) -> None:
    path = SECRET_ROOT / name
    if path.is_symlink() or not path.is_file():
        raise SystemExit(f"Faultline secret target {name} is unavailable.")
    value = path.read_text(encoding="utf-8").strip()
    if len(value) < 20 or any(character.isspace() for character in value):
        raise SystemExit(f"Faultline secret target {name} is invalid.")
    os.chown(path, 0, group_id)
    os.chmod(path, 0o640)


def ensure_optional_secret(name: str, group_id: int) -> None:
    path = SECRET_ROOT / name
    if path.is_symlink():
        raise SystemExit(f"Faultline secret target {name} is unsafe.")
    if not path.exists():
        write_private(path, "", group_id)
        return
    if not path.is_file():
        raise SystemExit(f"Faultline secret target {name} is unsafe.")
    os.chown(path, 0, group_id)
    os.chmod(path, 0o640)


def write_private(path: Path, value: str, group_id: int) -> None:
    if path.is_symlink():
        raise SystemExit(f"Faultline configuration target {path.name} is unsafe.")
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        dir=path.parent,
        text=True,
    )
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as file:
            file.write(value)
            file.flush()
            os.fsync(file.fileno())
        os.chown(temporary, 0, group_id)
        os.chmod(temporary, 0o640)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def realm_configuration(
    mail: dict[str, str],
    administrator_email: str,
    client_secret: str,
) -> dict[str, object]:
    return {
        "realm": "faultline",
        "enabled": True,
        "sslRequired": "external",
        "registrationAllowed": False,
        "resetPasswordAllowed": True,
        "loginWithEmailAllowed": True,
        "duplicateEmailsAllowed": False,
        "verifyEmail": False,
        "loginTheme": "faultline",
        "offlineSessionIdleTimeout": 2_592_000,
        "offlineSessionMaxLifespanEnabled": False,
        "revokeRefreshToken": True,
        "refreshTokenMaxReuse": 0,
        "smtpServer": {
            "auth": "true",
            "starttls": "true",
            "host": mail["SMTP_HOST"],
            "port": mail["SMTP_PORT"],
            "user": mail["SMTP_USER"],
            "password": mail["SMTP_PASS"],
            "from": mail["MAIL_FROM_ADDRESS"],
            "fromDisplayName": mail["MAIL_FROM_NAME"],
        },
        "clients": [
            {
                "clientId": CLIENT_ID,
                "name": "Faultline portal",
                "enabled": True,
                "clientAuthenticatorType": "client-secret",
                "secret": client_secret,
                "publicClient": False,
                "standardFlowEnabled": True,
                "directAccessGrantsEnabled": False,
                "serviceAccountsEnabled": False,
                "rootUrl": PUBLIC_ORIGIN,
                "baseUrl": f"{PUBLIC_ORIGIN}/",
                "adminUrl": f"{PUBLIC_ORIGIN}/",
                "redirectUris": [
                    f"{PUBLIC_ORIGIN}/api/auth/oidc/callback",
                ],
                "webOrigins": [PUBLIC_ORIGIN],
                "protocol": "openid-connect",
                "optionalClientScopes": ["offline_access"],
                "protocolMappers": [
                    {
                        "name": "Faultline organization",
                        "protocol": "openid-connect",
                        "protocolMapper": "oidc-hardcoded-claim-mapper",
                        "consentRequired": False,
                        "config": {
                            "claim.name": "faultline_organization_id",
                            "claim.value": "initial",
                            "jsonType.label": "String",
                            "id.token.claim": "true",
                            "access.token.claim": "true",
                            "userinfo.token.claim": "true",
                        },
                    }
                ],
            }
        ],
        "users": [
            {
                "username": administrator_email,
                "email": administrator_email,
                "firstName": "Hub",
                "lastName": "Administrator",
                "enabled": True,
                "emailVerified": True,
                "realmRoles": ["offline_access"],
            }
        ],
    }


if __name__ == "__main__":
    main()
