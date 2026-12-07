import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { diff, disposeWorktree, materialize } from "../src/nodes/git";
import { ProviderError } from "../src/spec/errors";
import type { ExecutionContext } from "../src/spec/types";

const GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: "2024-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_DATE: "2024-01-01T00:00:00Z",
  // Fixture-only config: no background maintenance/gc (would mutate .git after commit) and no signing.
  GIT_CONFIG_COUNT: "4",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
  GIT_CONFIG_KEY_2: "commit.gpgsign",
  GIT_CONFIG_VALUE_2: "false",
  GIT_CONFIG_KEY_3: "tag.gpgsign",
  GIT_CONFIG_VALUE_3: "false",
};

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codicta-fixture-")));
  scratch.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

class Fixture {
  readonly dir = scratchDir();

  constructor() {
    git(this.dir, ["init", "-q", "-b", "main", "."]);
  }

  write(path: string, content: string | Uint8Array, mode = 0o644): this {
    const full = join(this.dir, path);
    mkdirSync(dirname(full), { recursive: true });
    rmSync(full, { force: true });
    writeFileSync(full, content, { mode });
    return this;
  }

  link(path: string, target: string): this {
    const full = join(this.dir, path);
    mkdirSync(dirname(full), { recursive: true });
    rmSync(full, { force: true });
    symlinkSync(target, full);
    return this;
  }

  remove(path: string): this {
    rmSync(join(this.dir, path), { recursive: true, force: true });
    return this;
  }

  commit(message = "commit"): string {
    git(this.dir, ["add", "-A"]);
    git(this.dir, ["commit", "-q", "--allow-empty", "-m", message]);
    return git(this.dir, ["rev-parse", "HEAD"]);
  }
}

/** Every path under `root` (including `.git`) with type, mode, mtime and content/target digest. */
function repoState(root: string): Map<string, string> {
  const state = new Map<string, string>();
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(root, rel))) {
      const path = rel === "" ? name : `${rel}/${name}`;
      const full = join(root, path);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) state.set(path, `link:${readlinkSync(full)}`);
      else if (info.isDirectory()) {
        state.set(path, `dir:${info.mode}`);
        walk(path);
      } else {
        const digest = createHash("sha256").update(readFileSync(full)).digest("hex");
        state.set(path, `file:${info.mode}:${info.mtimeMs}:${digest}`);
      }
    }
  };
  walk("");
  return state;
}

function listTree(root: string): string[] {
  const paths: string[] = [];
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(root, rel))) {
      const path = rel === "" ? name : `${rel}/${name}`;
      const info = lstatSync(join(root, path));
      if (info.isDirectory()) walk(path);
      else paths.push(path);
    }
  };
  walk("");
  return paths.sort();
}

function runTemps(): string[] {
  return readdirSync(tmpdir())
    .filter((name) => name.startsWith("codicta-git-"))
    .sort();
}

function context(): ExecutionContext {
  return { signal: new AbortController().signal };
}

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw error;
  }
  throw new Error("expected a ProviderError rejection");
}

function lfsPointer(oid: string, size: number): string {
  return `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`;
}

/** Drops a payload into the fixture's local LFS store at `.git/lfs/objects/<oid[0:2]>/<oid[2:4]>/<oid>`. */
function storeLfsObject(fixture: Fixture, oid: string, payload: Uint8Array): void {
  const dir = join(fixture.dir, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, oid), payload);
}

const LFS_POINTER = lfsPointer("a".repeat(64), 12345);
const BINARY = new Uint8Array([0, 1, 2, 0xff, 0, 0x80, 10]);

describe("git.materialize", () => {
  test("extracts the committed tree byte-exactly into a run-owned dir and leaves the repo untouched", async () => {
    const fixture = new Fixture();
    const first = fixture.write("src/app.ts", "export const v = 0;\n").commit("first");
    fixture
      .write("src/app.ts", "export const v = 1;\n")
      .write("dir with space/ünïcode file.txt", "unicode\n")
      .write("tab\tname.txt", "tab\n")
      .write('quote"back\\slash.txt', "quote\n")
      .write("bin.dat", BINARY)
      .write("run.sh", "#!/bin/sh\necho hi\n", 0o755)
      .write(".gitattributes", "ignored.txt export-ignore\nsubst.txt export-subst\ncrlf.txt text eol=crlf\n")
      .write("ignored.txt", "kept\n")
      .write("subst.txt", "$Format:%H$\n")
      .write("crlf.txt", "one\ntwo\n")
      .link("link-inside", "src/app.ts")
      .link("src/up", "../dir with space");
    const second = fixture.commit("second");
    // Uncommitted and untracked working-tree state must not leak into the snapshot.
    fixture.write("src/app.ts", "export const v = 2;\n").write("untracked.txt", "nope\n");
    const before = repoState(fixture.dir);

    const snapshot = await materialize(context(), fixture.dir, "main");
    try {
      expect(snapshot.revision).toBe(second);
      expect(snapshot.path.startsWith(fixture.dir)).toBe(false);
      expect(listTree(snapshot.path)).toEqual(
        [
          ".gitattributes",
          "bin.dat",
          "crlf.txt",
          "dir with space/ünïcode file.txt",
          "ignored.txt",
          "link-inside",
          'quote"back\\slash.txt',
          "run.sh",
          "src/app.ts",
          "src/up",
          "subst.txt",
          "tab\tname.txt",
        ].sort(),
      );
      const read = (path: string): string => readFileSync(join(snapshot.path, path), "utf8");
      expect(read("src/app.ts")).toBe("export const v = 1;\n");
      expect(read("dir with space/ünïcode file.txt")).toBe("unicode\n");
      expect(read("tab\tname.txt")).toBe("tab\n");
      expect(read('quote"back\\slash.txt')).toBe("quote\n");
      expect(new Uint8Array(readFileSync(join(snapshot.path, "bin.dat")))).toEqual(BINARY);
      expect(read("ignored.txt")).toBe("kept\n");
      expect(read("subst.txt")).toBe("$Format:%H$\n");
      expect(read("crlf.txt")).toBe("one\ntwo\n");
      expect(lstatSync(join(snapshot.path, "run.sh")).mode & 0o111).not.toBe(0);
      expect(lstatSync(join(snapshot.path, "src/app.ts")).mode & 0o111).toBe(0);
      expect(readlinkSync(join(snapshot.path, "link-inside"))).toBe("src/app.ts");
      expect(readlinkSync(join(snapshot.path, "src/up"))).toBe("../dir with space");
      expect(repoState(fixture.dir)).toEqual(before);

      const older = await materialize(context(), fixture.dir, "HEAD~1");
      expect(older.revision).toBe(first);
      expect(listTree(older.path)).toEqual(["src/app.ts"]);
      expect(readFileSync(join(older.path, "src/app.ts"), "utf8")).toBe("export const v = 0;\n");
      await disposeWorktree(context(), older);
      expect(existsSync(older.path)).toBe(false);
    } finally {
      await disposeWorktree(context(), snapshot);
    }
    expect(existsSync(snapshot.path)).toBe(false);
    expect(repoState(fixture.dir)).toEqual(before);
  });

  test("resolves committed LFS pointers from the repo's local object store without mutating it", async () => {
    const fixture = new Fixture();
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...BINARY, 0x42]);
    const oid = createHash("sha256").update(payload).digest("hex");
    fixture.write("assets/logo.png", lfsPointer(oid, payload.length)).write("src/app.ts", "export const v = 0;\n");
    storeLfsObject(fixture, oid, payload);
    fixture.commit("lfs");
    const before = repoState(fixture.dir);

    const snapshot = await materialize(context(), fixture.dir, "HEAD");
    try {
      expect(new Uint8Array(readFileSync(join(snapshot.path, "assets/logo.png")))).toEqual(payload);
      expect(readFileSync(join(snapshot.path, "src/app.ts"), "utf8")).toBe("export const v = 0;\n");
      expect(repoState(fixture.dir)).toEqual(before);
    } finally {
      await disposeWorktree(context(), snapshot);
    }
    expect(repoState(fixture.dir)).toEqual(before);
  });

  test("treats option-like revisions as revisions, never as git options", async () => {
    const fixture = new Fixture();
    fixture.write("a.txt", "a\n").commit();
    const outside = join(scratchDir(), "pwned");
    const error = await rejection(materialize(context(), fixture.dir, `--output=${outside}`));
    expect(error.kind).toBe("provider");
    expect(existsSync(outside)).toBe(false);
    expect((await rejection(materialize(context(), fixture.dir, "no-such-branch"))).kind).toBe("provider");
  });

  const unsupported: Array<[string, (fixture: Fixture) => void]> = [
    [
      "submodule gitlink",
      (fixture) => {
        const inner = fixture.write("a.txt", "a\n").commit();
        git(fixture.dir, ["update-index", "--add", "--cacheinfo", `160000,${inner},vendor/sub`]);
        git(fixture.dir, ["commit", "-q", "-m", "gitlink"]);
      },
    ],
    ["unresolved LFS pointer (object not fetched)", (fixture) => void fixture.write("model.bin", LFS_POINTER).commit()],
    [
      "corrupt LFS object (sha256 mismatch)",
      (fixture) => {
        const oid = "b".repeat(64);
        fixture.write("model.bin", lfsPointer(oid, 4));
        storeLfsObject(fixture, oid, new Uint8Array([1, 2, 3, 4]));
        fixture.commit();
      },
    ],
    [
      "LFS pointer size does not match the stored object",
      (fixture) => {
        const payload = new Uint8Array([9, 8, 7]);
        const oid = createHash("sha256").update(payload).digest("hex");
        fixture.write("model.bin", lfsPointer(oid, payload.length + 1));
        storeLfsObject(fixture, oid, payload);
        fixture.commit();
      },
    ],
    [
      "LFS pointer with an invalid oid",
      (fixture) => void fixture.write("model.bin", lfsPointer("../..", 1)).commit(),
    ],
    [
      "LFS pointer with extra keys",
      (fixture) => void fixture.write("model.bin", `${LFS_POINTER}ext_key https://example.invalid/x\n`).commit(),
    ],
    ["symlink escaping via ..", (fixture) => void fixture.write("a.txt", "a\n").link("evil", "../outside").commit()],
    ["absolute symlink", (fixture) => void fixture.write("a.txt", "a\n").link("evil", "/etc/hosts").commit()],
    [
      "symlink escaping through another in-tree symlink",
      (fixture) => void fixture.write("deep/a.txt", "a\n").link("deep/up", "..").link("evil", "deep/up/..").commit(),
    ],
  ];

  test.each(unsupported)("rejects %s as unsupported without leaving run temp dirs", async (_name, build) => {
    const fixture = new Fixture();
    build(fixture);
    const before = repoState(fixture.dir);
    const temps = runTemps();
    const error = await rejection(materialize(context(), fixture.dir, "HEAD"));
    expect(error.kind).toBe("unsupported");
    expect(runTemps()).toEqual(temps);
    expect(repoState(fixture.dir)).toEqual(before);
  });

  // Regression: the missing object is detected mid-archive while git still has
  // megabytes to write; extraction must stop git and fail fast, not wait on the pipe.
  test("fails fast on a missing LFS object followed by a large rest of the archive", async () => {
    const fixture = new Fixture();
    fixture.write("a/model.bin", LFS_POINTER);
    for (let i = 0; i < 8; i++) fixture.write(`z/big-${i}.txt`, `${String(i).repeat(1024 * 1024)}\n`);
    fixture.commit();
    const temps = runTemps();
    const error = await rejection(materialize(context(), fixture.dir, "HEAD"));
    expect(error.kind).toBe("unsupported");
    expect(error.message).toContain("a/model.bin");
    expect(runTemps()).toEqual(temps);
  }, 20_000);

  test("honours an already-aborted signal without creating run temp dirs", async () => {
    const fixture = new Fixture();
    fixture.write("a.txt", "a\n").commit();
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    const temps = runTemps();
    await expect(materialize({ signal: controller.signal }, fixture.dir, "HEAD")).rejects.toThrow("stop");
    expect(runTemps()).toEqual(temps);
  });

  test("disposeWorktree never deletes directories it did not create", async () => {
    const foreign = scratchDir();
    writeFileSync(join(foreign, "keep.txt"), "keep\n");
    await disposeWorktree(context(), { path: foreign, revision: "0".repeat(40) });
    expect(readFileSync(join(foreign, "keep.txt"), "utf8")).toBe("keep\n");
  });
});

describe("git.diff", () => {
  const renamedFrom = "old name.txt";
  const renamedTo = 'dir/新 name\t"q\\.txt';
  const lines = Array.from({ length: 10 }, (_, index) => `line number ${index + 1}\n`);

  function build(): { fixture: Fixture; base: string; head: string } {
    const fixture = new Fixture();
    fixture
      .write("mod.txt", "a\nb\nc\nd\n")
      .write("ins.txt", "x\ny\n")
      .write("gone.txt", "1\n2\n")
      .write(renamedFrom, lines.join(""))
      .write("image.bin", BINARY)
      .write("kind", "k\n")
      .write("unchanged.txt", "same\n");
    const base = fixture.commit("base");
    fixture
      .write("mod.txt", "a\nB\nc\n")
      .write("ins.txt", "x\nNEW\ny\n")
      .remove("gone.txt")
      .remove(renamedFrom)
      .write(renamedTo, lines.map((line, index) => (index === 4 ? "changed line\n" : line)).join(""))
      .write("image.bin", new Uint8Array([...BINARY, 9]))
      .write("added file.txt", "p\nq\nr\n")
      .link("kind", "mod.txt");
    const head = fixture.commit("head");
    return { fixture, base, head };
  }

  test("structures a two-dot tree diff with half-open hunks and leaves the repo untouched", async () => {
    const { fixture, base, head } = build();
    const before = repoState(fixture.dir);
    const temps = runTemps();

    const result = await diff(context(), fixture.dir, "main~1", "main");

    expect(result.base).toBe(base);
    expect(result.head).toBe(head);
    const byPath = new Map(result.files.map((file) => [file.path, file]));
    expect([...byPath.keys()].sort()).toEqual(["added file.txt", "gone.txt", "image.bin", "ins.txt", "kind", "mod.txt", renamedTo].sort());
    expect(byPath.get("mod.txt")).toEqual({
      path: "mod.txt",
      status: "modified",
      hunks: [
        { oldStart: 2, oldLines: 1, oldEnd: 3, newStart: 2, newLines: 1, newEnd: 3 },
        // Removed-only hunk: empty head range at the gap, never mapped onto a neighbouring head line.
        { oldStart: 4, oldLines: 1, oldEnd: 5, newStart: 4, newLines: 0, newEnd: 4 },
      ],
    });
    expect(byPath.get("ins.txt")).toEqual({
      path: "ins.txt",
      status: "modified",
      hunks: [{ oldStart: 2, oldLines: 0, oldEnd: 2, newStart: 2, newLines: 1, newEnd: 3 }],
    });
    expect(byPath.get("gone.txt")).toEqual({
      path: "gone.txt",
      status: "deleted",
      hunks: [{ oldStart: 1, oldLines: 2, oldEnd: 3, newStart: 1, newLines: 0, newEnd: 1 }],
    });
    expect(byPath.get("added file.txt")).toEqual({
      path: "added file.txt",
      status: "added",
      hunks: [{ oldStart: 1, oldLines: 0, oldEnd: 1, newStart: 1, newLines: 3, newEnd: 4 }],
    });
    expect(byPath.get(renamedTo)).toEqual({
      path: renamedTo,
      oldPath: renamedFrom,
      status: "renamed",
      hunks: [{ oldStart: 5, oldLines: 1, oldEnd: 6, newStart: 5, newLines: 1, newEnd: 6 }],
    });
    expect(byPath.get("image.bin")).toEqual({ path: "image.bin", status: "modified", binary: true, hunks: [] });
    expect(byPath.get("kind")).toEqual({
      path: "kind",
      status: "modified",
      hunks: [
        { oldStart: 1, oldLines: 1, oldEnd: 2, newStart: 1, newLines: 0, newEnd: 1 },
        { oldStart: 1, oldLines: 0, oldEnd: 1, newStart: 1, newLines: 1, newEnd: 2 },
      ],
    });

    // Every hunk carries its half-open exclusive ends.
    for (const file of result.files) {
      for (const hunk of file.hunks) {
        expect(hunk.oldEnd).toBe(hunk.oldStart + hunk.oldLines);
        expect(hunk.newEnd).toBe(hunk.newStart + hunk.newLines);
      }
    }

    expect(repoState(fixture.dir)).toEqual(before);
    expect(runTemps()).toEqual(temps);
  });

  test("uses base..head as given (reversed range reverses statuses)", async () => {
    const { fixture, base, head } = build();
    const reversed = await diff(context(), fixture.dir, head, base);
    const byPath = new Map(reversed.files.map((file) => [file.path, file]));
    expect(byPath.get("added file.txt")?.status).toBe("deleted");
    expect(byPath.get("gone.txt")?.status).toBe("added");
    expect(byPath.get(renamedFrom)?.oldPath).toBe(renamedTo);
    expect((await diff(context(), fixture.dir, head, head)).files).toEqual([]);
  });

  test("treats option-like revisions as revisions, never as git options", async () => {
    const { fixture } = build();
    const outside = join(scratchDir(), "pwned");
    expect((await rejection(diff(context(), fixture.dir, `--output=${outside}`, "HEAD"))).kind).toBe("provider");
    expect((await rejection(diff(context(), fixture.dir, "HEAD", `--output=${outside}`))).kind).toBe("provider");
    expect(existsSync(outside)).toBe(false);
  });

  test("rejects submodule and unresolved LFS changes as unsupported", async () => {
    const submodule = new Fixture();
    const base = submodule.write("a.txt", "a\n").commit();
    git(submodule.dir, ["update-index", "--add", "--cacheinfo", `160000,${base},vendor/sub`]);
    git(submodule.dir, ["commit", "-q", "-m", "gitlink"]);
    expect((await rejection(diff(context(), submodule.dir, base, "HEAD"))).kind).toBe("unsupported");

    const lfs = new Fixture();
    const lfsBase = lfs.write("a.txt", "a\n").commit();
    lfs.write("model.bin", LFS_POINTER).commit();
    expect((await rejection(diff(context(), lfs.dir, lfsBase, "HEAD"))).kind).toBe("unsupported");
  });
});
