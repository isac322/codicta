import { beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import {
  ArtifactAnalyzerProvider,
  JoernAnalyzerProvider,
  ProviderError,
  checkCodictaEnvironment,
  getBuiltinRulesDir,
  listBuiltinRules,
  loadBuiltinRule,
  runGraph,
  validateGraph,
  type JevProvider,
} from "../src/api";

const REPO_ROOT = join(import.meta.dir, "..");

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(
    ["git", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
    { cwd },
  );
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

function writeExecutable(filePath: string, script: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, script, "utf8");
  chmodSync(filePath, 0o755);
}

describe("SDK packaging, providers, builtins, and preflight checks", () => {
  beforeAll(() => {
    const required = [
      join(REPO_ROOT, "dist", "api.js"),
      join(REPO_ROOT, "dist", "api.bun.js"),
      join(REPO_ROOT, "dist", "types", "api.d.ts"),
      join(REPO_ROOT, "dist", "exporter", "export.sc"),
      join(REPO_ROOT, "dist", "exporter", "columns.scala"),
      join(REPO_ROOT, "dist", "incremental", "sidecar", "Main.scala"),
    ];
    if (required.some((p) => !existsSync(p))) {
      const build = Bun.spawnSync(["bun", "scripts/build.ts"], { cwd: REPO_ROOT });
      if (build.exitCode !== 0) {
        throw new Error(`SDK build failed in beforeAll:\n${build.stderr.toString()}`);
      }
    }
  });

  test("builtin rule helpers list, resolve, validate, and guard against path traversal", () => {
    const dir = getBuiltinRulesDir();
    expect(dir).toBe(join(REPO_ROOT, "rules"));

    const names = listBuiltinRules();
    expect(names).toHaveLength(31);
    expect(names).toContain("domain-logic-leakage");
    expect(names).toContain("terraform-iam-and-secret-guard");
    expect(names).not.toContain("registry");

    const loaded = loadBuiltinRule("domain-logic-leakage");
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(validateGraph(loaded.spec).ok).toBe(true);
    }

    const withExt = loadBuiltinRule("terraform-iam-and-secret-guard.yaml");
    expect(withExt.ok).toBe(true);

    const traversal = loadBuiltinRule("../package.json");
    expect(traversal.ok).toBe(false);

    const reg = loadBuiltinRule("registry");
    expect(reg.ok).toBe(false);
  });

  test("ArtifactAnalyzerProvider runs artifact-only rules without Joern and rejects CPG builds", async () => {
    const loaded = loadBuiltinRule("terraform-iam-and-secret-guard");
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const profileParsed = parse(readFileSync(join(REPO_ROOT, "rules/profiles/example-terraform-iam-and-secrets.yaml"), "utf8")) as Record<string, unknown>;
    const repo = mkdtempSync(join(tmpdir(), "codicta-sdk-artifact-"));
    try {
      git(repo, "init", "-q");
      mkdirSync(join(repo, "infra"), { recursive: true });
      writeFileSync(join(repo, "infra/iam.tf"), 'resource "google_project_iam_member" "ok" {\n  role = "roles/viewer"\n}\n');
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "base");
      const base = git(repo, "rev-parse", "HEAD");

      writeFileSync(join(repo, "infra/iam.tf"), 'resource "google_project_iam_member" "bad" {\n  role = "roles/owner"\n}\n');
      git(repo, "commit", "-qam", "head");
      const head = git(repo, "rev-parse", "HEAD");

      const analyzer = new ArtifactAnalyzerProvider();
      const jev: JevProvider = {
        assertConfigured() {},
        async judge() {
          return {
            model: "fake",
            answers: { policyCompliance: { type: "choice", choice: "compliant", probabilities: { compliant: 1 }, confidence: 1 } },
          };
        },
      };

      const res = await runGraph(
        loaded.spec,
        { repo, base, head, profile: profileParsed, matchers: profileParsed.matchers },
        { providers: { analyzer, jev } },
      );
      expect(res.runtime.status).toBe("completed");
      expect(res.runtime.errors).toEqual([]);
      expect((res.outputs.review?.findings as unknown[]).length).toBe(1);

      await expect(
        analyzer.build({ signal: new AbortController().signal }, repo, { language: "JSSRC", includeFiles: ["**/*.tf"] }),
      ).rejects.toThrow(ProviderError);
      await expect(
        analyzer.build({ signal: new AbortController().signal }, repo, {}),
      ).rejects.toThrow(ProviderError);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("checkCodictaEnvironment supports artifact-only mode and reports Joern/JDK/greadlink/toolchain status accurately", async () => {
    const artifactEnv = await checkCodictaEnvironment({ requireJoern: false });
    expect(artifactEnv.ok).toBe(true);
    expect(artifactEnv.runtime).toBe("bun");
    expect(artifactEnv.resolved.git).toBeTruthy();
    expect(artifactEnv.checks.map((c) => c.tool)).toEqual(["git"]);

    const dir = mkdtempSync(join(tmpdir(), "codicta-env-probe-"));
    try {
      const binDir = join(dir, "bin");
      const javaHome17 = join(dir, "jdk17");
      const javaHome21 = join(dir, "jdk21");
      const joernHome = join(dir, "joern");

      writeExecutable(join(binDir, "git"), "#!/bin/sh\necho 'git version 2.47.0'\n");
      writeExecutable(join(binDir, "greadlink"), "#!/bin/sh\necho '/tmp/resolved'\n");
      writeExecutable(join(binDir, "go"), "#!/bin/sh\necho 'go version go1.24.0 darwin/arm64'\n");
      writeExecutable(join(binDir, "cargo"), "#!/bin/sh\necho 'cargo 1.85.0'\n");
      writeExecutable(join(javaHome17, "bin", "java"), "#!/bin/sh\necho 'openjdk version \"17.0.12\"' >&2\n");
      writeExecutable(join(javaHome21, "bin", "java"), "#!/bin/sh\necho 'openjdk version \"21.0.5\"' >&2\n");
      writeExecutable(join(joernHome, "joern-parse"), "#!/bin/sh\nexit 0\n");
      writeExecutable(join(joernHome, "joern"), "#!/bin/sh\nexit 0\n");
      mkdirSync(join(joernHome, "lib"), { recursive: true });
      writeFileSync(join(joernHome, "lib", "io.joern.joern-cli-4.0.701.jar"), "");

      const badJava = await checkCodictaEnvironment({
        joernHome,
        javaHome: javaHome17,
        env: { PATH: binDir },
      });
      expect(badJava.ok).toBe(false);
      expect(badJava.missing.map((m) => [m.tool, m.status])).toEqual([["java", "incompatible"]]);

      const fullOk = await checkCodictaEnvironment({
        joernHome,
        javaHome: javaHome21,
        env: { PATH: binDir },
        languages: ["GOLANG", "RUST"],
      });
      expect(fullOk.ok).toBe(true);
      expect(fullOk.missing).toEqual([]);
      expect(fullOk.resolved.joernHome).toBe(joernHome);
      expect(fullOk.resolved.javaHome).toBe(javaHome21);
      expect(fullOk.checks.find((c) => c.tool === "joern")?.version).toBe("4.0.701");
      expect(fullOk.checks.find((c) => c.tool === "go")?.status).toBe("ok");
      expect(fullOk.checks.find((c) => c.tool === "cargo")?.status).toBe("ok");

      const provider = new JoernAnalyzerProvider({ joernHome, javaHome: javaHome21, env: { PATH: binDir } });
      const viaProvider = await provider.check({ languages: ["GOLANG"] });
      expect(viaProvider.ok).toBe(true);
      expect(viaProvider.checks.some((c) => c.tool === "go")).toBe(true);

      const missingJoernDir = join(dir, "empty-joern");
      mkdirSync(missingJoernDir, { recursive: true });
      const missingParse = await checkCodictaEnvironment({
        joernHome: missingJoernDir,
        javaHome: javaHome21,
        env: { PATH: binDir },
      });
      expect(missingParse.ok).toBe(false);
      expect(missingParse.missing.some((m) => m.tool === "joern" && m.status === "missing")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("built ESM bundles work in both Node.js and Bun, and types pass NodeNext consumer check", () => {
    const consumer = mkdtempSync(join(tmpdir(), "codicta-consumer-"));
    try {
      mkdirSync(join(consumer, "node_modules"), { recursive: true });
      symlinkSync(REPO_ROOT, join(consumer, "node_modules", "codicta"), "dir");
      symlinkSync(join(REPO_ROOT, "node_modules", "yaml"), join(consumer, "node_modules", "yaml"), "dir");

      const runtimeScript = [
        'import assert from "node:assert/strict";',
        'import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";',
        'import { execFileSync } from "node:child_process";',
        'import { tmpdir } from "node:os";',
        'import { join } from "node:path";',
        'import { parse } from "yaml";',
        'import {',
        '  ArtifactAnalyzerProvider,',
        '  checkCodictaEnvironment,',
        '  getBuiltinRulesDir,',
        '  listBuiltinRules,',
        '  loadBuiltinRule,',
        '  runGraph,',
        '} from "codicta";',
        'const envReport = await checkCodictaEnvironment({ requireJoern: false });',
        'assert.equal(envReport.ok, true);',
        'assert.ok(listBuiltinRules().includes("terraform-iam-and-secret-guard"));',
        'const loaded = loadBuiltinRule("terraform-iam-and-secret-guard");',
        'assert.equal(loaded.ok, true);',
        'const profile = parse(readFileSync(join(getBuiltinRulesDir(), "profiles/example-terraform-iam-and-secrets.yaml"), "utf8"));',
        'const repo = mkdtempSync(join(tmpdir(), "codicta-dist-smoke-"));',
        'try {',
        '  const git = (...args) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" }).trim();',
        '  git("init", "-q");',
        '  mkdirSync(join(repo, "infra"), { recursive: true });',
        '  writeFileSync(join(repo, "infra/a.tf"), "resource \\"google_project_iam_member\\" \\"a\\" {\\n  role = \\"roles/viewer\\"\\n}\\n");',
        '  git("add", "."); git("commit", "-qm", "base");',
        '  const base = git("rev-parse", "HEAD");',
        '  writeFileSync(join(repo, "infra/a.tf"), "resource \\"google_project_iam_member\\" \\"a\\" {\\n  role = \\"roles/owner\\"\\n}\\n");',
        '  git("commit", "-qam", "head");',
        '  const head = git("rev-parse", "HEAD");',
        '  const jev = { assertConfigured() {}, async judge() { return { model: "m", answers: { policyCompliance: { type: "choice", choice: "compliant", probabilities: { compliant: 1 }, confidence: 1 } } }; } };',
        '  const res = await runGraph(loaded.spec, { repo, base, head, profile, matchers: profile.matchers }, { providers: { analyzer: new ArtifactAnalyzerProvider(), jev } });',
        '  assert.equal(res.runtime.status, "completed");',
        '  assert.equal(res.outputs.review.findings.length, 1);',
        // More statements than Node.js accepts as arguments of one call.
        '  const statements = 150_000;',
        '  writeFileSync(join(repo, "dump.sql"), Array.from({ length: statements }, (_, i) => `SELECT ${i};`).join("\\n"));',
        '  const analyzer = new ArtifactAnalyzerProvider(), ctx = { signal: new AbortController().signal };',
        '  const graph = await analyzer.build(ctx, repo, { includeFiles: ["dump.sql"] });',
        '  const [dump] = await analyzer.query(ctx, graph, { op: "select", label: "FILE" });',
        '  assert.equal(dump.fields.blocks.length, statements);',
        '} finally { rmSync(repo, { recursive: true, force: true }); }',
        'console.log(JSON.stringify({ runtime: envReport.runtime }));',
      ].join("\n");

      writeFileSync(join(consumer, "smoke.mjs"), runtimeScript, "utf8");

      const nodeRun = Bun.spawnSync(["node", join(consumer, "smoke.mjs")], { cwd: consumer });
      if (nodeRun.exitCode !== 0) {
        throw new Error(`Node ESM smoke test failed:\n${nodeRun.stderr.toString()}`);
      }
      expect(JSON.parse(nodeRun.stdout.toString().trim())).toEqual({ runtime: "node" });

      const bunRun = Bun.spawnSync(["bun", join(consumer, "smoke.mjs")], { cwd: consumer });
      if (bunRun.exitCode !== 0) {
        throw new Error(`Bun ESM smoke test failed:\n${bunRun.stderr.toString()}`);
      }
      expect(JSON.parse(bunRun.stdout.toString().trim())).toEqual({ runtime: "bun" });

      writeFileSync(
        join(consumer, "consumer.ts"),
        [
          'import {',
          '  ArtifactAnalyzerProvider,',
          '  JoernAnalyzerProvider,',
          '  checkCodictaEnvironment,',
          '  loadBuiltinRule,',
          '  runGraph,',
          '  type CodictaEnvironmentReport,',
          '  type JoernLanguage,',
          '} from "codicta";',
          'const lang: JoernLanguage = "JSSRC";',
          'const analyzer = new ArtifactAnalyzerProvider();',
          'const joern = new JoernAnalyzerProvider({ joernHome: "/opt/joern" });',
          'const reportPromise: Promise<CodictaEnvironmentReport> = checkCodictaEnvironment({ languages: [lang], requireJoern: false });',
          'void analyzer; void joern; void loadBuiltinRule; void runGraph; void reportPromise;',
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(consumer, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ES2024",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            skipLibCheck: false,
          },
          include: ["consumer.ts"],
        }),
        "utf8",
      );

      const typecheckRun = Bun.spawnSync(["bun", "check", "-p", join(consumer, "tsconfig.json")], { cwd: consumer });
      if (typecheckRun.exitCode !== 0) {
        throw new Error(`NodeNext consumer typecheck failed:\n${typecheckRun.stdout.toString()}\n${typecheckRun.stderr.toString()}`);
      }
    } finally {
      rmSync(consumer, { recursive: true, force: true });
    }
  }, 60_000);
});
