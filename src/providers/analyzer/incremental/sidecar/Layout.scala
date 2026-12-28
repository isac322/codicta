package codicta.incremental

import io.shiftleft.codepropertygraph.generated.nodes.{AstNode, StoredNode}

import scala.collection.mutable

/** References to the nodes a new graph file is made of. A node kept from the default branch is its ordinal there; a
  * replayed node is the complement of its kind and its position among the replayed nodes of that kind.
  */
final class References(replay: Replay, base: Base) {
  private val SeqBits = 25
  private val SeqMask = (1 << SeqBits) - 1

  /** Kinds the graph file holds, ascending as in the file. */
  val kinds: Array[Int] =
    (0 until Nodes.Kinds).filter(k => base.block(k).isDefined || Nodes.isAst(replay.cpg, k)).toArray

  def of(node: flatgraph.GNode): Int = of(node.nodeKind, node.seq())
  def of(kind: Int, seq: Int): Int = {
    val first = replay.originalCount(kind)
    if (seq < first) base.ordinal(kind, seq) else ~(kind << SeqBits | seq - first)
  }
  def kind(ref: Int): Int = if (ref < 0) ~ref >>> SeqBits else base.kindAt(ref)
  def seq(ref: Int): Int  = if (ref < 0) replay.originalCount(kind(ref)) + (~ref & SeqMask) else base.seqAt(ref)

  /** The node in the replayed graph. Nodes that linking created are only there if linking ran again for them. */
  def node(ref: Int): StoredNode = replay.cpg.graph.node(kind(ref), seq(ref)).asInstanceOf[StoredNode]

  def addedIndex(ref: Int): Int = ~ref & SeqMask
}

/** Order of the nodes in the new graph file: where a whole build of the revision would have created them. */
final class Layout(replay: Replay, base: Base, refs: References) {
  private val kept     = Array.fill(base.size)(-1)
  private val added    = Array.tabulate(Nodes.Kinds)(k => Array.fill(math.max(0, replay.cpg.graph.nodeCount(Nodes.label(k)) - replay.originalCount(k)))(-1))
  private val ordered  = mutable.ArrayBuffer.empty[Layout.Run]
  private var size     = 0

  def append(kind: Int, order: Array[Int]): Unit = {
    ordered += Layout.Run(kind, size, order)
    order.foreach { ref =>
      if (ref < 0) added(kind)(refs.addedIndex(ref)) = size else kept(ref) = size
      size += 1
    }
  }

  /** Edges to a node that is not in the file go to `target` instead. */
  def redirect(ref: Int, target: Int): Unit = kept(ref) = apply(target)

  def total: Int                   = size
  def runs: Seq[Layout.Run]        = ordered.toSeq

  /** Position in the new file, or -1 for a node it does not have. */
  def apply(ref: Int): Int = if (ref < 0) added(refs.kind(ref))(refs.addedIndex(ref)) else kept(ref)
}

object Layout {
  /** The nodes of a kind, in order. */
  final case class Order(kind: Int, refs: Array[Int])
  final case class Run(kind: Int, start: Int, order: Array[Int])
}
