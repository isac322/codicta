#!/usr/bin/env bun
import * as path from "node:path";
import { parseArgs } from "node:util";
import { JoernAnalyzerProvider } from "../src/api";
import { joernConfig, snapshotOptions } from "./joern-config";

const { values: { dir, revision } } = parseArgs({ options: { dir: { type: "string" }, revision: { type: "string" } } });
if (dir === undefined || revision === undefined) {
  console.error("Usage: CODICTA_PREBUILD_DIR=<directory> bun scripts/prebuild.ts --dir <checkout_dir> --revision <default_branch_commit>");
  process.exit(2);
}
const config = joernConfig();
if (config === undefined) {
  console.error("prebuild: set JOERN_HOME or JOERN_PATH");
  process.exit(2);
}
if (config.incremental === undefined) {
  console.error("prebuild: set CODICTA_PREBUILD_DIR");
  process.exit(2);
}

const interrupt = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => interrupt.abort(new Error(`stopped by ${signal}`)));
const analyzer = new JoernAnalyzerProvider(config);
try {
  console.log(JSON.stringify(await analyzer.prebuild(interrupt, { repo: path.resolve(dir), revision, ...snapshotOptions() })));
} finally {
  await analyzer.close({ signal: new AbortController().signal });
}
