package codicta.incremental

import io.shiftleft.codepropertygraph.generated.{Cpg, NodeTypes, nodes}
import io.shiftleft.codepropertygraph.generated.nodes.StoredNode
import io.shiftleft.semanticcpg.language.*

import java.nio.file.Path
import scala.collection.mutable

/** What type recovery looks up across files, by the strings it uses for the lookup. */
enum Key {
  /** Types of the member `name` of a type. */
  case Member(typeName: String, name: String)

  /** Existence and return types of a method. */
  case Method(fullName: String)

  /** Full names of the types with a short name. */
  case ShortName(name: String)
}

/** A state of such lookups for some nodes. */
final class Lookups {
  private val found = mutable.HashMap.empty[Key, mutable.ArrayBuffer[Any]]
  def add(key: Key, value: Any): Unit = found.getOrElseUpdate(key, mutable.ArrayBuffer.empty) += value

  def addNode(node: StoredNode, types: StoredNode => Types, methodName: nodes.Method => String): Unit = node match {
    case m: nodes.Member       => m._astIn.nextOption().foreach { case t: nodes.TypeDecl => add(Key.Member(t.fullName, m.name), types(m)); case _ => () }
    case r: nodes.MethodReturn => r._astIn.nextOption().foreach { case m: nodes.Method => add(Key.Method(methodName(m)), types(r)); case _ => () }
    case t: nodes.TypeDecl     => add(Key.ShortName(t.name), t.fullName)
    case _                     => ()
  }

  /** Keys that do not find the same in both states. */
  def differences(other: Lookups): Set[Key] =
    (found.keySet ++ other.found.keySet).iterator.filter { key =>
      def values(l: Lookups) = l.found.get(key).fold(Map.empty[Any, Int])(_.groupMapReduce(identity)(_ => 1)(_ + _))
      values(this) != values(other)
    }.toSet
}

/** Finds the kept files whose type recovery may read something that changed. Recovery of a file is a function of the file
  * and of its lookups, and it makes a lookup only with names the file already has: a file is unaffected as long as no
  * changed key consists of names recorded for it. That is a superset of the files that really change.
  */
final class Affected(base: Base) {
  private val mentions = base.facts.table("mentions")

  /** Whether a file has a name. */
  private def knows(name: String): Int => Boolean = {
    val i = base.facts.indexOf(name)
    file => i >= 0 && mentions.contains(file, i)
  }

  def readersOf(keys: Set[Key]): Set[Int] = {
    // Per simple name used in the code, the condition under which a file using it is affected.
    val byName = mutable.HashMap.empty[String, mutable.ArrayBuffer[Int => Boolean]]
    val always = mutable.ArrayBuffer.empty[Int => Boolean]
    keys.foreach {
      case Key.Member(typeName, name) => byName.getOrElseUpdate(name, mutable.ArrayBuffer.empty) += knows(typeName)
      case Key.ShortName(name)        => always += knows(name)
      case Key.Method(fullName)       =>
        always += knows(fullName)
        val at = fullName.lastIndexOf(':')
        if (at > 0) {
          val parent = fullName.substring(0, at)
          val name   = fullName.substring(at + 1)
          if (name == "<init>") always += knows(parent)
          else byName.getOrElseUpdate(name, mutable.ArrayBuffer.empty) += knows(parent)
        }
    }
    val found = mutable.HashSet.from(base.files.indices.filter(file => always.exists(_(file))))
    filesUsing(byName.keySet).foreach { (name, files) => files.foreach(file => if (!found(file) && byName(name).exists(_(file))) found += file) }
    found.toSet ++ named("returned", keys)
  }

  private def named(table: String, changed: Set[Key]): Iterator[Int] = {
    val names = changed.collect { case Key.Member(_, name) => name }
    base.facts(table).grouped(2).collect { case Array(file, name) if names(base.facts.strings(name)) => file }
  }

  /** Files that assign to a field, but the members of the default branch did not show which types. */
  def assigning(changed: Set[Key]): Set[Int] = {
    named("undecided", changed).toSet ++ base.facts("always")
  }

  /** Files with a call, field access or identifier of each name. */
  private def filesUsing(names: collection.Set[String]): Map[String, collection.Set[Int]] = {
    val wanted = names.iterator.map(n => base.graph.strings.intern(n) -> n).toMap
    val flags  = new java.util.BitSet
    wanted.keysIterator.foreach(flags.set)
    Parallel.map(Array(NodeTypes.CALL, NodeTypes.FIELD_IDENTIFIER, NodeTypes.IDENTIFIER).map(Nodes.kind)) { kind =>
      val found = mutable.HashMap.empty[String, mutable.HashSet[Int]]
      base.block(kind).flatMap(_.columns.get("name")).foreach { column =>
        var seq = 0
        while (seq < column.values.size) {
          val name = column.values.data(seq)
          if (name >= 0 && flags.get(name)) found.getOrElseUpdate(wanted(name), mutable.HashSet.empty) += base.fileOfNode(kind, seq)
          seq += 1
        }
      }
      found
    }.reduce { (all, more) => more.foreach((name, files) => all.getOrElseUpdate(name, mutable.HashSet.empty) ++= files); all }.toMap
  }

  /** Files with the paths of their relative imports. */
  private lazy val imports: Array[(Int, String)] = {
    val kind = Nodes.kind(NodeTypes.IMPORT)
    val all  = for {
      block  <- base.block(kind).iterator
      seq    <- 0 until block.count
      ordinal = base.ordinal(kind, seq)
      entity <- base.string(ordinal, "importedEntity") if entity.startsWith(".")
      method <- Option(base.graph.owners(ordinal)).filter(_ >= 0)
    } yield {
      val file      = base.fileOfNode(base.kindAt(method), base.seqAt(method))
      val directory = Option(Path.of(base.files(file)).getParent).fold(Path.of(""))(identity)
      file -> directory.resolve(entity.takeWhile(_ != ':')).normalize.toString
    }
    all.toArray.distinct
  }

  /** `JavaScriptImportResolverPass` reads every file whose path starts with a relative import's path. */
  def importersOf(changed: collection.Set[String]): Set[Int] =
    if (changed.isEmpty) Set.empty else imports.iterator.collect { case (file, target) if changed.exists(_.startsWith(target)) => file }.toSet
}
