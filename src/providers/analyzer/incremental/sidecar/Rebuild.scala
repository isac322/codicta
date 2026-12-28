package codicta.incremental

import codicta.Graph
import io.shiftleft.codepropertygraph.generated.{NodeTypes, nodes}
import io.shiftleft.semanticcpg.language.*

import java.nio.file.{Files, Path}

/** The graph of another revision, from a default-branch artifact and the files that differ. */
object Rebuild {

  /** @param root
    *   sources of the revision
    * @param changed
    *   paths that differ between the artifact's commit and the revision, on either side, and .js files that Joern takes for
    *   compiler output in only one of them
    */
  def apply(artifact: Artifact, root: String, changed: Set[String], astDir: Path): Graph = {
    val unlinked = Background(Artifact.loadUnlinked(artifact))
    val base     = Base.read(artifact)
    val modules  = new Modules(base.modules, base.packages, base.files.toSet, Path.of(root), changed)
    val expected = modules.compiled.filter(path => base.fileOf.contains(path) && Files.exists(Path.of(root, path)))
    val asts     = Asts.of(root, astDir, base.root, modules.compiled, expected).map(ast => Asts.source(astDir, ast) -> ast).toMap
    val retyped  = asts.keySet.filter { path =>
      base.fileOf.get(path).exists(i => modules.retyped(path) && base.typeMap(i) != TypeMaps.digest(astDir, path).toSeq)
    }
    val created   = (changed ++ retyped).filter(asts.contains).toList.sortBy(BuildOrder.key)
    val replaced  = base.files.indices.filter(i => changed(base.files(i)) || created.contains(base.files(i))).toSet
    val replay    = new Replay(unlinked.join(), base, root, astDir, replaced, created.map(asts))
    replay.run()
    val kept      = base.files.indices.filterNot(replaced).map(base.files(_))
    val headFiles = (kept ++ replay.added(NodeTypes.FILE).collect { case f: nodes.File => f.name }).toArray.sortBy(BuildOrder.key)
    val relink    = new Relink(replay, base, headFiles.iterator.zipWithIndex.toMap, replaced)
    relink.run()
    new Splice(replay, base, headFiles, replaced, relink.reread, relink.closuresRenamed).run()
  }
}
