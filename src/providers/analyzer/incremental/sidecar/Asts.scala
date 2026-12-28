package codicta.incremental

import io.joern.jssrc2cpg.Config
import io.joern.jssrc2cpg.utils.AstGenRunner
import io.shiftleft.semanticcpg.utils.ExternalCommand

import java.nio.file.{Files, Path}
import java.util.regex.Pattern
import scala.util.{Success, Try}

/** Runs Joern's `astgen`, which writes `<source>.json` and, for TypeScript types, `<source>.typemap` files. */
object Asts {
  private val Extensions = Seq("js", "jsx", "cjs", "mjs", "xsjs", "xsjslib", "ts", "tsx")

  def isInput(path: String): Boolean = Extensions.exists(e => path.endsWith(s".$e"))

  def source(astDir: Path, ast: String): String = astDir.relativize(Path.of(ast)).toString.stripSuffix(".json")

  def whole(root: String, astDir: Path): List[String] = {
    Files.createDirectories(astDir)
    new AstGenRunner(Pipeline.config(root)) {
      override protected def runAstGenNative(in: String, out: Path, exclude: String, include: String): Try[Seq[String]] =
        Success(complete(super.runAstGenNative(in, out, exclude, include).get))
    }.execute(astDir).parsedFiles
  }

  /** Only `files`, but in place, so the TypeScript compiler still sees the modules they import.
    * @param recordedRoot
    *   where the sources of the default branch were
    * @param expected
    *   those `astgen` has to say something about: it parsed them before, so it does not ignore them for their name
    */
  def of(root: String, astDir: Path, recordedRoot: String, files: Iterable[String], expected: Iterable[String]): List[String] = {
    Files.createDirectories(astDir)
    if (files.isEmpty) Nil
    else {
      val asts = new Selected(Pipeline.config(root), files, expected).execute(astDir).parsedFiles
      TypeMaps.relocate(astDir, files, Seq(root, Path.of(root).toRealPath().toString), recordedRoot)
      asts
    }
  }

  /** What `astgen` prints if a system call failed for a file, or if it found no types at all. It still exits with 0. */
  private val Failure = "(?:Parsing|Retrieving types) .* : E[A-Z]+: .*|Retrieving types  : .*".r

  /** Joern goes on with the files that a failed `astgen` wrote. A graph without the others must not pass for a whole one. */
  private def complete(output: Seq[String]): Seq[String] = {
    output.find(Failure.matches).foreach(line => throw new IllegalStateException(s"astgen failed: $line"))
    output
  }

  /** Linux limits a single argument to 128 KiB. */
  private val MaxPattern = 100_000

  private final class Selected(config: Config, files: Iterable[String], expected: Iterable[String]) extends AstGenRunner(config) {
    override protected def runAstGenNative(in: String, out: Path, exclude: String, include: String): Try[Seq[String]] = {
      // The expression is applied to directories, too, and those may have a name like a source file.
      val only = (files.toSet ++ files.flatMap(parents)).map(f => Pattern.compile("[.*+?^${}()|\\[\\]\\\\/]").matcher(f).replaceAll("\\\\$0")).mkString("|")
      val skip = s"^(?!(?:$only)$$).*\\.(?:${Extensions.mkString("|")})$$"
      val selection = if (skip.length > MaxPattern) Nil else Seq("--exclude-regex", skip)
      val result    = ExternalCommand.run((astGenCommand +: selection) ++ Seq("-t", "ts", "-o", out.toString), workingDir = Option(Path.of(in)))
      result.toTry.get
      val output = complete(result.stdOutAndError)
      expected.find(f => !Files.exists(out.resolve(s"$f.json")) && !output.exists(_.contains(f)))
        .foreach(f => throw new IllegalStateException(s"astgen left out $f"))
      Success(output)
    }
  }

  private def parents(path: String): Iterator[String] =
    Iterator.iterate(Path.of(path).getParent)(_.getParent).takeWhile(_ != null).map(_.toString)
}

object TypeMaps {

  /** Types of modules contain absolute paths, as in `typeof import("/tmp/x/src/d")`. One graph must not have two names
    * for one type, so new files get the directory that the kept ones have.
    */
  def relocate(astDir: Path, sources: Iterable[String], from: Seq[String], to: String): Unit = {
    def escaped(path: String) = ujson.write(path).drop(1).dropRight(1)
    val roots = from.distinct.map(escaped)
    Parallel.map(sources.iterator.map(s => astDir.resolve(s"$s.typemap")).filter(Files.exists(_)).toArray) { file =>
      val types = Files.readString(file)
      val moved = roots.foldLeft(types)((text, root) => text.replace(s"$root/", s"${escaped(to)}/"))
      if (moved != types) Files.writeString(file, moved)
      file
    }
  }

  /** 64-bit digest of the types `astgen` found in a file, as two ints; zero when it found none. */
  def digest(astDir: Path, source: String): Array[Int] = {
    val file = astDir.resolve(s"$source.typemap")
    if (!Files.exists(file)) Array(0, 0)
    else {
      val hash = java.security.MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(file))
      val head = java.nio.ByteBuffer.wrap(hash)
      Array(head.getInt, head.getInt)
    }
  }
}
