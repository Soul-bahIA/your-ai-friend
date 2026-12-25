"""CC LOT 1 — ordres du Trusted Core appliqués par le superviseur du runtime V2.

Preuve de sortie (côté exécutant) avec de VRAIS processus et un faux plan de contrôle qui suit les mêmes
règles que node-api (aucun bail pendant STOP, keepalive « stop », tâches BLOCKED puis READY à la levée) :
  - STOP SOULBAH pendant une mission : l'arbre du worker est tué en moins de 10 s, aucun bail n'est demandé
    tant que le STOP dure, la mission reprend à la levée ;
  - état illisible (réseau, 503) : le dernier état connu reste appliqué (un STOP n'est jamais levé par une panne) ;
  - serveur sans Trusted Core (404) : repli sur le keepalive, les baux continuent, nouvel essai périodique (un
    serveur mis à jour est repris ; un STOP déjà connu reste appliqué) ;
  - réponse incomplète (champ absent ou mal typé) : illisible, jamais une levée de STOP ;
  - aucune reprise locale d'un worker mort pendant un STOP ;
  - SAFE MODE / contrôle de l'ordinateur coupé : keepalive immédiat (le serveur désigne les tâches à arrêter).
"""
from __future__ import annotations

import sys
import time
from types import SimpleNamespace

import pytest

from runtime import supervisor as sup_mod
from runtime.journal import Journal
from runtime.rtclient import RuntimeClient

from fake_control_plane import FakeControlPlane

windows_only = pytest.mark.skipif(sys.platform != "win32", reason="Job Objects : Windows uniquement")


@pytest.fixture
def rt_env(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    ws.mkdir()
    rt = tmp_path / "runtime"
    plane = FakeControlPlane(lease_seconds=30).start()
    env = {
        "SOULBAH_API_URL": plane.url,
        "SOULBAH_AGENT_KEY": "sbk_" + "c" * 64,
        "SOULBAH_ALLOWED_DIRS": str(ws),
        "SOULBAH_PERMISSION_MODE": "auto",
        "SOULBAH_APPROVAL_MODE": "console",
        "SOULBAH_RUNTIME_DIR": str(rt),
        "SOULBAH_POLL_INTERVAL": "0.5",
        "SOULBAH_NO_DOTENV": "1",
        "PYTHONUTF8": "1",
    }
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    monkeypatch.delenv("SOULBAH_RUNTIME_LEGACY", raising=False)
    yield SimpleNamespace(plane=plane, ws=ws, rt=rt)
    plane.stop()


def make_supervisor(max_slots: int = 1) -> sup_mod.Supervisor:
    from config import load_config

    cfg = load_config()
    journal = Journal()
    # Intervalles de production : lecture des ordres toutes les 2 s, tick de 1 s.
    s = sup_mod.Supervisor(cfg, RuntimeClient(cfg, journal), journal, max_slots, tick_s=1.0)
    assert s.handshake() == "ok"
    s.reconcile()
    return s


def drive(s: sup_mod.Supervisor, until, timeout: float = 60.0, tick_s: float = 1.0) -> bool:
    """Boucle du superviseur au rythme de production (tick de 1 s)."""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        s.tick()
        if until():
            return True
        time.sleep(tick_s)
    return False


@windows_only
def test_stop_during_mission_kills_worker_under_10s_and_no_new_lease(rt_env):
    plane = rt_env.plane
    long_task = plane.add_task([{"type": "wait", "seconds": 120}])
    queued = plane.add_task([{"type": "wait", "seconds": 0.1}])
    s = make_supervisor(max_slots=1)
    try:
        assert drive(s, lambda: plane.posted(long_task, 0, "attempted") >= 1), "la mission n'a jamais démarré"
        w = s.workers[long_task]
        assert w.proc.poll() is None

        plane.set_emergency_stop(True, "preuve CC LOT 1")
        t0 = time.monotonic()
        assert drive(s, lambda: w.proc.poll() is not None and long_task not in s.workers, timeout=15.0), \
            "worker toujours vivant après STOP"
        elapsed = time.monotonic() - t0
        assert elapsed < 10.0, f"worker arrêté en {elapsed:.1f} s (> 10 s)"
        assert s.emergency_stop is True
        assert s.journal.get_held(long_task) is None  # tâche oubliée : le serveur l'a passée BLOCKED

        # STOP actif : aucun bail demandé (et le serveur n'en donnerait pas), aucune tâche lancée.
        leases_before = sum(plane.leases.values())
        drive(s, lambda: False, timeout=4.0)
        assert plane.lease_calls_during_stop == 0
        assert sum(plane.leases.values()) == leases_before
        assert plane.leases[queued] == 0 and not s.workers

        # Levée : la mission reprend (nouveau bail).
        plane.set_emergency_stop(False)
        assert drive(s, lambda: plane.status(queued) == "COMPLETED" or plane.leases[long_task] == 2, timeout=30.0), \
            "aucune reprise après la levée du STOP"
        assert s.emergency_stop is False
    finally:
        s.request_stop()
        s.shutdown()
        s.journal.close()
    print(f"\nSTOP → worker arrêté en {elapsed:.2f} s")


def test_unreadable_control_keeps_last_known_stop(rt_env):
    plane = rt_env.plane
    s = make_supervisor()
    try:
        plane.set_emergency_stop(True, "panne simulée ensuite")
        s.poll_control()
        assert s.emergency_stop is True
        # Le serveur lève le STOP mais l'état devient illisible : le STOP reste appliqué.
        plane.set_emergency_stop(False)
        plane.control_status = 503
        s.poll_control()
        assert s.emergency_stop is True and s.lease() == 0
        plane.control_status = 200
        s.poll_control()
        assert s.emergency_stop is False
    finally:
        s.shutdown()
        s.journal.close()


def test_server_without_trusted_core_falls_back_to_keepalive(rt_env):
    plane = rt_env.plane
    plane.control_status = 404
    tid = plane.add_task([{"type": "wait", "seconds": 0.1}])
    s = make_supervisor()
    try:
        s.poll_control()
        assert s.control_supported is False
        reads = plane.control_reads
        s.next_control = 0.0
        s._maybe_poll_control()
        reads_after = plane.control_reads
        s._maybe_poll_control()
        assert plane.control_reads == reads_after == reads + 1  # interrogé à nouveau, puis espacé (30 s)
        assert s.next_control - s._now() > sup_mod.CONTROL_POLL_S
        assert drive(s, lambda: plane.status(tid) == "COMPLETED", timeout=30.0, tick_s=0.2)
        # Le serveur est mis à jour : au prochain essai, les ordres sont de nouveau lus.
        plane.control_status = 200
        s.next_control = 0.0
        s._maybe_poll_control()
        assert s.control_supported is True
    finally:
        s.shutdown()
        s.journal.close()


def test_404_while_stop_is_active_keeps_stop(rt_env):
    plane = rt_env.plane
    s = make_supervisor()
    try:
        plane.set_emergency_stop(True, "incident")
        s.poll_control()
        assert s.emergency_stop is True
        plane.set_emergency_stop(False)
        plane.control_status = 404
        s.poll_control()
        assert s.control_supported is False and s.emergency_stop is True and s.lease() == 0
    finally:
        s.shutdown()
        s.journal.close()


@pytest.mark.parametrize("payload", [
    {"emergency_stop": None, "safe_mode": False, "computer_control": True, "state_version": 9},
    {"safe_mode": False, "computer_control": True, "state_version": 9},
    {"emergency_stop": "false", "safe_mode": False, "computer_control": True, "state_version": 9},
    {"emergency_stop": False, "safe_mode": False, "computer_control": True},
])
def test_incomplete_control_response_never_lifts_stop(rt_env, payload):
    plane = rt_env.plane
    s = make_supervisor()
    try:
        plane.set_emergency_stop(True, "incident")
        s.poll_control()
        assert s.emergency_stop is True
        s.client.control = lambda: (sup_mod.OK, "", payload, 200)
        s.poll_control()
        assert s.emergency_stop is True and s.lease() == 0
    finally:
        s.shutdown()
        s.journal.close()


def test_safe_mode_or_computer_control_forces_immediate_keepalive(rt_env):
    plane = rt_env.plane
    s = make_supervisor()
    try:
        s.poll_control()
        s.next_keepalive = 1e12
        with plane.lock:
            plane.system.update(safe_mode=True, safe_mode_reason="test", state_version=plane.system["state_version"] + 1)
        s.poll_control()
        assert s.next_keepalive == 0.0
        s.next_keepalive = 1e12
        s.poll_control()  # même version : rien à refaire
        assert s.next_keepalive == 1e12
        with plane.lock:
            plane.system.update(safe_mode=False, computer_control=False, state_version=plane.system["state_version"] + 1)
        s.poll_control()
        assert s.next_keepalive == 0.0
    finally:
        s.shutdown()
        s.journal.close()
