import { statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { JoernAnalyzerProviderConfig, SnapshotOptions } from "../src/api";

function setting(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

function joernHome(): string | undefined {
  for (const candidate of [setting("JOERN_HOME"), setting("JOERN_PATH")]) {
    if (candidate === undefined) continue;
    const resolved = path.resolve(candidate);
    const found = statSync(resolved, { throwIfNoEntry: false });
    if (found !== undefined) return found.isDirectory() ? resolved : path.dirname(resolved);
  }
  return undefined;
}

/** Prebuilds and reviews must treat missing Git LFS objects alike. */
export function snapshotOptions(): SnapshotOptions {
  const missingLfsObjects = setting("CODICTA_MISSING_LFS");
  if (missingLfsObjects === undefined) return {};
  if (missingLfsObjects !== "error" && missingLfsObjects !== "pointer") {
    throw new Error('CODICTA_MISSING_LFS must be "error" or "pointer"');
  }
  return { missingLfsObjects };
}

/** Provider settings from environment variables, shared by the scripts; undefined without a Joern installation. */
export function joernConfig(): JoernAnalyzerProviderConfig | undefined {
  const home = joernHome();
  if (home === undefined) return undefined;
  const env: Record<string, string> = {
    PATH: setting("PATH") ?? "/usr/bin:/bin",
    HOME: setting("HOME") ?? os.homedir(),
    TMPDIR: setting("TMPDIR") ?? os.tmpdir(),
  };
  for (const key of ["LANG", "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "GOMODCACHE", "GOROOT", "GOCACHE"]) {
    const value = setting(key);
    if (value !== undefined) env[key] = value;
  }
  const javaHome = setting("JAVA_HOME");
  const maxHeap = setting("JAVA_MAX_HEAP");
  const directory = setting("CODICTA_PREBUILD_DIR");
  const repository = setting("CODICTA_REPOSITORY");
  return {
    joernHome: home,
    env,
    ...(javaHome === undefined ? {} : { javaHome }),
    ...(maxHeap === undefined ? {} : { maxHeap }),
    ...(directory === undefined ? {} : {
      incremental: { directory: path.resolve(directory), ...(repository === undefined ? {} : { repository }) },
    }),
  };
}
