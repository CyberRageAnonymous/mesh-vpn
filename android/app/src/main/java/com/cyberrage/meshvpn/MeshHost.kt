package com.cyberrage.meshvpn

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import org.json.JSONObject
import java.lang.ref.WeakReference

// I keep the bridge small so the web UI only talks to the controller through one narrow door.
class MeshHost(
    activity: Activity,
    private val controller: MeshController,
    private val evaluateJs: (String) -> Unit,
) {
    private val activityRef = WeakReference(activity)
    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    private var pageReady = false

    private val pendingLock = Any()
    private val pendingResolves = ArrayList<Pair<String, String>>()

    @JavascriptInterface
    fun postMessage(json: String) {
        // I hand the raw JSON to the controller and route the response back on the main thread.
        controller.submitRaw(json) { id, responseJson ->
            deliverResolve(id, responseJson)
        }
    }

    fun installEventSink() {
        controller.setEventSink { eventJson ->
            val activity = activityRef.get() ?: return@setEventSink
            if (activity.isDestroyed || activity.isFinishing) return@setEventSink
            postToMain {
                // I drop events until the page is ready so I don't call into a half-loaded WebView.
                if (!pageReady) return@postToMain
                evaluateJs("window.__meshEvent(${JSONObject.quote(eventJson)})")
            }
        }
    }

    fun clearEventSink() {
        controller.setEventSink(null)
    }

    fun onPageReady() {
        postToMain {
            pageReady = true
            flushPendingResolves()
            // I push the current state right away so the UI doesn't sit in a fake default state.
            val state = try {
                controller.stateEventJson()
            } catch (_: Throwable) {
                "{\"type\":\"state\",\"state\":{\"status\":\"disconnected\"}}"
            }
            evaluateJs("window.__meshEvent(${JSONObject.quote(state)})")
            try {
                controller.autoConnect()
            } catch (_: Throwable) {
                // I don't let an auto-connect hiccup break the page load.
            }
        }
    }

    fun destroy() {
        pageReady = false
        clearEventSink()
        synchronized(pendingLock) {
            pendingResolves.clear()
        }
    }

    private fun deliverResolve(id: String, responseJson: String) {
        val activity = activityRef.get() ?: return
        if (activity.isDestroyed || activity.isFinishing) return
        postToMain {
            if (!pageReady) {
                synchronized(pendingLock) {
                    pendingResolves.add(id to responseJson)
                }
                return@postToMain
            }
            evaluateJs("window.__meshResolve(${JSONObject.quote(id)}, ${JSONObject.quote(responseJson)})")
        }
    }

    private fun flushPendingResolves() {
        val batch: List<Pair<String, String>> = synchronized(pendingLock) {
            if (pendingResolves.isEmpty()) return
            val copy = ArrayList(pendingResolves)
            pendingResolves.clear()
            copy
        }
        for ((id, responseJson) in batch) {
            evaluateJs("window.__meshResolve(${JSONObject.quote(id)}, ${JSONObject.quote(responseJson)})")
        }
    }

    private fun postToMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }
}
