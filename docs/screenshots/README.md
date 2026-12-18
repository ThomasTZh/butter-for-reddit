# Screenshots

Full-device captures from Butter on the test phone (ASUS Zenfone 10, signed-in account).
Two sets are kept here; every image is a complete frame and nothing is cropped or resized.

- **v0.3** (release candidate build `1a3815a5…78c6`, version 0.3 / versionCode 5):
  1080 x 2400 adb captures with the status bar included. Files: `feed-card.png`,
  `gallery-dots.png`, `inline-video-idle.png`, `inline-video-playing.png`, `post-page.png`,
  `viewer.png`, `player.png`, `settings.png`.
- **v0.3.1 showcase captures** supplied by the user for the repository: 864 x 1939 full
  frames as shared, with no status bar in frame. Files: `feed-cards.png` (home feed) and
  `post-body.png` (post body and comments).

## Redaction disclosure

The v0.3 captures are full screens. One element is masked in post-processing: a neutral
strip covers **Reddit's top app bar** on the feed and video captures, and **Reddit's top
app bar plus its sticky post header** on the post-page and gallery captures. The sticky
post header carries the post author's name, avatar and the subreddit Join button, which
are the only ways to open a post full screen. No post content, picture, video, title,
vote/comment count or Butter UI is cropped or altered.

Why not avoid it by scrolling: the app bar is fixed on feed pages (it stays at the top at
any scroll position) and the post header is sticky on post pages, so neither can be
scrolled out of frame. Cropping the image was ruled out; masking only the chrome keeps the
full screen and the unmasked originals are kept by the maintainers for audit and are not
included in this repository (with a record of the masked rectangles and original rects).
The redaction is disclosed in the README captions.

The two v0.3.1 showcase captures were censored with the same neutral strip fill
(RGB 11, 11, 12):

- `feed-cards.png` is the signed-in account's home feed. Full-width strips cover the four
  subreddit header rows (community icon, subreddit name, relative time and overflow menu),
  because the set of communities in a home feed is the account's subscription list. No
  post title, body text, link, thumbnail, video frame or vote/comment count is altered.
- `post-body.png` is an open r/cats post. Strips cover Reddit's top app bar (the account's
  own avatar and the orange "1" notification badge; Butter's close cross is drawn on top
  of that avatar and is covered by the same strip), the post author's username line, and
  each commenter's avatar and username line. The r/cats community icon and name, title,
  `Video - OC` tag, whole video frame, body text, counts, flairs and all comment text stay
  visible. No identifying fragment is left in frame.
- Neither capture contains a status bar: the band above and below the content is a single
  flat colour in both files, so there is no status-bar time to censor. The feed capture has
  no own avatar, username or notification badge in frame; the post capture has no own
  username.
- Every mask rectangle, with the measured bounding box of each identifying element and the
  source/output hashes, is kept by the maintainers alongside the originals. Both published
  PNGs contain only `IHDR`, `IDAT` and `IEND` chunks: EXIF (capture date, Android build,
  ImageUniqueID) is stripped; the unpublished originals keep theirs.

Everything else is privacy by content and scroll position: the v0.3 posts were chosen from
generic subreddits, the page was scrolled so the post's own credit bar, the next post's
credit bar and the comment usernames stay outside the frame, and the native viewer, player
and settings screens contain no Reddit chrome at all. The v0.3.1 captures are two
user-supplied frames: the feed's post titles and text are ordinary public posts and the
post-body capture is a public r/cats video post, with only the identifying chrome masked.

## Files

| file | what it shows | source | why the source is generic |
|---|---|---|---|
| `feed-card.png` | inline video card on the feed: title, whole 9:16 video, time badge, action counts | r/interestingasfuck, "The common kestrel…" | r/interestingasfuck is a large general-interest media community (animals, machines, places), SFW-moderated; a nature video with no personal content |
| `gallery-dots.png` | gallery card with slide dots, title, actions | r/pics, "Not the best, but my favourites from another year of learning! [OC]" | r/pics is one of Reddit's largest general-purpose photo communities: open subject, SFW-moderated, not tied to this account |
| `inline-video-idle.png` | the card paused: frozen 0:08 / 0:55 clock, play glyph, mute | r/interestingasfuck, same kestrel post | same general media community |
| `inline-video-playing.png` | the card playing: 0:10 / 0:55 clock advancing, no play glyph | r/interestingasfuck, same kestrel post | same |
| `post-page.png` | post page: title, whole picture, vote/comment counts | r/pics, "[OC] Burrowing Owls near Salton, CA" | same general photo community |
| `viewer.png` | Butter's fullscreen gallery viewer (1/2, Save) | r/pics, "[OC] I grew a Giant Sequoia tree" | same; the viewer shows only the picture and Butter's own chrome |
| `player.png` | Butter's fullscreen player | r/interestingasfuck, kestrel video | same; the player shows only the video and Butter's own chrome |
| `settings.png` | Butter settings | Butter app | app-only screen, no Reddit identity |
| `feed-cards.png` | v0.3.1 home feed: inline video card playing above text and link cards | Reddit home feed: r/TooAfraidToAsk, r/LifeProTips, r/technology, r/AskUK (the four header rows are masked) | four large general-interest communities; the subreddit rows are masked because a home feed lists the account's subscriptions, and the visible posts are ordinary public text, link and video posts |
| `post-body.png` | v0.3.1 post body: r/cats video, Video - OC body text, counts and three comments | r/cats, "is this an annoyed tail flip?" (Video - OC) | r/cats is one of Reddit's largest general-interest communities, SFW-moderated; a public cat video and text, with the author and commenter identities masked |

The viewer, player and settings images are unchanged full-screen captures: they have no
Reddit chrome and therefore no redaction. The feed, gallery, video, post-page, feed-cards
and post-body images carry the disclosed neutral strips.

Original unmasked captures are kept by the maintainers and are not part of this
repository. Each redacted file maps to its original and its masked rectangles in the
maintainers' redaction records.

## Best candidates for the README (2-3)

The two v0.3.1 showcase captures and the v0.3 inline-video shot are featured at the top of
the README:

1. `feed-cards.png` - the home feed in one full frame: a playing inline video card above
   text and link cards, with the four subscription rows masked.
2. `post-body.png` - a complete post body in one full frame: title, Video - OC tag, whole
   video, body text, counts and the first three comments, with author chrome masked.
3. `inline-video-playing.png` - the v0.3 inline card at 1080 x 2400 with the live
   elapsed/duration clock; `feed-card.png` and `inline-video-idle.png` are the still and
   paused companions.
