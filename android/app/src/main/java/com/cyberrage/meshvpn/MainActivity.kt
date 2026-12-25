package com.cyberrage.meshvpn

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import java.util.concurrent.CompletableFuture

class MainActivity : Activity(), VpnConsentHost {

    private lateinit var webView: WebView
    private lateinit var meshHost: MeshHost
    private var pageLoadedOnce = false
    private var pendingVpnConsent: CompletableFuture<Boolean>? = null

    companion object {
        private const val REQ_VPN = 4217
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(Color.parseColor("#05070F"))
            fitsSystemWindows = true
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(Color.parseColor("#05070F"))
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

        // I install the bridge before loading so the page never sees a missing native object.
        webView.addJavascriptInterface(meshHost, "MeshNative")
        meshHost.installEventSink()

        webView.loadUrl("file:///android_asset/www/index.html")
    }

    private fun configureWebView(view: WebView) {
        try {
            WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        } catch (_: Throwable) {
            // I skip debug toggling if the flag isn't available for some reason.
        }

        val settings = view.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = true
        settings.allowContentAccess = false
        @Suppress("DEPRECATION")
        settings.allowFileAccessFromFileURLs = false
        @Suppress("DEPRECATION")
        settings.allowUniversalAccessFromFileURLs = false
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.mediaPlaybackRequiresUserGesture = true
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.cacheMode = WebSettings.LOAD_DEFAULT

        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                return handleUrl(request.url)
            }

            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
                return handleUrl(Uri.parse(url))
            }

            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                if (!pageLoadedOnce && url.startsWith("file:///android_asset/")) {
                    pageLoadedOnce = true
                    meshHost.onPageReady()
                }
            }
        }

        view.webChromeClient = object : WebChromeClient() {
            // I keep this minimal and avoid logging console messages in release.
        }
    }

    private fun handleUrl(uri: Uri): Boolean {
        val url = uri.toString()
        if (url.startsWith("file:///android_asset/")) {
            return false
        }
        val scheme = uri.scheme?.lowercase()
        if (scheme == "http" || scheme == "https") {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, uri))
            } catch (_: Throwable) {
                // I ignore bad external links instead of crashing the activity.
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
                // I swallow JS evaluation errors so a late callback can't take down the app.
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
        // I move the task back instead of killing the tunnel UI abruptly.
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
