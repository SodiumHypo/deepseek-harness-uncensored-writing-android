package dev.dshuport.app

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class MainActivity : Activity() {
    companion object {
        private const val REQ_FILE_CHOOSER = 1001
        private const val REQ_CREATE_DOCUMENT = 1002
        private const val REQ_POST_NOTIFICATIONS = 1003

        // Best-effort compatibility shim for old system WebViews (Chromium < 116/119 and the
        // ES2025/2026 helpers PDF.js uses: Uint8Array toHex/toBase64/fromBase64, Promise.try,
        // Math.sumPrecise, RegExp.escape, Response.bytes). No-op on modern WebViews; the supported
        // floor remains Chromium >= 116.
        private val WEBVIEW_SHIM = """
            (function(){
              if(typeof Promise.withResolvers!=='function'){Promise.withResolvers=function(){var r,j;var p=new Promise(function(a,b){r=a;j=b});return{promise:p,resolve:r,reject:j}};}
              if(typeof Promise.try!=='function'){Promise.try=function(fn){var args=[].slice.call(arguments,1);return new Promise(function(resolve){resolve(fn.apply(undefined,args));});};}
              if(typeof AbortSignal!=='undefined'&&typeof AbortSignal.any!=='function'){AbortSignal.any=function(signals){var c=new AbortController();for(var i=0;i<signals.length;i++){var s=signals[i];if(s.aborted){c.abort(s.reason);break;}(function(sig){s.addEventListener('abort',function(){c.abort(sig.reason)},{once:true})})(s);}return c.signal;};}
              if(typeof Uint8Array!=='undefined'){
                if(typeof Uint8Array.prototype.toHex!=='function'){Uint8Array.prototype.toHex=function(){var s='';for(var i=0;i<this.length;i++){var h=this[i].toString(16);s+=h.length===1?'0'+h:h;}return s;};}
                if(typeof Uint8Array.prototype.toBase64!=='function'){Uint8Array.prototype.toBase64=function(){var s='';for(var i=0;i<this.length;i+=0x8000){s+=String.fromCharCode.apply(null,this.subarray(i,i+0x8000));}return btoa(s);};}
                if(typeof Uint8Array.fromBase64!=='function'){Uint8Array.fromBase64=function(str){var bin=atob(String(str));var out=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);return out;};}
                if(typeof Uint8Array.fromHex!=='function'){Uint8Array.fromHex=function(str){var s=String(str);var out=new Uint8Array(s.length>>1);for(var i=0;i<out.length;i++)out[i]=parseInt(s.substr(i*2,2),16);return out;};}
              }
              if(typeof Math.sumPrecise!=='function'){Math.sumPrecise=function(values){var sum=0,c=0;var it=values[Symbol.iterator]();for(var step=it.next();!step.done;step=it.next()){var x=step.value;var t=sum+x;if(Math.abs(sum)>=Math.abs(x)){c+=(sum-t)+x;}else{c+=(x-t)+sum;}sum=t;}return sum+c;};}
              if(typeof RegExp.escape!=='function'){RegExp.escape=function(str){return String(str).replace(/[.*+?^\x24{}()|[\]\\]/g,function(m){return '\\'+m;});};}
              if(typeof Map!=='undefined'&&typeof Map.prototype.getOrInsertComputed!=='function'){Map.prototype.getOrInsert=function(k,v){if(this.has(k))return this.get(k);this.set(k,v);return v;};Map.prototype.getOrInsertComputed=function(k,fn){if(this.has(k))return this.get(k);var v=fn(k);this.set(k,v);return v;};}
              if(typeof WeakMap!=='undefined'&&typeof WeakMap.prototype.getOrInsertComputed!=='function'){WeakMap.prototype.getOrInsert=function(k,v){if(this.has(k))return this.get(k);this.set(k,v);return v;};WeakMap.prototype.getOrInsertComputed=function(k,fn){if(this.has(k))return this.get(k);var v=fn(k);this.set(k,v);return v;};}
              if(typeof URL!=='undefined'&&typeof URL.parse!=='function'){URL.parse=function(url,base){try{return new URL(url,base);}catch(e){return null;}};}
              if(typeof Response!=='undefined'&&typeof Response.prototype.bytes!=='function'){Response.prototype.bytes=function(){return this.arrayBuffer().then(function(b){return new Uint8Array(b);});};}
            })();
        """.trimIndent()
    }

    private lateinit var webView: WebView
    private lateinit var statusView: TextView
    private lateinit var rootLayout: FrameLayout
    private var popupContainer: FrameLayout? = null
    private var popupWebView: WebView? = null
    private var fileChooserCallback: WebChromeClient.FileChooserParams? = null
    private var fileChooserResult: android.webkit.ValueCallback<Array<Uri>>? = null
    private var pendingDownloadUrl: String? = null
    private var loadedUrl: String? = null
    private var receiverRegistered = false
    private val io = Executors.newSingleThreadExecutor()
    private val uiHandler = Handler(Looper.getMainLooper())
    private var retryCount = 0

    // If the engine process dies before publishing its URL (e.g. a native crash on start), the
    // service never reports back; retry a few times so EngineService can switch to its exec
    // fallback and the user does not have to tap anything.
    private val retryTick = object : Runnable {
        override fun run() {
            if (loadedUrl == null && readUrlFile() == null && retryCount < 6 && !isFinishing && !isDestroyed) {
                retryCount++
                android.util.Log.i("DSHUportWeb", "engine not ready yet, retry #$retryCount")
                startEngine()
            }
        }
    }

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                EngineService.ACTION_URL -> {
                    val url = intent.getStringExtra(EngineService.EXTRA_URL)
                    if (!url.isNullOrEmpty()) loadEngineUrl(url)
                }
                EngineService.ACTION_STATE -> {
                    val state = intent.getStringExtra(EngineService.EXTRA_STATE).orEmpty()
                    if (state.startsWith("error") || state.startsWith("exited")) {
                        showStatus("引擎已停止（$state）\n点击此处重试", retry = true)
                    } else if (state == "starting") {
                        showStatus("正在启动引擎…", retry = false)
                    } else if (state == "fallback-exec") {
                        showStatus("正在以兼容模式启动引擎…", retry = false)
                    }
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false)
        }
        rootLayout = FrameLayout(this)
        val root = rootLayout
        root.setBackgroundColor(android.graphics.Color.parseColor("#FF151517"))
        webView = WebView(this)
        root.addView(webView, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        statusView = TextView(this).apply {
            textSize = 16f
            gravity = Gravity.CENTER
            setPadding(48, 48, 48, 48)
            setOnClickListener {
                if (it.tag == true) {
                    startEngine()
                }
            }
        }
        root.addView(statusView, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
                v.setPadding(0, bars.top, 0, bars.bottom)
            } else {
                @Suppress("DEPRECATION")
                v.setPadding(0, insets.systemWindowInsetTop, 0, insets.systemWindowInsetBottom)
            }
            insets
        }
        setContentView(root)
        configureWebView()
        showStatus("正在启动引擎…", retry = false)
        requestNotificationPermissionIfNeeded()
        startEngine()
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
                android.content.pm.PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), REQ_POST_NOTIFICATIONS)
            }
        }
    }

    private fun applyWebSettings(settings: WebSettings) {
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.setSupportMultipleWindows(true)
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.textZoom = 100
    }

    private fun configureWebView() {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        applyWebSettings(webView.settings)

        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                if (url != null && url.startsWith("http://127.0.0.1")) {
                    view?.evaluateJavascript(WEBVIEW_SHIM, null)
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                android.util.Log.i("DSHUportWeb", "page finished: $url")
                if (url != null && url.startsWith("http")) statusView.visibility = View.GONE
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                if (request?.isForMainFrame == true) {
                    showStatus("页面加载失败：${error?.description ?: ""}", retry = false)
                }
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: android.webkit.ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                fileChooserResult?.onReceiveValue(null)
                fileChooserResult = filePathCallback
                fileChooserCallback = fileChooserParams
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    if (fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                    val accept = fileChooserParams?.acceptTypes?.filter { it.isNotBlank() }
                    if (!accept.isNullOrEmpty()) {
                        type = if (accept.size == 1) accept[0] else "*/*"
                        putExtra(Intent.EXTRA_MIME_TYPES, accept.toTypedArray())
                    }
                }
                return try {
                    @Suppress("DEPRECATION")
                    startActivityForResult(intent, REQ_FILE_CHOOSER)
                    true
                } catch (e: ActivityNotFoundException) {
                    fileChooserResult = null
                    fileChooserCallback = null
                    false
                }
            }

            override fun onConsoleMessage(consoleMessage: android.webkit.ConsoleMessage?): Boolean {
                if (consoleMessage != null) {
                    android.util.Log.i("DSHUportWeb", "${consoleMessage.messageLevel()} ${consoleMessage.sourceId()}:${consoleMessage.lineNumber()} ${consoleMessage.message()}")
                }
                return true
            }

            override fun onCreateWindow(
                view: WebView?, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message?
            ): Boolean {
                val msg = resultMsg ?: return false
                val transport = msg.obj as? WebView.WebViewTransport ?: return false
                // Real popup surface: DeepSeek account sign-in uses window.open('about:blank')
                // and then navigates that popup to the authorization page; the main app WebView
                // must stay mounted so the account stream can update it after the callback.
                val popup = openPopupWebView()
                transport.webView = popup
                msg.sendToTarget()
                return true
            }
        }
        webView.setDownloadListener(DownloadListener { url, _, contentDisposition, mimeType, _ ->
            startDownload(url, contentDisposition, mimeType)
        })
    }

    /** Opens a full-size popup WebView over the app with a small close affordance. */
    private fun openPopupWebView(): WebView {
        closePopup()
        val container = FrameLayout(this).apply {
            setBackgroundColor(android.graphics.Color.parseColor("#FF151517"))
        }
        val popup = WebView(this)
        applyWebSettings(popup.settings)
        popup.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                android.util.Log.i("DSHUportWeb", "popup page started: $url")
                if (url != null && url.startsWith("http")) {
                    view?.evaluateJavascript(WEBVIEW_SHIM, null)
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                android.util.Log.i("DSHUportWeb", "popup page finished: $url")
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                if (request?.isForMainFrame == true) {
                    android.util.Log.w("DSHUportWeb", "popup load failed: ${request.url} ${error?.description ?: ""}")
                }
            }
        }
        popup.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(consoleMessage: android.webkit.ConsoleMessage?): Boolean {
                if (consoleMessage != null) {
                    android.util.Log.i("DSHUportWeb", "popup console ${consoleMessage.messageLevel()} ${consoleMessage.sourceId()}:${consoleMessage.lineNumber()} ${consoleMessage.message()}")
                }
                return true
            }

            override fun onCloseWindow(window: WebView?) {
                closePopup()
            }
        }
        popup.setDownloadListener(DownloadListener { url, _, contentDisposition, mimeType, _ ->
            startDownload(url, contentDisposition, mimeType)
        })
        val closeButton = TextView(this).apply {
            text = "关闭"
            textSize = 15f
            setTextColor(android.graphics.Color.WHITE)
            setBackgroundColor(0xB3333333.toInt())
            setPadding(36, 18, 36, 18)
            setOnClickListener { closePopup() }
        }
        container.addView(popup, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        container.addView(closeButton, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.TOP or Gravity.END).apply { setMargins(24, 24, 24, 24) })
        rootLayout.addView(container, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        popupContainer = container
        popupWebView = popup
        return popup
    }

    private fun closePopup() {
        val p = popupWebView
        popupWebView = null
        val c = popupContainer
        popupContainer = null
        if (c != null) {
            try { rootLayout.removeView(c) } catch (_: Exception) { }
        }
        if (p != null) {
            try { p.stopLoading(); p.destroy() } catch (_: Exception) { }
        }
    }

    private fun startEngine() {
        showStatus("正在启动引擎…", retry = false)
        // Drop a stale URL from a previous engine process so the WebView never loads a dead port.
        File(filesDir, "run/web-url.txt").delete()
        loadedUrl = null
        val intent = Intent(this, EngineService::class.java).setAction(EngineService.ACTION_START)
        try {
            startForegroundService(intent)
        } catch (t: Throwable) {
            showStatus("无法启动引擎服务：${t.message}", retry = true)
            return
        }
        uiHandler.removeCallbacks(retryTick)
        if (retryCount < 6) uiHandler.postDelayed(retryTick, 8000L)
    }

    private fun readUrlFile(): String? {
        val file = File(filesDir, "run/web-url.txt")
        if (!file.isFile) return null
        return file.readText().trim().takeIf { it.startsWith("http") }
    }

    private fun loadEngineUrl(url: String) {
        if (loadedUrl == url) {
            statusView.visibility = View.GONE
            return
        }
        loadedUrl = url
        retryCount = 0
        uiHandler.removeCallbacks(retryTick)
        statusView.visibility = View.GONE
        webView.loadUrl(url)
    }

    private fun showStatus(text: String, retry: Boolean) {
        statusView.text = text
        statusView.tag = retry
        statusView.visibility = View.VISIBLE
    }

    override fun onStart() {
        super.onStart()
        if (!receiverRegistered) {
            val filter = IntentFilter().apply {
                addAction(EngineService.ACTION_URL)
                addAction(EngineService.ACTION_STATE)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("DEPRECATION")
                registerReceiver(receiver, filter)
            }
            receiverRegistered = true
        }
        val url = readUrlFile()
        if (url != null) loadEngineUrl(url)
        val svc = Intent(this, EngineService::class.java).setAction(EngineService.ACTION_ACTIVITY_FOREGROUND)
        try { startService(svc) } catch (_: Exception) { }
    }

    override fun onStop() {
        super.onStop()
        uiHandler.removeCallbacks(retryTick)
        if (receiverRegistered) {
            try { unregisterReceiver(receiver) } catch (_: Exception) { }
            receiverRegistered = false
        }
        if (!isChangingConfigurations) {
            val svc = Intent(this, EngineService::class.java).setAction(EngineService.ACTION_ACTIVITY_BACKGROUND)
            try { startService(svc) } catch (_: Exception) { }
        }
    }

    override fun onDestroy() {
        uiHandler.removeCallbacks(retryTick)
        closePopup()
        io.shutdown()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (popupWebView != null) {
            closePopup()
            return
        }
        if (this::webView.isInitialized && webView.canGoBack()) webView.goBack() else {
            @Suppress("DEPRECATION")
            super.onBackPressed()
        }
    }

    private fun suggestedFileName(url: String, contentDisposition: String?, mimeType: String?): String {
        val cd = contentDisposition ?: ""
        val quoted = Regex("filename=\"([^\"]+)\"").find(cd)?.groupValues?.get(1)
        val bare = Regex("filename=([^;]+)").find(cd)?.groupValues?.get(1)?.trim()
        if (!quoted.isNullOrBlank()) return quoted
        if (!bare.isNullOrBlank()) return bare
        val path = Uri.parse(url).lastPathSegment
        if (!path.isNullOrBlank()) return path
        val ext = when {
            mimeType?.contains("json") == true -> ".json"
            mimeType?.contains("markdown") == true -> ".md"
            mimeType?.contains("text/plain") == true -> ".txt"
            else -> ".bin"
        }
        return "download$ext"
    }

    private fun startDownload(url: String, contentDisposition: String?, mimeType: String?) {
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            Toast.makeText(this, "暂不支持下载该类型链接：${url.take(32)}", Toast.LENGTH_SHORT).show()
            return
        }
        pendingDownloadUrl = url
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = if (mimeType.isNullOrBlank()) "application/octet-stream" else mimeType
            putExtra(Intent.EXTRA_TITLE, suggestedFileName(url, contentDisposition, mimeType))
        }
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(intent, REQ_CREATE_DOCUMENT)
        } catch (e: ActivityNotFoundException) {
            pendingDownloadUrl = null
            Toast.makeText(this, "无法打开保存位置选择器", Toast.LENGTH_SHORT).show()
        }
    }

    private fun downloadToUri(url: String, target: Uri) {
        val userAgent = webView.settings.userAgentString
        val cookie = CookieManager.getInstance().getCookie(url)
        io.execute {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(url).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 15_000
                    readTimeout = 120_000
                    instanceFollowRedirects = true
                    setRequestProperty("User-Agent", userAgent)
                    if (!cookie.isNullOrEmpty()) setRequestProperty("Cookie", cookie)
                }
                val code = conn.responseCode
                if (code !in 200..299) throw IllegalStateException("HTTP $code")
                contentResolver.openOutputStream(target)?.use { out ->
                    conn.inputStream.use { input -> input.copyTo(out) }
                } ?: throw IllegalStateException("无法写入目标文件")
                runOnUiThread { Toast.makeText(this, "已保存", Toast.LENGTH_SHORT).show() }
            } catch (t: Throwable) {
                runOnUiThread { Toast.makeText(this, "下载失败：${t.message}", Toast.LENGTH_LONG).show() }
            } finally {
                conn?.disconnect()
            }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            REQ_FILE_CHOOSER -> {
                val callback = fileChooserResult
                fileChooserResult = null
                val params = fileChooserCallback
                fileChooserCallback = null
                if (callback == null) return
                if (resultCode != Activity.RESULT_OK || data == null) {
                    callback.onReceiveValue(null)
                    return
                }
                val uris = ArrayList<Uri>()
                val clip = data.clipData
                if (clip != null) {
                    for (i in 0 until clip.itemCount) uris.add(clip.getItemAt(i).uri)
                } else {
                    data.data?.let { uris.add(it) }
                }
                callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
                @Suppress("UNUSED_VARIABLE") val unused = params
            }
            REQ_CREATE_DOCUMENT -> {
                val url = pendingDownloadUrl
                pendingDownloadUrl = null
                if (resultCode == Activity.RESULT_OK && data?.data != null && url != null) {
                    val uri = data.data!!
                    try {
                        contentResolver.takePersistableUriPermission(
                            uri, Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                        )
                    } catch (_: Exception) { }
                    downloadToUri(url, uri)
                }
            }
        }
    }
}
