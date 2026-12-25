import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const toastMock = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: toastMock }) }));
vi.mock("@/lib/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projects")>();
  return { ...actual, fetchProjects: vi.fn(), fetchProjectSheet: vi.fn(), addRepository: vi.fn(), setEnvironment: vi.fn(), scanProject: vi.fn() };
});

import * as pj from "@/lib/projects";
import { ApiError } from "@/lib/api";
import ProjectsPanel from "./ProjectsPanel";

const m = {
  list: vi.mocked(pj.fetchProjects),
  sheet: vi.mocked(pj.fetchProjectSheet),
  add: vi.mocked(pj.addRepository),
  env: vi.mocked(pj.setEnvironment),
  scan: vi.mocked(pj.scanProject),
};

const exclusions: pj.ExclusionPolicy = { mandatory: [".env", ".env.*", "*.pem", ".claude"], name_hints: ["*secret*"], noise: ["node_modules"], note: "Jamais ouvert." };
const baseline: pj.BaselineSummary = {
  scanned_at: "2026-12-25T10:00:00Z",
  git: { present: false, commit: null, branch: null, dirty_files: null },
  version: "3.4.5",
  components: [],
  dependencies: { total: 3, dev: 1 },
  migrations: [{ dir: "backend1/migrations", count: 2, first: "001_init.sql", last: "002_channels.sql", files: ["001_init.sql", "002_channels.sql"] }],
  routes: [
    { method: "GET", path: "/health", file: "backend1/src/server.ts", line: 1 },
    { method: "POST", path: "/api/channels", file: "backend1/src/server.ts", line: 2 },
  ],
  routes_truncated: false,
  files: { total: 42, by_extension: { ".ts": 30 } },
  reader: { opened: 12, excluded: { secret: 7, noise: 3, repository: 0 }, secret_samples: [".env", "backend1/.env"], hardlink_samples: ["shared/types.ts"], skipped: { symlinks: 0, tooLarge: 0, binary: 0, outside: 0, hardlinks: 3, unreadable: 1 }, entries_seen: 80, truncated: false },
};
const project = { id: "p1", slug: "224connect", name: "224Connect", kind: "application", description: "Messagerie", status: "active", authorized: true };
const listItem = (over: Partial<pj.ProjectListItem> = {}): pj.ProjectListItem => ({
  ...project,
  repositories: [{ id: "r1", name: "monorepo", location: "C:\\p\\224", access: "read_only", vcs: "none", authorized: true, last_indexed_at: null }],
  environments: [],
  last_scan: null,
  ...over,
});
const sheet = (over: Partial<pj.ProjectSheet> = {}): pj.ProjectSheet => ({
  project,
  environments: pj.ENVIRONMENTS.map((e) => ({ environment_name: e, configured: e === "LOCAL", base_url: e === "LOCAL" ? "http://127.0.0.1:3000" : null, is_active: e === "LOCAL" })),
  repositories: [{ id: "r1", name: "monorepo", location: "C:\\p\\224", access: "read_only", vcs: "none", authorized: true, excluded_patterns: [".env*"], last_indexed_at: "2026-12-25T10:00:00Z", last_indexed_commit: null, baseline }],
  components: [{ key: "backend1", name: "backend1", kind: "backend", path: "backend1", repository_id: "r1", metadata: { version: "1.2.0", frameworks: ["fastify"] } }],
  dependencies: [{ component_key: "backend1", ecosystem: "npm", name: "fastify", version: "^5.0.0", is_dev: false, vulnerability_status: "unknown" }],
  versions: [{ version: "3.4.5", app_commit: null, environment_name: "LOCAL", created_at: "2026-12-25T10:00:00Z" }],
  exclusions,
  ...over,
});

const soulbah = { ...listItem({ id: "p0", slug: "soulbah", name: "Soulbah IA", kind: "soulbah", repositories: [] }) };

beforeEach(() => {
  m.list.mockResolvedValue({ projects: [soulbah, listItem()], environments: [...pj.ENVIRONMENTS], exclusions });
  m.sheet.mockResolvedValue(sheet());
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Projets (Control Center, CC LOT 2)", () => {
  it("fiche du projet qui a un dépôt : environnements LOCAL → PRODUCTION, lecture seule, secrets écartés (noms seulement), routes, liste d'exclusion", async () => {
    render(<ProjectsPanel topRole="admin" onSessionLost={vi.fn()} />);
    const sheetEl = await screen.findByTestId("project-sheet");
    expect(m.sheet).toHaveBeenCalledWith("224connect", expect.anything());
    const envs = within(screen.getByTestId("project-environments")).getAllByRole("listitem");
    expect(envs.map((li) => li.getAttribute("data-testid"))).toEqual(["env-LOCAL", "env-DEV", "env-TEST", "env-STAGING", "env-PRODUCTION"]);
    expect(within(screen.getByTestId("env-LOCAL")).getByText("http://127.0.0.1:3000")).toBeInTheDocument();
    expect(within(screen.getByTestId("env-PRODUCTION")).getByText("non configuré")).toBeInTheDocument();
    expect(within(within(sheetEl).getByTestId("repository-monorepo")).getByText(/lecture seule/)).toBeInTheDocument();
    expect(screen.getByTestId("repository-excluded")).toHaveTextContent(/7\s*secret\(s\)/);
    expect(screen.getByText("backend1/.env")).toBeInTheDocument();
    // Fichiers non lus par prudence : comptés et nommés (liens physiques multiples), jamais silencieux.
    expect(screen.getByTestId("repository-skipped")).toHaveTextContent("3 fichier(s) à liens physiques multiples · 1 illisible(s)");
    expect(screen.getByText("shared/types.ts")).toBeInTheDocument();
    expect(screen.getByText(/2 route\(s\) déclarée\(s\)/)).toBeInTheDocument();
    expect(screen.getByText(/backend1\/migrations \(2, dernière 002_channels.sql\)/)).toBeInTheDocument();
    expect(within(screen.getByTestId("project-exclusions")).getByText(".env")).toBeInTheDocument();
    // Admin : lecture et analyse, ni dépôt ni environnement.
    expect(screen.queryByTestId("repository-add")).not.toBeInTheDocument();
    expect(within(screen.getByTestId("project-environments")).queryByRole("button", { name: /^Modifier/ })).not.toBeInTheDocument();
    expect(screen.getByTestId("project-scan")).toBeEnabled();
  });

  it("analyse : appel au serveur, compte rendu (fichiers lus, secrets écartés sans ouverture), fiche relue", async () => {
    m.scan.mockResolvedValue({ project: "224connect", repositories: [{ repository: "monorepo", baseline, files_opened: 12, opened: [] }] });
    render(<ProjectsPanel topRole="admin" onSessionLost={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("project-scan"));
    await waitFor(() => expect(m.scan).toHaveBeenCalledWith("224connect"));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith({ title: expect.stringMatching(/Analyse de 224Connect terminée : 12 fichier\(s\) lu\(s\), 7 élément\(s\) de secrets écarté\(s\) sans ouverture/) }));
    await waitFor(() => expect(m.sheet).toHaveBeenCalledTimes(2));
  });

  it("STOP : le refus du serveur est affiché tel quel", async () => {
    m.scan.mockRejectedValue(new ApiError("STOP SOULBAH actif", 423, { error: "STOP SOULBAH actif : analyse de projet refusée" }));
    render(<ProjectsPanel topRole="admin" onSessionLost={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("project-scan"));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ title: "Action refusée", description: "STOP SOULBAH actif : analyse de projet refusée" })));
  });

  it("Super Admin : enregistrer un dépôt (motifs un par ligne, raison, code TOTP)", async () => {
    m.add.mockResolvedValue({ repository: { id: "r2", name: "mobile", location: "C:\\p\\224\\mobile", access: "read_only", vcs: "none" } });
    render(<ProjectsPanel topRole="super_admin" onSessionLost={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("repository-add"));
    const form = screen.getByTestId("repository-form");
    const submit = within(form).getByRole("button", { name: "Enregistrer le dépôt" });
    expect(submit).toBeDisabled();
    fireEvent.change(within(form).getByLabelText("Nom du dépôt"), { target: { value: "mobile" } });
    fireEvent.change(within(form).getByLabelText(/Dossier du projet/), { target: { value: "C:\\p\\224\\mobile" } });
    fireEvent.change(within(form).getByLabelText(/Exclusions supplémentaires/), { target: { value: "docs/private/**\n\n  docs/private/**  \nbuild-cache" } });
    fireEvent.change(within(form).getByLabelText("Raison (obligatoire)"), { target: { value: "application mobile" } });
    fireEvent.change(within(form).getByLabelText("Code TOTP"), { target: { value: "123456" } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() =>
      expect(m.add).toHaveBeenCalledWith("224connect", { name: "mobile", location: "C:\\p\\224\\mobile", patterns: ["docs/private/**", "build-cache"] }, "application mobile", "123456"),
    );
    await waitFor(() => expect(screen.queryByTestId("repository-form")).not.toBeInTheDocument());
  });

  it("Super Admin : environnement — URL invalide signalée ; URL vide = aucune", async () => {
    m.env.mockResolvedValue({ environment: { environment_name: "PRODUCTION", base_url: null, is_active: false } });
    render(<ProjectsPanel topRole="super_admin" onSessionLost={vi.fn()} />);
    await screen.findByTestId("project-sheet");
    fireEvent.click(within(screen.getByTestId("env-PRODUCTION")).getByRole("button", { name: "Modifier l'environnement PRODUCTION" }));
    const row = screen.getByTestId("env-PRODUCTION");
    fireEvent.change(within(row).getByLabelText(/URL de base/), { target: { value: "https://user:pw@224.example" } });
    expect(within(row).getByText("Pas d'identifiants dans l'URL")).toBeInTheDocument();
    fireEvent.change(within(row).getByLabelText("Raison (obligatoire)"), { target: { value: "référence" } });
    expect(within(row).getByRole("button", { name: "Enregistrer" })).toBeDisabled();
    fireEvent.change(within(row).getByLabelText(/URL de base/), { target: { value: "  " } });
    fireEvent.click(within(row).getByRole("button", { name: "Enregistrer" }));
    await waitFor(() => expect(m.env).toHaveBeenCalledWith("224connect", "PRODUCTION", { base_url: null, is_active: false }, "référence", ""));
  });

  it("session d'administration perdue en lisant la fiche → retour à la connexion", async () => {
    m.sheet.mockRejectedValue(new ApiError("Session", 401, { error: "Session d'administration expirée", admin_session_required: true }));
    const lost = vi.fn();
    render(<ProjectsPanel topRole="admin" onSessionLost={lost} />);
    await waitFor(() => expect(lost).toHaveBeenCalled());
  });

  it("changer de projet : la fiche du projet choisi est lue", async () => {
    render(<ProjectsPanel topRole="admin" onSessionLost={vi.fn()} />);
    await screen.findByTestId("project-sheet");
    m.sheet.mockResolvedValue(sheet({ project: { ...project, id: "p0", slug: "soulbah", name: "Soulbah IA" }, repositories: [] }));
    fireEvent.click(screen.getByTestId("project-soulbah"));
    await waitFor(() => expect(m.sheet).toHaveBeenLastCalledWith("soulbah", expect.anything()));
    expect(await screen.findByText(/Aucun dépôt enregistré/)).toBeInTheDocument();
    expect(screen.queryByTestId("project-scan")).not.toBeInTheDocument();
  });
});

describe("Projets : relecture adversariale (corrections)", () => {
  it("recliquer le projet affiché ne vide pas la fiche", async () => {
    render(<ProjectsPanel topRole="admin" onSessionLost={vi.fn()} />);
    await screen.findByTestId("project-sheet");
    fireEvent.click(screen.getByTestId("project-224connect"));
    expect(screen.getByTestId("project-sheet")).toBeInTheDocument();
    expect(screen.getByTestId("project-224connect")).toHaveAttribute("aria-pressed", "true");
    expect(m.sheet).toHaveBeenCalledTimes(1);
  });

  it("code TOTP effacé après un refus (jamais renvoyé : anti-rejeu) ; motif avec « \\ » signalé avant l'envoi", async () => {
    m.add.mockRejectedValue(new ApiError("Dossier", 400, { error: "location : dossier introuvable" }));
    render(<ProjectsPanel topRole="super_admin" onSessionLost={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("repository-add"));
    const form = screen.getByTestId("repository-form");
    fireEvent.change(within(form).getByLabelText("Nom du dépôt"), { target: { value: "mobile" } });
    fireEvent.change(within(form).getByLabelText(/Dossier du projet/), { target: { value: "C:\\absent" } });
    fireEvent.change(within(form).getByLabelText("Raison (obligatoire)"), { target: { value: "application mobile" } });
    fireEvent.change(within(form).getByLabelText(/Exclusions supplémentaires/), { target: { value: "docs\\private\\**" } });
    expect(within(form).getByText(/utilisez « \/ » comme séparateur/)).toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Enregistrer le dépôt" })).toBeDisabled();
    fireEvent.change(within(form).getByLabelText(/Exclusions supplémentaires/), { target: { value: "docs/private/**" } });
    fireEvent.change(within(form).getByLabelText("Code TOTP"), { target: { value: "123456" } });
    fireEvent.click(within(form).getByRole("button", { name: "Enregistrer le dépôt" }));
    await waitFor(() => expect(m.add).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(form).getByLabelText("Code TOTP")).toHaveValue(""));
    expect(screen.getByTestId("repository-form")).toBeInTheDocument();
  });

  it("dépendances plafonnées : le reste est annoncé ; baseline incomplète : la fiche s'affiche quand même", async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({ component_key: "backend1", ecosystem: "npm", name: `p${i}`, version: "1", is_dev: false, vulnerability_status: "unknown" }));
    m.sheet.mockResolvedValue(
      sheet({
        dependencies: many,
        dependencies_total: 2600,
        repositories: [{ ...sheet().repositories[0], baseline: { scanned_at: "2026-12-25T10:00:00Z", version: "1.0.0" } as unknown as pj.BaselineSummary }],
      }),
    );
    render(<ProjectsPanel topRole="admin" onSessionLost={vi.fn()} />);
    await screen.findByTestId("project-sheet");
    expect(screen.getByText("Dépendances (2600)")).toBeInTheDocument();
    expect(screen.getByTestId("dependencies-truncated")).toHaveTextContent("… et 2100 autre(s) non affichée(s)");
    expect(screen.getByTestId("repository-excluded")).toHaveTextContent(/0\s*secret\(s\)/);
    expect(screen.queryByTestId("repository-skipped")).not.toBeInTheDocument();
  });

  it("projet affiché figé à la première lecture : une actualisation ne bascule pas en silence", async () => {
    render(<ProjectsPanel topRole="super_admin" onSessionLost={vi.fn()} />);
    await screen.findByTestId("project-sheet");
    // Après actualisation, un autre projet a un dépôt et passe en tête : l'affichage reste sur 224connect.
    m.list.mockResolvedValue({ projects: [{ ...soulbah, repositories: listItem().repositories }, listItem()], environments: [...pj.ENVIRONMENTS], exclusions });
    fireEvent.click(screen.getByRole("button", { name: "Actualiser les projets" }));
    await waitFor(() => expect(m.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(m.sheet).toHaveBeenCalledTimes(2));
    expect(m.sheet.mock.calls.every((c) => c[0] === "224connect")).toBe(true);
  });
});

describe("lib/projects", () => {
  it("motifs : une ligne par motif, sans vide ni doublon ; URL : http(s) sans identifiants, vide = null", () => {
    expect(pj.parsePatterns(" a/** \r\n\nb\na/**")).toEqual(["a/**", "b"]);
    expect(pj.checkBaseUrl("")).toEqual({ ok: true, value: null });
    expect(pj.checkBaseUrl("https://224.example")).toEqual({ ok: true, value: "https://224.example" });
    expect(pj.checkBaseUrl("ftp://x")).toMatchObject({ ok: false });
    expect(pj.checkBaseUrl("https://u:p@x")).toMatchObject({ ok: false });
    expect(pj.checkBaseUrl("pas une url")).toMatchObject({ ok: false });
    expect(pj.patternsProblem(["a/**", "b"])).toBeNull();
    expect(pj.patternsProblem(["../x"])).toMatch(/interdit/);
    expect(pj.patternsProblem(Array.from({ length: 51 }, (_, i) => `p${i}`))).toMatch(/50 motifs/);
    expect(pj.normalizeBaseline(null)).toBeNull();
    expect(pj.normalizeBaseline({})?.reader.secret_samples).toEqual([]);
  });
});
