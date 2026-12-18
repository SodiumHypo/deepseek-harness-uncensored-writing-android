package dev.dshuport.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.Process
import android.util.Log
import dev.dshuport.app.engine.NodeRuntime
import java.io.BufferedReader
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.InputStreamReader
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Hosts the embedded Node engine inside the dedicated `:engine` process.
 *
 * Primary path (per architecture): JNI node::Start in-process (libdshengine.so).
 * Robustness fallback: if the previous JNI boot did not reach `dsh web:` ready
 * (e.g. a native crash before any callback), the next start launches
 * `<nativeLibraryDir>/libdshnode.so` as a child process with the same args/env.
 * Both paths parse Node stdout for the `dsh web: <url>` line, persist it to
 * filesDir/run/web-url.txt, and broadcast it to MainActivity.
 */
class EngineService : Service() {
    companion object {
        const val ACTION_START = "dev.dshuport.app.action.START"
        const val ACTION_STOP = "dev.dshuport.app.action.STOP"
        const val ACTION_TOGGLE_KEEP_ALIVE = "dev.dshuport.app.action.TOGGLE_KEEP_ALIVE"
        const val ACTION_ACTIVITY_FOREGROUND = "dev.dshuport.app.action.ACTIVITY_FOREGROUND"
        const val ACTION_ACTIVITY_BACKGROUND = "dev.dshuport.app.action.ACTIVITY_BACKGROUND"
        const val ACTION_URL = "dev.dshuport.app.action.URL"
        const val ACTION_STATE = "dev.dshuport.app.action.STATE"

        const val EXTRA_URL = "url"
        const val EXTRA_STATE = "state"

        const val PREFS = "settings"
        const val KEY_KEEP_ALIVE = "keep_alive"
        private const val KEY_EXEC_MODE = "engine_exec_mode"
        private const val KEY_BOOT_STATE = "engine_boot_state"
        private const val BOOT_STARTING = "starting"
        private const val BOOT_READY = "ready"
        private const val BOOT_STOPPED = "stopped"

        private const val CHANNEL_ID = "engine"
        private const val NOTIFICATION_ID = 1001
        private const val IDLE_STOP_DELAY_MS = 5 * 60 * 1000L
        private const val TAG = "DSHUportEngine"

        private val nodeStarted = AtomicBoolean(false)
    }

    private val handler = Handler(Looper.getMainLooper())
    private var activityForeground = false
    private val idleStop = Runnable {
        if (!isKeepAlive() && !activityForeground) {
            Log.i(TAG, "idle timeout, stopping engine process")
            markBootStopped()
            broadcastState("stopped:idle")
            shutdownProcess()
        }
    }

    override fun onCreate() {
        super.onCreate()
        val manager = getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL_ID) == null) {
            val channel = NotificationChannel(CHANNEL_ID, "写作引擎", NotificationManager.IMPORTANCE_LOW)
            channel.description = "DSHUW 本地引擎运行状态"
            manager.createNotificationChannel(channel)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(NOTIFICATION_ID, buildNotification())
        when (intent?.action) {
            ACTION_STOP -> {
                handler.removeCallbacks(idleStop)
                broadcastState("stopping")
                markBootStopped()
                shutdownProcess()
                return START_NOT_STICKY
            }
            ACTION_ACTIVITY_FOREGROUND -> {
                activityForeground = true
                handler.removeCallbacks(idleStop)
            }
            ACTION_ACTIVITY_BACKGROUND -> {
                activityForeground = false
                scheduleIdleStop()
            }
            ACTION_TOGGLE_KEEP_ALIVE -> {
                val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
                val next = !prefs.getBoolean(KEY_KEEP_ALIVE, false)
                prefs.edit().putBoolean(KEY_KEEP_ALIVE, next).commit()
                if (next) handler.removeCallbacks(idleStop) else if (!activityForeground) scheduleIdleStop()
                val manager = getSystemService(NotificationManager::class.java)
                manager.notify(NOTIFICATION_ID, buildNotification())
                Log.i(TAG, "keep_alive toggled to $next")
            }
            else -> {
                activityForeground = true
                handler.removeCallbacks(idleStop)
                startEngineIfNeeded()
            }
        }
        return if (isKeepAlive()) START_STICKY else START_NOT_STICKY
    }

    private fun isKeepAlive(): Boolean =
        getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean(KEY_KEEP_ALIVE, false)

    private fun markBootStopped() {
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_BOOT_STATE, BOOT_STOPPED).commit()
    }

    private fun scheduleIdleStop() {
        handler.removeCallbacks(idleStop)
        if (isKeepAlive()) return
        handler.postDelayed(idleStop, IDLE_STOP_DELAY_MS)
    }

    private fun buildNotification(): Notification {
        val keepAlive = isKeepAlive()
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Notification.Builder(this, CHANNEL_ID)
        else @Suppress("DEPRECATION") Notification.Builder(this)
        val toggleIntent = Intent(this, EngineService::class.java).setAction(ACTION_TOGGLE_KEEP_ALIVE)
        val togglePi = PendingIntent.getService(
            this, 2, toggleIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val toggleAction = Notification.Action.Builder(
            android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.stat_notify_sync),
            if (keepAlive) "关闭常驻" else "开启常驻",
            togglePi
        ).build()
        return builder
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("DSHUW 引擎")
            .setContentText(
                if (keepAlive) "常驻运行中（可在通知操作中关闭）"
                else "运行中（后台 5 分钟后自动停止；可在通知操作中开启常驻）"
            )
            .setContentIntent(open)
            .addAction(toggleAction)
            .setOngoing(true)
            .build()
    }

    private fun startEngineIfNeeded() {
        if (!nodeStarted.compareAndSet(false, true)) {
            Log.i(TAG, "engine already running in this process")
            return
        }
        broadcastState("starting")
        // Engine installation (zip extraction) + environment setup run off the main thread so
        // onStartCommand returns promptly; startForeground has already been called.
        Thread({
            try {
                val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
                var execMode = prefs.getBoolean(KEY_EXEC_MODE, false)
                val prevState = prefs.getString(KEY_BOOT_STATE, BOOT_STOPPED)
                if (!execMode && prevState == BOOT_STARTING) {
                    // The previous JNI start never reached `dsh web:` (likely a native crash
                    // before any callback could run). Switch this install to the exec fallback.
                    execMode = true
                    prefs.edit().putBoolean(KEY_EXEC_MODE, true).commit()
                    Log.w(TAG, "previous engine start did not become ready; switching to libdshnode.so exec mode")
                    broadcastState("fallback-exec")
                }
                // Commit synchronously: a native crash may kill this process at any moment.
                prefs.edit().putString(KEY_BOOT_STATE, BOOT_STARTING).commit()

                val engineDir = EngineInstaller.install(this)
                val env = EngineRuntimeEnv.prepare(this)
                val preload = EngineInstaller.preloadFile(engineDir)
                val entry = EngineInstaller.entryFile(engineDir)
                val args = arrayOf(
                    // argv flags (NODE_OPTIONS is ignored under AT_SECURE on Android).
                    "--expose-internals",
                    "--max-old-space-size=768",
                    "--require", preload.absolutePath,
                    entry.absolutePath,
                )
                val logDir = File(filesDir, "logs").apply { mkdirs() }
                val errLog = File(logDir, "engine.log")
                if (execMode) {
                    startExecEngine(args, env, errLog)
                } else {
                    // The JNI engine runs in this process; node::Start and the preload read
                    // DSH_HOME/HOME/TMPDIR/etc. from the process environment set here.
                    EngineRuntimeEnv.applyEnv(env)
                    startJniEngine(args, errLog)
                }
            } catch (t: Throwable) {
                Log.e(TAG, "engine start failed", t)
                handler.post {
                    broadcastState("error:${t.message}")
                    try { stopForeground(STOP_FOREGROUND_REMOVE) } catch (_: Exception) { }
                    stopSelf()
                    shutdownProcess()
                }
            }
        }, "engine-bootstrap").apply {
            isDaemon = false
            start()
        }
    }

    private fun startJniEngine(args: Array<String>, errLog: File) {
        val stdinPipe = ParcelFileDescriptor.createPipe()
        val stdoutPipe = ParcelFileDescriptor.createPipe()
        val errPfd = ParcelFileDescriptor.open(
            errLog,
            ParcelFileDescriptor.MODE_CREATE or ParcelFileDescriptor.MODE_APPEND or ParcelFileDescriptor.MODE_WRITE_ONLY
        )
        // Parent keeps the stdin write end open (engine never reads it) and the stdout read end.
        val childStdin = stdinPipe[0]
        @Suppress("UNUSED_VARIABLE") val parentStdin = stdinPipe[1]
        val parentStdout = stdoutPipe[0]
        val childStdout = stdoutPipe[1]

        Thread({
            readStdout(ParcelFileDescriptor.AutoCloseInputStream(parentStdout), errLog)
        }, "engine-stdout").apply {
            isDaemon = true
            start()
        }

        Thread({
            var code = -1
            try {
                code = NodeRuntime.nativeStart(args, childStdin.fd, childStdout.fd, errPfd.fd)
            } catch (t: Throwable) {
                Log.e(TAG, "nativeStart failed", t)
                appendLog(errLog, "nativeStart failed: ${t}\n")
            } finally {
                try { errPfd.close() } catch (_: Exception) { }
            }
            Log.i(TAG, "node::Start returned $code")
            appendLog(errLog, "engine exited with code $code\n")
            handler.post { onEngineExited(code) }
        }, "engine-main").apply {
            isDaemon = false
            start()
        }
    }

    /** Fallback: run the same engine in a child process launched from nativeLibraryDir. */
    private fun startExecEngine(args: Array<String>, env: Map<String, String>, errLog: File) {
        val nativeDir = File(applicationInfo.nativeLibraryDir)
        val nodeBin = File(nativeDir, "libdshnode.so")
        if (!nodeBin.isFile) throw IllegalStateException("libdshnode.so not found in ${nativeDir.absolutePath}")
        val workspace = File(filesDir, "home").apply { mkdirs() }
        val pb = ProcessBuilder(listOf(nodeBin.absolutePath) + args.toList())
        pb.directory(workspace)
        pb.environment().putAll(env)
        pb.redirectError(ProcessBuilder.Redirect.appendTo(errLog))
        val process = pb.start()
        Log.i(TAG, "started libdshnode.so child process exec fallback")

        Thread({ readStdout(process.inputStream, errLog) }, "engine-stdout").apply {
            isDaemon = true
            start()
        }
        Thread({
            var code = -1
            try {
                code = process.waitFor()
            } catch (t: Throwable) {
                Log.w(TAG, "waitFor failed: ${t.message}")
            }
            try { process.outputStream.close() } catch (_: Exception) { }
            Log.i(TAG, "engine child exited with code $code")
            appendLog(errLog, "engine child exited with code $code\n")
            handler.post { onEngineExited(code) }
        }, "engine-wait").apply {
            isDaemon = false
            start()
        }
    }

    private fun onEngineExited(code: Int) {
        val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
        // Only a clean exit resets the boot marker; an abnormal exit keeps `starting` so the
        // next launch switches to the exec fallback.
        if (code == 0) prefs.edit().putString(KEY_BOOT_STATE, BOOT_STOPPED).commit()
        broadcastState("exited:$code")
        try { stopForeground(STOP_FOREGROUND_REMOVE) } catch (_: Exception) { }
        stopSelf()
        handler.postDelayed({ Process.killProcess(Process.myPid()) }, 250)
    }

    private fun readStdout(input: InputStream, logFile: File) {
        val log = FileOutputStream(logFile, true)
        try {
            BufferedReader(InputStreamReader(input, Charsets.UTF_8)).use { reader ->
                while (true) {
                    val line = reader.readLine() ?: break
                    synchronized(log) {
                        log.write(("[out] $line\n").toByteArray(Charsets.UTF_8))
                        log.flush()
                    }
                    Log.i(TAG, "out: $line")
                    val trimmed = line.trim()
                    if (trimmed.startsWith("dsh web:")) {
                        val url = trimmed.removePrefix("dsh web:").trim()
                        if (url.startsWith("http")) {
                            publishUrl(url)
                        }
                    }
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "stdout reader ended: ${t.message}")
        } finally {
            try { log.close() } catch (_: Exception) { }
        }
    }

    private fun publishUrl(url: String) {
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_BOOT_STATE, BOOT_READY).commit()
        val runDir = File(filesDir, "run").apply { mkdirs() }
        val tmp = File(runDir, "web-url.txt.tmp")
        val target = File(runDir, "web-url.txt")
        tmp.writeText(url + "\n")
        if (!tmp.renameTo(target)) {
            target.writeText(url + "\n")
            tmp.delete()
        }
        sendBroadcast(Intent(ACTION_URL).setPackage(packageName).putExtra(EXTRA_URL, url))
        broadcastState("ready")
    }

    private fun broadcastState(state: String) {
        sendBroadcast(Intent(ACTION_STATE).setPackage(packageName).putExtra(EXTRA_STATE, state))
    }

    private fun appendLog(file: File, text: String) {
        try {
            FileOutputStream(file, true).use { it.write(text.toByteArray(Charsets.UTF_8)) }
        } catch (_: Exception) { }
    }

    private fun shutdownProcess() {
        handler.removeCallbacks(idleStop)
        try { stopForeground(STOP_FOREGROUND_REMOVE) } catch (_: Exception) { }
        stopSelf()
        // node::Start cannot be unwound; terminate the dedicated :engine process.
        Process.killProcess(Process.myPid())
    }

    override fun onDestroy() {
        handler.removeCallbacks(idleStop)
        super.onDestroy()
    }
}
