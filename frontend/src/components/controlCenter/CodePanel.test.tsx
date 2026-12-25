import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const toastMock = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: toastMock }) }));
vi.mock("@/lib/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projects")>();
  return { ...actual, fetchProjects: vi.fn() };
});
vi.mock("@/lib/code", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/code")>();
  return { ...actual, fetchCodeOverview: vi.fn(), indexCode: vi.fn(), lookupCode: vi.fn() };
});

import * as pj from "@/lib/projects";
import * as code from "@/lib/code";
import { ApiError } from "@/lib/api";
import CodePanel from "./CodePanel";

const m = {
  list: vi.mocked(pj.fetchProjects),
  overview: vi.mocked(code.fetchCodeOverview),
  index: vi.mocked(code.indexCode),
  lookup: vi.mocked(code.lookupCode),
};

const exclusions: pj.ExclusionPolicy = { mandatory: [".env"], name_hints: [], noise: [], note: "" };
const item = (slug: string, name: string, repos = 1): pj.ProjectListItem => ({
  id: slug,
  slug,
  name,
  kind: "application",
  description: "",
  status: "active",
  authorized: true,
  repositories: Array.from({ length: repos }, (_, i) => ({ id: `r${i}`, name: "monorepo", location: "C:\\p", access: "read_only", vcs: "none", authorized: true, last_indexed_at: null })),
  environments: [],
  last_scan: null,
});

const repo = (over: Partial<code.CodeRepositoryOverview> = {}): code.CodeRepositoryOverview => ({
  id: "r0",
  name: "monorepo",
  access: "read_only",
  state: { status: "idle", last_full_index_at: "2026-12-25T10:00:00Z", files_total: 2721, files_indexed: 2555, symbols_total: 32368, error: null },
  by_language: { typescript: { indexed: 1058, failed: 0, excluded: 164 }, python: { indexed: 192, failed: 2, excluded: 0 } },
  symbols_by_kind: { function: 8375, sql_function: 6645 },
  references: { total: 113493, resolved: 74667 },
  dependencies: { internal: 8859, external: 4690 },
  not_indexed: [
    { path: "backend1/shared-types/src/a.ts", state: "excluded", reason: "hardlink" },
    { path: "backend2/tests/test_x.py", state: "failed", reason: "erreur de syntaxe" },
  ],
  ...over,
});
const overview = (over: Partial<code.CodeOverview> = {}): code.CodeOverview => ({ project: { slug: "224connect", name: "224Connect" }, running: false, python: "available", repositories: [repo()], ...over });

const sym = (over: Partial<code.CodeSymbol> = {}): code.CodeSymbol => ({
  id: "d1",
  kind: "function",
  name: "authOf",
  qualified_name: "authOf",
  signature: "authOf(req: FastifyRequest): AuthContext",
  repository: "monorepo",
  path: "backend1/src/middleware/auth.ts",
  language: "typescript",
  line_start: 87,
  line_end: 90,
  exported: true,
  docstring: "Contexte d'authentification.",
  is_test: false,
  ...over,
});
const caller = (over: Partial<code.CodeCaller> = {}): code.CodeCaller => ({
  kind: "call",
  called_as: "authOf",
  line: 33,
  repository: "monorepo",
  path: "backend1/src/modules/admin/boost.ts",
  language: "typescript",
  is_test: false,
  caller: { id: "c1", kind: "function", name: "adminBoostRoutes", qualified_name: "adminBoostRoutes" },
  definition_id: "d1",
  ...over,
});
const result = (over: Partial<code.LookupResponse> = {}): code.LookupResponse => ({
  project: "224connect",
  name: "authOf",
  indexed_files: 2555,
  definitions: [sym()],
  definitions_truncated: false,
  callers: {
    resolved: [caller(), caller({ path: "backend1/src/auth.test.ts", line: 12, is_test: true, caller: { id: "c2", kind: "module", name: "auth.test.ts", qualified_name: "<module>" } })],
    by_name: [caller({ called_as: "ctx.authOf", path: "backend1/src/legacy.ts", line: 5, definition_id: undefined, caller: { id: "c3", kind: "function", name: "legacy", qualified_name: "legacy" } })],
    total_resolved: 368,
    total_by_name: 1,
    truncated: true,
  },
  occurrences: { items: [sym({ id: "o1", kind: "module", name: "auth.ts", qualified_name: "<module>" })], total: 455 },
  suggestions: [],
  ...over,
});

beforeEach(() => {
  m.list.mockResolvedValue({ projects: [item("soulbah", "Soulbah IA", 0), item("224connect", "224Connect")], environments: [...pj.ENVIRONMENTS], exclusions });
  m.overview.mockImplementation(async (slug) => (slug === "224connect" ? overview() : overview({ project: { slug, name: slug }, repositories: [] })));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const search = async (name: string) => {
  fireEvent.change(await screen.findByLabelText(/Nom : fonction/), { target: { value: name } });
  fireEvent.click(screen.getByRole("button", { name: /Chercher/ }));
};

describe("Code (Control Center, CC LOT 3)", () => {
  it("état de l'index du projet qui a un dépôt : lecture seule, totaux, langages, fichiers non indexés et pourquoi", async () => {
    render(<CodePanel onSessionLost={vi.fn()} />);
    const repoEl = await screen.findByTestId("code-repository-monorepo");
    expect(m.overview).toHaveBeenCalledWith("224connect", expect.anything());
    expect(within(repoEl).getByText(/lecture seule/)).toBeInTheDocument();
    expect(within(repoEl).getByTestId("code-state")).toHaveTextContent("à jour");
    // Nombres au format français (espaces fines normalisées par toHaveTextContent).
    expect(within(repoEl).getByTestId("code-totals")).toHaveTextContent(/2 555 fichier\(s\) indexé\(s\) sur 2 721 · 32 368 symbole\(s\) · 113 493 référence\(s\), dont 74 667 résolue\(s\) \(66 %\)/);
    const rows = within(within(repoEl).getByTestId("code-languages")).getAllByRole("row");
    expect(within(rows[1]).getAllByRole("cell").map((c) => c.textContent)).toEqual(["TypeScript", code.num(1058), "0", "164"]);
    expect(within(repoEl).getByTestId("code-not-indexed-summary")).toHaveTextContent("Fichiers non indexés : 166, dont 2 en échec (2 affichés, échecs d'abord)");
    const notIndexed = within(repoEl).getByTestId("code-not-indexed");
    expect(notIndexed).toHaveTextContent("backend1/shared-types/src/a.ts — liens physiques multiples (non lu)");
    expect(notIndexed).toHaveTextContent("erreur de syntaxe");
    expect(screen.getByTestId("code-project-224connect")).toHaveAttribute("aria-pressed", "true");
  });

  it("jamais indexé ; Python absent signalé ; projet sans dépôt → indexation impossible", async () => {
    m.overview.mockResolvedValueOnce(overview({ python: "absent", repositories: [repo({ state: null, by_language: {}, symbols_by_kind: {}, not_indexed: [] })] }));
    render(<CodePanel onSessionLost={vi.fn()} />);
    expect(await screen.findByTestId("code-state")).toHaveTextContent("jamais indexé");
    expect(screen.getByText(/Python absent/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("code-project-soulbah"));
    await screen.findByText(/Aucun dépôt enregistré pour ce projet/);
    expect(screen.getByTestId("code-index")).toBeDisabled();
  });

  it("indexation : bouton désactivé pendant l'opération, résumé (durée, changements), état relu", async () => {
    let resolve: (v: code.IndexResponse) => void = () => {};
    m.index.mockReturnValue(new Promise((r) => (resolve = r)));
    render(<CodePanel onSessionLost={vi.fn()} />);
    const btn = await screen.findByTestId("code-index");
    fireEvent.click(btn);
    await waitFor(() => expect(btn).toBeDisabled());
    expect(btn).toHaveTextContent("Indexation en cours…");
    expect(screen.getByTestId("code-index-status")).toHaveTextContent(/Lecture et analyse/);
    expect(screen.getByTestId("code-project-soulbah")).toBeDisabled();
    const w = { inserted: 0, updated: 0, deleted: 0, unchanged: 10 };
    const response: code.IndexResponse = {
      project: "224connect",
      python: "available",
      duration_ms: 15_400,
      timings: { read_extract_ms: 12_000, resolve_ms: 1_000, write_ms: 2_400 },
      writes: { files: w, symbols: { ...w, inserted: 3, deleted: 1 }, references: w, dependencies: w },
      repositories: [{ repository: "monorepo", files: { candidates: 2721, indexed: 2555, failed: 2, excluded: 164 }, symbols: 32368, references: { total: 1, resolved: 1 }, changes: null, files_opened: 2569 }],
    };
    resolve(response);
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith({ title: code.indexSummary(response, "224Connect") }));
    expect(code.indexSummary(response, "224Connect").replace(/\s/g, " ")).toBe("224Connect : code indexé en 15,4 s — 2 555 fichier(s), 32 368 symbole(s), 2 fichier(s) en échec — réécrit : 4 symbole(s)");
    // CC LOT 4 : graphe relevé, ou NON réécrit (listage incomplet) — l'ancien reste servi, c'est dit.
    const graphOk = { databases: [{ name: "base1" }], endpoints: 1327, table_usages: 1, api_dependencies: 1, skipped: null };
    expect(code.indexSummary({ ...response, intelligence: graphOk }, "224Connect")).toMatch(/graphe : 1 base\(s\), 1.327 endpoint\(s\)$/);
    expect(code.indexSummary({ ...response, intelligence: { ...graphOk, skipped: "incomplete_listing" } }, "224Connect")).toMatch(/graphe non réécrit \(listage d'un dépôt incomplet\) : l'ancien reste servi$/);
    await waitFor(() => expect(m.overview).toHaveBeenCalledTimes(2));
    expect(m.index).toHaveBeenCalledWith("224connect");
  });

  it("indexation refusée (STOP) : message du serveur, rien d'autre", async () => {
    m.index.mockRejectedValue(new ApiError("STOP", 423, { error: "STOP SOULBAH actif : indexation du code refusée" }));
    render(<CodePanel onSessionLost={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("code-index"));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ title: "Action refusée", description: "STOP SOULBAH actif : indexation du code refusée" })));
    // Après un refus aussi, l'état affiché est relu (celui du serveur).
    await waitFor(() => expect(m.overview).toHaveBeenCalledTimes(2));
    expect(m.index).toHaveBeenCalledTimes(1);
  });

  it("indexation en échec (500) : l'état « échec » du serveur remplace « à jour »", async () => {
    m.index.mockRejectedValue(new ApiError("Erreur", 500, { error: "Erreur interne" }));
    m.overview.mockResolvedValueOnce(overview());
    m.overview.mockResolvedValueOnce(overview({ repositories: [repo({ state: { ...repo().state!, status: "failed", error: "Indexation interrompue" } })] }));
    render(<CodePanel onSessionLost={vi.fn()} />);
    expect(await screen.findByTestId("code-state")).toHaveTextContent("à jour");
    fireEvent.click(screen.getByTestId("code-index"));
    await waitFor(() => expect(screen.getByTestId("code-state")).toHaveTextContent("échec"));
    expect(screen.getByText("Indexation interrompue")).toBeInTheDocument();
  });

  it("indexation lancée ailleurs : bouton « en cours », état relu jusqu'à la fin", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      m.overview.mockResolvedValueOnce(overview({ running: true }));
      m.overview.mockResolvedValueOnce(overview({ running: false }));
      render(<CodePanel onSessionLost={vi.fn()} />);
      const btn = await screen.findByTestId("code-index");
      expect(btn).toHaveTextContent("Indexation en cours…");
      expect(btn).toBeDisabled();
      await act(async () => {
        vi.advanceTimersByTime(4000);
      });
      await waitFor(() => expect(screen.getByTestId("code-index")).toHaveTextContent("Indexer le code (lecture seule)"));
      expect(m.overview).toHaveBeenCalledTimes(2);
      await act(async () => {
        vi.advanceTimersByTime(12_000);
      });
      expect(m.overview).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("où est défini X, qui l'appelle : définition, appelants résolus (tests signalés), par nom à vérifier, apparitions", async () => {
    m.lookup.mockResolvedValue(result());
    render(<CodePanel onSessionLost={vi.fn()} />);
    await search("  authOf ");
    const res = await screen.findByTestId("lookup-results");
    expect(m.lookup).toHaveBeenCalledWith("224connect", "authOf", null, expect.anything());
    expect(within(res).getByTestId("lookup-heading")).toHaveTextContent("Résultats pour « authOf »");
    await waitFor(() => expect(screen.getByTestId("lookup-status")).toHaveTextContent("« authOf » : 1 définition(s), 368 appel(s) résolu(s), 1 par nom"));
    const defs = within(res).getByTestId("lookup-definitions");
    expect(defs).toHaveTextContent("Défini dans 1 endroit(s)");
    expect(defs).toHaveTextContent("authOf(req: FastifyRequest): AuthContext");
    expect(defs).toHaveTextContent("backend1/src/middleware/auth.ts:87");
    expect(within(defs).queryByRole("button", { name: /Appelants de cette définition/ })).toBeNull();
    const callers = within(res).getByTestId("lookup-callers");
    expect(callers).toHaveTextContent("368 appel(s) résolu(s)");
    expect(callers).toHaveTextContent("adminBoostRoutes");
    expect(callers).toHaveTextContent("backend1/src/modules/admin/boost.ts:33");
    expect(callers).toHaveTextContent("auth.test.ts (niveau fichier)");
    expect(within(callers).getByText("test")).toBeInTheDocument();
    expect(callers).toHaveTextContent("… 366 autre(s) non affiché(s)");
    expect(within(res).getByTestId("lookup-by-name")).toHaveTextContent("1 appel(s) par nom, à vérifier");
    expect(within(res).getByTestId("lookup-by-name")).toHaveTextContent("« ctx.authOf »");
    expect(within(res).getByTestId("lookup-occurrences")).toHaveTextContent("Apparaît dans 455 symbole(s)");
    expect(within(res).getByTestId("lookup-occurrences-more")).toHaveTextContent("… 454 autre(s) non affiché(s)");
    // Un seul dépôt : le chemin seul (dépôt lu par les lecteurs d'écran uniquement).
    expect(within(callers).getAllByText(/dépôt monorepo/)[0]).toHaveClass("sr-only");
  });

  it("appels par nom comptés mais non listés : le reste est annoncé ; aucune apparition → bloc absent", async () => {
    m.lookup.mockResolvedValue(result({ callers: { resolved: [caller()], by_name: [], total_resolved: 1, total_by_name: 57, truncated: true }, occurrences: { items: [], total: 0 } }));
    render(<CodePanel onSessionLost={vi.fn()} />);
    await search("authOf");
    const byName = await screen.findByTestId("lookup-by-name");
    expect(byName).toHaveTextContent("57 appel(s) par nom, à vérifier");
    expect(within(byName).getByTestId("lookup-by-name-more")).toHaveTextContent("… 57 autre(s) non affiché(s)");
    expect(screen.queryByTestId("lookup-occurrences")).toBeNull();
    expect(screen.queryByTestId("lookup-callers-more")).toBeNull();
  });

  it("plusieurs dépôts : le dépôt est affiché devant chaque chemin", async () => {
    m.overview.mockResolvedValue(overview({ repositories: [repo(), repo({ id: "r1", name: "outils" })] }));
    m.lookup.mockResolvedValue(result({ callers: { resolved: [caller({ repository: "outils", path: "scripts/a.ts" })], by_name: [], total_resolved: 1, total_by_name: 0, truncated: false } }));
    render(<CodePanel onSessionLost={vi.fn()} />);
    await search("authOf");
    expect(await screen.findByTestId("lookup-callers")).toHaveTextContent("outils › scripts/a.ts:33");
  });

  it("changement de projet pendant une recherche : la recherche reste utilisable", async () => {
    m.lookup.mockImplementation(() => new Promise(() => {}));
    render(<CodePanel onSessionLost={vi.fn()} />);
    await search("authOf");
    expect(await screen.findByRole("button", { name: /Recherche…/ })).toBeDisabled();
    fireEvent.click(screen.getByTestId("code-project-soulbah"));
    await screen.findByText(/Aucun dépôt enregistré pour ce projet/);
    const btn = screen.getByRole("button", { name: /Chercher/ });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    await waitFor(() => expect(m.lookup).toHaveBeenLastCalledWith("soulbah", "authOf", null, expect.anything()));
  });

  it("recherche faite pendant l'indexation : c'est ELLE qui est rejouée à la fin, pas celle du clic", async () => {
    let resolve: (v: code.IndexResponse) => void = () => {};
    m.index.mockReturnValue(new Promise((r) => (resolve = r)));
    m.lookup.mockImplementation(async (_slug, name) => result({ name }));
    render(<CodePanel onSessionLost={vi.fn()} />);
    await search("first");
    await screen.findByTestId("lookup-results");
    fireEvent.click(screen.getByTestId("code-index"));
    await waitFor(() => expect(screen.getByTestId("code-index")).toBeDisabled());
    await search("second");
    await waitFor(() => expect(screen.getByTestId("lookup-heading")).toHaveTextContent("Résultats pour « second »"));
    const w = { inserted: 0, updated: 0, deleted: 0, unchanged: 1 };
    resolve({ project: "224connect", python: "available", duration_ms: 1000, timings: { read_extract_ms: 1, resolve_ms: 1, write_ms: 1 }, writes: { files: w, symbols: w, references: w, dependencies: w }, repositories: [] });
    await waitFor(() => expect(m.lookup).toHaveBeenCalledTimes(3));
    expect(m.lookup.mock.calls.map((c) => c[1])).toEqual(["first", "second", "second"]);
    await waitFor(() => expect(screen.getByTestId("lookup-heading")).toHaveTextContent("Résultats pour « second »"));
  });

  it("plusieurs définitions (fonction SQL redéfinie) : la dernière signalée ; appelants d'UNE définition", async () => {
    const d1 = sym({ id: "a1", kind: "sql_function", name: "get_role", qualified_name: "public.get_role", path: "db/001.sql", line_start: 1 });
    const d2 = sym({ id: "a2", kind: "sql_function", name: "get_role", qualified_name: "public.get_role", path: "db/002.sql", line_start: 1, latest: true });
    m.lookup.mockResolvedValue(result({ name: "get_role", definitions: [d1, d2] }));
    render(<CodePanel onSessionLost={vi.fn()} />);
    await search("get_role");
    const defs = await screen.findByTestId("lookup-definitions");
    expect(within(screen.getByTestId("definition-a2")).getByText("dernière définition")).toBeInTheDocument();
    expect(within(screen.getByTestId("definition-a1")).queryByText("dernière définition")).toBeNull();
    const filter = within(screen.getByTestId("definition-a2")).getByRole("button", { name: "Appelants de cette définition : public.get_role, db/002.sql:1" });
    expect(filter).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(filter);
    await waitFor(() => expect(m.lookup).toHaveBeenLastCalledWith("224connect", "get_role", "a2", expect.anything()));
    await waitFor(() => expect(within(screen.getByTestId("definition-a2")).getByRole("button", { name: /Appelants de cette définition/ })).toHaveAttribute("aria-pressed", "true"));
    expect(screen.getByTestId("lookup-callers")).toHaveTextContent("368 appel(s) résolu(s) vers la définition choisie");
    expect(screen.getByTestId("lookup-callers")).toHaveTextContent("adminBoostRoutes");
    expect(defs).toBeInTheDocument();
  });

  it("une seule définition SQL : pas de badge « dernière définition »", async () => {
    m.lookup.mockResolvedValue(result({ definitions: [sym({ kind: "sql_function", latest: true })] }));
    render(<CodePanel onSessionLost={vi.fn()} />);
    await search("get_role");
    await screen.findByTestId("lookup-definitions");
    expect(screen.queryByText("dernière définition")).toBeNull();
  });

  it("nouvelle question en attente : anciens résultats grisés, titres de la question qui les a produits", async () => {
    const d1 = sym({ id: "a1", kind: "sql_function", name: "get_role", qualified_name: "public.get_role", path: "db/001.sql", line_start: 1 });
    const d2 = sym({ id: "a2", kind: "sql_function", name: "get_role", qualified_name: "public.get_role", path: "db/002.sql", line_start: 1, latest: true });
    m.lookup.mockResolvedValueOnce(result({ name: "get_role", definitions: [d1, d2] }));
    m.lookup.mockImplementationOnce(() => new Promise(() => {}));
    render(<CodePanel onSessionLost={vi.fn()} />);
    await search("get_role");
    await screen.findByTestId("lookup-definitions");
    fireEvent.click(within(screen.getByTestId("definition-a2")).getByRole("button", { name: /Appelants de cette définition/ }));
    await waitFor(() => expect(screen.getByTestId("lookup-results")).toHaveAttribute("aria-busy", "true"));
    expect(screen.getByTestId("lookup-heading")).toHaveTextContent("nouvelle recherche en cours");
    // Les appelants affichés sont ceux de TOUTES les définitions : le titre ne prétend pas le contraire.
    expect(screen.getByTestId("lookup-callers")).not.toHaveTextContent("vers la définition choisie");
    expect(within(screen.getByTestId("definition-a2")).getByRole("button", { name: /Appelants de cette définition/ })).toHaveAttribute("aria-pressed", "false");
  });

  it("introuvable : suggestions cliquables ; index vide signalé", async () => {
    m.lookup.mockResolvedValueOnce(result({ name: "authOff", definitions: [], suggestions: ["authOf"], callers: { resolved: [], by_name: [], total_resolved: 0, total_by_name: 0, truncated: false } }));
    m.lookup.mockResolvedValueOnce(result());
    render(<CodePanel onSessionLost={vi.fn()} />);
    await search("authOff");
    const sugg = await screen.findByTestId("lookup-suggestions");
    expect(screen.getByText(/n'est défini nulle part/)).toBeInTheDocument();
    fireEvent.click(within(sugg).getByRole("button", { name: "authOf" }));
    await waitFor(() => expect(m.lookup).toHaveBeenLastCalledWith("224connect", "authOf", null, expect.anything()));
    expect(screen.getByLabelText(/Nom : fonction/)).toHaveValue("authOf");
    // Le bouton cliqué disparaît : le focus va au champ, pas au corps de la page.
    expect(screen.getByLabelText(/Nom : fonction/)).toHaveFocus();
    cleanup();
    m.lookup.mockResolvedValueOnce(result({ indexed_files: 0, definitions: [] }));
    render(<CodePanel onSessionLost={vi.fn()} />);
    await search("x");
    expect(await screen.findByTestId("lookup-empty-index")).toHaveTextContent("Index vide");
  });

  it("recherche vide refusée ; erreur affichée ; session perdue → retour à la connexion", async () => {
    const lost = vi.fn();
    render(<CodePanel onSessionLost={lost} />);
    await screen.findByTestId("code-overview");
    expect(screen.getByRole("button", { name: /Chercher/ })).toBeDisabled();
    m.lookup.mockRejectedValueOnce(new ApiError("Trop", 429, { error: "Trop de requêtes" }));
    await search("authOf");
    expect(await screen.findByText("Recherche impossible")).toBeInTheDocument();
    m.lookup.mockRejectedValueOnce(new ApiError("Session", 401, { error: "Session d'administration expirée", admin_session_required: true }));
    await search("query");
    await waitFor(() => expect(lost).toHaveBeenCalled());
  });

  it("champ invalide : erreur reliée au champ", async () => {
    render(<CodePanel onSessionLost={vi.fn()} />);
    const input = await screen.findByLabelText(/Nom : fonction/);
    fireEvent.change(input, { target: { value: "a\u0007b" } });
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(/contrôle/);
  });

  it("formats français : pourcentages jamais arrondis à 100 % ou 0 % à tort, durées avec virgule", () => {
    const sp = (s: string) => s.replace(/\s/g, " ");
    expect(sp(code.pct(10, 10))).toBe("100 %");
    expect(sp(code.pct(999, 1000))).toBe("99,9 %");
    expect(sp(code.pct(9999, 10000))).toBe("99,9 %");
    expect(sp(code.pct(995, 1000))).toBe("99,5 %");
    expect(sp(code.pct(66, 100))).toBe("66 %");
    expect(sp(code.pct(1, 1000))).toBe("< 1 %");
    expect(sp(code.pct(0, 10))).toBe("0 %");
    expect(code.pct(0, 0)).toBe("—");
    expect(code.pct(1, 3)).toMatch(/^33\u00a0%$/);
    expect(sp(code.seconds(15_400))).toBe("15,4 s");
    expect(sp(code.num(113493))).toBe("113 493");
  });

  it("règle du nom recherché : même règle que le serveur", () => {
    expect(code.lookupNameProblem("")).toMatch(/Saisissez/);
    expect(code.lookupNameProblem("a".repeat(201))).toMatch(/200/);
    expect(code.lookupNameProblem("a\u0007b")).toMatch(/contrôle/);
    expect(code.lookupNameProblem("GET /api/x")).toBeNull();
  });
});
