# Keep native bridge names used by WebView JS.
-keepclassmembers class com.cyberrage.meshvpn.MeshHost {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class go.** { *; }
-keep class libv2ray.** { *; }
-keep class hev.htproxy.** { *; }
