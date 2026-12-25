// Préchargement (node --require) de la preuve CC LOT 2 : trace chaque accès disque PAR CHEMIN du processus
// node-api (toutes les fonctions publiques de fs, fs.promises et leurs variantes Sync qui prennent un chemin :
// ouverture, lecture, listage, métadonnées, résolution de liens), limité aux chemins sous SOULBAH_FS_TRACE_ROOT.
// Une ligne JSON par accès dans SOULBAH_FS_TRACE : { op, path }. Chaque lancement de processus (child_process :
// spawn, exec, execFile, fork et variantes Sync) est aussi tracé, où qu'il ait lieu : { op: "spawn", cmd }. Les imports ESM nommés (import { readFile }
// from "node:fs/promises") sont resynchronisés (syncBuiltinESMExports) : rien n'échappe à la trace côté Node.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { syncBuiltinESMExports } = require("node:module");

const out = process.env.SOULBAH_FS_TRACE;
const rootEnv = process.env.SOULBAH_FS_TRACE_ROOT;
if (out && rootEnv) {
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const root = norm(path.resolve(rootEnv));
  const writeSync = fs.writeSync;
  const fd = fs.openSync(out, "a");
  let count = 0;
  const rec = (op, p) => {
    try {
      let s = null;
      if (typeof p === "string") s = p;
      else if (p instanceof URL) s = fileURLToPath(p);
      else if (Buffer.isBuffer(p)) s = p.toString("utf8");
      if (s === null) return; // descripteur numérique : son ouverture a déjà été tracée
      const abs = path.resolve(s);
      const n = norm(abs);
      if (n === root || n.startsWith(root + path.sep)) {
        count += 1;
        writeSync(fd, `${JSON.stringify({ op, path: abs })}\n`);
      }
    } catch {
      /* la trace ne doit jamais casser l'appel tracé */
    }
  };
  const wrap = (obj, name, label) => {
    const orig = obj[name];
    if (typeof orig !== "function" || orig.__soulbahTraced) return;
    const wrapped = function (p, ...rest) {
      rec(label, p);
      return orig.call(this, p, ...rest);
    };
    for (const k of Object.keys(orig)) wrapped[k] = orig[k]; // fs.realpath.native, promisify.custom…
    wrapped.__soulbahTraced = true;
    obj[name] = wrapped;
  };
  const PATH_FNS = [
    "open", "readFile", "readdir", "opendir", "stat", "lstat", "realpath", "access", "exists", "statfs",
    "readlink", "createReadStream", "watch", "watchFile", "cp", "copyFile", "glob",
  ];
  for (const n of PATH_FNS) {
    wrap(fs, n, n);
    wrap(fs, `${n}Sync`, `${n}Sync`);
  }
  if (fs.realpathSync && fs.realpathSync.native) wrap(fs.realpathSync, "native", "realpathSync.native");
  if (fs.realpath && fs.realpath.native) wrap(fs.realpath, "native", "realpath.native");
  for (const n of ["open", "readFile", "readdir", "opendir", "stat", "lstat", "realpath", "access", "statfs", "readlink", "cp", "copyFile", "glob", "watch"]) {
    wrap(fs.promises, n, `promises.${n}`);
  }
  const cp = require("node:child_process");
  for (const n of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    const orig = cp[n];
    if (typeof orig !== "function" || orig.__soulbahTraced) continue;
    const wrapped = function (cmd, ...rest) {
      try {
        count += 1;
        writeSync(fd, `${JSON.stringify({ op: "spawn", fn: n, cmd: String(cmd).slice(0, 200) })}\n`);
      } catch {
        /* rien */
      }
      return orig.call(this, cmd, ...rest);
    };
    for (const k of Object.keys(orig)) wrapped[k] = orig[k];
    wrapped.__soulbahTraced = true;
    cp[n] = wrapped;
  }
  syncBuiltinESMExports();
  process.on("exit", () => {
    try {
      writeSync(fd, `${JSON.stringify({ op: "__end__", count })}\n`);
    } catch {
      /* rien */
    }
  });
}
