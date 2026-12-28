package codicta.incremental

import io.shiftleft.codepropertygraph.generated.{Cpg, GraphSchema, nodes}
import io.shiftleft.codepropertygraph.generated.nodes.{AstNode, StoredNode}
import io.shiftleft.semanticcpg.language.*

/** Graph helpers. A node is addressed by its kind (label) and its sequence number within that kind. */
object Nodes {
  val Kinds: Int = GraphSchema.getNumberOfNodeKinds

  def kind(label: String): Int = GraphSchema.getNodeKindByLabel(label)
  def label(kind: Int): String = GraphSchema.getNodeLabel(kind)

  def counts(cpg: Cpg): Array[Int] = Array.tabulate(Kinds)(k => cpg.graph.nodeCount(label(k)))

  def isAst(cpg: Cpg, kind: Int): Boolean = cpg.graph._nodes(kind).nextOption().exists(_.isInstanceOf[AstNode])

  /** Nodes of a kind from sequence number `from` on. Nothing is ever deleted from these graphs, so numbers have no gaps. */
  def since(cpg: Cpg, kind: Int, from: Int): Iterator[StoredNode] =
    Iterator.range(from, cpg.graph.nodeCount(label(kind))).map(cpg.graph.node(kind, _).asInstanceOf[StoredNode])

  /** The AST below `root`, which comes first. */
  def foreachInAst(root: StoredNode)(f: StoredNode => Unit): Unit = {
    val open = new java.util.ArrayDeque[StoredNode]
    open.push(root)
    while (!open.isEmpty) {
      val node = open.pop()
      f(node)
      node._astOut.foreach(child => open.push(child.asInstanceOf[StoredNode]))
    }
  }

  /** The closest enclosing METHOD; a METHOD encloses itself. */
  def methodOf(node: StoredNode): Option[nodes.Method] = {
    var current = node
    while (current != null) current match {
      case m: nodes.Method => return Some(m)
      case n =>
        val parents = n._astIn
        current = if (parents.hasNext) parents.next().asInstanceOf[StoredNode] else null
    }
    None
  }

  /** Module-level variables: other files read their types when they import them. */
  def moduleLocals(cpg: Cpg): Iterator[nodes.Local] = cpg.method.nameExact(":program").local

  def change(cpg: Cpg)(edit: flatgraph.DiffGraphBuilder => Unit): Unit = {
    val builder = Cpg.newDiffGraphBuilder
    edit(builder)
    flatgraph.DiffGraphApplier.applyDiff(cpg.graph, builder)
  }
}
