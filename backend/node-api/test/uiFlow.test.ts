// CC LOT 5 — UI / User Flow Intelligence : extraction des routes et des appels, rapprochement avec les endpoints,
// navigation, parcours. Noms inventés (aucun projet réel).
import { describe, expect, it } from "vitest";
import { languageFor } from "../src/projects/codeIndex/indexer";
import { buildRepoContext, SymbolResolver, type IndexedFile } from "../src/projects/codeIndex/resolve";
import { extractTypeScript } from "../src/projects/codeIndex/tsExtractor";
import { pathPattern } from "../src/projects/codeIndex/uiExtract";
import { buildApiModel } from "../src/projects/graph/apiModel";
import { buildUiModel, literalHits, matchScore, routeKey, type UiComponentRef } from "../src/projects/graph/uiModel";
import { termVariants, wordsOf } from "../src/projects/graph/uiQuery";

const ui = (path: string, text: string) => extractTypeScript(path, text).ui;
const callsOf = (path: string, text: string) => (ui(path, text)?.calls ?? []).map((c) => `${c.kind} ${c.callee} ${c.method ?? "-"} ${c.path}${c.flags.length ? ` [${c.flags.join(",")}]` : ""}`);

/** Mini-dépôt : extraction, identifiants déterministes, résolution, puis modèle d'API et modèle des écrans. */
function project(files: Record<string, string>, components: UiComponentRef[]) {
  const indexed: IndexedFile[] = [];
  for (const [p, text] of Object.entries(files)) {
    const f: IndexedFile = { id: `file:${p}`, repositoryId: "r1", repositoryName: "repo", path: p, language: languageFor(p)!, size: text.length, sha256: null, lineCount: text.split("\n").length, state: "indexed", reason: null, extraction: extractTypeScript(p, text), symbolIds: new Map() };
    for (const s of f.extraction!.symbols) f.symbolIds.set(s.local, `${p}#${s.local}`);
    indexed.push(f);
  }
  const resolver = new SymbolResolver(new Map([["r1", buildRepoContext(indexed, [])]]), indexed);
  const refs: { from_symbol_id: string; to_symbol_id: string | null; kind: string; line: number }[] = [];
  const written = new Set<string>();
  for (const f of indexed) {
    for (const id of f.symbolIds.values()) written.add(id);
    for (const r of f.extraction!.refs) {
      const from = f.symbolIds.get(r.from);
      if (from) refs.push({ from_symbol_id: from, to_symbol_id: resolver.resolve(f, r), kind: r.kind, line: r.line });
    }
  }
  const api = buildApiModel(indexed, resolver, components.map((c) => ({ id: c.id, name: c.name, repositoryId: "r1", path: c.path! })));
  const model = buildUiModel({ files: indexed, resolver, components, endpoints: api.endpoints, refs, written });
  const route = (surface: string, path: string) => model.routes.find((r) => r.surface === surface && r.path === path);
  const linksOf = (surface: string, path: string) =>
    model.links
      .filter((l) => l.route === routeKey(surface, path))
      .map((l) => `${api.endpoints[l.endpoint].method} ${api.endpoints[l.endpoint].path}`)
      .sort();
  const navsOf = (surface: string, path: string) =>
    model.navigations
      .filter((n) => n.route === routeKey(surface, path))
      .map((n) => n.target.split("\u0000")[1])
      .sort();
  return { model, api, route, linksOf, navsOf };
}

const COMPONENTS: UiComponentRef[] = [
  { id: "c-web", name: "@atelier/web", kind: "frontend", repositoryId: "r1", path: "web" },
  { id: "c-console", name: "@atelier/console", kind: "frontend", repositoryId: "r1", path: "console" },
  { id: "c-api", name: "@atelier/api", kind: "backend", repositoryId: "r1", path: "api" },
];

describe("chemins : motif d'un appel", () => {
  it("requête retirée, suffixe dynamique, base dynamique, segment masqué, fichier statique refusé", () => {
    expect(pathPattern(["/v1/notes?x=1"])).toEqual({ path: "/v1/notes", flags: [] });
    expect(pathPattern(["/v1/notes/", null, ""])).toEqual({ path: "/v1/notes/:*", flags: [] });
    expect(pathPattern([null, "/v1/notes"])?.flags).toContain("based");
    expect(pathPattern(["/v1/notes", null])?.flags).toContain("tail");
    expect(pathPattern(["/logo.png"])).toBeNull();
    expect(pathPattern(["notes"])).toBeNull();
    // Faux jeton (assemblé ici, jamais écrit en clair) : le segment est masqué.
    const fake = ["sk", "live", "ABCDEFGHIJKLMNOPQRSTUVWX1234"].join("_");
    expect(pathPattern([`/v1/hook/${fake}`])?.path).toBe("/v1/hook/[masqué]");
  });

  it("score : littéral > paramètre ; « * » moins fort qu'une route exacte ; au moins un littéral commun exigé", () => {
    const segs = (p: string) => p.split("/").filter(Boolean).map((s) => (s === "*" ? { splat: true as const } : s.startsWith(":") ? { param: true as const } : { lit: s }));
    expect(matchScore(segs("/v1/notes/:id"), ["v1", "notes", null])).toBeGreaterThan(matchScore(segs("/v1/:kind/:id"), ["v1", "notes", null]));
    expect(matchScore(segs("/*"), [])).toBeLessThan(0);
    expect(matchScore(segs("/"), [])).toBe(0);
    expect(literalHits(segs("/:kind/:id"), ["profil", "creer"])).toBe(0);
    expect(literalHits(segs("/v1/notes/:id"), ["v1", "notes", null])).toBe(2);
  });
});

describe("extraction : appels, liens, préfixes", () => {
  it("segment dynamique = appel ; paramètre qui continue le chemin = préfixe ; fabrique transmise = relais", () => {
    const x = ui(
      "console/src/lib/http.ts",
      `export async function consoleRequest(path, init = {}) { return fetch(\`\${baseUrl}/console/v1\${path}\`, init); }
export function usePaged(key, path) { return useInfiniteQuery({ queryKey: key, queryFn: ({ pageParam }) => consoleRequest(path(pageParam)) }); }
export const useNote = (id) => useQuery({ queryFn: () => call(apiPath\`/v1/notes/\${id}\`, typed()) });
export const withBase = (p) => \`/api\${p}\`;`,
    )!;
    expect(x.prefixers.map((p) => `${p.from} ${p.prefix}`)).toEqual(["consoleRequest /console/v1"]);
    expect(x.forwarders.map((f) => `${f.from} → ${f.callee}`)).toEqual(["usePaged → consoleRequest"]);
    expect(x.calls.map((c) => `${c.callee} ${c.path}`)).toEqual(["call /v1/notes/:*"]);
  });

  it("fabrique de chemin passée en argument (jamais pour une méthode de tableau) ; méthode déclarée", () => {
    expect(
      callsOf(
        "console/src/api/notes.ts",
        `export const useNotes = (q) => usePaged(['notes', q], (cursor) => '/notes' + qs({ q, cursor }), noteSchema);
export const urls = (items) => items.map((n) => '/v1/never/' + n.id);
export const create = (b) => call('/v1/notes', typed(), { method: 'POST', body: b });`,
      ),
    ).toEqual(["call usePaged - /notes [tail]", "call return - /notes [tail]", "call return - /v1/never/:*", "call call POST /v1/notes"]);
  });

  it("liens : condition, constante locale, objet { pathname }, objet { path } hors route, chemin rendu", () => {
    const calls = callsOf(
      "web/src/pages/notes/NoteParts.tsx",
      `export function NoteLink({ n, isNew, done }) {
  const nav = useNavigate();
  const to = done ? '/notes/archives' : '/notes/en-cours';
  return <><Link to={isNew ? '/notes/nouvelle' : \`/notes/\${n.id}\`}>a</Link><Link to={to}>b</Link><Link to={{ pathname: '/aide' }}>c</Link><button onClick={() => nav('/notes')}>d</button></>;
}
export function openTarget(n) { return { kind: 'open', path: \`/carnets/\${n.book}\` }; }
export const tabs = [{ path: '/jamais', element: <Hidden /> }];
export function bookPath(id) { return \`/carnets/\${id}?onglet=infos\`; }`,
    );
    expect(calls).toEqual(
      expect.arrayContaining([
        "link Link - /notes/nouvelle",
        "link Link - /notes/:*",
        "link Link - /notes/archives",
        "link Link - /notes/en-cours",
        "link Link - /aide",
        "call nav - /notes",
        "call path - /carnets/:*",
        "call return - /carnets/:*",
      ]),
    );
    expect(calls.some((c) => c.includes("/jamais"))).toBe(false);
  });
});

const WEB_APP = `import { Routes, Route, Navigate } from 'react-router-dom';
import { Shell } from './Shell';
import { HomePage } from './pages/HomePage';
import { RequireMember } from './auth/RequireMember';
import { Can } from './auth/Can';
const NotesPage = lazy(() => import('./pages/notes/NotesPage').then((m) => ({ default: m.NotesPage })));
import { NotePage } from './pages/notes/NotePage';
import { Settings } from './pages/Settings';
import { SignIn } from './auth/SignIn';
import { GuestOnly } from './auth/GuestOnly';
const member = (tier, page) => <RequireMember tier={tier}>{page}</RequireMember>;
export function App() {
  return (
    <Routes>
      <Route path="/" element={<Shell />}>
        <Route index element={<HomePage />} />
        <Route path="notes" element={<NotesPage />} />
        <Route path="notes/:id" element={<Can permission="notes.read"><NotePage /></Can>} />
        <Route path="atelier/:spaceId" element={member('write', <NotePage />)} />
        <Route path="reglages/*" element={<Settings />} />
        <Route path="connexion" element={<GuestOnly><SignIn /></GuestOnly>} />
        <Route path="ancien" element={<Navigate to="/notes" replace />} />
      </Route>
      <Route path="*" element={<HomePage />} />
    </Routes>
  );
}`;

const FILES: Record<string, string> = {
  "web/src/App.tsx": WEB_APP,
  "web/src/Shell.tsx": "export function Shell() { return <Outlet />; }",
  "web/src/auth/RequireMember.tsx": "export function RequireMember({ tier, children }) { return children; }",
  "web/src/auth/Can.tsx": "export function Can({ permission, children }) { return children; }",
  "web/src/auth/GuestOnly.tsx": "export function GuestOnly({ children }) { return children; }",
  "web/src/auth/SignIn.tsx": "export function SignIn() { return <form />; }",
  "web/src/pages/HomePage.tsx": "export function HomePage() { return <Link to=\"/notes\">notes</Link>; }",
  "web/src/pages/Settings.tsx": "import { Routes, Route } from 'react-router-dom';\nexport function Settings() { return <Routes><Route path=\"profil\" element={<Profile />} /></Routes>; }\nfunction Profile() { return null; }",
  "web/src/pages/notes/NotesPage.tsx": "import { useNotes } from '../../api/notes';\nexport function NotesPage() { const q = useNotes(); return <Link to={`/notes/${q.id}`}>x</Link>; }",
  "web/src/pages/notes/NotePage.tsx": "import { useNote, useSaveNote } from '../../api/notes';\nimport { HomePage } from '../HomePage';\nexport function NotePage({ id }) { useNote(id); useSaveNote(id); withFrom('/connexion'); withFrom('/membre/ajout'); return <><HomePage /><Link to={`/notes/${id}`}>autre</Link></>; }",
  "web/src/api/notes.ts":
    "export const useNotes = () => useQuery({ queryFn: () => call('/v1/notes' + qs({ limit: 20 }), typed()) });\nexport const useNote = (id) => useQuery({ queryFn: () => call(apiPath`/v1/notes/${id}`, typed()) });\nexport const useSaveNote = (id) => useMutation({ mutationFn: (b) => call(apiPath`/v1/notes/${id}`, typed(), { method: 'PATCH', body: b }) });\nexport const dropAll = () => call('/', typed());",
  "console/src/App.tsx":
    "import { Routes, Route } from 'react-router-dom';\nimport { NotesAdmin } from './NotesAdmin';\nexport function ConsoleApp() { return <Routes><Route path=\"/notes\" element={<NotesAdmin />} /></Routes>; }",
  "console/src/lib/http.ts": "export async function consoleRequest(path, init = {}) { return fetch(`${baseUrl}/console/v1${path}`, init); }\nexport function usePaged(key, path) { return useInfiniteQuery({ queryKey: key, queryFn: ({ pageParam }) => consoleRequest(path(pageParam)) }); }",
  "console/src/NotesAdmin.tsx": "import { usePaged, consoleRequest } from './lib/http';\nexport function NotesAdmin() { usePaged(['n'], (cursor) => '/notes' + qs({ cursor })); consoleRequest(`/notes/${'x'}/lock`, { method: 'POST' }); return null; }",
  "api/src/app.ts": "import Fastify from 'fastify';\nimport { notesRoutes } from './notes';\nimport { consoleRoutes } from './console';\nconst app = Fastify();\napp.register(notesRoutes, { prefix: '/v1' });\napp.register(consoleRoutes, { prefix: '/console/v1' });\napp.get('/:kind/:id', async () => 1);\napp.get('/', async () => 1);",
  "api/src/notes.ts": "export async function notesRoutes(app) {\n  app.get('/notes', async () => []);\n  app.get('/notes/:id', async () => ({}));\n  app.patch('/notes/:id', async () => ({}));\n}",
  "api/src/console.ts": "export async function consoleRoutes(app) {\n  app.get('/notes', async () => []);\n  app.post('/notes/:id/lock', async () => ({}));\n}",
};

describe("modèle des écrans : routes, écrans, contrôles d'accès", () => {
  const p = project(FILES, COMPONENTS);
  const WEB = p.model.surfaces.find((s) => s.name === "@atelier/web")!.key;
  const CONSOLE = p.model.surfaces.find((s) => s.name === "@atelier/console")!.key;

  it("interfaces : un frontend par composant qui porte un arbre de routes ; le backend n'en est pas une", () => {
    expect(p.model.surfaces.map((s) => `${s.name} ${s.kind}`).sort()).toEqual(["@atelier/console admin", "@atelier/web web"]);
  });

  it("chemins complets (imbriqués, index, gabarit sans chemin, attrape-tout, routes descendantes d'un écran) et redirection", () => {
    const paths = p.model.routes.filter((r) => r.surface === WEB).map((r) => `${r.role} ${r.path} ${r.screenName ?? "-"}`).sort();
    expect(paths).toEqual(
      expect.arrayContaining([
        "page / HomePage",
        "page /notes NotesPage",
        "page /notes/:id NotePage",
        "page /atelier/:spaceId NotePage",
        "page /reglages/* Settings",
        "page /reglages/profil Profile",
        "page /connexion SignIn",
        "redirect /ancien -",
        "page /* HomePage",
      ]),
    );
    expect(p.route(WEB, "/ancien")?.redirect).toBe("/notes");
  });

  it("écran chargé à la demande résolu vers son fichier ; déclaration pointée à sa ligne", () => {
    const r = p.route(WEB, "/notes")!;
    expect(r.screenPath).toBe("web/src/pages/notes/NotesPage.tsx");
    expect(r.lazy).toBe(true);
    expect(r.declPath).toBe("web/src/App.tsx");
    expect(WEB_APP.split("\n")[r.declLine - 1]).toContain('path="notes"');
  });

  it("gardes : permission d'un composant, fonction enveloppante (valeur littérale), visiteurs non connectés, aucune", () => {
    expect(p.route(WEB, "/notes/:id")).toMatchObject({ authRequired: true, permissions: ["notes.read"] });
    const atelier = p.route(WEB, "/atelier/:spaceId")!;
    expect(atelier.authRequired).toBe(true);
    expect(atelier.permissions).toEqual(["write"]);
    expect(atelier.guards.map((g) => g.name)).toEqual(["member → RequireMember"]);
    expect(p.route(WEB, "/connexion")?.authRequired).toBe(false);
    expect(p.route(WEB, "/notes")?.authRequired).toBeNull();
  });

  it("appels d'API reliés aux endpoints à chemin complet (méthode, paramètre), à travers les crochets", () => {
    expect(p.linksOf(WEB, "/notes")).toEqual(["GET /v1/notes"]);
    expect(p.linksOf(WEB, "/notes/:id")).toEqual(["GET /v1/notes/:id", "PATCH /v1/notes/:id"]);
  });

  it("console : préfixe de l'utilitaire de requête appliqué, aussi à travers une fabrique de chemin transmise", () => {
    expect(p.linksOf(CONSOLE, "/notes")).toEqual(["GET /console/v1/notes", "POST /console/v1/notes/:id/lock"]);
    const viaPaged = p.model.calls.find((c) => c.callee === "usePaged")!;
    expect(viaPaged.pattern).toBe("/console/v1/notes");
    expect(viaPaged.match[0]).toBe("prefixed");
  });

  it("aucun rapprochement faible : « / » et « /membre/ajout » ne visent ni « / » ni « /:kind/:id »", () => {
    const all = p.model.links.map((l) => p.api.endpoints[l.endpoint].path);
    expect(all).not.toContain("/:kind/:id");
    expect(all).not.toContain("/");
  });

  it("navigation : liens, appels d'un utilitaire vers une route, même route (autre fiche) gardée ; arrêt aux autres écrans", () => {
    expect(p.navsOf(WEB, "/notes")).toEqual(["/notes/:id"]);
    const fromNote = p.navsOf(WEB, "/notes/:id");
    expect(fromNote).toContain("/connexion");
    expect(fromNote).toContain("/notes/:id");
    // HomePage est l'écran d'une autre page : ses liens (vers /notes) ne sont pas ceux de NotePage.
    expect(fromNote).not.toContain("/notes");
    expect(p.linksOf(WEB, "/")).toEqual([]);
  });

  it("déterministe : deux constructions donnent le même modèle", () => {
    const again = project(FILES, COMPONENTS);
    expect(JSON.stringify(again.model)).toBe(JSON.stringify(p.model));
  });
});

describe("extraction : cas relevés en relecture", () => {
  it("appel client sur un receveur de routes ; delete/push/replace d'un client ou d'une navigation, jamais d'une chaîne", () => {
    const calls = callsOf(
      "web/src/api/books.ts",
      `export const list = () => api.get('/v1/books');
export const drop = (id) => api.delete(\`/v1/books/\${id}\`);
export const back = () => history.push('/livres');
export const away = () => window.location.replace('/sortie');
export const keep = (s) => s.replace('/a', '/b');
export const gone = (m) => m.delete('/x');
export const pick = (ok) => navigate(ok ? '/livres' : '/sortie');`,
    );
    expect(calls).toEqual(expect.arrayContaining(["call api.get GET /v1/books", "call api.delete DELETE /v1/books/:*", "call history.push - /livres", "call window.location.replace - /sortie", "call navigate - /livres", "call navigate - /sortie"]));
    expect(calls.some((c) => c.includes("s.replace") || c.includes("m.delete"))).toBe(false);
  });

  it("préfixe : seul un paramètre-chemin qui prolonge le chemin ; requête, morceau de segment, autre nom = appel", () => {
    const x = ui(
      "web/src/lib/q.ts",
      `export const search = (q) => call(\`/v1/books?q=\${q}\`);
export const item = (slug) => call(\`/v1/books/item-\${slug}\`);
export const odd = (id) => call(\`/v1/books\${id}\`);
export const go = (subPath) => navigate(\`/app\${subPath}\`);
export const post = (path, body) => request(\`/v1\${path}\`, { method: 'POST', body });`,
    )!;
    expect(x.prefixers.map((p) => `${p.from} ${p.prefix} ${p.callee} ${p.method ?? "-"}`)).toEqual(["go /app navigate -", "post /v1 request POST"]);
    expect(x.calls.map((c) => `${c.from} ${c.path}`)).toEqual(["search /v1/books", "item /v1/books/:*", "odd /v1/books"]);
  });
});

const LIB_APP = `import { Routes, Route, Switch } from 'react-router-dom';
import { Library } from './Library';
import { BookPage } from './pages/BookPage';
import { ListPage } from './pages/ListPage';
import { AuthLayout } from './AuthLayout';
import { AdminArea } from './admin/AdminArea';
import { OldPage } from './OldPage';
import { GuestGuard } from './GuestGuard';
import { RequireLogin } from './RequireLogin';
import { Panel } from './Panel';
import { Profile } from './Profile';
export function App() {
  return (
    <Routes>
      <Route path="/livres/*" element={<Library><Routes><Route path=":id" element={<BookPage />} /><Route index element={<ListPage />} /></Routes></Library>} />
      <Route path="/espace/livres" element={<AuthLayout><ListPage /></AuthLayout>} />
      <Route path="/gestion/*" element={<AdminArea />} />
      <Route path="/ancien" render={() => <Switch><Route path="/ancien/x" component={OldPage} /></Switch>} />
      <Route path="/entree" element={<GuestGuard><ListPage /></GuestGuard>} />
      <Route path="/compte" element={<RequireLogin />}>
        <Route path="profil" element={<Panel role="main"><Profile /></Panel>} />
      </Route>
    </Routes>
  );
}`;

const LIB_FILES: Record<string, string> = {
  "web/src/App.tsx": LIB_APP,
  "web/src/Library.tsx": "export function Library({ children }) { return <main>{children}</main>; }",
  "web/src/AuthLayout.tsx": "export function AuthLayout({ children }) { return children; }",
  "web/src/GuestGuard.tsx": "export function GuestGuard({ children }) { return children; }",
  "web/src/RequireLogin.tsx": "export function RequireLogin() { return <Outlet />; }",
  "web/src/Panel.tsx": "export function Panel({ children }) { return children; }",
  "web/src/Profile.tsx": "export function Profile() { return null; }",
  "web/src/OldPage.tsx": "export function OldPage() { return null; }",
  "web/src/lib/http.ts": "export const del = (path) => api.delete(path);\nexport const go = (to) => navigate(`/espace${to}`);\nexport const post = (path, body) => request(`/v1${path}`, { method: 'POST', body });",
  "web/src/pages/ListPage.tsx": "export function ListPage() { api.get('/v1/books'); call('/livres'); return null; }",
  "web/src/pages/BookPage.tsx": "import { del, go, post } from '../lib/http';\nexport function BookPage({ id }) { del(`/v1/books/${id}`); post('/books'); go('/livres'); return null; }",
  "web/src/admin/routes.tsx": "import type { RouteObject } from 'react-router-dom';\nimport { Stats } from './Stats';\nexport const adminRoutes: RouteObject[] = [{ path: 'stats', element: <Stats /> }];",
  "web/src/admin/AdminArea.tsx": "import { useRoutes } from 'react-router-dom';\nimport { adminRoutes } from './routes';\nexport function AdminArea() { return useRoutes(adminRoutes); }",
  "web/src/admin/Stats.tsx": "export function Stats() { return null; }",
  "web/src/router.tsx": "import { createBrowserRouter } from 'react-router-dom';\nexport const router = createBrowserRouter([{ path: '/carnet', async lazy() { const { Component } = await import('./pages/Carnet'); return { Component }; } }]);",
  "web/src/pages/Carnet.tsx": "export function Component() { return null; }",
  "kit/src/Toggle.tsx": "import { Switch } from '@headlessui/react';\nexport function Toggle() { return <Switch checked><span /></Switch>; }",
  "api/src/app.ts": "import Fastify from 'fastify';\nimport { bookRoutes } from './books';\nconst app = Fastify();\napp.register(bookRoutes, { prefix: '/v1' });",
  "api/src/books.ts": "export async function bookRoutes(app) {\n  app.get('/books', async () => []);\n  app.post('/books', async () => ({}));\n  app.get('/books/:id', async () => ({}));\n  app.delete('/books/:id', async () => ({}));\n}",
};

const LIB_COMPONENTS: UiComponentRef[] = [
  { id: "c-web", name: "@biblio/web", kind: "frontend", repositoryId: "r1", path: "web" },
  { id: "c-kit", name: "@biblio/kit", kind: "frontend", repositoryId: "r1", path: "kit" },
  { id: "c-api", name: "@biblio/api", kind: "backend", repositoryId: "r1", path: "api" },
];

describe("modèle : cas relevés en relecture", () => {
  const p = project(LIB_FILES, LIB_COMPONENTS);
  const WEB = p.model.surfaces.find((s) => s.name === "@biblio/web")!.key;
  const pages = () => p.model.routes.filter((r) => r.surface === WEB && r.role === "page").map((r) => `${r.path} ${r.screenName ?? "-"}`).sort();

  it("un arbre sans route (interrupteur d'une bibliothèque de composants) ne fait pas une interface", () => {
    expect(p.model.surfaces.map((s) => s.name)).toEqual(["@biblio/web"]);
  });

  it("arbres imbriqués dans un élément (v6, v5 « render »), constante RouteObject rendue sous un écran, « async lazy() »", () => {
    expect(pages()).toEqual(expect.arrayContaining(["/livres/:id BookPage", "/livres ListPage", "/ancien/x OldPage", "/gestion/stats Stats", "/carnet Component"]));
    expect(pages().some((x) => x.startsWith("/:id") || x.startsWith("/stats") || x.endsWith(" Route"))).toBe(false);
    expect(p.route(WEB, "/carnet")?.screenPath).toBe("web/src/pages/Carnet.tsx");
  });

  it("gardes : une mise en page n'en est pas une ; « Guest… » = visiteurs ; garde qui enveloppe des enfants = mise en page ; role ARIA ignoré", () => {
    expect(p.route(WEB, "/espace/livres")?.authRequired).toBeNull();
    expect(p.route(WEB, "/entree")?.authRequired).toBe(false);
    expect(p.route(WEB, "/compte")).toBeUndefined();
    expect(p.route(WEB, "/compte/profil")).toMatchObject({ authRequired: true, permissions: [] });
    expect(p.route(WEB, "/compte/profil")!.guards.map((g) => g.name)).toEqual(["RequireLogin"]);
  });

  it("méthode et navigation héritées d'une aide ; appel client jamais relié à sa propre déclaration ; appel client sans endpoint ≠ navigation", () => {
    expect(p.linksOf(WEB, "/livres/:id")).toEqual(["DELETE /v1/books/:id", "POST /v1/books"]);
    expect(p.navsOf(WEB, "/livres/:id")).toContain("/espace/livres");
    expect(p.linksOf(WEB, "/livres")).toEqual(["GET /v1/books"]);
    const self = p.model.calls.find((c) => c.callee === "api.get")!;
    expect(self.endpoints.map((i) => p.api.endpoints[i].file)).toEqual(["api/src/books.ts"]);
    expect(p.model.calls.find((c) => c.callee === "call" && c.pattern === "/livres")?.kind).toBe("api");
  });
});

describe("parcours : mots demandés", () => {
  it("formes françaises et anglaises (pluriel, -al/-aux, -y/-ies), accents ignorés, au plus 6 mots", () => {
    const { terms, variants } = termVariants("Journal  catégorie, entries");
    expect(terms).toEqual(["journal", "categorie", "entries"]);
    expect([...variants.keys()]).toEqual(expect.arrayContaining(["journal", "journaux", "categorie", "categories", "entries", "entry"]));
    expect(termVariants("a b c d e f g h").terms.length).toBeLessThanOrEqual(6);
    expect(termVariants("x").terms).toEqual([]);
  });

  it("mots d'un nom de composant ou de fichier (camelCase, PascalCase, kebab, snake)", () => {
    expect(wordsOf("NotesArchivePage")).toEqual(["notes", "archive", "page"]);
    expect(wordsOf("HTTPNoteView")).toEqual(["http", "note", "view"]);
    expect(wordsOf("note-book_items")).toEqual(["note", "book", "items"]);
  });

  it("borné : une longue saisie hostile reste rapide", () => {
    const t0 = Date.now();
    termVariants("a".repeat(5_000) + " " + "é".repeat(5_000));
    wordsOf("Aa".repeat(10_000));
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
