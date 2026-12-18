# Third-party components and credits

Butter's own code and skin are licensed under **GPL-3.0-only** (see [LICENSE](LICENSE)). This file
lists the third-party components the app links against or bundles, their licences and sources, and
the one third-party artwork used by the project. The detailed notices, including the GPL source
offer, are in [NOTICE](NOTICE).

The release described here is Butter **v0.3.1** (`versionName 0.3.1`, `versionCode 6`, build
`1d5d4a97…3981d`). All libraries are used unmodified; none is patched or rebuilt by this project.

## Libraries

| Component | Version | Licence | Role | Source |
|---|---|---|---|---|
| GeckoView (Mozilla) | `153.0.20260810162159` | MPL-2.0 | the browser engine that renders reddit.com; `arm64-v8a` native libraries and `omni.ja` come from this artifact | <https://github.com/mozilla/geckoview> · <https://maven.mozilla.org/maven2/org/mozilla/geckoview/geckoview/153.0.20260810162159/> |
| uBlock Origin (Raymond Hill and contributors) | `1.77.4`, AMO-signed XPI, sha256 `5ffd52b8…4b74a` | GPL-3.0 | ad and tracker blocking; bundled unmodified and installed into the Gecko profile | <https://github.com/gorhill/uBlock/releases/tag/1.77.4> |
| AndroidX Media3 | `1.10.1` | Apache-2.0 | fullscreen player (ExoPlayer DASH/HLS) and video+audio muxing for downloads | <https://github.com/androidx/media> |
| AndroidX Activity | `1.13.0` | Apache-2.0 | activity base and back-press dispatcher | <https://github.com/androidx/androidx> |
| AndroidX ViewPager2 | `1.1.0` | Apache-2.0 | paging in the native gallery viewer | <https://github.com/androidx/androidx> |
| AndroidX SwipeRefreshLayout | `1.1.0` | Apache-2.0 | pull-to-refresh container | <https://github.com/androidx/androidx> |
| Coil | `2.7.0` | Apache-2.0 | image loading in the gallery viewer | <https://github.com/coil-kt/coil> |
| Kotlin standard library | `2.5.0` | Apache-2.0 | runtime for the app's Kotlin code | <https://github.com/JetBrains/kotlin> |
| JUnit | `4.13.2` | EPL-1.0 | unit tests only, not shipped in the APK | <https://junit.org/junit4/> |

The versions are pinned in [`gradle/libs.versions.toml`](gradle/libs.versions.toml). The Apache-2.0
licence texts of the AndroidX libraries ship inside the APK under `META-INF/androidx/*/LICENSE.txt`.
GeckoView's MPL-2.0 source is available from the upstream links above; Butter does not modify it.
uBlock Origin's complete corresponding source is the upstream `1.77.4` tag.

## Launcher icon artwork — not GPL

The Butter launcher icon is derived from a **hand-drawn artwork by Dr Ham Hamster**.

- **Artist:** Dr Ham Hamster.
- **Original:** `icon/butterIcon.jpg` (2048 x 2048 hand-drawn butter-toast-cat; PNG data in a file
  named `.jpg`), included unmodified in this repository for provenance; sha256
  `2d6983344d20334225e372406619d6056d685303e4e87a87ddf420427e7acd0f`.
- **Permission:** the artwork is used with the artist's permission.
- **Licence:** the artwork is **not** covered by the project's GPL-3.0-only licence. The permission
  covers the original drawing and the icon assets derived from it in `assets/icon/` and
  `app/src/main/res/mipmap-*`. Reusing the artwork outside this project needs the artist's
  permission.
- **Credit:** Dr Ham Hamster is credited by name in the [README](README.md) acknowledgements, in this
  file and in the release notes. The credit is part of the project's required attribution, not an
  optional acknowledgement.

## Trademarks and affiliation

Butter is not affiliated with, endorsed by, or sponsored by Reddit, Inc. or Mozilla. "Reddit" is a
trademark of Reddit, Inc.; "Mozilla", "Firefox" and "Gecko" are trademarks of the Mozilla Foundation.
The app's label and icon use no Reddit marks; Reddit's wordmark and interface are rendered live from
reddit.com.
