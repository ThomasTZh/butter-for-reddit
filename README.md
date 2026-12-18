# Butter for Reddit

Butter is a single-purpose Android app that reads reddit.com inside Mozilla's GeckoView engine, the
same engine Firefox for Android uses. It keeps Reddit's own website as the interface and adds the
real uBlock Origin, a declutter skin, media cards that never crop, inline video, its own gallery and
player, and native saving to the phone. It is a personal, source-built project for one test phone, it
does not reimplement Reddit, and it is not affiliated with Reddit, Inc. or Mozilla.

| Home feed | Post body and comments | Inline video |
|---|---|---|
| ![Home feed cards](docs/screenshots/feed-cards.png) | ![Post body and comments](docs/screenshots/post-body.png) | ![Inline video playing](docs/screenshots/inline-video-playing.png) |

More captures: [feed card](docs/screenshots/feed-card.png), [gallery with dots](docs/screenshots/gallery-dots.png),
[post page](docs/screenshots/post-page.png), [fullscreen viewer](docs/screenshots/viewer.png),
[fullscreen player](docs/screenshots/player.png), [settings](docs/screenshots/settings.png). These are full
device frames: the v0.3 captures are 1080x2400 and the two v0.3.1 showcase captures (home feed and post body)
are 864x1939 as supplied. **Redaction disclosure:** neutral strips mask Reddit's top app bar on the feed and
video captures, Reddit's top app bar plus its sticky post header on the post-page and gallery captures, the
four subreddit header rows on the home-feed showcase (a home feed lists the account's subscriptions), and on
the post-body showcase the top app bar (account avatar and notification badge, with Butter's close cross drawn
on top of it), the post author's username line and the commenters' avatars and usernames; no post content,
picture, video, body text, comment text, title or vote/comment count is cropped or altered. Unmasked originals
are kept by the maintainers for audit and are not included in this repository. The [screenshot note](docs/screenshots/README.md) names each
subreddit and records the redaction and privacy handling.

## Purpose

Reddit's mobile web page is heavy and noisy in a plain browser: promoted posts, app-install prompts,
sidebars and a media presentation that crops pictures. Butter puts one persistent GeckoView around
reddit.com, removes that noise with a small WebExtension skin, blocks ads and trackers with the real
uBlock Origin, and replaces Reddit's feed and post media with a calmer card, its own fullscreen
viewer and its own player. Everything else, including navigation, votes, comments, login and account
preferences, stays Reddit's own.

The gap this project fills is narrow by design: a focused Android client for one site, with no
analytics, no account of its own and no server. It is published as source and debug APKs for people
who want to build the same thing or check how it behaves.

## Features

- **One engine, one site.** GeckoView `153.0.20260810162159` renders reddit.com; every other link
  opens in the phone's browser, and `redd.it` / `reddit.app.link` stay in the app.
- **Real uBlock Origin.** The pinned, unmodified uBlock Origin `1.77.4` XPI is bundled and installed
  into the Gecko profile; promoted and suggested posts disappear against a measured baseline.
- **Declutter skin.** A WebExtension removes promoted/suggested content, sidebars, the awards tray,
  cookie consent, the app-install sheet and the comments-page ad, and applies calmer reading
  typography without replacing Reddit's own interface.
- **Media cards that never crop.** Feed and post media render as cards whose box follows the
  picture's or video's real shape at full card width. Nothing is cropped and no blank band is left;
  only when a tall media exceeds 80% of the viewport is the box capped and the leftover filled with
  a soft blurred copy of the media, still uncropped.
- **Inline video that stays full quality.** Reddit's signed HLS stream plays in the card with a
  bounded retry on a fresh signed URL before any fallback; the fallback ladder uses the
  full-resolution permutations, never the 96 px preview. One inline video autoplays at a time,
  muted, and only when Reddit's own account preference allows it.
- **Inline video that loads with the feed.** Visible and near cards start metadata preload when
  the card is built, and later cards as soon as they come within about 600 px of the viewport;
  the most visible card starts its HLS attempt at build instead of on first play, and a card
  that is already warming reuses that request as attempt 1. "Loading video…" appears only after
  300 ms without a ready picture and hides as soon as metadata with the poster or the first frame
  arrives; "Still loading video…" is gone and Retry belongs to real errors only. On the test
  phone 20 feed cards reached their first frame in 0 ms median / 192 ms worst after becoming
  visible, faster than the fullscreen player on the same posts (262 ms median, 510 ms worst).
- **A sound note that never blocks the video.** The note appears only when the inline stream has
  no usable audio (the video-only fallback) and sound therefore needs the fullscreen player. It is
  a small "Sound opens fullscreen" toast in the bottom-left corner that fades after about 2.5 s
  and never sits over the picture; tapping it or the mute control opens the fullscreen player.
  Normal HLS streams with audio, and the full-resolution fallbacks whose stream carries audio,
  show no note at all.
- **Long-press menus that follow the real target.** A long press reports the pressed element
  from the page: a video offers Download video with sound, a link opens a dialog with Open in
  browser, Copy link and Cancel, an image offers Save image or Copy link, and plain text shows
  nothing. The old blanket "post has a video so offer download" behaviour is gone.
- **Crossposted media sits under its title.** Reddit's hidden aspect-ratio box no longer reserves
  height above the card; the media starts directly under the embedded title with a 4 px gap.
- **Background music is respected.** Muted playback no longer takes audio focus, so music keeps
  playing; unmuting the player takes focus and pauses music. Inline unmute still mixes with music
  because GeckoView offers no focus control for page media.
- **Updating time indicator.** The card's top-right badge shows the duration at rest and
  elapsed / duration once the card has played or been seeked; it freezes while paused and resets per
  video.
- **Own gallery and player.** Tap a picture for Butter's fullscreen viewer (paging, zoom, save);
  double-tap an inline video for the native player (DASH/HLS with sound, seek, mute, double-tap
  skip, download).
- **Post overlays that keep the feed alive.** Posts open in a native overlay; Back returns to the
  same feed and scroll without a reload.
- **Two app settings, live.** Sound (quiet by default) and text size (four levels). Autoplay, NSFW
  visibility and blur are Reddit's own account preferences.
- **Adaptive launcher icon** generated from the hand-drawn butter-toast-cat artwork credited below.
- **Version 0.3.1** (`versionCode` 6), released; v0.3 (`1a3815a5`, `versionCode` 5) and earlier releases remain available as GitHub Releases. The skin reports 0.3.1 from both its manifest and content script.

## What it is not

- Not a native Reddit client and not a reimplementation of Reddit. Reddit's website does the
  rendering, navigation and interaction.
- Not a general-purpose browser: only reddit.com and its subdomains stay in the app.
- Not a Play Store app. Releases are source builds and GitHub release APKs.
- Not anonymous: it keeps a Gecko profile with cookies so a Reddit login survives restarts. It has
  no analytics, no account of its own and no server.
- Not affiliated with, endorsed by, or sponsored by Reddit, Inc. or Mozilla. "Reddit" is a trademark
  of Reddit, Inc.; "Mozilla", "Firefox" and "Gecko" are trademarks of the Mozilla Foundation.

## Limitations

- `arm64-v8a` only; Android 8.0 (API 26) or newer.
- Debug-signed builds; one test phone (ASUS Zenfone 10, Android 15) is the only device the project
  was verified on. The APK is roughly 110 MB because it carries the Gecko engine.
- When HLS is refused, the inline card falls back to Reddit's full-resolution progressive MP4
  (which carries audio and can be unmuted inline) and finally the video-only 96 px preview; only
  that video-only case needs the fullscreen player for sound. A small "Sound opens fullscreen"
  toast in the bottom-left corner says so for about 2.5 s, and the mute control opens the player;
  normal HLS and audio-bearing fallbacks never show it. A small number of HLS masters can be
  refused by Reddit's CDN for a short time; the full-resolution fallback covers that case and is
  documented rather than hidden.
- Only one inline video autoplays at a time (the most visible card). Link posts and post-body
  markdown media keep Reddit's presentation; the card covers image, gallery and video posts.
- Download and save controls exist only in the fullscreen overlay, never inline.
- Autoplay, NSFW blur and show/hide NSFW are Reddit's account settings; Butter cannot start media
  Reddit blocks or reveal content Reddit hides. Password plus 2FA login is verified; Google SSO and
  passkeys are not.
- No push notifications and no offline reading.
- Replying is out of scope; Reddit's composer is untouched.
- Some media shapes are fixture-verified rather than device-verified; the measured-results table
  below reports only checks that actually ran.
- One sweep observation in the acceptance run: 1 of 196 valid cold-start first-card sweeps dropped a
  92.4 ms frame (not reproducible; the repeat run was clean at 33.7 ms maximum, and all 100 normal
  sweeps were clean). It is reported rather than rounded to zero.

## Reproduction environment

Verified on:

| Item | Value |
|---|---|
| Phone | ASUS Zenfone 10 (`ASUS_AI2302`), Android 15 (SDK 35), 1080x2400 at 440 dpi (CSS 396x814 portrait, 838x348 landscape) |
| Engine | GeckoView `153.0.20260810162159` (Firefox engine 153.0.4) |
| Build | JDK 17, Gradle 9.6.0 wrapper, Android Gradle plugin 9.5.3, Kotlin 2.5.0, compileSdk 37, targetSdk 35, minSdk 26 |
| ABIs | `arm64-v8a` |
| Release build under test | versionName `0.3.1`, versionCode `6`; APK sha256 `1d5d4a97c7992f0fa7444814ec38f82a9df03c888dd1d0121065e2843cd3981d` |

## Build

You need a JDK 17, an Android SDK with platform 37 and build-tools 36, and the Gradle wrapper that
ships here. One build at a time:

```bash
./gradlew :app:assembleDebug
```

The output is `app/build/outputs/apk/debug/app-debug.apk`. The build copies `skin/` into the app
assets before merging, so skin changes are pure asset edits. Notes on toolchain versions, the
GeckoView pin, logging and troubleshooting are in [docs/BUILD.md](docs/BUILD.md).

## Releases

Prebuilt debug-signed APKs are attached to the GitHub Releases: v0.1, v0.2, v0.2.1, v0.2.2, v0.3 and
v0.3.1. The source tree in this repository is the v0.3.1 source with a fresh single-commit history.
Older release binaries were built from their own historical source trees; their corresponding source
is available from the maintainer on request, as stated in those release notes.

## Install and run

```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -n io.github.thomastzh.butter/.MainActivity
```

The app opens Reddit's home feed every launch. Log in on Reddit's own page; the session persists in
the Gecko profile. Debug builds also enable GeckoView remote debugging on the device and log the
skin's lines under `ButterConsole` and `GeckoConsole`.

## Layout

| Path | Contents |
|---|---|
| `app/` | Android app: activities, GeckoView host, overlays, viewer, player, downloader, settings |
| `skin/` | the WebExtension skin: content script, rules, cleanup CSS, manifest, background page |
| `gradle/` | version catalog and Gradle wrapper |
| `assets/icon/`, `icon/` | release icon assets, the artist credit (`CREDIT.md`), and the original hand-drawn artwork |
| `docs/screenshots/` | the curated captures used in this README |
| `docs/BUILD.md` | toolchain, build, install and troubleshooting notes |
| `keystore/` | the committed debug signing key (password `android`, alias `androiddebugkey`) |
| `LICENSE`, `NOTICE`, `THIRD_PARTY.md` | the code licence and third-party notices |

## Measured results

All rows below were measured on the release build named above, except the rows explicitly marked as
v0.3 prior-release history. The full acceptance record and raw captures are kept by the maintainers
and are intentionally not part of this repository.

| Check | Result |
|---|---|
| v0.3.1 sound note | 10/10 device: normal HLS and audio-bearing fallback show no note; video-only fallback shows the corner hint for 2.7 s; mute and note taps open the player |
| v0.3.1 long-press menus | 15/15 device: video download 13.1 MB with sound; link dialog opens the browser and copies; image saves; text shows nothing; feed and overlay cases included |
| v0.3.1 inline video startup | 20/20 cards, visible to first frame median 0 ms, worst 200 ms, 19/20 warm before visible; overlay player median 309 ms, worst 466 ms; 0 stuck loading over a ready poster |
| v0.3.1 crosspost layout | 30/30 on three video, one gallery and one image crosspost: title to card gap 4 px, mount to card 0, no crop |
| v0.3.1 audio focus | 7/7: muted inline and muted player keep background music playing with zero focus requests; unmute requests focus and pauses music; mute abandons it |
| v0.3.1 sweep | 100 cold-start and 100 normal sweeps, zero clunk |
| v0.3 prior release: video reliability, 20 cards | 18 on HLS; 2 full-resolution progressive fallbacks after Reddit's CDN returned HTTP 403 on the HLS master; 0 low-resolution previews; 0 stuck loading |
| v0.3 prior release: forced HLS failure | healthy HLS card forced to a dead source retried 3/3 and fell back to a full-resolution progressive permutation (480x756), note shown, no spinner |
| v0.3 prior release: time indicator | duration at rest, elapsed/duration while playing, frozen on pause, updated on seek, per-video duration and reset; 15/16 live checks, the one failure being a probe race explained in the record, fixture 33/33 |
| v0.3 prior release: no crop / no blank space | 127/127 device checks across feed and post pages, wide/square/tall/crosspost/gallery/video, portrait and landscape, with the viewer comparison; both user-reported layouts reproduced as before/after |
| v0.3 prior release: sweep | 196 valid cold-start first-card sweeps (195 clean, one 92.4 ms frame gap, repeat run clean at 33.7 ms max) plus 100/100 clean normal-card sweeps; every pointer on the card, no dropped pointer, no shift or re-render in a gesture window |
| v0.3 prior release: v0.2.2 regression | cold start, gallery overlay and Back, post overlay one Back, scroll, media, font size, toast matrix, autoplay ON and OFF, NSFW/gallery reveal, settings rows via the launcher shortcut, storage backend: pass |
| v0.3 prior release: offline fixtures on the same skin bytes | no-crop 201/201 portrait and 210/210 landscape; time indicator 33/33; video 11/11; v0.2.2 cards 179/179, 181/181, 28/28; autoplay 45/45 |

## Acknowledgements

- **Launcher icon artwork: Dr Ham Hamster.** The butter-toast-cat drawing is hand-drawn by
  Dr Ham Hamster and used with her permission. The artwork and the icon assets derived from it are
  **not** covered by the project's GPL-3.0-only code licence; see
  [THIRD_PARTY.md](THIRD_PARTY.md) and [assets/icon/CREDIT.md](assets/icon/CREDIT.md).
- **uBlock Origin** by Raymond Hill and contributors, bundled unmodified at version 1.77.4.
- **GeckoView / Gecko** by Mozilla and contributors, used as an unmodified Maven dependency.
- **AndroidX, Media3, Coil, Kotlin** and their contributors, used as unmodified libraries.

## References

- GeckoView: <https://mozilla.github.io/geckoview/> and <https://github.com/mozilla/geckoview>
- uBlock Origin: <https://github.com/gorhill/uBlock>
- Android Media3: <https://developer.android.com/media/media3>
- Reddit: <https://www.reddit.com/>

## Licences

- The code and skin in this repository are licensed under **GPL-3.0-only**; see [LICENSE](LICENSE).
- The launcher icon artwork is **not** GPL-licensed; it is used with the artist's permission. See
  [THIRD_PARTY.md](THIRD_PARTY.md).
- Third-party components and their licences are listed in [NOTICE](NOTICE) and
  [THIRD_PARTY.md](THIRD_PARTY.md).
- Butter is not affiliated with Reddit, Inc. or Mozilla; trademarks remain with their owners.
