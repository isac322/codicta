package codicta

import io.joern.dataflowengineoss.layers.dataflows.OssDataFlow
import io.joern.x2cpg.layers.{CallGraph, ControlFlow}
import io.shiftleft.codepropertygraph.generated.{Cpg, EdgeTypes, nodes}
import io.shiftleft.codepropertygraph.generated.nodes.{AstNode, StoredNode}
import io.shiftleft.semanticcpg.language.*

import java.nio.{ByteBuffer, ByteOrder}
import java.nio.channels.FileChannel
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.{Files, Path, StandardCopyOption, StandardOpenOption}
import scala.collection.mutable

/** Marks a node without the property. */
val Absent: Int = Int.MinValue

/** Arrays grow up to the largest size the JVM allows; a graph beyond that fails before its file is written. */
object Capacity {
  val Max: Int = Int.MaxValue - 8
  def check(size: Long, what: String): Int =
    if (size <= Max) size.toInt
    else throw new IllegalStateException(s"graph is too large to export: $size $what exceed the limit of $Max")
  def grown(size: Int): Int = math.max(check(size.toLong + 1, "entries of one kind"), math.min(Max.toLong, math.max(16L, size * 2L)).toInt)
}

final class Ints(var data: Array[Int] = new Array[Int](16), var size: Int = 0) {
  def push(v: Int): Unit = {
    if (size == data.length) data = java.util.Arrays.copyOf(data, Capacity.grown(size))
    data(size) = v
    size += 1
  }
  def padTo(n: Int): Unit = while (size < n) push(Absent)
}

/** String dictionary: equal strings have equal indexes. `baseBlob` and `baseOffsets` seed it with an existing one, which
  * keeps its indexes.
  */
final class Strings(baseBlob: Array[Byte] = Array.emptyByteArray, baseOffsets: Array[Int] = Array(0)) {
  private val baseSize = baseOffsets.length - 1
  private val index    = new java.util.HashMap[String, Integer]
  private val blob     = new Blob
  private val ends     = new Ints

  private final class Blob extends java.io.ByteArrayOutputStream { def bytes: Array[Byte] = buf }

  /** Open addressing over the seeded entries; built once a string is first looked up. */
  private lazy val slots: Array[Int] = {
    val table = Array.fill(math.min(1L << 30, Integer.highestOneBit(math.max(baseSize, 1)).toLong << 2).toInt)(-1)
    if (baseSize >= table.length) throw new IllegalStateException(s"graph is too large to export: $baseSize strings")
    var i     = 0
    while (i < baseSize) {
      var slot = hash(baseBlob, baseOffsets(i), baseOffsets(i + 1)) & (table.length - 1)
      while (table(slot) >= 0) slot = (slot + 1) & (table.length - 1)
      table(slot) = i
      i += 1
    }
    table
  }

  private def hash(bytes: Array[Byte], from: Int, to: Int): Int = {
    var h = 1
    var i = from
    while (i < to) { h = 31 * h + bytes(i); i += 1 }
    h ^ (h >>> 16)
  }

  private def seeded(bytes: Array[Byte]): Int = {
    var slot = hash(bytes, 0, bytes.length) & (slots.length - 1)
    while (slots(slot) >= 0) {
      val i = slots(slot)
      if (java.util.Arrays.equals(baseBlob, baseOffsets(i), baseOffsets(i + 1), bytes, 0, bytes.length)) return i
      slot = (slot + 1) & (slots.length - 1)
    }
    -1
  }

  def size: Int = baseSize + ends.size

  /** Builds the lookup table, which may happen on another thread. */
  private[codicta] def prepare(): Unit = slots

  def intern(s: String): Int = {
    val known = index.get(s)
    if (known != null) known.intValue
    else {
      val bytes = s.getBytes(UTF_8)
      val base  = if (baseSize == 0) -1 else seeded(bytes)
      val i     = if (base >= 0) base else size
      if (base < 0) {
        Capacity.check(baseOffsets(baseSize).toLong + blob.size + bytes.length, "bytes of text")
        blob.writeBytes(bytes)
        ends.push(blob.size)
      }
      index.put(s, i)
      i
    }
  }

  def apply(i: Int): String =
    if (i < baseSize) new String(baseBlob, baseOffsets(i), baseOffsets(i + 1) - baseOffsets(i), UTF_8)
    else {
      val start = if (i == baseSize) 0 else ends.data(i - baseSize - 1)
      new String(blob.bytes, start, ends.data(i - baseSize) - start, UTF_8)
    }

  private[codicta] def write(out: Sections): ujson.Obj = {
    val seededBytes = baseOffsets(baseSize)
    val offsets     = out.doubles(size + 1, i => if (i <= baseSize) baseOffsets(i) else seededBytes.toLong + ends.data(i - baseSize - 1))
    ujson.Obj(
      "offsets" -> offsets,
      "blob"    -> out.bytes(ByteBuffer.wrap(baseBlob, 0, seededBytes), ByteBuffer.wrap(blob.bytes, 0, blob.size))
    )
  }
}

/** `kind` is `i32`, `str` (index into the dictionary) or `bool` (0 or 1). */
final class Column(val kind: String, val values: Ints = new Ints)

/** A run of nodes with one label; a column exists once a node of the run has the property. */
final class Block(val label: String, val start: Int) {
  var count   = 0
  val columns = mutable.LinkedHashMap.empty[String, Column]
  def put(key: String, kind: String, v: Int): Unit = {
    val values = columns.getOrElseUpdate(key, new Column(kind)).values
    values.padTo(count)
    values.push(v)
  }
}

/** Adjacency by node ordinal. `variables` names the variable of each target, or is null. */
final class Csr(val offsets: Array[Int], val targets: Array[Int], val variables: Array[Int])

object Csr {

  /** Rows keep edge order, or are ascending without duplicates when `unique`. */
  def apply(nodeCount: Int, from: Ints, to: Ints, unique: Boolean, variables: Ints = null): Csr = {
    val offsets = new Array[Int](nodeCount + 1)
    var i       = 0
    while (i < from.size) { offsets(from.data(i) + 1) += 1; i += 1 }
    i = 0
    while (i < nodeCount) { offsets(i + 1) += offsets(i); i += 1 }
    val next    = offsets.clone()
    val targets = new Array[Int](from.size)
    val names   = if (variables == null) null else new Array[Int](from.size)
    i = 0
    while (i < from.size) {
      val p = next(from.data(i))
      next(from.data(i)) = p + 1
      targets(p) = to.data(i)
      if (names != null) names(p) = variables.data(i)
      i += 1
    }
    if (!unique) new Csr(offsets, targets, names)
    else {
      var size  = 0
      var start = 0
      i = 0
      while (i < nodeCount) {
        val end = offsets(i + 1)
        if (end - start > 1) java.util.Arrays.sort(targets, start, end)
        var previous = -1
        var k        = start
        while (k < end) {
          if (targets(k) != previous) { previous = targets(k); targets(size) = previous; size += 1 }
          k += 1
        }
        offsets(i + 1) = size
        start = end
        i += 1
      }
      new Csr(offsets, java.util.Arrays.copyOf(targets, size), null)
    }
  }
}

/** Nodes in strictly ascending id order. `owners` holds the ordinal of the closest enclosing METHOD, or -1. */
final class Graph(
  val overlays: Seq[String],
  val blocks: Seq[Block],
  val ids: Array[Long],
  val owners: Array[Int],
  val csr: Map[String, Csr],
  val strings: Strings
)

/** Gives each section its place in the file at once; `write` fills them in parallel. */
private[codicta] final class Sections(channel: FileChannel, private var at: Long) {
  private val PieceSize = 1 << 22
  private val pieces    = mutable.ArrayBuffer.empty[(Long, ByteBuffer => Unit)]
  private val buffers   = ThreadLocal.withInitial(() => ByteBuffer.allocateDirect(PieceSize).order(ByteOrder.LITTLE_ENDIAN))

  private def section(length: Int)(place: => Unit): ujson.Obj = {
    at = (at + 7) / 8 * 8
    val start = at
    place
    ujson.Obj("at" -> start.toDouble, "n" -> length)
  }

  /** `fill` puts some of the elements, given by first and count, into a buffer. */
  private def place(length: Int, width: Int)(fill: (ByteBuffer, Int, Int) => Unit): Unit = {
    val step = PieceSize / width
    (0 until length by step).foreach(from => pieces += ((at + from.toLong * width, fill(_, from, math.min(length - from, step)))))
    at += length.toLong * width
  }

  def ints(data: Array[Int], n: Int): ujson.Obj = section(n) {
    place(n, 4) { (out, from, count) => out.asIntBuffer().put(data, from, count); out.position(count * 4) }
  }
  def doubles(n: Int, value: Int => Long): ujson.Obj = section(n) {
    place(n, 8) { (out, from, count) =>
      var i = from
      while (i < from + count) { out.putDouble(value(i).toDouble); i += 1 }
    }
  }
  def bytes(parts: ByteBuffer*): ujson.Obj = section(parts.map(_.remaining).sum) {
    parts.foreach(part => place(part.remaining, 1)((out, from, count) => out.put(part.slice(from, count))))
  }

  def write(): Unit = java.util.Arrays.stream(pieces.toArray).parallel().forEach { (position, fill) =>
    val buffer = buffers.get()
    buffer.clear()
    fill(buffer)
    buffer.flip()
    while (buffer.hasRemaining) channel.write(buffer, position + buffer.position())
  }
}

/** The CCPG1 columnar graph that `columns.ts` reads.
  *
  * Layout (little endian): magic "CCPG1\n", u64 header offset at byte 8, u64 header length at byte 16, 8-byte aligned
  * sections from byte 4096, JSON header last.
  */
object ColumnFile {
  private val Magic         = "CCPG1\n"
  private val SchemaVersion = 2
  private val SectionsAt    = 4096L

  /** Readers may have `out` mapped, so it is replaced by an atomic rename and never written in place. */
  def write(out: Path, graph: Graph): Unit = {
    val partial = out.resolveSibling(s"${out.getFileName}.partial")
    val channel = FileChannel.open(
      partial,
      StandardOpenOption.CREATE,
      StandardOpenOption.TRUNCATE_EXISTING,
      StandardOpenOption.WRITE
    )
    try
      try writeTo(channel, graph)
      finally channel.close()
    catch { case e: Throwable => Files.deleteIfExists(partial); throw e }
    Files.move(partial, out, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
  }

  private def writeTo(channel: FileChannel, graph: Graph): Unit = {
    val n        = graph.ids.length
    val sections = new Sections(channel, SectionsAt)
    val blocks = graph.blocks.map { block =>
      val columns = block.columns.map { case (key, column) =>
        column.values.padTo(block.count)
        key -> (ujson.Obj("type" -> column.kind, "data" -> sections.ints(column.values.data, block.count)): ujson.Value)
      }
      ujson.Obj("label" -> block.label, "start" -> block.start, "count" -> block.count, "columns" -> ujson.Obj.from(columns))
    }
    val csr = graph.csr.toSeq.sortBy(_._1).map { case (name, rows) =>
      val section = ujson.Obj(
        "offsets" -> sections.ints(rows.offsets, n + 1),
        "targets" -> sections.ints(rows.targets, rows.targets.length)
      )
      if (rows.variables != null) section("variables") = sections.ints(rows.variables, rows.targets.length)
      name -> (section: ujson.Value)
    }
    val header = ujson.Obj(
      "schemaVersion" -> SchemaVersion,
      "overlays"      -> ujson.Arr.from(graph.overlays.map(ujson.Str(_))),
      "overlayNames" -> ujson.Obj(
        "dataFlow"    -> OssDataFlow.overlayName,
        "controlFlow" -> ControlFlow.overlayName,
        "callGraph"   -> CallGraph.overlayName
      ),
      "nodeCount" -> n,
      "blocks"    -> ujson.Arr.from(blocks),
      "ids"       -> sections.doubles(n, graph.ids(_)),
      "owner"     -> sections.ints(graph.owners, n),
      "csr"       -> ujson.Obj.from(csr),
      "strings"   -> graph.strings.write(sections)
    ).render().getBytes(UTF_8)
    val headerAt = sections.bytes(ByteBuffer.wrap(header))("at").num.toLong
    sections.write()
    val prefix   = ByteBuffer.allocate(24).order(ByteOrder.LITTLE_ENDIAN)
    prefix.put(Magic.getBytes(UTF_8)).position(8).putLong(headerAt).putLong(header.length.toLong).flip()
    while (prefix.hasRemaining) channel.write(prefix, prefix.position().toLong)
  }

  /** Copies a complete graph file into arrays the caller may change. */
  def read(file: Path): Graph = {
    val channel = FileChannel.open(file, StandardOpenOption.READ)
    try {
      val buffer = ByteBuffer.allocateDirect(1 << 22).order(ByteOrder.LITTLE_ENDIAN)
      // Element counts fit an array; byte counts may not, so sections are read in pieces.
      def load(at: Long, n: Long, width: Int)(take: (Int, Int) => Unit): Unit = {
        if (at < 0 || n < 0 || n > Capacity.Max || at + n * width > channel.size)
          throw new java.io.IOException(s"invalid columnar graph: $file")
        var done = 0
        while (done < n) {
          val k     = math.min(n - done, buffer.capacity / width).toInt
          val start = at + done.toLong * width
          buffer.clear().limit(k * width)
          while (buffer.hasRemaining)
            if (channel.read(buffer, start + buffer.position()) < 0) throw new java.io.EOFException(s"truncated columnar graph: $file")
          buffer.flip()
          take(done, k)
          done += k
        }
      }
      def bytesAt(at: Long, n: Long): Array[Byte] = {
        lazy val data = new Array[Byte](n.toInt)
        load(at, n, 1)((from, k) => buffer.get(data, from, k))
        data
      }
      def at(s: ujson.Value): Long  = s("at").num.toLong
      def len(s: ujson.Value): Long = s("n").num.toLong
      def ints(s: ujson.Value): Array[Int] = {
        lazy val data = new Array[Int](len(s).toInt)
        load(at(s), len(s), 4)((from, k) => buffer.asIntBuffer().get(data, from, k))
        data
      }
      def longs(s: ujson.Value): Array[Long] = {
        lazy val data = new Array[Long](len(s).toInt)
        load(at(s), len(s), 8) { (from, k) => var i = 0; while (i < k) { data(from + i) = buffer.getDouble(i * 8).toLong; i += 1 } }
        data
      }
      val prefix = ByteBuffer.wrap(bytesAt(0, 24)).order(ByteOrder.LITTLE_ENDIAN)
      if (new String(prefix.array, 0, Magic.length, UTF_8) != Magic)
        throw new java.io.IOException(s"not a columnar graph: $file")
      val header = ujson.read(bytesAt(prefix.getLong(8), prefix.getLong(16)))
      if (header("schemaVersion").num != SchemaVersion)
        throw new java.io.IOException(s"unsupported columnar graph version: $file")
      val blocks = header("blocks").arr.toSeq.map { b =>
        val block = new Block(b("label").str, b("start").num.toInt)
        block.count = b("count").num.toInt
        b("columns").obj.foreach { case (key, c) =>
          val data = ints(c("data"))
          block.columns(key) = new Column(c("type").str, new Ints(data, data.length))
        }
        block
      }
      val csr = header("csr").obj.map { case (name, c) =>
        name -> new Csr(ints(c("offsets")), ints(c("targets")), c.obj.get("variables").map(ints).orNull)
      }.toMap
      new Graph(
        header("overlays").arr.map(_.str).toSeq,
        blocks,
        longs(header("ids")),
        ints(header("owner")),
        csr,
        new Strings(
          bytesAt(at(header("strings")("blob")), len(header("strings")("blob"))),
          longs(header("strings")("offsets")).map(_.toInt)
        )
      )
    } finally channel.close()
  }
}

/** Selects what a graph file contains: every AST node, its properties and closest enclosing METHOD, and the AST, CALL,
  * CDG, REF and REACHING_DEF edges between AST nodes.
  */
object ColumnExport {

  /** jssrc: `closureBindingId` to the node its CLOSURE_BINDING captures, None when bindings disagree. CLOSURE_BINDING is
    * not an AST node, so captured LOCALs carry this target for import lookup to tell shadowed names apart.
    */
  def capturedTargets(cpg: Cpg): collection.Map[String, Option[Long]] = {
    val captured = mutable.HashMap.empty[String, Option[Long]]
    if (cpg.metaData.language.l.contains("JSSRC") && cpg.imports.nonEmpty)
      cpg.methodRef.foreach(_._captureOut.foreach {
        case binding: nodes.ClosureBinding =>
          binding.closureBindingId.foreach { key =>
            val refs   = binding._refOut.iterator
            val target = if (refs.hasNext) Some(refs.next().id()) else None
            val unique = if (refs.hasNext) None else target
            captured.updateWith(key) {
              case None           => Some(unique)
              case Some(previous) => Some(if (previous == unique) unique else None)
            }
          }
        case _ => ()
      })
    captured
  }

  /** Appends one node to `block`. `captured` maps a `closureBindingId` to the id its target has in the file. */
  def putNode(block: Block, node: AstNode, strings: Strings, captured: String => Option[Long]): Unit = {
    def str(key: String, v: String): Unit         = if (v != null) block.put(key, "str", strings.intern(v))
    def int(key: String, v: Int): Unit            = block.put(key, "i32", v)
    def optInt(key: String, v: Option[Int]): Unit = v.foreach(int(key, _))
    def bool(key: String, v: Boolean): Unit       = block.put(key, "bool", if (v) 1 else 0)
    str("code", node.code)
    int("order", node.order)
    optInt("lineNumber", node.lineNumber)
    optInt("columnNumber", node.columnNumber)
    optInt("offset", node.offset)
    optInt("offsetEnd", node.offsetEnd)
    node match {
      case e: nodes.Expression => e.argumentName.foreach(str("argumentName", _))
      case _                   => ()
    }
    node match {
      case m: nodes.Method =>
        str("name", m.name)
        str("fullName", m.fullName)
        str("filename", m.filename)
        bool("isExternal", m.isExternal)
        optInt("lineNumberEnd", m.lineNumberEnd)
        optInt("columnNumberEnd", m.columnNumberEnd)
      case c: nodes.Call =>
        str("name", c.name)
        str("methodFullName", c.methodFullName)
        str("dispatchType", c.dispatchType)
        int("argumentIndex", c.argumentIndex)
      case i: nodes.Import =>
        i.importedEntity.foreach(str("importedEntity", _))
        i.importedAs.foreach(str("importedAs", _))
        i.isExplicit.foreach(bool("isExplicit", _))
        i.isWildcard.foreach(bool("isWildcard", _))
      case c: nodes.ControlStructure => str("controlStructureType", c.controlStructureType)
      case i: nodes.Identifier =>
        str("name", i.name)
        int("argumentIndex", i.argumentIndex)
      case l: nodes.Literal => int("argumentIndex", l.argumentIndex)
      case b: nodes.Block   => int("argumentIndex", b.argumentIndex)
      case l: nodes.Local =>
        str("name", l.name)
        l.closureBindingId.foreach { key =>
          str("closureBindingId", key)
          captured(key).foreach(id => str("closureBindingTarget", id.toString))
        }
      case p: nodes.MethodParameterIn =>
        str("name", p.name)
        int("index", p.index)
      case r: nodes.MethodRef =>
        str("methodFullName", r.methodFullName)
        int("argumentIndex", r.argumentIndex)
      case j: nodes.JumpTarget      => str("name", j.name)
      case f: nodes.FieldIdentifier => str("name", f.canonicalName)
      case _                        => ()
    }
    block.count += 1
  }

  /** Graph node id (kind << 32 | sequence number) to position in `selected`, or -1. */
  private final class Ordinals(selected: Array[AstNode]) {
    private def kind(id: Long): Int = (id >>> 32).toInt
    private def seq(id: Long): Int  = (id & 0xffffffffL).toInt
    private val byKind: Array[Array[Int]] = {
      val size = mutable.HashMap.empty[Int, Int]
      selected.foreach(n => size(kind(n.id())) = math.max(seq(n.id()) + 1, size.getOrElse(kind(n.id()), 0)))
      val table = Array.tabulate(size.keys.maxOption.fold(0)(_ + 1))(k => Array.fill(size.getOrElse(k, 0))(-1))
      var i     = 0
      while (i < selected.length) { val id = selected(i).id(); table(kind(id))(seq(id)) = i; i += 1 }
      table
    }
    def apply(id: Long): Int = {
      val k = kind(id)
      if (k >= byKind.length || seq(id) >= byKind(k).length) -1 else byKind(k)(seq(id))
    }
  }

  private def ownersOf(cpg: Cpg, ordinals: Ordinals, nodeCount: Int): Array[Int] = {
    val owners = Array.fill(nodeCount)(-1)
    val stack  = mutable.Stack.empty[StoredNode]
    cpg.method.foreach { m =>
      val owner = ordinals(m.id())
      stack.push(m)
      while (stack.nonEmpty) {
        val n = stack.pop()
        val o = ordinals(n.id())
        if (o >= 0 && owners(o) != owner) {
          owners(o) = owner
          n._astOut.foreach { case _: nodes.Method => (); case child => stack.push(child) }
        }
      }
    }
    owners
  }

  def whole(cpg: Cpg): Graph = {
    val selected = cpg.graph.allNodes.collect { case a: AstNode => a }.toArray
    java.util.Arrays.sort(selected, (a: AstNode, b: AstNode) => java.lang.Long.compare(a.id(), b.id()))
    val n        = selected.length
    val ordinals = new Ordinals(selected)
    val owners   = ownersOf(cpg, ordinals, n)
    val strings  = new Strings
    val targets  = capturedTargets(cpg)
    def captured(key: String): Option[Long] = targets.get(key).flatten.filter(ordinals(_) >= 0)

    val blocks                                       = mutable.ArrayBuffer.empty[Block]
    val astFrom, astTo, callFrom, callTo             = new Ints
    val cdgFrom, cdgTo, refFrom, refTo               = new Ints
    val defFrom, defTo, variables, ownFrom, ownTo    = new Ints
    var i                                            = 0
    while (i < n) {
      val node = selected(i)
      if (blocks.isEmpty || blocks.last.label != node.label()) blocks += new Block(node.label(), i)
      putNode(blocks.last, node, strings, captured)
      def add(from: Ints, to: Ints, edges: Iterator[StoredNode]): Unit = edges.foreach { target =>
        val o = ordinals(target.id())
        if (o >= 0) { from.push(i); to.push(o) }
      }
      add(astFrom, astTo, node._astOut)
      add(callFrom, callTo, node._callOut)
      add(cdgFrom, cdgTo, node._cdgOut)
      node._refOut.foreach { target =>
        val o = ordinals(target.id())
        if (o >= 0) { refFrom.push(i); refTo.push(o); refFrom.push(o); refTo.push(i) }
      }
      node.outE(EdgeTypes.REACHING_DEF).foreach { e =>
        val o = ordinals(e.dst.id())
        if (o >= 0) {
          defFrom.push(i)
          defTo.push(o)
          variables.push(if (e.property == null) Absent else strings.intern(e.property.toString))
        }
      }
      if (owners(i) >= 0) { ownFrom.push(owners(i)); ownTo.push(i) }
      i += 1
    }
    val csr = Map(
      "astOut"   -> Csr(n, astFrom, astTo, true),
      "astIn"    -> Csr(n, astTo, astFrom, true),
      "callOut"  -> Csr(n, callFrom, callTo, true),
      "cdgIn"    -> Csr(n, cdgTo, cdgFrom, true),
      "refBoth"  -> Csr(n, refFrom, refTo, true),
      "rdOut"    -> Csr(n, defFrom, defTo, true),
      "rdIn"     -> Csr(n, defTo, defFrom, true),
      "rdInVars" -> Csr(n, defTo, defFrom, false, variables),
      "owned"    -> Csr(n, ownFrom, ownTo, true)
    )
    new Graph(cpg.metaData.headOption.toSeq.flatMap(_.overlays), blocks.toSeq, selected.map(_.id()), owners, csr, strings)
  }
}
