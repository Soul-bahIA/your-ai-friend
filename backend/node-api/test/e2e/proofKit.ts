// Outils communs des preuves de sortie du Control Center (à partir du CC LOT 3) : environnement de la base de dev,
// contrôles et mesures, processus, API d'administration (JWT de dev + session), codes TOTP, trace du préchargement
// fsTrace.cjs (accès disque sous le projet, processus lancés, connexions réseau).
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hotp, timeStep } from "../../src/trustedCore/totp.js";

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** dev.env de la base jetable ; refus si la base visée n'est pas locale. */
export function loadDevEnv(root: string): Record<string, string> {
  const file = path.join(root, ".dev_db", "dev.env");
  if (!fs.existsSync(file)) {
    console.error("Base de dev absente : bash scripts/dev_db/dev_db.sh up");
    process.exit(2);
  }
  const dev = parseEnv(fs.readFileSync(file, "utf8"));
  if (!/127\.0\.0\.1|localhost/.test(dev.DATABASE_URL ?? "")) {
    console.error("DATABASE_URL de dev.env ne vise pas une base locale : refus (une preuve n'agit que sur la base jetable).");
    process.exit(2);
  }
  return dev;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Checks {
  readonly list: { ok: boolean; what: string; detail?: unknown }[] = [];
  readonly measures: Record<string, number | string> = {};
  check(ok: boolean, what: string, detail?: unknown) {
    this.list.push({ ok, what, ...(ok ? {} : { detail }) });
    console.log(`${ok ? "✔" : "✖"} ${what}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 800)}`}`);
    return ok;
  }
  get failed() {
    return this.list.filter((c) => !c.ok);
  }
}

export async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 60_000, everyMs = 200): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`délai dépassé : ${what}`);
    await sleep(everyMs);
  }
}

export class Processes {
  private readonly children: ChildProcess[] = [];
  constructor(private readonly logDir: string) {}
  start(name: string, cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
    const log = fs.createWriteStream(path.join(this.logDir, `${name}.log`));
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    child.stdout!.on("data", (b: Buffer) => log.write(b));
    child.stderr!.on("data", (b: Buffer) => log.write(b));
    this.children.push(child);
    return child;
  }
  killAll() {
    for (const child of this.children.reverse()) {
      if (child.pid === undefined || child.exitCode !== null) continue;
      try {
        if (process.platform === "win32") execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
        else child.kill("SIGKILL");
      } catch {
        // déjà terminé
      }
    }
  }
}

export interface ApiResult {
  status: number;
  json: Record<string, unknown>;
  text: string;
  ms: number;
}

/** Client de l'API locale : JWT de dev, jeton de session d'administration sur /api/admin. */
export function makeApi(base: string, jwt: string) {
  let adminToken = "";
  const call = async (method: string, url: string, body?: unknown, extra: Record<string, string> = {}): Promise<ApiResult> => {
    const headers: Record<string, string> = { Authorization: `Bearer ${jwt}`, ...extra };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (adminToken && url.startsWith("/api/admin")) headers["x-admin-session"] = adminToken;
    const t0 = Date.now();
    const r = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    const ms = Date.now() - t0;
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 300) };
    }
    return { status: r.status, json, text, ms };
  };
  return Object.assign(call, { setToken: (t: string) => (adminToken = t) });
}

/** Codes TOTP successifs (un par pas de 30 s : anti-rejeu). */
export function totpSource() {
  let secret: Buffer | null = null;
  let lastStep = -1;
  return {
    set(s: Buffer) {
      secret = s;
    },
    async next(): Promise<string> {
      for (;;) {
        const step = timeStep(Date.now() / 1000);
        if (step > lastStep) {
          lastStep = step;
          return hotp(secret!, step);
        }
        await sleep(500);
      }
    },
  };
}

export interface TraceEntry {
  op: string;
  path?: string;
  fn?: string;
  cmd?: string;
  args?: string[];
  cwd?: string | null;
  host?: string;
  port?: number;
  pipe?: string;
}

export function readTraceFile(file: string): TraceEntry[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as TraceEntry);
}

/** Accès disque sous le projet, en chemins relatifs POSIX (chemin saisi ou chemin réel). */
export function projectAccesses(entries: TraceEntry[], location: string, realLocation: string): { op: string; rel: string }[] {
  const rootN = realLocation.toLowerCase();
  return entries
    .filter((e) => e.path)
    .map((e) => {
      const abs = path.resolve(e.path!);
      const base = abs.toLowerCase().startsWith(rootN) ? realLocation : location;
      return { op: e.op, rel: path.relative(base, abs).split(path.sep).join("/") };
    });
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|localhost|::ffff:127\.\d+\.\d+\.\d+)$/i;
export const isLoopback = (e: TraceEntry) => e.op === "connect" && (e.pipe !== undefined || LOOPBACK.test(e.host ?? ""));

/**
 * Noms qui ressemblent à des secrets, repérés par une liste INDÉPENDANTE de celle du lecteur (sinon un trou des
 * motifs passerait inaperçu) : ce que l'œil humain jugerait sensible.
 */
export const INDEPENDENT_SECRET_NAME =
  /^\.env|\.env$|\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx|sqlite3?|db|tfstate|tfvars|rtf|docx?)$|^id_(rsa|dsa|ecdsa|ed25519)|credential|secret|passw|apikey|api[-_]key|token|^\.(claude|copilot|local|cursor|vscode|vscode-shared|idea|ssh|gnupg|aws|azure|gcloud|kube|docker|config|supabase|vercel|netlify|firebase|data|soulbah|git|npmrc|pypirc|netrc|git-credentials|pgpass)$|service-?account|google-services/i;
