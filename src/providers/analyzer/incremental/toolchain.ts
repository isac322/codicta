import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import * as path from "node:path";
import { ProviderError } from "../../../spec/errors";
import type { ExecutionContext } from "../../../spec/types";
import { runTool } from "../command";
import { readJoernJarVersion, resolveExecutable } from "../environment";
import { SharedJobs } from "./shared-job";

/**
 * The sidecar replays Joern's passes one by one and depends on their order and
 * internals. Another version needs the differential tests to pass first.
 */
export const VERIFIED_JOERN = "4.0.721";

export interface ToolchainConfig {
  joernHome: string;
  /** Environment of Joern subprocesses, with `JAVA_HOME`, `PATH` and `JAVA_OPTS` as for Joern's own scripts. */
  env: Record<string, string>;
  /** Scala sources to compile, absolute paths. */
  sources: readonly string[];
}

export interface Toolchain {
  /** Identifies what determines a graph besides the sources: the sidecar and the verified Joern version. */
  fingerprint: string;
  /** Command that runs the sidecar; the caller appends the entry point's arguments. */
  command(options?: { recordClasses?: string }): [string, ...string[]];
  /** Class archive for a faster JVM start, which a prebuild records. */
  classArchive: string;
  archived: boolean;
  env: Record<string, string>;
}

const MAIN_CLASS = "codicta.incremental.Main";
const JAR = "sidecar.jar";

async function exists(file: string): Promise<boolean> {
  return access(file).then(() => true, () => false);
}

/** Compiles the sidecar with the Scala compiler of the user's Joern distribution, once per directory. */
export class SidecarToolchain {
  private readonly compilations = new SharedJobs<void>();
  private ready: Toolchain | undefined;

  constructor(private readonly config: ToolchainConfig, private readonly directory: string) {}

  /** Whether the installed Joern is the one the sidecar is verified with. */
  async supported(): Promise<boolean> {
    return await readJoernJarVersion(this.config.joernHome) === VERIFIED_JOERN;
  }

  async get(ctx: ExecutionContext): Promise<Toolchain> {
    if (this.ready !== undefined) return this.ready;
    const { joernHome, env, sources } = this.config;
    const java = env.JAVA_HOME ? path.join(env.JAVA_HOME, "bin", "java") : await resolveExecutable("java", env.PATH);
    if (java === undefined) throw new ProviderError("config", "incremental builds need javaHome or java on PATH");
    const [lib, frontendLib, runtime, home, ...texts] = await Promise.all([
      readdir(path.join(joernHome, "lib")),
      readdir(path.join(joernHome, "frontends", "jssrc2cpg", "lib")),
      realpath(java),
      realpath(joernHome),
      ...sources.map((file) => readFile(file, { encoding: "utf8", signal: ctx.signal })),
    ]);
    // Joern's own jars plus the JavaScript frontend, whose other libraries are the same.
    const jars = [
      ...lib.filter((name) => name.endsWith(".jar")).sort().map((name) => path.join(home, "lib", name)),
      ...frontendLib.filter((name) => /^io\.joern\.jssrc2cpg-[0-9.]+\.jar$/.test(name))
        .map((name) => path.join(home, "frontends", "jssrc2cpg", "lib", name)),
    ];
    const fingerprint = createHash("sha256").update(JSON.stringify([VERIFIED_JOERN, texts])).digest("hex").slice(0, 16);
    const target = path.join(this.directory, `sidecar-${fingerprint}`);
    // The JVM rejects a class archive once a jar has another path, so a moved directory gets a new archive.
    const platform = createHash("sha256").update(JSON.stringify([runtime, jars, target])).digest("hex").slice(0, 16);
    const options = [
      ...(env.JAVA_OPTS ?? "").split(/\s+/).filter((option) => option !== ""),
      "-XX:+UseG1GC",
      // JVM warnings go to stdout by default, where the sidecar writes its answers.
      "-Xlog:disable",
      "-Xlog:all=warning:stderr",
      `-Dlog4j.configurationFile=${path.join(home, "conf", "log4j2.xml")}`,
    ];
    if (!(await exists(path.join(target, JAR)))) {
      await this.compilations.run(ctx, target, (context) => this.compile(context, [java, ...options], jars, target));
    }
    const classArchive = path.join(target, `classes-${platform}.jsa`);
    const archived = await exists(classArchive);
    const toolchain: Toolchain = {
      fingerprint,
      classArchive,
      archived,
      // Recovery warns about every expression it does not model.
      env: { ...env, SL_LOGGING_LEVEL: "ERROR" },
      command: ({ recordClasses } = {}) => [
        java,
        ...options,
        ...(recordClasses !== undefined ? [`-XX:ArchiveClassesAtExit=${recordClasses}`]
          : archived ? [`-XX:SharedArchiveFile=${classArchive}`, "-Xshare:auto"] : []),
        "-cp",
        [path.join(target, JAR), ...jars].join(path.delimiter),
        MAIN_CLASS,
      ],
    };
    // Look for the class archive again until there is one.
    if (archived) this.ready = toolchain;
    return toolchain;
  }

  private async compile(ctx: ExecutionContext, java: [string, ...string[]], jars: readonly string[], target: string): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const scratch = await mkdtemp(path.join(this.directory, ".sidecar-"));
    try {
      const output = path.join(scratch, "out");
      await mkdir(output);
      const compiler = ["-cp", jars.join(path.delimiter), "dotty.tools.dotc.Main", "-usejavacp", "-nowarn"];
      await runTool(ctx, [...java, ...compiler, "-d", path.join(output, JAR), ...this.config.sources], scratch, this.config.env);
      await publishDirectory(output, target);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async close(): Promise<void> {
    await this.compilations.cancel();
  }
}

/** Moves a complete directory into place. If another writer was first, theirs stays and the result is false. */
export async function publishDirectory(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOTEMPTY" || error.code === "EEXIST")) return false;
    throw error;
  }
}
