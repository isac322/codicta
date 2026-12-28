#!/usr/bin/env bun
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedDeclarationSync } from "oxc-transform";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SRC_DIR = path.join(ROOT, "src");
const DIST = path.join(ROOT, "dist");
const TYPES_DIR = path.join(DIST, "types");
const ENTRYPOINT = path.join(ROOT, "src/api.ts");

async function buildBundle(target: "node" | "bun", naming: string): Promise<void> {
  const result = await Bun.build({
    entrypoints: [ENTRYPOINT],
    outdir: DIST,
    naming,
    target,
    format: "esm",
    packages: "external",
    sourcemap: "linked",
  });
  if (!result.success) {
    const details = result.logs.map((log) => log.message).join("\n");
    throw new Error(`Bun.build(${target}) failed:\n${details}`);
  }
}

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function emitIsolatedDeclarations(srcDir: string, outDir: string): void {
  for (const file of walkTs(srcDir)) {
    const source = readFileSync(file, "utf8");
    const result = isolatedDeclarationSync(file, source, { sourcemap: false });
    if (result.errors.length > 0) {
      const details = result.errors.map((err) => err.codeframe || err.message).join("\n");
      throw new Error(`isolatedDeclarationSync failed for ${file}:\n${details}`);
    }
    const rel = path.relative(srcDir, file);
    const dest = path.join(outDir, rel.replace(/\.ts$/, ".d.ts"));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, result.code, "utf8");
  }
}

function walkDts(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkDts(full, out);
    else if (entry.isFile() && entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function resolveDtsSpecifier(fileDir: string, spec: string): string {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return spec;
  if (/\.(?:[cm]?js|json)$/i.test(spec)) return spec;
  const resolved = path.resolve(fileDir, spec);
  if (existsSync(`${resolved}.d.ts`) || existsSync(`${resolved}.d.mts`)) {
    return `${spec}.js`;
  }
  if (existsSync(resolved) && statSync(resolved).isDirectory()) {
    if (existsSync(path.join(resolved, "index.d.ts")) || existsSync(path.join(resolved, "index.d.mts"))) {
      return `${spec.replace(/\/+$/, "")}/index.js`;
    }
  }
  return spec;
}

function rewriteDtsRelativeSpecifiers(dir: string): void {
  const relImportRe = /((?:from|import)\s+["'])(\.\.?\/[^"']+)(["'])/g;
  const sideEffectImportRe = /(import\s+["'])(\.\.?\/[^"']+)(["'])/g;
  const typeQueryImportRe = /(\bimport\(\s*["'])(\.\.?\/[^"']+)(["']\s*\))/g;
  for (const file of walkDts(dir)) {
    const fileDir = path.dirname(file);
    const original = readFileSync(file, "utf8");
    const updated = original
      .replace(relImportRe, (_m, pre: string, spec: string, post: string) => `${pre}${resolveDtsSpecifier(fileDir, spec)}${post}`)
      .replace(sideEffectImportRe, (_m, pre: string, spec: string, post: string) => `${pre}${resolveDtsSpecifier(fileDir, spec)}${post}`)
      .replace(typeQueryImportRe, (_m, pre: string, spec: string, post: string) => `${pre}${resolveDtsSpecifier(fileDir, spec)}${post}`);
    if (updated !== original) writeFileSync(file, updated, "utf8");
  }
}

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

// 1. Node / standard ESM bundle.
await buildBundle("node", "api.js");

// 2. Bun-optimized ESM bundle selected automatically via the `"bun"` export condition.
await buildBundle("bun", "api.bun.js");

// 3. Scala sources referenced relative to dist/api*.js.
for (const sources of ["exporter", "incremental/sidecar"]) {
  cpSync(path.join(ROOT, "src/providers/analyzer", sources), path.join(DIST, sources), { recursive: true });
}

// 4. Node-compatible declaration files (.d.ts) via oxc-transform with explicit ESM .js extensions.
emitIsolatedDeclarations(SRC_DIR, TYPES_DIR);
rewriteDtsRelativeSpecifiers(TYPES_DIR);

for (const required of [
  path.join(DIST, "api.js"),
  path.join(DIST, "api.bun.js"),
  path.join(TYPES_DIR, "api.d.ts"),
  path.join(DIST, "exporter/export.sc"),
  path.join(DIST, "exporter/columns.scala"),
  path.join(DIST, "incremental/sidecar/Main.scala"),
]) {
  if (!existsSync(required)) {
    throw new Error(`codicta build failed: missing output ${required}`);
  }
}
console.log("Built codicta ESM SDK (dist/api.js, dist/api.bun.js, dist/types/api.d.ts, dist/exporter/, dist/incremental/)");
