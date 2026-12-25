import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";

const toastMock = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: toastMock }) }));
const authValue = { user: { id: "u1" }, session: null, loading: false, signOut: async () => {} };
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => authValue }));
vi.mock("@/components/DashboardLayout", () => ({ default: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("@/lib/controlCenter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/controlCenter")>();
  return {
    ...actual,
    fetchAdminMe: vi.fn(),
    fetchSystemState: vi.fn(),
    openAdminSession: vi.fn(),
    emergencyStop: vi.fn(),
    setSwitch: vi.fn(),
    fetchHealth: vi.fn(),
    fetchHistory: vi.fn(),
    fetchGuardrails: vi.fn(),
    fetchRoles: vi.fn(),
  };
});

import * as cc from "@/lib/controlCenter";
import { ApiError } from "@/lib/api";
import { publishSystemState, resetSystemStateStore } from "@/hooks/useSystemState";
import ControlCenter from "@/pages/ControlCenter";

const m = {
  me: vi.mocked(cc.fetchAdminMe),
  state: vi.mocked(cc.fetchSystemState),
  open: vi.mocked(cc.openAdminSession),
  stop: vi.mocked(cc.emergencyStop),
  setSwitch: vi.mocked(cc.setSwitch),
  health: vi.mocked(cc.fetchHealth),
};

const USER = "a0000000-0000-4000-8000-000000000001";
const session: cc.SessionView = {
  id: "s1",
  active: true,
  created_at: "2026-12-25T10:00:00Z",
  expires_at: "2026-12-25T11:00:00Z",
  idle_expires_at: "2026-12-25T10:15:00Z",
  effective_expires_at: "2026-12-25T10:15:00Z",
  step_up_valid_until: null,
};
const me = (over: Partial<cc.AdminMe> = {}): cc.AdminMe => ({
  user_id: USER,
  email: "pdg@soulbah.local",
  roles: ["pdg"],
  top_role: "pdg",
  is_admin: true,
  trusted_core_ready: true,
  trusted_core_reason: null,
  second_factor: { enrolled: true, recovery_codes_remaining: 10, locked_until: null, enrolled_at: "2026-12-25T09:00:00Z", last_used_at: null },
  session,
  ...over,
});
const state = (over: Partial<cc.SystemStateView> = {}): cc.SystemStateView => ({
  emergency_stop: false,
  emergency_stop_reason: null,
  emergency_stop_at: null,
  safe_mode: false,
  safe_mode_reason: null,
  switches: {
    internet_allowed: false,
    external_ai_allowed: false,
    computer_control: true,
    memory_write: true,
    production_changes: "OFF",
    self_improvement: "OFF",
    security_autopilot: "OFF",
    migrations: "PREPARE_ONLY",
  },
  effective: { mode: "HYBRID", internet: false, external_ai: false },
  version: 3,
  updated_at: null,
  ...over,
});

const renderPage = () => render(<MemoryRouter><ControlCenter /></MemoryRouter>);

beforeEach(() => {
  resetSystemStateStore();
  m.state.mockResolvedValue(state());
  m.health.mockResolvedValue({ status: "healthy", checked_at: "2026-12-25T10:00:00Z", components: [{ component: "db", status: "healthy", detail: { latency_ms: 2 } }] });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Control Center", () => {
  it("compte sans rôle : accès réservé, commande d'amorçage avec SON identifiant", async () => {
    m.me.mockResolvedValue(me({ roles: [], top_role: null, is_admin: false, session: null }));
    renderPage();
    expect(await screen.findByText("Accès réservé")).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`--user ${USER} --role pdg`))).toBeInTheDocument();
  });

  it("Trusted Core non initialisé : raison affichée, aucune action possible", async () => {
    m.me.mockResolvedValue(me({ trusted_core_ready: false, trusted_core_reason: "clé du Trusted Core absente", session: null }));
    renderPage();
    expect(await screen.findByText("Trusted Core non initialisé")).toBeInTheDocument();
    expect(screen.getByText("clé du Trusted Core absente")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /STOP SOULBAH/ })).not.toBeInTheDocument();
  });

  it("sans session : code TOTP → session ouverte → console", async () => {
    m.me.mockResolvedValueOnce(me({ session: null })).mockResolvedValue(me());
    m.open.mockResolvedValue({ token: "sbadm_x", session, roles: ["pdg"], top_role: "pdg", method: "totp", recovery_codes_remaining: 10 });
    renderPage();
    fireEvent.change(await screen.findByLabelText(/Code TOTP \(6 chiffres\)/), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: /Ouvrir la session/ }));
    await waitFor(() => expect(m.open).toHaveBeenCalledWith("123456"));
    expect(await screen.findByRole("button", { name: /STOP SOULBAH/ })).toBeInTheDocument();
  });

  it("STOP SOULBAH : raison pré-remplie, aucun code demandé, état mis à jour", async () => {
    m.me.mockResolvedValue(me({ roles: ["admin"], top_role: "admin" }));
    m.stop.mockResolvedValue({ emergency_stop: true, changed: true, stopped_tasks: 2, state: state({ emergency_stop: true, emergency_stop_reason: "Arrêt d'urgence depuis le Control Center", version: 4 }) });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /STOP SOULBAH/ }));
    expect(screen.queryByLabelText("Code TOTP")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirmer l'arrêt" }));
    await waitFor(() => expect(m.stop).toHaveBeenCalledWith("Arrêt d'urgence depuis le Control Center"));
    expect(await screen.findByTestId("stop-status")).toHaveTextContent("STOP SOULBAH ACTIF");
    // Un admin ne lève pas le STOP.
    expect(screen.queryByRole("button", { name: /Lever le STOP/ })).not.toBeInTheDocument();
    expect(toastMock).toHaveBeenCalledWith({ title: "STOP SOULBAH activé — 2 tâche(s) arrêtée(s)" });
  });

  it("interrupteurs : ouvrir demande un code TOTP, fermer non ; un admin ne peut pas ouvrir", async () => {
    m.me.mockResolvedValue(me({ roles: ["super_admin"], top_role: "super_admin" }));
    m.setSwitch.mockResolvedValue({ switch: "internet_allowed", changed: true, from: false, to: true, opening: true, paused_tasks: 0, resumed_tasks: 0, state: state() });
    renderPage();
    fireEvent.mouseDown(await screen.findByRole("tab", { name: "Interrupteurs" }));
    fireEvent.click(await screen.findByRole("tab", { name: "Interrupteurs" }));
    const internet = await screen.findByTestId("switch-internet_allowed");
    fireEvent.click(internet.querySelector("button")!);
    expect(screen.getByTestId("switch-form")).toHaveTextContent("ouverture");
    fireEvent.change(screen.getByLabelText("Raison (obligatoire)"), { target: { value: "recherche documentaire" } });
    fireEvent.change(screen.getByLabelText("Code TOTP"), { target: { value: "111222" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirmer" }));
    await waitFor(() => expect(m.setSwitch).toHaveBeenCalledWith("internet_allowed", true, "recherche documentaire", "111222"));

    // Fermeture : pas de champ de code.
    const memory = screen.getByTestId("switch-memory_write");
    fireEvent.click(memory.querySelector("button")!);
    expect(screen.getByTestId("switch-form")).toHaveTextContent("plus prudent");
    expect(screen.queryByLabelText("Code TOTP")).not.toBeInTheDocument();
  });

  it("admin : bouton d'ouverture désactivé (Super Admin ou PDG requis)", async () => {
    m.me.mockResolvedValue(me({ roles: ["admin"], top_role: "admin" }));
    renderPage();
    fireEvent.mouseDown(await screen.findByRole("tab", { name: "Interrupteurs" }));
    fireEvent.click(await screen.findByRole("tab", { name: "Interrupteurs" }));
    const internet = await screen.findByTestId("switch-internet_allowed");
    expect(internet.querySelector("button")).toBeDisabled();
    expect(screen.getByTestId("switch-memory_write").querySelector("button")).toBeEnabled();
  });
  it("état du système illisible : le bouton STOP reste disponible (il ne dépend pas de l'état)", async () => {
    m.me.mockResolvedValue(me({ roles: ["admin"], top_role: "admin" }));
    m.state.mockRejectedValue(new ApiError("Trop de requêtes", 429));
    renderPage();
    expect(await screen.findByTestId("state-unknown")).toHaveTextContent("Le STOP reste disponible");
    expect(screen.getByRole("button", { name: /STOP SOULBAH/ })).toBeEnabled();
  });

  it("interrupteur : si le serveur réclame un code (état local périmé), le champ TOTP apparaît", async () => {
    m.me.mockResolvedValue(me({ roles: ["super_admin"], top_role: "super_admin" }));
    m.setSwitch
      .mockRejectedValueOnce(new ApiError("Forbidden", 403, { error: "Confirmation renforcée requise", step_up_required: true }))
      .mockResolvedValue({ switch: "memory_write", changed: true, from: true, to: false, opening: false, paused_tasks: 0, resumed_tasks: 0, state: state() });
    renderPage();
    fireEvent.mouseDown(await screen.findByRole("tab", { name: "Interrupteurs" }));
    fireEvent.click(await screen.findByRole("tab", { name: "Interrupteurs" }));
    fireEvent.click((await screen.findByTestId("switch-memory_write")).querySelector("button")!);
    expect(screen.queryByLabelText("Code TOTP")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Raison (obligatoire)"), { target: { value: "gel de la mémoire" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirmer" }));
    expect(await screen.findByLabelText("Code TOTP")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Code TOTP"), { target: { value: "333444" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirmer" }));
    await waitFor(() => expect(m.setSwitch).toHaveBeenLastCalledWith("memory_write", false, "gel de la mémoire", "333444"));
  });

  it("état partagé : une lecture plus ancienne (version inférieure) n'efface pas l'état d'une action", async () => {
    m.me.mockResolvedValue(me({ roles: ["admin"], top_role: "admin" }));
    renderPage();
    expect(await screen.findByTestId("stop-status")).toHaveTextContent("Agents autorisés");
    act(() => publishSystemState(state({ emergency_stop: true, emergency_stop_reason: "incident", version: 9 })));
    expect(await screen.findByTestId("stop-status")).toHaveTextContent("STOP SOULBAH ACTIF");
    act(() => publishSystemState(state({ version: 8 })));
    expect(screen.getByTestId("stop-status")).toHaveTextContent("STOP SOULBAH ACTIF");
  });
});
