package codicta.incremental

import io.joern.x2cpg.frontendspecific.jssrc2cpg.ConstClosurePass
import io.shiftleft.codepropertygraph.generated.{Cpg, DiffGraphBuilder, NodeTypes, PropertyNames, nodes}
import io.shiftleft.codepropertygraph.generated.nodes.{Identifier, Method, MethodRef}
import io.shiftleft.semanticcpg.language.*
import io.shiftleft.semanticcpg.language.operatorextension.OpNodes.Assignment
import io.shiftleft.semanticcpg.language.operatorextension.allAssignmentTypes

/** `ConstClosurePass`, which names closures after what they are assigned to, for the new files only. The names of the
  * others are recorded. Between files, only the number of assignments to variables of one name matters.
  */
final class Closures(replay: Replay, base: Base, created: Array[nodes.File], replaced: Set[Int]) {
  private val cpg     = replay.cpg
  private val facts   = base.facts
  private val changed = created.map(Closures.assignments(_))

  private val counts: Map[String, Int] = {
    val before = facts("assignedNames").grouped(2).map { case Array(name, n) => facts.strings(name) -> n }.toMap
    val now    = changed.iterator.flatMap(Closures.assigned).toSeq.groupMapReduce(identity)(_ => 1)(_ + _)
    (now.keySet ++ replay.replacedAssigned.keySet).foldLeft(before) { (all, name) =>
      all.updated(name, before.getOrElse(name, 0) - replay.replacedAssigned.getOrElse(name, 0) + now.getOrElse(name, 0))
    }
  }

  /** Whether a closure in a kept file gets another name than recorded. */
  val renamesKept: Boolean = facts("closureVariables").grouped(2).exists { case Array(name, wasSingle) =>
    (wasSingle == 1) != (counts.getOrElse(facts.strings(name), 0) == 1)
  }

  def run(): Unit =
    if (renamesKept) new ConstClosurePass(cpg).createAndApply()
    else Nodes.change(cpg) { diff =>
      val methodKind = Nodes.kind(NodeTypes.METHOD)
      facts("closureMethods").grouped(3).foreach { case Array(seq, name, fullName) =>
        if (!replaced(base.fileOfNode(methodKind, seq))) {
          val method = cpg.graph.node(methodKind, seq).asInstanceOf[Method]
          diff.setNodeProperty(method, PropertyNames.Name, facts.strings(name))
          diff.setNodeProperty(method, PropertyNames.FullName, facts.strings(fullName))
        }
      }
      val refKind = Nodes.kind(NodeTypes.METHOD_REF)
      facts("closureRefs").grouped(2).foreach { case Array(seq, fullName) =>
        if (!replaced(base.fileOfNode(refKind, seq)))
          diff.setNodeProperty(cpg.graph.node(refKind, seq).asInstanceOf[MethodRef], PropertyNames.MethodFullName, facts.strings(fullName))
      }
      nameNew(diff)
    }

  /** The four rules of the pass, in its order: the last name counts. */
  private def nameNew(diff: DiffGraphBuilder): Unit = {
    def rename(assignment: Assignment, name: String, ref: MethodRef): Unit = {
      val fullName = s"${assignment.method.fullName}:$name"
      diff.setNodeProperty(ref, PropertyNames.MethodFullName, fullName)
      diff.setNodeProperty(ref.referencedMethod, PropertyNames.Name, name)
      diff.setNodeProperty(ref.referencedMethod, PropertyNames.FullName, fullName)
    }
    def each(rule: Assignment => Unit): Unit = changed.foreach(_.foreach(rule))
    each { a => for { name <- a.start.filter(_.code.startsWith("const ")).target.isIdentifier.name; ref <- a.start.source.isMethodRef } rename(a, name, ref) }
    each { a =>
      if (a.code.startsWith("_tmp_"))
        for { name <- a.start.target.isCall.isFieldAccess.fieldIdentifier.canonicalName; ref <- a.start.source.isMethodRef } rename(a, name, ref)
    }
    each { a =>
      for { name <- a.start.filter(_.code.startsWith("export")).target.isCall.argument.isFieldIdentifier.canonicalName.l; ref <- a.start.source.ast.isMethodRef } rename(a, name, ref)
    }
    each(a => Closures.variable(a).foreach((name, ref) => if (counts.getOrElse(name, 0) == 1) rename(a, name, ref)))
  }
}

object Closures {
  private val Rank = allAssignmentTypes.zipWithIndex.toMap

  /** In the order of `cpg.assignment`: by operator, then by position. */
  def assignments(file: nodes.File): Array[Assignment] = {
    val found = Array.newBuilder[nodes.Call]
    Nodes.foreachInAst(file) { case c: nodes.Call if Rank.contains(c.name) => found += c; case _ => () }
    found.result().sortBy(c => (Rank(c.name), c.seq())).iterator.cast[Assignment].toArray
  }

  /** Variables assigned to, once per assignment. */
  def assigned(assignments: Array[Assignment]): Iterator[String] = assignments.iterator.target.collectAll[Identifier].name

  /** Closures assigned to a variable that is not constant. They only get its name if it is the only such assignment. */
  private def variable(a: Assignment): Iterator[(String, MethodRef)] =
    for { name <- a.start.code("^(var|let) .*").target.isIdentifier.name; ref <- a.start.source.filterNot(_.isBlock).ast.isMethodRef } yield name -> ref

  /** Runs the pass for a whole graph and records what `Closures` needs. */
  def record(cpg: Cpg, facts: FactsBuilder): Unit = {
    val methods = cpg.method.map(m => m.name -> m.fullName).toArray
    val refs    = cpg.methodRef.methodFullName.toArray
    val counts  = assigned(cpg.assignment.toArray).toSeq.groupMapReduce(identity)(_ => 1)(_ + _)
    facts.put("assignedNames", counts.iterator.flatMap((name, n) => Iterator(facts.intern(name), n)).toArray)
    val variables = cpg.assignment.flatMap(variable).map(_._1).toSet
    facts.put("closureVariables", variables.iterator.flatMap(v => Iterator(facts.intern(v), if (counts(v) == 1) 1 else 0)).toArray)
    new ConstClosurePass(cpg).createAndApply()
    facts.put("closureMethods", cpg.method.filter(m => methods(m.seq()) != (m.name, m.fullName))
      .flatMap(m => Iterator(m.seq(), facts.intern(m.name), facts.intern(m.fullName))).toArray)
    facts.put("closureRefs", cpg.methodRef.filter(r => refs(r.seq()) != r.methodFullName).flatMap(r => Iterator(r.seq(), facts.intern(r.methodFullName))).toArray)
  }
}
