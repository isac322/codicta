package codicta.incremental

import io.joern.x2cpg.frontendspecific.jssrc2cpg.*
import io.shiftleft.codepropertygraph.generated.{Cpg, DiffGraphBuilder, EdgeTypes, NodeTypes, PropertyNames, nodes}
import io.shiftleft.codepropertygraph.generated.nodes.StoredNode
import io.shiftleft.semanticcpg.language.*

import scala.collection.mutable

/** Joern's type recovery for the files whose result can differ from the default branch. All other files keep the call
  * hints recorded there.
  *
  * Both iterations read other files: the first one the state before recovery, the second one the state after the first.
  * So the files to run are found in two steps, and nothing is applied before the first iteration ran for all of them.
  */
final class Relink(replay: Replay, base: Base, headFiles: Map[String, Int], replaced: Set[Int]) {
  private val cpg      = replay.cpg
  private val recorded = base.recorded
  private val affected = new Affected(base)
  private val fileKind = Nodes.kind(NodeTypes.FILE)
  private val memberKind = Nodes.kind(NodeTypes.MEMBER)

  /** Kept files whose recovery ran again, as positions in the default branch's files. */
  var reread: Set[Int] = Set.empty

  /** Whether closures in kept files have other names than on the default branch. */
  var closuresRenamed = false

  def run(): Unit = {
    new JavaScriptInheritanceNamePass(cpg).createAndApply()
    val created  = replay.added(NodeTypes.FILE).map(_.asInstanceOf[nodes.File]).toArray
    val closures = new Closures(replay, base, created, replaced)
    closures.run()
    closuresRenamed = closures.renamesKept
    replay.stageDone(Stage.Inheritance)
    val recovery = new Recovery(cpg)

    val (renamed, before) = changesBefore(created)
    orderTypes()
    val changedPaths      = replaced.map(base.files(_)) ++ created.map(_.name)
    reread = (affected.importersOf(changedPaths) ++ affected.readersOf(before) ++ affected.assigning(before) ++ renamed) -- replaced
    resolveImports(created ++ kept(reread))
    var results = recovery.run(0, created ++ kept(reread))

    var after = new AfterFirst(results)
    val more  = affected.readersOf(changesAfterFirst(created, after)) ++ affected.importersOf(changedModules(after)) -- replaced -- reread
    if (more.nonEmpty) {
      resolveImports(kept(more))
      results ++= recovery.run(0, kept(more))
      reread ++= more
      after = new AfterFirst(results)
    }
    results = results.sortBy(r => headFiles(r.file.name))
    Nodes.change(cpg) { all =>
      results.foreach(r => all.absorb(r.diff))
      after.all.foreach((node, types) => Types.set(all, node, types))
    }
    replay.stageDone(Stage.FirstRecovery)
    Recovered.applyAll(cpg, recovery.run(1, results.map(_.file)))
    replay.stageDone(Stage.SecondRecovery)
  }

  /** Recovery uses the types with a given short name in the order of their creation, and sometimes only the first. New
    * types come last in the replayed graph, not at their file's place. So types that are out of order hand their short
    * name to an extra node that only answers such lookups.
    */
  private def orderTypes(): Unit = Nodes.change(cpg) { diff =>
    // Files come first, then the stubs of types that files name, sorted, then those for inheritance.
    val inherited = replay.count(Stage.Stubs, Nodes.kind(NodeTypes.TYPE_DECL))
    def rank(t: nodes.TypeDecl): (Int, String) = headFiles.get(t.filename).filterNot(_ => t.isExternal) match {
      case Some(file)                 => (file, "")
      case None if t.seq() < inherited => (headFiles.size, t.fullName)
      case None                       => (headFiles.size + 1, "")
    }
    replay.added(NodeTypes.TYPE_DECL).map(_.asInstanceOf[nodes.TypeDecl].name).toSet.filter(cpg.typ.fullNameExact(_).nonEmpty).foreach { name =>
      val found   = cpg.typeDecl.nameExact(name).toSeq
      val ordered = found.sortBy(rank)
      ordered.zip(found).dropWhile(_ == _).foreach { (t, _) =>
        diff.setNodeProperty(t, PropertyNames.Name, Hidden.Name)
        diff.addNode(nodes.NewTypeDecl().name(name).fullName(t.fullName).isExternal(true).filename(Hidden.Name))
      }
    }
  }

  private def kept(files: Set[Int]): Array[nodes.File] =
    files.toArray.map(i => cpg.graph.node(fileKind, base.firstOfFile(fileKind, i)).asInstanceOf[nodes.File])

  /** `JavaScriptImportResolverPass` takes all files whose path starts with the import's target, and its results depend on
    * which comes first. New files come last in the replayed graph, so while the pass runs, the names of all files are on
    * extra nodes that are in build order and lead to the same modules.
    */
  private def resolveImports(files: Array[nodes.File]): Unit = {
    val present  = cpg.file.filter(f => headFiles.contains(f.name)).toArray.sortBy(f => headFiles(f.name))
    val names    = present.map(_.name)
    val parts    = mutable.LongMap.empty[String]
    files.foreach { file =>
      val name = file.name
      Nodes.foreachInAst(file) { case c: nodes.Call => c._isCallForImportOut.foreach(i => parts(i.id()) = name); case _ => () }
    }
    val extra    = Nodes.counts(cpg)(fileKind)
    Nodes.change(cpg) { diff =>
      present.foreach { file =>
        val inOrder = nodes.NewFile().name(file.name)
        diff.addNode(inOrder)
        file.method.nameExact(":program").foreach(diff.addEdge(_, inOrder, EdgeTypes.SOURCE_FILE))
        diff.setNodeProperty(file, PropertyNames.Name, Hidden.Name)
      }
    }
    new JavaScriptImportResolverPass(cpg) {
      override def generateParts() = super.generateParts().filter(i => parts.contains(i.id()))
      override def runOnPart(diff: DiffGraphBuilder, i: nodes.Import): Unit =
        for { call <- i.call; as <- i.importedAs; entity <- i.importedEntity } optionalResolveImport(parts(i.id()), call, entity, as, diff)
    }.createAndApply()
    Nodes.change(cpg) { diff =>
      present.zip(names).foreach((file, name) => diff.setNodeProperty(file, PropertyNames.Name, name))
      Nodes.since(cpg, fileKind, extra).foreach(diff.setNodeProperty(_, PropertyNames.Name, Hidden.Name))
    }
  }

  /** Kept files with methods that `ConstClosurePass` now names differently, and all lookups with another result. */
  private def changesBefore(created: Array[nodes.File]): (Set[Int], Set[Key]) = {
    val old     = replay.replacedBefore
    val now     = new Lookups
    val renamed = mutable.HashSet.empty[Int]
    created.foreach(Nodes.foreachInAst(_)(now.addNode(_, Types.of, _.fullName)))
    val methodKind = Nodes.kind(NodeTypes.METHOD)
    val astMethods = base.count(Stage.Ast, methodKind)
    if (closuresRenamed) cpg.method.filter(m => m.seq() < astMethods && m.fullName != Hidden.Name).foreach { m =>
      val before = recorded.methodName(m)
      if (before != m.fullName) {
        renamed += base.fileOfNode(methodKind, m.seq())
        old.add(Key.Method(before), Types.of(m.methodReturn))
        now.add(Key.Method(m.fullName), Types.of(m.methodReturn))
      }
    }
    // Stub types also answer lookups by short name.
    val typeKind  = Nodes.kind(NodeTypes.TYPE_DECL)
    val inherited = replay.count(Stage.Stubs, typeKind)
    replay.droppedTypes.foreach((name, fullName) => old.add(Key.ShortName(name), fullName))
    base.facts("inheritedTypes").foreach { i => val t = base.facts.strings(i); old.add(Key.ShortName(Relink.shortName(t)), t) }
    Nodes.since(cpg, typeKind, inherited).foreach { case t: nodes.TypeDecl => now.add(Key.ShortName(Relink.shortName(t.fullName)), t.fullName) }
    Nodes.since(cpg, typeKind, replay.count(Stage.Imports, typeKind)).takeWhile(_.seq() < inherited).foreach { case t: nodes.TypeDecl => now.add(Key.ShortName(t.name), t.fullName) }
    (renamed.toSet, old.differences(now))
  }

  private def changesAfterFirst(created: Array[nodes.File], after: AfterFirst): Set[Key] = {
    val old = replay.replacedAfter
    val now = new Lookups
    created.foreach(Nodes.foreachInAst(_)(now.addNode(_, after.typesOf, _.fullName)))
    after.all.foreach { (node, _) => if (!replay.isNew(node)) { old.addNode(node, recorded.typesOf, _.fullName); now.addNode(node, after.typesOf, _.fullName) } }
    old.differences(now)
  }

  /** Reread files whose module-level variables have other types than recorded. */
  private def changedModules(after: AfterFirst): Set[String] = after.all.iterator.collect {
    case (l: nodes.Local, types) if !replay.isNew(l) && types != recorded.typesOf(l) => base.files(base.fileOfNode(l.nodeKind, l.seq()))
  }.toSet

  /** Types after the first iteration, given its results for some files and what is recorded for the others. */
  private final class AfterFirst(results: Array[Recovered]) {
    private val facts = base.facts
    private val again = replaced ++ results.iterator.flatMap(r => base.fileOf.get(r.file.name))

    /** Names of members whose recorded types may not hold: new members, and those a file wrote that ran again. */
    private val touched = mutable.HashSet.empty[String]
    replay.added(NodeTypes.MEMBER).foreach(m => touched += m.asInstanceOf[nodes.Member].name)
    results.foreach(_.members.foreach(w => touched += w.node.asInstanceOf[nodes.Member].name))
    facts("assigned").grouped(4).foreach(w => if (again(w(0))) touched += facts.strings(w(1)))
    facts("ownMembers").grouped(4).foreach(w => if (again(w(0))) touched += cpg.graph.node(memberKind, w(1)).asInstanceOf[nodes.Member].name)

    /** Recorded writes of the files that did not run again: to their own members, and by member name to all others. */
    private val own = facts("ownMembers").grouped(4).filterNot(w => again(w(0))).toSeq.groupMap(_(1)) { w =>
      facts.strings(w(2)) -> Names.decode(facts.strings(w(3)))
    }
    private val assigned = mutable.HashMap.empty[String, mutable.LinkedHashMap[Int, mutable.ArrayBuffer[Assigned]]]
    facts("assigned").grouped(4).foreach { case Array(file, member, field, types) =>
      val name = facts.strings(member)
      if (!again(file) && touched(name)) assigned.getOrElseUpdate(name, mutable.LinkedHashMap.empty)
        .getOrElseUpdate(file, mutable.ArrayBuffer.empty) += Assigned(name, facts.strings(field), Names.decode(facts.strings(types)))
    }
    private val addressed = mutable.HashMap.empty[String, Set[nodes.Member]]
    private val written = mutable.HashMap.empty[StoredNode, mutable.ArrayBuffer[(Int, TypeWrite)]]
    results.foreach(r => r.members.foreach(w => written.getOrElseUpdate(w.node, mutable.ArrayBuffer.empty) += headFiles(r.file.name) -> w))

    /** Every node whose types are not what they were before recovery, or were not on the default branch. */
    lazy val all: collection.Map[StoredNode, Types] = {
      val found = mutable.LinkedHashMap.empty[StoredNode, Types]
      recorded.nodes(cpg).foreach { node =>
        val file = base.fileOfNode(node.nodeKind, node.seq())
        val stands = node match {
          case m: nodes.Member => !touched(m.name)
          case _               => !again(file)
        }
        // A file that ran again may leave a type out that is recorded for it.
        if (!replaced(file)) found(node) = if (stands) recorded.typesOf(node) else Types.of(node)
      }
      results.foreach(_.others.foreach(w => found(w.node) = found.getOrElse(w.node, Types.of(w.node)).updated(w.property, w.value)))
      cpg.member.filter(m => m.name != Hidden.Name && touched(m.name)).foreach(m => found(m) = memberTypes(m))
      found
    }

    def typesOf(node: StoredNode): Types = all.getOrElse(node, Types.of(node))

    private def rank(file: Int): Int = headFiles(base.files(file))

    private def memberTypes(member: nodes.Member): Types = {
      val before = Types.of(member)
      val file   = if (replay.isNew(member)) -1 else base.fileOfNode(memberKind, member.seq())
      val inFile = if (file < 0) Nil else own.getOrElse(member.seq(), Nil).map((property, value) => rank(file) -> TypeWrite(member, property, value))
      lazy val write = Members.writer(member, before)
      val others =
        if (!addressed.getOrElseUpdate(member.name, Members.addressed(cpg, member.name).toSet)(member)) Nil
        else assigned.getOrElse(member.name, Nil).iterator.filter(_._1 != file).flatMap((from, all) => write(all).map(rank(from) -> _)).toSeq
      (inFile ++ others ++ written.getOrElse(member, Nil)).toSeq.sortBy(_._1).foldLeft(before) { case (types, (_, w)) => types.updated(w.property, w.value) }
    }
  }
}

object Relink {
  def shortName(fullName: String): String = fullName.split(':').last
}

/** Types on the default branch after the first iteration of recovery. */
final class RecordedTypes(base: Base) {
  private val rows = {
    val found = new mutable.LongMap[Types]
    base.facts("recovered").grouped(5).foreach { case Array(kind, seq, full, hints, possible) =>
      found(kind.toLong << 32 | seq) = Types.decode(base.facts.strings(full), base.facts.strings(hints), base.facts.strings(possible))
    }
    found
  }
  def nodes(cpg: Cpg): Iterator[StoredNode] = rows.keysIterator.map(cpg.graph.node(_).asInstanceOf[StoredNode])
  def typesOf(node: StoredNode): Types      = rows.getOrElse(node.id(), Types.of(node))
  def property(node: StoredNode, name: String): Seq[String] = {
    val types = typesOf(node)
    if (name == PropertyNames.TypeFullName) Seq(types.fullName) else types.hints
  }

  /** Name after linking; `ConstClosurePass` renames closures. */
  def methodName(method: io.shiftleft.codepropertygraph.generated.nodes.Method): String =
    base.string(base.ordinal(method.nodeKind, method.seq()), "fullName").getOrElse("")
}
