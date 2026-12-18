"""Optional storage chat: a private Telegram channel/group that holds media instead of Saved Messages.

Set TBCC_STORAGE_CHAT_ID to its numeric id (-100...). When unset, every Telegram-backed
media row is read from the admin account's Saved Messages.
"""
from __future__ import annotations

import os


def storage_chat_ident() -> str:
    return (os.getenv("TBCC_STORAGE_CHAT_ID") or "").strip()


def bare_chat_ident(source_channel: str | None) -> str:
    """``telegram:{chat_id}#topic:{thread_id}`` → ``{chat_id}``."""
    sc = (source_channel or "").strip()
    if sc.startswith("telegram:"):
        sc = sc[len("telegram:"):]
    hash_idx = sc.find("#")
    if hash_idx != -1:
        sc = sc[:hash_idx]
    return sc.strip()


def is_storage_chat_source(source_channel: str | None) -> bool:
    """True when a media row's source_channel points at the configured storage chat."""
    ident = storage_chat_ident()
    sc = bare_chat_ident(source_channel)
    if not ident or not sc:
        return False
    if sc == ident:
        return True
    try:
        return int(sc) == int(ident)
    except ValueError:
        return sc.lstrip("-") == ident.lstrip("-")
