package codicta.incremental

import codicta.{Absent, Block, Column, ColumnExport, Csr, Graph, Ints}
import io.shiftleft.codepropertygraph.generated.{EdgeTypes, NodeTypes, nodes}
import io.shiftleft.codepropertygraph.generated.nodes.{AstNode, StoredNode}
import io.shiftleft.semanticcpg.language.*

import scala.collection.mutable

/** Composes the graph file of the new revision from the default branch's columns and the replayed nodes, so that it
  * equals the export of a whole build: same nodes in the same order, hence same ids.
  *
  * @param headFiles
  *   files of the new revision in build order
  * @param reread
  *   kept files whose type recovery ran again
  */
final class Splice(replay: Replay, base: Base, headFiles: Array[String], replaced: Set[Int], reread: Set[Int], closuresRenamed: Boolean) {
  private val cpg        = replay.cpg
  private val refs       = new References(replay, base)
  private val methodKind = Nodes.kind(NodeTypes.METHOD)
  private val namespaceKind = Nodes.kind(NodeTypes.NAMESPACE)
  private val importKind = Nodes.kind(NodeTypes.IMPORT)
  private val methodRefKind = Nodes.kind(NodeTypes.METHOD_REF)
  private val callKind   = Nodes.kind(NodeTypes.CALL)
  private val rankOf     = headFiles.iterator.zipWithIndex.toMap

  private val newFiles: Map[String, nodes.File] = replay.added(NodeTypes.FILE).collect { case f: nodes.File if rankOf.contains(f.name) => f.name -> f }.toMap

  private var blocksInOrder: Array[Int] = Array.empty

  def run(): Graph = {
    val runsOfNew = astRuns()
    val calls     = astOrder(callKind, runsOfNew)
    val links     = new CallLinks(replay, base, refs, calls, call => reread.nonEmpty && reread(base.fileOfNode(callKind, base.seqAt(call))))
    links.run()
    val stubOrder = orderOfStubs(calls, links)
    blocksInOrder = astOrder(Nodes.kind(NodeTypes.NAMESPACE_BLOCK), runsOfNew)
    val layout    = new Layout(replay, base, refs)
    Parallel.map(refs.kinds)(kind => Layout.Order(kind, astOrder(kind, runsOfNew) ++ tailOrder(kind, stubOrder))).foreach(o => layout.append(o.kind, o.refs))
    replay.redirected.foreach((old, now) => layout.redirect(refs.of(old), refs.of(now)))
    new Output(layout, calls, links).graph()
  }

  /** Per new file and kind, the sequence numbers AST creation gave its nodes. */
  private def astRuns(): Map[String, Array[Int]] = {
    val next  = Array.tabulate(Nodes.Kinds)(replay.originalCount)
    // AST creation handles files in this order.
    headFiles.iterator.flatMap(newFiles.get).map { file =>
      val start = next.clone()
      Nodes.foreachInAst(file)(n => if (replay.isNew(n) && n.seq() < replay.count(Stage.Ast, n.nodeKind)) next(n.nodeKind) += 1)
      file.name -> (start ++ next)
    }.toMap
  }

  private def astOrder(kind: Int, runsOfNew: Map[String, Array[Int]]): Array[Int] = {
    val order = mutable.ArrayBuilder.make[Int]
    headFiles.foreach { file =>
      runsOfNew.get(file) match {
        case Some(run) => (run(kind) until run(Nodes.Kinds + kind)).foreach(order += refs.of(kind, _))
        case None      =>
          if (base.block(kind).isDefined) {
            val i = base.fileOf(file)
            (base.firstOfFile(kind, i) until base.firstOfFile(kind, i + 1)).foreach(order += base.ordinal(kind, _))
          }
      }
    }
    order.result()
  }

  /** Stubs in creation order: `MethodStubCreator` goes by first static call, then call linking adds its own. */
  private def orderOfStubs(calls: Array[Int], links: CallLinks): Map[Int, Int] = {
    val order    = mutable.LinkedHashMap.empty[Int, Int]
    val first    = base.count(Stage.Imports, methodKind)
    val until    = base.count(Stage.Stubs, methodKind)
    val redirect = replay.redirected.iterator.map((old, now) => refs.of(old) -> refs.of(now)).toMap
    val callOut  = base.graph.csr("callOut")
    def see(method: Int): Unit = { val m = redirect.getOrElse(method, method); if (!order.contains(m)) order(m) = order.size }
    calls.indices.filter(links.targets(_) == null).foreach { i =>
      val call = calls(i)
      if (call >= 0) {
        var at = callOut.offsets(call)
        while (at < callOut.offsets(call + 1)) {
          val method = callOut.targets(at)
          val seq    = base.seqAt(method)
          if (seq >= first && seq < until) see(method)
          at += 1
        }
      } else refs.node(call)._callOut.foreach { m =>
        val isStub = if (replay.isNew(m)) m.seq() >= replay.count(Stage.Imports, methodKind) else m.seq() >= first
        if (isStub) see(refs.of(m))
      }
    }
    links.stubs.foreach(s => order(s.method) = order.size)
    order.toMap
  }

  /** Nodes created after the ASTs: stage by stage, within a stage by the file or stub they belong to. */
  private def tailOrder(kind: Int, stubOrder: Map[Int, Int]): Array[Int] = {
    val order = mutable.ArrayBuilder.make[Int]
    Stage.values.toSeq.sliding(2).foreach { case Seq(previous, stage) =>
      val kept  = if (base.block(kind).isDefined) (base.count(previous, kind) until base.count(stage, kind)).iterator.map(base.ordinal(kind, _)) else Iterator.empty
      val added = (replay.count(previous, kind) until replay.count(stage, kind)).iterator.map(refs.of(kind, _))
      if (kind == namespaceKind) order ++= namespaceOrder(kept ++ added)
      else if (stage == Stage.Inheritance) {
        // These TYPE_DECL stubs all look the same in the file, and the replay made them for the whole repository.
        val wanted = added.toArray
        val reused = kept.take(wanted.length).toArray
        order ++= reused ++= wanted.drop(reused.length)
      } else {
        // Recovery itself only makes METHOD_REFs; other nodes are the lookup helpers of `Relink`.
        val recoveredRefs = stage == Stage.FirstRecovery || stage == Stage.SecondRecovery
        val grouped = (kept ++ added).flatMap(ref => group(ref, recoveredRefs, stubOrder).map(_ -> ref)).toArray
        order ++= grouped.sortBy(_._1).map(_._2)
      }
    }
    order.result()
  }

  /** `NamespaceCreator` makes one node per name, in the order in which a map of the names lists them. */
  private def namespaceOrder(namespaces: Iterator[Int]): Iterator[Int] = {
    val names = blocksInOrder.iterator.map(refs.node(_).asInstanceOf[nodes.NamespaceBlock]).groupBy(_.name).keysIterator.zipWithIndex.toMap
    namespaces.flatMap(ref => names.get(refs.node(ref).asInstanceOf[nodes.Namespace].name).map(_ -> ref)).toSeq.sortBy(_._1).iterator.map(_._2)
  }

  private val dropped = replay.droppedStubs.iterator.filter(_.isInstanceOf[AstNode]).map(refs.of(_)).toSet

  /** Rank of the file or stub a node belongs to; None if a whole build would not have the node. */
  private def group(ref: Int, recoveredRefs: Boolean, stubOrder: Map[Int, Int]): Option[Int] =
    if (dropped(ref) || recoveredRefs && refs.kind(ref) != methodRefKind) None
    else owner(ref) match {
      case None         => Some(0)
      case Some(method) =>
        fileRank(method) match {
          case Some(rank) => Option.when(ref < 0 || !recoveredRefs || !reread(base.fileOfNode(methodKind, base.seqAt(method))))(rank).filter(_ >= 0)
          case None       => stubOrder.get(method).map(headFiles.length + _)
        }
    }

  private def owner(ref: Int): Option[Int] =
    if (ref >= 0) Option(base.graph.owners(ref)).filter(_ >= 0)
    else Nodes.methodOf(refs.node(ref)).map(refs.of(_))

  /** Position of a method's file, -1 if the file was replaced; None for a stub. */
  private def fileRank(method: Int): Option[Int] =
    if (method < 0) {
      val m = refs.node(method).asInstanceOf[nodes.Method]
      Option.when(m.seq() < replay.count(Stage.Ast, methodKind))(rankOf(m.filename))
    } else {
      val seq = base.seqAt(method)
      Option.when(seq < base.count(Stage.Ast, methodKind)) {
        val file = base.fileOfNode(methodKind, seq)
        if (replaced(file)) -1 else rankOf(base.files(file))
      }
    }

  private final class Output(layout: Layout, calls: Array[Int], links: CallLinks) {
    private val strings = base.graph.strings
    private val total   = layout.total
    private val added: Array[Int] = layout.runs.iterator.flatMap(_.order.iterator.filter(_ < 0)).toArray

    private val ids: Array[Long] = {
      val all = new Array[Long](total)
      layout.runs.foreach(run => run.order.indices.foreach(i => all(run.start + i) = run.kind.toLong << 32 | i))
      all
    }

    def graph(): Graph = {
      val blocks = layout.runs.filter(_.order.nonEmpty).map(columns)
      val owners = new Array[Int](total)
      java.util.Arrays.fill(owners, -1)
      eachKept((position, ordinal) => owners(position) = positionOf(base.graph.owners(ordinal)))
      added.foreach(ref => owners(layout(ref)) = owner(ref).fold(-1)(layout(_)))
      new Graph(base.graph.overlays, blocks, ids, owners, edges(owners), strings)
    }

    private def positionOf(ordinal: Int): Int = if (ordinal < 0) -1 else layout(ordinal)

    private def eachKept(f: (Int, Int) => Unit): Unit = layout.runs.foreach { run =>
      var i = 0
      while (i < run.order.length) { if (run.order(i) >= 0) f(run.start + i, run.order(i)); i += 1 }
    }

    private def columns(run: Layout.Run): Block = {
      val block  = new Block(Nodes.label(run.kind), run.start)
      val fresh  = new Block(block.label, 0)
      run.order.foreach(ref => if (ref < 0) ColumnExport.putNode(fresh, refs.node(ref).asInstanceOf[AstNode], strings, capturedId))
      val source = base.block(run.kind)
      val keys   = source.iterator.flatMap(_.columns.iterator).map((key, c) => key -> c.kind) ++ fresh.columns.iterator.map((key, c) => key -> c.kind)
      block.count = run.order.length
      Parallel.map(keys.distinct.toArray) { (key, kind) =>
        val old    = source.flatMap(_.columns.get(key)).map(_.values)
        val now    = fresh.columns.get(key).map(_.values)
        val values = new Array[Int](run.order.length)
        var next   = 0
        var i      = 0
        while (i < values.length) {
          val ref = run.order(i)
          if (ref < 0) {
            values(i) = now.filter(_.size > next).fold(Absent)(_.data(next))
            next += 1
            i += 1
          } else {
            // Kept nodes come in long runs.
            var end = i + 1
            while (end < values.length && run.order(end) == ref + end - i) end += 1
            old match {
              case Some(column) => System.arraycopy(column.data, ref - source.get.start, values, i, end - i)
              case None         => java.util.Arrays.fill(values, i, end, Absent)
            }
            i = end
          }
        }
        key -> new Column(kind, new Ints(values, values.length))
      }.foreach(block.columns += _)
      block.label match {
        case NodeTypes.LOCAL      => retarget(run, block)
        case NodeTypes.CALL       => links.fullNames.indices.foreach(i => if (links.fullNames(i) != null) set(block, "methodFullName", i, links.fullNames(i)))
        case NodeTypes.METHOD if closuresRenamed => rename(run, block, "name", { case m: nodes.Method => m.name }); rename(run, block, "fullName", { case m: nodes.Method => m.fullName })
        case NodeTypes.METHOD_REF if closuresRenamed => rename(run, block, "methodFullName", { case r: nodes.MethodRef => r.methodFullName })
        case _                    => ()
      }
      block.columns.filterInPlace((_, column) => column.values.data.exists(_ != Absent))
      block
    }

    private def set(block: Block, column: String, at: Int, value: String): Unit =
      block.columns.getOrElseUpdate(column, new Column("str", new Ints(Array.fill(block.count)(Absent), block.count))).values.data(at) = strings.intern(value)

    /** `ConstClosurePass` names closures after variables; whether it does can depend on assignments in other files. */
    private def rename(run: Layout.Run, block: Block, column: String, name: PartialFunction[StoredNode, String]): Unit =
      run.order.indices.foreach { i =>
        val ref = run.order(i)
        if (ref >= 0 && base.seqAt(ref) < replay.originalCount(run.kind)) {
          val now = name(refs.node(ref))
          if (!base.string(ref, column).contains(now)) set(block, column, i, now)
        }
      }

    /** The node a captured variable stands for is stored as a node id. */
    private def retarget(run: Layout.Run, block: Block): Unit = {
      def each(column: String)(target: Int => Option[String]): Unit = {
        val targets = block.columns.getOrElseUpdate("closureBindingTarget", new Column("str", new Ints(Array.fill(block.count)(Absent), block.count))).values.data
        block.columns.get(column).foreach { source =>
          val known = new mutable.LongMap[Int]
          run.order.indices.filter(i => run.order(i) >= 0 && source.values.data(i) != Absent).foreach { i =>
            targets(i) = known.getOrElseUpdate(source.values.data(i), target(source.values.data(i)).fold(Absent)(strings.intern))
          }
        }
      }
      if (base.block(importKind).isDefined && hasImports) each("closureBindingTarget") { value =>
        val id       = strings(value).toLong
        val position = layout(base.ordinal((id >>> 32).toInt, id.toInt))
        Option.when(position >= 0)(ids(position).toString)
      }
      else each("closureBindingId")(value => capturedId(strings(value)).map(_.toString))
    }

    /** The export only names captured nodes if the graph has imports. */
    private lazy val hasImports = layout.runs.exists(run => run.kind == importKind && run.order.nonEmpty)
    private lazy val captures   = if (hasImports) ColumnExport.capturedTargets(cpg) else Map.empty[String, Option[Long]]
    private def capturedId(key: String): Option[Long] =
      captures.get(key).flatten.map(id => layout(refs.of((id >>> 32).toInt, id.toInt))).filter(_ >= 0).map(ids(_))

    private def edges(owners: Array[Int]): Map[String, Csr] = {
      val ast, call, cdg, ref, flow = new Edges
      added.foreach { r =>
        val node = refs.node(r)
        val from = layout(r)
        def out(edges: Edges, targets: Iterator[StoredNode]): Unit = targets.foreach(t => if (t.isInstanceOf[AstNode]) edges.add(from, layout(refs.of(t))))
        def in(edges: Edges, sources: Iterator[StoredNode]): Unit  = sources.foreach(s => if (s.isInstanceOf[AstNode] && !replay.isNew(s)) edges.add(layout(refs.of(s)), from))
        out(ast, node._astOut); in(ast, node._astIn)
        out(cdg, node._cdgOut); in(cdg, node._cdgIn)
        out(ref, node._refOut); in(ref, node._refIn)
      }
      replay.relinkedFieldAccesses.foreach(c => c._refOut.foreach(m => if (!replay.isNew(m)) ref.add(layout(refs.of(c)), layout(refs.of(m)))))
      links.stubs.foreach(s => if (s.method < 0) s.namespace.foreach(n => ast.add(layout(n), layout(s.method))))
      added.sortBy(layout(_)).foreach { r =>
        refs.node(r).outE(EdgeTypes.REACHING_DEF).foreach { e =>
          if (e.dst.isInstanceOf[AstNode]) flow.add(layout(r), layout(refs.of(e.dst)), if (e.property == null) Absent else strings.intern(e.property.toString))
        }
      }
      val linked   = new java.util.BitSet(total)
      val callsAt  = layout.runs.find(_.kind == callKind).fold(0)(_.start)
      calls.indices.foreach { i =>
        if (links.targets(i) != null) { linked.set(callsAt + i); links.targets(i).foreach(m => call.add(callsAt + i, layout(m))) }
        else if (calls(i) < 0) refs.node(calls(i))._callOut.foreach(m => call.add(callsAt + i, layout(refs.of(m))))
      }
      Parallel.map(Array[(String, () => Csr)](
        "astOut"   -> (() => rows("astOut", ast.csr(total, unique = true))),
        "astIn"    -> (() => rows("astIn", ast.reversed.csr(total, unique = true))),
        "callOut"  -> (() => rows("callOut", call.csr(total, unique = true), linked)),
        "cdgIn"    -> (() => rows("cdgIn", cdg.reversed.csr(total, unique = true))),
        "refBoth"  -> (() => rows("refBoth", ref.both.csr(total, unique = true))),
        "rdOut"    -> (() => rows("rdOut", flow.csr(total, unique = true))),
        "rdIn"     -> (() => rows("rdIn", flow.reversed.csr(total, unique = true))),
        "rdInVars" -> (() => rows("rdInVars", flow.reversed.csr(total, unique = false))),
        "owned"    -> (() => owned(owners))
      ))((name, csr) => name -> csr()).toMap
    }

    /** The default branch's rows with their targets moved, merged with the added edges. Rows in `discarded` keep only
      * added edges.
      */
    private def rows(name: String, more: Csr, discarded: java.util.BitSet = new java.util.BitSet): Csr = {
      val old       = base.graph.csr(name)
      val named     = old.variables != null
      val offsets   = new Array[Int](total + 1)
      val targets   = new Ints(new Array[Int](old.targets.length + more.targets.length))
      val variables = if (named) new Ints(new Array[Int](targets.data.length)) else null
      layout.runs.foreach { run =>
        var i = 0
        while (i < run.order.length) {
          val at    = run.start + i
          val start = targets.size
          val ref   = run.order(i)
          if (ref >= 0 && !discarded.get(at)) {
            var k = old.offsets(ref)
            while (k < old.offsets(ref + 1)) {
              val target = layout(old.targets(k))
              if (target >= 0) { targets.push(target); if (named) variables.push(old.variables(k)) }
              k += 1
            }
          }
          var k = more.offsets(at)
          while (k < more.offsets(at + 1)) { targets.push(more.targets(k)); if (named) variables.push(more.variables(k)); k += 1 }
          if (!named) unique(targets, start)
          offsets(at + 1) = targets.size
          i += 1
        }
      }
      new Csr(offsets, java.util.Arrays.copyOf(targets.data, targets.size), if (named) java.util.Arrays.copyOf(variables.data, variables.size) else null)
    }

    /** Sorts the last row and drops duplicates, unless it is in order already. */
    private def unique(targets: Ints, start: Int): Unit = {
      var k = start + 1
      while (k < targets.size && targets.data(k - 1) < targets.data(k)) k += 1
      if (k < targets.size) {
        java.util.Arrays.sort(targets.data, start, targets.size)
        var size = start + 1
        k = start + 1
        while (k < targets.size) {
          if (targets.data(k) != targets.data(size - 1)) { targets.data(size) = targets.data(k); size += 1 }
          k += 1
        }
        targets.size = size
      }
    }

    private def owned(owners: Array[Int]): Csr = {
      val from, to = new Ints(new Array[Int](total))
      var i        = 0
      while (i < total) { if (owners(i) >= 0) { from.push(owners(i)); to.push(i) }; i += 1 }
      Csr(total, from, to, unique = false)
    }
  }
}

/** Edges between positions; ends that are not in the file are left out. */
final class Edges {
  private val from, to, variables = new Ints
  def add(source: Int, target: Int, variable: Int = Absent): Unit =
    if (source >= 0 && target >= 0) { from.push(source); to.push(target); variables.push(variable) }
  def reversed: Edges = { val e = new Edges; e.copy(to, from, variables); e }
  def both: Edges     = { val e = new Edges; e.copy(from, to, variables); e.copy(to, from, variables); e }
  private def copy(a: Ints, b: Ints, v: Ints): Unit = (0 until a.size).foreach { i => from.push(a.data(i)); to.push(b.data(i)); variables.push(v.data(i)) }
  def csr(nodeCount: Int, unique: Boolean): Csr = Csr(nodeCount, from, to, unique, if (unique) null else variables)
}
