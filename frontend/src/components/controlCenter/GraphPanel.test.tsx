import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projects")>();
  return { ...actual, fetchProjects: vi.fn() };
});
vi.mock("@/lib/graph", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/graph")>();
  return { ...actual, fetchGraphOverview: vi.fn(), fetchEndpoints: vi.fn(), fetchImpact: vi.fn() };
});

import * as pj from "@/lib/projects";
import * as graph from "@/lib/graph";
import { ApiError } from "@/lib/api";
import GraphPanel from "./GraphPanel";

const m = {
  list: vi.mocked(pj.fetchProjects),
  overview: vi.mocked(graph.fetchGraphOverview),
  endpoints: vi.mocked(graph.fetchEndpoints),
  impact: vi.mocked(graph.fetchImpact),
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

const overview = (over: Partial<graph.GraphOverview> = {}): graph.GraphOverview => ({
  project: { slug: "224connect", name: "224Connect" },
  databases: [
    {
      id: "s1",
      name: "base1-coeur",
      kind: "supabase",
      migrations_path: "backend1/database/base1-coeur/supabase/migrations",
      repository: "monorepo",
      last_snapshot_at: "2026-12-25T10:00:00Z",
      counts: { migrations: 322, tables: 366, views: 0, functions: 3209, exposed_functions: 984, policies: 67, triggers: 603, indexes: 704, unmodelled: { do_block: 100 } },
      risky_functions: 0,
      review_functions: 124,
      risky_policies: 0,
      review_policies: 2,
      tables_without_rls: 0,
    },
  ],
  services: [{ name: "@224connect/api-node", endpoints: 1200, auth_required: 900, open: 250, auth_unknown: 50, rate_limited: 800 }],
  table_usages: [{ kind: "read", n: 5000 }, { kind: "write", n: 3000 }],
  risky_functions: [],
  policies_to_review: [{ source: "base1-coeur", table: "public.posts", name: "posts read", command: "SELECT", roles: ["anon"], risk: "review" }],
  listed_max: 100,
  ...over,
});

const ep = (over: Partial<graph.GraphEndpoint> = {}): graph.GraphEndpoint => ({ service: "@224connect/api-node", method: "GET", path: "/v1/posts/:id", auth_required: false, rate_limited: true, handler: "GET /posts/:id", file: "backend1/src/modules/posts/routes.ts", line: 40, tables: 2, db_functions: 1, ...over });

const found = (over: Partial<graph.ImpactFound> = {}): graph.ImpactFound => ({
  found: true,
  target: { kind: "sql_function", label: "fonction public.item_visible (base1-coeur)", qualified: "public.item_visible", source: "base1-coeur", file: "backend1/database/base1-coeur/supabase/migrations/x.sql", line: 17, definitions: 1 },
  endpoints: [
    { method: "POST", path: "/v1/notes", service: "@224connect/api-node", auth: true, certain: true, depth: 1, handler: "POST /notes", file: "backend1/src/modules/notes/routes.ts", via: [] },
    { method: "PUT", path: "/v1/votes", service: "@224connect/api-node", auth: true, certain: true, depth: 2, handler: "PUT /votes", file: "backend1/src/modules/votes/routes.ts", via: ["votesRoutes.requireReadable"] },
    { method: "POST", path: "/internal/rank/top", service: "intelligence", auth: null, certain: false, depth: 3, handler: "top_items", file: "backend2/src/rank/routes.py", via: ["RankingService.page", "RankingService._reader_state"] },
  ],
  direct: [{ id: "d1", label: "votesRoutes.requireReadable", kind: "function", file: "backend1/src/modules/votes/routes.ts", line: 37, depth: 1, certain: true, via: [] }],
  code: [],
  sql_functions: [{ id: "s1", label: "function public.feed", kind: "function", file: "m.sql", line: 3, depth: 1, certain: true, via: [] }],
  views: [],
  policies: [],
  triggers: [],
  referencing_tables: [],
  tables_using: [],
  indexes: 0,
  tests: [{ id: "t1", label: "test_feed", kind: "function", file: "backend2/tests/test_rank.py", line: 9, depth: 2, certain: false, via: [] }],
  totals: { endpoints: 3, direct: 1, code: 0, sql_functions: 1, views: 0, policies: 0, triggers: 0, referencing_tables: 0, tables_using: 0, tests: 1 },
  history: 2,
  migrations: 1,
  stats: { visited: 12, max_depth: 3, truncated: false, by_name_links: 1, ms: 8, graph_ms: 650 },
  ...over,
});

beforeEach(() => {
  m.list.mockResolvedValue({ projects: [item("soulbah", "Soulbah IA", 0), item("224connect", "224Connect")], environments: [...pj.ENVIRONMENTS], exclusions });
  m.overview.mockImplementation(async (slug) => (slug === "224connect" ? overview() : overview({ project: { slug, name: slug }, databases: [], services: [], table_usages: [], policies_to_review: [] })));
  m.endpoints.mockResolvedValue({ project: "224connect", endpoints: [ep(), ep({ method: "POST", path: "/v1/posts", auth_required: true, rate_limited: false })], limited: false });
});
afterEach(() => {
  cleanup();
  // Réponses « Once » non consommées (test en échec) : jamais servies au test suivant.
  vi.resetAllMocks();
});

const analyse = async (name: string, extra: { source?: string; file?: string; line?: string } = {}) => {
  fireEvent.change(await screen.findByLabelText(/^Nom/), { target: { value: name } });
  if (extra.source !== undefined) fireEvent.change(screen.getByLabelText("Base (facultatif)"), { target: { value: extra.source } });
  if (extra.file !== undefined) fireEvent.change(screen.getByLabelText("Fichier (facultatif)"), { target: { value: extra.file } });
  if (extra.line !== undefined) fireEvent.change(screen.getByLabelText("Ligne"), { target: { value: extra.line } });
  await click(screen.getByRole("button", { name: /Analyser l'impact/ }));
};

/** Clic dont la réponse (simulée, déjà résolue) est rendue dans act() : aucune mise à jour hors act. */
const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
  });
};

describe("Graphe (Control Center, CC LOT 4)", () => {
  it("vue d'ensemble : bases relevées (comptes, risques déclarés, non modélisé), services, usages, endpoints", async () => {
    render(<GraphPanel onSessionLost={vi.fn()} />);
    const db = await screen.findByTestId("graph-db-base1-coeur");
    expect(m.overview).toHaveBeenCalledWith("224connect", expect.anything());
    expect(within(db).getByTestId("graph-db-counts")).toHaveTextContent(/322 migration\(s\) · 366 table\(s\) · 0 vue\(s\) · 3 209 fonction\(s\), dont 984 appelable\(s\) par l'API · 67 politique\(s\)/);
    expect(within(db).getByTestId("graph-db-risks")).toHaveTextContent("0 fonction(s) à risque124 fonction(s) à revoir0 politique(s) à risque2 politique(s) à revoir0 table(s) sans RLS");
    expect(within(db).getByText(/Non modélisé \(jamais exécuté\) : 100 do_block/)).toBeInTheDocument();
    expect(screen.getByTestId("graph-risks")).toHaveTextContent("politique « posts read » sur public.posts (SELECT)");
    const rows = within(screen.getByTestId("graph-services")).getAllByRole("row");
    expect(within(rows[1]).getAllByRole("cell").map((c) => c.textContent)).toEqual(["@224connect/api-node", graph.num(1200), "900", "250", "50", "800"]);
    expect(screen.getByTestId("graph-usages")).toHaveTextContent("5 000 lecture · 3 000 écriture");
    const eps = await screen.findByTestId("graph-endpoints");
    expect(within(eps).getAllByRole("listitem")[0]).toHaveTextContent(/GET\/v1\/posts\/:idouvertdébit limité2 table\(s\) · 1 fonction\(s\) SQL/);
    expect(within(eps).getAllByRole("listitem")[1]).toHaveTextContent("authentifié");
  });

  it("filtre des endpoints : envoyé au serveur ; caractères de contrôle refusés", async () => {
    render(<GraphPanel onSessionLost={vi.fn()} />);
    await screen.findByTestId("graph-endpoints");
    const input = screen.getByLabelText("Filtrer par chemin");
    fireEvent.change(input, { target: { value: "posts" } });
    fireEvent.click(screen.getByRole("button", { name: "Filtrer" }));
    await waitFor(() => expect(m.endpoints).toHaveBeenLastCalledWith("224connect", "posts", expect.anything()));
    expect(await screen.findByTestId("graph-endpoints-count")).toHaveTextContent("2 endpoint(s) contenant « posts »");
    fireEvent.change(input, { target: { value: "a\u0001b" } });
    expect(screen.getByRole("button", { name: "Filtrer" })).toBeDisabled();
  });

  it("projet sans base ni endpoint : messages clairs", async () => {
    render(<GraphPanel onSessionLost={vi.fn()} />);
    await screen.findByTestId("graph-db-base1-coeur");
    fireEvent.click(screen.getByTestId("graph-project-soulbah"));
    expect(await screen.findByText(/Aucune base relevée/)).toBeInTheDocument();
    expect(screen.getByText("Aucun endpoint relevé.")).toBeInTheDocument();
  });

  it("analyse d'impact : endpoints (certains, par nom à vérifier, chemin « via »), dépendants, SQL, tests, statistiques", async () => {
    m.impact.mockResolvedValue(found());
    render(<GraphPanel onSessionLost={vi.fn()} />);
    await analyse("item_visible", { source: "base1" });
    expect(m.impact).toHaveBeenCalledWith("224connect", { kind: "function", name: "item_visible", source: "base1", file: undefined, line: undefined }, expect.anything());
    const res = await screen.findByTestId("impact-results");
    expect(within(res).getByTestId("impact-heading")).toHaveTextContent("Si je change fonction public.item_visible (base1-coeur)");
    expect(within(res).getByTestId("impact-summary")).toHaveTextContent("3 endpoint(s) touché(s) (2 certain(s), 1 par nom, à vérifier), 1 dépendant(s) direct(s), 1 fonction(s) SQL, 1 test(s)");
    const items = within(within(res).getByTestId("impact-endpoints")).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent(/POST\/v1\/notesauthentifié.*appel direct/);
    expect(items[1]).toHaveTextContent("via votesRoutes.requireReadable");
    expect(items[2]).toHaveTextContent(/auth\. non reconnuepar nom, à vérifier.*via RankingService\.page ‹ RankingService\._reader_state/);
    expect(within(res).getByTestId("impact-direct")).toHaveTextContent("votesRoutes.requireReadable");
    expect(within(res).getByTestId("impact-sql")).toHaveTextContent("function public.feed");
    expect(within(res).getByTestId("impact-tests")).toHaveTextContent("test_feed");
    expect(within(res).getByTestId("impact-stats")).toHaveTextContent("12 élément(s) parcouru(s), profondeur 3, 1 lien(s) par nom · 2 ancienne(s) définition(s) SQL (redéfinies ou supprimées, non suivies) · 1 instruction(s) de migration");
    expect(screen.getByTestId("impact-status")).toHaveTextContent(graph.impactSummary(found()));
  });

  it("cible ambiguë : candidats listés, l'analyse porte sur celui choisi ; cible introuvable expliquée", async () => {
    m.impact.mockResolvedValueOnce({ found: false, candidates: [{ kind: "code", label: "PgRepo.viewer", name: "PgRepo.viewer", symbol: "11111111-1111-4111-8111-111111111111", file: "a.py", line: 3, source: null }, { kind: "code", label: "Other.viewer", name: "Other.viewer", symbol: "22222222-2222-4222-8222-222222222222", file: "b.py", line: 4, source: null }] });
    m.impact.mockResolvedValueOnce(found({ target: { ...found().target, kind: "code", label: "PgRepo.viewer" } }));
    render(<GraphPanel onSessionLost={vi.fn()} />);
    await analyse("viewer");
    const cands = await screen.findByTestId("impact-candidates");
    expect(cands).toHaveTextContent("« viewer » désigne plusieurs cibles : choisissez (jamais au hasard).");
    await click(within(cands).getByRole("button", { name: "Analyser PgRepo.viewer (a.py:3)" }));
    await waitFor(() => expect(m.impact).toHaveBeenLastCalledWith("224connect", expect.objectContaining({ symbol: "11111111-1111-4111-8111-111111111111" }), expect.anything()));
    expect(await screen.findByTestId("impact-heading")).toHaveTextContent("Si je change PgRepo.viewer");
    m.impact.mockResolvedValueOnce({ found: false, candidates: [] });
    fireEvent.click(screen.getByLabelText("Table ou vue"));
    await analyse("nope");
    expect(await screen.findByTestId("impact-not-found")).toHaveTextContent("« nope » : aucune table de ce nom dans le graphe");
  });

  it("saisie validée avant tout envoi (ligne, caractères de contrôle) ; erreur serveur affichée ; session perdue remontée", async () => {
    const lost = vi.fn();
    render(<GraphPanel onSessionLost={lost} />);
    await analyse("x", { line: "0" });
    expect(screen.getByText("Ligne : Entier positif attendu")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Analyser l'impact/ })).toBeDisabled();
    expect(m.impact).not.toHaveBeenCalled();
    m.impact.mockRejectedValueOnce(new ApiError("Trop de requêtes", 429));
    await analyse("x", { line: "12", file: "src/a.ts" });
    expect(await screen.findByText("Analyse impossible")).toBeInTheDocument();
    expect(m.impact).toHaveBeenCalledWith("224connect", { kind: "function", name: "x", source: undefined, file: "src/a.ts", line: 12 }, expect.anything());
    m.impact.mockRejectedValueOnce(new ApiError("Session d'administration requise", 401, { admin_session_required: true }));
    await analyse("y");
    await waitFor(() => expect(lost).toHaveBeenCalled());
  });

  it("« Actualiser » : vue d'ensemble, endpoints et dernière analyse reposés, sans rien effacer entre-temps", async () => {
    m.impact.mockResolvedValue(found());
    render(<GraphPanel onSessionLost={vi.fn()} />);
    await analyse("item_visible");
    await screen.findByTestId("impact-results");
    const input = screen.getByLabelText("Filtrer par chemin");
    fireEvent.change(input, { target: { value: "posts" } });
    fireEvent.click(screen.getByRole("button", { name: "Filtrer" }));
    await waitFor(() => expect(m.endpoints).toHaveBeenLastCalledWith("224connect", "posts", expect.anything()));
    let release!: () => void;
    m.overview.mockImplementationOnce(() => new Promise((ok) => (release = () => ok(overview()))));
    await click(screen.getByRole("button", { name: "Actualiser le graphe" }));
    // Pendant le rechargement : la vue d'ensemble, l'analyse et le filtre restent affichés.
    expect(screen.getByTestId("graph-overview")).toBeInTheDocument();
    expect(screen.getByTestId("impact-results")).toBeInTheDocument();
    expect(screen.getByLabelText("Filtrer par chemin")).toHaveValue("posts");
    await waitFor(() => expect(m.impact).toHaveBeenCalledTimes(2));
    expect(m.endpoints).toHaveBeenLastCalledWith("224connect", "posts", expect.anything());
    release();
    await waitFor(() => expect(screen.getByRole("button", { name: "Actualiser le graphe" })).toBeEnabled());
    expect(screen.getByTestId("impact-results")).toBeInTheDocument();
  });

  it("vue d'ensemble illisible : l'analyse et les endpoints restent utilisables ; « Réessayer » relance", async () => {
    m.overview.mockRejectedValueOnce(new ApiError("Erreur interne", 500));
    m.impact.mockRejectedValueOnce(new ApiError("Erreur interne", 500)).mockResolvedValueOnce(found());
    render(<GraphPanel onSessionLost={vi.fn()} />);
    expect(await screen.findByText("Graphe illisible")).toBeInTheDocument();
    expect(await screen.findByTestId("graph-endpoints")).toBeInTheDocument();
    await analyse("item_visible");
    expect(await screen.findByText("Analyse impossible")).toBeInTheDocument();
    const retry = within(screen.getByText("Analyse impossible").closest("div")!.parentElement!).getByRole("button", { name: /Réessayer/ });
    await click(retry);
    expect(await screen.findByTestId("impact-results")).toBeInTheDocument();
    expect(m.impact).toHaveBeenCalledTimes(2);
  });

  it("champs Fichier et Ligne cachés (table) : ils ne bloquent pas l'analyse et ne sont pas envoyés", async () => {
    m.impact.mockResolvedValue(found({ target: { ...found().target, kind: "table", label: "table public.posts" } }));
    render(<GraphPanel onSessionLost={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Ligne"), { target: { value: "0" } });
    expect(screen.getByText("Ligne : Entier positif attendu")).toBeInTheDocument();
    expect(screen.getByLabelText("Ligne")).toHaveAttribute("aria-describedby", "graph-impact-line-error");
    fireEvent.click(screen.getByLabelText("Table ou vue"));
    expect(screen.queryByText("Ligne : Entier positif attendu")).toBeNull();
    await analyse("posts");
    await waitFor(() => expect(m.impact).toHaveBeenCalledWith("224connect", { kind: "table", name: "posts", source: undefined, file: undefined, line: undefined }, expect.anything()));
  });

  it("candidats sans symbole (tables, autre base) : reposés par nom exact et base ; base sans la cible expliquée", async () => {
    m.impact.mockResolvedValueOnce({
      found: false,
      note: "other_source",
      candidates: [
        { kind: "table", label: "table public.posts (base1-coeur)", name: "public.posts", symbol: null, file: "m1.sql", line: 2, source: "base1-coeur" },
        { kind: "table", label: "table public.posts (base2-activite)", name: "public.posts", symbol: null, file: "m2.sql", line: 5, source: "base2-activite" },
      ],
    });
    m.impact.mockResolvedValueOnce(found({ target: { ...found().target, kind: "table", label: "table public.posts (base2-activite)" } }));
    render(<GraphPanel onSessionLost={vi.fn()} />);
    fireEvent.click(await screen.findByLabelText("Table ou vue"));
    await analyse("posts", { source: "base9" });
    expect(await screen.findByTestId("impact-other-source")).toHaveTextContent("Aucune table « posts » dans la base « base9 » ; présente ailleurs");
    await click(screen.getByRole("button", { name: "Analyser table public.posts (base2-activite) (m2.sql:5) — base base2-activite" }));
    await waitFor(() => expect(m.impact).toHaveBeenLastCalledWith("224connect", { kind: "table", name: "public.posts", source: "base2-activite" }, expect.anything()));
    expect(await screen.findByTestId("impact-heading")).toHaveTextContent("Si je change table public.posts (base2-activite)");
  });

  it("listes coupées : nombres complets affichés ; tables qui appellent la cible à part des clés étrangères", async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ id: `c${i}`, label: `f${i}`, kind: "function", file: "a.ts", line: i + 1, depth: 2, certain: true, via: [] }));
    const using = [{ id: "tu", label: "table public.orders", kind: "sql_table", file: "m.sql", line: 9, depth: 1, certain: true, via: [] }];
    m.impact.mockResolvedValue(found({ code: many, tables_using: using, totals: { ...found().totals, code: 812, tables_using: 1, endpoints: 900 } }));
    render(<GraphPanel onSessionLost={vi.fn()} />);
    await analyse("item_visible");
    const res = await screen.findByTestId("impact-results");
    expect(within(res).getByTestId("impact-code")).toHaveTextContent(`Code (100 sur ${graph.num(812)})`);
    expect(within(res).getByTestId("impact-code")).toHaveTextContent("712 autre(s) non affiché(s)");
    expect(within(res).getByTestId("impact-endpoints")).toHaveTextContent("Endpoints touchés (3 sur 900)");
    expect(within(res).getByTestId("impact-tables-using")).toHaveTextContent("table public.orders");
    expect(within(res).getByTestId("impact-summary")).toHaveTextContent(`900 endpoint(s) touché(s) (dont au moins 1 par nom, à vérifier), 1 dépendant(s) direct(s), ${graph.num(812)} élément(s) de code`);
    expect(within(res).getByTestId("impact-summary")).toHaveTextContent("1 table(s) qui l'appellent (défaut, contrainte)");
  });

  it("vue d'ensemble : politiques à risque et à revoir séparées ; listes coupées signalées", async () => {
    const fns = Array.from({ length: 100 }, (_, i) => ({ source: "base1-coeur", schema: "public", name: `f${i}`, args: "", risk: i < 3 ? "risky" : "review", exposed_via_api: true }));
    m.overview.mockResolvedValue(overview({ risky_functions: fns }));
    render(<GraphPanel onSessionLost={vi.fn()} />);
    expect(await screen.findByTestId("graph-risks-limited")).toHaveTextContent("Listes coupées aux 100 premiers éléments");
    expect(screen.getByTestId("graph-risks")).toHaveTextContent("à revoirpublic.f99()");
  });

  it("changement de projet : l'analyse affichée est celle du projet choisi", async () => {
    m.impact.mockResolvedValue(found());
    render(<GraphPanel onSessionLost={vi.fn()} />);
    await analyse("item_visible");
    await screen.findByTestId("impact-results");
    fireEvent.click(screen.getByTestId("graph-project-soulbah"));
    await screen.findByText(/Aucune base relevée/);
    expect(screen.queryByTestId("impact-results")).toBeNull();
    expect(screen.getByLabelText(/^Nom/)).toHaveValue("");
  });

  it("formulaires de recherche nommés ; nombre d'endpoints annoncé", async () => {
    render(<GraphPanel onSessionLost={vi.fn()} />);
    expect(await screen.findByRole("search", { name: "Analyse d'impact" })).toBeInTheDocument();
    expect(screen.getByRole("search", { name: "Filtrer les endpoints" })).toBeInTheDocument();
    expect(await screen.findByTestId("graph-endpoints-count")).toHaveAttribute("role", "status");
  });
});

describe("lib/graph", () => {
  it("paramètres de l'analyse : vides omis, identifiant prioritaire", () => {
    expect(graph.impactParams({ kind: "function", name: " f ", source: "", file: " a.ts ", line: 3 }).toString()).toBe("kind=function&name=f&file=a.ts&line=3");
    expect(graph.impactParams({ kind: "table", name: "t", symbol: "abc" }).toString()).toBe("symbol=abc");
  });
  it("authentification déclarée et contrôles de saisie", () => {
    expect(graph.authLabel(true).text).toBe("authentifié");
    expect(graph.authLabel(false).tone).toBe("warning");
    expect(graph.authLabel(null).text).toBe("auth. non reconnue");
    expect(graph.textProblem("", true)).toBeNull();
    expect(graph.textProblem("")).toBe("Saisissez un nom");
    expect(graph.textProblem("x".repeat(201))).toBe("200 caractères au plus");
    expect(graph.lineProblem("")).toBeNull();
    expect(graph.lineProblem("12")).toBeNull();
    expect(graph.lineProblem("1.5")).toBe("Entier positif attendu");
  });
});
