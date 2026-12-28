package codicta.incremental

import io.joern.x2cpg.frontendspecific.jssrc2cpg.IndexedRecovery
import io.joern.x2cpg.passes.frontend.{XTypeRecovery, XTypeRecoveryConfig, XTypeRecoveryState}
import io.shiftleft.codepropertygraph.generated.{Cpg, GraphSchema, Operators, PropertyNames, nodes}
import io.shiftleft.semanticcpg.language.*

import scala.collection.mutable

/** The types recovery reads from a node of another file. */
final case class Types(fullName: String, hints: Seq[String], possible: Seq[String]) {
  def encoded: Seq[String] = Seq(fullName, Names.encode(hints), Names.encode(possible))
  def updated(property: String, value: Seq[String]): Types = property match {
    case PropertyNames.TypeFullName            => copy(fullName = value.head)
    case PropertyNames.DynamicTypeHintFullName => copy(hints = value)
    case PropertyNames.PossibleTypes           => copy(possible = value)
  }
}

/** A list of names as one string. */
object Names {
  private val Separator = "\u0001"
  def encode(names: Iterable[String]): String  = names.iterator.map(_ + Separator).mkString
  def decode(encoded: String): IndexedSeq[String] = if (encoded.isEmpty) Vector.empty else encoded.stripSuffix(Separator).split(Separator, -1).toVector
}

object Types {
  def decode(fullName: String, hints: String, possible: String): Types = Types(fullName, Names.decode(hints), Names.decode(possible))

  def of(node: nodes.StoredNode): Types = node match {
    case n: nodes.Member       => Types(n.typeFullName, n.dynamicTypeHintFullName, n.possibleTypes)
    case n: nodes.MethodReturn => Types(n.typeFullName, n.dynamicTypeHintFullName, n.possibleTypes)
    case n: nodes.Local        => Types(n.typeFullName, n.dynamicTypeHintFullName, n.possibleTypes)
  }
  def set(diff: flatgraph.DiffGraphBuilder, node: nodes.StoredNode, types: Types): Unit = {
    val before = of(node)
    if (before.fullName != types.fullName) diff.setNodeProperty(node, PropertyNames.TypeFullName, types.fullName)
    if (before.hints != types.hints) diff.setNodeProperty(node, PropertyNames.DynamicTypeHintFullName, types.hints)
    if (before.possible != types.possible) diff.setNodeProperty(node, PropertyNames.PossibleTypes, types.possible)
  }
}

/** A type found for a node other files may read. */
final case class TypeWrite(node: nodes.StoredNode, property: String, value: Seq[String]) {
  def addTo(diff: flatgraph.DiffGraphBuilder): Unit =
    diff.setNodeProperty(node, property, if (property == PropertyNames.TypeFullName) value.head else value)
}

/** What recovery of one file wants to change. Writes to members are kept apart: recovery stores the type assigned to a
  * field on every member of that name in the repository, and the last file wins. All other writes stay in the file.
  */
final class Recovered(val file: nodes.File) {
  val members = mutable.ArrayBuffer.empty[TypeWrite]
  val others  = mutable.ArrayBuffer.empty[TypeWrite]
  val diff: flatgraph.DiffGraphBuilder = new flatgraph.DiffGraphBuilder(GraphSchema) {
    override def setNodeProperty(node: flatgraph.GNode, name: String, value: Any): this.type = {
      // The order counts, and `map` on a set would build another set with an order of its own.
      def write(n: nodes.StoredNode) = TypeWrite(n, name, value match { case names: Iterable[?] => names.iterator.map(_.toString).toSeq; case one => Seq(one.toString) })
      node match {
        case n: nodes.Member                           => members += write(n); this
        case n @ (_: nodes.MethodReturn | _: nodes.Local) => others += write(n); super.setNodeProperty(node, name, value)
        case _                                         => super.setNodeProperty(node, name, value)
      }
    }
  }
}

object Recovered {

  /** Applies the results as Joern's pass does. */
  def applyAll(cpg: Cpg, results: Array[Recovered]): Unit = Nodes.change(cpg) { all =>
    results.foreach(r => all.absorb(r.diff))
    results.foreach(_.members.foreach(_.addTo(all)))
  }
}

/** Recovery stores types assigned to a field on every member `name` in the repository whose type has a member `field`.
  * The two only differ for a literal assigned to `name.field`, where the class around it has a member `name`, too.
  */
final case class Assigned(name: String, field: String, types: Seq[String])

object Assigned {
  private def fieldAccesses(call: nodes.StoredNode) = call match {
    case c: nodes.Call if c.name == Operators.fieldAccess => Some(c.argumentOut.toList)
    case _                                                => None
  }

  private def assignments(file: nodes.File) =
    file.method.flatMap(_._callViaContainsOut).collect { case c: nodes.Call if c.name == Operators.assignment => c.argumentOut.toList }

  def literals(file: nodes.File): Seq[Assigned] = assignments(file).collect { case List(target, value: nodes.Literal) =>
    fieldAccesses(target).collect {
      case (i: nodes.Identifier) :: (f: nodes.FieldIdentifier) :: _
          if i.name != "this" && i.name != "self" && scala.util.Try(i.method.typeDecl.member.nameExact(i.name).nonEmpty).getOrElse(false) =>
        Assigned(i.name, f.canonicalName, (value.typeFullName +: value.possibleTypes).distinct)
    }
  }.flatten.toSeq.distinct

  /** Fields of `this` or of a class the file may assign to; recovery finds their types. */
  def fields(file: nodes.File): Set[String] =
    assignments(file).flatMap(_.headOption).collect { case target: nodes.AstNode => ownFields(target) }.flatten.toSet

  /** Those the file returns: recovery then reads all members of that name in the repository. */
  def returned(file: nodes.File): Set[String] = file.method.flatMap(_._returnViaContainsOut).flatMap(ownFields).toSet

  private def ownFields(root: nodes.AstNode): Iterator[String] = root.ast.flatMap(fieldAccesses(_)).collect {
    case (i: nodes.Identifier) :: (f: nodes.FieldIdentifier) :: _ if i.name == "this" || i.name == "self" => f.canonicalName
    case (_: nodes.TypeRef) :: (f: nodes.FieldIdentifier) :: _                                          => f.canonicalName
  }
}

object Members {
  def owner(member: nodes.Member): Option[String] = member._astIn.nextOption().collect { case t: nodes.TypeDecl => t.fullName }

  /** The members an assignment to a field `name` can reach: the first one of each type name. */
  def addressed(cpg: Cpg, name: String): Seq[nodes.Member] =
    cpg.member.nameExact(name).flatMap(owner(_)).filterNot(_.contains("ANY")).toSeq.distinct
      .flatMap(cpg.typeDecl.fullNameExact(_).member.nameExact(name).headOption)

  /** Types a member has if recovery takes them for real ones. */
  def known(types: Types): Option[Set[String]] =
    Option.when(!XTypeRecovery.unknownTypePattern.matches(types.fullName)) {
      (types.fullName +: (types.hints ++ types.possible)).filterNot(XTypeRecovery.unknownTypePattern.matches).toSet
    }

  /** What assignments in one file write to a member of another file. */
  def write(member: nodes.Member, before: Types, assignments: Iterable[Assigned]): Option[TypeWrite] = writer(member, before)(assignments)

  /** The same for many files. */
  def writer(member: nodes.Member, before: Types): Iterable[Assigned] => Option[TypeWrite] = {
    val siblings = member._astIn.flatMap(_._astOut).collect { case m: nodes.Member => m.name }.toSet
    val present  = known(before)
    assignments => {
      val news = assignments.iterator
        .filter(a => a.name == member.name && siblings(a.field) && a.types.nonEmpty && !present.contains(a.types.toSet))
        .flatMap(_.types).toSeq.distinct
      Option.when(news.nonEmpty && !present.contains(news.toSet)) {
        val all = (before.hints ++ news).distinct
        TypeWrite(member, if (all.size == 1) PropertyNames.TypeFullName else PropertyNames.DynamicTypeHintFullName, all)
      }
    }
  }
}

/** Joern's type recovery, run on chosen files and without applying the result. An iteration reads the state the
  * previous one left on all files: the types of members, method returns and module-level variables.
  */
final class Recovery(cpg: Cpg) {
  private val config = XTypeRecoveryConfig(iterations = 2)

  def run(iteration: Int, files: Array[nodes.File]): Array[Recovered] = {
    val state = new XTypeRecoveryState(config, iteration)
    Parallel.map(files) { file =>
      val result = new Recovered(file)
      new IndexedRecovery(cpg, file, result.diff, state).run()
      result
    }
  }
}

object Parallel {
  def map[A, B: scala.reflect.ClassTag](items: Array[A])(f: A => B): Array[B] = {
    val out = new Array[B](items.length)
    java.util.stream.IntStream.range(0, items.length).parallel().forEach(i => out(i) = f(items(i)))
    out
  }
}
