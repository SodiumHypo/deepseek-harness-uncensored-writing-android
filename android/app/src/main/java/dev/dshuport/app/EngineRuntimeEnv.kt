package dev.dshuport.app

import android.content.Context
import android.system.Os
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import java.util.TimeZone

/** Sets/carries the environment the engine process sees before Node starts. */
object EngineRuntimeEnv {
    /** Creates the engine directories, links tool shims, and returns the environment map. */
    fun prepare(context: Context): Map<String, String> {
        val files = context.filesDir
        val cache = context.cacheDir
        val home = File(files, "dsh-home")
        val workspace = File(files, "home")
        val tmp = File(cache, "tmp")
        val bin = File(files, "bin")
        val compileCache = File(cache, "node-compile-cache")
        val runDir = File(files, "run")
        val logDir = File(files, "logs")
        listOf(home, workspace, tmp, bin, compileCache, runDir, logDir).forEach { it.mkdirs() }
        EngineInstaller.linkTools(context)
        val workspaceDocuments = prepareWorkspaceDocuments(context, workspace, home)

        val tz = TimeZone.getDefault().id
        val nativeDir = context.applicationInfo.nativeLibraryDir
        return linkedMapOf(
            // DSH home paths (resolveDshHome reads DSH_UNCENSORED_HOME first).
            "DSH_HOME" to home.absolutePath,
            "DSH_UNCENSORED_HOME" to home.absolutePath,
            "HOME" to workspace.absolutePath,
            "TMPDIR" to tmp.absolutePath,
            "SHELL" to "/system/bin/sh",
            "PATH" to "${bin.absolutePath}:/system/bin",
            "DSH_NATIVE_DIR" to nativeDir,
            "DSH_NODE_BIN" to File(nativeDir, "libdshnode.so").absolutePath,
            "DSH_RG_PATH" to File(nativeDir, "librg.so").absolutePath,
            "NODE_COMPILE_CACHE" to compileCache.absolutePath,
            "TZ" to tz,
            "DSH_ANDROID_TZ" to tz,
            "NODE_OPTIONS" to "--max-old-space-size=768",
            "DSH_TELEMETRY_DISABLED" to "1",
            "NO_PROXY" to "127.0.0.1,localhost",
            "no_proxy" to "127.0.0.1,localhost",
            // PoC default: workspace-write; never danger-full-access unless the user opts in.
            "DSH_PERMISSION_MODE" to "workspace-write",
            "DSH_ANDROID_PACKAGE" to context.packageName,
            "DSH_WORKDIR" to workspace.absolutePath,
            "DSH_WORKSPACE_DIR" to workspaceDocuments.absolutePath,
        )
    }

    /**
     * Keep the default workspace under the app's external files directory
     * (`Android/data/<pkg>/files/Documents/deepseek-harness-uncensored/...`) so
     * users can reach it from a file manager, not only app-private storage.
     * Existing installs registered the default workspace at the old internal
     * path; move that tree to external storage and leave a symlink behind so
     * the stored workspace record and session paths keep resolving.
     */
    private fun prepareWorkspaceDocuments(context: Context, workspace: File, dshHome: File): File {
        val legacyDocuments = File(workspace, "Documents")
        val externalRoot = try { context.getExternalFilesDir(null) } catch (_: Exception) { null }
        if (externalRoot != null) {
            val externalDocuments = File(externalRoot, "Documents")
            if (externalDocuments.isDirectory || externalDocuments.mkdirs()) {
                val externalData = File(externalDocuments, "deepseek-harness-uncensored")
                if (migrateLegacyWorkspace(legacyDocuments, externalData)) {
                    rewriteWorkspacePaths(context, dshHome, externalData)
                }
                return externalDocuments
            }
        }
        legacyDocuments.mkdirs()
        return legacyDocuments
    }

    /**
     * Move an existing internal workspace tree to external storage, then leave a
     * symlink at the old path so stored session cwd values keep resolving. Returns
     * true when the external workspace is the live migration target (including
     * an already-created symlink from a previous start).
     */
    private fun migrateLegacyWorkspace(legacyDocuments: File, externalData: File): Boolean {
        val legacyData = File(legacyDocuments, "deepseek-harness-uncensored")
        val legacyPath = legacyData.toPath()
        if (Files.isSymbolicLink(legacyPath)) return true
        if (!Files.exists(legacyPath, LinkOption.NOFOLLOW_LINKS)) return false
        if (!Files.isDirectory(legacyPath, LinkOption.NOFOLLOW_LINKS)) return false
        if (!copyMissing(legacyData, externalData)) return false
        val backup = File(legacyDocuments, "deepseek-harness-uncensored.migrating")
        if (backup.exists()) backup.deleteRecursively()
        if (!legacyData.renameTo(backup)) return false
        return try {
            Os.symlink(externalData.absolutePath, legacyData.absolutePath)
            backup.deleteRecursively()
            true
        } catch (_: Exception) {
            try {
                if (!legacyData.exists()) backup.renameTo(legacyData)
            } catch (_: Exception) { }
            false
        }
    }

    /**
     * Workspace records and session headers store the canonical internal path.
     * After the directory moved behind a symlink, rewrite workspace records to
     * the external canonical path; session cwd values still resolve through the
     * legacy symlink, so stored sessions keep attaching to their workspace.
     */
    private fun rewriteWorkspacePaths(context: Context, dshHome: File, externalData: File) {
        val file = File(File(dshHome, "storages"), "workspace.json")
        if (!file.isFile) return
        try {
            val pkg = context.packageName
            val legacyPrefixes = listOf(
                "/data/data/$pkg/files/home/Documents/deepseek-harness-uncensored",
                "/data/user/0/$pkg/files/home/Documents/deepseek-harness-uncensored",
            )
            val text = file.readText()
            var updated = text
            for (prefix in legacyPrefixes) updated = updated.replace(prefix, externalData.absolutePath)
            if (updated == text) return
            val temp = File(file.parentFile, "workspace.json.tmp")
            temp.writeText(updated)
            if (!temp.renameTo(file)) {
                file.writeText(updated)
                temp.delete()
            }
        } catch (_: Exception) { }
    }

    /** Copy entries missing from [target]; never overwrite files already there. */
    private fun copyMissing(source: File, target: File): Boolean {
        if (source.isDirectory) {
            if (!target.exists() && !target.mkdirs()) return false
            if (!target.isDirectory) return false
            val children = source.listFiles() ?: return false
            for (child in children) {
                if (!copyMissing(child, File(target, child.name))) return false
            }
            return true
        }
        if (!source.isFile) return true
        if (target.exists()) return true
        target.parentFile?.mkdirs()
        return try {
            source.inputStream().use { input ->
                target.outputStream().use { output -> input.copyTo(output) }
            }
            true
        } catch (_: Exception) {
            try { target.delete() } catch (_: Exception) { }
            false
        }
    }

    /** JNI path: put the prepared environment into this process with setenv. */
    fun apply(context: Context) {
        applyEnv(prepare(context))
    }

    /** JNI path: apply an environment map already produced by [prepare] before node::Start. */
    fun applyEnv(env: Map<String, String>) {
        for ((key, value) in env) {
            Os.setenv(key, value, true)
        }
    }
}
