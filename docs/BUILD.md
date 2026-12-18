# Build, install and debug

Butter is a standard Android Gradle project. This note covers the toolchain, the build, install and
the debug logging used during development and acceptance. Product context is in the
[README](../README.md); third-party versions are in [THIRD_PARTY.md](../THIRD_PARTY.md).

## Toolchain

| Item | Value |
|---|---|
| Android SDK | platform `android-37.0`, build-tools `36.0.0`; set `sdk.dir` in `local.properties` or `ANDROID_HOME` |
| JDK | 17 (the Gradle wrapper selects an available JDK 17; no environment variables are required) |
| Gradle | 9.6.0 via the wrapper |
| Android Gradle plugin | 9.5.3 |
| Kotlin | 2.5.0 (pinned on the buildscript classpath; AGP 9 uses its built-in Kotlin) |
| compileSdk / targetSdk / minSdk | 37 / 35 / 26 |
| GeckoView | `153.0.20260810162159` from `https://maven.mozilla.org/maven2/` |
| ABIs | `arm64-v8a` only |

The exact library versions are in [`gradle/libs.versions.toml`](../gradle/libs.versions.toml). The
GeckoView pin is deliberate: every acceptance-relevant behaviour was verified on 153. A later engine
bump needs its own verification pass and, for compileSdk 37.2, a workspace-local SDK (see the
`compileSdkMinor` note in the root build file).

## Build

One build at a time. The wrapper copies `skin/` into the app assets before assets are merged, so skin
changes are pure asset edits:

```bash
./gradlew :app:assembleDebug
```

Output: `app/build/outputs/apk/debug/app-debug.apk`, roughly 110 MB because it carries the Gecko
engine for `arm64-v8a`.

The debug build is signed with the committed development key at `keystore/debug.keystore`
(store/key password `android`, alias `androiddebugkey`) so `adb install -r` upgrades keep app data
across rebuilds. This is a debug signing key, not a release credential; it is deliberately published
with the development tree. Replace it with your own key for anything beyond local development.

The root build file caps the Gradle heap at 3 GB because the GeckoView artifact is large. If the
build fails on a read-only `$HOME`, point `GRADLE_USER_HOME` at a writable directory; the wrapper also
does this automatically when `$HOME/.gradle` is not writable.

## Install and run

```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -n io.github.thomastzh.butter/.MainActivity
```

Debug builds enable GeckoView remote debugging on the device. To drive the app from a host, forward
the engine's abstract socket:

```bash
adb forward tcp:9222 localabstract:io.github.thomastzh.butter/firefox-debugger-socket
```

Every shell invocation that uses the forward must establish it in the same process; the adb server
dies with the shell. The app also honours a small set of debug intent extras used by the test rigs
(`butter_url` to open a URL, `butter_ts` with a freshness stamp, `butter_settings64` to apply a
settings JSON, and the debug-only reddit.com data reset in the v0.3 build). These extras only work in
debug builds inside the freshness window and are not part of the product surface.

## Logging

Page console output goes to logcat under `GeckoConsole`; the skin prefixes its own lines with
`[butter]`. Native lines use `ButterConsole`. Useful filters:

```bash
adb logcat -s GeckoConsole ButterConsole | grep -a '\[butter\]'
adb logcat -d | grep -a 'page.stop\|skin.install\|video.card'
```

GeckoView 153 no longer exposes `GeckoSession.ConsoleDelegate`; debug builds get page console output
through `GeckoRuntimeSettings.consoleOutput(true)` instead.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `SDK location not found` | set `sdk.dir` in `local.properties` or export `ANDROID_HOME` with platform 37 and build-tools 36 |
| Gradle writes fail under `$HOME` | set `GRADLE_USER_HOME` to a writable directory |
| `adb` says no devices | enable wireless/USB debugging on the phone; on wireless adb re-read the current port after a reboot |
| Login page stays blank for scripted input | Reddit's own automation challenge can render black for adb-driven taps; a human tap in the app works. Butter does not bypass it |
| Inline video shows "Sound opens fullscreen" | Reddit's CDN refused the signed HLS master (HTTP 403 for a short cache period); the card used the full-resolution video-only fallback. Retry or open the fullscreen player for sound |
| The APK is ~110 MB | expected: the Gecko engine for `arm64-v8a` is most of it |
