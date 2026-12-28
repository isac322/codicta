package codicta.incremental

import codicta.{Absent, Block, ColumnFile, Graph}

import java.nio.file.Path
import java.util.concurrent.CompletableFuture

/** The finished default-branch graph as columns, addressed like the unlinked graph: linking only appended nodes, so a
  * node has the same kind and sequence number in both.
  */
final class Base(loadingGraph: CompletableFuture[Graph], val facts: Facts) {
  lazy val graph: Graph = loadingGraph.join()
  private lazy val blocks: Array[Block] = {
    val byKind = new Array[Block](Nodes.Kinds)
    graph.blocks.foreach(b => byKind(kindAt(b.start)) = b)
    byKind
  }

  val files: Array[String] = facts.files
  val fileOf: Map[String, Int] = files.iterator.zipWithIndex.toMap

  def modules: Map[String, Module] = {
    val targets = facts.table("moduleTargets")
    val ambient = facts("ambient")
    facts("modules").iterator.zipWithIndex.map((path, i) => facts.strings(path) -> Module(targets.row(i).map(facts.strings(_)).toSet, ambient(i) > 0, ambient(i) == 2)).toMap
  }

  /** Where the sources were, as the compiler names it. */
  def root: String = facts.strings(facts("root").head)

  def packages: Map[String, Package] = facts("packages").grouped(3).map(_.map(facts.strings(_))).map { case Array(directory, name, resolution) =>
    directory -> Package(name, resolution)
  }.toMap

  /** Digest of the types `astgen` found, see `TypeMaps`. */
  def typeMap(file: Int): Seq[Int] = facts("typeMaps").slice(file * 2, file * 2 + 2).toSeq

  lazy val recorded: RecordedTypes = new RecordedTypes(this)

  def size: Int                         = graph.ids.length
  def kindAt(ordinal: Int): Int         = (graph.ids(ordinal) >>> 32).toInt
  def seqAt(ordinal: Int): Int          = graph.ids(ordinal).toInt
  def block(kind: Int): Option[Block]   = Option(blocks(kind))
  def ordinal(kind: Int, seq: Int): Int = blocks(kind).start + seq

  /** How many nodes of a kind existed at the end of a stage. */
  def count(stage: Stage, kind: Int): Int = counts(stage.ordinal)(kind)
  private val counts                      = Stage.values.map(s => facts(s"count.$s"))

  /** Sequence number of the first node AST creation made for a file; `files.length` gives the end of the last one. */
  def firstOfFile(kind: Int, file: Int): Int = starts(kind)(file)
  private val starts: Array[Array[Int]] = {
    val runs = facts("runs")
    Array.tabulate(Nodes.Kinds)(kind => files.indices.scanLeft(0)((n, file) => n + runs(file * Nodes.Kinds + kind)).toArray)
  }

  /** The file whose AST has this node, for nodes AST creation made. */
  def fileOfNode(kind: Int, seq: Int): Int = {
    val s     = starts(kind)
    val found = java.util.Arrays.binarySearch(s, seq)
    // Files without nodes of the kind share their start with the next one: take the last of equal starts.
    var file = if (found >= 0) found else -found - 2
    while (file + 1 < s.length && s(file + 1) <= seq) file += 1
    file
  }

  def string(ordinal: Int, column: String): Option[String] = {
    val block = blocks(kindAt(ordinal))
    block.columns.get(column).map(_.values).flatMap { values =>
      val at = ordinal - block.start
      if (at >= values.size || values.data(at) == Absent) None else Some(graph.strings(values.data(at)))
    }
  }
}

object Base {
  /** Returns once the facts are there: what to compile only depends on them. */
  def read(artifact: Artifact): Base = {
    val graph = Background(ColumnFile.read(artifact.graph))
    val base  = new Base(graph, Facts.read(artifact.facts))
    // Needed later in any case, and until `astgen` is done there is nothing else to do.
    Background(graph.join().strings.prepare())
    Background(base.recorded)
    base
  }
}

object Background {

  /** Joern's pattern matches recurse deeply on long expressions. */
  val StackSize: Long = 64L << 20

  def apply[A](body: => A): CompletableFuture[A] = {
    val result = new CompletableFuture[A]
    val thread = new Thread(null, () => try result.complete(body) catch { case e: Throwable => result.completeExceptionally(e) }, "codicta", StackSize)
    thread.setDaemon(true)
    thread.start()
    result
  }
}
