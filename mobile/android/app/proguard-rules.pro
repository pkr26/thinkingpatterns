# Preserve class names for reflective React Native lookups and readable release crash reports.
-dontobfuscate

# The React bridge resolves native modules and view managers by name.
-keep class com.facebook.react.** { *; }
-keep interface com.facebook.react.** { *; }
-dontwarn com.facebook.react.**

# Keep the app classes the merged manifest and React bridge load by name.
-keep class com.mindpattern.** { *; }

# Autolinked native modules the bridge talks to by registered name.
# (react-native-health is iOS-only — no Android classes to keep.)
-keep class io.invertase.notifee.** { *; }
-keep class com.oblador.keychain.** { *; }

# WorkManager and Notifee initialize these Room-generated databases via
# reflection. Room's consumer rule retains the class names.
-keepclassmembers class androidx.work.impl.WorkDatabase_Impl {
    public <init>();
}
-keepclassmembers class app.notifee.core.database.NotifeeCoreDatabase_Impl {
    public <init>();
}
