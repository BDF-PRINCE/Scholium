# The reader page calls these through addJavascriptInterface; R8 must keep their names.
-keepclassmembers class com.scholium.app.reader.ReaderBridge {
    @android.webkit.JavascriptInterface <methods>;
}
