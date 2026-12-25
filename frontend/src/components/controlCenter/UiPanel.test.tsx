import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projects")>();
  return { ...actual, fetchProjects: vi.fn() };
});
vi.mock("@/lib/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ui")>();
  return { ...actual, fetchUiOverview: vi.fn(), fetchUiRoutes: vi.fn(), fetchUiScreen: vi.fn(), fetchUiFlow: vi.fn() };
});

import * as pj from "@/lib/projects";
import * as ui from "@/lib/ui";
import { ApiError } from "@/lib/api";
import UiPanel from "./UiPanel";

const m = {
  list: vi.mocked(pj.fetchProjects),
  overview: vi.mocked(ui.fetchUiOverview),
  routes: vi.mocked(ui.fetchUiRoutes),
  screen: vi.mocked(ui.fetchUiScreen),
  flow: vi.mocked(ui.fetchUiFlow),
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
  repositories: Array.from({ length: repos }, (_, i) => ({ id: `r${i}`, name: "atelier", location: "C:\\atelier", access: "read_only", vcs: "none", authorized: true, last_indexed_at: null })),
  environments: [],
  last_scan: null,
});

const overview = (over: Partial<ui.UiOverview> = {}): ui.UiOverview => ({
  project: { slug: "atelier", name: "Atelier" },
  surfaces: [
    { id: "s1", name: "@atelier/web", kind: "web", pages: 120, redirects: 2, unresolved: 1, auth_required: 80, anonymous_only: 3, with_permission: 4, api_calls: 600, api_unmatched: 12, navigation_calls: 300, links: 900, navigations: 450 },
    { id: "s2", name: "@atelier/console", kind: "admin", pages: 30, redirects: 0, unresolved: 0, auth_required: 0, anonymous_only: 0, with_permission: 25, api_calls: 200, api_unmatched: 0, navigation_calls: 40, links: 210, navigations: 35 },
  ],
  endpoints: { total: 900, called_from_ui: 700, not_called_from_ui: 200 },
  unmatched_calls: [{ method: "GET", path: "/v1/legacy/:*", callee: "call", file: "web/src/api/legacy.ts", line: 9, surface: "@atelier/web" }],
  listed_max: 50,
  ...over,
});

const route = (over: Partial<ui.UiRouteListed> = {}): ui.UiRouteListed => ({
  id: "r1",
  surface: "@atelier/web",
  surface_kind: "web",
  path: "/boutique/:ref",
  role: "page",
  screen: "ShopPage",
  screen_file: "web/src/pages/shop/ShopPages.tsx",
  screen_line: 40,
  declared_in: { file: "web/src/App.tsx", line: 210 },
  auth_required: null,
  permissions: [],
  guards: [],
  layouts: ["Layout"],
  lazy: true,
  redirect_to: null,
  endpoints: 3,
  navigations: 2,
  ...over,
});

const endpoint = (over: Partial<ui.UiEndpoint> = {}): ui.UiEndpoint => ({
  method: "GET",
  path: "/v1/shops/:ref",
  service: "@atelier/api",
  auth_required: false,
  handler: { file: "api/src/modules/shops/routes.ts", line: 77 },
  call: { file: "web/src/api/shops.ts", line: 31 },
  via: [
    { name: "ShopPage", file: "web/src/pages/shop/ShopPages.tsx" },
    { name: "useShop", file: "web/src/api/shops.ts" },
  ],
  match: ["exact"],
  tables: [{ name: "public.shops", usage: "reads", source: "base-a", defined_in: { file: "api/db/migrations/001_shops.sql", line: 3 } }],
  sql_functions: [{ name: "public.shop_view", source: "base-a", defined_in: { file: "api/db/migrations/002_view.sql", line: 1 } }],
  backend_files: ["api/src/core/hydrate.ts"],
  ...over,
});

const step = (position: number, over: Partial<ui.UiFlowStep> = {}): ui.UiFlowStep => {
  const { endpoints: _n, navigations: _v, ...r } = route();
  return { ...r, id: `st${position}`, position, matched_on: { path: ["boutique"], screen: ["shop"], file: [] }, entered_from: [], leads_to: [], endpoints: [endpoint()], ...over };
};

const flow = (over: Partial<ui.UiFlowFound> = {}): ui.UiFlowFound => ({
  found: true,
  project: { slug: "atelier" },
  query: { text: "boutique shop", terms: ["boutique", "shop"], forms: ["boutique", "boutiques", "shop", "shops"] },
  totals: { steps: 2, matched: 2, endpoints: 2, tables: 1, files: 6 },
  listed_max: { steps: 60, files_per_group: 300 },
  steps: [
    step(1, { path: "/boutiques", screen: "ShopsPage", leads_to: [2] }),
    step(2, {
      entered_from: [1],
      auth_required: true,
      permissions: ["shops.manage"],
      guards: [{ name: "RequireLogin", kind: "component", source: "parent", values: [], auth: "required" }],
      endpoints: [endpoint({ method: "PATCH", path: "/v1/shops/:id", match: ["suffix", "ambiguous"], auth_required: true })],
    }),
  ],
  around: [{ surface: "@atelier/web", path: "/panier", screen: "CartPage", screen_file: "web/src/pages/CartPage.tsx", relation: "links_to", step: 2 }],
  files: { screens: ["web/src/pages/shop/ShopPages.tsx"], ui_code: ["web/src/api/shops.ts"], api_handlers: ["api/src/modules/shops/routes.ts"], backend: ["api/src/core/hydrate.ts"], migrations: ["api/db/migrations/001_shops.sql", "api/db/migrations/002_view.sql"] },
  ...over,
});

beforeEach(() => {
  m.list.mockResolvedValue({ projects: [item("soulbah", "Soulbah IA", 0), item("atelier", "Atelier")], environments: [...pj.ENVIRONMENTS], exclusions });
  m.overview.mockImplementation(async (slug) => (slug === "atelier" ? overview() : overview({ project: { slug, name: slug }, surfaces: [], endpoints: { total: 0, called_from_ui: 0, not_called_from_ui: 0 }, unmatched_calls: [] })));
  m.routes.mockResolvedValue({ project: { slug: "atelier" }, total: 2, listed_max: 500, routes: [route(), route({ id: "r2", path: "/ancien", role: "redirect", screen: null, redirect_to: "/boutiques", endpoints: 0, navigations: 0 })] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
  });
};

const ask = async (text: string) => {
  fireEvent.change(await screen.findByLabelText(/Mots du parcours/), { target: { value: text } });
  await click(screen.getByRole("button", { name: /Reconstituer/ }));
};

describe("Écrans et parcours (Control Center, CC LOT 5)", () => {
  it("vue d'ensemble : interfaces (pages, accès, appels sans endpoint), endpoints appelés ; projet avec dépôt choisi par défaut", async () => {
    render(<UiPanel onSessionLost={vi.fn()} />);
    const table = await screen.findByTestId("ui-surfaces");
    expect(m.overview).toHaveBeenCalledWith("atelier", expect.anything());
    expect(within(table).getByText("@atelier/web")).toBeInTheDocument();
    expect(within(table).getByText("@atelier/console")).toBeInTheDocument();
    expect(screen.getByTestId("ui-endpoints-called")).toHaveTextContent("700 sur 900 (200 jamais appelé(s)");
    expect(screen.getByTestId("ui-unmatched")).toHaveTextContent("GET /v1/legacy/:*");
    expect(screen.getByTestId("ui-unmatched")).toHaveTextContent("web/src/api/legacy.ts:9");
  });

  it("routes : accès relevé, redirection, détail d'un écran (endpoints, chaîne, gestionnaire, tables, navigation)", async () => {
    m.screen.mockResolvedValue({ found: true, route: route(), endpoints: [endpoint()], navigates_to: [{ surface: "@atelier/web", path: "/panier", screen: "CartPage" }], reached_from: [{ surface: "@atelier/web", path: "/boutiques", screen: "ShopsPage" }] });
    render(<UiPanel onSessionLost={vi.fn()} />);
    const list = await screen.findByTestId("ui-routes");
    expect(within(list).getByText("aucun contrôle relevé")).toBeInTheDocument();
    expect(within(list).getByText("redirige vers /boutiques")).toBeInTheDocument();
    await click(within(list).getByRole("button", { name: "Détail de l'écran /boutique/:ref" }));
    const detail = await screen.findByTestId("ui-screen");
    expect(m.screen).toHaveBeenCalledWith("atelier", "@atelier/web", "/boutique/:ref", expect.anything());
    await waitFor(() => expect(within(detail).getByText("GET /v1/shops/:ref")).toBeInTheDocument());
    expect(detail).toHaveTextContent("ShopPage › useShop");
    expect(detail).toHaveTextContent("api/src/modules/shops/routes.ts:77");
    expect(detail).toHaveTextContent("public.shops (lecture)");
    expect(detail).toHaveTextContent("mène à : /panier");
    expect(detail).toHaveTextContent("route déclarée en web/src/App.tsx:210");
  });

  it("filtre des routes : invalide refusé, valide transmis ; filtre par interface", async () => {
    render(<UiPanel onSessionLost={vi.fn()} />);
    await screen.findByTestId("ui-routes");
    fireEvent.change(screen.getByLabelText(/Filtrer par chemin, écran ou fichier/), { target: { value: "a\u0001b" } });
    expect(screen.getByText("Caractères de contrôle interdits")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Filtrer" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Filtrer par chemin, écran ou fichier/), { target: { value: "boutique" } });
    await click(screen.getByRole("button", { name: "Filtrer" }));
    await waitFor(() => expect(m.routes).toHaveBeenLastCalledWith("atelier", "boutique", null, expect.anything()));
    await click(screen.getByRole("button", { name: "console" }));
    await waitFor(() => expect(m.routes).toHaveBeenLastCalledWith("atelier", "boutique", "@atelier/console", expect.anything()));
  });

  it("parcours : étapes ordonnées, accès et permission, règle de correspondance signalée, autour, fichiers par couche", async () => {
    m.flow.mockResolvedValue(flow());
    render(<UiPanel onSessionLost={vi.fn()} />);
    await ask("  boutique shop ");
    expect(m.flow).toHaveBeenCalledWith("atelier", "boutique shop", expect.anything());
    const res = await screen.findByTestId("ui-flow-results");
    expect(screen.getByTestId("ui-flow-summary")).toHaveTextContent("2 étape(s), 2 endpoint(s), 1 table(s), 6 fichier(s)");
    expect(screen.getByTestId("ui-flow-status")).toHaveTextContent("2 étape(s)");
    const s1 = within(res).getByTestId("ui-flow-step-1");
    expect(s1).toHaveTextContent("/boutiques");
    expect(s1).toHaveTextContent("mène à l'étape 2");
    const s2 = within(res).getByTestId("ui-flow-step-2");
    expect(s2).toHaveTextContent("connexion exigée");
    expect(s2).toHaveTextContent("permission « shops.manage »");
    expect(s2).toHaveTextContent("par RequireLogin (route parente)");
    expect(s2).toHaveTextContent("atteint depuis l'étape 1");
    expect(s2).toHaveTextContent("fin du chemin, ambigu — à vérifier");
    expect(screen.getByTestId("ui-flow-around")).toHaveTextContent("/panier");
    expect(screen.getByTestId("ui-flow-files-migrations")).toHaveTextContent("Migrations des tables et fonctions SQL (2)");
    expect(screen.getByTestId("ui-flow-files-backend")).toHaveTextContent("api/src/core/hydrate.ts");
  });

  it("parcours introuvable : message explicite ; saisie invalide refusée sans appel", async () => {
    m.flow.mockResolvedValue({ found: false, query: { text: "zzz", terms: ["zzz"] }, steps: [], around: [] });
    render(<UiPanel onSessionLost={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText(/Mots du parcours/), { target: { value: "x".repeat(121) } });
    expect(screen.getByText("120 caractères au plus")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Reconstituer/ })).toBeDisabled();
    await ask("zzz");
    expect(await screen.findByTestId("ui-flow-not-found")).toHaveTextContent("« zzz » : aucune page ne porte ces mots");
  });

  it("session perdue pendant un parcours : remontée ; autre erreur : affichée avec nouvel essai", async () => {
    const lost = vi.fn();
    m.flow.mockRejectedValueOnce(new ApiError("Session d'administration requise", 401, { admin_session_required: true }));
    render(<UiPanel onSessionLost={lost} />);
    await ask("boutique");
    await waitFor(() => expect(lost).toHaveBeenCalled());
    m.flow.mockRejectedValueOnce(new ApiError("panne", 500));
    await ask("panier");
    expect(await screen.findByText("Parcours impossible à reconstituer")).toBeInTheDocument();
  });

  it("changer de projet : nouvelle vue d'ensemble, parcours précédent effacé", async () => {
    m.flow.mockResolvedValue(flow());
    render(<UiPanel onSessionLost={vi.fn()} />);
    await ask("boutique");
    await screen.findByTestId("ui-flow-results");
    await click(screen.getByTestId("ui-project-soulbah"));
    await waitFor(() => expect(m.overview).toHaveBeenLastCalledWith("soulbah", expect.anything()));
    expect(screen.queryByTestId("ui-flow-results")).not.toBeInTheDocument();
    expect(await screen.findByText(/Aucune interface relevée/)).toBeInTheDocument();
  });
});
