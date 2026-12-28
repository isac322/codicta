package codicta.incremental

import io.joern.dataflowengineoss.passes.reachingdef.ReachingDefPass
import io.joern.jssrc2cpg.passes.ImportsPass
import io.joern.x2cpg.passes.base.*
import io.joern.x2cpg.passes.callgraph.{DynamicCallLinker, MethodRefLinker, StaticCallLinker}
import io.joern.x2cpg.passes.controlflow.CfgCreationPass
import io.joern.x2cpg.passes.controlflow.cfgdominator.CfgDominatorPass
import io.joern.x2cpg.passes.controlflow.codepencegraph.CdgPass
import io.joern.x2cpg.utils.LinkingUtil
import io.joern.x2cpg.passes.typerelations.{AliasLinkerPass, FieldAccessLinkerPass, TypeHierarchyPass}
import io.shiftleft.codepropertygraph.generated.{Cpg, DiffGraphBuilder, DispatchTypes, EdgeTypes, NodeTypes, PropertyNames, nodes}
import io.shiftleft.codepropertygraph.generated.nodes.{AstNode, StoredNode}
import io.shiftleft.semanticcpg.language.*

import java.nio.file.Path
import scala.collection.mutable

/** Turns the unlinked default-branch graph into the unlinked graph of another revision: takes the replaced files out,
  * creates the ASTs of their new versions and runs Joern's passes up to REACHING_DEF for the new nodes.
  *
  * Joern's passes are not incremental. Passes that skip what is already linked run as they are; for the others only the
  * parts that belong to new nodes run.
  */
final class Replay(val cpg: Cpg, base: Base, root: String, astDir: Path, replaced: Set[Int], asts: List[String]) {
  import Pipeline.given

  private val original = Array.tabulate(Nodes.Kinds)(base.count(Stage.Stubs, _))
  private val counts   = mutable.HashMap.empty[Stage, Array[Int]]

  /** Stubs the default-branch build made for callees or types that only replaced files used, or that must change. */
  val droppedStubs = mutable.HashSet.empty[StoredNode]

  /** Short and full names of the dropped stub types. */
  val droppedTypes = mutable.ArrayBuffer.empty[(String, String)]

  /** Stubs that a new one with other parameters stands in for. */
  val redirected = mutable.HashMap.empty[StoredNode, nodes.Method]

  /** What recovery could look up in the replaced files, before it and after its first iteration. */
  val replacedBefore = new Lookups
  val replacedAfter  = new Lookups

  /** How often the replaced files assign to variables of a name. */
  var replacedAssigned: Map[String, Int] = Map.empty

  /** Kept field accesses whose member was in a replaced file, linked anew. */
  var relinkedFieldAccesses: Array[nodes.Call] = Array.empty

  def isNew(node: flatgraph.GNode): Boolean                  = node.seq() >= original(node.nodeKind)
  def added(kind: Int): Iterator[StoredNode]                 = Nodes.since(cpg, kind, original(kind))
  def added(label: String): Iterator[StoredNode]             = added(Nodes.kind(label))
  def originalCount(kind: Int): Int                          = original(kind)
  def count(stage: Stage, kind: Int): Int                    = counts(stage)(kind)
  def stageDone(stage: Stage): Unit                          = counts(stage) = Nodes.counts(cpg)
  private def addedMethods: Array[nodes.Method]              = added(NodeTypes.METHOD).map(_.asInstanceOf[nodes.Method]).toArray
  private def addedCalls: Iterator[nodes.Call]               = added(NodeTypes.CALL).map(_.asInstanceOf[nodes.Call])

  def run(): Unit = {
    val oldFiles  = replaced.iterator.map(i => cpg.graph.node(Nodes.kind(NodeTypes.FILE), base.firstOfFile(Nodes.kind(NodeTypes.FILE), i)).asInstanceOf[nodes.File]).toArray
    val oldCalls  = oldFiles.iterator.flatMap(callsBelow).toArray
    val oldShapes = shapes(oldCalls)
    relinkedFieldAccesses = fieldAccessesInto(oldFiles)
    val recorded = base.recorded
    replacedAssigned = oldFiles.iterator.flatMap(f => Closures.assigned(Closures.assignments(f))).toSeq.groupMapReduce(identity)(_ => 1)(_ + _)
    oldFiles.foreach(Nodes.foreachInAst(_) { n =>
      replacedBefore.addNode(n, Types.of, recorded.methodName)
      replacedAfter.addNode(n, recorded.typesOf, recorded.methodName)
    })
    hide(oldFiles)
    val creation = new Pipeline.FileTypes(cpg, asts, Pipeline.config(root))
    creation.createAndApply()
    stageDone(Stage.Ast)
    addTypes(creation.byFile(astDir))
    // The old `require` calls have their IMPORT nodes.
    new ImportsPass(cpg) { override def generateParts() = addedCalls.filter(_.name == importCallName).flatMap(importCallToPart).toArray }.createAndApply()
    stageDone(Stage.Imports)
    addNamespaces()
    linkSourceFiles()
    new TypeDeclStubCreator(cpg).createAndApply()
    replaceMethodStubs(oldShapes, shapes(addedCalls))
    new ParameterIndexCompatPass(cpg).createAndApply()
    new MethodDecoratorPass(cpg).createAndApply()
    new AstLinkerPass(cpg).createAndApply()
    addContains()
    unlinkTypes()
    new TypeRefPass(cpg) {
      override def generateParts() = super.generateParts().map(_.filter(_.outE(EdgeTypes.REF).isEmpty)).filter(_.nonEmpty)
    }.createAndApply()
    addEvalTypes()
    stageDone(Stage.Stubs)
    val methods = addedMethods
    new CfgCreationPass(cpg) { override def generateParts() = methods }.createAndApply()
    new CfgDominatorPass(cpg) { override def generateParts() = methods }.createAndApply()
    new CdgPass(cpg) { override def generateParts() = methods }.createAndApply()
    (new TypeHierarchyPass(cpg) with OnlyUnlinked).createAndApply()
    (new AliasLinkerPass(cpg) with OnlyUnlinked).createAndApply()
    linkFieldAccesses(addedCalls ++ relinkedFieldAccesses.iterator)
    new MethodRefLinker(cpg).createAndApply()
    new StaticCallLinker(cpg) { override def generateParts() = addedCalls.toList.grouped(MAX_BATCH_SIZE).toArray }.createAndApply()
    new DynamicCallLinker(cpg).createAndApply()
    new ReachingDefPass(cpg, Pipeline.MaxDefinitions) { override def generateParts() = methods }.createAndApply()
  }

  private def callsBelow(file: nodes.File): Iterator[nodes.Call] = {
    val calls = mutable.ArrayBuffer.empty[nodes.Call]
    Nodes.foreachInAst(file) { case c: nodes.Call => calls += c; case _ => () }
    calls.iterator
  }

  /** Deleting nodes would rewrite every adjacency array of the graph. Instead, old nodes lose the names by which passes
    * find nodes.
    */
  private def hide(files: Array[nodes.File]): Unit = Nodes.change(cpg) { diff =>
    files.foreach(Nodes.foreachInAst(_) { node =>
      Hidden.properties(node).foreach((name, value) => diff.setNodeProperty(node, name, value))
      node._isCallForImportOut.foreach { case i: nodes.Import => Hidden.properties(i).foreach((name, value) => diff.setNodeProperty(i, name, value)); case _ => () }
      node._captureOut.foreach { case b: nodes.ClosureBinding => diff.setNodeProperty(b, PropertyNames.ClosureBindingId, Hidden.Name); case _ => () }
    })
    diff.setNodeProperty(cpg.metaData.head, PropertyNames.Root, root)
  }

  private def hide(diff: flatgraph.DiffGraphBuilder, stub: StoredNode): Unit = {
    droppedStubs += stub
    Hidden.properties(stub).foreach((name, value) => diff.setNodeProperty(stub, name, value))
  }

  /** Types stay, but no longer stand for a declaration that is gone. */
  private def unlinkTypes(): Unit = Nodes.change(cpg) { diff =>
    cpg.typ.foreach { t =>
      if (t._refOut.exists { case d: nodes.TypeDecl => d.fullName == Hidden.Name; case _ => false }) t.outE(EdgeTypes.REF).foreach(diff.removeEdge(_))
    }
  }

  /** TYPE nodes for names nobody used so far. A type only replaced files used loses its stub TYPE_DECL, and so does one
    * that a new file declares.
    */
  private def addTypes(byFile: Map[String, collection.Set[String]]): Unit = {
    val uses = new Array[Int](base.facts.strings.length)
    val rows = base.facts.table("types")
    base.files.indices.filterNot(replaced).foreach(rows.row(_).foreach(uses(_) += 1))
    val now       = byFile.valuesIterator.flatten.toSet
    val declared  = added(NodeTypes.TYPE_DECL).map(_.asInstanceOf[nodes.TypeDecl].fullName).toSet
    val firstStub = base.count(Stage.Ast, Nodes.kind(NodeTypes.TYPE_DECL))
    def unused(t: String) = !now(t) && t != "ANY" && { val i = base.facts.indexOf(t); i < 0 || uses(i) == 0 }
    val outdated = replaced.iterator.flatMap(rows.row).map(base.facts.strings(_)).filter(unused).toSet ++ declared
    val known    = cpg.typ.fullName.toSet
    Nodes.change(cpg) { diff =>
      outdated.iterator.flatMap(cpg.typeDecl.fullNameExact(_)).filter(t => t.seq() >= firstStub && !isNew(t)).foreach { stub =>
        droppedTypes += ((stub.name, stub.fullName))
        hide(diff, stub)
      }
      outdated.filter(unused).foreach(cpg.typ.fullNameExact(_).foreach(t => Hidden.properties(t).foreach((name, value) => diff.setNodeProperty(t, name, value))))
      now.filterNot(known).toSeq.sorted.foreach { name =>
        diff.addNode(nodes.NewType().name(shortName(name)).fullName(name).typeDeclFullName(name))
      }
    }
  }

  /** As `JavaScriptTypeNodePass` shortens it. */
  private def shortName(name: String): String =
    if (name.endsWith(":program")) ":program"
    else if (name.contains("=>")) name
    else name.split(if (name.contains(":")) ':' else '.').lastOption.getOrElse(name)

  private def addNamespaces(): Unit = Nodes.change(cpg) { diff =>
    val known = cpg.namespace.map(n => n.name -> n).toMap
    added(NodeTypes.NAMESPACE_BLOCK).map(_.asInstanceOf[nodes.NamespaceBlock]).toSeq.groupBy(_.name).foreach { (name, blocks) =>
      val namespace = known.getOrElse(name, { val n = nodes.NewNamespace().name(name); diff.addNode(n); n })
      blocks.foreach(diff.addEdge(_, namespace, EdgeTypes.REF))
    }
  }

  /** `FileCreationPass` for new nodes; the pass itself rewrites FILENAME of nodes that are linked already. */
  private def linkSourceFiles(): Unit = Nodes.change(cpg) { diff =>
    val byName = cpg.file.map(f => f.name -> f).toMap
    Seq(NodeTypes.NAMESPACE_BLOCK, NodeTypes.TYPE_DECL, NodeTypes.METHOD).foreach(added(_).filter(_._sourceFileOut.isEmpty).foreach { node =>
      byName.get(node.property(io.shiftleft.codepropertygraph.generated.Properties.Filename)).foreach(diff.addEdge(node, _, EdgeTypes.SOURCE_FILE))
    })
  }

  private def shapes(calls: IterableOnce[nodes.Call]): Map[String, Map[CallShape, Int]] = {
    val found = mutable.HashMap.empty[String, mutable.HashMap[CallShape, Int]]
    calls.iterator.filter(_.dispatchType == DispatchTypes.STATIC_DISPATCH).foreach { c =>
      found.getOrElseUpdate(c.methodFullName, mutable.HashMap.empty).updateWith(CallShape.of(c))(n => Some(n.getOrElse(0) + 1))
    }
    found.view.mapValues(_.toMap).toMap
  }

  /** `MethodStubCreator` for the callees whose static calls changed. A stub's parameters depend on all calls of it. */
  private def replaceMethodStubs(old: Map[String, Map[CallShape, Int]], now: Map[String, Map[CallShape, Int]]): Unit = {
    val touched = old.keySet ++ now.keySet
    val before  = mutable.HashMap.empty[String, Map[CallShape, Int]]
    base.facts("callShapes").grouped(5).foreach { case Array(name, min, max, size, n) =>
      val callee = base.facts.strings(name)
      if (touched(callee)) before(callee) = before.getOrElse(callee, Map.empty).updated(CallShape(min, max, size), n)
    }
    // The full name of a builtin decides the name of its calls: `Promise.all` is called `all`.
    val names   = addedCalls.map(c => c.methodFullName -> c.name).toMap
    val created = mutable.HashMap.empty[String, Option[nodes.Method]]
    Nodes.change(cpg) { diff =>
      touched.toSeq.sorted.foreach { callee =>
        val had  = before.getOrElse(callee, Map.empty)
        val gone = old.getOrElse(callee, Map.empty)
        val more = now.getOrElse(callee, Map.empty)
        val has  = (had.keySet ++ more.keySet).filter(s => had.getOrElse(s, 0) - gone.getOrElse(s, 0) + more.getOrElse(s, 0) > 0)
        val stub = cpg.method.fullNameExact(callee).headOption
        if (stub.forall(_.isExternal) && StubParameters.of(had.keySet) != StubParameters.of(has)) {
          val name = stub.map(_.name).orElse(names.get(callee))
          stub.foreach(hide(diff, _))
          for { p <- StubParameters.of(has); n <- name } {
            MethodStubCreator.createMethodStub(n, callee, "", DispatchTypes.STATIC_DISPATCH, p.count, diff, startWithInst = Some(p.fromZero))
            created(callee) = stub
          }
        }
      }
    }
    created.foreach { case (name, old) => old.foreach(redirected(_) = cpg.method.fullNameExact(name).head) }
  }

  private def addContains(): Unit = new ContainsEdgePass(cpg) {
    override def generateParts() =
      Seq(NodeTypes.METHOD, NodeTypes.TYPE_DECL, NodeTypes.FILE).iterator.flatMap(added(_)).map(_.asInstanceOf[AstNode]).toArray
  }.createAndApply()

  private def addEvalTypes(): Unit = new TypeEvalPass(cpg) {
    override def generateParts() = Replay.Typed.iterator.flatMap(added(_)).toList.grouped(1000).toArray
  }.createAndApply()

  /** Calls of kept files that are linked to a member some replaced file declared. */
  private def fieldAccessesInto(files: Array[nodes.File]): Array[nodes.Call] = {
    val found = mutable.LinkedHashSet.empty[nodes.Call]
    files.foreach(Nodes.foreachInAst(_) { case m: nodes.Member => m._refIn.foreach { case c: nodes.Call => found += c; case _ => () }; case _ => () })
    found.toArray
  }

  /** Links field accesses to members by the type of the accessed object. */
  private def linkFieldAccesses(calls: Iterator[nodes.Call]): Unit = new FieldAccessLinkerPass(cpg) {
    override def linkToMultiple[T <: StoredNode](
      cpg: Cpg,
      srcLabels: List[String],
      dstNodeLabel: String,
      edgeType: String,
      dstNodeMap: String => Option[StoredNode],
      getDstFullNames: T => Iterable[String],
      dstFullNameKey: String,
      dstGraph: DiffGraphBuilder
    ): Unit = calls.foreach(c => getDstFullNames(c.asInstanceOf[T]).foreach(dstNodeMap(_).foreach(dstGraph.addEdge(c, _, edgeType))))
  }.createAndApply()
}

/** For nodes that are linked already, Joern's version copies the name of the target back to the node. That would replace
  * the names of types that are gone.
  */
trait OnlyUnlinked extends LinkingUtil {
  override def linkToMultiple[T <: StoredNode](
    cpg: Cpg,
    srcLabels: List[String],
    dstNodeLabel: String,
    edgeType: String,
    dstNodeMap: String => Option[StoredNode],
    getDstFullNames: T => Iterable[String],
    dstFullNameKey: String,
    dstGraph: DiffGraphBuilder
  ): Unit = cpg.graph.nodes(srcLabels*).map(_.asInstanceOf[StoredNode]).filter(_.outE(edgeType).isEmpty).foreach { source =>
    getDstFullNames(source.asInstanceOf[T]).foreach(dstNodeMap(_).foreach(dstGraph.addEdge(source, _, edgeType)))
  }
}

object Replay {

  /** What `TypeEvalPass` links to types. */
  private val Typed = Seq(
    NodeTypes.METHOD_PARAMETER_IN, NodeTypes.METHOD_PARAMETER_OUT, NodeTypes.METHOD_RETURN, NodeTypes.MEMBER, NodeTypes.LITERAL,
    NodeTypes.CALL, NodeTypes.LOCAL, NodeTypes.IDENTIFIER, NodeTypes.BLOCK, NodeTypes.METHOD_REF, NodeTypes.TYPE_REF, NodeTypes.UNKNOWN
  )
}

/** The parameters `MethodStubCreator` gives a stub, from the shapes of all calls of it. */
final case class StubParameters(count: Int, fromZero: Boolean)

object StubParameters {
  def of(shapes: collection.Set[CallShape]): Option[StubParameters] =
    if (shapes.isEmpty) None
    else {
      val single = Option.when(shapes.size == 1)(shapes.head).filter(s => s.size == s.max - s.min + 1 && (s.min == 0 || s.min == 1))
      Some(single match {
        case Some(s) => StubParameters(s.size, s.min == 0)
        case None =>
          val min = math.max(0, shapes.iterator.map(_.min).min)
          val max = shapes.iterator.map(_.max).max
          StubParameters(if (min == 0) max + 1 else max, min == 0)
      })
    }
}

object Hidden {
  val Name = "<gone>"

  def properties(node: StoredNode): Seq[(String, Any)] = node match {
    case _: nodes.Method            => named(PropertyNames.Name, PropertyNames.FullName, PropertyNames.Filename)
    case _: nodes.TypeDecl          => named(PropertyNames.Name, PropertyNames.FullName, PropertyNames.Filename) :+ (PropertyNames.InheritsFromTypeFullName -> IndexedSeq.empty[String])
    case _: nodes.Type              => named(PropertyNames.Name, PropertyNames.FullName, PropertyNames.TypeDeclFullName)
    case _: nodes.Call              => named(PropertyNames.Name) :+ (PropertyNames.MethodFullName -> "<unknownFullName>")
    case _: nodes.MethodRef         => named(PropertyNames.MethodFullName)
    case _: nodes.File              => named(PropertyNames.Name)
    case _: nodes.NamespaceBlock    => named(PropertyNames.FullName, PropertyNames.Filename)
    case _: nodes.Import            => named(PropertyNames.ImportedAs, PropertyNames.ImportedEntity)
    case _: nodes.Identifier        => named(PropertyNames.Name)
    case _: nodes.Member            => named(PropertyNames.Name)
    case _: nodes.Local             => named(PropertyNames.Name)
    case _: nodes.MethodParameterIn => named(PropertyNames.Name)
    case _                          => Nil
  }
  private def named(names: String*) = names.map(_ -> Name)
}
