package codicta.incremental

import io.shiftleft.codepropertygraph.generated.{Cpg, DispatchTypes, NodeTypes, nodes}
import io.shiftleft.codepropertygraph.generated.nodes.StoredNode
import io.shiftleft.semanticcpg.language.*

import java.nio.file.Path
import scala.collection.mutable

/** Collects during a whole build what a replay later needs to know about it. Strings are dictionary indexes, nodes are
  * sequence numbers within their kind, files are positions in `files`.
  */
final class Recorder(root: Path, astDir: Path) {
  private val facts                   = new FactsBuilder
  private var files                   = Array.empty[nodes.File]
  private var created                 = Array.empty[Int]
  private var recoverable             = Array.empty[StoredNode]
  private var stubTypes               = 0
  private val mentioned               = mutable.ArrayBuffer.empty[Array[Array[Int]]]

  def write(file: Path): Unit = {
    facts.table("mentions", files.indices.map(i => mentioned.iterator.flatMap(_(i)).toArray.distinct.sorted).toArray)
    facts.write(file)
  }

  def astCreated(cpg: Cpg, creation: Pipeline.FileTypes): Unit = {
    files = cpg.file.toArray
    created = Nodes.counts(cpg)
    facts.put(s"count.${Stage.Ast}", created)
    facts.put("files", files.map(f => facts.intern(f.name)))
    val types = creation.byFile(astDir)
    facts.table("types", files.map(f => types.getOrElse(f.name, Set.empty[String]).toArray.map(facts.intern).sorted))
    modules()
    facts.put("typeMaps", files.flatMap(f => TypeMaps.digest(astDir, f.name)))
  }

  /** For `Modules`. */
  private def modules(): Unit = {
    val (modules, packages) = Module.all(root)
    val all = modules.toArray
    facts.put("root", Array(facts.intern(root.toRealPath().toString)))
    facts.put("packages", packages.iterator.flatMap((directory, p) => Iterator(directory, p.name, p.resolution)).map(facts.intern).toArray)
    facts.put("modules", all.map(m => facts.intern(m._1)))
    facts.put("ambient", all.map((_, m) => if (m.reaching) 2 else if (m.ambient) 1 else 0))
    facts.table("moduleTargets", all.map(_._2.targets.toArray.map(facts.intern)))
  }

  def stageDone(cpg: Cpg, stage: Stage): Unit = {
    facts.put(s"count.$stage", Nodes.counts(cpg))
    stage match {
      case Stage.Stubs       => fileRuns(cpg); staticCalls(cpg); stubTypes = cpg.graph.nodeCount(NodeTypes.TYPE_DECL)
      case Stage.Inheritance =>
        val inherited = Nodes.since(cpg, Nodes.kind(NodeTypes.TYPE_DECL), stubTypes).map(_.asInstanceOf[nodes.TypeDecl])
        facts.put("inheritedTypes", inherited.map(t => facts.intern(t.fullName)).toArray)
      case _                 => ()
    }
  }

  /** Runs `ConstClosurePass`. */
  def closures(cpg: Cpg): Unit = Closures.record(cpg, facts)

  /** How many nodes of each kind AST creation made for each file. */
  private def fileRuns(cpg: Cpg): Unit = {
    val runs = Parallel.map(files) { file =>
      val counts = new Array[Int](Nodes.Kinds)
      Nodes.foreachInAst(file)(n => if (n.seq() < created(n.nodeKind)) counts(n.nodeKind) += 1)
      counts
    }
    (0 until Nodes.Kinds).filter(Nodes.isAst(cpg, _)).foreach { kind =>
      val attributed = runs.iterator.map(_(kind)).sum
      if (attributed != created(kind))
        throw new IllegalStateException(s"${created(kind) - attributed} ${Nodes.label(kind)} nodes belong to no file")
    }
    facts.put("runs", runs.flatten)
  }

  /** Argument shapes per statically named callee: `MethodStubCreator` derives a stub's parameters from all of them. */
  private def staticCalls(cpg: Cpg): Unit = {
    val shapes = mutable.LinkedHashMap.empty[(String, CallShape), Int]
    cpg.call.dispatchTypeExact(DispatchTypes.STATIC_DISPATCH).foreach { c =>
      shapes.updateWith((c.methodFullName, CallShape.of(c)))(n => Some(n.getOrElse(0) + 1))
    }
    facts.put("callShapes", shapes.iterator.flatMap { case ((name, s), n) => Iterator(facts.intern(name), s.min, s.max, s.size, n) }.toArray)
  }

  /** Called with the results of the first recovery iteration; applies them. */
  def firstRecovery(cpg: Cpg, results: Array[Recovered]): Unit = {
    recoverable = (cpg.member ++ cpg.method.methodReturn ++ Nodes.moduleLocals(cpg)).toArray
    val before = Parallel.map(recoverable)(Types.of)
    memberWrites(cpg, results)
    Recovered.applyAll(cpg, results)
    stageDone(cpg, Stage.FirstRecovery)
    val changed = recoverable.indices.iterator.flatMap { i =>
      val node = recoverable(i)
      val now  = Types.of(node)
      if (now == before(i)) Iterator.empty
      else Iterator(node.nodeKind.toInt, node.seq()) ++ now.encoded.map(facts.intern)
    }
    facts.put("recovered", changed.toArray)
    mention()
  }

  /** What a file writes to members: exactly for its own, and by rule for those of other files, since a new file may add
    * members the rule applies to. Where the present members do not tell the rule, the file has to run again.
    */
  private def memberWrites(cpg: Cpg, results: Array[Recovered]): Unit = {
    val fileOf    = new Array[Int](cpg.graph.nodeCount(NodeTypes.MEMBER))
    files.indices.foreach(i => Nodes.foreachInAst(files(i)) { case m: nodes.Member => fileOf(m.seq()) = i; case _ => () })
    val addressed = mutable.HashMap.empty[String, Seq[nodes.Member]]
    val own, assigned, undecided = mutable.ArrayBuilder.make[Int]
    val always    = mutable.ArrayBuilder.make[Int]
    results.indices.foreach { file =>
      val written   = results(file).members.toSeq.collect { case w @ TypeWrite(m: nodes.Member, _, _) => m -> w }.groupMap(_._1)(_._2)
      val literals  = Assigned.literals(files(file))
      val fields    = Assigned.fields(files(file)).toSeq.sorted.flatMap { name =>
        val others = addressed.getOrElseUpdate(name, Members.addressed(cpg, name)).filter(m => fileOf(m.seq()) != file)
        // A member keeps the hints it had in front of the written types.
        val types  = others.flatMap(written.get).flatMap(_.map(w => w.value.drop(hintsOf(w.node)))).maxByOption(_.size)
        val before = others.iterator.map(m => Members.known(Types.of(m))).toSet
        if (types.isEmpty && !before.contains(None) && before.size < 2) undecided ++= Array(file, facts.intern(name))
        types.map(Assigned(name, name, _))
      }
      val rules     = literals ++ fields
      val outside   = (rules.iterator.map(_.name).toSet ++ written.keysIterator.map(_.name)).iterator
        .flatMap(name => addressed.getOrElseUpdate(name, Members.addressed(cpg, name))).filter(m => fileOf(m.seq()) != file).toSet
      val foreseen  = outside.forall(m => written.getOrElse(m, Nil) == Members.write(m, Types.of(m), rules).toSeq)
      if (!foreseen || written.keysIterator.exists(m => fileOf(m.seq()) != file && !outside(m))) always += file
      rules.foreach(r => assigned ++= Array(file, facts.intern(r.name), facts.intern(r.field), facts.intern(Names.encode(r.types))))
      written.foreach { (member, writes) =>
        if (fileOf(member.seq()) == file) writes.foreach(w => own ++= Array(file, member.seq(), facts.intern(w.property), facts.intern(Names.encode(w.value))))
      }
    }
    facts.put("ownMembers", own.result())
    facts.put("assigned", assigned.result())
    facts.put("undecided", undecided.result())
    facts.put("returned", files.indices.iterator.flatMap(i => Assigned.returned(files(i)).iterator.flatMap(n => Iterator(i, facts.intern(n)))).toArray)
    facts.put("always", always.result())
  }

  private def hintsOf(node: StoredNode): Int = Types.of(node).hints.size

  /** Type names each file knows. Recovery looks other files' nodes up by these. */
  private def mention(): Unit = {
    val names = Parallel.map(files) { file =>
      val found = mutable.HashSet.empty[String]
      Nodes.foreachInAst(file)(n => TypeNames.of(n).foreach { name =>
        // Recovery appends to type names: `T:<member>(x)` or `T:method` shows that the file came across `T`.
        var known = name
        while (known.nonEmpty && found.add(known)) known = known.substring(0, math.max(0, known.lastIndexOf(':')))
      })
      found.toArray
    }
    mentioned += names.map(_.map(facts.intern))
  }

  def secondRecovery(cpg: Cpg): Unit = {
    stageDone(cpg, Stage.SecondRecovery)
    mention()
    val open  = cpg.call.filter(_._callOut.isEmpty).toArray
    val names = Parallel.map(open)(CallHints.of)
    val (hinted, unhinted) = open.indices.partition(names(_).nonEmpty)
    facts.put("hintedCalls", hinted.map(open(_).seq()).toArray)
    facts.table("hints", hinted.map(names(_).map(facts.intern).toArray).toArray)
    facts.put("nameLinkedCalls", unhinted.map(open(_).seq()).toArray)
    // Recovery passes a METHOD_REF to a call as one more argument.
    val refs = Nodes.since(cpg, Nodes.kind(NodeTypes.METHOD_REF), created(Nodes.kind(NodeTypes.METHOD_REF)))
    facts.put("callsGivenRefs", refs.flatMap(_._argumentIn).map(_.seq()).toArray)
  }
}

final case class CallShape(min: Int, max: Int, size: Int)

object CallShape {
  def of(call: nodes.Call): CallShape = {
    val indexes = call.argument.argumentIndex.l
    CallShape(indexes.minOption.getOrElse(0), indexes.maxOption.getOrElse(0), indexes.size)
  }
}

object CallHints {

  /** Method names `JavaScriptTypeHintCallLinker` would link an unlinked call by. */
  def of(call: nodes.Call): Seq[String] =
    if (call.name.startsWith("<operator") && call.name != "<operator>.new") Nil
    else call.dynamicTypeHintFullName.filterNot(_ == "ANY").distinct
}

object TypeNames {
  def of(node: StoredNode): Iterator[String] = node match {
    case n: nodes.Identifier        => all(n.typeFullName, n.dynamicTypeHintFullName, n.possibleTypes)
    case n: nodes.Local             => all(n.typeFullName, n.dynamicTypeHintFullName, n.possibleTypes)
    case n: nodes.MethodParameterIn => all(n.typeFullName, n.dynamicTypeHintFullName, n.possibleTypes)
    case n: nodes.MethodReturn      => all(n.typeFullName, n.dynamicTypeHintFullName, n.possibleTypes)
    case n: nodes.Member            => all(n.typeFullName, n.dynamicTypeHintFullName, n.possibleTypes)
    case n: nodes.Call              => Iterator(n.methodFullName) ++ all(n.typeFullName, n.dynamicTypeHintFullName, n.possibleTypes)
    case n: nodes.MethodRef         => Iterator(n.methodFullName)
    case n: nodes.TypeRef           => Iterator(n.typeFullName)
    case _                          => Iterator.empty
  }
  private def all(name: String, hints: Seq[String], possible: Seq[String]) = Iterator(name) ++ hints ++ possible
}
