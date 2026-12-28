import { spawn } from "node:child_process";
import { access, constants, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { JoernLanguage } from "../../spec/analyzer-options";

export type DependencyStatus = "ok" | "missing" | "incompatible" | "error";

export interface DependencyCheck {
  readonly tool: "git" | "java" | "joern" | "greadlink" | "go" | "callgraph" | "ty" | "cargo";
  readonly required: boolean;
  readonly status: DependencyStatus;
  readonly path?: string;
  readonly version?: string;
  readonly message: string;
  readonly hint?: string;
}

export interface CheckCodictaEnvironmentOptions {
  /** Joern CLI distribution directory containing `joern` and `joern-parse`. */
  readonly joernHome?: string;
  /** JDK home directory (checks `<javaHome>/bin/java`). */
  readonly javaHome?: string;
  /** Environment map used for resolution and probe commands (defaults to a filtered copy of `process.env`). */
  readonly env?: Readonly<Record<string, string>>;
  /** Languages intended for CPG analysis. Additional resolvers are opt-in through their executable paths. */
  readonly languages?: readonly JoernLanguage[];
  /** Explicit Go executable for GOLANG; otherwise checks PATH. */
  readonly goPath?: string;
  /** Explicit x/tools callgraph executable for optional GOLANG enrichment. */
  readonly callgraphPath?: string;
  /** Explicit ty executable for optional PYTHONSRC enrichment. */
  readonly tyPath?: string;
  /** Explicit Cargo executable for RUST; otherwise checks PATH. */
  readonly cargoPath?: string;
  /** Require Joern + JDK 21+ (+ `greadlink` on macOS). Default `true`. Set `false` for artifact-only runs. */
  readonly requireJoern?: boolean;
  /** Minimum accepted Java major version. Default `21`. */
  readonly minJavaMajor?: number;
  /** Per-command probe timeout in ms. Default `10_000`. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface CodictaEnvironmentReport {
  readonly ok: boolean;
  readonly runtime: "bun" | "node";
  readonly platform: string;
  readonly resolved: {
    readonly git?: string;
    readonly java?: string;
    readonly javaHome?: string;
    readonly joernHome?: string;
    readonly greadlink?: string;
  };
  readonly checks: readonly DependencyCheck[];
  readonly missing: readonly DependencyCheck[];
}

interface BunRuntimeGlobal {
  readonly Bun?: {
    readonly which?: (cmd: string, options?: { PATH?: string }) => string | null;
  };
}

interface ProbeResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly error?: Error;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MIN_JAVA_MAJOR = 21;
const OUTPUT_LIMIT = 8192;

function currentEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function normalizePathEntries(pathValue: string | undefined): string[] {
  if (!pathValue) return [];
  return pathValue.split(path.delimiter).filter((entry) => entry.length > 0);
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (process.platform !== "win32") {
      await access(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

export async function resolveExecutable(command: string, pathEnv: string | undefined): Promise<string | undefined> {
  const bunWhich = (globalThis as BunRuntimeGlobal).Bun?.which;
  if (typeof bunWhich === "function") {
    const found = bunWhich(command, { PATH: pathEnv ?? "" });
    return found ?? undefined;
  }
  const exts =
    process.platform === "win32" && path.extname(command) === ""
      ? [".exe", ".cmd", ".bat", ""]
      : [""];
  for (const dir of normalizePathEntries(pathEnv)) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${command}${ext}`);
      if (await isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function runProbe(
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  if (signal?.aborted) {
    return Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: false, error: new Error("aborted") });
  }
  return new Promise<ProbeResult>((resolve) => {
    const child = spawn(command, [...args], {
      cwd: tmpdir(),
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const append = (cur: string, chunk: Buffer): string => (cur + chunk.toString("utf8")).slice(-OUTPUT_LIMIT);
    child.stdout.on("data", (c: Buffer) => {
      stdout = append(stdout, c);
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr = append(stderr, c);
    });

    const onAbort = (): void => {
      child.kill("SIGTERM");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const finish = (res: ProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };

    child.once("error", (err) => finish({ code: null, stdout, stderr, timedOut, error: err }));
    child.once("close", (code) => finish({ code, stdout, stderr, timedOut }));
  });
}

function parseJavaVersion(output: string): { version?: string; major?: number } {
  const quoted = output.match(/version\s+"([^"]+)"/i)?.[1];
  const raw = quoted ?? output.match(/\b([0-9]+(?:\.[0-9]+){0,3}[^\s"]*)/)?.[1];
  if (raw === undefined) return {};
  const parts = raw.split(/[._+-]/);
  const first = Number(parts[0]);
  if (!Number.isFinite(first)) return { version: raw };
  const major = first === 1 && parts.length > 1 ? Number(parts[1]) : first;
  return Number.isFinite(major) ? { version: raw, major } : { version: raw };
}

export async function readJoernJarVersion(joernHome: string): Promise<string | undefined> {
  const libDir = path.join(joernHome, "lib");
  if (!(await isDirectory(libDir))) return undefined;
  try {
    const entries = await readdir(libDir);
    for (const name of entries) {
      const cli = name.match(/^io\.joern\.joern-cli-([0-9]+\.[0-9]+\.[0-9]+[^/]*)\.jar$/);
      if (cli?.[1] !== undefined) return cli[1];
    }
    for (const name of entries) {
      const x2cpg = name.match(/^io\.joern\.x2cpg-([0-9]+\.[0-9]+\.[0-9]+[^/]*)\.jar$/);
      if (x2cpg?.[1] !== undefined) return x2cpg[1];
    }
  } catch {
    // unreadable lib directory is non-fatal
  }
  return undefined;
}

async function resolveJoernHomeCandidate(
  options: CheckCodictaEnvironmentOptions,
  env: Record<string, string>,
): Promise<string | undefined> {
  if (options.joernHome !== undefined && options.joernHome !== "") {
    return path.resolve(options.joernHome);
  }
  if (typeof env.JOERN_HOME === "string" && env.JOERN_HOME !== "") {
    return path.resolve(env.JOERN_HOME);
  }
  if (typeof env.JOERN_PATH === "string" && env.JOERN_PATH !== "") {
    const resolved = path.resolve(env.JOERN_PATH);
    return (await isDirectory(resolved)) ? resolved : path.dirname(resolved);
  }
  const onPath = await resolveExecutable("joern-parse", env.PATH);
  return onPath === undefined ? undefined : path.dirname(onPath);
}

async function checkSimpleBinary(
  tool: "git" | "go" | "cargo" | "callgraph" | "ty",
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  hint: string,
  executable?: string,
): Promise<DependencyCheck> {
  const exe = executable === undefined
    ? await resolveExecutable(tool, env.PATH)
    : path.isAbsolute(executable) && await isExecutableFile(executable) ? executable : undefined;
  if (exe === undefined) {
    const message = executable === undefined ? `${tool} was not found in PATH` : `configured ${tool} executable was not found`;
    return { tool, required: true, status: "missing", message, hint };
  }
  const probe = await runProbe(exe, args, env, timeoutMs, signal);
  if (probe.error !== undefined || probe.timedOut || probe.code !== 0) {
    const detail = probe.error?.message ?? (probe.timedOut ? "timed out" : `exit ${String(probe.code)}`);
    return { tool, required: true, status: "error", path: exe, message: `${tool} probe failed (${detail})`, hint };
  }
  const line = `${probe.stdout}\n${probe.stderr}`.trim().split(/\r?\n/)[0]?.trim();
  return {
    tool,
    required: true,
    status: "ok",
    path: exe,
    version: line && line.length > 0 ? line : undefined,
    message: line && line.length > 0 ? line : `${tool} is available`,
  };
}

/**
 * Inspects whether external tools required by Codicta (`git`, and optionally
 * JDK 21+, Joern CLI, macOS `greadlink`, `go`, `callgraph`, `ty`, `cargo`) are available.
 */
export async function checkCodictaEnvironment(
  options: CheckCodictaEnvironmentOptions = {},
): Promise<CodictaEnvironmentReport> {
  options.signal?.throwIfAborted();
  const baseEnv: Record<string, string> = options.env !== undefined ? { ...options.env } : currentEnv();
  const requireJoern = options.requireJoern ?? true;
  const minJavaMajor = options.minJavaMajor ?? DEFAULT_MIN_JAVA_MAJOR;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runtime: "bun" | "node" = (globalThis as BunRuntimeGlobal).Bun !== undefined ? "bun" : "node";

  const checks: DependencyCheck[] = [];
  let resolvedGit: string | undefined;
  let resolvedJava: string | undefined;
  let resolvedJavaHome: string | undefined;
  let resolvedJoernHome: string | undefined;
  let resolvedGreadlink: string | undefined;

  const gitCheck = await checkSimpleBinary(
    "git",
    ["--version"],
    baseEnv,
    timeoutMs,
    options.signal,
    "Install git and ensure it is on PATH.",
  );
  checks.push(gitCheck);
  if (gitCheck.status === "ok") resolvedGit = gitCheck.path;

  if (requireJoern) {
    const effectiveJavaHome =
      options.javaHome !== undefined && options.javaHome !== ""
        ? path.resolve(options.javaHome)
        : typeof baseEnv.JAVA_HOME === "string" && baseEnv.JAVA_HOME !== ""
          ? path.resolve(baseEnv.JAVA_HOME)
          : undefined;

    let javaExe: string | undefined;
    if (effectiveJavaHome !== undefined) {
      const candidate = path.join(effectiveJavaHome, "bin", process.platform === "win32" ? "java.exe" : "java");
      if (await isExecutableFile(candidate)) javaExe = candidate;
    } else {
      javaExe = await resolveExecutable("java", baseEnv.PATH);
    }

    if (javaExe === undefined) {
      checks.push({
        tool: "java",
        required: true,
        status: "missing",
        message: effectiveJavaHome !== undefined ? `java binary not found under ${effectiveJavaHome}/bin` : "java was not found in PATH",
        hint: `Install JDK ${minJavaMajor}+ and set javaHome or JAVA_HOME.`,
      });
    } else {
      const javaEnv: Record<string, string> =
        effectiveJavaHome !== undefined
          ? {
              ...baseEnv,
              JAVA_HOME: effectiveJavaHome,
              PATH: baseEnv.PATH
                ? `${path.join(effectiveJavaHome, "bin")}${path.delimiter}${baseEnv.PATH}`
                : path.join(effectiveJavaHome, "bin"),
            }
          : baseEnv;
      const probe = await runProbe(javaExe, ["-version"], javaEnv, timeoutMs, options.signal);
      if (probe.error !== undefined || probe.timedOut || probe.code !== 0) {
        const detail = probe.error?.message ?? (probe.timedOut ? "timed out" : `exit ${String(probe.code)}`);
        checks.push({
          tool: "java",
          required: true,
          status: "error",
          path: javaExe,
          message: `java -version failed (${detail})`,
          hint: `Ensure a working JDK ${minJavaMajor}+ is installed.`,
        });
      } else {
        const parsed = parseJavaVersion(`${probe.stderr}\n${probe.stdout}`);
        resolvedJava = javaExe;
        resolvedJavaHome = effectiveJavaHome ?? path.dirname(path.dirname(javaExe));
        if (parsed.major !== undefined && parsed.major < minJavaMajor) {
          checks.push({
            tool: "java",
            required: true,
            status: "incompatible",
            path: javaExe,
            version: parsed.version,
            message: `Java ${parsed.version ?? String(parsed.major)} is older than required JDK ${minJavaMajor}+`,
            hint: `Install JDK ${minJavaMajor}+ and pass javaHome or set JAVA_HOME.`,
          });
        } else {
          checks.push({
            tool: "java",
            required: true,
            status: "ok",
            path: javaExe,
            version: parsed.version,
            message: parsed.version ? `Java ${parsed.version}` : "Java is available",
          });
        }
      }
    }

    const joernCandidate = await resolveJoernHomeCandidate(options, baseEnv);
    if (joernCandidate === undefined) {
      checks.push({
        tool: "joern",
        required: true,
        status: "missing",
        message: "Joern distribution directory was not provided and joern-parse was not found in PATH",
        hint: "Install Joern CLI v4.0.701+ and pass joernHome (or use ArtifactAnalyzerProvider for artifact-only rules).",
      });
    } else {
      const joernBin = path.join(joernCandidate, "joern");
      const joernParseBin = path.join(joernCandidate, "joern-parse");
      const hasJoern = await isExecutableFile(joernBin);
      const hasParse = await isExecutableFile(joernParseBin);
      if (!hasJoern || !hasParse) {
        const missingBins = [!hasJoern ? "joern" : null, !hasParse ? "joern-parse" : null].filter(Boolean).join(", ");
        checks.push({
          tool: "joern",
          required: true,
          status: "missing",
          path: joernCandidate,
          message: `Missing executable ${missingBins} in ${joernCandidate}`,
          hint: "Point joernHome to a complete Joern CLI distribution directory containing joern and joern-parse.",
        });
      } else {
        resolvedJoernHome = joernCandidate;
        const version = await readJoernJarVersion(joernCandidate);
        checks.push({
          tool: "joern",
          required: true,
          status: "ok",
          path: joernCandidate,
          version,
          message: version ? `Joern ${version}` : `Joern CLI ready at ${joernCandidate}`,
        });
      }
    }

    if (process.platform === "darwin") {
      const greadlink = await resolveExecutable("greadlink", baseEnv.PATH);
      if (greadlink === undefined) {
        checks.push({
          tool: "greadlink",
          required: true,
          status: "missing",
          message: "greadlink was not found in PATH (required on macOS for Joern scripts)",
          hint: "Install GNU coreutils (`brew install coreutils` or provide a `greadlink` wrapper) and add it to PATH.",
        });
      } else {
        const probe = await runProbe(greadlink, ["-f", "."], baseEnv, timeoutMs, options.signal);
        if (probe.error !== undefined || probe.timedOut || probe.code !== 0 || probe.stdout.trim() === "") {
          checks.push({
            tool: "greadlink",
            required: true,
            status: "incompatible",
            path: greadlink,
            message: "greadlink -f failed (ensure GNU readlink is wrapped/invoked rather than a multicall symlink)",
            hint: "Provide a wrapper script named greadlink that execs GNU readlink.",
          });
        } else {
          resolvedGreadlink = greadlink;
          checks.push({
            tool: "greadlink",
            required: true,
            status: "ok",
            path: greadlink,
            message: "greadlink -f succeeded",
          });
        }
      }
    }
  }

  const langs = new Set(options.languages ?? []);
  if (langs.has("GOLANG")) {
    checks.push(
      await checkSimpleBinary(
        "go",
        ["version"],
        { ...baseEnv, GOTOOLCHAIN: "local", GOENV: "off" },
        timeoutMs,
        options.signal,
        "Install Go and ensure `go` is available in PATH / env.PATH for GOLANG analysis.",
        options.goPath,
      ),
    );
    if (options.callgraphPath !== undefined) {
      checks.push(await checkSimpleBinary(
        "callgraph", ["-help"], baseEnv, timeoutMs, options.signal,
        "Install golang.org/x/tools/cmd/callgraph and pass its absolute path.", options.callgraphPath,
      ));
    }
  }
  if (langs.has("PYTHONSRC") && options.tyPath !== undefined) {
    checks.push(await checkSimpleBinary(
      "ty", ["--version"], baseEnv, timeoutMs, options.signal,
      "Install ty and pass its absolute path.", options.tyPath,
    ));
  }
  if (langs.has("RUST")) {
    checks.push(
      await checkSimpleBinary(
        "cargo",
        ["--version"],
        baseEnv,
        timeoutMs,
        options.signal,
        "Install Rust (`cargo` and `rustc`) and ensure it is available in PATH / env.PATH for RUST analysis.",
        options.cargoPath,
      ),
    );
  }

  const missing = checks.filter((check) => check.required && check.status !== "ok");
  return {
    ok: missing.length === 0,
    runtime,
    platform: process.platform,
    resolved: {
      git: resolvedGit,
      java: resolvedJava,
      javaHome: resolvedJavaHome,
      joernHome: resolvedJoernHome,
      greadlink: resolvedGreadlink,
    },
    checks,
    missing,
  };
}
