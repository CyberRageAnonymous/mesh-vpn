package com.cyberrage.meshvpn

import android.app.Activity
import android.content.Intent
import android.content.res.AssetManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import java.io.ByteArrayInputStream
import java.io.IOException
import java.util.concurrent.CompletableFuture

class MainActivity : Activity(), VpnConsentHost {

    private lateinit var webView: WebView
    private lateinit var meshHost: MeshHost
    private var pageLoadedOnce = false
    private var pendingVpnConsent: CompletableFuture<Boolean>? = null
    private var lastWebError: String? = null

    companion object {
        private const val TAG = "MeshWeb"
        private const val REQ_VPN = 4217
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val ASSET_BASE_URL = "https://$ASSET_HOST/"
        private const val BOOT_CHECK_DELAY_MS = 4500L
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Saved look before the page loads, so WebView doesn't flash dark on light theme.
        val (style, theme) = MeshStore.readAppearance(this)
        val lightBoot = theme == "light" || (theme == "system" &&
            (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_NO)
        val bootColor = if (lightBoot) Color.parseColor("#EDF3F8") else Color.parseColor("#05070F")

        window.setBackgroundDrawable(ColorDrawable(bootColor))
        window.statusBarColor = bootColor
        window.navigationBarColor = bootColor
        applyLightStatusBar(lightBoot)

        val root = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(bootColor)
            fitsSystemWindows = true
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(bootColor)
            fitsSystemWindows = true
            overScrollMode = View.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
        }
        root.addView(webView)
        setContentView(root)

        configureWebView(webView)

        val app = application as MeshApp
        app.controller.setConsentHost(this)
        meshHost = MeshHost(
            activity = this,
            controller = app.controller,
            evaluateJs = { js -> runOnMain { evaluateJavascriptSafe(js) } },
        )

        // Bridge goes in before the page loads, so window.MeshNative is already there.
        webView.addJavascriptInterface(meshHost, "MeshNative")
        meshHost.installEventSink()

        // Load from a fake https origin and serve assets from the APK. Vite emits
        // ES modules, and a file:// page has a null origin the WebView blocks.
        // Query carries the saved look into index.html's pre-paint script.
        webView.loadUrl("$ASSET_BASE_URL" + "index.html?style=$style&theme=$theme")
    }

    @Suppress("DEPRECATION")
    private fun applyLightStatusBar(light: Boolean) {
        val flags = window.decorView.systemUiVisibility
        window.decorView.systemUiVisibility = if (light) {
            flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
        } else {
            flags and View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR.inv()
        }
    }

    private fun configureWebView(view: WebView) {
        try {
            WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        } catch (_: Throwable) {
            // Skip debug toggle if the platform doesn't expose it.
        }

        val settings = view.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        @Suppress("DEPRECATION")
        settings.allowFileAccessFromFileURLs = false
        @Suppress("DEPRECATION")
        settings.allowUniversalAccessFromFileURLs = false
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.mediaPlaybackRequiresUserGesture = true
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.cacheMode = WebSettings.LOAD_DEFAULT

        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                return serveAppAsset(request)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                return handleUrl(request.url)
            }

            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
                return handleUrl(Uri.parse(url))
            }

            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                if (!pageLoadedOnce && isAssetUrl(url)) {
                    pageLoadedOnce = true
                    meshHost.onPageReady()
                    scheduleBootCheck()
                }
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: android.webkit.WebResourceError) {
                if (request.isForMainFrame) {
                    lastWebError = error.description?.toString()
                    Log.e(TAG, "Main frame failed: ${error.errorCode} ${error.description} (${request.url})")
                }
            }
        }

        view.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR ||
                    message.messageLevel() == ConsoleMessage.MessageLevel.WARNING
                ) {
                    lastWebError = message.message()
                    Log.w(TAG, "console ${message.messageLevel()}: ${message.message()} (${message.sourceId()}:${message.lineNumber()})")
                }
                return true
            }
        }
    }

    // WebView can't load ES modules from file://. Serve one fake https host
    // straight from assets/www so scripts, fonts and the bridge act like a
    // normal secure page.
    private fun serveAppAsset(request: WebResourceRequest): WebResourceResponse? {
        val uri = request.url ?: return null
        if (!isAssetUri(uri)) return null

        val method = request.method?.uppercase() ?: "GET"
        if (method != "GET" && method != "HEAD") {
            return emptyAssetResponse(405, "Method Not Allowed")
        }

        val rawPath = uri.encodedPath ?: "/"
        val rawRelative = if (rawPath == "/" || rawPath.isEmpty()) "index.html" else rawPath.removePrefix("/")
        val relative = try {
            Uri.decode(rawRelative)
        } catch (_: Throwable) {
            return emptyAssetResponse(404, "Not Found")
        }
        if (relative.isBlank() || relative.contains("..") || relative.startsWith("/") || relative.contains('\\')) {
            return emptyAssetResponse(404, "Not Found")
        }

        return try {
            val mime = mimeTypeFor(relative)
            val encoding = if (isTextMime(mime)) "utf-8" else null
            val headers = hashMapOf(
                "Cache-Control" to "no-cache",
                "X-Content-Type-Options" to "nosniff",
            )
            val stream = assets.open("www/$relative", AssetManager.ACCESS_STREAMING)
            if (method == "HEAD") {
                stream.close()
                WebResourceResponse(mime, encoding, 200, "OK", headers, ByteArrayInputStream(ByteArray(0)))
            } else {
                WebResourceResponse(mime, encoding, 200, "OK", headers, stream)
            }
        } catch (_: IOException) {
            emptyAssetResponse(404, "Not Found")
        }
    }

    private fun emptyAssetResponse(statusCode: Int, reason: String): WebResourceResponse {
        return WebResourceResponse(
            "text/plain",
            "utf-8",
            statusCode,
            reason,
            emptyMap<String, String>(),
            ByteArrayInputStream(ByteArray(0)),
        )
    }

    private fun mimeTypeFor(path: String): String {
        return when (path.substringAfterLast('.', "").lowercase()) {
            "html", "htm" -> "text/html"
            "js", "mjs" -> "text/javascript"
            "css" -> "text/css"
            "json" -> "application/json"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "svg" -> "image/svg+xml"
            "ico" -> "image/x-icon"
            "woff2" -> "font/woff2"
            "woff" -> "font/woff"
            "ttf" -> "font/ttf"
            "otf" -> "font/otf"
            "wasm" -> "application/wasm"
            "txt" -> "text/plain"
            else -> "application/octet-stream"
        }
    }

    private fun isTextMime(mime: String): Boolean {
        return mime.startsWith("text/") || mime == "application/json" || mime == "image/svg+xml"
    }

    private fun isAssetUri(uri: Uri): Boolean {
        return uri.scheme.equals("https", ignoreCase = true) && uri.host.equals(ASSET_HOST, ignoreCase = true)
    }

    private fun isAssetUrl(url: String): Boolean {
        return try {
            isAssetUri(Uri.parse(url))
        } catch (_: Throwable) {
            false
        }
    }

    private fun scheduleBootCheck() {
        if (!::webView.isInitialized) return
        webView.postDelayed({
            if (isFinishing || isDestroyed || !::webView.isInitialized) return@postDelayed
            webView.evaluateJavascript(
                "(function(){var r=document.getElementById('root');return r?r.childElementCount:0;})()",
            ) { value ->
                if (isFinishing || isDestroyed) return@evaluateJavascript
                if (value == "0" || value == "null") {
                    Log.e(TAG, "UI did not mount after 4.5s; last web error: ${lastWebError ?: "none"}")
                    showBootFallback()
                }
            }
        }, BOOT_CHECK_DELAY_MS)
    }

    private fun showBootFallback() {
        if (!::webView.isInitialized) return
        val script = """
            (function(){
              var root = document.getElementById('root');
              if (!root || root.childElementCount > 0 || document.getElementById('mesh-boot-fallback')) return;
              var box = document.createElement('div');
              box.id = 'mesh-boot-fallback';
              box.setAttribute('role', 'alert');
              box.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:28px;text-align:center;color:#eef4ff;background:#05070f;font-family:system-ui,sans-serif;z-index:99999;';
              var title = document.createElement('div');
              title.textContent = 'Mesh VPN could not open its interface';
              title.style.cssText = 'font-size:18px;font-weight:650;';
              var hint = document.createElement('div');
              hint.textContent = 'Close the app and open it again. If it stays like this, tell the author what your phone model is.';
              hint.style.cssText = 'font-size:14px;line-height:1.5;color:#a9b7d0;max-width:320px;';
              box.appendChild(title);
              box.appendChild(hint);
              root.appendChild(box);
            })();
        """.trimIndent()
        try {
            webView.evaluateJavascript(script, null)
        } catch (_: Throwable) {
        }
    }

    private fun handleUrl(uri: Uri): Boolean {
        if (isAssetUri(uri)) {
            return false
        }
        val url = uri.toString()
        val scheme = uri.scheme?.lowercase()
        if (scheme == "http" || scheme == "https") {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, uri))
            } catch (_: Throwable) {
                // Ignore bad external links.
            }
            return true
        }
        return true
    }

    private fun evaluateJavascriptSafe(script: String) {
        if (!::webView.isInitialized) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
            try {
                webView.evaluateJavascript(script, null)
            } catch (_: Throwable) {
                // JS can fail if a callback lands late; don't crash the app.
            }
        } else {
            try {
                webView.loadUrl("javascript:$script")
            } catch (_: Throwable) {
            }
        }
    }

    private fun runOnMain(block: () -> Unit) {
        if (mainLooper.thread == Thread.currentThread()) {
            block()
        } else {
            webView.post(block)
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
            return
        }
        // Move task to back instead of abruptly killing the tunnel UI.
        moveTaskToBack(true)
    }

    // ---- VPN consent ------------------------------------------------------

    override fun requestVpnConsent(): CompletableFuture<Boolean> {
        val future = CompletableFuture<Boolean>()
        val prepare = try {
            VpnService.prepare(this)
        } catch (_: Throwable) {
            null
        }
        if (prepare == null) {
            future.complete(true)
            return future
        }
        val inFlight = pendingVpnConsent
        if (inFlight != null && !inFlight.isDone) {
            inFlight.whenComplete { ok, _ -> future.complete(ok == true) }
            return future
        }
        pendingVpnConsent = future
        try {
            startActivityForResult(prepare, REQ_VPN)
        } catch (_: Throwable) {
            pendingVpnConsent = null
            future.complete(false)
        }
        return future
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_VPN) {
            val future = pendingVpnConsent
            pendingVpnConsent = null
            future?.complete(resultCode == RESULT_OK)
        }
    }

    override fun onDestroy() {
        val consent = pendingVpnConsent
        pendingVpnConsent = null
        if (consent != null && !consent.isDone) consent.complete(false)
        (application as? MeshApp)?.controller?.setConsentHost(null)
        if (::meshHost.isInitialized) {
            meshHost.destroy()
        }
        if (::webView.isInitialized) {
            try {
                webView.removeJavascriptInterface("MeshNative")
            } catch (_: Throwable) {
            }
            try {
                webView.stopLoading()
            } catch (_: Throwable) {
            }
            try {
                webView.webChromeClient = null
                webView.webViewClient = WebViewClient()
                (webView.parent as? ViewGroup)?.removeView(webView)
                webView.destroy()
            } catch (_: Throwable) {
            }
        }
        super.onDestroy()
    }
}
