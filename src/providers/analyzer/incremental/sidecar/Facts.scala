package codicta.incremental

import java.io.{BufferedInputStream, BufferedOutputStream, DataInputStream, DataOutputStream}
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.{Files, Path}
import scala.collection.mutable

/** What a replay needs to know about the default-branch build beyond its graphs: named integer arrays whose string
  * values index one dictionary. Written once by `Recorder`, read by `Replay`.
  */
final class Facts(private val arrays: collection.Map[String, Array[Int]], val strings: Array[String]) {
  private lazy val index: java.util.HashMap[String, Integer] = {
    val map = new java.util.HashMap[String, Integer](strings.length * 2)
    var i   = 0
    while (i < strings.length) { map.put(strings(i), i); i += 1 }
    map
  }

  def apply(name: String): Array[Int] = arrays(name)

  /** Source files in build order. */
  def files: Array[String] = this("files").map(strings(_))

  /** Index of a string of the default-branch build, or -1. */
  def indexOf(s: String): Int = { val i = index.get(s); if (i == null) -1 else i.intValue }

  /** Rows of the ragged table written by `FactsBuilder.table`. */
  def table(name: String): Facts.Table = new Facts.Table(arrays(s"$name.offsets"), arrays(s"$name.values"))
}

object Facts {
  final class Table(offsets: Array[Int], values: Array[Int]) {
    def size: Int                     = offsets.length - 1
    def row(i: Int): Iterator[Int]    = Iterator.range(offsets(i), offsets(i + 1)).map(values(_))
    def contains(i: Int, v: Int): Boolean = java.util.Arrays.binarySearch(values, offsets(i), offsets(i + 1), v) >= 0
  }

  private val Magic = 0x43464354

  def read(file: Path): Facts = {
    val in = new DataInputStream(new BufferedInputStream(Files.newInputStream(file), 1 << 20))
    try {
      if (in.readInt() != Magic) throw new java.io.IOException(s"not a facts file: $file")
      val arrays = mutable.HashMap.empty[String, Array[Int]]
      for (_ <- 0 until in.readInt()) {
        val name   = in.readUTF()
        val values = new Array[Int](in.readInt())
        val bytes  = new Array[Byte](values.length * 4)
        in.readFully(bytes)
        ByteBuffer.wrap(bytes).asIntBuffer().get(values)
        arrays(name) = values
      }
      val strings = Array.fill(in.readInt()) {
        val bytes = new Array[Byte](in.readInt())
        in.readFully(bytes)
        new String(bytes, UTF_8)
      }
      new Facts(arrays, strings)
    } finally in.close()
  }

  private[incremental] def write(file: Path, arrays: collection.Map[String, Array[Int]], strings: collection.Seq[String]): Unit = {
    val out = new DataOutputStream(new BufferedOutputStream(Files.newOutputStream(file), 1 << 20))
    try {
      out.writeInt(Magic)
      out.writeInt(arrays.size)
      arrays.foreach { (name, values) =>
        out.writeUTF(name)
        out.writeInt(values.length)
        val bytes = ByteBuffer.allocate(values.length * 4)
        bytes.asIntBuffer().put(values)
        out.write(bytes.array)
      }
      out.writeInt(strings.size)
      strings.foreach { s =>
        val bytes = s.getBytes(UTF_8)
        out.writeInt(bytes.length)
        out.write(bytes)
      }
    } finally out.close()
  }
}

final class FactsBuilder {
  private val arrays  = mutable.LinkedHashMap.empty[String, Array[Int]]
  private val strings = mutable.ArrayBuffer.empty[String]
  private val index   = new java.util.HashMap[String, Integer]

  def intern(s: String): Int = {
    val known = index.get(s)
    if (known != null) known.intValue
    else { val i = strings.size; index.put(s, i); strings += s; i }
  }

  def put(name: String, values: Array[Int]): Unit = arrays(name) = values

  /** `rows` must be ascending for `Table.contains`. */
  def table(name: String, rows: Array[Array[Int]]): Unit = {
    put(s"$name.offsets", rows.scanLeft(0)(_ + _.length))
    put(s"$name.values", rows.flatten)
  }

  def write(file: Path): Unit = Facts.write(file, arrays, strings)
}
