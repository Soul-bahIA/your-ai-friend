// CC LOT 2 — lecture des projets enregistrés : AUCUN fichier exclu n'est jamais ouvert.
//
// Fixture réelle sur disque (dossier temporaire) avec des fichiers « canari » (secrets factices) aux noms exclus :
// .env, .env.supabase-cloud, clés, identifiants, dossiers d'outils (.claude, .copilot, .local), .git, bases de
// données, documents bureautiques. Les ouvertures disque sont espionnées (fs/promises readFile, open, readdir) :
// la preuve porte sur ce que le processus touche réellement, pas seulement sur ce que le code dit faire.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ExclusionList, compileGlob, isSourceFile, isValidPattern, normalizePattern, wildcardMatch } from "../src/projects/exclusions";
import { ProjectReader, normalizeRel } from "../src/projects/reader";
import { computeBaseline, componentKey, extractRoutes, isMigrationFile, parsePackageJson, parsePyproject, parseRequirement, parseRequirementsTxt, scrub, scrubRoutePath } from "../src/projects/baseline";
import { locationIdentityRefusal, locationRefusal, repositoryComponentKey } from "../src/projects/registry";
import { redactText } from "../src/v2/security/redactSecrets";

const CANARY = "CANARI_SECRET_cc02_ne_doit_jamais_etre_lu";

let root = "";

function write(rel: string, content: string) {
  const full = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

const SECRET_FILES = [
  ".env",
  ".env.example",
  ".env.supabase-cloud",
  "backend1/.env",
  "backend1/.env.local",
  "backend2/.env",
  "frontend/.env.production",
  "backend1/config/secrets.json",
  "backend1/credentials.yml",
  "backend1/keys/server.pem",
  "backend1/keys/private.key",
  "deploy/id_ed25519",
  "deploy/service-account-prod.json",
  "frontend/android/app/google-services.json",
  ".npmrc",
  ".claude/settings.local.json",
  ".copilot/token.json",
  ".local/state.json",
  ".vscode/launch.json",
  ".git/config",
  "backend1/.data/app.sqlite",
  "infra/terraform.tfstate",
  "notes/API 224solutions.rtf",
  "backend1/passwords.csv",
  "backend1/SECRETS/readme.md",
];

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "soulbah-cc02-"));
  for (const f of SECRET_FILES) write(f, `${CANARY}\nAPI_KEY=${CANARY}\n`);
  write("package.json", JSON.stringify({ name: "224connect", version: "1.4.0", private: true, workspaces: ["backend1", "frontend/web"] }));
  write(
    "backend1/package.json",
    JSON.stringify({ name: "@224/backend1", version: "2.1.0", scripts: { dev: "tsx watch", test: "vitest" }, dependencies: { fastify: "^5.0.0", pg: "^8.11.0" }, devDependencies: { vitest: "^2.0.0" } }),
  );
  write(
    "backend1/src/routes/channels.ts",
    [
      "export async function channelRoutes(app) {",
      "  app.get('/api/channels', list);",
      '  app.post("/api/channels/:id/join", join);',
      "  router.delete(`/api/channels/:id`, remove);",
      "}",
    ].join("\n"),
  );
  write("backend1/src/auth/resetPassword.ts", "export function resetPassword() { return 'source légitime'; }\n");
  write("backend1/database/migrations/0001_init.sql", "CREATE TABLE channels (id uuid);\n");
  write("backend1/database/migrations/0002_live.sql", "ALTER TABLE channels ADD live boolean;\n");
  write("backend1/node_modules/fastify/package.json", JSON.stringify({ name: "fastify", version: "5.0.0" }));
  write(
    "backend2/pyproject.toml",
    [
      "[project]",
      'name = "backend2"',
      'version = "0.3.0"',
      "dependencies = [",
      '  "fastapi>=0.110,<1",',
      '  "uvicorn[standard]>=0.30 ; python_version >= \'3.11\'",',
      "]",
      "",
      "[dependency-groups]",
      'dev = ["pytest>=8"]',
    ].join("\n"),
  );
  write("backend2/src/app/main.py", ['@app.get("/health")', "def health(): ...", "", '@router.post("/v1/transcode")', "async def transcode(): ..."].join("\n"));
  write("backend2/tests/test_main.py", '@app.get("/jamais-relevee")\n');
  write("frontend/web/package.json", JSON.stringify({ name: "web", version: "0.9.0", dependencies: { react: "^18.3.0" }, devDependencies: { vite: "^5.0.0" } }));
  write("frontend/web/src/App.tsx", "export default function App() { return null; }\n");
  write("frontend/web/src/client.ts", "export const load = () => api.get('/client-call-jamais-relevee');\n");
  write("frontend/web/dist/assets/app.js", "app.get('/jamais-relevee-build')\n");
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("liste d'exclusion", () => {
  it("motifs : *, ?, ** ; insensible à la casse ; motifs de dépôt validés", () => {
    expect(compileGlob(".env.*").test(".ENV.local")).toBe(true);
    expect(compileGlob("**/secrets/**").test("a/b/secrets/x.json")).toBe(true);
    expect(compileGlob("**/secrets").test("secrets")).toBe(true);
    expect(compileGlob("id_rsa?").test("id_rsa2")).toBe(true);
    expect(compileGlob("docs/*.md").test("docs/a/b.md")).toBe(false);
    expect(isValidPattern("docs/private/**")).toBe(true);
    expect(isValidPattern("../hors")).toBe(false);
    expect(isValidPattern("a\\b")).toBe(false);
  });

  it("chaque fichier canari est exclu comme secret ; le code source légitime ne l'est pas", () => {
    const ex = new ExclusionList();
    for (const f of SECRET_FILES) expect(ex.match(f), f).toMatchObject({ kind: "secret" });
    expect(ex.match("backend1/src/auth/resetPassword.ts")).toBeNull();
    expect(ex.match("backend1/src/v2/redactSecrets.ts")).toBeNull();
    expect(ex.match("backend1/src/routes/channels.ts")).toBeNull();
    expect(isSourceFile("resetPassword.tsx")).toBe(true);
    // Indice de nom sur un DOSSIER : tout ce qu'il contient est exclu, même du code.
    expect(ex.match("backend1/secrets/loader.ts")).toMatchObject({ kind: "secret" });
    expect(ex.match("backend1/node_modules/x/index.js")).toMatchObject({ kind: "noise" });
  });

  it("les motifs du dépôt s'AJOUTENT, ils ne retirent jamais une exclusion obligatoire", () => {
    const ex = new ExclusionList(["docs/private/**", "!.env"]);
    expect(ex.match("docs/private/plan.md")).toMatchObject({ kind: "repository" });
    expect(ex.match(".env")).toMatchObject({ kind: "secret" });
  });

  it("chemins relatifs : jamais absolus, jamais de remontée", () => {
    expect(normalizeRel("a\\b/./c.ts")).toBe("a/b/c.ts");
    expect(normalizeRel("../x")).toBeNull();
    expect(normalizeRel("C:/Windows/win.ini")).toBeNull();
    expect(normalizeRel("/etc/passwd")).toBeNull();
    expect(normalizeRel("a/../../x")).toBeNull();
  });
});

describe("lecteur et baseline : aucun fichier exclu n'est jamais touché", () => {
  it("baseline complète d'un projet : composants, dépendances, migrations, routes — sans ouvrir ni lister un fichier exclu", async () => {
    const touched: string[] = [];
    const rel = (p: unknown) => path.relative(root, String(p)).split(path.sep).join("/");
    const origReadFile = fsp.readFile.bind(fsp) as (...a: unknown[]) => Promise<unknown>;
    const origReaddir = fsp.readdir.bind(fsp) as (...a: unknown[]) => Promise<unknown>;
    const spies = [
      vi.spyOn(fsp, "readFile").mockImplementation((async (p: unknown, ...rest: unknown[]) => {
        touched.push(rel(p));
        return origReadFile(p, ...rest);
      }) as typeof fsp.readFile),
      vi.spyOn(fsp, "readdir").mockImplementation((async (p: unknown, ...rest: unknown[]) => {
        touched.push(`${rel(p)}/`);
        return origReaddir(p, ...rest);
      }) as typeof fsp.readdir),
    ];
    try {
      const reader = await ProjectReader.open(root);
      const baseline = await computeBaseline(reader);
      const ex = new ExclusionList();
      // Aucun fichier ouvert ni dossier listé n'est exclu.
      for (const t of touched) {
        const p = t.endsWith("/") ? t.slice(0, -1) : t;
        if (p === "" || p === ".") continue;
        expect(ex.match(p, { isDirectory: t.endsWith("/") }), t).toBeNull();
      }
      // Le canari n'apparaît nulle part dans la baseline.
      expect(JSON.stringify(baseline)).not.toContain(CANARY);
      expect(baseline.reader.excluded.secret).toBeGreaterThanOrEqual(10);
      expect(baseline.reader.secret_samples).toEqual(expect.arrayContaining([".env", ".claude"]));

      expect(baseline.version).toBe("1.4.0");
      expect(baseline.components.map((c) => [c.key, c.kind])).toEqual([
        ["root", "other"],
        ["backend1", "backend"],
        ["backend2", "backend"],
        ["frontend.web", "frontend"],
      ]);
      expect(baseline.dependencies).toEqual(
        expect.arrayContaining([
          { component_key: "backend1", ecosystem: "npm", name: "fastify", version: "^5.0.0", is_dev: false },
          { component_key: "backend1", ecosystem: "npm", name: "vitest", version: "^2.0.0", is_dev: true },
          { component_key: "backend2", ecosystem: "pypi", name: "fastapi", version: ">=0.110,<1", is_dev: false },
          { component_key: "backend2", ecosystem: "pypi", name: "uvicorn", version: ">=0.30", is_dev: false },
          { component_key: "backend2", ecosystem: "pypi", name: "pytest", version: ">=8", is_dev: true },
        ]),
      );
      expect(baseline.migrations).toEqual([{ dir: "backend1/database/migrations", count: 2, first: "0001_init.sql", last: "0002_live.sql", files: ["0001_init.sql", "0002_live.sql"] }]);
      const routes = baseline.routes.map((r) => `${r.method} ${r.path} ${r.file}:${r.line}`);
      expect(routes).toEqual(
        expect.arrayContaining([
          "GET /api/channels backend1/src/routes/channels.ts:2",
          "POST /api/channels/:id/join backend1/src/routes/channels.ts:3",
          "DELETE /api/channels/:id backend1/src/routes/channels.ts:4",
          "GET /health backend2/src/app/main.py:1",
          "POST /v1/transcode backend2/src/app/main.py:4",
        ]),
      );
      expect(routes.join("\n")).not.toContain("jamais-relevee");
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it("lecture directe d'un fichier exclu : refusée AVANT tout accès disque", async () => {
    const reader = await ProjectReader.open(root);
    const spy = vi.spyOn(fsp, "realpath");
    try {
      for (const f of [".env", "backend1/.env.local", ".claude/settings.local.json", "backend1/keys/private.key", "notes/API 224solutions.rtf"]) {
        expect(await reader.readText(f)).toBeNull();
      }
      expect(spy).not.toHaveBeenCalled();
      expect(await reader.readText("../outside.txt")).toBeNull();
      expect(reader.journal.opened).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("lien symbolique ou jonction vers un fichier exclu ou hors du projet : jamais suivi", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "soulbah-cc02-out-"));
    fs.writeFileSync(path.join(outside, "secret.txt"), CANARY);
    let linked = false;
    try {
      fs.symlinkSync(outside, path.join(root, "lien-dossier"), "junction");
      fs.symlinkSync(path.join(root, ".env"), path.join(root, "pas-un-secret.txt"), "file");
      linked = true;
    } catch {
      // Liens de fichiers non permis sans privilège sous Windows : la jonction suffit à la preuve si elle existe.
      linked = fs.existsSync(path.join(root, "lien-dossier"));
    }
    try {
      const reader = await ProjectReader.open(root);
      const files = await reader.listFiles();
      expect(files.some((f) => f.startsWith("lien-dossier"))).toBe(false);
      expect(await reader.readText("lien-dossier/secret.txt")).toBeNull();
      if (fs.existsSync(path.join(root, "pas-un-secret.txt"))) expect(await reader.readText("pas-un-secret.txt")).toBeNull();
      if (linked) expect(reader.journal.skipped.symlinks).toBeGreaterThan(0);
    } finally {
      fs.rmSync(path.join(root, "lien-dossier"), { force: true, recursive: false });
      fs.rmSync(path.join(root, "pas-un-secret.txt"), { force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("racine : chemin absolu, dossier existant, jamais une racine de disque", async () => {
    await expect(ProjectReader.open("relatif/projet")).rejects.toThrow(/absolu/);
    await expect(ProjectReader.open(path.join(root, "inexistant"))).rejects.toThrow(/introuvable/);
    await expect(ProjectReader.open(path.join(root, "package.json"))).rejects.toThrow(/dossier/);
    await expect(ProjectReader.open(path.parse(root).root)).rejects.toThrow(/racine de disque/);
  });
});

describe("analyse : utilitaires purs", () => {
  it("package.json, pyproject, exigences, clés de composants, migrations, routes", () => {
    expect(parsePackageJson("{pas du json")).toBeNull();
    expect(parsePackageJson(JSON.stringify({ dependencies: { a: "1" }, devDependencies: { a: "2", b: "3" } }))?.deps).toEqual([
      { name: "a", version: "1", is_dev: false },
      { name: "b", version: "3", is_dev: true },
    ]);
    expect(parseRequirement("Django[bcrypt]==5.0 ; python_version>'3.8'")).toEqual({ name: "django", version: "==5.0" });
    expect(parseRequirement("-r base.txt")).toBeNull();
    expect(parseRequirement("git+https://exemple/x.git")).toBeNull();
    expect(parsePyproject('[tool.poetry.dependencies]\npython = "^3.11"\nflask = "^3.0"\n').deps).toEqual([{ name: "flask", version: "^3.0", is_dev: false }]);
    expect(componentKey("")).toBe("root");
    expect(componentKey("Frontend/Web App")).toBe("frontend.web-app");
    expect(isMigrationFile("supabase/migrations/20240101_init.sql")).toBe(true);
    expect(isMigrationFile("db/alembic/versions/abc_init.py")).toBe(true);
    expect(isMigrationFile("src/migrations/index.ts")).toBe(false);
    expect(isMigrationFile("src/routes/channels.ts")).toBe(false);
    expect(extractRoutes("a.ts", "fastify.get<{ Params: P }>('/x/:id', h)").map((r) => r.path)).toEqual(["/x/:id"]);
    expect(extractRoutes("a.py", "@router.api_route('/y', methods=['GET'])").map((r) => `${r.method} ${r.path}`)).toEqual(["ANY /y"]);
  });
});

describe("emplacements et git : le dépôt analysé n'est pas une source de confiance", () => {
  it("emplacement refusé : relatif, dossier de secrets, dossier personnel (ou parent), Bureau/Documents ; dossier de projet accepté", () => {
    const home = path.join(os.tmpdir(), "cc02-home");
    expect(locationRefusal("relatif/projet", home)).toMatch(/absolu/);
    expect(locationRefusal(path.join(home, ".ssh"), home)).toMatch(/secrets/);
    expect(locationRefusal(path.join(home, "work", ".claude", "projects"), home)).toMatch(/secrets/);
    expect(locationRefusal(path.join(home, ".soulbah"), home)).toMatch(/secrets/);
    expect(locationRefusal(home, home)).toMatch(/dossier personnel/);
    expect(locationRefusal(path.dirname(home), home)).toMatch(/dossier personnel/);
    expect(locationRefusal(path.join(home, "Desktop"), home)).toMatch(/large/);
    expect(locationRefusal(path.join(home, "DOCUMENTS"), home)).toMatch(/large/);
    expect(locationRefusal(path.join(home, "Desktop", "224"), home)).toBeNull();
    expect(locationRefusal(path.join(home, "Desktop", "Soulbah IA"), home)).toBeNull();
    // Relecture adversariale : UNC et espaces de noms, AppData, OneDrive, autres comptes ; indices de nom ignorés
    // pour l'emplacement (un projet « password-manager » est légitime).
    for (const unc of ["\\\\localhost\\C$\\Users\\x", "\\\\?\\UNC\\localhost\\C$\\Users", "\\\\.\\C:\\Users", "//serveur/partage/projet"]) {
      expect(locationRefusal(unc, home), unc).toMatch(/réseau/);
    }
    expect(locationRefusal(path.join(home, "AppData", "Roaming", "app"), home)).toMatch(/AppData/);
    expect(locationRefusal(path.join(home, "OneDrive", "Desktop"), home)).toMatch(/large/);
    expect(locationRefusal(path.join(home, "OneDrive - Société", "Documents"), home)).toMatch(/large/);
    expect(locationRefusal(path.join(home, "OneDrive"), home)).toMatch(/OneDrive/);
    expect(locationRefusal(path.join(home, "OneDrive", "Desktop", "projet"), home)).toBeNull();
    const users = path.dirname(home);
    expect(locationRefusal(path.join(users, "alice"), home)).toMatch(/autre compte/);
    expect(locationRefusal(path.join(users, "alice", "Desktop"), home)).toMatch(/large/);
    expect(locationRefusal(path.join(users, "alice", "AppData", "Local"), home)).toMatch(/AppData/);
    expect(locationRefusal(path.join(home, "Desktop", "password-manager"), home)).toBeNull();
  });

  it("emplacement : identité de fichier — une jonction vers le dossier personnel est refusée", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc02-ident-"));
    const home = path.join(base, "home");
    fs.mkdirSync(path.join(home, "Desktop", "projet"), { recursive: true });
    try {
      let junction = false;
      try {
        fs.symlinkSync(home, path.join(base, "alias"), "junction");
        fs.symlinkSync(path.join(home, "Desktop"), path.join(base, "bureau-alias"), "junction");
        junction = true;
      } catch {
        junction = false;
      }
      if (junction) {
        expect(await locationIdentityRefusal(path.join(base, "alias"), home)).toMatch(/dossier personnel/);
        expect(await locationIdentityRefusal(path.join(base, "bureau-alias"), home)).toMatch(/large/);
      }
      expect(await locationIdentityRefusal(path.join(home, "Desktop", "projet"), home)).toBeNull();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("dépôt git piégé (fsmonitor, filtre clean) : l'analyse ne lance AUCUN processus ni ne touche .git ; présence déduite du nom", async () => {
    const { execFileSync } = await import("node:child_process");
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cc02-gitpiege-"));
    const marker = path.join(repo, "PWNED");
    try {
      let realGit = true;
      try {
        const run = (args: string[]) => execFileSync("git", ["-C", repo, ...args], { windowsHide: true, stdio: "pipe" });
        run(["init", "-q", "."]);
        run(["config", "user.email", "t@cc02.test"]);
        run(["config", "user.name", "cc02"]);
        fs.writeFileSync(path.join(repo, "a.txt"), "a");
        fs.writeFileSync(path.join(repo, ".gitattributes"), "* filter=piege\n");
        run(["add", "a.txt", ".gitattributes"]);
        run(["commit", "-qm", "init"]);
      } catch {
        realGit = false;
        fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
      }
      const hook = `sh -c 'echo x > "${marker.replace(/\\/g, "/")}"; cat'`;
      fs.appendFileSync(path.join(repo, ".git", "config"), `\n[core]\n\tfsmonitor = ${hook}\n[filter "piege"]\n\tclean = ${hook}\n\tsmudge = ${hook}\n`);
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "piege", version: "1.0.0", dependencies: { fastify: "^5.0.0" } }));
      const touched: string[] = [];
      const origDir = fsp.readdir.bind(fsp) as (...a: unknown[]) => Promise<unknown>;
      const origOpen = fsp.open.bind(fsp) as (...a: unknown[]) => Promise<unknown>;
      const spies = [
        vi.spyOn(fsp, "readdir").mockImplementation((async (p: unknown, ...r: unknown[]) => (touched.push(String(p)), origDir(p, ...r))) as typeof fsp.readdir),
        vi.spyOn(fsp, "open").mockImplementation((async (p: unknown, ...r: unknown[]) => (touched.push(String(p)), origOpen(p, ...r))) as typeof fsp.open),
      ];
      let baseline;
      try {
        baseline = await computeBaseline(await ProjectReader.open(repo));
      } finally {
        for (const sp of spies) sp.mockRestore();
      }
      expect(fs.existsSync(marker)).toBe(false);
      expect(baseline.git).toEqual({ present: true, commit: null, branch: null, dirty_files: null });
      expect(touched.some((t) => /[\\/]\.git([\\/]|$)/i.test(t))).toBe(false);
      expect(baseline.components.map((c) => c.kind)).toEqual(["backend"]);
      if (!realGit) console.warn("[cc02] git absent : dossier .git simulé");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("analyse : aucune valeur secrète extraite d'un manifeste", () => {
  it("version de dépendance en URL avec jeton, jeton reconnaissable : masqués avant stockage", () => {
    const p = parsePackageJson(
      JSON.stringify({
        dependencies: {
          privlib: "git+https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/org/privlib.git",
          other: "https://user:motdepasse@registry.example/other.tgz",
          normal: "^1.2.3",
        },
      }),
    )!;
    const byName = Object.fromEntries(p.deps.map((d) => [d.name, d.version]));
    expect(byName.privlib).toBe("git+https://***@github.com/org/privlib.git");
    expect(byName.other).toBe("https://***@registry.example/other.tgz");
    expect(byName.normal).toBe("^1.2.3");
    expect(JSON.stringify(p)).not.toMatch(/ghp_|motdepasse/);
    expect(scrub("token=abcabc123123")).not.toContain("abcabc123123");
  });
});

describe("relecture adversariale : lecture et extraction", () => {
  it("lien PHYSIQUE vers un .env sous un nom anodin : jamais lu ; « CLE=valeur » n'est pas une exigence", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc02-hardlink-"));
    try {
      fs.writeFileSync(path.join(dir, ".env"), `JWT_SIGNING=${CANARY}\n`);
      fs.mkdirSync(path.join(dir, "svc"));
      fs.linkSync(path.join(dir, ".env"), path.join(dir, "svc", "requirements.txt"));
      const reader = await ProjectReader.open(dir);
      const baseline = await computeBaseline(reader);
      expect(reader.journal.skipped.hardlinks).toBe(1);
      // Visible dans la fiche sous le nom ANODIN demandé (l'autre lien n'est jamais cherché ni nommé).
      expect(baseline.reader.hardlink_samples).toEqual(["svc/requirements.txt"]);
      expect(reader.journal.opened).toEqual([]);
      expect(JSON.stringify(baseline)).not.toContain(CANARY);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(parseRequirementsTxt(`JWT_SIGNING=${CANARY}\nDB_URL=postgres://x\nfastapi==0.110\n`, false)).toEqual([{ name: "fastapi", version: "==0.110", is_dev: false }]);
  });

  it("alias de noms Windows (flux, points et espaces finaux, noms courts) : refusés ou jugés sur le nom résolu", async () => {
    for (const alias of [".env::$DATA", ".env:$DATA", ".env.", ".env ", "ENV~1", "a/.ssh./id", "dossier/fichier.txt:flux"]) expect(normalizeRel(alias), alias).toBeNull();
    const ex = new ExclusionList();
    expect(ex.match(".env.")).toMatchObject({ kind: "secret" });
    expect(ex.match(".ssh /id_rsa")).toMatchObject({ kind: "secret" });
    expect(ex.match("x/.env:$DATA")).toMatchObject({ kind: "secret" });
    const reader = await ProjectReader.open(root);
    expect(await reader.readText(".env::$DATA")).toBeNull();
    expect(await reader.readText(".env.")).toBeNull();
    expect(reader.journal.opened).toEqual([]);
  });

  it("motifs : jamais exponentiels ; « /x » ancré à la racine ; « ./x » et « C: » refusés", () => {
    const hostile = "*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b";
    const t0 = Date.now();
    for (let i = 0; i < 200; i++) wildcardMatch(hostile, "a".repeat(60));
    expect(Date.now() - t0).toBeLessThan(500);
    expect(new ExclusionList([hostile]).match("a".repeat(60))).toBeNull();
    expect(isValidPattern("/private/**")).toBe(true);
    expect(normalizePattern("/private/**")).toBe("private/**");
    expect(new ExclusionList(["/private/**"]).match("private/plan.md")).toMatchObject({ kind: "repository" });
    expect(isValidPattern("./private/**")).toBe(false);
    expect(isValidPattern("C:/x")).toBe(false);
    expect(isValidPattern("/")).toBe(false);
  });

  it("routes : comptage linéaire (fichier hostile de 30 000 routes) et budget respecté ; chemins masqués", () => {
    const text = "r.get('/x',h);\n".repeat(30_000);
    const t0 = Date.now();
    const all = extractRoutes("a.ts", text, 50_000);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(all).toHaveLength(30_000);
    expect(all[29_999].line).toBe(30_000);
    expect(extractRoutes("a.ts", text, 10)).toHaveLength(10);
    const unclosed = "app.get('/" + "x".repeat(400_000);
    const t1 = Date.now();
    expect(extractRoutes("b.ts", unclosed)).toEqual([]);
    expect(Date.now() - t1).toBeLessThan(1_000);
    // Formes multi-lignes (courantes en Fastify) et paramètres de type imbriqués : vues, lignes exactes.
    const multi = [
      "app.get(",
      "  '/a',",
      "  h);",
      "fastify.post<{ Body: B; Querystring: Record<string, string> }>(",
      '  "/b/:id",',
      "  { schema }, h);",
      "app",
      "  .delete(`/c`, h);",
    ].join("\n");
    expect(extractRoutes("m.ts", multi).map((r) => `${r.method} ${r.path} @${r.line}`)).toEqual(["GET /a @1", "POST /b/:id @4", "DELETE /c @7"]);
    expect(extractRoutes("m.py", "@app.get(\n    '/py'\n)\ndef f(): ...").map((r) => r.path)).toEqual(["/py"]);
    // Blancs et types hostiles : bornés, donc linéaires.
    const hostile = ["app.get<" + "x".repeat(400_000), "app.get(" + "\n".repeat(400_000), "app.get<x>".repeat(40_000), "app.get" + " ".repeat(400_000) + "('/z')"];
    const t2 = Date.now();
    for (const h of hostile) expect(extractRoutes("h.ts", h)).toEqual([]);
    expect(Date.now() - t2).toBeLessThan(1_500);
    expect(scrubRoutePath("/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/getMe")).toBe("/[secret masqué]/getMe");
    expect(scrubRoutePath("/api/users/:id?token=abcabc123123")).toBe("/api/users/:id");
    expect(scrubRoutePath("/api/very-long-but-readable-route-name")).toBe("/api/very-long-but-readable-route-name");
  });

  it("valeurs extraites : requêtes d'URL retirées, préfixes de clés (DB_PASSWORD=) masqués", () => {
    expect(scrub("https://registry.example/pkg.tgz?access_token=abcabc123123&sig=xyz")).toBe("https://registry.example/pkg.tgz");
    expect(scrub("git+https://github.com/org/r.git#token=abc")).toBe("git+https://github.com/org/r.git");
    for (const kv of ["DB_PASSWORD=hunter2hunter2", "JWT_SECRET=abcdefabcdef", "GITHUB_TOKEN=abcdefabcdef"]) expect(redactText(kv), kv).toMatch(/=\[secret masqué\]$/);
    expect(redactText("max_tokens: 1000")).toBe("max_tokens: 1000");
  });

  it("manifestes : tableaux TOML (extras « [standard] », commentaires), noms vides, clés de composants uniques et préfixées par dépôt", async () => {
    const py = parsePyproject(['[project]', 'name = ""', 'dependencies = [', '  "uvicorn[standard]>=0.30",  # serveur', '  "fastapi",', '  "sqlalchemy>=2",', "]"].join("\n"));
    expect(py.deps.map((d) => d.name)).toEqual(["uvicorn", "fastapi", "sqlalchemy"]);
    expect(py.name).toBeNull();
    expect(parsePackageJson(JSON.stringify({ name: "  ", version: "" }))).toMatchObject({ name: null, version: null });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc02-keys-"));
    try {
      fs.mkdirSync(path.join(dir, "a.b"), { recursive: true });
      fs.mkdirSync(path.join(dir, "a", "b"), { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "", dependencies: { fastify: "^5" } }));
      fs.writeFileSync(path.join(dir, "a.b", "package.json"), JSON.stringify({ name: "x", dependencies: { react: "^18" } }));
      fs.writeFileSync(path.join(dir, "a", "b", "package.json"), JSON.stringify({ name: "y", dependencies: { react: "^18" } }));
      const b = await computeBaseline(await ProjectReader.open(dir));
      const keys = b.components.map((c) => c.key);
      expect(new Set(keys).size).toBe(keys.length);
      expect(b.components.find((c) => c.path === ".")?.name).toBe("racine");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(repositoryComponentKey("224connect-local", "backend1")).toBe("224connect-local.backend1");
    expect(repositoryComponentKey("Mon Dépôt", "root")).toMatch(/^[a-z0-9][a-z0-9_.-]{0,99}$/);
  });

  it("STOP en cours de lecture : le point de contrôle interrompt l'analyse", async () => {
    let calls = 0;
    const checkpoint = async () => {
      calls += 1;
      if (calls > 1) throw new Error("STOP");
    };
    await expect(computeBaseline(await ProjectReader.open(root), { checkpoint })).rejects.toThrow("STOP");
  });
});
