// CPG exporter used by JoernAnalyzerProvider, never by rule specs:
//   joern --script export.sc --import columns.scala --param cpgFile=<cpg.bin> --param out=<graph.ccpg>
//
// Loads the CPG produced by `joern-parse`, applies the OSS dataflow overlay when it is missing, and writes every AST
// node with its properties, closest enclosing METHOD, and AST / CALL / CDG / REF / REACHING_DEF edges. No name-based
// inference: every relation is a generated CPG edge.
import codicta.{ColumnExport, ColumnFile}
import io.joern.dataflowengineoss.layers.dataflows.OssDataFlow
import io.shiftleft.codepropertygraph.cpgloading.CpgLoader
import io.shiftleft.semanticcpg.language.*
import io.shiftleft.semanticcpg.layers.LayerCreatorContext
import java.nio.file.Paths

@main def exec(cpgFile: String, out: String): Unit = {
  val cpg = CpgLoader.load(cpgFile)
  try {
    if (!cpg.metaData.headOption.exists(_.overlays.contains(OssDataFlow.overlayName)))
      new OssDataFlow(OssDataFlow.defaultOpts).run(new LayerCreatorContext(cpg, None))
    ColumnFile.write(Paths.get(out), ColumnExport.whole(cpg))
  } finally cpg.close()
}
