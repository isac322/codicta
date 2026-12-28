package io.joern.x2cpg.frontendspecific.jssrc2cpg

import io.joern.x2cpg.passes.frontend.XTypeRecoveryState
import io.shiftleft.codepropertygraph.generated.{Cpg, DiffGraphBuilder}
import io.shiftleft.codepropertygraph.generated.nodes.{Expression, File}

/** Joern's type recovery of one file, with a faster lookup. It is in Joern's package because the class it extends is
  * private to that.
  */
final class IndexedRecovery(cpg: Cpg, file: File, diff: DiffGraphBuilder, state: XTypeRecoveryState)
    extends RecoverForJavaScriptFile(cpg, file, diff, state) {

  /** Joern finds the first name in the index, scans all methods of the graph for the second, and nothing for further
    * ones, because all share one iterator. One call per name finds the same methods in the index.
    */
  override protected def handlePotentialFunctionPointer(pointer: Expression, types: Set[String], name: String, baseName: Option[String]): Unit =
    types.map(t => if (t.endsWith(name)) t else s"$t$pathSep$name").iterator.take(2)
      .foreach(method => super.handlePotentialFunctionPointer(pointer, Set(method), name, baseName))
}
