// export.sc — fixed CPG exporter used by JoernAnalyzerProvider (codicta).
//
// Usage (invoked by the provider, never by rule specs):
//   joern --script export.sc --param cpgFile=/scratch/cpg.bin --param out=/scratch/export.ndjson
//
// Loads the CPG produced by `joern-parse`, applies the OSS dataflow overlay
// only when it is not already present, and writes schemaVersion 1 as NDJSON —
// one bounded record per line, never a single document (a whole-CPG JSON
// string exceeds the JVM array limit on large repositories):
//   {"record":"header","schemaVersion":1,"overlays":[...],"overlayNames":{...}}
//   {"record":"node","node":{...}} — every AST node of the CPG (METHOD
//     included) with its actual properties and `methodId` = closest enclosing
//     METHOD reached through raw AST edges (null outside any method AST),
//   {"record":"edge","kind":<label>,"edge":[src,dst(,variable)]} — the actual
//     AST / CALL / CDG / REF / REACHING_DEF edges whose two endpoints are
//     exported; edges touching non-exported nodes are counted in the footer's
//     `droppedEdges`, never silently lost,
//   {"record":"footer","counts":{...},"droppedEdges":{...}} — record counts the
//     reader checks so a truncated stream is never accepted.
// No name-based inference: every relation is a generated CPG edge.

import io.shiftleft.codepropertygraph.generated.nodes
import io.shiftleft.codepropertygraph.generated.nodes.{AstNode, StoredNode}
import io.shiftleft.codepropertygraph.cpgloading.CpgLoader
import io.shiftleft.semanticcpg.language.*
import io.shiftleft.semanticcpg.layers.LayerCreatorContext
import io.joern.dataflowengineoss.layers.dataflows.OssDataFlow
import io.joern.x2cpg.layers.{CallGraph, ControlFlow}

import java.nio.file.{Files, Paths}
import java.nio.charset.StandardCharsets

def optNum(o: Option[Any]): ujson.Value =
  o match {
    case Some(n: java.lang.Number) => ujson.Num(n.longValue().toDouble)
    case _                         => ujson.Null
  }

def str(s: String): ujson.Value = if (s == null) ujson.Null else ujson.Str(s)

// AST of `m` excluding nested METHOD subtrees (those own their own nodes).
def ownAst(m: nodes.Method): List[StoredNode] = {
  val seen  = scala.collection.mutable.LinkedHashMap.empty[Long, StoredNode]
  val stack = scala.collection.mutable.Stack[StoredNode](m)
  while (stack.nonEmpty) {
    val n = stack.pop()
    if (!seen.contains(n.id())) {
      seen(n.id()) = n
      n._astOut.foreach {
        case _: nodes.Method => ()
        case c               => stack.push(c)
      }
    }
  }
  seen.values.toList
}

def nodeJson(a: AstNode, methodId: Option[String], captured: scala.collection.Map[String, Option[Long]]): ujson.Obj = {
  val o = ujson.Obj(
    "id"           -> ujson.Str(a.id().toString),
    "label"        -> ujson.Str(a.label()),
    "methodId"     -> methodId.map(ujson.Str(_): ujson.Value).getOrElse(ujson.Null),
    "code"         -> str(a.code),
    "order"        -> ujson.Num(a.order.toDouble),
    "lineNumber"   -> optNum(a.lineNumber),
    "columnNumber" -> optNum(a.columnNumber),
    "offset"       -> optNum(a.offset),
    "offsetEnd"    -> optNum(a.offsetEnd),
  )
  a match {
    case e: nodes.Expression =>
      e.argumentName.foreach(n => o("argumentName") = ujson.Str(n))
    case _ => ()
  }
  a match {
    case m: nodes.Method =>
      o("name") = str(m.name)
      o("fullName") = str(m.fullName)
      o("filename") = str(m.filename)
      o("isExternal") = ujson.Bool(m.isExternal)
      o("lineNumberEnd") = optNum(m.lineNumberEnd)
      o("columnNumberEnd") = optNum(m.columnNumberEnd)
    case c: nodes.Call =>
      o("name") = str(c.name)
      o("methodFullName") = str(c.methodFullName)
      o("dispatchType") = str(c.dispatchType)
      o("argumentIndex") = ujson.Num(c.argumentIndex.toDouble)
    case i: nodes.Import =>
      i.importedEntity.foreach(v => o("importedEntity") = ujson.Str(v))
      i.importedAs.foreach(v => o("importedAs") = ujson.Str(v))
      i.isExplicit.foreach(v => o("isExplicit") = ujson.Bool(v))
      i.isWildcard.foreach(v => o("isWildcard") = ujson.Bool(v))
    case cs: nodes.ControlStructure =>
      o("controlStructureType") = str(cs.controlStructureType)
    case i: nodes.Identifier =>
      o("name") = str(i.name)
      o("argumentIndex") = ujson.Num(i.argumentIndex.toDouble)
    case lit: nodes.Literal =>
      o("argumentIndex") = ujson.Num(lit.argumentIndex.toDouble)
    case b: nodes.Block =>
      o("argumentIndex") = ujson.Num(b.argumentIndex.toDouble)
    case l: nodes.Local =>
      o("name") = str(l.name)
      // jssrc: a LOCAL standing for a variable captured from an enclosing method.
      l.closureBindingId.foreach(b => o("closureBindingId") = ujson.Str(b))
      l.closureBindingId.flatMap(captured.get).flatten.foreach(id => o("closureBindingTarget") = ujson.Str(id.toString))
    case p: nodes.MethodParameterIn =>
      o("name") = str(p.name)
      o("index") = ujson.Num(p.index.toDouble)
    case r: nodes.MethodRef =>
      o("methodFullName") = str(r.methodFullName)
      o("argumentIndex") = ujson.Num(r.argumentIndex.toDouble)
    case j: nodes.JumpTarget =>
      o("name") = str(j.name)
    case f: nodes.FieldIdentifier =>
      o("name") = str(f.canonicalName)
    case _ => ()
  }
  o
}

def exportCpg(g: io.shiftleft.codepropertygraph.generated.Cpg, out: java.io.Writer): Unit = {
  def line(record: ujson.Value): Unit = {
    out.write(record.render())
    out.write('\n')
  }

  def overlays(): List[String] = g.metaData.toList.headOption.map(_.overlays.toList).getOrElse(Nil)
  if (!overlays().contains(OssDataFlow.overlayName)) {
    new OssDataFlow(OssDataFlow.defaultOpts).run(new LayerCreatorContext(g, None))
  }

  line(ujson.Obj(
    "record"        -> ujson.Str("header"),
    "schemaVersion" -> ujson.Num(1),
    "overlays"      -> ujson.Arr(overlays().map(ujson.Str(_))*),
    "overlayNames" -> ujson.Obj(
      "dataFlow"    -> ujson.Str(OssDataFlow.overlayName),
      "controlFlow" -> ujson.Str(ControlFlow.overlayName),
      "callGraph"   -> ujson.Str(CallGraph.overlayName),
    ),
  ))

  // Closest enclosing METHOD per node, via raw AST edges only.
  val owner = scala.collection.mutable.HashMap.empty[Long, String]
  g.method.foreach { m =>
    val mid = m.id().toString
    ownAst(m).foreach(n => owner(n.id()) = mid)
  }

  // CLOSURE_BINDING is not an AST node. Preserve its original REF target
  // on captured JSSRC locals so import lookup can distinguish shadowed names.
  val captured = scala.collection.mutable.HashMap.empty[String, Option[Long]]
  if (g.metaData.language.l.contains("JSSRC") && g.imports.headOption.isDefined) {
    g.methodRef.foreach { ref =>
      ref._captureOut.foreach {
        case binding: nodes.ClosureBinding =>
          binding.closureBindingId.foreach { key =>
            val refs = binding._refOut.iterator
            val target = if (refs.hasNext) Some(refs.next().id()) else None
            val unique = if (refs.hasNext) None else target
            captured.updateWith(key) {
              case None => Some(unique)
              case Some(previous) => Some(if (previous == unique) unique else None)
            }
          }
        case _ => ()
      }
    }
  }

  val exported  = scala.collection.mutable.HashSet.empty[Long]
  var nodeCount = 0L
  g.graph.allNodes.foreach {
    case a: AstNode =>
      exported += a.id()
      line(ujson.Obj("record" -> ujson.Str("node"), "node" -> nodeJson(a, owner.get(a.id()), captured)))
      nodeCount += 1
    case _ => ()
  }

  val wanted  = Set("AST", "CALL", "CDG", "REF", "REACHING_DEF")
  val counts  = scala.collection.mutable.HashMap.empty[String, Long].withDefaultValue(0L)
  val dropped = scala.collection.mutable.HashMap.empty[String, Long].withDefaultValue(0L)
  g.graph.allEdges.foreach { e =>
    if (wanted.contains(e.label)) {
      val s = e.src.id()
      val d = e.dst.id()
      if (exported.contains(s) && exported.contains(d)) {
        val edge = ujson.Arr(ujson.Str(s.toString), ujson.Str(d.toString))
        if (e.label == "REACHING_DEF") {
          edge.value += Option(e.property).map(p => ujson.Str(p.toString): ujson.Value).getOrElse(ujson.Null)
        }
        line(ujson.Obj("record" -> ujson.Str("edge"), "kind" -> ujson.Str(e.label), "edge" -> edge))
        counts(e.label) += 1
      } else {
        dropped(e.label) += 1
      }
    }
  }

  line(ujson.Obj(
    "record" -> ujson.Str("footer"),
    "counts" -> ujson.Obj.from(
      ("nodes" -> (ujson.Num(nodeCount.toDouble): ujson.Value)) +:
        wanted.toList.sorted.map(l => l -> (ujson.Num(counts(l).toDouble): ujson.Value)),
    ),
    "droppedEdges" -> ujson.Obj.from(
      wanted.toList.sorted.map(l => l -> (ujson.Num(dropped(l).toDouble): ujson.Value)),
    ),
  ))
  out.flush()
}

@main def exec(cpgFile: String, out: String): Unit = {
  val g = CpgLoader.load(cpgFile)
  try {
    val w = Files.newBufferedWriter(Paths.get(out), StandardCharsets.UTF_8)
    try exportCpg(g, w)
    finally w.close()
  } finally {
    try g.close() catch { case _: Throwable => () }
  }
}
