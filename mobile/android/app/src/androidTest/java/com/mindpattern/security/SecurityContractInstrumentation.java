package com.mindpattern.security;

import android.app.Activity;
import android.app.Application;
import android.app.Instrumentation;
import android.content.ComponentName;
import android.content.Intent;
import android.content.Context;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.InsetDrawable;
import android.security.NetworkSecurityPolicy;
import android.util.TypedValue;
import android.view.ContextThemeWrapper;
import android.view.WindowManager;
import android.widget.EditText;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.json.JSONArray;

/** Platform-only security smoke tests; no account, server or journal data. */
public final class SecurityContractInstrumentation extends Instrumentation {
  private final ArrayList<String> passed = new ArrayList<>();
  private final ArrayList<String> failed = new ArrayList<>();
  private final ArrayList<String> errors = new ArrayList<>();
  private int current;

  private interface Check { void run() throws Exception; }

  private static void require(boolean condition, String message) {
    if (!condition) throw new AssertionError(message);
  }

  private void check(String name, Check body) {
    Bundle status = new Bundle();
    status.putString("class", getClass().getName());
    status.putString("test", name);
    status.putString("id", "InstrumentationTestRunner");
    status.putInt("numtests", 12);
    status.putInt("current", ++current);
    sendStatus(1, status);
    try {
      body.run(); passed.add(name); status.putString("stream", "PASS " + name + "\n"); sendStatus(0, status);
    } catch (TimeoutException error) {
      errors.add(name + ": " + error); status.putString("stack", error.toString());
      status.putString("stream", "ERROR " + name + ": " + error + "\n"); sendStatus(-1, status);
    } catch (Exception | AssertionError error) {
      failed.add(name + ": " + error); status.putString("stack", error.toString());
      status.putString("stream", "FAIL " + name + ": " + error + "\n"); sendStatus(-2, status);
    }
  }

  private Activity launchFreshActivity(Intent intent) throws Exception {
    Application application = (Application) getTargetContext().getApplicationContext();
    CountDownLatch resumed = new CountDownLatch(1);
    Activity[] observed = new Activity[1];
    Application.ActivityLifecycleCallbacks callbacks = new Application.ActivityLifecycleCallbacks() {
      @Override public void onActivityResumed(Activity activity) {
        if ("com.mindpattern.MainActivity".equals(activity.getClass().getName())) {
          observed[0] = activity; resumed.countDown();
        }
      }
      @Override public void onActivityCreated(Activity activity, Bundle state) {}
      @Override public void onActivityStarted(Activity activity) {}
      @Override public void onActivityPaused(Activity activity) {}
      @Override public void onActivityStopped(Activity activity) {}
      @Override public void onActivitySaveInstanceState(Activity activity, Bundle state) {}
      @Override public void onActivityDestroyed(Activity activity) {}
    };
    application.registerActivityLifecycleCallbacks(callbacks);
    try {
      // Each test owns an empty emulator task. A fresh launch exercises the same
      // native window with both standard and singleTask activity launch modes.
      // startActivitySync can wait indefinitely when the OS reuses a task.
      runOnMainSync(() -> getTargetContext().startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK)));
      if (!resumed.await(30, TimeUnit.SECONDS))
        throw new TimeoutException("The actual launch activity did not report a resumed lifecycle");
      return observed[0];
    } finally { application.unregisterActivityLifecycleCallbacks(callbacks); }
  }

  @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); start(); }

  private static Bitmap drawBackground(Drawable background, int[] states) {
    background.setState(states);
    background.setTint(Color.BLACK);
    background.setBounds(0, 0, 240, 96);
    Bitmap frame = Bitmap.createBitmap(240, 96, Bitmap.Config.ARGB_8888);
    background.draw(new Canvas(frame));
    return frame;
  }

  private static void checkEditorBackground(Context context, boolean enabled) {
    EditText editor = new EditText(context);
    editor.setEnabled(enabled);
    int horizontal = context.getResources().getDimensionPixelOffset(
        androidx.appcompat.R.dimen.abc_edit_text_inset_horizontal_material);
    int top = context.getResources().getDimensionPixelOffset(
        androidx.appcompat.R.dimen.abc_edit_text_inset_top_material);
    int bottom = context.getResources().getDimensionPixelOffset(
        androidx.appcompat.R.dimen.abc_edit_text_inset_bottom_material);
    Drawable line = context.getDrawable(enabled
        ? androidx.appcompat.R.drawable.abc_textfield_activated_mtrl_alpha
        : androidx.appcompat.R.drawable.abc_textfield_default_mtrl_alpha).mutate();
    Drawable expected = new InsetDrawable(line, horizontal, top, horizontal, bottom);
    Drawable actual = editor.getBackground().mutate();
    int[] states = editor.getDrawableState();
    Bitmap rendered = drawBackground(actual, states);
    Bitmap reference = drawBackground(expected, states);
    try {
      require(rendered.sameAs(reference), "Native editor drew the wrong "
          + (enabled ? "editable" : "disabled") + " underline");
      Rect padding = new Rect();
      Rect referencePadding = new Rect();
      actual.getPadding(padding);
      expected.getPadding(referencePadding);
      require(padding.equals(referencePadding), "Native editor content inset changed: " + padding);
    } finally {
      rendered.recycle();
      reference.recycle();
    }
  }

  @Override public void onStart() {
    ApplicationInfo app = getTargetContext().getApplicationInfo();
    NetworkSecurityPolicy network = NetworkSecurityPolicy.getInstance();
    check("Expo file copying works on supported Android versions", () -> {
      java.io.File source = java.io.File.createTempFile("commons-source", ".tmp", getTargetContext().getCacheDir());
      java.io.File copy = java.io.File.createTempFile("commons-copy", ".tmp", getTargetContext().getCacheDir());
      try {
        byte[] fixture = {3, 17, 29};
        org.apache.commons.io.FileUtils.writeByteArrayToFile(source, fixture);
        org.apache.commons.io.FileUtils.copyFile(source, copy);
        require(Arrays.equals(fixture, org.apache.commons.io.FileUtils.readFileToByteArray(copy)), "Copy bytes changed");
      } finally {
        source.delete();
        copy.delete();
      }
    });
    check("private application backups are disabled", () -> require((app.flags & ApplicationInfo.FLAG_ALLOW_BACKUP) == 0, "A private journal must not enable Android app backup"));
    check("platform transfer excludes all private storage domains", () -> {
      int resource = getTargetContext().getResources().getIdentifier("data_extraction_rules", "xml", app.packageName);
      try (android.content.res.XmlResourceParser parser = getTargetContext().getResources().getXml(resource)) {
        java.util.Set<String> covered = new java.util.HashSet<>();
        boolean transfer = false;
        while (parser.next() != org.xmlpull.v1.XmlPullParser.END_DOCUMENT) {
          if (parser.getEventType() == org.xmlpull.v1.XmlPullParser.START_TAG) {
            if ("device-transfer".equals(parser.getName())) transfer = true;
            if (transfer && "exclude".equals(parser.getName()) && ".".equals(parser.getAttributeValue(null, "path")))
              covered.add(parser.getAttributeValue(null, "domain"));
          } else if (parser.getEventType() == org.xmlpull.v1.XmlPullParser.END_TAG && "device-transfer".equals(parser.getName())) transfer = false;
        }
        require(covered.containsAll(Arrays.asList("root", "file", "database", "sharedpref", "external",
          "device_root", "device_file", "device_database", "device_sharedpref")), "A private storage domain can be transferred");
      }
    });
    check("journal keys require per-operation biometric authentication and invalidate on enrollment", () -> {
      android.security.keystore.KeyGenParameterSpec spec = com.mindpattern.JournalBiometrics.keySpec("policy-fixture");
      require(spec.isUserAuthenticationRequired() && spec.isInvalidatedByBiometricEnrollment(), "Journal biometric enrollment policy missing");
      require(spec.getUserAuthenticationValidityDurationSeconds() <= 0, "A reusable authentication window was configured");
      if (android.os.Build.VERSION.SDK_INT >= 30) require(spec.getUserAuthenticationType() == android.security.keystore.KeyProperties.AUTH_BIOMETRIC_STRONG, "Weak authentication type on journal key");
    });
    check("cleartext is denied outside local development hosts", () -> {
      for (String host : new String[] {"api.example.org", "localhost.example.org", "child.localhost", "child.127.0.0.1", "child.10.0.2.2", "127.0.0.2", "10.0.2.3"})
        require(!network.isCleartextTrafficPermitted(host), "Unexpected cleartext permission for " + host);
    });
    check("explicit loopback exceptions remain available", () -> {
      for (String host : new String[] {"localhost", "127.0.0.1", "::1"})
        require(network.isCleartextTrafficPermitted(host), "Local development host was blocked: " + host);
    });
    check("emulator development host is allowed only in debug", () -> require(network.isCleartextTrafficPermitted("10.0.2.2") == ((app.flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0), "The emulator host exception must track the build type"));
    check("the packaged app retains its user-facing identity", () -> {
      require("com.mindpattern".equals(getTargetContext().getPackageName()), "Unexpected installed application ID");
      require("Fathom".contentEquals(getTargetContext().getPackageManager().getApplicationLabel(app)), "App name resource did not reach the installed application");
      require(app.minSdkVersion == 24 && app.targetSdkVersion == 36, "Supported Android range changed");
    });
    check("voice recording and transport permissions are declared", () -> {
      PackageInfo info = getTargetContext().getPackageManager().getPackageInfo(app.packageName, PackageManager.GET_PERMISSIONS);
      require(info.requestedPermissions != null, "No permissions were packaged");
      require(Arrays.asList(info.requestedPermissions).contains("android.permission.INTERNET"), "Transport permission missing");
      require(Arrays.asList(info.requestedPermissions).contains("android.permission.RECORD_AUDIO"), "Optional recording permission missing");
    });
    check("the installed launcher and its activity preserve the app's Android contracts", () -> {
      PackageManager packages = getTargetContext().getPackageManager();
      Intent launch = packages.getLaunchIntentForPackage(app.packageName);
      require(launch != null && launch.getComponent() != null, "The launcher cannot resolve the app");
      ActivityInfo activity = packages.getActivityInfo(launch.getComponent(), 0);
      require(activity.exported, "An external launcher cannot open the journal");
      require(activity.launchMode == ActivityInfo.LAUNCH_SINGLE_TASK, "Reopening the journal can create a second task activity");
      int handled = ActivityInfo.CONFIG_KEYBOARD | ActivityInfo.CONFIG_KEYBOARD_HIDDEN
          | ActivityInfo.CONFIG_ORIENTATION | ActivityInfo.CONFIG_SCREEN_LAYOUT
          | ActivityInfo.CONFIG_SCREEN_SIZE | ActivityInfo.CONFIG_SMALLEST_SCREEN_SIZE | ActivityInfo.CONFIG_UI_MODE;
      require((activity.configChanges & handled) == handled, "The native journal no longer handles its configuration changes");
      require((app.flags & ApplicationInfo.FLAG_SUPPORTS_RTL) != 0, "The native journal cannot mirror right-to-left layouts");
      require("Fathom".contentEquals(activity.loadLabel(packages)), "The launcher label no longer identifies the journal");
      require(app.icon != 0, "The launcher has no application artwork");
      require("1.0.0".equals(packages.getPackageInfo(app.packageName, 0).versionName),
          "Installed version no longer matches the published app version");
    });
    check("enabled and disabled native editors draw the expected insets and underline", () -> {
      Throwable[] problem = new Throwable[1];
      runOnMainSync(() -> {
        try {
          Context theme = new ContextThemeWrapper(getTargetContext(), app.theme);
          checkEditorBackground(theme, true);
          checkEditorBackground(theme, false);
        } catch (Exception | AssertionError failure) { problem[0] = failure; }
      });
      if (problem[0] != null) throw new AssertionError("Native editor appearance changed: " + problem[0], problem[0]);
    });
    check("the real activity protects its native window and input", () -> {
      Intent launch = new Intent(Intent.ACTION_MAIN).setComponent(new ComponentName(app.packageName, "com.mindpattern.MainActivity")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      Activity activity = launchFreshActivity(launch);
      require(activity != null, "The installed launch activity did not start");
      try {
        java.lang.reflect.Method registration = activity.getClass().getDeclaredMethod("getMainComponentName");
        registration.setAccessible(true);
        require("MindPattern".equals(registration.invoke(activity)),
            "The native launcher component does not match the JavaScript root");
        final Throwable[] windowFailure = new Throwable[1];
        runOnMainSync(() -> {
          try {
          require((activity.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE) != 0, "The journal window can be captured");
          require((activity.getWindow().getAttributes().softInputMode & WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST) == WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE, "The keyboard must resize the native editor window");
          TypedValue background = new TypedValue();
          require(activity.getTheme().resolveAttribute(android.R.attr.editTextBackground, background, true), "Text input background is unavailable");
          require(background.resourceId != 0 && "rn_edit_text_material".equals(activity.getResources().getResourceEntryName(background.resourceId)), "The native text-input theme was not applied");
          } catch (Exception | AssertionError error) {
            // Report a failed window contract on the instrumentation thread;
            // an assertion escaping the UI thread terminates the test process.
            windowFailure[0] = error;
          }
        });
        if (windowFailure[0] != null) throw new AssertionError("Native window contract failed", windowFailure[0]);
      } finally { runOnMainSync(activity::finish); }
    });
    Bundle results = new Bundle();
    results.putInt("passed", passed.size()); results.putInt("failed", failed.size()); results.putInt("errors", errors.size());
    results.putString("passedChecks", new JSONArray(passed).toString());
    results.putString("failedChecks", new JSONArray(failed).toString());
    results.putString("errorChecks", new JSONArray(errors).toString());
    results.putString("stream", "AndroidSecurityContracts: " + passed.size() + " passed, " + failed.size() + " failed, " + errors.size() + " errors\n");
    finish(failed.isEmpty() && errors.isEmpty() ? Activity.RESULT_OK : Activity.RESULT_CANCELED, results);
  }
}
