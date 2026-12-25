"""CC LOT 1 — politique du Trusted Core reçue de node-api (x-soulbah-policy) :

  - lecture de l'en-tête : absent → mode du processus seul ; illisible → tout fermé ; IA externes exige Internet ;
  - mode de la requête plafonné (jamais plus ouvert que le mode configuré) ;
  - IA externes coupées → aucun fournisseur cloud au routage (local seul ; aucun local → 503 explicite ;
    fournisseur cloud imposé → 403) ;
  - Internet coupé → NetworkGuard refuse toute destination d'Internet pendant la requête, même en HYBRID ;
  - de bout en bout : l'en-tête posé par le middleware s'applique à /v2/models et s'efface après la requête ;
  - relecture : « modèle local » sur un hôte d'Internet retiré ; registre jamais figé par la politique d'une
    requête ; garde réseau effective sur la boucle Proactor (Windows) et dans run_in_executor ; narration vidéo
    (pool de threads) soumise à la politique de la requête.
"""
from __future__ import annotations

import asyncio
import http.server
import socket
import sys
import threading

import httpx
import pytest

from app import config, network_guard, request_context, soulbah_settings
from app.llm import LLMError
from app.providers import orchestrator

HYBRID = soulbah_settings.resolve({})["settings"]
OPEN = {"internet": True, "external_ai": True}
NO_AI = {"internet": True, "external_ai": False}
CLOSED = {"internet": False, "external_ai": False}


@pytest.fixture()
def env(monkeypatch):
    def _apply(**values: str) -> None:
        for k, v in values.items():
            monkeypatch.setenv(k, v)
        config.settings_resolution.cache_clear()
        orchestrator.set_providers(None)

    yield _apply
    config.settings_resolution.cache_clear()
    orchestrator.set_providers(None)


@pytest.fixture()
def policy():
    tokens = []

    def _set(p):
        tokens.append(request_context.set_policy(p))

    yield _set
    for t in reversed(tokens):
        request_context.reset_policy(t)


def hops(task: str = "automation") -> list[str]:
    return [h.provider.id for h in orchestrator.plan_hops(task, None, False)]


def test_parse_policy_absent_unreadable_and_coupled():
    assert request_context.parse_policy(None) is None
    assert request_context.parse_policy("  ") is None
    assert request_context.parse_policy("pas du json") == CLOSED
    assert request_context.parse_policy("[1, 2]") == CLOSED
    assert request_context.parse_policy('{"internet": true, "external_ai": true}') == OPEN
    assert request_context.parse_policy('{"internet": "true", "external_ai": true}') == CLOSED  # seul true ouvre
    # IA externes sans Internet : impossible, fermée aussi.
    assert request_context.parse_policy('{"internet": false, "external_ai": true}') == CLOSED


@pytest.mark.parametrize("mode,pol,expected", [
    ("HYBRID", None, "HYBRID"),
    ("HYBRID", OPEN, "HYBRID"),
    ("HYBRID", NO_AI, "LOCAL_INTERNET"),
    ("HYBRID", CLOSED, "OFFLINE"),
    ("LOCAL_INTERNET", OPEN, "LOCAL_INTERNET"),  # jamais plus ouvert que le mode configuré
    ("LOCAL_INTERNET", CLOSED, "OFFLINE"),
    ("OFFLINE", OPEN, "OFFLINE"),
])
def test_capped_mode_is_the_most_restrictive(mode, pol, expected):
    assert request_context.capped_mode(mode, pol) == expected


def test_settings_now_follow_request_policy(env, policy):
    env()
    assert config.soulbah_settings_now()["mode"] == "HYBRID"
    policy(NO_AI)
    assert config.soulbah_settings_now()["mode"] == "LOCAL_INTERNET"
    assert not soulbah_settings.cloud_models_allowed(config.soulbah_settings_now())
    policy(CLOSED)
    assert config.soulbah_settings_now()["mode"] == "OFFLINE"
    assert not soulbah_settings.internet_allowed(config.soulbah_settings_now())
    # La configuration du processus n'est jamais modifiée.
    assert config.settings_resolution()["settings"]["mode"] == "HYBRID"


def test_external_ai_closed_removes_cloud_providers(env, policy):
    env(ANTHROPIC_API_KEY="sk-test", LOCAL_LLM_URL="http://127.0.0.1:8091/v1")
    assert hops() == ["local", "anthropic"]
    policy(NO_AI)
    assert hops() == ["local"]
    with pytest.raises(LLMError) as e:
        orchestrator.plan_hops("automation", "anthropic", False)
    assert e.value.status == 403 and e.value.kind == "external_ai_disabled"


def test_external_ai_closed_without_local_model_is_explicit_503(env, policy):
    env(ANTHROPIC_API_KEY="sk-test")
    assert hops() == ["anthropic"]
    policy(CLOSED)
    with pytest.raises(LLMError) as e:
        hops()
    assert e.value.status == 503 and e.value.kind == "external_ai_disabled"
    assert "Control Center" in str(e.value)


def test_internet_closed_blocks_internet_hosts_for_the_request_even_in_hybrid():
    network_guard.install(HYBRID)
    token = network_guard.set_context_offline(True)
    try:
        assert network_guard.context_offline() is True
        with pytest.raises(network_guard.NetworkGuardError):
            socket.getaddrinfo("api.anthropic.com", 443)
        socket.getaddrinfo("127.0.0.1", 9)  # bouclage : permis (modèle local)
    finally:
        network_guard.reset_context(token)
    assert network_guard.context_offline() is False
    # Hors du contexte de la requête : HYBRID, rien n'est bloqué par la garde (aucune résolution ici).
    assert network_guard.refusal(HYBRID, "api.anthropic.com") is None


def test_middleware_applies_header_to_the_request_only(client, env):
    env(ANTHROPIC_API_KEY="sk-test")
    closed = client.get("/v2/models", headers={"x-soulbah-policy": '{"internet": false, "external_ai": false}'}).json()
    assert closed["mode"] == "OFFLINE" and closed["cloud_models_allowed"] is False
    no_ai = client.get("/v2/models", headers={"x-soulbah-policy": '{"internet": true, "external_ai": false}'}).json()
    assert no_ai["mode"] == "LOCAL_INTERNET" and no_ai["cloud_models_allowed"] is False
    garbage = client.get("/v2/models", headers={"x-soulbah-policy": "{"}).json()
    assert garbage["mode"] == "OFFLINE"
    # Sans en-tête (appel direct) : mode du processus ; la politique précédente ne fuit pas.
    plain = client.get("/v2/models").json()
    assert plain["mode"] == "HYBRID" and plain["cloud_models_allowed"] is True
    assert request_context.current_policy() is None and network_guard.context_offline() is False


def test_remote_local_model_is_removed_when_cloud_is_closed(env, policy):
    # « LOCAL_LLM_URL » vers une machine d'Internet : permis en HYBRID, jamais quand la politique ferme le cloud.
    env(LOCAL_LLM_URL="https://remote-gpu.example.com/v1")
    assert hops() == ["local"]
    policy(NO_AI)
    with pytest.raises(LLMError) as e:
        hops()
    assert e.value.status == 503 and e.value.kind == "external_ai_disabled"


def test_provider_registry_is_never_frozen_by_a_request_policy(env):
    env(ANTHROPIC_API_KEY="sk-test", LOCAL_LLM_URL="http://127.0.0.1:8091/v1")
    token = request_context.set_policy(CLOSED)
    try:
        assert hops() == ["local"]  # premier usage du registre SOUS une politique fermée
    finally:
        request_context.reset_policy(token)
    assert hops() == ["local", "anthropic"]  # la requête suivante, ouverte, retrouve le cloud


class _Counter(http.server.BaseHTTPRequestHandler):
    hits = 0

    def do_GET(self):  # noqa: N802
        type(self).hits += 1
        self.send_response(200)
        self.end_headers()

    def log_message(self, *args):
        pass


@pytest.fixture()
def loopback_server():
    _Counter.hits = 0
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Counter)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv.server_address[1]
    srv.shutdown()
    srv.server_close()


@pytest.mark.skipif(sys.platform != "win32", reason="boucle Proactor : Windows seulement")
@pytest.mark.parametrize("host", ["localhost", "127.0.0.1"])  # nom (résolution) et adresse littérale (connexion)
def test_async_http_on_proactor_loop_is_guarded(monkeypatch, loopback_server, host):
    """La boucle Proactor se connecte sans événement d'audit socket.connect : la garde asyncio doit refuser.
    Serveur de bouclage + règle « tout refuser » : la connexion aboutirait sans la garde, sans jamais sortir."""
    network_guard.install(HYBRID)
    url = f"http://{host}:{loopback_server}/"

    async def get(offline: bool) -> int:
        token = network_guard.set_context_offline(offline)
        try:
            async with httpx.AsyncClient(trust_env=False) as c:
                return (await c.get(url)).status_code
        finally:
            network_guard.reset_context(token)

    monkeypatch.setattr(network_guard, "refusal", lambda settings, h: "refusé (test)" if h else None)
    loop = asyncio.ProactorEventLoop()
    try:
        assert isinstance(loop, asyncio.ProactorEventLoop)
        before = network_guard.status()["blocked"]
        # Adresse littérale : anyio regroupe les refus (« All connection attempts failed ») ; le refus est compté.
        with pytest.raises(httpx.ConnectError):
            loop.run_until_complete(get(True))
        assert _Counter.hits == 0
        assert network_guard.status()["blocked"] > before
        assert loop.run_until_complete(get(False)) == 200  # hors contexte hors ligne : la même requête passe
        assert _Counter.hits == 1
    finally:
        loop.close()


def test_run_in_executor_carries_the_request_context():
    network_guard.install(HYBRID)

    async def go() -> bool:
        token = network_guard.set_context_offline(True)
        try:
            return await asyncio.get_running_loop().run_in_executor(None, network_guard.context_offline)
        finally:
            network_guard.reset_context(token)

    assert asyncio.run(go()) is True


def test_video_narration_threads_follow_the_request_policy(env, policy, monkeypatch, tmp_path):
    from app import video

    env(OPENAI_API_KEY="sk-test")
    calls: list[int] = []

    async def no_cloud(*args, **kwargs):
        calls.append(1)
        raise AssertionError("appel de synthèse vocale cloud malgré la politique")

    monkeypatch.setattr(video, "_post_tts", no_cloud)
    policy(NO_AI)
    with pytest.raises(LLMError) as e:
        video._synthesize_all([{"narration": "bonjour"}], str(tmp_path), lambda: False)
    assert e.value.kind == "disabled_by_mode" and not calls

