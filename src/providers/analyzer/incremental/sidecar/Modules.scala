package codicta.incremental

import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.{FileVisitOption, FileVisitResult, Files, Path, SimpleFileVisitor}
import java.nio.file.attribute.BasicFileAttributes
import java.util.regex.Pattern
import scala.collection.mutable

/** Which files the TypeScript types of a file can depend on.
  *
  * `astgen` compiles without a tsconfig.json, so relative specifiers, names that package.json maps to files of the same
  * package, and global declarations connect files. This over-approximates all three: any string literal that looks like
  * such a specifier counts as an import of each file the compiler could resolve it to.
  *
  * @param ambient
  *   declares globals, which any file can use
  * @param reaching
  *   the types of these globals can depend on what the file imports
  */
final case class Module(targets: Set[String], ambient: Boolean, reaching: Boolean)

/** What of a package.json decides which file a specifier leads to. */
final case class Package(name: String, resolution: String) {
  private lazy val fields = ujson.read(resolution).obj

  def isOwn(specifier: String): Boolean = name.nonEmpty && (specifier == name || specifier.startsWith(s"$name/"))

  /** Files of the package that `#x`, or a name that starts with the package's own, can stand for. */
  def named(specifier: String): Iterable[String] = mapped(specifier).flatMap(s => if (isOwn(s)) mapped(s) else Seq(s))

  private def mapped(specifier: String): Iterable[String] = {
    val (field, key) = if (specifier.startsWith("#")) ("imports", specifier) else ("exports", s".${specifier.stripPrefix(name)}")
    fields.get(field).toSeq.flatMap {
      case ujson.Obj(paths) if paths.keysIterator.exists(k => k.startsWith(".") || k.startsWith("#")) =>
        Package.expand(paths, key)
      case value => if (key == ".") Package.strings(value) else Nil
    }
  }

  /** Files that an import of the package's directory can stand for. */
  def entries: Iterable[String] = {
    val direct = Seq("main", "module", "types", "typings").flatMap(fields.get(_)).flatMap(Package.strings)
    val moved  = fields.get("typesVersions").flatMap(_.objOpt).toSeq.flatMap(_.values).flatMap(_.objOpt)
    direct ++ moved.flatMap(paths => ("index" +: direct.map(_.stripPrefix("./"))).flatMap(Package.expand(paths, _)))
  }
}

object Package {
  val File = "package.json"
  private val Fields = Seq("main", "module", "types", "typings", "typesVersions", "exports", "imports", "type")

  def directory(path: String): Option[String] = Option.when(path == File || path.endsWith(s"/$File"))(path.stripSuffix(File).stripSuffix("/"))

  /** The compiler accepts comments and trailing commas. */
  private val Extra = "(\"(?:\\\\.|[^\"\\\\])*+\")|/\\*(?s:.*?)\\*/|//[^\\n]*|\uFEFF|,(?=\\s*[}\\]])".r

  def read(file: Path): Package = {
    val text = Extra.replaceAllIn(new String(Files.readAllBytes(file), UTF_8), m => java.util.regex.Matcher.quoteReplacement(Option(m.group(1)).getOrElse("")))
    val all  = scala.util.Try(ujson.read(text).obj).getOrElse(ujson.Obj().obj)
    Package(all.get("name").flatMap(_.strOpt).getOrElse(""), ujson.Obj.from(Fields.flatMap(f => all.get(f).map(f -> _))).render())
  }

  /** The values of all patterns that match the key, with what `*`, or a final slash, stands for. */
  private def expand(paths: collection.Map[String, ujson.Value], key: String): Iterable[String] =
    paths.toSeq.flatMap { (pattern, value) =>
      val star  = pattern.indexOf('*')
      val until = if (star >= 0) star else pattern.length
      val after = pattern.drop(until + 1)
      if (star < 0 && !pattern.endsWith("/")) { if (key == pattern) strings(value) else Nil }
      else if (key.length < until + after.length || !key.startsWith(pattern.take(until)) || !key.endsWith(after)) Nil
      else {
        val rest = key.drop(until).dropRight(after.length)
        strings(value).map(v => if (star < 0) v + rest else v.replace("*", rest))
      }
    }

  /** For all conditions, such as `import` and `types`. */
  private def strings(value: ujson.Value): Seq[String] = value match {
    case ujson.Str(s)      => Seq(s)
    case ujson.Arr(values) => values.toSeq.flatMap(strings)
    case ujson.Obj(values) => values.valuesIterator.flatMap(strings).toSeq
    case _                 => Nil
  }

  /** Directory of the closest package around a file. */
  def around(path: String, packages: collection.Map[String, Package]): Option[String] =
    Iterator.iterate(path)(p => p.substring(0, math.max(0, p.lastIndexOf('/')))).takeWhile(_.nonEmpty).drop(1).concat(Iterator("")).find(packages.contains)
}

object Module {
  // Looks ahead only, because a quote may also be an apostrophe.
  private val Special   = "(?=([\"'`])(\\.\\.?(?:/(?:(?!\\1)[^\\n])*)?|#(?:(?!\\1)[^\\n])*)\\1)".r
  private val Escaped   = "(?:\\bfrom|\\bimport|\\()\\s*(?:\"((?:\\\\.|[^\"\\\\\\n])*+)\"|'((?:\\\\.|[^'\\\\\\n])*+)')".r
  private val Escape    = "\\\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|u\\{([0-9a-fA-F]{1,5})\\}|(.))".r
  private val Reference = "<reference\\s+(?:path|types)\\s*=\\s*[\"']([^\"'\\n]+)".r
  private val Quoted    = "/\\*(?s:.*?)\\*/|//[^\\n]*|\"(?:\\\\.|[^\"\\\\\\n])*+\"|'(?:\\\\.|[^'\\\\\\n])*+'|`(?s:\\\\.|[^`\\\\])*+`".r
  private val Exports   = "(?m)^(?:export\\b|import\\b(?!\\s*(?:[(.]|[\\w$]+\\s*=(?!\\s*require\\b))))".r
  private val Declares  = "\\bdeclare\\s+(?:global|module|namespace)\\b|(?<!\\bexport\\s)\\b(?:namespace|module)(?=\\s+[\\w$.]+\\s*\\{)".r
  private val Body      = "[^\\S\\n]*[\\w$.]*\\s*\\{".r
  private val Library   = "\\bexport\\s+as\\s+namespace\\b".r
  // In JavaScript, assigning to a property of an undeclared name declares a global with that property.
  private val OwnMember = "\\b(?:this|module|exports)\\.[\\w$]+\\s*=".r
  private val Assigned  = "[\\w$)\\]]\\s*(?:\\.\\s*[\\w$]+|\\[[^\\]]*\\])\\s*=(?![=>])|\\bObject\\s*\\.\\s*definePropert(?:y|ies)\\b".r
  private val Word      = "[\\w$]+".r
  private val Bound     = "\\b(?:interface|type|class|enum|function|namespace|module)\\s+([\\w$]+)|\\b(?:const|let|var|import)\\b([^;]*)".r
  private val Extension = "\\.(?:d\\.)?[cm]?[jt]sx?$".r

  def isSource(path: String): Boolean = Extension.findFirstIn(path).isDefined

  def read(root: Path, path: String, packages: collection.Map[String, Package]): Module = {
    val file      = root.resolve(path)
    val text      = new String(Files.readAllBytes(file), UTF_8)
    val directory = Option(Path.of(path).getParent).getOrElse(Path.of(""))
    def in(directory: Path, specifier: String) = scala.util.Try(directory.resolve(specifier).normalize.toString).toOption
    val own        = Package.around(path, packages).map(d => Path.of(d) -> packages(d))
    val named      = own.map(_._2.name).filter(_.nonEmpty).map(n => s"(?=([\"'`])(${Pattern.quote(n)}(?:/(?:(?!\\1)[^\\n])*)?)\\1)".r)
    val specifiers = (Special.findAllMatchIn(text) ++ named.iterator.flatMap(_.findAllMatchIn(text))).map(_.group(2)) ++
      Escaped.findAllMatchIn(text).flatMap(group).filter(_.contains('\\')).map(unescape)
    val imported   = specifiers.toSet.flatMap { (s: String) =>
      if (s.startsWith("./") || s.startsWith("../") || s == "." || s == "..") in(directory, s)
      else own.toSeq.flatMap { (d, p) => if (s.startsWith("#") || p.isOwn(s)) p.named(s).flatMap(in(d, _)) else Nil }
    } ++ Reference.findAllMatchIn(text).flatMap(m => in(directory, m.group(1)))
    // Behind a link, the compiler may resolve imports from either place.
    val real     = root.toRealPath().relativize(file.toRealPath()).toString
    val targets  = imported ++ imported.flatMap(d => packages.get(d).toSeq.flatMap(_.entries).flatMap(in(Path.of(d), _))) ++ Option.when(real != path)(real)
    val code     = Quoted.replaceAllIn(text, " ")
    // Without imports and exports a file is a script, whose declarations are global. Those in the body of a namespace do
    // not count; an indented one is taken for such, which can only make more files compile again.
    val script   = !text.isBlank && Exports.findFirstIn(code).isEmpty || Library.findFirstIn(code).isDefined
    val augments = path.matches(".*\\.[cm]?jsx?") &&
      Seq(code, text).exists(t => Assigned.findFirstIn(OwnMember.replaceAllIn(t, " ")).isDefined)
    val blocks   = Declares.findAllMatchIn(code).map(m => m.start -> closing(code, m.end)).toSeq
    // A quote in a regular expression may have hidden some.
    val declares = Declares.findAllIn(text).size
    Module(targets.map(_.toLowerCase), script || augments || declares > 0 || blocks.nonEmpty,
      script || augments || declares != blocks.size || reaching(code, blocks))
  }

  private def group(m: scala.util.matching.Regex.Match): Option[String] = m.subgroups.find(_ != null)

  private def unescape(literal: String): String = Escape.replaceAllIn(literal, m =>
    java.util.regex.Matcher.quoteReplacement(m.subgroups match {
      case List(null, null, null, character) => character
      case codes                             => Character.toString(Integer.parseInt(codes.find(_ != null).get, 16))
    }))

  /** End of the body in braces, if there is one. */
  private def closing(code: String, from: Int): Int = Body.findPrefixMatchOf(code.substring(from)).fold(from) { body =>
    var depth = 1
    var at    = from + body.end
    while (depth > 0 && at < code.length) {
      if (code(at) == '{') depth += 1
      else if (code(at) == '}') depth -= 1
      at += 1
    }
    at
  }

  /** Whether the blocks use an `import()` type or any name that the rest of the file declares or imports. */
  private def reaching(code: String, blocks: Seq[(Int, Int)]): Boolean = blocks.nonEmpty && {
    val inside  = blocks.map((from, until) => code.substring(from, until)).mkString("\n")
    val outside = new StringBuilder(code)
    blocks.reverseIterator.foreach((from, until) => (from until until).foreach(outside.setCharAt(_, ' ')))
    val bound   = Bound.findAllMatchIn(outside).flatMap(group).flatMap(Word.findAllIn).toSet
    inside.contains("import") || Word.findAllIn(inside).exists(bound)
  }

  /** Import targets that can resolve to a file, in lower case: some file systems do not tell cases apart. */
  def targetsOf(path: String): Seq[String] = {
    val stem  = Extension.replaceFirstIn(path, "")
    val index = if (stem == "index") Seq("") else if (stem.endsWith("/index")) Seq(stem.stripSuffix("/index")) else Nil
    (Seq(path, stem) ++ Seq(".js", ".jsx", ".mjs", ".cjs").map(stem + _) ++ index).map(_.toLowerCase)
  }

  /** All source files and packages of a repository. */
  def all(root: Path): (Map[String, Module], Map[String, Package]) = {
    val paths = mutable.ArrayBuffer.empty[String]
    // `astgen` follows links, too.
    Files.walkFileTree(root, java.util.EnumSet.of(FileVisitOption.FOLLOW_LINKS), Int.MaxValue, new SimpleFileVisitor[Path] {
      override def preVisitDirectory(dir: Path, attributes: BasicFileAttributes): FileVisitResult = {
        val name = Option(dir.getFileName).fold("")(_.toString)
        if (dir != root && (name == "node_modules" || name == ".git")) FileVisitResult.SKIP_SUBTREE else FileVisitResult.CONTINUE
      }
      /** For links that lead nowhere or in circles. */
      override def visitFileFailed(file: Path, e: java.io.IOException): FileVisitResult = FileVisitResult.CONTINUE
      override def visitFile(file: Path, attributes: BasicFileAttributes): FileVisitResult = {
        if (Files.isRegularFile(file)) paths += root.relativize(file).toString
        FileVisitResult.CONTINUE
      }
    })
    val packages = paths.iterator.flatMap(p => Package.directory(p).map(_ -> Package.read(root.resolve(p)))).toMap
    val names    = paths.filter(isSource).toArray
    (names.zip(Parallel.map(names)(read(root, _, packages))).toMap, packages)
  }
}

/** `astgen`'s output is sorted by file name, and every pass follows that order. */
object BuildOrder {
  /** An .ejs file is compiled as a .js file. */
  def key(path: String): String = s"${if (path.endsWith(".ejs")) path.stripSuffix(".ejs") + ".js" else path}.json"
}

/** The modules of a revision, given those of the default branch and what changed.
  * @param parsed
  *   files that `astgen` made an AST for on the default branch
  */
final class Modules(
  before: collection.Map[String, Module],
  packagesBefore: collection.Map[String, Package],
  parsed: collection.Set[String],
  root: Path,
  changed: collection.Set[String]
) {
  private val sources = changed.filter(Module.isSource)
  private def present(path: String) = Files.isRegularFile(root.resolve(path))
  private val packages = packagesBefore.view.filterKeys(d => !changed(if (d.isEmpty) Package.File else s"$d/${Package.File}")).toMap ++
    changed.iterator.filter(present).flatMap(p => Package.directory(p).map(_ -> Package.read(root.resolve(p))))
  private val now: Map[String, Module] = sources.iterator.filter(present).map(p => p -> Module.read(root, p, packages)).toMap
  private val modules = before.view.filterKeys(!sources(_)).toMap ++ now
  private val byTarget = {
    val found = mutable.HashMap.empty[String, mutable.ArrayBuffer[String]]
    modules.foreach((path, module) => module.targets.foreach(found.getOrElseUpdate(_, mutable.ArrayBuffer.empty) += path))
    found
  }

  private def importers(path: String): Iterator[String] = Module.targetsOf(path).iterator.flatMap(byTarget.getOrElse(_, Nil))

  /** Files a target can lead to, before or after the change. */
  private lazy val byStem = (before.keySet ++ now.keySet).iterator.flatMap(p => Module.targetsOf(p).map(_ -> p)).toSeq.groupMap(_._1)(_._2)
  private def imports(from: collection.Set[String], in: collection.Map[String, Module]): Set[String] =
    reach(from)(path => in.get(path).iterator.flatMap(_.targets).flatMap(byStem.getOrElse(_, Nil)))

  /** Files with global declarations that `astgen` ignores: they only count if another file loads them. */
  private val optional = modules.keySet.filter(p => modules(p).ambient && !parsed(p))

  /** Whether other optional files may be loaded now: a changed file, or an import that finds another file, may lead there. */
  private def loadsDiffer: Boolean = optional.nonEmpty && {
    val suspects = changed ++ sources.filter(p => before.contains(p) != now.contains(p)).flatMap(importers)
    imports(suspects, before).exists(optional) || imports(suspects, modules).exists(optional)
  }

  /** Files whose types may differ from the default branch: the changed ones and all that import them, directly or not. For
    * a global whose type can be different, these are all files.
    */
  val retyped: Set[String] = {
    val found = reach(changed)(importers)
    val global = found.exists(p => modules.get(p).exists(_.reaching)) || sources.exists(p => before.get(p).exists(_.ambient) || now.get(p).exists(_.ambient))
    if (packages != packagesBefore || global || loadsDiffer) modules.keySet else found.filter(modules.contains)
  }

  /** Files `astgen` has to compile to find the same types as when it compiles all files. The compiler loads imported
    * modules itself, except .tsx and .jsx ones, which it only knows if they are compiled, too. Global declarations have
    * to be there without an import, so for those that `astgen` ignores, all files that may lead to them are added.
    */
  val compiled: Set[String] = {
    val ambient = modules.keySet.filter(modules(_).ambient)
    // An import of an ignored .tsx file leads nowhere.
    val leading = reach(optional)(p => if (isRoot(p)) Iterator.empty else importers(p).filter(q => isRoot(q) || !q.endsWith("sx"))).filter(isRoot)
    val start   = retyped ++ ambient.filter(modules(_).reaching)
    start ++ imports(start, modules).filter(p => p.endsWith("sx") && modules.contains(p)) ++ ambient ++ leading ++
      changed.filter(p => Asts.isInput(p) && present(p))
  }

  private def isRoot(path: String): Boolean = parsed(path) && !changed(path)

  private def reach(from: collection.Set[String])(next: String => Iterator[String]): Set[String] = {
    val seen = mutable.LinkedHashSet.from(from)
    val open = mutable.Stack.from(from)
    while (open.nonEmpty) next(open.pop()).foreach(p => if (seen.add(p)) open.push(p))
    seen.toSet
  }
}
