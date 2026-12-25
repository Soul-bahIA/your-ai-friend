"""Contexte par requête : échéance (x-deadline-ms) et métrage des appels LLM.

Les valeurs sont portées par des ContextVar posées par le middleware de main.py :
elles sont visibles dans la tâche de la requête et copiées dans le threadpool
(endpoints `def`). La liste d'usage est un objet mutable partagé : les appels LLM
faits dans un thread y sont donc bien comptés.
"""
from __future__ import annotations

import json
import time
from contextvars import ContextVar, Token
from typing import Any

DEADLINE_HEADER = "x-deadline-ms"
USAGE_HEADER = "x-llm-usage"
MAX_DEADLINE_MS = 3_600_000  # 1 h : au-delà, on borne

# CC LOT 1 (Trusted Core) : politique effective envoyée par node-api sur CHAQUE appel
# (x-soulbah-policy = {"internet": bool, "external_ai": bool} : mode de node ET interrupteurs maîtres du
# Control Center). python-ia applique la plus restrictive de cette politique et de son propre mode.
# En-tête absent (appel direct, tests) : mode du processus seul. En-tête illisible : tout fermé.
POLICY_HEADER = "x-soulbah-policy"
CLOSED_POLICY: dict[str, bool] = {"internet": False, "external_ai": False}
MODE_ORDER = ("OFFLINE", "LOCAL_INTERNET", "HYBRID")  # du plus fermé au plus ouvert

_deadline: ContextVar[float | None] = ContextVar("soulbah_deadline", default=None)
_usage: ContextVar[list[dict[str, Any]] | None] = ContextVar("soulbah_llm_usage", default=None)
_policy: ContextVar[dict[str, bool] | None] = ContextVar("soulbah_policy", default=None)


def parse_policy(raw: str | None) -> dict[str, bool] | None:
    """None si l'en-tête est absent ; politique fermée s'il est illisible (jamais d'ouverture par erreur).
    Seul `true` (booléen JSON) ouvre ; IA externes exige aussi Internet."""
    if raw is None or raw.strip() == "":
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        return dict(CLOSED_POLICY)
    if not isinstance(data, dict):
        return dict(CLOSED_POLICY)
    internet = data.get("internet") is True
    return {"internet": internet, "external_ai": internet and data.get("external_ai") is True}


def set_policy(policy: dict[str, bool] | None) -> Token:
    return _policy.set(dict(policy) if policy is not None else None)


def reset_policy(token: Token) -> None:
    _policy.reset(token)


def current_policy() -> dict[str, bool] | None:
    return _policy.get()


def mode_cap(policy: dict[str, bool] | None) -> str | None:
    """Mode le plus ouvert permis par la politique (None = pas de limite)."""
    if policy is None:
        return None
    if not policy.get("internet"):
        return "OFFLINE"
    if not policy.get("external_ai"):
        return "LOCAL_INTERNET"
    return "HYBRID"


def capped_mode(mode: str, policy: dict[str, bool] | None) -> str:
    """Le plus fermé du mode configuré et de la politique (jamais plus ouvert que le mode)."""
    cap = mode_cap(policy)
    if cap is None or mode not in MODE_ORDER:
        return mode
    return MODE_ORDER[min(MODE_ORDER.index(mode), MODE_ORDER.index(cap))]


def external_ai_allowed_now() -> bool:
    """IA externes permises pour la requête courante (politique absente : décidé par le mode seul)."""
    policy = _policy.get()
    return policy is None or policy.get("external_ai") is True


def parse_deadline_ms(raw: str | None) -> int | None:
    """Valeur de l'en-tête x-deadline-ms = budget RESTANT en millisecondes (relatif,
    insensible au décalage d'horloge entre node et python). None si absent ;
    ValueError si invalide (non entier ou <= 0) ; borné à MAX_DEADLINE_MS."""
    if raw is None or raw.strip() == "":
        return None
    value = int(raw.strip())  # ValueError si non entier
    if value <= 0:
        raise ValueError("x-deadline-ms doit être > 0")
    return min(value, MAX_DEADLINE_MS)


def begin_request(deadline_ms: int | None) -> tuple[Token, Token]:
    deadline = time.monotonic() + deadline_ms / 1000.0 if deadline_ms else None
    return _deadline.set(deadline), _usage.set([])


def end_request(tokens: tuple[Token, Token]) -> None:
    _deadline.reset(tokens[0])
    _usage.reset(tokens[1])


def set_deadline_in(seconds: float | None) -> Token:
    """Pose une échéance relative (tests, appels internes)."""
    return _deadline.set(time.monotonic() + seconds if seconds is not None else None)


def reset_deadline(token: Token) -> None:
    _deadline.reset(token)


def remaining_s() -> float | None:
    """Secondes restantes avant l'échéance de la requête (None = pas d'échéance)."""
    deadline = _deadline.get()
    if deadline is None:
        return None
    return deadline - time.monotonic()


def deadline_exceeded() -> bool:
    rem = remaining_s()
    return rem is not None and rem <= 0


def record_usage(entry: dict[str, Any]) -> None:
    usage = _usage.get()
    if usage is not None:
        usage.append(entry)


def usage_summary() -> dict[str, Any] | None:
    """Agrégat des appels LLM de la requête courante (None si aucun)."""
    usage = _usage.get()
    if not usage:
        return None
    # cost_usd : somme des coûts connus (LOT 5) ; None si aucun appel n'a de tarif connu.
    costs = [float(u["cost_usd"]) for u in usage if u.get("cost_usd") is not None]
    return {
        "calls": len(usage),
        "input_tokens": sum(int(u.get("input_tokens") or 0) for u in usage),
        "output_tokens": sum(int(u.get("output_tokens") or 0) for u in usage),
        "cost_usd": round(sum(costs), 8) if costs else None,
        "models": sorted({f"{u.get('provider')}:{u.get('model')}" for u in usage}),
    }
