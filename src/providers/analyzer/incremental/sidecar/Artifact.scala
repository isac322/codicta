package codicta.incremental

import codicta.{ColumnExport, ColumnFile, Csr, Graph}
import io.shiftleft.codepropertygraph.generated.Cpg

import java.nio.file.Path

/** The files of a default-branch artifact. */
final class Artifact(directory: Path) {

  /** Joern's graph before calls are linked by recovered types and by name. */
  val unlinked: Path = directory.resolve("unlinked.cpg")

  /** The finished graph in the format the provider reads. */
  val graph: Path = directory.resolve("graph.ccpg")
  val facts: Path = directory.resolve("facts.bin")
}

object Artifact {

  /** Builds `root` as `joern-parse` does and saves what rebuilds start from. */
  def build(root: String, astDir: Path, into: Artifact): Unit = {
    val facts = new Recorder(Path.of(root), astDir)
    val cpg   = Pipeline.unlinked(root, Asts.whole(root, astDir), facts)
    flatgraph.storage.Serialization.writeGraph(cpg.graph, into.unlinked)
    Pipeline.link(cpg, facts)
    ColumnFile.write(into.graph, ColumnExport.whole(cpg))
    facts.write(into.facts)
  }

  /** `persistOnClose = false`: a replay changes the loaded graph, never the file. */
  def loadUnlinked(artifact: Artifact): Cpg = Cpg.withStorage(artifact.unlinked, false)

  /** Replays some files of the artifact's own revision, which has to give the same graph again. */
  def check(root: String, astDir: Path, artifact: Artifact): Unit = {
    // Rebuilds never replace templates.
    val files  = Facts.read(artifact.facts).files.filter(Module.isSource)
    val sample = files.indices.by(math.max(1, files.length / Sample)).map(files(_)).toSet
    difference(ColumnFile.read(artifact.graph), Rebuild(artifact, root, sample, astDir)).foreach { what =>
      throw new IllegalStateException(s"a replay of unchanged files gives a different graph: $what")
    }
  }
  private val Sample = 24

  /** The rebuilt graph extends the dictionary of the other, so equal strings have equal indexes. */
  private def difference(expected: Graph, actual: Graph): Option[String] = {
    def same(a: Array[Int], b: Array[Int]) = java.util.Arrays.equals(a, b)
    def sameRows(a: Csr, b: Csr) = same(a.offsets, b.offsets) && same(a.targets, b.targets) && same(a.variables, b.variables)
    val blocks = expected.blocks.zipAll(actual.blocks, null, null).iterator.flatMap { (e, a) =>
      if (e == null || a == null || e.label != a.label || e.count != a.count) Some("number of nodes")
      else (e.columns.keySet ++ a.columns.keySet).find { key =>
        !e.columns.get(key).zip(a.columns.get(key)).exists((x, y) => java.util.Arrays.equals(x.values.data, 0, e.count, y.values.data, 0, e.count))
      }.map(key => s"$key of ${e.label}")
    }
    blocks.nextOption()
      .orElse(Option.when(!java.util.Arrays.equals(expected.ids, actual.ids))("node ids"))
      .orElse(Option.when(!same(expected.owners, actual.owners))("owners"))
      .orElse(expected.csr.keys.find(name => !sameRows(expected.csr(name), actual.csr(name))))
  }
}
