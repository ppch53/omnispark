# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
# omni-native plugin: loaded reflectively by class name from the Rust side,
# commands dispatched reflectively, @InvokeArg classes deserialized by Jackson
-keep class io.qzz.ppch.omnispark.OmniNativePlugin { *; }
-keep class io.qzz.ppch.omnispark.RegisterHandlerArgs { *; }
-keep class io.qzz.ppch.omnispark.DismissSheetArgs { *; }
-keep class io.qzz.ppch.omnispark.VaultWriteArgs { *; }
-keep class io.qzz.ppch.omnispark.OmniNativeBridge { *; }
-keep class io.qzz.ppch.omnispark.ProcessTextSession { *; }
-keepclassmembers class io.qzz.ppch.omnispark.* {
    @app.tauri.annotation.Command <methods>;
}
