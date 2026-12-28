package codicta.incremental

import io.joern.dataflowengineoss.DefaultSemantics
import io.joern.dataflowengineoss.layers.dataflows.OssDataFlow
import io.joern.dataflowengineoss.passes.reachingdef.ReachingDefPass
import io.joern.dataflowengineoss.semanticsloader.Semantics
import io.joern.jssrc2cpg.Config
import io.joern.jssrc2cpg.passes.*
import io.joern.x2cpg.ValidationMode
import io.joern.x2cpg.astgen.AstGenRunner.DefaultAstGenRunnerResult
import io.joern.x2cpg.frontendspecific.jssrc2cpg.*
import io.joern.x2cpg.layers.{Base, CallGraph, ControlFlow, TypeRelations}
import io.shiftleft.codepropertygraph.generated.{Cpg, DiffGraphBuilder}
import io.shiftleft.semanticcpg.Overlays
import io.shiftleft.semanticcpg.language.*

import java.nio.file.Path
import java.util.concurrent.ConcurrentHashMap
import scala.collection.mutable
import scala.jdk.CollectionConverters.*

/** Where in the pipeline a node was created. A label's nodes are numbered stage by stage, and within `Ast` file by
  * file, which is what lets `Splice` put replayed nodes where a whole build puts them.
  */
enum Stage { case Ast, Imports, Stubs, Inheritance, FirstRecovery, SecondRecovery, CallStubs }

/** Joern's JavaScript pipeline: the same passes in the same order as `joern-parse --language JSSRC`, for the Joern
  * version the provider checks. Order matters: REACHING_DEF reads CALL edges, name linking sees all earlier stubs.
  */
object Pipeline {
  given ValidationMode = ValidationMode.Disabled
  given Semantics      = DefaultSemantics()

  /** `joern-parse`'s limit; methods with more definitions get no REACHING_DEF edges. */
  val MaxDefinitions = 4000

  def config(root: String): Config = Config().withInputPath(root)

  /** AST creation that also keeps which type names each file uses. */
  final class FileTypes(cpg: Cpg, asts: List[String], config: Config)
      extends AstCreationPass(cpg, DefaultAstGenRunnerResult(asts, Nil), config) {
    private val registered = new ConcurrentHashMap[String, mutable.HashSet[String]]
    override def runOnPart(diff: DiffGraphBuilder, ast: String, used: mutable.HashSet[String]): Unit = {
      val own = mutable.HashSet.empty[String]
      super.runOnPart(diff, ast, own)
      registered.put(ast, own)
      used ++= own
    }

    /** The names for which `JavaScriptTypeNodePass` creates TYPE nodes on behalf of a file. */
    def byFile(astDir: Path): Map[String, collection.Set[String]] = {
      val declared = cpg.typeDecl.toArray.groupMap(_.filename)(_.fullName)
      val files    = cpg.file.name.toSet
      registered.asScala.iterator.map { (ast, names) =>
        val source = Asts.source(astDir, ast)
        val file   = if (files(source)) source else s"${source.stripSuffix(".js")}.ejs"
        file -> (names ++ declared.getOrElse(file, Array.empty[String])).filterNot(n => n == "<empty>" || n.endsWith("<global>"))
      }.toMap
    }
  }

  /** Everything before the passes that link calls by recovered types and by name. */
  def unlinked(root: String, asts: List[String], facts: Recorder): Cpg = {
    val cpg      = Cpg.empty
    val settings = config(root)
    val creation = new FileTypes(cpg, asts, settings)
    creation.createAndApply()
    facts.astCreated(cpg, creation)
    JavaScriptTypeNodePass.withRegisteredTypes(creation.typesSeen(), cpg).createAndApply()
    new JavaScriptMetaDataPass(cpg, "", root).createAndApply()
    new DependenciesPass(cpg, settings).createAndApply()
    new ConfigPass(cpg, settings).createAndApply()
    new PrivateKeyFilePass(cpg, settings).createAndApply()
    new ImportsPass(cpg).createAndApply()
    facts.stageDone(cpg, Stage.Imports)
    Base.passes(cpg).foreach(_.createAndApply())
    Overlays.appendOverlayName(cpg, Base.overlayName)
    facts.stageDone(cpg, Stage.Stubs)
    ControlFlow.passes(cpg).foreach(_.createAndApply())
    Overlays.appendOverlayName(cpg, ControlFlow.overlayName)
    TypeRelations.passes(cpg).foreach(_.createAndApply())
    Overlays.appendOverlayName(cpg, TypeRelations.overlayName)
    CallGraph.passes(cpg).foreach(_.createAndApply())
    Overlays.appendOverlayName(cpg, CallGraph.overlayName)
    new ReachingDefPass(cpg, MaxDefinitions).createAndApply()
    Overlays.appendOverlayName(cpg, OssDataFlow.overlayName)
    cpg
  }

  /** `JavaScriptPostProcessing`, with `facts` looking on between its passes. */
  def link(cpg: Cpg, facts: Recorder): Unit = {
    new JavaScriptInheritanceNamePass(cpg).createAndApply()
    facts.closures(cpg)
    facts.stageDone(cpg, Stage.Inheritance)
    new JavaScriptImportResolverPass(cpg).createAndApply()
    val recovery = new Recovery(cpg)
    val files    = cpg.file.toArray
    facts.firstRecovery(cpg, recovery.run(0, files))
    Recovered.applyAll(cpg, recovery.run(1, files))
    facts.secondRecovery(cpg)
    new JavaScriptTypeHintCallLinker(cpg).createAndApply()
    facts.stageDone(cpg, Stage.CallStubs)
    ObjectPropertyCallLinker(cpg).createAndApply()
    new io.joern.x2cpg.passes.callgraph.NaiveCallLinker(cpg).createAndApply()
    Overlays.appendOverlayName(cpg, "jssrc2cpg-postprocessing")
  }
}
