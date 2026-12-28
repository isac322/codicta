package codicta.incremental

import codicta.ColumnFile

import java.io.{BufferedReader, InputStreamReader, PrintStream}
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.{Files, Path}
import java.util.concurrent.Executors
import scala.jdk.CollectionConverters.*

/** Entry points of the JVM that `sidecar.ts` runs. Requests and answers are JSON objects, one per line. */
object Main {
  def main(arguments: Array[String]): Unit = {
    val answers = System.out
    // Joern and its libraries may print; only answers belong on the real standard output.
    System.setOut(System.err)
    val requests = new BufferedReader(new InputStreamReader(System.in, UTF_8))
    arguments.toList match {
      case List("prebuild") =>
        val request = ujson.read(requests.readLine())
        Background(prebuild(request("root").str, Path.of(request("scratch").str), Path.of(request("artifact").str))).join()
        // Not halt: with -XX:ArchiveClassesAtExit the class archive is written on exit.
        System.exit(0)
      case List("serve")    => serve(requests, answers)
      case _                => throw new IllegalArgumentException("usage: prebuild | serve")
    }
  }

  private def prebuild(root: String, scratch: Path, artifact: Path): Unit = {
    val files = new Artifact(artifact)
    Artifact.build(root, scratch.resolve("prebuild"), files)
    Artifact.check(root, scratch.resolve("check"), files)
  }

  /** One request at a time: a second graph in memory would double the heap that is needed. */
  private def serve(requests: BufferedReader, answers: PrintStream): Unit = {
    val worker = Executors.newSingleThreadExecutor(task => new Thread(null, task, "codicta", Background.StackSize))
    Iterator.continually(requests.readLine()).takeWhile(_ != null).foreach { line =>
      val request = ujson.read(line)
      worker.execute { () =>
        val answer = ujson.Obj("id" -> request("id"))
        try rebuild(request)
        catch { case e: Throwable => e.printStackTrace(); answer("error") = Option(e.getMessage).getOrElse(e.toString) }
        answers.println(answer.render())
        answers.flush()
      }
    }
    // End of input: nobody waits for an answer any more, also when the parent process died.
    ProcessHandle.current.descendants.iterator.asScala.foreach(_.destroyForcibly())
    Runtime.getRuntime.halt(0)
  }

  private def rebuild(request: ujson.Value): Unit = {
    val artifact = new Artifact(Path.of(request("artifact").str))
    val changed  = request("changed").arr.map(_.str).toSet
    val graph    = Rebuild(artifact, request("root").str, changed, Path.of(request("scratch").str).resolve("asts"))
    ColumnFile.write(Path.of(request("graph").str), graph)
  }
}
