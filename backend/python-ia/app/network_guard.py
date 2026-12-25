"""NetworkGuard (V3, mission §56) : en mode OFFLINE, les connexions vers Internet sont REFUSÉES
techniquement dans les processus Soulbah — pas seulement « déconseillées » dans un prompt.

SOURCE UNIQUE : shared/config/network_guard.py, copiée à l'identique (scripts/sync_shared.py)
dans agent/, agent/guard_site/ et backend/python-ia/app/.

Trois couches :
  1. processus Python de Soulbah (agent, superviseur, workers, python-ia) : crochet d'audit
     `sys.addaudithook` sur socket.getaddrinfo / socket.connect / socket.sendto. Une résolution
     DNS ou une connexion vers un hôte d'Internet lève NetworkGuardError AVANT tout paquet
     émis ; toutes les bibliothèques sont couvertes (httpx, requests, urllib, asyncio…) ;
  2. processus enfants lancés par l'agent (run_command, git, tests d'un projet) : `child_env()`
     injecte `guard_site/` dans PYTHONPATH (sitecustomize installe la même garde dans tout
     Python enfant), `--require guard_site/network_guard_child.cjs` dans NODE_OPTIONS (garde
     équivalente pour Node, npm, npx) et des mandataires HTTP(S) inaccessibles (127.0.0.1:9)
     pour les autres outils (git en https, curl…) ;
  3. plan de contrôle Node : backend/node-api/src/lib/networkGuard.ts (même règle).

Règle (identique partout, cas communs : shared/config/network_guard_cases.json) — hors OFFLINE
rien n'est bloqué ; en OFFLINE une destination est permise si c'est :
  - le bouclage, un nom sans point (service Docker, machine du réseau local) ou un hôte déclaré
    dans network.allow_hosts ;
  - une adresse IP NON publique (réseau local, lien local, bouclage) ;
tout le reste (noms d'Internet, adresses publiques) est refusé et compté (status()).

CC LOT 1 (Trusted Core) : `set_context_offline(True)` impose la même règle qu'OFFLINE au seul contexte
courant (une requête de python-ia quand l'interrupteur « Internet » du Control Center est coupé), quel que soit
le mode du processus ; jamais l'inverse (un contexte ne rouvre rien en OFFLINE). Les threads lancés depuis la
requête par le threadpool héritent de ce contexte (contextvars copiés).

Couche asyncio (CC LOT 1, relecture) : sous Windows, la boucle Proactor (celle d'uvicorn) se connecte par
ConnectEx, SANS événement d'audit socket.connect, et résout les noms dans un exécuteur qui ne copie pas le
contexte. `install()` enveloppe donc aussi les points d'entrée réseau de la boucle (getaddrinfo,
create_connection, sock_connect) : la règle y est appliquée dans la coroutine appelante, avec SON contexte,
avant toute résolution ou connexion ; et run_in_executor copie désormais le contexte vers le thread.

Limites assumées : une application de bureau ouverte par l'utilisateur via l'agent (navigateur,
VS Code) n'hérite pas de ces gardes ; un programme natif qui ignore les mandataires et ouvre ses
propres sockets n'est arrêté que par le pare-feu du système (documenté, facultatif).
"""
from __future__ import annotations

import ipaddress
import os
import sys
import threading
import time
from contextvars import ContextVar, Token
from typing import Any, Mapping

try:  # paquet (python-ia : app.network_guard)
    from . import soulbah_settings as S
except ImportError:  # module de premier niveau (agent, guard_site)
    import soulbah_settings as S  # type: ignore[no-redef]

BLACKHOLE_PROXY = "http://127.0.0.1:9"
GUARD_SITE_ENV = "SOULBAH_GUARD_SITE"
NODE_GUARD_FILE = "network_guard_child.cjs"
_EVENTS = frozenset({"socket.getaddrinfo", "socket.connect", "socket.sendto"})
_RECENT_MAX = 50

_lock = threading.Lock()
_local = threading.local()
_state: dict[str, Any] = {"settings": None, "installed": False, "blocked": 0, "recent": []}
# CC LOT 1 : contexte (requête) tenu hors ligne par le Trusted Core, quel que soit le mode du processus.
_context_offline: ContextVar[bool] = ContextVar("soulbah_network_context_offline", default=False)


def set_context_offline(offline: bool) -> Token:
    """Tient le contexte courant hors ligne (True) ; à défaire avec reset_context(jeton)."""
    return _context_offline.set(bool(offline))


def reset_context(token: Token) -> None:
    _context_offline.reset(token)


def context_offline() -> bool:
    return _context_offline.get()


class NetworkGuardError(PermissionError):
    """Connexion refusée par NetworkGuard (mode OFFLINE)."""


def _ip(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        ip = ipaddress.ip_address(host.split("%", 1)[0])
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        return ip.ipv4_mapped
    return ip


def refusal(settings: Mapping[str, Any] | None, host: Any) -> str | None:
    """Raison du refus d'une connexion vers `host` (None = permise)."""
    if settings is None or S.internet_allowed(settings):
        return None
    if isinstance(host, bytes):
        host = host.decode("ascii", "replace")
    if not isinstance(host, str):
        return None
    h = host.strip().lower().strip("[]")
    if not h:
        return None
    allow = (settings.get("network") or {}).get("allow_hosts", [])
    ip = _ip(h)
    mode = settings.get("mode")
    if ip is not None:
        if not ip.is_global or h in allow or str(ip) in allow:
            return None
        return f"NetworkGuard : connexion vers {h} refusée en mode {mode} (adresse d'Internet)"
    if S.is_local_endpoint(settings, h):
        return None
    return f"NetworkGuard : connexion vers {h} refusée en mode {mode} (hôte d'Internet non déclaré)"


def _record(host: str, event: str) -> None:
    with _lock:
        _state["blocked"] += 1
        recent = _state["recent"]
        recent.append({"host": host[:200], "event": event, "at": time.strftime("%Y-%m-%dT%H:%M:%S")})
        del recent[:-_RECENT_MAX]


def _check(host: Any, event: str) -> None:
    """Applique la règle (OFFLINE du processus, ou contexte hors ligne) à une destination ; lève si refusée."""
    settings = _state["settings"]
    process_offline = settings is not None and settings.get("mode") == "OFFLINE"
    if not process_offline and not _context_offline.get():
        return
    if getattr(_local, "busy", False):
        return
    if not process_offline:
        settings = {**(settings or {}), "mode": "OFFLINE"}
    if isinstance(host, (bytes, bytearray)):
        host = bytes(host).decode("ascii", "replace")  # noms IDNA : déjà en ASCII (punycode)
    reason = refusal(settings, host)
    if reason:
        _local.busy = True
        try:
            _record(str(host), event)
        finally:
            _local.busy = False
        raise NetworkGuardError(reason)


def _hook(event: str, args: tuple) -> None:
    if event not in _EVENTS:
        return
    host: Any = None
    if event == "socket.getaddrinfo":
        host = args[0] if args else None
    elif len(args) >= 2 and isinstance(args[1], tuple) and args[1]:
        host = args[1][0]
    _check(host, event)


def _install_asyncio_guard() -> None:
    """Points d'entrée réseau de la boucle asyncio (Proactor comme Selector), contrôlés dans la coroutine
    appelante ; run_in_executor copie le contexte (résolutions DNS et appels bloquants délégués)."""
    import contextvars
    import functools
    from asyncio import base_events, proactor_events, selector_events

    base = base_events.BaseEventLoop
    if getattr(base, "_soulbah_guarded", False):
        return
    orig_getaddrinfo = base.getaddrinfo
    orig_create_connection = base.create_connection
    orig_run_in_executor = base.run_in_executor

    async def getaddrinfo(self, host, port, *args, **kwargs):  # type: ignore[no-untyped-def]
        _check(host, "asyncio.getaddrinfo")
        return await orig_getaddrinfo(self, host, port, *args, **kwargs)

    async def create_connection(self, protocol_factory, host=None, port=None, *args, **kwargs):  # type: ignore[no-untyped-def]
        if host is not None:
            _check(host, "asyncio.create_connection")
        return await orig_create_connection(self, protocol_factory, host, port, *args, **kwargs)

    def run_in_executor(self, executor, func, *args):  # type: ignore[no-untyped-def]
        ctx = contextvars.copy_context()
        return orig_run_in_executor(self, executor, functools.partial(ctx.run, func), *args)

    base.getaddrinfo = getaddrinfo  # type: ignore[method-assign]
    base.create_connection = create_connection  # type: ignore[method-assign]
    base.run_in_executor = run_in_executor  # type: ignore[method-assign]
    for cls in (proactor_events.BaseProactorEventLoop, selector_events.BaseSelectorEventLoop):
        orig_sock_connect = cls.sock_connect

        def _wrap(orig):  # type: ignore[no-untyped-def]
            async def sock_connect(self, sock, address):  # type: ignore[no-untyped-def]
                if isinstance(address, tuple) and address:
                    _check(address[0], "asyncio.sock_connect")
                return await orig(self, sock, address)
            return sock_connect

        cls.sock_connect = _wrap(orig_sock_connect)  # type: ignore[method-assign]
    base._soulbah_guarded = True  # type: ignore[attr-defined]


def install(settings: Mapping[str, Any]) -> dict[str, Any]:
    """Active (ou reconfigure) la garde du processus. Le crochet d'audit est permanent ; il ne
    bloque qu'en OFFLINE, selon la DERNIÈRE configuration reçue."""
    with _lock:
        _state["settings"] = dict(settings)
        if not _state["installed"]:
            sys.addaudithook(_hook)
            _install_asyncio_guard()
            _state["installed"] = True
    return status()


def status() -> dict[str, Any]:
    s = _state["settings"] or {}
    with _lock:
        return {"installed": _state["installed"], "active": bool(_state["installed"] and s.get("mode") == "OFFLINE"),
                "mode": s.get("mode"), "blocked": _state["blocked"], "recent": list(_state["recent"][-10:])}


def guard_site_dir() -> str:
    """Dossier injecté dans les processus enfants (sitecustomize.py + garde Node)."""
    explicit = os.environ.get(GUARD_SITE_ENV, "").strip()
    if explicit:
        return explicit
    here = os.path.dirname(os.path.abspath(__file__))
    return here if os.path.basename(here) == "guard_site" else os.path.join(here, "guard_site")


def child_env(base: Mapping[str, str] | None = None) -> dict[str, str] | None:
    """Environnement d'un processus enfant : None (hérité tel quel) hors OFFLINE ; en OFFLINE,
    garde Python et Node injectées, mandataires HTTP(S) inaccessibles, mode transmis."""
    settings = _state["settings"]
    if settings is None or settings.get("mode") != "OFFLINE":
        return None
    env = dict(os.environ if base is None else base)
    allow = list((settings.get("network") or {}).get("allow_hosts", []))
    env["SOULBAH_MODE"] = "OFFLINE"
    env["SOULBAH_NETWORK_ALLOW_HOSTS"] = ",".join(allow)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env[k] = BLACKHOLE_PROXY
    no_proxy = ",".join(["localhost", "127.0.0.1", "::1", *allow])
    env["NO_PROXY"] = env["no_proxy"] = no_proxy
    site = guard_site_dir()
    env["PYTHONPATH"] = site + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    node_guard = os.path.join(site, NODE_GUARD_FILE).replace("\\", "/")
    require = f'--require "{node_guard}"'
    if require not in env.get("NODE_OPTIONS", ""):
        env["NODE_OPTIONS"] = (env.get("NODE_OPTIONS", "") + " " + require).strip()
    return env


def _reset_for_tests() -> None:
    with _lock:
        _state["settings"] = None
        _state["blocked"] = 0
        _state["recent"] = []
