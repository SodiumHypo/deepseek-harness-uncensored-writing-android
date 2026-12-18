package dev.dshuport.app

import android.content.Context
import android.system.Os
import java.io.File
import java.io.IOException
import java.util.zip.ZipFile

/**
 * Installs the engine.zip bundled in assets into filesDir/engine/<sha16>/ and links
 * the native tool shims (node, rg) into filesDir/bin/.
 */
object EngineInstaller {
    private const val MARKER = ".installed"

    fun install(context: Context): File {
        val assets = context.assets
        val expected = assets.open("engine.sha256").bufferedReader().use { it.readLine().trim().substringBefore(' ') }
        if (expected.length < 16) throw IOException("engine.sha256 is malformed")
        val key = expected.take(16)
        val root = File(context.filesDir, "engine")
        val dir = File(root, key)
        val marker = File(dir, MARKER)
        if (marker.isFile && marker.readText().trim() == expected) return dir

        root.mkdirs()
        root.listFiles()?.forEach { if (it != dir) it.deleteRecursively() }
        if (dir.exists()) dir.deleteRecursively()
        dir.mkdirs()

        val tmpZip = File(context.cacheDir, "engine.zip")
        assets.open("engine.zip").use { input -> tmpZip.outputStream().use { input.copyTo(it) } }
        try {
            ZipFile(tmpZip).use { zip ->
                val canonicalDir = dir.canonicalFile
                val prefix = canonicalDir.path + File.separator
                for (entry in zip.entries()) {
                    val name = entry.name
                    if (name.isEmpty() || name.startsWith("/") || name.contains("..") || name.contains('\\')) {
                        throw IOException("unsafe zip entry: $name")
                    }
                    val out = File(canonicalDir, name)
                    if (!out.canonicalPath.startsWith(prefix)) throw IOException("zip slip: $name")
                    if (entry.isDirectory) {
                        out.mkdirs()
                    } else {
                        out.parentFile?.mkdirs()
                        zip.getInputStream(entry).use { input -> out.outputStream().use { input.copyTo(it) } }
                    }
                }
            }
        } finally {
            tmpZip.delete()
        }
        marker.writeText(expected + "\n")
        return dir
    }

    fun entryFile(engineDir: File): File =
        File(engineDir, "node_modules/@dshuport/mobile-bundle/main.mjs")

    fun preloadFile(engineDir: File): File =
        File(engineDir, "node_modules/@dshuport/mobile-bundle/android-env.cjs")

    /** Create filesDir/bin/{node,rg} symlinks to the executable libraries in nativeLibraryDir. */
    fun linkTools(context: Context) {
        val bin = File(context.filesDir, "bin")
        bin.mkdirs()
        val nativeDir = File(context.applicationInfo.nativeLibraryDir)
        link(bin, "node", File(nativeDir, "libdshnode.so"))
        link(bin, "rg", File(nativeDir, "librg.so"))
    }

    private fun link(bin: File, name: String, target: File) {
        val path = File(bin, name)
        if (path.exists() || java.nio.file.Files.isSymbolicLink(path.toPath())) {
            try { path.delete() } catch (_: Exception) { }
        }
        if (!target.exists()) return
        try {
            Os.symlink(target.absolutePath, path.absolutePath)
        } catch (_: Exception) {
            // Best-effort: PATH shim only matters for child processes looking up `node`/`rg`.
        }
    }
}
