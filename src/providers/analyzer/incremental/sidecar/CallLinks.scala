package codicta.incremental

import io.joern.x2cpg.passes.base.MethodStubCreator
import io.joern.x2cpg.passes.frontend.{XTypeHintCallLinker, XTypeRecovery}
import io.shiftleft.codepropertygraph.generated.{DispatchTypes, NodeTypes, PropertyNames, nodes}
import io.shiftleft.semanticcpg.language.*

import scala.collection.mutable

/** Links all calls of the repository the way `JavaScriptTypeHintCallLinker` and `NaiveCallLinker` do. Those decide by the
  * set of all methods, so one added or removed method can change calls in any file. Everything here works on dictionary
  * indexes: the cost is one lookup per distinct name.
  *
  * @param calls
  *   references of all calls, in the order of the new graph
  * @param recovered
  *   whether type recovery ran again for the file of a kept call
  */
final class CallLinks(replay: Replay, base: Base, refs: References, calls: Array[Int], recovered: Int => Boolean) {
  private val cpg        = replay.cpg
  private val names      = new NameIds(base.facts)
  private val callKind   = Nodes.kind(NodeTypes.CALL)
  private val methodKind = Nodes.kind(NodeTypes.METHOD)

  /** Per call: linked methods, or null if passes before linking found them. */
  val targets = new Array[Array[Int]](calls.length)

  /** Per call: its METHOD_FULL_NAME where linking decided it, else null. */
  val fullNames = new Array[String](calls.length)

  /** Methods made up for hints that match no method of the repository, in the order of the first call hinting at them. */
  var stubs = Array.empty[CallStub]

  def run(): Unit = {
    val hints   = calls.map(hintsOf(recordedHints()))
    val methods = methodsByFullName()
    val wanted  = mutable.LinkedHashMap.empty[Int, Int] // name to first call
    calls.indices.foreach { i =>
      if (hints(i) != null && !hints(i).exists(methods.contains)) hints(i).foreach(wanted.getOrElseUpdate(_, calls(i)))
    }
    stubs = createStubs(wanted)
    val stubOf = wanted.keysIterator.zip(stubs.iterator.map(_.method)).toMap
    calls.indices.foreach { i =>
      if (hints(i) != null && hints(i).nonEmpty) {
        targets(i) = hints(i).flatMap(name => methods.get(name).orElse(stubOf.get(name))).distinct
        if (isRecovered(calls(i))) fullNames(i) = hintedFullName(hints(i).map(names(_)).toSeq)
      }
    }
    linkObjectProperties()
    linkByName(i => hints(i) != null && hints(i).isEmpty)
  }

  private def isRecovered(call: Int) = call < 0 || recovered(call)
  private def callAt(ref: Int)       = refs.node(ref).asInstanceOf[nodes.Call]

  /** By sequence number of the call: names to link by, none to link by the call's own name, null if already linked. */
  private def recordedHints(): Array[Array[Int]] = {
    val hints = new Array[Array[Int]](base.count(Stage.Ast, callKind))
    val table = base.facts.table("hints")
    base.facts("nameLinkedCalls").foreach(hints(_) = Array.emptyIntArray)
    base.facts("hintedCalls").zipWithIndex.foreach((seq, i) => hints(seq) = table.row(i).toArray)
    hints
  }
  private def hintsOf(recorded: Array[Array[Int]])(call: Int): Array[Int] =
    if (!isRecovered(call)) recorded(base.seqAt(call))
    else if (callAt(call)._callOut.nonEmpty) null
    else CallHints.of(callAt(call)).map(names.id).toArray

  /** Of several methods with one name the pass keeps the last. */
  private def methodsByFullName(): mutable.LongMap[Int] = {
    val found = new mutable.LongMap[Int]
    cpg.method.filter(_.fullName != Hidden.Name).foreach(m => found(names.id(m.fullName)) = refs.of(m))
    found
  }

  /** `XTypeHintCallLinker.setCallees`: a single name, or the only one that is not a placeholder, becomes the call's. */
  private def hintedFullName(hints: Seq[String]): String =
    if (hints.size == 1) hints.head
    else {
      val real = hints.filterNot(XTypeRecovery.isDummyType)
      if (real.size == 1) real.head else CallLinks.Unknown
    }

  private def createStubs(wanted: collection.Map[Int, Int]): Array[CallStub] = {
    val recorded  = new RecordedStubs(base)
    val types     = cpg.typeDecl.fullName.toSet
    val givenRefs = base.facts("callsGivenRefs").groupMapReduce(identity)(_ => 1)(_ + _)
    val arguments = wanted.valuesIterator.map { call =>
      callAt(call).argumentOut.size + (if (isRecovered(call)) 0 else givenRefs.getOrElse(base.seqAt(call), 0))
    }.toArray
    val fullNames = wanted.keysIterator.map(names(_)).toArray
    val parents   = fullNames.map(CallLinks.typeOf(_).filter(types))
    val reused    = fullNames.indices.map { i =>
      recorded.find(fullNames(i), arguments(i) + 1, parents(i).isEmpty)
    }
    Nodes.change(cpg) { diff =>
      fullNames.indices.filter(reused(_).isEmpty).foreach { i =>
        MethodStubCreator.createMethodStub(
          CallLinks.shortName(fullNames(i)), fullNames(i), "", DispatchTypes.DYNAMIC_DISPATCH, arguments(i), diff, isExternal = true,
          if (parents(i).isEmpty) NodeTypes.NAMESPACE_BLOCK else NodeTypes.TYPE_DECL,
          parents(i).getOrElse(XTypeHintCallLinker.namespace)
        )
      }
    }
    replay.stageDone(Stage.CallStubs)
    val created = Iterator.from(replay.count(Stage.SecondRecovery, methodKind)).map(refs.of(methodKind, _))
    fullNames.indices.map { i =>
      CallStub(reused(i).getOrElse(created.next()), if (parents(i).isEmpty) recorded.namespace else None)
    }.toArray
  }

  /** `ObjectPropertyCallLinker`: calls on a property of an object literal get the METHOD_FULL_NAME of the function that
    * the same file last assigns to it.
    */
  private def linkObjectProperties(): Unit = {
    val found = calls.indices.flatMap { i =>
      Option(fullNames(i)).collect { case CallLinks.ObjectProperty(property) => (fileOf(calls(i)), s"$property.${nameOf(calls(i))}", i) }
    }
    found.groupBy(_._1).foreach { (file, uses) =>
      Closures.assignments(file).foreach { assignment =>
        (assignment.target, assignment.source) match {
          case (target: nodes.Call, function: nodes.MethodRef) if Iterator(target).isFieldAccess.nonEmpty =>
            uses.foreach { case (_, property, i) => if (target.code.endsWith(property)) fullNames(i) = function.referencedMethod.fullName }
          case _ => ()
        }
      }
    }
  }
  private def fileOf(call: Int): nodes.File =
    if (call < 0) callAt(call).file.head
    else {
      val kind = Nodes.kind(NodeTypes.FILE)
      cpg.graph.node(kind, base.firstOfFile(kind, base.fileOfNode(callKind, base.seqAt(call)))).asInstanceOf[nodes.File]
    }

  private def nameOf(call: Int): String = if (call < 0) callAt(call).name else base.string(call, "name").getOrElse("")

  private def linkByName(applies: Int => Boolean): Unit = {
    val byName = mutable.HashMap.empty[String, mutable.ArrayBuffer[(Int, String)]]
    def add(name: String, method: Int, fullName: String) = byName.getOrElseUpdate(name, mutable.ArrayBuffer.empty) += ((method, fullName))
    cpg.method.filter(m => m.fullName != Hidden.Name && m.seq() < replay.count(Stage.SecondRecovery, methodKind)).foreach(m => add(m.name, refs.of(m), m.fullName))
    stubs.foreach(s => add(stubName(s.method, "name"), s.method, stubName(s.method, "fullName")))
    val links = mutable.HashMap.empty[String, (Array[Int], String)]
    val none  = (Array.emptyIntArray, CallLinks.Unknown)
    calls.indices.filter(applies).foreach { i =>
      val name = nameOf(calls(i))
      val (methods, fullName) = links.getOrElseUpdate(name, byName.get(name).fold(none) { found =>
        (found.iterator.map(_._1).toArray, if (found.size == 1) found.head._2 else CallLinks.Unknown)
      })
      targets(i) = methods
      fullNames(i) = fullName
    }
  }
  private def stubName(method: Int, property: String): String =
    if (method >= 0) base.string(method, property).getOrElse("")
    else { val m = refs.node(method).asInstanceOf[nodes.Method]; if (property == "name") m.name else m.fullName }
}

/** @param namespace the block to put the stub below, unless a type of the repository claims it */
final case class CallStub(method: Int, namespace: Option[Int])

object CallLinks {
  /** The pattern of `ObjectPropertyCallLinker`. */
  private[incremental] val ObjectProperty = s"^(?:\\{.*\\}|.*<returnValue>):<member>\\((.*)\\):.*$$".r

  val Unknown = "<unknownFullName>"

  /** Naming of `XTypeHintCallLinker.createMethodStub`. */
  def shortName(fullName: String): String = {
    val at = fullName.lastIndexOf(':')
    if (at >= 0 && fullName.length > at + 1) fullName.substring(at + 1) else fullName
  }
  def typeOf(fullName: String): Option[String] = {
    val at = fullName.lastIndexOf(shortName(fullName))
    Option.when(!fullName.isBlank && !fullName.startsWith("<operator") && at > 0)(fullName.substring(0, at - 1))
  }
}

/** Dictionary of the default-branch build, extended by names of the replayed files. */
final class NameIds(facts: Facts) {
  private val known = facts.strings.length
  private val more  = mutable.LinkedHashMap.empty[String, Int]
  private val extra = mutable.ArrayBuffer.empty[String]
  def id(name: String): Int = {
    val i = facts.indexOf(name)
    if (i >= 0) i else more.getOrElseUpdate(name, { extra += name; known + extra.size - 1 })
  }
  def apply(id: Int): String = if (id < known) facts.strings(id) else extra(id - known)
}

/** The stubs call linking made on the default branch. */
final class RecordedStubs(base: Base) {
  private val methodKind = Nodes.kind(NodeTypes.METHOD)
  private val first      = base.count(Stage.SecondRecovery, methodKind)
  private val parameters = {
    val counts = new Array[Int](base.count(Stage.CallStubs, methodKind) - first)
    val kind   = Nodes.kind(NodeTypes.METHOD_PARAMETER_IN)
    (base.count(Stage.SecondRecovery, kind) until base.count(Stage.CallStubs, kind)).foreach { seq =>
      counts(base.seqAt(base.graph.owners(base.ordinal(kind, seq))) - first) += 1
    }
    counts
  }
  private val byName = parameters.indices.map(i => base.string(base.ordinal(methodKind, first + i), "fullName").getOrElse("") -> i).toMap

  /** `linkSpeculativeNamespaceNodes` creates it in every build. */
  val namespace: Option[Int] = {
    val kind = Nodes.kind(NodeTypes.NAMESPACE_BLOCK)
    Option.when(base.count(Stage.CallStubs, kind) > base.count(Stage.SecondRecovery, kind))(base.ordinal(kind, base.count(Stage.CallStubs, kind) - 1))
  }

  def find(fullName: String, parameterCount: Int, inNamespace: Boolean): Option[Int] =
    byName.get(fullName).filter { i =>
      val method  = base.ordinal(methodKind, first + i)
      val parents = base.graph.csr("astIn").offsets
      parameters(i) == parameterCount && inNamespace == (parents(method + 1) > parents(method))
    }.map(i => base.ordinal(methodKind, first + i))
}
