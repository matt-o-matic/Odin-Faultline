#!/usr/bin/env python3
"""Reconcile mutable Keycloak client settings without exposing credentials."""

from __future__ import annotations

import argparse
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


KEYCLOAK_ORIGIN = "http://127.0.0.1:9682/identity"
PUBLIC_ORIGIN = "https://faultline.example.com"
REALM = "faultline"
CLIENT_ID = "faultline-portal"
OFFLINE_SESSION_IDLE_TIMEOUT_SECONDS = 30 * 24 * 60 * 60
ADMIN_USERNAME = "faultline-bootstrap-admin"
PASSWORD_PATH = Path("/etc/faultline/secrets/keycloak_bootstrap_password")
REQUEST_TIMEOUT_SECONDS = 10


def main() -> None:
    arguments = parse_arguments()
    require_root()
    password = read_bootstrap_password()
    try:
        token = request_admin_token(password)
        reconcile_realm(token)
        administrator = find_user(token, arguments.administrator_email)
        grant_offline_access(token, administrator)
        client = find_client(token)
        reconcile_client(client, token)
        verify_configuration(token, administrator)
    except (RuntimeError, ValueError, KeyError, TypeError) as error:
        raise SystemExit(
            "Faultline identity client reconciliation failed."
        ) from error
    finally:
        password = ""
    print("Faultline identity client and refresh access are configured.")


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--administrator-email", required=True)
    return parser.parse_args()


def require_root() -> None:
    if os.geteuid() != 0:
        raise SystemExit("Faultline identity reconciliation requires root.")


def read_bootstrap_password() -> str:
    if PASSWORD_PATH.is_symlink() or not PASSWORD_PATH.is_file():
        raise SystemExit("Faultline identity bootstrap credential is unavailable.")
    password = PASSWORD_PATH.read_text(encoding="utf-8").strip()
    if len(password) < 32:
        raise SystemExit("Faultline identity bootstrap credential is invalid.")
    return password


def request_admin_token(password: str) -> str:
    payload = urllib.parse.urlencode(
        {
            "grant_type": "password",
            "client_id": "admin-cli",
            "username": ADMIN_USERNAME,
            "password": password,
        }
    ).encode("utf-8")
    response = request_json(
        f"{KEYCLOAK_ORIGIN}/realms/master/protocol/openid-connect/token",
        method="POST",
        body=payload,
        content_type="application/x-www-form-urlencoded",
    )
    token = response.get("access_token") if isinstance(response, dict) else None
    if not isinstance(token, str) or not token:
        raise RuntimeError("identity provider returned no access token")
    return token


def find_client(token: str) -> dict[str, Any]:
    query = urllib.parse.urlencode({"clientId": CLIENT_ID})
    response = request_json(
        f"{KEYCLOAK_ORIGIN}/admin/realms/{REALM}/clients?{query}",
        token=token,
    )
    if not isinstance(response, list) or len(response) != 1:
        raise RuntimeError("identity client lookup was not unique")
    client = response[0]
    if not isinstance(client, dict) or not isinstance(client.get("id"), str):
        raise RuntimeError("identity client lookup was malformed")
    return client


def find_user(token: str, username: str) -> dict[str, Any]:
    query = urllib.parse.urlencode({"username": username, "exact": "true"})
    response = request_json(
        f"{KEYCLOAK_ORIGIN}/admin/realms/{REALM}/users?{query}",
        token=token,
    )
    if not isinstance(response, list) or len(response) != 1:
        raise RuntimeError("identity administrator lookup was not unique")
    user = response[0]
    if not isinstance(user, dict) or not isinstance(user.get("id"), str):
        raise RuntimeError("identity administrator lookup was malformed")
    return user


def grant_offline_access(token: str, user: dict[str, Any]) -> None:
    role = request_json(
        f"{KEYCLOAK_ORIGIN}/admin/realms/{REALM}/roles/offline_access",
        token=token,
    )
    if not isinstance(role, dict) or not isinstance(role.get("id"), str):
        raise RuntimeError("identity offline-access role was unavailable")
    request_json(
        f"{KEYCLOAK_ORIGIN}/admin/realms/{REALM}/users/{user['id']}"
        "/role-mappings/realm",
        method="POST",
        body=json.dumps([role], separators=(",", ":")).encode("utf-8"),
        content_type="application/json",
        token=token,
        expect_json=False,
    )


def reconcile_realm(token: str) -> None:
    realm = request_json(
        f"{KEYCLOAK_ORIGIN}/admin/realms/{REALM}",
        token=token,
    )
    if not isinstance(realm, dict):
        raise RuntimeError("identity realm lookup was malformed")
    realm["loginTheme"] = "faultline"
    realm["offlineSessionIdleTimeout"] = OFFLINE_SESSION_IDLE_TIMEOUT_SECONDS
    realm["offlineSessionMaxLifespanEnabled"] = False
    realm["revokeRefreshToken"] = True
    realm["refreshTokenMaxReuse"] = 0
    request_json(
        f"{KEYCLOAK_ORIGIN}/admin/realms/{REALM}",
        method="PUT",
        body=json.dumps(realm, separators=(",", ":")).encode("utf-8"),
        content_type="application/json",
        token=token,
        expect_json=False,
    )


def reconcile_client(client: dict[str, Any], token: str) -> None:
    client["rootUrl"] = PUBLIC_ORIGIN
    client["baseUrl"] = f"{PUBLIC_ORIGIN}/"
    client["adminUrl"] = f"{PUBLIC_ORIGIN}/"
    client["redirectUris"] = [f"{PUBLIC_ORIGIN}/api/auth/oidc/callback"]
    client["webOrigins"] = [PUBLIC_ORIGIN]
    optional_scopes = client.get("optionalClientScopes")
    if not isinstance(optional_scopes, list):
        optional_scopes = []
    client["optionalClientScopes"] = sorted({
        *optional_scopes,
        "offline_access",
    })
    request_json(
        f"{KEYCLOAK_ORIGIN}/admin/realms/{REALM}/clients/{client['id']}",
        method="PUT",
        body=json.dumps(client, separators=(",", ":")).encode("utf-8"),
        content_type="application/json",
        token=token,
        expect_json=False,
    )


def verify_configuration(token: str, administrator: dict[str, Any]) -> None:
    realm = request_json(
        f"{KEYCLOAK_ORIGIN}/admin/realms/{REALM}",
        token=token,
    )
    expected_realm = {
        "loginTheme": "faultline",
        "offlineSessionIdleTimeout": OFFLINE_SESSION_IDLE_TIMEOUT_SECONDS,
        "offlineSessionMaxLifespanEnabled": False,
        "revokeRefreshToken": True,
        "refreshTokenMaxReuse": 0,
    }
    if not isinstance(realm, dict) or any(
        realm.get(field) != value for field, value in expected_realm.items()
    ):
        raise RuntimeError("identity realm refresh policy was not persisted")
    client = find_client(token)
    expected = {
        "rootUrl": PUBLIC_ORIGIN,
        "baseUrl": f"{PUBLIC_ORIGIN}/",
        "adminUrl": f"{PUBLIC_ORIGIN}/",
        "redirectUris": [f"{PUBLIC_ORIGIN}/api/auth/oidc/callback"],
        "webOrigins": [PUBLIC_ORIGIN],
    }
    for field, value in expected.items():
        if client.get(field) != value:
            raise RuntimeError("identity client reconciliation did not persist")
    if "offline_access" not in client.get("optionalClientScopes", []):
        raise RuntimeError("identity client refresh scope was not persisted")
    roles = request_json(
        f"{KEYCLOAK_ORIGIN}/admin/realms/{REALM}/users/{administrator['id']}"
        "/role-mappings/realm/composite",
        token=token,
    )
    if not isinstance(roles, list) or not any(
        isinstance(role, dict) and role.get("name") == "offline_access"
        for role in roles
    ):
        raise RuntimeError("identity administrator refresh access was not persisted")


def request_json(
    url: str,
    *,
    method: str = "GET",
    body: bytes | None = None,
    content_type: str | None = None,
    token: str | None = None,
    expect_json: bool = True,
) -> Any:
    headers = {"Accept": "application/json"}
    if content_type is not None:
        headers["Content-Type"] = content_type
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(
        url,
        data=body,
        headers=headers,
        method=method,
    )
    try:
        with urllib.request.urlopen(
            request,
            timeout=REQUEST_TIMEOUT_SECONDS,
        ) as response:
            payload = response.read()
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as error:
        raise RuntimeError("identity provider request failed") from error
    if not expect_json:
        return None
    try:
        return json.loads(payload)
    except json.JSONDecodeError as error:
        raise RuntimeError("identity provider returned malformed JSON") from error


if __name__ == "__main__":
    main()
