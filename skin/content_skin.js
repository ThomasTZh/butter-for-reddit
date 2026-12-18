/*
 * Butter skin - content script (M3c).
 *
 * Injected at document_start on *://*.reddit.com/* by the bundled WebExtension.
 *
 *   1. Rule engine. Fetch rules.json through the background relay, turn every
 *      rule into one CSS declaration per selector (primary first, then the
 *      fallback selectors), mark matched elements with data-butter-* and log
 *      the applied rule ids. A MutationObserver re-applies the engine to every
 *      subtree Reddit adds, so lazy content and single-page navigation work.
 *   2. NSFW. Reddit's own account preferences own NSFW blur and reveal as well
 *      as show/hide (v0.2.1d); the skin never blurs, chips or reveals NSFW
 *      media and leaves Reddit's rendering alone.
 *   3. Media guard. Every video the skin can see stays muted until the user
 *      taps it. Reddit's own autoplay (its account preference) may play, but
 *      muted, so there is no audible autoplay anywhere.
 *   4. Hard gate. The "Get the best of Reddit in the app" bottom sheet is a
 *      modal injected about 30 s after load that also locks body scrolling.
 *      It is hidden by the CSS safety net and by the rule engine; this script
 *      releases body.rpl-scroll-lock and logs which strategy fired.
 *   5. Settings. The Butter switches and the four-level text size live in the
 *      app; this script asks for them on boot through the background relay and
 *      re-polls while the page is visible, so sound, blur and text size change
 *      without a reload. Text size is applied as one CSS variable plus a
 *      marker attribute on <html>; cleanup.css owns every font rule. It also
 *      injects the "App settings" row into Reddit's own user menu.
 *   6. Comment media (v0.2c). A start tap on a comment image opens Butter's
 *      gallery viewer and a tap on a comment GIF/video sends the explicit stream
 *      to Butter's player, instead of Reddit's lightbox or inline player.
 *   7. Comment GIF autoplay (v0.2d). GIF-like comment media plays muted and
 *      looping while at least half visible, pauses off screen or when the page
 *      is hidden, and is capped to a few simultaneous players.
 *   8. Gallery sweep (v0.2o). Inline gallery tracks are dragged in place with
 *      pointer events, snap by distance or velocity, and swallow the click a
 *      drag would otherwise deliver to the overlay opener.
 *   9. Inline video (v0.2p). Post media videos toggle in place on a tap, open
 *      the fullscreen player on a double tap, let Reddit's own autoplay run
 *      muted (v0.2.1b) and show only a fading progress line while the sound
 *      follows the sound setting after the tap.
 *   10. Surface media (v0.2n). Feed card pictures sit under the post-link
 *      overlay, so the media under the tap point is resolved and routed to the
 *      gallery/player; post-body markdown images and videos are routed too,
 *      while link-post previews keep Reddit's link behaviour.
 *   11. Discovery. Debug-only (opt-in): logs candidate element chains for new
 *      Reddit surfaces so rules can be written from real markup.
 *
 * Logging contract (GeckoView 153 has no ConsoleDelegate): content-script
 * console lines reach logcat under the "Isolated Web Content" tag, the
 * background page under "GeckoConsole", the app under "ButterConsole". Filter
 * all of them with:  scripts/adb.sh logcat -d | grep -a '\[butter'
 *
 * Debug flag: default is DEFAULT_DEBUG (false in M3b). Override per origin with
 * ?butter_debug=1 / ?butter_debug=0, remembered in localStorage as
 * "butter.debug". Debug turns on discovery and click logging; the badge stays
 * off (SHOW_MARKER) unless deliberately enabled.
 */
(function () {
  "use strict";

  if (window.__butterSkinBooted) {
    return;
  }
  window.__butterSkinBooted = true;

  var VERSION = "0.3.1";
  var PREFIX = "[butter]";
  var DISCOVER_PREFIX = "[butter:discover]";

  var MARKER_ID = "butter-skin-marker";
  var STYLE_ID = "butter-skin-rules";
  var ATTR_RULE = "data-butter-rule";
  var ATTR_HIDDEN = "data-butter-hidden";
  var ATTR_STYLED = "data-butter-styled";
  var MENU_ROW_ATTR = "data-butter-menu-row";
  var DEBUG_KEY = "butter.debug";
  var SWEEP_DIAG_KEY = "butter.sweep";
  var GALLERY_DIAG_KEY = "butter.gallery";

  /* The bottom sheet that blocks the feed. Only the configured-xpromo prefix
   * is matched: the full id carries the mweb3x experiment name. */
  var PANEL_SHEET_SELECTORS = [
    "div.rpl-bottom-sheet.configured-xpromo",
    "[id^=\"configured-xpromo\"] div.rpl-bottom-sheet",
    "[id^=\"configured-xpromo\"]"
  ];
  var PANEL_HOST_SELECTOR = "configured-xpromo-modal, [data-xpromo-view-san^=\"xpromo|view\"]";
  var PANEL_TEXT_HINTS = [
    "get the best of reddit in the app",
    "get the reddit app"
  ];
  var SCROLL_LOCK_CLASS = "rpl-scroll-lock";

  /* M3b ships quiet: no discovery logging and no badge. The URL parameter and
   * localStorage still switch debug on for a discovery session. */
  var DEFAULT_DEBUG = false;

  var FLUSH_DELAY_MS = 40;
  /* Upper bound on newly added top-level subtrees processed per flush. Reddit
   * hydration can add thousands of nested nodes in one batch; scanning each of
   * them separately is quadratic and used to freeze the content process. */
  var MAX_ROOTS_PER_FLUSH = 120;
  var DISCOVERY_MAX_LINES = 600;
  var DISCOVERY_TEXT_BUDGET = 60000;
  var DISCOVERY_MAX_CANDIDATE_ELEMENTS = 200;
  var DISCOVERY_MAX_CHAIN_DEPTH = 10;
  var DISCOVERY_MAX_WALK = 6000;
  /* M3b: the badge is an opt-in debugging aid, not product UI. */
  var SHOW_MARKER = false;

  /* Text that only an app-install prompt (or the open-in-app pill) carries. */
  var PANEL_HINTS = [
    "get the best of reddit in the app",
    "get the best of reddit",
    "open in app",
    "open the app",
    "get the app",
    "get the reddit app",
    "reddit in the app",
    "continue in app",
    "scan the qr code",
    "download the app",
    "use the app"
  ];

  /* Attribute hooks a mobile app prompt is likely to carry. */
  var CANDIDATE_SELECTOR = [
    "shreddit-app-promo",
    "shreddit-app-promo-banner",
    "shreddit-app-install",
    "[id*=\"xpromo\" i]",
    "[class*=\"xpromo\" i]",
    "[data-testid*=\"xpromo\" i]",
    "[data-testid*=\"get-app\" i]",
    "[data-testid*=\"install\" i]",
    "[data-testid*=\"app-\" i]",
    "[id*=\"app-install\" i]",
    "[class*=\"app-install\" i]",
    "[id*=\"get-app\" i]",
    "[class*=\"get-app\" i]",
    "[aria-label*=\"app\" i]",
    "faceplate-tracker[noun*=\"app\" i]",
    "[id*=\"recommend\" i]",
    "[class*=\"recommend\" i]",
    "[data-testid*=\"recommend\" i]",
    "shreddit-recommendations",
    "shreddit-feed-carousel",
    "shreddit-carousel",
    "[id*=\"sidebar\" i]",
    "[class*=\"sidebar\" i]",
    "[data-testid*=\"sidebar\" i]",
    "shreddit-about",
    "[id*=\"about\" i]",
    "[class*=\"about\" i]",
    "[id*=\"award\" i]",
    "[class*=\"award\" i]",
    "[data-testid*=\"award\" i]",
    "[id*=\"banner\" i]",
    "[class*=\"banner\" i]",
    "[data-testid*=\"banner\" i]",
    "[id*=\"consent\" i]",
    "[class*=\"consent\" i]",
    "[nsfw]",
    "[is-nsfw]",
    "[data-nsfw]",
    "[over_18]",
    "[over-18]",
    "[is-not-brand-safe]",
    "shreddit-blurred-container",
    "shreddit-async-loader",
    "shreddit-player",
    "shreddit-player-2",
    "shreddit-comments-page-ad",
    "shreddit-ad-post"
  ].join(",");
  /* Attribute names that mark mature content or a modal; logged on any element. */
  var MATURE_ATTRIBUTE_RE = /(^|[-_])(nsfw|mature|over[-_]?18|adult)([-_]|$)|is-not-brand-safe/i;

  var api = typeof browser !== "undefined" && browser.runtime ? browser : null;

  /* v0.2e text size. The app sends the level id plus the numeric factor (it is
   * the single source of truth for both, see ButterFontSize); the content
   * script mirrors the ids so a reply from an older app still normalizes. The
   * numeric factor is written to the --butter-font-scale CSS variable and the
   * level id to html[data-butter-font-scale]; cleanup.css scopes every font
   * rule to that attribute, so the default level applies no override. */
  var FONT_SCALE_ATTR = "data-butter-font-scale";
  var FONT_SCALE_VAR = "--butter-font-scale";
  var FONT_LEVELS = {
    small: 0.9,
    "default": 1,
    large: 1.15,
    extra_large: 1.3
  };
  var FONT_SCALE_MIN = 0.85;
  var FONT_SCALE_MAX = 1.35;

  var SETTINGS_DEFAULTS = {
    playSound: false,
    fontSize: "default",
    fontScale: 1
  };

  var state = {
    debug: false,
    sweepDiag: false,
    galleryDiag: false,
    settings: SETTINGS_DEFAULTS,
    settingsSignature: "",
    rules: [],
    compiled: [],
    css: "",
    markerEl: null,
    styleEl: null,
    fontProbeDumped: false,
    discovery: {
      lines: 0,
      textBudget: DISCOVERY_TEXT_BUDGET,
      candidateElements: 0,
      budgetLogged: false,
      capLogged: false,
      seen: Object.create(null)
    }
  };

  var pendingNodes = [];
  var pendingSet = new Set();
  var flushTimer = 0;
  var documentObserver = null;
  var documentElementWaiters = [];

  /* --- logging ------------------------------------------------------------ */

  function log() {
    var parts = Array.prototype.slice.call(arguments);
    try {
      console.info(PREFIX + " " + parts.join(" "));
    } catch (error) {
      /* console is always present in Gecko; a throw here must not break the skin */
    }
  }

  function logWarn() {
    var parts = Array.prototype.slice.call(arguments);
    try {
      console.warn(PREFIX + " " + parts.join(" "));
    } catch (error) {}
  }

  function logError() {
    var parts = Array.prototype.slice.call(arguments);
    try {
      console.error(PREFIX + " " + parts.join(" "));
    } catch (error) {}
  }

  function logDiscover() {
    if (!state.debug) {
      return;
    }
    if (state.discovery.lines >= DISCOVERY_MAX_LINES) {
      if (!state.discovery.capLogged) {
        state.discovery.capLogged = true;
        console.info(PREFIX + " discovery cap reached lines=" + state.discovery.lines);
      }
      return;
    }
    state.discovery.lines++;
    var parts = Array.prototype.slice.call(arguments);
    try {
      console.info(DISCOVER_PREFIX + " " + parts.join(" "));
    } catch (error) {}
  }

  function describeError(error) {
    if (!error) {
      return "unknown";
    }
    if (error.message) {
      return error.message;
    }
    return String(error);
  }

  function truncate(value, max) {
    if (typeof value !== "string") {
      return "";
    }
    if (value.length <= max) {
      return value;
    }
    return value.slice(0, max) + "...";
  }

  /* --- debug flag --------------------------------------------------------- */

  function readDebugFlag() {
    try {
      var params = new URLSearchParams(window.location.search);
      var param = params.get("butter_debug");
      if (param === "1" || param === "0") {
        try {
          window.localStorage.setItem(DEBUG_KEY, param);
        } catch (storageError) {}
        return param === "1";
      }
      var stored = null;
      try {
        stored = window.localStorage.getItem(DEBUG_KEY);
      } catch (storageError) {
        stored = null;
      }
      if (stored === "0") {
        return false;
      }
      if (stored === "1") {
        return true;
      }
    } catch (error) {
      /* a page that blocks storage still gets DEFAULT_DEBUG */
    }
    return DEFAULT_DEBUG;
  }

  /* Separate opt-in for the v0.2.2c gallery trace: `?butter_gallery=1` logs one
   * line per drag/commit/settle with the real gesture timing, so the device
   * trial matrix can quote durations without turning on discovery noise. */
  function readGalleryDiagFlag() {
    try {
      var params = new URLSearchParams(window.location.search);
      var param = params.get("butter_gallery");
      if (param === "1" || param === "0") {
        try {
          window.localStorage.setItem(GALLERY_DIAG_KEY, param);
        } catch (storageError) {}
        return param === "1";
      }
      var stored = null;
      try {
        stored = window.localStorage.getItem(GALLERY_DIAG_KEY);
      } catch (storageError) {
        stored = null;
      }
      if (stored === "1") {
        return true;
      }
      if (stored === "0") {
        return false;
      }
    } catch (error) {
      /* storage blocked: off */
    }
    return false;
  }

  function galleryDiag(message) {
    /* The page can flip the trace on for a measured session without a reload
     * (device trial rigs cannot touch extension storage). */
    var pageFlag = false;
    try {
      pageFlag = document.documentElement &&
        document.documentElement.hasAttribute("data-butter-gallery-diag");
    } catch (error) {
      pageFlag = false;
    }
    if (!state.galleryDiag && !pageFlag) {
      return;
    }
    log("gallery.diag " + message);
  }

  /* Separate opt-in for the v0.2.1c sweep trace: `?butter_sweep=1` keeps the
   * per-frame detail available for a gallery investigation without turning on
   * the discovery logging (which floods logcat during a drag matrix). */
  function readSweepDiagFlag() {
    try {
      var params = new URLSearchParams(window.location.search);
      var param = params.get("butter_sweep");
      if (param === "1" || param === "0") {
        try {
          window.localStorage.setItem(SWEEP_DIAG_KEY, param);
        } catch (storageError) {}
        return param === "1";
      }
      var stored = null;
      try {
        stored = window.localStorage.getItem(SWEEP_DIAG_KEY);
      } catch (storageError) {
        stored = null;
      }
      if (stored === "1") {
        return true;
      }
      if (stored === "0") {
        return false;
      }
    } catch (error) {
      /* storage blocked: off */
    }
    return false;
  }

  /* --- extension messaging ------------------------------------------------ */

  function sendToBackground(message) {
    if (!api) {
      return Promise.reject(new Error("extension API unavailable"));
    }
    return Promise.resolve()
      .then(function () {
        return api.runtime.sendMessage(message);
      })
      .catch(function (error) {
        /* Surface "Receiving end does not exist" and invalidated-context
         * errors instead of an unhandled rejection. */
        throw new Error(describeError(error));
      });
  }

  function loadRules() {
    return sendToBackground({ type: "butter.get_rules" }).then(
      function (payload) {
        if (payload && !Array.isArray(payload) && payload.error) {
          throw new Error(payload.error);
        }
        if (!Array.isArray(payload)) {
          throw new Error("rules payload is not an array: " + typeof payload);
        }
        return payload;
      }
    );
  }

  function sendNative(payload) {
    return sendToBackground({ type: "butter.native", payload: payload }).then(
      function (reply) {
        if (reply && reply.error) {
          throw new Error(reply.error);
        }
        return reply;
      }
    );
  }

  /* --- rule engine -------------------------------------------------------- */

  function compileRules(rawRules) {
    var compiled = [];
    if (!Array.isArray(rawRules)) {
      return compiled;
    }
    rawRules.forEach(function (rule) {
      if (!rule || typeof rule.selector !== "string" || !rule.selector) {
        logWarn("rule skipped: missing selector id=" + (rule && rule.id ? rule.id : "?"));
        return;
      }
      var action = null;
      if (rule.action === "hide") {
        action = "hide";
      } else if (rule.action === "style") {
        action = "style";
      }
      if (!action) {
        logWarn("rule skipped: action must be hide|style id=" + (rule.id || "?"));
        return;
      }
      if (action === "style" && (typeof rule.css !== "string" || !rule.css)) {
        logWarn("rule skipped: style action needs css id=" + (rule.id || "?"));
        return;
      }
      var selectors = [rule.selector];
      if (typeof rule.fallback === "string" && rule.fallback) {
        selectors.push(rule.fallback);
      } else if (Array.isArray(rule.fallback)) {
        rule.fallback.forEach(function (fallback) {
          if (typeof fallback === "string" && fallback) {
            selectors.push(fallback);
          }
        });
      }
      compiled.push({
        rule: rule,
        id: typeof rule.id === "string" && rule.id ? rule.id : "rule" + compiled.length,
        action: action,
        selectors: selectors,
        hitLogged: false,
        marked: 0
      });
    });
    return compiled;
  }

  function buildCss(compiled) {
    var out = [];
    compiled.forEach(function (entry) {
      var declarations = entry.action === "hide" ? "display: none !important;" : entry.rule.css;
      /* One rule per selector: an invalid fallback then only drops itself,
       * instead of invalidating the whole comma-separated selector list. */
      entry.selectors.forEach(function (selector) {
        out.push(selector + " { " + declarations + " }");
      });
    });
    return out.join("\n");
  }

  function whenDocumentElement(callback) {
    if (document.documentElement) {
      callback();
      return;
    }
    documentElementWaiters.push(callback);
  }

  function drainDocumentElementWaiters() {
    if (!document.documentElement || !documentElementWaiters.length) {
      return;
    }
    var waiters = documentElementWaiters;
    documentElementWaiters = [];
    waiters.forEach(function (callback) {
      try {
        callback();
      } catch (error) {
        logWarn("deferred init failed: " + describeError(error));
      }
    });
  }

  function ensureRulesStyle() {
    if (!state.css) {
      return;
    }
    if (!document.documentElement) {
      return;
    }
    var existing = document.getElementById(STYLE_ID);
    if (existing) {
      if (existing.textContent !== state.css) {
        existing.textContent = state.css;
      }
      state.styleEl = existing;
      return;
    }
    var style = document.createElement("style");
    style.id = STYLE_ID;
    style.setAttribute("data-butter-version", VERSION);
    style.textContent = state.css;
    /* document_start can run before <head> exists; a <style> under <html>
     * is valid and gets moved nowhere. */
    (document.head || document.documentElement).appendChild(style);
    state.styleEl = style;
    log("style injected id=" + STYLE_ID + " rules=" + state.compiled.length + " bytes=" + state.css.length);
  }

  function isButterNode(element) {
    if (!element || element.nodeType !== 1) {
      return false;
    }
    return (
      element.id === MARKER_ID ||
      element.id === STYLE_ID ||
      (element.hasAttribute && element.hasAttribute("data-butter-node"))
    );
  }

  function markElement(element, entry, selector, usedFallback) {
    if (!element || element.nodeType !== 1 || isButterNode(element)) {
      return;
    }
    if (!entry.hitLogged) {
      entry.hitLogged = true;
      log("rule hit id=" + entry.id + " sel=" + selector + (usedFallback ? " fallback=1" : ""));
    }
    if (element.hasAttribute(ATTR_RULE)) {
      return;
    }
    element.setAttribute(ATTR_RULE, entry.id);
    if (entry.action === "hide") {
      element.setAttribute(ATTR_HIDDEN, "1");
    } else {
      element.setAttribute(ATTR_STYLED, "1");
    }
    entry.marked++;
  }

  function markMatches(root) {
    if (!root || root.nodeType !== 1 || !state.compiled.length) {
      return;
    }
    state.compiled.forEach(function (entry) {
      entry.selectors.forEach(function (selector, index) {
        var usedFallback = index > 0;
        var matches;
        try {
          if (root.matches && root.matches(selector)) {
            markElement(root, entry, selector, usedFallback);
          }
          matches = root.querySelectorAll(selector);
        } catch (error) {
          if (!entry.selectorErrorLogged) {
            entry.selectorErrorLogged = true;
            logWarn("rule selector invalid id=" + entry.id + " sel=" + selector + " error=" + describeError(error));
          }
          return;
        }
        for (var i = 0; i < matches.length; i++) {
          markElement(matches[i], entry, selector, usedFallback);
        }
      });
    });
  }

  /* --- mutation handling ------------------------------------------------- */

  function isInterestingNode(node) {
    return node && (node.nodeType === 1 || node.nodeType === 3);
  }

  function queuePendingElement(element) {
    if (!element || element.nodeType !== 1 || isButterNode(element)) {
      return false;
    }
    if (element.id === STYLE_ID || pendingSet.has(element)) {
      return false;
    }
    pendingSet.add(element);
    pendingNodes.push(element);
    return true;
  }

  function onMutations(records) {
    var addedAny = false;
    for (var i = 0; i < records.length; i++) {
      var record = records[i];
      var added = record.addedNodes;
      if (added) {
        for (var j = 0; j < added.length; j++) {
          var node = added[j];
          if (!isInterestingNode(node) || isButterNode(node)) {
            continue;
          }
          if (queuePendingElement(node)) {
            addedAny = true;
          }
        }
      }
      /* A removal can change a rendered card's data: Reddit drops gallery
       * slides from its hidden carousel, and our card must re-render with the
       * real slide count instead of keeping blank dots. Queue the mutation
       * target (the carousel/ul) so the card sweep sees the new shape. */
      var removed = record.removedNodes;
      if (removed && removed.length && record.target && record.target.nodeType === 1) {
        if (queuePendingElement(record.target)) {
          addedAny = true;
        }
      }
    }
    if (addedAny) {
      scheduleFlush();
    }
  }

  function scheduleFlush() {
    if (flushTimer) {
      return;
    }
    flushTimer = window.setTimeout(function () {
      flushTimer = 0;
      flushPending();
    }, FLUSH_DELAY_MS);
  }

  function hasPendingAncestor(node, batchSet) {
    var parent = node.parentElement;
    while (parent) {
      if (batchSet.has(parent)) {
        return true;
      }
      parent = parent.parentElement;
    }
    return false;
  }

  function flushPending() {
    drainDocumentElementWaiters();
    ensureRulesStyle();
    ensureMarker();

    var nodes = pendingNodes;
    var batchSet = pendingSet;
    pendingNodes = [];
    pendingSet = new Set();

    var roots = [];
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (!node.isConnected) {
        continue;
      }
      if (node.nodeType === 3) {
        if (state.debug) {
          discoverTextNode(node);
        }
        continue;
      }
      /* Only the outermost added element of a batch is scanned: an ancestor's
       * querySelectorAll already covers its descendants. */
      if (hasPendingAncestor(node, batchSet)) {
        continue;
      }
      if (roots.length >= MAX_ROOTS_PER_FLUSH) {
        /* Requeue the rest for the next frame instead of blocking the main
         * thread for seconds while Reddit hydrates. */
        pendingSet.add(node);
        pendingNodes.push(node);
        continue;
      }
      roots.push(node);
    }

    for (var r = 0; r < roots.length; r++) {
      var root = roots[r];
      markMatches(root);
      guardMedia(root);
      if (cardRootInteresting(root)) {
        sweepCards(root);
      }
      sweepDiagLogGalleries(root);
      if (state.debug) {
        discoverTextIn(root);
        discoverCandidates(root);
        discoverCustomElements(root);
        discoverMatureAttributes(root);
      }
    }

    hideInstallSheetThrottled();
    scheduleMenuInjection();
    scheduleGifDiscovery();
    scheduleOverlayReport();
    if (pendingNodes.length) {
      scheduleFlush();
    }
  }

  function startObserver() {
    if (documentObserver) {
      return;
    }
    documentObserver = new MutationObserver(onMutations);
    /* Observe the document, not documentElement: at document_start the html
     * element does not exist yet and its insertion must be seen too. */
    documentObserver.observe(document, { childList: true, subtree: true });
  }

  /* --- discovery --------------------------------------------------------- */

  function isDiscoveryRelevant(element) {
    if (!element || element.nodeType !== 1 || isButterNode(element)) {
      return false;
    }
    return true;
  }

  function compactAttributes(element) {
    var out = [];
    var attributes = element.attributes || [];
    for (var i = 0; i < attributes.length && out.length < 8; i++) {
      var attribute = attributes[i];
      if (attribute.name === "class" || attribute.name === "style" || attribute.name === "id") {
        continue;
      }
      out.push(attribute.name + "=" + truncate(attribute.value, 80));
    }
    return out.join(" ");
  }

  function cssPath(element) {
    var parts = [];
    var node = element;
    for (var depth = 0; node && node.nodeType === 1 && depth < DISCOVERY_MAX_CHAIN_DEPTH; depth++) {
      var part = node.tagName.toLowerCase();
      if (node.id) {
        part += "#" + node.id;
      }
      var testId = node.getAttribute ? node.getAttribute("data-testid") : null;
      if (testId) {
        part += "[data-testid=\"" + testId + "\"]";
      } else {
        var classes = (node.getAttribute ? node.getAttribute("class") : "") || "";
        var firstClass = classes.trim().split(/\s+/)[0];
        if (firstClass && firstClass.length < 40) {
          part += "." + firstClass;
        }
      }
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(" > ");
  }

  function logChain(leaf, reason) {
    if (!isDiscoveryRelevant(leaf)) {
      return;
    }
    var signature = cssPath(leaf) + "|" + reason;
    if (state.discovery.seen[signature]) {
      return;
    }
    state.discovery.seen[signature] = true;

    var visible = 0;
    try {
      visible = leaf.getClientRects().length ? 1 : 0;
    } catch (error) {
      visible = -1;
    }
    logDiscover(
      "hit reason=" + truncate(reason, 120) +
        " leaf=" + leaf.tagName.toLowerCase() +
        " path=" + cssPath(leaf) +
        " visible=" + visible
    );

    var node = leaf;
    for (var depth = 0; node && node.nodeType === 1 && depth < DISCOVERY_MAX_CHAIN_DEPTH; depth++) {
      var testId = node.getAttribute ? node.getAttribute("data-testid") : null;
      logDiscover(
        "chain depth=" + depth +
          " tag=" + node.tagName.toLowerCase() +
          " id=" + (node.id || "-") +
          " class=" + JSON.stringify(truncate(node.getAttribute ? node.getAttribute("class") : "", 160)) +
          " testid=" + (testId || "-") +
          " attrs=" + JSON.stringify(compactAttributes(node))
      );
      node = node.parentElement;
    }
  }

  function discoverTextNode(textNode) {
    if (!textNode || textNode.nodeType !== 3 || textNode.nodeValue === null) {
      return;
    }
    if (state.discovery.textBudget <= 0) {
      if (!state.discovery.budgetLogged) {
        state.discovery.budgetLogged = true;
        console.info(PREFIX + " discovery text budget exhausted");
      }
      return;
    }
    var text = textNode.nodeValue;
    if (!text || text.length < 8 || text.length > 2000) {
      return;
    }
    state.discovery.textBudget--;
    var lower = text.toLowerCase();
    for (var i = 0; i < PANEL_HINTS.length; i++) {
      var hintIndex = lower.indexOf(PANEL_HINTS[i]);
      if (hintIndex === -1) {
        continue;
      }
      var parent = textNode.parentElement;
      var snippet = text.slice(Math.max(0, hintIndex - 24), hintIndex + 96).replace(/\s+/g, " ").trim();
      logChain(parent, "text:" + snippet);
      return;
    }
  }

  function discoverTextIn(root) {
    if (!root || !root.isConnected) {
      return;
    }
    if (root.nodeType === 3) {
      discoverTextNode(root);
      return;
    }
    if (root.nodeType !== 1 || isButterNode(root)) {
      return;
    }
    var walker;
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    } catch (error) {
      return;
    }
    var node = walker.nextNode();
    while (node) {
      discoverTextNode(node);
      node = walker.nextNode();
    }
  }

  function discoverCandidates(root) {
    if (!root || !root.isConnected || root.nodeType !== 1 || isButterNode(root)) {
      return;
    }
    var found;
    try {
      found = root.querySelectorAll(CANDIDATE_SELECTOR);
    } catch (error) {
      return;
    }
    for (var i = 0; i < found.length; i++) {
      if (state.discovery.candidateElements >= DISCOVERY_MAX_CANDIDATE_ELEMENTS) {
        break;
      }
      state.discovery.candidateElements++;
      logChain(found[i], "candidate:" + found[i].tagName.toLowerCase());
    }
  }

  var CUSTOM_TAGS_SEEN = Object.create(null);

  /* Reddit is built from custom elements; a map of the ones actually rendered
   * (with representative attributes) is the cheapest way to find stable hooks
   * for rules that have no documented selector. */
  function discoverCustomElements(root) {
    if (!state.debug || !root || root.nodeType !== 1 || !root.isConnected) {
      return;
    }
    var walker;
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, null, false);
    } catch (error) {
      return;
    }
    var walked = 0;
    var node = walker.nextNode();
    while (node) {
      if (walked++ > DISCOVERY_MAX_WALK) {
        break;
      }
      var tag = node.tagName ? node.tagName.toLowerCase() : "";
      if (tag.indexOf("-") !== -1 && !CUSTOM_TAGS_SEEN[tag]) {
        CUSTOM_TAGS_SEEN[tag] = true;
        logDiscover(
          "custom tag=" + tag +
            " id=" + (node.id || "-") +
            " class=" + JSON.stringify(truncate(node.getAttribute("class") || "", 100)) +
            " attrs=" + JSON.stringify(compactAttributes(node))
        );
      }
      node = walker.nextNode();
    }
  }

  function discoverMatureAttributes(root) {
    if (!state.debug || !root || root.nodeType !== 1 || !root.isConnected) {
      return;
    }
    var walker;
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, null, false);
    } catch (error) {
      return;
    }
    var walked = 0;
    var node = walker.nextNode();
    while (node) {
      if (walked++ > DISCOVERY_MAX_WALK) {
        break;
      }
      var attributes = node.attributes || [];
      for (var i = 0; i < attributes.length; i++) {
        if (MATURE_ATTRIBUTE_RE.test(attributes[i].name) || MATURE_ATTRIBUTE_RE.test(attributes[i].value || "")) {
          logChain(node, "mature-attr:" + attributes[i].name + "=" + truncate(attributes[i].value, 60));
          break;
        }
      }
      node = walker.nextNode();
    }
  }

  function discoverySweep() {
    if (!state.debug || !document.body) {
      return;
    }
    discoverTextIn(document.body);
    discoverCandidates(document.body);
    discoverCustomElements(document.body);
    discoverMatureAttributes(document.body);
  }

  /* --- settings (M3c, text size in v0.2e) ---------------------------------- */

  /* The four preset levels are defined in ButterFontSize (app side). The app
   * sends the id and the factor; a missing/unknown id falls back to the numeric
   * factor, and the factor is clamped so no reply can produce an unreadable or
   * layout-breaking page. */
  function normalizeFontScale(source) {
    var level = source && typeof source.fontSize === "string" ? source.fontSize : "";
    if (Object.prototype.hasOwnProperty.call(FONT_LEVELS, level)) {
      return { level: level, scale: FONT_LEVELS[level] };
    }
    var numeric = Number(source && source.fontScale);
    if (isFinite(numeric) && numeric > 0) {
      var clamped = Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, numeric));
      return { level: "custom", scale: Math.round(clamped * 1000) / 1000 };
    }
    return { level: "default", scale: 1 };
  }

  function normalizeSettings(raw) {
    var source = raw && typeof raw === "object" ? raw : {};
    var font = normalizeFontScale(source);
    return {
      playSound: source.playSound === true,
      fontSize: font.level,
      fontScale: font.scale
    };
  }

  /* One write site for the text scale: the level marker (inert for "default",
   * which is what keeps the default rendering byte-identical to v0.1) and the
   * numeric CSS variable every rule in cleanup.css multiplies by. */
  function applyFontScale(level, scale) {
    var root = document.documentElement;
    if (!root) {
      return;
    }
    try {
      root.setAttribute(FONT_SCALE_ATTR, level);
      root.style.setProperty(FONT_SCALE_VAR, String(scale));
    } catch (error) {
      logWarn("font scale failed level=" + level + " error=" + describeError(error));
    }
  }

  function applySettings(raw, source) {
    var normalized = normalizeSettings(raw);
    var signature = [
      normalized.playSound ? "1" : "0",
      normalized.fontSize,
      String(normalized.fontScale)
    ].join("/");
    var changed = signature !== state.settingsSignature;
    state.settings = normalized;
    state.settingsSignature = signature;
    if (changed) {
      log(
        "settings applied source=" + source +
          " sound=" + (normalized.playSound ? "1" : "0") +
          " font=" + normalized.fontSize + "@" + normalized.fontScale
      );
      applyFontScale(normalized.fontSize, normalized.fontScale);
      mediaGuard.loggedKey = null;
      if (normalized.playSound) {
        guardMedia(document.documentElement);
      } else {
        silenceMedia();
        cardVideoMuteAll("settings-off");
      }
      logFontProbe("settings");
    }
    if (raw && typeof raw === "object" && typeof raw.navigateUrl === "string") {
      navigateInApp(raw.navigateUrl);
    }
  }

  /* Named probeFirst, not firstMatch: the rule engine further down owns a
   * firstMatch that returns an array (all matches, for panel checks), and a
   * duplicate declaration here used to shadow the wrong one. */
  function probeFirst(selectors) {
    for (var i = 0; i < selectors.length; i++) {
      try {
        var found = document.querySelector(selectors[i]);
        if (found) {
          return found;
        }
      } catch (error) {
        /* an invalid fallback selector only drops itself */
      }
    }
    return null;
  }

  function probeCount(selector) {
    try {
      return document.querySelectorAll(selector).length;
    } catch (error) {
      return "?";
    }
  }

  function fontSizeOf(selectors) {
    var element = probeFirst(selectors);
    if (!element) {
      return "?";
    }
    try {
      return window.getComputedStyle(element).fontSize;
    } catch (error) {
      return "?";
    }
  }

  /* Largest media box on the page: a post image/video, its container, a
   * gallery or a player. The text setting must not change any of these, so the
   * probe reports the biggest one it can find (tag:widthxheight). */
  function firstMediaBox() {
    var candidates = [];
    try {
      candidates = document.querySelectorAll(
        'shreddit-post [slot="post-media-container"] img,' +
          'shreddit-post [slot="post-media-container"] video,' +
          'shreddit-post gallery-carousel,' +
          'shreddit-post shreddit-player,' +
          'shreddit-post shreddit-aspect-ratio,' +
          'shreddit-comment .md img'
      );
    } catch (error) {
      return "?";
    }
    var best = null;
    var bestArea = 0;
    var limit = Math.min(candidates.length, 30);
    for (var i = 0; i < limit; i++) {
      var rect = candidates[i].getBoundingClientRect();
      var area = rect.width * rect.height;
      if (area > bestArea) {
        bestArea = area;
        best = { tag: candidates[i].tagName.toLowerCase(), w: rect.width, h: rect.height };
      }
    }
    if (!best) {
      return "?";
    }
    return best.tag + ":" + Math.round(best.w) + "x" + Math.round(best.h);
  }

  function horizontalOverflow() {
    var root = document.documentElement;
    if (!root) {
      return 0;
    }
    return Math.max(0, root.scrollWidth - root.clientWidth);
  }

  /* Debug-only verification probe: the rendered text sizes and the first media
   * box after a settings change. It makes the device run checkable in logcat
   * (text scaled by the factor, media box unchanged, no horizontal overflow)
   * instead of relying on eyeballing screenshots alone. Silent when debug is
   * off, so a normal build logs only the one "settings applied" line. */
  function logFontProbe(reason) {
    if (!state.debug) {
      return;
    }
    log(
      "font probe " + reason +
        " level=" + state.settings.fontSize +
        " scale=" + state.settings.fontScale +
        " url=" + (window.location.pathname || "") +
        " vw=" + window.innerWidth +
        " title=" + fontSizeOf(['shreddit-post [slot="title"]']) +
        " body=" + fontSizeOf(['shreddit-post [slot="text-body"] .md', 'shreddit-post [slot="text-body"]']) +
        " comment=" + fontSizeOf(['shreddit-comment [slot="comment"]']) +
        " credit=" + fontSizeOf(['shreddit-post [slot="credit-bar"]']) +
        " cmeta=" + fontSizeOf(['shreddit-comment [slot="commentMeta"] a', 'shreddit-comment [slot="commentMeta"]']) +
        " media=" + firstMediaBox() +
        " overflow=" + horizontalOverflow()
    );
    log(
      "font probe dom" +
        " posts=" + probeCount("shreddit-post") +
        " titles=" + probeCount('shreddit-post [slot="title"]') +
        " bodies=" + probeCount('shreddit-post [slot="text-body"]') +
        " credits=" + probeCount('shreddit-post [slot="credit-bar"]') +
        " comments=" + probeCount("shreddit-comment")
    );
    if (!state.fontProbeDumped) {
      var post = null;
      try {
        post = document.querySelector("shreddit-post");
      } catch (error) {
        post = null;
      }
      if (post) {
        /* The first probe can run before Reddit hydrates the feed, when there
         * is nothing to describe; keep waiting for the first real post. */
        state.fontProbeDumped = true;
        log("font probe post=" + post.outerHTML.slice(0, 900));
      }
    }
  }

  /* --- inline media probe (v0.2f, debug only) ----------------------------- */

  /* Reports the media boxes the sizing rules act on, so the device run can
   * prove the 80vh cap, the contained/centred media and that the reserved card
   * box did not move while images decoded (two samples, 2.5 s and 7 s after
   * boot). Silent unless the opt-in debug flag is on. */
  function mediaBoxOf(element) {
    if (!element) {
      return "?";
    }
    var rect = element.getBoundingClientRect();
    return Math.round(rect.width) + "x" + Math.round(rect.height);
  }

  function mediaProbeSample() {
    var sample = "vw=" + window.innerWidth + " vh=" + window.innerHeight;
    sample += " overflow=" + horizontalOverflow();
    var post = probeFirst(["shreddit-post"]);
    sample += " card=" + mediaBoxOf(post);
    sample += " post=" + (post ? (post.id || post.getAttribute("permalink") || "?") : "-");
    var aspect = probeFirst(['[slot="post-media-container"] [data-aspect-ratio-container]']);
    var primary = probeFirst(['[slot="post-media-container"] img[data-post-media-primary]']);
    var player = probeFirst(['[slot="post-media-container"] shreddit-player']);
    var mdImage = probeFirst([
      "shreddit-comment .md img:not(.emote)",
      "shreddit-post .md img:not(.emote)"
    ]);
    var gallery = probeFirst(['[slot="post-media-container"] gallery-carousel', "gallery-carousel"]);
    sample += " media=" + mediaBoxOf(probeFirst(['[slot="post-media-container"]']));
    sample += " aspect=" + mediaBoxOf(aspect);
    sample += " primary=" + mediaBoxOf(primary);
    sample += " primaryNat=" + (primary ? Math.round(primary.naturalWidth) + "x" + Math.round(primary.naturalHeight) : "?");
    sample += " player=" + mediaBoxOf(player);
    sample += " md=" + mediaBoxOf(mdImage);
    sample += " mdNat=" + (mdImage ? Math.round(mdImage.naturalWidth) + "x" + Math.round(mdImage.naturalHeight) : "?");
    sample += " gallery=" + mediaBoxOf(gallery);
    if (gallery) {
      var galleryStyle = window.getComputedStyle(gallery);
      sample += " galleryH=" + galleryStyle.height + " galleryMaxH=" + galleryStyle.maxHeight;
      sample += " gallerySlot=" + (gallery.closest('[slot="post-media-container"]') ? "yes" : "no");
    }
    /* What marks Reddit's blurred (NSFW/spoiler) media in the DOM: attribute
     * names on the post and the blurred marker inside it (v0.2.1d deferral
     * relies on the marker; debug only). */
    var postAttrs = "-";
    var blurredMarks = "?";
    try {
      if (post && post.attributes) {
        var names = [];
        for (var i = 0; i < post.attributes.length; i++) {
          names.push(post.attributes[i].name);
        }
        postAttrs = names.join(",");
      }
      if (post && post.querySelectorAll) {
        blurredMarks = post.querySelectorAll("[blurred], shreddit-blurred-container").length;
      }
    } catch (error) {
      blurredMarks = "?";
    }
    sample += " postAttrs=" + postAttrs;
    sample += " blurredMarks=" + blurredMarks;
    sample += " own=" + (aspect ? "aspect" : gallery ? "gallery" : player ? "player" : mdImage ? "md" : "none");
    sample += " bodyMd=" + (probeFirst(["shreddit-post .md img:not(.emote)"]) ? "yes" : "no");
    return sample;
  }

  /* --- Reddit's own media blur (v0.2.1d) ---------------------------------- */

  /* Reddit's NSFW and spoiler blur marks the blurred media with a `blurred`
   * attribute (measured on the live feed: exactly one `[blurred]` /
   * `shreddit-blurred-container` element inside the blurred post; no CSS filter
   * - Reddit serves a blurred preview) and lays its own "View NSFW content"
   * button over it. The skin no longer applies any blur of its own, so such a
   * marker is Reddit's: the tap belongs to Reddit's own reveal and Butter must
   * not open its viewer on top of it.
   *
   * A computed CSS blur is deliberately NOT used as a signal: Reddit also paints
   * decorative blurred backdrop images (`filter: blur(24px)`) inside ordinary
   * posts, which would make every media post look blurred. */
  /* A Reddit blur container is active while it is still blurred. The live DOM
   * keeps the custom element after a reveal: the `blurred` attribute is removed
   * and the shadow root swaps its reveal button for <slot name="revealed">.
   * Presence of the tag alone therefore must not count as blurred. */
  function redditBlurContainerActive(container) {
    if (!container || container.nodeType !== 1) {
      return false;
    }
    try {
      if (container.hasAttribute("blurred")) {
        return true;
      }
      if (container.querySelector("[blurred]")) {
        return true;
      }
    } catch (error) {
      return false;
    }
    var shadow = container.shadowRoot;
    if (shadow) {
      var revealed = null;
      try {
        revealed = shadow.querySelector('slot[name="revealed"]');
      } catch (slotError) {
        revealed = null;
      }
      if (revealed) {
        return false;
      }
      var button = null;
      try {
        button = shadow.querySelector("button");
      } catch (buttonError) {
        button = null;
      }
      if (button) {
        return true;
      }
    }
    return false;
  }

  function redditBlurMarked(element) {
    var node = element;
    var depth = 0;
    while (node && node.nodeType === 1 && depth < 6) {
      try {
        if (node.tagName === "SHREDDIT-BLURRED-CONTAINER") {
          if (redditBlurContainerActive(node)) {
            return "marker=blurred";
          }
        } else if (node.hasAttribute && node.hasAttribute("blurred")) {
          return "marker=blurred";
        }
      } catch (error) {
        return "";
      }
      if (node.tagName === "SHREDDIT-POST" || node.tagName === "SHREDDIT-COMMENT" ||
          node === document.body) {
        break;
      }
      node = node.parentElement;
      depth++;
    }
    return "";
  }

  /* A post is blurred by Reddit when the marker is on the post, on one of its
   * media wrappers (the measured live shape) or on the media itself. */
  function redditBlurredPost(post) {
    if (!post) {
      return "";
    }
    var marked = redditBlurMarked(post);
    if (marked) {
      return marked;
    }
    try {
      if (post.querySelector("[blurred]")) {
        return "marker=blurred";
      }
      var containers = post.querySelectorAll("shreddit-blurred-container");
      for (var i = 0; i < containers.length; i++) {
        if (redditBlurContainerActive(containers[i])) {
          return "marker=blurred";
        }
      }
    } catch (error) {
      /* treat as not marked */
    }
    return "";
  }

  /* Watch Reddit's own reveal: it removes the `blurred` attribute (and swaps
   * the container's shadow content) instead of replacing the container. The
   * document observer does not watch attributes, so the card sweep would not
   * see a reveal that only flips the attribute. */
  var cardBlurWatched = new WeakSet();

  function cardWatchBlurContainer(container) {
    if (!container || cardBlurWatched.has(container)) {
      return;
    }
    cardBlurWatched.add(container);
    try {
      var observer = new MutationObserver(function () {
        scheduleCardSweep("blur-reveal", 0);
        scheduleCardSweep("blur-reveal-late", 120);
      });
      observer.observe(container, {
        attributes: true,
        attributeFilter: ["blurred"],
        childList: true,
        subtree: true
      });
    } catch (error) {
      /* older engines: the click sweep still covers the reveal */
    }
  }

  function cardWatchPostBlur(post) {
    var containers = [];
    try {
      containers = post.querySelectorAll("shreddit-blurred-container");
    } catch (error) {
      return;
    }
    for (var i = 0; i < containers.length; i++) {
      cardWatchBlurContainer(containers[i]);
    }
  }

  function logMediaProbe(reason) {
    if (!state.debug) {
      return;
    }
    log("media probe " + reason + " " + mediaProbeSample());
  }

  function scheduleMediaProbe() {
    if (!state.debug) {
      return;
    }
    window.setTimeout(function () {
      logMediaProbe("t2500");
    }, 2500);
    window.setTimeout(function () {
      logMediaProbe("t7000");
    }, 7000);
  }

  /* Live apply without a reload: the app answers get_settings over the tested
   * background relay. A 2 s poll keeps sound/blur/text size in sync with the
   * settings screen; the same channel carries a one-shot in-app navigation
   * request (the "Reddit preferences" row). A native content-script port is NOT
   * usable in GeckoView 153: content-script connectNative is routed to the
   * session MessageDelegate, and the app has no session hook for it. */
  function pollSettings() {
    sendToBackground({ type: "butter.native", payload: { type: "get_settings" } }).then(
      function (reply) {
        if (reply && typeof reply === "object" && !reply.error) {
          applySettings(reply, "relay");
        }
      },
      function () {
        /* transient extension-context errors are retried by the next poll */
      }
    );
  }

  /* Opens Reddit's own preferences page inside the same GeckoView session.
   * Only reddit.com URLs are accepted; the settings screen never sends anything
   * else. */
  function navigateInApp(url) {
    if (typeof url !== "string" || url.indexOf("https://www.reddit.com/") !== 0) {
      logWarn("navigate rejected url=" + url);
      return;
    }
    log("navigate url=" + url);
    try {
      window.location.assign(url);
    } catch (error) {
      logWarn("navigate failed url=" + url + " error=" + describeError(error));
    }
  }

  /* --- native gallery trigger (M6a) --------------------------------------- */

  /* Reddit's own gallery only advances on a fast fling; the native viewer will
   * take over, so a capture-phase click on image media suppresses Reddit's
   * lightbox and sends the image list over the butter bridge. Video posts are
   * excluded (the long-press download trigger owns those). */
  var GALLERY_IMAGE_SELECTOR = [
    "shreddit-gallery-carousel img",
    "gallery-carousel img",
    "figure img",
    '[slot="post-media-container"] img'
  ].join(",");

  function galleryPostFor(element) {
    try {
      return element.closest("shreddit-post");
    } catch (error) {
      return null;
    }
  }

  function galleryPostId(post) {
    if (!post) {
      return "";
    }
    if (post.id) {
      return post.id;
    }
    var overflow = post.querySelector("shreddit-post-overflow-menu[post-id]");
    return overflow ? overflow.getAttribute("post-id") || "" : "";
  }

  function galleryPostIsVideo(post) {
    if (!post || !post.querySelector) {
      return false;
    }
    if ((post.getAttribute("post-type") || "").toLowerCase() === "video") {
      return true;
    }
    try {
      return !!post.querySelector("shreddit-player, video, [packaged-media-json]");
    } catch (error) {
      return false;
    }
  }

  function galleryTitle(post) {
    if (!post) {
      return "";
    }
    var node = post.querySelector(
      'h1, [slot="title"], a[slot="full-post-link"], .post-title'
    );
    var text = node ? node.textContent || "" : "";
    return text.replace(/\s+/g, " ").trim().slice(0, 200);
  }

  /* Largest usable URL from the lazy-load attributes; Reddit preview hosts are
   * mapped to the full i.redd.it asset and width/format query params dropped. */
  function normalizeGalleryUrl(raw) {
    if (!raw) {
      return "";
    }
    var url = String(raw).trim();
    if (!url) {
      return "";
    }
    if (url.indexOf("//") === 0) {
      url = "https:" + url;
    }
    if (!/^https?:/i.test(url)) {
      return "";
    }
    try {
      var parsed = new URL(url, window.location.href);
      var host = parsed.hostname;
      if (host === "i.redd.it") {
        return "https://i.redd.it" + parsed.pathname;
      }
      if (host === "preview.redd.it" || host === "cf.preview.redd.it") {
        /* Gallery slides expose the same asset twice: a preview URL
         * (cf.preview.redd.it/<slug>-v0-<id>.<ext>?width=...) and the full
         * i.redd.it/<id>.<ext>. Collapse both to the full asset so the list has
         * one entry per image (device check caught count=6 instead of 3). */
        var asset = /-v0-([A-Za-z0-9_-]+\.(?:jpe?g|png|gif|webp|mp4))$/i.exec(parsed.pathname);
        if (asset) {
          return "https://i.redd.it/" + asset[1];
        }
        if (host === "preview.redd.it") {
          return "https://i.redd.it" + parsed.pathname;
        }
        return parsed.pathname ? "https://i.redd.it" + parsed.pathname : parsed.href;
      }
      return parsed.href;
    } catch (error) {
      return url;
    }
  }

  function largestFromSrcset(srcset) {
    if (!srcset) {
      return "";
    }
    var best = "";
    var bestWidth = -1;
    var parts = String(srcset).split(",");
    for (var i = 0; i < parts.length; i++) {
      var piece = parts[i].trim();
      if (!piece) {
        continue;
      }
      var bits = piece.split(/\s+/);
      var candidate = bits[0];
      var width = 0;
      if (bits.length > 1) {
        var match = /^(\d+)w$/.exec(bits[1]);
        if (match) {
          width = parseInt(match[1], 10);
        }
      }
      if (width >= bestWidth) {
        bestWidth = width;
        best = candidate;
      }
    }
    return best;
  }

  function galleryUrlForImage(image) {
    var candidates = [
      image.getAttribute("data-src"),
      image.getAttribute("data-lazy-src"),
      image.getAttribute("data-original"),
      largestFromSrcset(image.getAttribute("srcset") || image.getAttribute("data-srcset")),
      image.currentSrc,
      image.getAttribute("src")
    ];
    for (var i = 0; i < candidates.length; i++) {
      var normalized = normalizeGalleryUrl(candidates[i]);
      if (normalized) {
        return normalized;
      }
      /* Relative media URLs are not reddit asset URLs; keep them usable by
       * resolving against the document instead of dropping the slide. */
      if (candidates[i]) {
        try {
          var resolved = new URL(String(candidates[i]).trim(), window.location.href);
          if (resolved.protocol === "http:" || resolved.protocol === "https:") {
            return resolved.href;
          }
        } catch (error) {
          /* unusable candidate */
        }
      }
    }
    return "";
  }

  function collectGalleryImages(post) {
    var nodes;
    try {
      nodes = post.querySelectorAll(GALLERY_IMAGE_SELECTOR);
    } catch (error) {
      return [];
    }
    var seen = Object.create(null);
    var images = [];
    for (var i = 0; i < nodes.length; i++) {
      var image = nodes[i];
      var imageClass = image.getAttribute("class") || "";
      if (/post-background-image-filter|img-backdrop/.test(imageClass)) {
        continue;
      }
      var url = galleryUrlForImage(image);
      if (!url) {
        continue;
      }
      if (seen[url]) {
        seen[url].elements.push(image);
        continue;
      }
      var width = image.naturalWidth || parseInt(image.getAttribute("width"), 10) || 0;
      var height = image.naturalHeight || parseInt(image.getAttribute("height"), 10) || 0;
      var entry = {
        url: url,
        width: width > 0 ? width : 0,
        height: height > 0 ? height : 0,
        elements: [image]
      };
      seen[url] = entry;
      images.push(entry);
    }
    return images;
  }

  function galleryIndexFor(images, target) {
    if (!images.length) {
      return -1;
    }
    var clickedImage = target.closest ? target.closest("img") : null;
    if (clickedImage) {
      for (var i = 0; i < images.length; i++) {
        var elements = images[i].elements || [];
        for (var e = 0; e < elements.length; e++) {
          if (elements[e] === clickedImage) {
            return i;
          }
        }
      }
    }
    /* Fallback: count earlier carousel items that contain images. */
    try {
      var item = target.closest('li, [role="listitem"], figure');
      if (item) {
        var container = item.parentElement;
        if (container) {
          var items = container.querySelectorAll(':scope > li, :scope > [role="listitem"], :scope > figure');
          for (var j = 0; j < items.length; j++) {
            if (items[j] === item) {
              return j < images.length ? j : 0;
            }
          }
        }
      }
    } catch (error) {
      /* fall through to 0 */
    }
    return 0;
  }

  /* Opens Butter's gallery for a post and the given picture. Shared by direct
   * media taps (post page), the feed-card pointer resolution and post-body
   * markdown images so all three send the same payload shape. */
  function openGalleryFromPost(event, post, clickedImage, via, explicitIndex) {
    var postId = galleryPostId(post);
    if (surfacePostType(post) === "link") {
      /* A link post's preview is not media the user chose to view; Reddit keeps
       * the link behaviour (the app routes the external URL to the browser). */
      log("gallery.skip reason=link-post postId=" + postId + " via=" + via);
      return false;
    }
    var images = collectGalleryImages(post);
    if (!images.length && clickedImage) {
      var single = galleryUrlForImage(clickedImage);
      if (single) {
        images = [{
          url: single,
          width: clickedImage.naturalWidth || 0,
          height: clickedImage.naturalHeight || 0,
          elements: [clickedImage]
        }];
      }
    }
    if (!images.length) {
      log("gallery.skip reason=no-images postId=" + postId + " via=" + via);
      return false;
    }
    var index = galleryIndexFor(images, clickedImage || event.target);
    if (typeof explicitIndex === "number" && isFinite(explicitIndex)) {
      index = Math.max(0, Math.min(Math.round(explicitIndex), images.length - 1));
    }
    if (index < 0) {
      index = 0;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    var payload = {
      action: "open_gallery",
      postId: postId,
      title: galleryTitle(post),
      images: images.map(function (image) {
        return { url: image.url, width: image.width, height: image.height };
      }),
      index: index
    };
    log(
      "gallery.open count=" + payload.images.length + " index=" + index +
        " postId=" + postId + " via=" + via
    );
    sendNative(payload).then(
      function (reply) {
        log("gallery.open reply=" + safeJson(reply));
      },
      function (error) {
        logWarn("gallery.open failed: " + describeError(error));
      }
    );
    return true;
  }

  function onGalleryClick(event) {
    var target = event.target;
    if (!target || target.nodeType !== 1 || !target.closest) {
      return;
    }
    if (/lightbox/i.test(window.location.hash || "")) {
      return;
    }
    var post = galleryPostFor(target);
    if (!post) {
      return;
    }
    var postId = galleryPostId(post);
    var blurred = redditBlurredPost(post);
    if (blurred) {
      log("gallery.skip reason=reddit-blur postId=" + postId + " " + blurred);
      return;
    }
    var mediaTarget = target.closest(
      'video, shreddit-player, img, [slot="post-media-container"], ' +
        'shreddit-gallery-carousel, gallery-carousel, figure'
    );
    if (!mediaTarget) {
      return;
    }
    if (galleryPostIsVideo(post)) {
      log("gallery.skip reason=video-post postId=" + postId);
      return;
    }
    var clickedImage = target.closest("img");
    if (!clickedImage) {
      log("gallery.skip reason=not-media postId=" + postId + " via=direct");
      return;
    }
    openGalleryFromPost(event, post, clickedImage, "direct");
  }

  /* --- native video player trigger (M6c) ---------------------------------- */

  /* A short tap on video media opens Butter's fullscreen player instead of
   * Reddit's inline player. Long press is reserved for the native download
   * trigger and gallery/image posts belong to the gallery handler. */
  var videoPress = { at: 0, x: 0, y: 0 };

  function videoMediaRootFor(target) {
    try {
      return target.closest(
        'shreddit-player, shreddit-player-2, video, [data-testid="video-player"], ' +
          '[slot="post-media-container"]'
      );
    } catch (error) {
      return null;
    }
  }

  function postVideoElement(post) {
    try {
      return post.querySelector(
        'shreddit-player, shreddit-player-2, video, [data-testid="video-player"]'
      );
    } catch (error) {
      return null;
    }
  }

  function postHasGalleryImages(post) {
    try {
      return (
        !!post.querySelector("shreddit-gallery-carousel, gallery-carousel") ||
        (post.getAttribute("post-type") || "").toLowerCase() === "image"
      );
    } catch (error) {
      return false;
    }
  }

  function playerPostUrl(post) {
    var href = "";
    try {
      href = post.getAttribute("permalink") || "";
      if (!href) {
        var link = post.querySelector('a[slot="full-post-link"]');
        href = link ? link.getAttribute("href") || "" : "";
      }
      if (!href) {
        href = window.location.pathname + window.location.search;
      }
      return new URL(href, window.location.origin).href;
    } catch (error) {
      return window.location.href.split("#")[0];
    }
  }

  function pausePostVideo(post) {
    if (!post || !post.querySelectorAll) {
      return;
    }
    var videos;
    try {
      videos = post.querySelectorAll("video");
    } catch (error) {
      return;
    }
    for (var i = 0; i < videos.length; i++) {
      try {
        if (!videos[i].paused) {
          videos[i].pause();
        }
      } catch (error) {
        /* element may be gone */
      }
    }
  }

  function requestNativePlayer(event, post, postId, options) {
    var opts = options || {};
    if (event && event.preventDefault) {
      event.preventDefault();
      event.stopPropagation();
    }
    pausePostVideo(post);
    var payload = {
      action: "open_player",
      postId: postId,
      title: galleryTitle(post),
      postUrl: playerPostUrl(post)
    };
    if (opts.sourceUrl && /^https?:\/\//i.test(opts.sourceUrl)) {
      payload.sourceUrl = opts.sourceUrl;
      payload.mimeHint = opts.mimeHint || "video/mp4";
    }
    log(
      "player.request postId=" + postId + " postUrl=" + payload.postUrl +
        " explicit=" + (payload.sourceUrl ? "1" : "0") +
        (payload.sourceUrl ? " source=" + payload.sourceUrl.split("?")[0] : "")
    );
    sendNative(payload).then(
      function (reply) {
        log("player.request reply=" + safeJson(reply));
      },
      function (error) {
        logWarn("player.request failed: " + describeError(error));
      }
    );
  }

  function onVideoTap(event) {
    var target = event.target;
    if (!target || target.nodeType !== 1 || !target.closest) {
      return;
    }
    if (/lightbox/i.test(window.location.hash || "")) {
      return;
    }
    var post = galleryPostFor(target);
    if (!post) {
      return;
    }
    if (!videoMediaRootFor(target)) {
      return;
    }
    var postId = galleryPostId(post);
    var blurred = redditBlurredPost(post);
    if (blurred) {
      log("player.skip reason=reddit-blur postId=" + postId + " " + blurred);
      return;
    }
    if (postHasGalleryImages(post) && !postVideoElement(post)) {
      log("player.skip reason=image-post postId=" + postId);
      return;
    }
    if (!galleryPostIsVideo(post) && !postVideoElement(post)) {
      log("player.skip reason=not-video postId=" + postId);
      return;
    }
    /* A long press belongs to the native download trigger; never intercept it. */
    var isLongPress = false;
    if (videoPress.at) {
      var elapsed = Date.now() - videoPress.at;
      var dx = Math.abs((event.clientX || 0) - videoPress.x);
      var dy = Math.abs((event.clientY || 0) - videoPress.y);
      isLongPress = elapsed > 450 || dx > 12 || dy > 12;
    }
    videoPress = { at: 0, x: 0, y: 0 };
    if (isLongPress) {
      log("player.skip reason=long-press postId=" + postId);
      return;
    }
    requestNativePlayer(event, post, postId);
  }

  function onVideoKey(event) {
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") {
      return;
    }
    onVideoTap(event);
  }

  function startVideoPlayerTrigger() {
    document.addEventListener("click", onVideoTap, true);
    document.addEventListener("keydown", onVideoKey, true);
    document.addEventListener(
      "pointerdown",
      function (event) {
        var target = event.target;
        if (!target || !target.closest) {
          return;
        }
        if (!videoMediaRootFor(target)) {
          return;
        }
        videoPress = {
          at: Date.now(),
          x: event.clientX || 0,
          y: event.clientY || 0
        };
      },
      true
    );
  }

  /* --- comment media routing (v0.2c) --------------------------------------- */

  /* Reddit renders comment media two ways (measured live 2026-12-07):
   *  - markdown images: <figure class="rte-media"><a class="w-fit" href="…">
   *    <img class="non-lightboxed-content" …></a></figure> inside the comment's
   *    .md body (often a preview.redd.it URL whose slug maps to i.redd.it);
   *  - GIFs and videos: <shreddit-player src="…">. A giphy/upload GIF arrives
   *    as its MP4 transcode (…/x.gif?format=mp4, contentType="giphy"|"image"),
   *    a Reddit video as https://v.redd.it/<id>/HLSPlaylist.m3u8.
   * A capture click inside a shreddit-comment opens Butter's gallery/player
   * instead of Reddit's lightbox or inline player. Vote/reply/more controls,
   * avatars, links, comment text and Reddit's own lightbox are excluded, and a
   * long press is left to the native download trigger. */

  var COMMENT_ROOT_SELECTOR = "shreddit-comment";
  var COMMENT_MEDIA_SELECTOR = "img, shreddit-player, shreddit-player-2, video";
  var COMMENT_PLAYER_SELECTOR = "shreddit-player, shreddit-player-2, video";
  var COMMENT_EXCLUDED_ANCESTOR = [
    '[slot="commentAvatar"]',
    '[slot="authorAvatar"]',
    '[data-testid="comment-avatar"]',
    "shreddit-comment-awards",
    '[data-testid="awards-tray"]',
    "button",
    '[role="button"]',
    'a[href^="/user/"]',
    "shreddit-media-lightbox",
    "#lightbox"
  ].join(",");
  var COMMENT_MEDIA_CLASS_EXCLUDE = /(^|[\s_-])(emote|flair-image|avatar|icon|award|emoji)([\s_-]|$)/i;
  var commentPress = { at: 0, x: 0, y: 0 };

  function commentFor(target) {
    if (!target || !target.closest) {
      return null;
    }
    try {
      return target.closest(COMMENT_ROOT_SELECTOR);
    } catch (error) {
      return null;
    }
  }

  function commentOwns(comment, element) {
    try {
      return element.closest(COMMENT_ROOT_SELECTOR) === comment;
    } catch (error) {
      return false;
    }
  }

  function commentId(comment) {
    if (!comment) {
      return "";
    }
    return comment.getAttribute("thingid") || comment.getAttribute("id") || "";
  }

  function commentPostId(comment) {
    if (!comment) {
      return "";
    }
    var postId = comment.getAttribute("postid") || "";
    if (postId) {
      return postId;
    }
    var match = /\/comments\/([A-Za-z0-9]+)\//.exec(comment.getAttribute("permalink") || "");
    return match ? "t3_" + match[1] : "";
  }

  /* Canonical post URL for the explicit player (context/Referer) and the
   * gallery viewer. Direct comment permalinks end in /comment/<id>/ and must
   * be reduced to the thread URL. */
  function commentPostUrl(comment) {
    var permalink = comment ? comment.getAttribute("permalink") || "" : "";
    var match = /^(\/r\/[^\/]+\/comments\/[^\/]+)/.exec(permalink);
    if (match) {
      return window.location.origin + match[1] + "/";
    }
    var thread = /^(\/r\/[^\/]+\/comments\/[^\/]+)/.exec(window.location.pathname || "");
    if (thread) {
      return window.location.origin + thread[1] + "/";
    }
    return window.location.origin + (window.location.pathname || "/");
  }

  function commentBodyText(comment) {
    var body = null;
    try {
      body = comment.querySelector('[slot="comment"], .md');
    } catch (error) {
      body = null;
    }
    var text = body ? body.textContent || "" : comment ? comment.textContent || "" : "";
    return text.replace(/\s+/g, " ").trim();
  }

  function commentTitle(comment) {
    var text = commentBodyText(comment);
    return text.slice(0, 120);
  }

  /* The media element for a click/tap inside a comment: the image, player or
   * video itself, or the image inside the tapped markdown figure. Controls,
   * avatars, links and Reddit's lightbox are rejected. */
  function commentMediaElement(target) {
    var media = null;
    try {
      media = target.closest(COMMENT_MEDIA_SELECTOR);
    } catch (error) {
      return null;
    }
    if (!media) {
      try {
        var figure = target.closest("figure.rte-media");
        media = figure ? figure.querySelector("img") : null;
      } catch (error) {
        media = null;
      }
    }
    if (!media) {
      /* The markdown image is wrapped in an image-only link; a tap on the link
       * box is a tap on the picture. Text links are left alone. */
      try {
        var link = target.closest("a");
        var linked = link ? link.querySelector(":scope > img") : null;
        if (linked && !(link.textContent || "").trim()) {
          media = linked;
        }
      } catch (error) {
        media = null;
      }
    }
    if (!media) {
      return null;
    }
    if (media.tagName === "IMG") {
      var className = media.getAttribute("class") || "";
      if (COMMENT_MEDIA_CLASS_EXCLUDE.test(className)) {
        return null;
      }
    }
    try {
      if (media.closest(COMMENT_EXCLUDED_ANCESTOR)) {
        return null;
      }
    } catch (error) {
      return null;
    }
    return media;
  }

  function commentAbsoluteUrl(raw) {
    if (!raw) {
      return "";
    }
    var url = String(raw).trim();
    if (!url) {
      return "";
    }
    if (url.indexOf("//") === 0) {
      url = "https:" + url;
    }
    if (!/^https?:/i.test(url)) {
      return "";
    }
    try {
      return new URL(url, window.location.href).href;
    } catch (error) {
      return "";
    }
  }

  /* Every image in this comment's own body (nested comments excluded), with the
   * largest usable URL per image. The tapped image must be one of them. */
  function collectCommentGalleryImages(comment) {
    var nodes;
    try {
      nodes = comment.querySelectorAll(
        'figure.rte-media img, [slot="comment"] img, .md img'
      );
    } catch (error) {
      return [];
    }
    var seen = Object.create(null);
    var images = [];
    for (var i = 0; i < nodes.length; i++) {
      var image = nodes[i];
      if (!commentOwns(comment, image)) {
        continue;
      }
      if (COMMENT_MEDIA_CLASS_EXCLUDE.test(image.getAttribute("class") || "")) {
        continue;
      }
      try {
        if (image.closest(COMMENT_EXCLUDED_ANCESTOR)) {
          continue;
        }
      } catch (error) {
        continue;
      }
      var url = galleryUrlForImage(image);
      if (!url) {
        continue;
      }
      if (seen[url]) {
        seen[url].elements.push(image);
        continue;
      }
      var width = image.naturalWidth || parseInt(image.getAttribute("width"), 10) || 0;
      var height = image.naturalHeight || parseInt(image.getAttribute("height"), 10) || 0;
      var entry = {
        url: url,
        width: width > 0 ? width : 0,
        height: height > 0 ? height : 0,
        elements: [image]
      };
      seen[url] = entry;
      images.push(entry);
    }
    return images;
  }

  function commentImageIndex(images, media) {
    var clicked = media && media.closest ? media.closest("img") : null;
    if (!clicked) {
      return -1;
    }
    for (var i = 0; i < images.length; i++) {
      var elements = images[i].elements || [];
      for (var e = 0; e < elements.length; e++) {
        if (elements[e] === clicked) {
          return i;
        }
      }
    }
    return -1;
  }

  /* The explicit stream for a comment player: its src attribute first (that is
   * what the SSR markup carries), then a light-DOM <video>, then an open shadow
   * root's <video> (GeckoView content scripts can read open shadow roots). */
  function commentPlayerSource(player) {
    var candidates = [];
    if (player.getAttribute) {
      candidates.push(
        player.getAttribute("src"),
        player.getAttribute("data-src"),
        player.getAttribute("data-video-url"),
        player.getAttribute("content-src")
      );
    }
    var video = null;
    try {
      video = player.tagName === "VIDEO" ? player : player.querySelector("video");
    } catch (error) {
      video = null;
    }
    if (video) {
      candidates.push(video.currentSrc, video.getAttribute("src"));
    }
    try {
      var shadow = player.shadowRoot;
      var shadowVideo = shadow ? shadow.querySelector("video") : null;
      if (shadowVideo) {
        candidates.push(shadowVideo.currentSrc, shadowVideo.getAttribute("src"));
      }
    } catch (error) {
      /* closed shadow root: fall back to the attributes above */
    }
    for (var i = 0; i < candidates.length; i++) {
      var url = commentAbsoluteUrl(candidates[i]);
      if (url) {
        return url;
      }
    }
    return "";
  }

  /* giphy/upload GIFs are served as an MP4 transcode (path .gif, format=mp4);
   * v.redd.it manifests are videos. The comment's content-type is the tiebreak
   * for hosts with no usable extension. */
  function commentMediaKind(player, sourceUrl, comment) {
    var url = String(sourceUrl || "").toLowerCase();
    var path = url.split("#")[0].split("?")[0];
    var contentType = comment ? (comment.getAttribute("content-type") || "").toLowerCase() : "";
    if (/\.(m3u8|mpd)$/.test(path)) {
      return "video";
    }
    if (/\.gif$/.test(path) || /[?&]format=mp4(&|$)/.test(url)) {
      return "gif";
    }
    if (/\.(mp4|m4v|webm|mkv)$/.test(path)) {
      return /v\.redd\.it/.test(url) || /cm[a-z]+_[a-z0-9]+\.mp4$/i.test(path) ? "video" : "gif";
    }
    if (contentType === "giphy" || contentType === "image") {
      return "gif";
    }
    return "video";
  }

  /* The contract only wants a hint when the path cannot tell the container: the
   * MP4 transcodes are named .gif, so they need video/mp4. */
  function commentMimeHint(sourceUrl) {
    var url = String(sourceUrl || "").toLowerCase();
    var path = url.split("#")[0].split("?")[0];
    if (/\.(m3u8|mpd|mp4|m4v|webm|mkv)$/.test(path)) {
      return "";
    }
    if (/\.gif$/.test(path) || /[?&]format=mp4(&|$)/.test(url)) {
      return "video/mp4";
    }
    return "";
  }

  /* A separate audio track only exists for progressive video-only streams
   * (packaged-media-json). HLS/DASH carry their own audio, and a comment player
   * usually has no packaged JSON at all: then the player is sent video-only. */
  function commentAudioUrl(player) {
    var raw = "";
    try {
      raw = player.getAttribute("packaged-media-json") || "";
      if (!raw) {
        var owner = player.closest("[packaged-media-json]");
        raw = owner ? owner.getAttribute("packaged-media-json") || "" : "";
      }
    } catch (error) {
      raw = "";
    }
    if (!raw) {
      return "";
    }
    var text = raw.replace(/\\\//g, "/");
    var match =
      /"audio[^"]*"\s*:\s*"(https?:[^"]+)"/i.exec(text) ||
      /(https:\/\/v\.redd\.it\/[A-Za-z0-9]+\/CMAF_AUDIO_[^"\\]+)/i.exec(text);
    return commentAbsoluteUrl(match ? match[1] : "");
  }

  function pauseCommentMedia(comment) {
    if (!comment || !comment.querySelectorAll) {
      return;
    }
    var videos = [];
    try {
      videos = comment.querySelectorAll("video");
    } catch (error) {
      videos = [];
    }
    for (var i = 0; i < videos.length; i++) {
      try {
        if (!videos[i].paused) {
          videos[i].pause();
        }
      } catch (error) {
        /* element may be gone */
      }
    }
    var players = [];
    try {
      players = comment.querySelectorAll("shreddit-player, shreddit-player-2");
    } catch (error) {
      players = [];
    }
    for (var p = 0; p < players.length; p++) {
      try {
        var shadow = players[p].shadowRoot;
        var video = shadow ? shadow.querySelector("video") : null;
        if (video && !video.paused) {
          video.pause();
        }
      } catch (error) {
        /* closed shadow root */
      }
    }
  }

  function onCommentMediaClick(event) {
    var target = event.target;
    if (!target || target.nodeType !== 1 || !target.closest) {
      return;
    }
    if (/lightbox/i.test(window.location.hash || "")) {
      return;
    }
    var comment = commentFor(target);
    if (!comment) {
      return;
    }
    var media = commentMediaElement(target);
    if (!media) {
      /* Ordinary comment text, a link, a vote/reply/more control or an avatar:
       * nothing to route, no log (this fires on every comment tap). */
      return;
    }
    var id = commentId(comment);
    var blurred = redditBlurMarked(media);
    if (blurred) {
      log("comment.media.skip reason=reddit-blur commentId=" + id + " " + blurred);
      return;
    }
    var press = commentPress;
    commentPress = { at: 0, x: 0, y: 0 };
    if (press.at) {
      var elapsed = Date.now() - press.at;
      var dx = Math.abs((event.clientX || 0) - press.x);
      var dy = Math.abs((event.clientY || 0) - press.y);
      if (elapsed > 450 || dx > 12 || dy > 12) {
        log("comment.media.skip reason=long-press commentId=" + id);
        return;
      }
    }
    var postId = commentPostId(comment);
    var title = commentTitle(comment);
    var postUrl = commentPostUrl(comment);
    if (media.tagName === "IMG") {
      var images = collectCommentGalleryImages(comment);
      if (!images.length) {
        log("comment.media.skip reason=no-images commentId=" + id);
        return;
      }
      var index = commentImageIndex(images, media);
      if (index < 0) {
        index = 0;
      }
      var gallery = {
        action: "open_gallery",
        postId: postId,
        title: title,
        postUrl: postUrl,
        images: images.map(function (image) {
          return { url: image.url, width: image.width, height: image.height };
        }),
        index: index
      };
      event.preventDefault();
      event.stopImmediatePropagation();
      pauseCommentMedia(comment);
      log(
        "comment.media.open kind=image count=" + gallery.images.length +
          " index=" + index + " commentId=" + id + " postId=" + postId
      );
      sendNative(gallery).then(
        function (reply) {
          log("comment.media.reply kind=image reply=" + safeJson(reply));
        },
        function (error) {
          logWarn("comment.media.failed kind=image error=" + describeError(error));
        }
      );
      return;
    }
    var sourceUrl = commentPlayerSource(media);
    if (!sourceUrl) {
      log("comment.media.skip reason=no-source commentId=" + id);
      return;
    }
    var kind = commentMediaKind(media, sourceUrl, comment);
    var player = {
      action: "open_player",
      postId: postId,
      title: title,
      postUrl: postUrl,
      sourceUrl: sourceUrl
    };
    var hint = commentMimeHint(sourceUrl);
    if (hint) {
      player.mimeHint = hint;
    }
    var audioUrl = commentAudioUrl(media);
    if (audioUrl) {
      player.audioUrl = audioUrl;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    pauseCommentMedia(comment);
    log(
      "comment.media.open kind=" + kind + " count=1 index=0" +
        " commentId=" + id + " postId=" + postId + " source=" + sourceUrl
    );
    sendNative(player).then(
      function (reply) {
        log("comment.media.reply kind=" + kind + " reply=" + safeJson(reply));
      },
      function (error) {
        logWarn("comment.media.failed kind=" + kind + " error=" + describeError(error));
      }
    );
  }

  function startCommentMediaTrigger() {
    /* Registered before the post gallery/player handlers, and it stops the event
     * at document capture, so a comment tap reaches exactly one handler. */
    document.addEventListener("click", onCommentMediaClick, true);
    document.addEventListener(
      "pointerdown",
      function (event) {
        var target = event.target;
        if (!target || !target.closest) {
          return;
        }
        var comment = commentFor(target);
        if (!comment || !commentMediaElement(target)) {
          return;
        }
        commentPress = {
          at: Date.now(),
          x: event.clientX || 0,
          y: event.clientY || 0
        };
      },
      true
    );
  }

  /* --- comment GIF autoplay (v0.2d) --------------------------------------- */

  /* Comment GIFs are <shreddit-player gif autoplay media-placement="comment">
   * elements whose src is an MP4 transcode; the real <video> lives in the
   * player's open shadow root. Reddit's own autoplay stays idle in GeckoView
   * (no host preference/user gesture), so the skin drives the video itself:
   * muted and looping, only while at least half of the player is visible, at
   * most GIF_AUTOPLAY_MAX at once, paused off screen and whenever the page is
   * hidden, and re-muted if anything tries to unmute it. Normal videos,
   * v.redd.it videos and post media are never started. */

  var GIF_AUTOPLAY_MAX = 3;
  var GIF_AUTOPLAY_RATIO = 0.5;
  var gifCandidates = [];
  var gifState = new WeakMap();
  var gifObserver = null;
  var gifReconcileTimer = 0;
  var gifDiscoveryTimer = 0;
  var gifKeepAliveTimer = 0;
  var gifPlaying = 0;

  function gifAutoplayEligible(root) {
    if (!root || !root.closest) {
      return false;
    }
    var comment = root.closest(COMMENT_ROOT_SELECTOR);
    if (!comment) {
      return false;
    }
    /* Comment-ad players live in the ad slot, not in a shreddit-comment, but
     * guard anyway so an ad can never be started by the skin. */
    try {
      if (root.closest('[slot="expanded-video-player"]')) {
        return false;
      }
    } catch (error) {
      return false;
    }
    var src = commentPlayerSource(root);
    if (!src) {
      return false;
    }
    return commentMediaKind(root, src, comment) === "gif";
  }

  function gifVideoFor(root) {
    var video = null;
    try {
      if (root.tagName === "VIDEO") {
        video = root;
      } else {
        var shadow = root.shadowRoot;
        video = shadow ? shadow.querySelector("video") : root.querySelector("video");
      }
    } catch (error) {
      video = null;
    }
    return video;
  }

  function gifVisibleRatio(root) {
    if (!root || !root.isConnected) {
      return 0;
    }
    var rect = root.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return 0;
    }
    var viewportHeight = window.innerHeight || 0;
    var top = Math.max(0, rect.top);
    var bottom = Math.min(viewportHeight, rect.bottom);
    var visible = bottom - top;
    if (visible <= 0) {
      return 0;
    }
    return Math.min(1, visible / rect.height);
  }

  function gifEnsureVideo(candidate) {
    if (!candidate.video) {
      candidate.video = gifVideoFor(candidate.root);
    }
    if (candidate.video && !candidate.video.currentSrc && !candidate.video.getAttribute("src")) {
      /* Reddit loads the transcode lazily; a visible candidate can load it now. */
      var src = commentPlayerSource(candidate.root);
      if (src) {
        try {
          candidate.video.src = src;
        } catch (error) {
          /* keep the lazy path */
        }
      }
    }
    return candidate.video;
  }

  function hookGifVideo(candidate, video) {
    if (video.__butterGifHooked) {
      return;
    }
    video.__butterGifHooked = true;
    video.addEventListener("playing", function () {
      if (candidate.playing) {
        return;
      }
      candidate.playing = true;
      gifPlaying++;
      log("gif.autoplay start count=" + gifPlaying + " total=" + gifCandidates.length);
    });
    video.addEventListener("pause", function () {
      if (!candidate.playing) {
        return;
      }
      candidate.playing = false;
      gifPlaying = Math.max(0, gifPlaying - 1);
      /* Only our own pauses are worth a line; a pause by Reddit's player while
       * the GIF is still wanted is retried silently by the keep-alive. */
      if (!candidate.wanted) {
        log("gif.autoplay pause count=" + gifPlaying + " reason=" + (candidate.pauseReason || "inline"));
      }
      candidate.pauseReason = "";
    });
  }

  function gifPlay(candidate) {
    if (candidate.wanted) {
      return true;
    }
    var video = gifEnsureVideo(candidate);
    if (!video) {
      return false;
    }
    candidate.wanted = true;
    candidate.lastAttempt = Date.now();
    /* Never audible: mute on the property, the default and the attribute, so
     * any player resetting one of them cannot unmute the GIF. */
    video.muted = true;
    video.defaultMuted = true;
    video.setAttribute("muted", "");
    video.loop = true;
    video.playsInline = true;
    hookGifVideo(candidate, video);
    if (state.debug) {
      log(
        "gif.autoplay.diag muted=" + video.muted +
          " defaultMuted=" + video.defaultMuted +
          " paused=" + video.paused +
          " readyState=" + video.readyState +
          " src=" + (video.currentSrc || video.getAttribute("src") || "-")
      );
    }
    try {
      var promise = video.play();
      if (promise && typeof promise.catch === "function") {
        promise.catch(function (error) {
          candidate.wanted = false;
          if (!candidate.rejectLogged) {
            candidate.rejectLogged = true;
            logWarn(
              "gif.autoplay.blocked name=" + (error && error.name) +
                " message=" + (error && error.message)
            );
          }
        });
      }
    } catch (error) {
      candidate.wanted = false;
      if (!candidate.rejectLogged) {
        candidate.rejectLogged = true;
        logWarn("gif.autoplay.blocked " + describeError(error));
      }
    }
    return true;
  }

  function gifPause(candidate, reason) {
    candidate.wanted = false;
    candidate.pauseReason = reason;
    var video = candidate.video || gifVideoFor(candidate.root);
    if (video) {
      try {
        video.pause();
      } catch (error) {
        /* element may be gone */
      }
    }
    /* A video that never started has no pause event; drop its bookkeeping. */
    if (candidate.playing) {
      candidate.playing = false;
      gifPlaying = Math.max(0, gifPlaying - 1);
      log("gif.autoplay pause count=" + gifPlaying + " reason=" + reason);
    }
  }

  function gifReconcile(reason) {
    gifReconcileTimer = 0;
    var hidden = !!document.hidden;
    var visible = [];
    for (var i = 0; i < gifCandidates.length; i++) {
      var candidate = gifCandidates[i];
      if (!candidate.root.isConnected) {
        candidate.ratio = 0;
        continue;
      }
      candidate.ratio = hidden ? 0 : gifVisibleRatio(candidate.root);
      if (candidate.ratio >= GIF_AUTOPLAY_RATIO) {
        visible.push(candidate);
      }
    }
    visible.sort(function (a, b) {
      return b.ratio - a.ratio;
    });
    var desired = visible.slice(0, GIF_AUTOPLAY_MAX);
    var desiredSet = new Set(desired);
    for (var p = gifCandidates.length - 1; p >= 0; p--) {
      var stopped = gifCandidates[p];
      if (!stopped.wanted || desiredSet.has(stopped)) {
        continue;
      }
      var pauseReason = hidden ? "hidden" : stopped.ratio >= GIF_AUTOPLAY_RATIO ? "cap" : "offscreen";
      gifPause(stopped, pauseReason);
    }
    for (var d = 0; d < desired.length; d++) {
      if (!desired[d].wanted) {
        gifPlay(desired[d]);
      }
    }
  }

  function scheduleGifReconcile() {
    if (gifReconcileTimer) {
      return;
    }
    gifReconcileTimer = window.setTimeout(function () {
      gifReconcile("observe");
    }, 120);
  }

  function gifForgetDisconnected() {
    if (!gifCandidates.length) {
      return;
    }
    var kept = [];
    for (var i = 0; i < gifCandidates.length; i++) {
      var candidate = gifCandidates[i];
      if (candidate.root.isConnected) {
        kept.push(candidate);
        continue;
      }
      if (candidate.playing) {
        gifPause(candidate, "removed");
      }
      if (gifObserver) {
        gifObserver.unobserve(candidate.root);
      }
    }
    gifCandidates = kept;
  }

  function syncGifCandidates() {
    gifDiscoveryTimer = 0;
    if (!gifObserver) {
      return;
    }
    var nodes;
    try {
      nodes = document.querySelectorAll("shreddit-comment " + COMMENT_PLAYER_SELECTOR);
    } catch (error) {
      return;
    }
    gifForgetDisconnected();
    var added = 0;
    for (var i = 0; i < nodes.length; i++) {
      var root = nodes[i];
      if (gifState.has(root)) {
        continue;
      }
      if (!gifAutoplayEligible(root)) {
        continue;
      }
      var candidate = {
        root: root,
        comment: root.closest(COMMENT_ROOT_SELECTOR),
        video: gifVideoFor(root),
        ratio: 0,
        playing: false,
        wanted: false
      };
      gifState.set(root, candidate);
      gifCandidates.push(candidate);
      gifObserver.observe(root);
      added++;
    }
    if (added) {
      if (state.debug) {
        log("gif.autoplay observe candidates=" + gifCandidates.length + " added=" + added);
      }
      scheduleGifReconcile();
    }
  }

  function scheduleGifDiscovery() {
    if (gifDiscoveryTimer) {
      return;
    }
    gifDiscoveryTimer = window.setTimeout(syncGifCandidates, 500);
  }

  function gifKeepAlive() {
    if (document.hidden) {
      return;
    }
    var now = Date.now();
    for (var i = 0; i < gifCandidates.length; i++) {
      var candidate = gifCandidates[i];
      if (!candidate.root.isConnected) {
        continue;
      }
      var video = candidate.video || gifVideoFor(candidate.root);
      if (!video) {
        continue;
      }
      if (video && !video.muted) {
        video.muted = true;
        video.defaultMuted = true;
        video.setAttribute("muted", "");
        video.loop = true;
      }
      if (!candidate.wanted || candidate.playing) {
        continue;
      }
      /* Reddit's player may have paused (or rejected) a visible GIF; retry at a
       * human pace so a blocked policy cannot spin the main thread. */
      if (candidate.lastAttempt && now - candidate.lastAttempt < 2000) {
        continue;
      }
      candidate.lastAttempt = now;
      try {
        var promise = video.play();
        if (promise && typeof promise.catch === "function") {
          promise.catch(function () {});
        }
      } catch (error) {
        /* retried on the next keep-alive */
      }
    }
  }

  function startCommentGifAutoplay() {
    if (typeof window.IntersectionObserver !== "function") {
      log("gif.autoplay.skip reason=no-intersection-observer");
      return;
    }
    gifObserver = new IntersectionObserver(
      function (entries) {
        for (var i = 0; i < entries.length; i++) {
          var candidate = gifState.get(entries[i].target);
          if (candidate) {
            candidate.ratio = entries[i].intersectionRatio;
          }
        }
        scheduleGifReconcile();
      },
      { threshold: [0, 0.25, 0.5, 0.6, 1] }
    );
    syncGifCandidates();
    window.setInterval(gifKeepAlive, 1000);
    document.addEventListener("visibilitychange", function () {
      scheduleGifReconcile();
    });
  }

  /* --- surface media coverage (v0.2n) -------------------------------------- */

  /* Feed cards render the picture below an absolute post-link anchor
   * (`a.absolute.inset-0`), so a tap on a card picture targets that anchor and
   * the existing gallery/player handlers, which need the media element in the
   * target chain, bail out (`gallery.skip reason=not-media`) and the post
   * overlay opens instead. This module resolves the media under the pointer and
   * routes the tap the same way a direct media tap is routed:
   *  - the tap point must be inside the rendered picture: a tap on the card
   *    letterbox/backdrop keeps opening the post overlay;
   *  - image and gallery cards open the gallery at the slide under the finger;
   *  - video cards keep the existing player path (post URL resolution);
   *  - gallery arrows, video controls, votes and text links are never media;
   *  - link posts keep Reddit's link behaviour (a preview is not media the user
   *    chose to view);
   *  - post-body markdown images accept image-only links and figure targets and
   *    collect the body images with the tapped index;
   *  - post-body markdown videos send an explicit source to the player (never
   *    the post's own video URL); no source means a logged skip.
   * Comment media is owned by the v0.2c handler and is never reached here. */

  var SURFACE_MEDIA_SELECTOR = "img, shreddit-player, shreddit-player-2, video";
  var SURFACE_CONTROL_SELECTOR =
    'button, [role="button"], [aria-label*="previous" i], ' +
    '[aria-label*="next" i], [aria-label*="play" i], [aria-label*="pause" i], ' +
    '[aria-label*="mute" i], [aria-label*="volume" i]';

  function surfacePostType(post) {
    return post ? (post.getAttribute("post-type") || "").toLowerCase() : "";
  }

  function isSurfaceMediaElement(element) {
    if (!element || element.nodeType !== 1) {
      return false;
    }
    var tag = element.tagName;
    if (tag === "IMG") {
      var className = element.getAttribute("class") || "";
      if (/post-background-image-filter|avatar|icon|emote|flair/i.test(className)) {
        return false;
      }
      try {
        if (element.closest('[slot="post-media-container"]')) {
          return true;
        }
      } catch (error) {
        /* keep looking */
      }
      try {
        if (element.closest(".md")) {
          return true;
        }
      } catch (error) {
        /* not markdown */
      }
      return false;
    }
    if (tag === "SHREDDIT-PLAYER" || tag === "SHREDDIT-PLAYER-2" || tag === "VIDEO") {
      try {
        if (element.closest('[slot="post-media-container"]')) {
          return true;
        }
      } catch (error) {
        /* keep looking */
      }
      try {
        if (element.closest(".md")) {
          return true;
        }
      } catch (error) {
        /* not markdown */
      }
      return false;
    }
    return false;
  }

  /* Rect scan over the media in root: the card overlay anchor (and Reddit's
   * own click plumbing) can leave the picture with pointer-events none, so hit
   * testing via elementsFromPoint does not see it on device. The rendered box
   * of the media is still exact, so use the smallest box containing the point. */
  function surfaceMediaByRect(root, x, y) {
    var nodes;
    try {
      nodes = root.querySelectorAll(SURFACE_MEDIA_SELECTOR);
    } catch (error) {
      return null;
    }
    var best = null;
    for (var i = 0; i < nodes.length; i++) {
      var element = nodes[i];
      if (!isSurfaceMediaElement(element)) {
        continue;
      }
      var rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        continue;
      }
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
        continue;
      }
      var area = rect.width * rect.height;
      if (!best || area < best.area) {
        best = { element: element, area: area };
      }
    }
    return best ? best.element : null;
  }

  /* The media element under the tap point inside root, if the point is really
   * inside that element's rendered box (not the letterbox around it). */
  function surfaceMediaUnderPoint(event, root) {
    if (!root) {
      return null;
    }
    var x = event.clientX || 0;
    var y = event.clientY || 0;
    var stack = [];
    try {
      stack = document.elementsFromPoint(x, y) || [];
    } catch (error) {
      stack = [];
    }
    for (var i = 0; i < stack.length; i++) {
      var element = stack[i];
      if (!element || element.nodeType !== 1) {
        continue;
      }
      try {
        if (element.closest(SURFACE_CONTROL_SELECTOR)) {
          continue;
        }
      } catch (error) {
        continue;
      }
      var media = null;
      try {
        media = element.closest(SURFACE_MEDIA_SELECTOR);
      } catch (error) {
        media = null;
      }
      if (!media || !root.contains(media) || !isSurfaceMediaElement(media)) {
        continue;
      }
      var rect = media.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        continue;
      }
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
        continue;
      }
      return media;
    }
    return surfaceMediaByRect(root, x, y);
  }

  /* Explicit player for a video outside the post media card (post body
   * markdown): the post URL would resolve the wrong video, so send the real
   * source, with a hint only when the path cannot tell the container. */
  function openExplicitPlayerForMedia(event, media, post, via) {
    var postId = galleryPostId(post);
    var sourceUrl = commentPlayerSource(media);
    if (!sourceUrl) {
      log("player.skip reason=no-source postId=" + postId + " via=" + via);
      return false;
    }
    var kind = commentMediaKind(media, sourceUrl, post);
    event.preventDefault();
    event.stopImmediatePropagation();
    pausePostVideo(post);
    var payload = {
      action: "open_player",
      postId: postId,
      title: galleryTitle(post),
      postUrl: playerPostUrl(post),
      sourceUrl: sourceUrl
    };
    var hint = commentMimeHint(sourceUrl);
    if (hint) {
      payload.mimeHint = hint;
    }
    var audioUrl = commentAudioUrl(media);
    if (audioUrl) {
      payload.audioUrl = audioUrl;
    }
    log(
      "player.open explicit kind=" + kind + " postId=" + postId + " via=" + via +
        " source=" + sourceUrl
    );
    sendNative(payload).then(
      function (reply) {
        log("player.open reply=" + safeJson(reply));
      },
      function (error) {
        logWarn("player.open failed: " + describeError(error));
      }
    );
    return true;
  }

  /* Resolve an image from a markdown image-only link or a figure (both wrap the
   * picture, so the click target may not be the img itself). */
  function markdownImageFromTarget(target) {
    var anchor = null;
    var figure = null;
    try {
      anchor = target.closest("a");
      figure = target.closest("figure");
    } catch (error) {
      return null;
    }
    if (anchor) {
      var linked = anchor.querySelector("img");
      if (linked && !(anchor.textContent || "").trim() && isSurfaceMediaElement(linked)) {
        return linked;
      }
    }
    if (figure) {
      var figureImage = figure.querySelector("img");
      if (figureImage && isSurfaceMediaElement(figureImage)) {
        return figureImage;
      }
    }
    return null;
  }

  function onSurfaceMediaClick(event) {
    var target = event.target;
    if (!target || target.nodeType !== 1 || !target.closest) {
      return;
    }
    if (/lightbox/i.test(window.location.hash || "")) {
      return;
    }
    try {
      if (target.closest(SURFACE_CONTROL_SELECTOR)) {
        /* Gallery arrows and media controls keep their own behaviour. */
        return;
      }
    } catch (error) {
      /* fall through */
    }
    var post = galleryPostFor(target);
    if (!post) {
      return;
    }
    /* Comments have their own handler (v0.2c); never double-route. */
    try {
      if (target.closest(COMMENT_ROOT_SELECTOR)) {
        return;
      }
    } catch (error) {
      return;
    }
    var blurred = redditBlurredPost(post);
    if (blurred) {
      /* Reddit is blurring this media (NSFW or spoiler): its own reveal owns
       * the tap, so the skin leaves the event alone. */
      log("surface.skip reason=reddit-blur postId=" + (galleryPostId(post) || "-") + " " + blurred);
      return;
    }
    var direct = null;
    try {
      direct = target.closest(SURFACE_MEDIA_SELECTOR);
    } catch (error) {
      direct = null;
    }
    var mdRoot = null;
    try {
      mdRoot = target.closest(".md");
    } catch (error) {
      mdRoot = null;
    }
    if (mdRoot && !post.contains(mdRoot)) {
      mdRoot = null;
    }
    if (direct && isSurfaceMediaElement(direct)) {
      if (mdRoot && (direct.tagName === "VIDEO" ||
          direct.tagName === "SHREDDIT-PLAYER" || direct.tagName === "SHREDDIT-PLAYER-2")) {
        /* Post-body video: explicit source, not the post's resolution. */
        if (surfacePostType(post) === "link") {
          return;
        }
        openExplicitPlayerForMedia(event, direct, post, "md");
        return;
      }
      if (mdRoot && direct.tagName === "IMG") {
        /* A text post can embed a video next to its pictures; the post-level
         * video check in onGalleryClick must not disable its image gallery. */
        openGalleryFromPost(event, post, direct, "md");
        return;
      }
      /* Direct card media taps keep the existing handlers. */
      return;
    }
    var container = null;
    try {
      container = target.closest('[slot="post-media-container"]');
    } catch (error) {
      container = null;
    }
    if (!container && !mdRoot) {
      return;
    }
    if (container && surfacePostType(post) === "link") {
      /* Link post preview: let Reddit follow the link. */
      return;
    }
    var media = container
      ? surfaceMediaUnderPoint(event, container)
      : surfaceMediaUnderPoint(event, mdRoot);
    if (!media && mdRoot) {
      media = markdownImageFromTarget(target);
    }
    if (!media) {
      /* Card letterbox or backdrop: the card's post-link click stays intact. */
      return;
    }
    if (media.tagName === "IMG") {
      openGalleryFromPost(event, post, media, container ? "card" : "md");
      return;
    }
    if (mdRoot && !container) {
      openExplicitPlayerForMedia(event, media, post, "md");
    }
    /* A video inside the post media container keeps the existing player path. */
  }

  function startSurfaceMediaTrigger() {
    document.addEventListener("click", onSurfaceMediaClick, true);
  }

  /* --- Boost-style media cards (v0.2.2b) ----------------------------------- */

  /* Replaces Reddit's inline media presentation on the feed and the post page
   * with one card of our own:
   *
   *   [slot="post-media-container"]
   *     <div class="butter-card" data-butter-card-node="1">
   *       <div class="butter-card-media" style="aspect-ratio: W/H">
   *         <img class="butter-card-img" src="…">   (poster for a video)
   *         <span class="butter-card-play">…</span>  (video only)
   *         <span class="butter-card-badge">…</span> (gallery count / duration)
   *
   * Reddit's own media wrapper stays in the DOM but is hidden by cleanup.css
   * (`[data-butter-card] > :not([data-butter-card-node])`), which keeps the
   * post's data (gallery slides, the player's HLS URL, the blurre-d markers) and
   * Reddit's own click plumbing intact; only the presentation is ours.
   *
   * The media box gets its height from the same aspect ratio Reddit measured
   * (or, for video, the real encoded dimensions from packaged-media-json), so
   * the box is reserved before the picture loads and cannot jump. The legacy
   * v0.2f sizing rules are excluded for card media (see cleanup.css): Reddit's
   * min-height/max-height letterboxing is exactly the blank space the user
   * reported (measured: 172 px and 335 px under gallery cards, 43 px under a
   * wide image on the post page).
   *
   * Scope: image, gallery and video posts that have a media container, on the
   * feed and the post page. Link, text, poll, multi-media, crosspost, ad and
   * comment media are left exactly as Reddit renders them. A post Reddit still
   * marks blurred/spoiler is left alone so Reddit's own reveal keeps working;
   * the card is rendered by the next sweep after the reveal. Anything the
   * renderer cannot identify fails safe: Reddit's presentation is untouched.
   *
   * Interactions: a capture click on the card routes image/gallery to Butter's
   * viewer (the same payload as a direct media tap) and video to Butter's
   * player (post URL resolution). Vote, comment, share, overflow, title and
   * link clicks are outside the media slot and are never intercepted. */

  var CARD_KINDS = { image: "image", gallery: "gallery", video: "video" };
  var CARD_HIDE_ATTR = "data-butter-card";
  var CARD_NODE_ATTR = "data-butter-card-node";
  /* v0.3c: Reddit's own media element under a crosspost card. It stays in the
   * DOM (the post's data and Reddit's listeners need it) but is hidden.
   * v0.3.1e: this is the whole embedded medium (the element directly under the
   * crosspost media area), including Reddit's ratio container when one wraps
   * the player; see cardCrosspostSurface. */
  var CARD_ORIGINAL_ATTR = "data-butter-card-original";
  /* v0.3.1e: the crosspost credit/title block above the card; marked so
   * cleanup.css can tighten Reddit's 12 px margin-bottom (no gap above media). */
  var CARD_CROSSPOST_TITLE_ATTR = "data-butter-card-crosspost-title";
  var cardSweepTimer = 0;
  var cardSweepReasons = Object.create(null);
  var cardStats = { rendered: 0, removed: 0, skipped: 0, byKind: { image: 0, gallery: 0, video: 0 } };
  var cardLastSkip = new WeakMap();

  function cardLog(message) {
    log("card " + message);
  }

  function cardSkip(reason, post, detail) {
    cardStats.skipped++;
    var key = post || null;
    if (key) {
      if (cardLastSkip.get(key) === reason) {
        return;
      }
      cardLastSkip.set(key, reason);
    }
    cardLog(
      "skip reason=" + reason +
        " postId=" + (post ? galleryPostId(post) : "-") +
        (detail ? " " + detail : "")
    );
  }

  function cardNumber(value) {
    var parsed = parseFloat(value);
    return isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  function cardAspectFromStyle(element) {
    if (!element) {
      return 0;
    }
    var style = "";
    try {
      style = element.getAttribute("style") || "";
    } catch (error) {
      return 0;
    }
    var match = /aspect-ratio\s*:\s*([0-9.]+)(?:\s*\/\s*([0-9.]+))?/i.exec(style);
    if (!match) {
      return 0;
    }
    var width = cardNumber(match[1]);
    var height = match[2] ? cardNumber(match[2]) : 1;
    if (!width || !height) {
      return 0;
    }
    return width / height;
  }

  function cardRatioFromImage(image) {
    if (!image) {
      return 0;
    }
    var width = cardNumber(image.naturalWidth) || cardNumber(image.getAttribute("width"));
    var height = cardNumber(image.naturalHeight) || cardNumber(image.getAttribute("height"));
    if (width && height) {
      return width / height;
    }
    return 0;
  }

  function cardImageUrl(image) {
    if (!image) {
      return "";
    }
    var candidates = [
      image.currentSrc,
      image.getAttribute("src"),
      /* Reddit lazy-hydrates gallery slides: slides after the first carry their
       * URL in data-lazy-src until the carousel reaches them. The card builds
       * its own track, so read the lazy URL directly. */
      image.getAttribute("data-lazy-src"),
      image.getAttribute("data-src"),
      largestFromSrcset(image.getAttribute("srcset") || image.getAttribute("data-srcset") ||
        image.getAttribute("data-lazy-srcset"))
    ];
    for (var i = 0; i < candidates.length; i++) {
      var url = candidates[i];
      if (typeof url === "string" && url && !/^data:/i.test(url)) {
        return url;
      }
    }
    return "";
  }

  function cardIsBackgroundImage(image) {
    var className = image.getAttribute("class") || "";
    return /post-background-image-filter|img-backdrop/i.test(className);
  }

  function cardIsCardImage(image) {
    return !!(image && image.closest && image.closest(".butter-card"));
  }

  /* The post's media container, but never a comment's or a nested crosspost's. */
  function cardMediaSlot(post) {
    var slots;
    try {
      slots = post.querySelectorAll('[slot="post-media-container"]');
    } catch (error) {
      return null;
    }
    for (var i = 0; i < slots.length; i++) {
      var slot = slots[i];
      if (slot.closest("shreddit-post") !== post) {
        continue;
      }
      if (slot.closest("shreddit-comment")) {
        continue;
      }
      return slot;
    }
    return null;
  }

  function cardPostInScope(post) {
    if (!post || post.nodeType !== 1 || post.tagName.toLowerCase() !== "shreddit-post") {
      return false;
    }
    try {
      if (post.closest("shreddit-comment")) {
        return false;
      }
      /* Crossposted posts render a nested <shreddit-post>; leave that to Reddit
       * for v0.2.2b so the outer crosspost card cannot end up with two cards. */
      var outer = post.parentElement ? post.parentElement.closest("shreddit-post") : null;
      if (outer) {
        return false;
      }
    } catch (error) {
      return false;
    }
    return true;
  }

  function cardKindFor(post, slot) {
    var type = surfacePostType(post);
    if (type === "link" || post.hasAttribute("is-link-post")) {
      return "";
    }
    /* Only the three media card kinds are rebuilt. Crossposts, text and poll
     * posts, multi-media posts and ads keep Reddit's own presentation; a post
     * whose type changes during hydration therefore has its card removed on the
     * next sweep instead of showing a stale one. */
    if (type && ["image", "gallery", "video"].indexOf(type) === -1) {
      return "";
    }
    if (type === "video") {
      return "video";
    }
    if (type === "gallery") {
      return "gallery";
    }
    if (type === "image") {
      return "image";
    }
    /* post-type can be absent while Reddit hydrates; fall back to the markup. */
    var player = null;
    var gallery = null;
    try {
      player = slot.querySelector(
        'shreddit-player[src], shreddit-player-2[src], video[src], [data-post-click-location="video-player"]'
      );
      gallery = slot.querySelector("gallery-carousel, shreddit-gallery-carousel");
    } catch (error) {
      return "";
    }
    if (player) {
      return "video";
    }
    if (gallery) {
      return "gallery";
    }
    if (slot.querySelector("[data-post-media-primary]")) {
      return "image";
    }
    return "";
  }

  /* v0.3c: crossposts are carded too. Reddit renders one as an outer
   * `shreddit-post[post-type="crosspost"]` whose media slot has no nested post:
   *
   *   [slot="post-media-container"]
   *     <div class="relative …">                  (the crosspost wrapper)
   *       <a class="absolute inset-0">            (whole-post link)
   *       <div class="mt-md mb-sm mx-sm">         (credit bar + embedded title)
   *       <div class="mb-md">                     (the embedded media area)
   *         <gallery-carousel> | <div data-aspect-ratio-container> | player
   *       <div class="text-…">                    (votes / comments line)
   *
   * The credit bar, embedded title and vote line stay Reddit's; only the
   * embedded medium is replaced, so the crosspost keeps its context. */
  function cardPostIsCrosspost(post) {
    try {
      return surfacePostType(post) === "crosspost" || post.hasAttribute("is-crosspost");
    } catch (error) {
      return false;
    }
  }

  function cardCrosspostSurface(post) {
    if (!cardPostIsCrosspost(post)) {
      return null;
    }
    var slot = null;
    try {
      slot = post.querySelector('[slot="post-media-container"]');
    } catch (error) {
      return null;
    }
    if (!slot || slot.closest("shreddit-post") !== post || slot.closest("shreddit-comment")) {
      return null;
    }
    var media = null;
    var kind = "";
    try {
      media = slot.querySelector("gallery-carousel, shreddit-gallery-carousel");
      if (media) {
        kind = "gallery";
      } else {
        media = slot.querySelector(
          'shreddit-player[src], shreddit-player-2[src], video[src], ' +
            '[data-post-click-location="video-player"]'
        );
        if (media) {
          kind = "video";
        }
      }
      if (!media) {
        var ratioBox = slot.querySelector("[data-aspect-ratio-container]");
        if (ratioBox && ratioBox.querySelector("img")) {
          media = ratioBox;
          kind = "image";
        }
      }
    } catch (error) {
      return null;
    }
    if (!media || !kind) {
      return null;
    }
    /* The medium must belong to the crosspost's own DOM. An older Reddit shape
     * nests a whole <shreddit-post> inside the crosspost; that post owns its
     * media, so the outer crosspost leaves it alone (fail-safe). */
    try {
      if (media.closest("shreddit-post") !== post) {
        return null;
      }
    } catch (error) {
      return null;
    }
    /* Climb to the embedded media area: the direct child of the crosspost
     * wrapper that holds the medium, never the wrapper with the credit bar. */
    var wrapper = media;
    while (wrapper.parentElement && wrapper.parentElement !== slot) {
      wrapper = wrapper.parentElement;
    }
    if (wrapper === media || wrapper === slot) {
      return null;
    }
    var mount = media;
    while (mount.parentElement && mount.parentElement !== wrapper) {
      mount = mount.parentElement;
    }
    if (!mount || mount === wrapper || mount === slot) {
      return null;
    }
    /* v0.3.1e: hide the whole embedded medium, not only the player or picture
     * inside Reddit's wrapper. A crossposted video is now wrapped in a
     * [data-aspect-ratio-container] box (measured: aspect-ratio 1/1, 364 px
     * tall at card width); hiding only the inner shreddit-player leaves that
     * box reserving its height above the card — the blank band the user saw.
     * The element directly under the mount (the ratio container, an async
     * loader, or the medium itself) collapses the entire embedded medium, and
     * the card appended to the mount then starts at its top. */
    var embed = media;
    while (embed.parentElement && embed.parentElement !== mount) {
      embed = embed.parentElement;
    }
    if (embed === mount || !mount.contains(embed)) {
      return null;
    }
    return { kind: kind, slot: slot, mount: mount, media: embed, crosspost: true };
  }

  /* The element that owns the card and the Reddit node the card replaces:
   * a normal post's media slot, or a crosspost's embedded media area. */
  function cardSurfaceFor(post) {
    /* Check the crosspost marker first: while Reddit hydrates, a crosspost can
     * temporarily have no post-type while its slot already holds the embedded
     * gallery, and carding the outer slot would hide the credit bar/title. */
    if (cardPostIsCrosspost(post)) {
      return cardCrosspostSurface(post);
    }
    var slot = cardMediaSlot(post);
    if (slot) {
      var kind = cardKindFor(post, slot);
      if (CARD_KINDS[kind]) {
        return { kind: kind, slot: slot, mount: slot, media: null, crosspost: false };
      }
    }
    return null;
  }

  function cardSurfaceDescriptor(post, surface) {
    if (!surface) {
      return null;
    }
    if (!surface.crosspost) {
      return cardDescriptor(post, surface.slot);
    }
    var mount = surface.mount;
    if (surface.kind === "gallery") {
      return cardGalleryDescriptor(post, mount);
    }
    if (surface.kind === "video") {
      return cardVideoDescriptor(post, mount);
    }
    return cardImageDescriptor(post, mount);
  }

  /* v0.3.1e: the crosspost credit/title block directly above the mount, never a
   * block inside the mount itself. Null when Reddit's shape has no such block. */
  function cardCrosspostTitleBlock(post, mount) {
    var credit = null;
    try {
      credit = post.querySelector(".crosspost-credit-bar");
    } catch (error) {
      credit = null;
    }
    var block = credit ? credit.parentElement : null;
    if (!block) {
      return null;
    }
    if (mount && (block === mount || mount.contains(block))) {
      return null;
    }
    return block;
  }

  function cardCrosspostHideMedia(post, surface) {
    if (!post || !surface || !surface.media) {
      return;
    }
    try {
      var hidden = post.querySelectorAll("[" + CARD_ORIGINAL_ATTR + "]");
      for (var i = 0; i < hidden.length; i++) {
        if (hidden[i] !== surface.media) {
          hidden[i].removeAttribute(CARD_ORIGINAL_ATTR);
        }
      }
      surface.media.setAttribute(CARD_ORIGINAL_ATTR, surface.kind || "1");
      /* v0.3.1e: with the card in place the media starts directly below the
       * embedded title; mark the credit/title block so cleanup.css tightens
       * Reddit's 12 px margin-bottom to 4 px for crosspost cards. */
      var marked = post.querySelectorAll("[" + CARD_CROSSPOST_TITLE_ATTR + "]");
      for (var j = 0; j < marked.length; j++) {
        marked[j].removeAttribute(CARD_CROSSPOST_TITLE_ATTR);
      }
      var titleBlock = cardCrosspostTitleBlock(post, surface.mount);
      if (titleBlock) {
        titleBlock.setAttribute(CARD_CROSSPOST_TITLE_ATTR, "1");
      }
    } catch (error) {
      /* detached */
    }
  }

  function cardCrosspostShowMedia(post) {
    var hidden = null;
    var title = null;
    try {
      hidden = post.querySelectorAll("[" + CARD_ORIGINAL_ATTR + "]");
      title = post.querySelectorAll("[" + CARD_CROSSPOST_TITLE_ATTR + "]");
    } catch (error) {
      return;
    }
    for (var i = 0; i < hidden.length; i++) {
      hidden[i].removeAttribute(CARD_ORIGINAL_ATTR);
    }
    for (var j = 0; j < title.length; j++) {
      title[j].removeAttribute(CARD_CROSSPOST_TITLE_ATTR);
    }
  }

  function cardImageDescriptor(post, slot) {
    var aspectElement = null;
    var image = null;
    try {
      aspectElement = slot.querySelector("[data-aspect-ratio-container]");
      image = slot.querySelector("img[data-post-media-primary]");
      if (!image) {
        var images = slot.querySelectorAll("img");
        for (var i = 0; i < images.length; i++) {
          if (cardIsBackgroundImage(images[i]) || cardIsCardImage(images[i])) {
            continue;
          }
          if (images[i].getAttribute("slot") === "poster") {
            continue;
          }
          image = images[i];
          break;
        }
      }
    } catch (error) {
      return null;
    }
    if (!image) {
      return null;
    }
    var url = cardImageUrl(image);
    /* v0.3c: the picture's own ratio wins over Reddit's declared container
     * ratio. The declared box is what cropped a picture whose real shape did
     * not match it; the load handler below corrects a missing attribute too. */
    var ratio = cardRatioFromImage(image) || cardAspectFromStyle(aspectElement);
    if (!url || !ratio) {
      return null;
    }
    return {
      kind: "image",
      url: url,
      ratio: ratio,
      natural: cardRatioFromImage(image) || ratio
    };
  }

  function cardGalleryDescriptor(post, slot) {
    var carousel = null;
    try {
      carousel = slot.querySelector("gallery-carousel, shreddit-gallery-carousel");
    } catch (error) {
      return null;
    }
    if (!carousel) {
      return null;
    }
    var listNodes = [];
    try {
      listNodes = carousel.querySelectorAll('li[slot^="page-"], ul > li');
    } catch (error) {
      listNodes = [];
    }
    var slides = [];
    var seen = Object.create(null);
    for (var i = 0; i < listNodes.length; i++) {
      var images = listNodes[i].querySelectorAll("img");
      var chosen = null;
      for (var j = 0; j < images.length; j++) {
        if (cardIsBackgroundImage(images[j]) || cardIsCardImage(images[j])) {
          continue;
        }
        chosen = images[j];
        break;
      }
      if (!chosen) {
        continue;
      }
      var url = cardImageUrl(chosen);
      if (!url) {
        continue;
      }
      /* normalizeGalleryUrl collapses the reddit preview/full pair; it rejects
       * relative URLs, so fall back to the resolved absolute URL for the dedupe
       * key instead of collapsing every relative picture into one empty key. */
      var normalized = normalizeGalleryUrl(url);
      if (!normalized) {
        try {
          normalized = new URL(url, window.location.href).href;
        } catch (error) {
          normalized = url;
        }
      }
      if (seen[normalized]) {
        continue;
      }
      seen[normalized] = true;
      var width = cardNumber(chosen.naturalWidth) || cardNumber(chosen.getAttribute("width"));
      var height = cardNumber(chosen.naturalHeight) || cardNumber(chosen.getAttribute("height"));
      slides.push({ url: url, width: width, height: height });
    }
    if (!slides.length) {
      return null;
    }
    var ratio = cardAspectFromStyle(slot.querySelector("[data-aspect-ratio-container]")) ||
      (slides[0].width && slides[0].height ? slides[0].width / slides[0].height : 0);
    if (!ratio) {
      return null;
    }
    return {
      kind: "gallery",
      postId: galleryPostId(post),
      url: slides[0].url,
      ratio: ratio,
      slides: slides,
      count: slides.length
    };
  }

  function cardVideoDimensions(raw) {
    if (!raw) {
      return { ratio: 0, duration: 0 };
    }
    var data = null;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      return { ratio: 0, duration: 0 };
    }
    var best = null;
    var duration = 0;
    var keys = ["playbackMp4s", "playbackHls", "playbackDash"];
    for (var k = 0; k < keys.length; k++) {
      var playback = data && data[keys[k]];
      if (!playback || !playback.permutations) {
        continue;
      }
      if (cardNumber(playback.duration)) {
        duration = cardNumber(playback.duration);
      }
      for (var p = 0; p < playback.permutations.length; p++) {
        var source = playback.permutations[p] && playback.permutations[p].source;
        var dims = source && source.dimensions;
        if (!dims) {
          continue;
        }
        var width = cardNumber(dims.width);
        var height = cardNumber(dims.height);
        if (!width || !height) {
          continue;
        }
        if (!best || width * height > best.width * best.height) {
          best = { width: width, height: height };
        }
      }
    }
    return {
      ratio: best ? best.width / best.height : 0,
      duration: duration
    };
  }

  /* Reddit's Autoplay media account preference is the only permission source.
   * With it OFF the live player carries no autoplay attribute at all and its
   * `autoplay` property is false, so the old "true unless autoplay=false"
   * default started cards without permission (v0.2.2d regression). Only a
   * positive, observed signal may enable card autoplay; absence is not a yes. */
  function cardVideoAutoplaySignal(player) {
    if (!player) {
      return "";
    }
    try {
      if (player.getAttribute("data-butter-no-autoplay") === "true") {
        return "";
      }
      var autoplayAttr = player.getAttribute("autoplay");
      if (autoplayAttr !== null) {
        if (String(autoplayAttr).toLowerCase() === "false") {
          return "";
        }
        return "attr=autoplay";
      }
      var dataAttr = player.getAttribute("data-autoplay");
      if (dataAttr !== null) {
        if (String(dataAttr).toLowerCase() === "false") {
          return "";
        }
        return "attr=data-autoplay";
      }
      if (player.autoplay === true) {
        return "property=autoplay";
      }
      var video = null;
      if (player.shadowRoot) {
        video = player.shadowRoot.querySelector("video");
      }
      if (video) {
        if (video.autoplay === true) {
          return "shadow-video-autoplay";
        }
        if (!video.paused && video.muted) {
          return "native-muted-playing";
        }
      }
    } catch (error) {
      /* a detached/foreign player provides no positive signal */
    }
    return "";
  }

  function cardVideoAutoplayPermitted(state) {
    if (!state || !state.descriptor) {
      return false;
    }
    if (state.descriptor.autoplay) {
      return true;
    }
    if (state.autoplaySeen) {
      return true;
    }
    return false;
  }

  function cardVideoWatchNativeAutoplay(state) {
    var player = state.descriptor && state.descriptor.player;
    if (!player || !player.addEventListener || state.nativeAutoplayHandler) {
      return;
    }
    state.nativeAutoplayHandler = function () {
      if (state.userPaused) {
        return;
      }
      var video = null;
      try {
        video = player.shadowRoot ? player.shadowRoot.querySelector("video") : null;
      } catch (error) {
        video = null;
      }
      if (!video || video.muted !== true) {
        /* An audible play is Reddit's own; the card is not allowed to copy it. */
        return;
      }
      if (!state.autoplaySeen) {
        state.autoplaySeen = true;
        cardVideoLog(state, "autoplay-gate allowed=1 signal=native-muted-play");
        cardVideoSchedulePump();
      }
    };
    try {
      player.addEventListener("play", state.nativeAutoplayHandler);
      player.addEventListener("playing", state.nativeAutoplayHandler);
    } catch (error) {
      state.nativeAutoplayHandler = null;
    }
  }

  function cardVideoDescriptor(post, slot) {
    var player = null;
    try {
      player = slot.querySelector("shreddit-player, shreddit-player-2, video");
    } catch (error) {
      return null;
    }
    if (!player) {
      return null;
    }
    var poster = player.getAttribute("poster") || "";
    if (!poster) {
      var posterImage = null;
      try {
        posterImage = slot.querySelector('img[slot="poster"]');
      } catch (error) {
        posterImage = null;
      }
      if (posterImage) {
        poster = cardImageUrl(posterImage);
      }
    }
    if (!poster) {
      cardSkip("no-poster", post);
      return null;
    }
    var meta = cardVideoDimensions(player.getAttribute("packaged-media-json"));
    var ratio = meta.ratio || cardAspectFromStyle(slot.querySelector("[data-aspect-ratio-container]"));
    if (!ratio) {
      cardSkip("no-aspect", post);
      return null;
    }
    var hls = player.getAttribute("src") || "";
    var preview = player.getAttribute("preview") || "";
    function absoluteMediaUrl(url) {
      if (!url) {
        return "";
      }
      try {
        return new URL(url, window.location.href).href;
      } catch (error) {
        return url;
      }
    }
    hls = absoluteMediaUrl(hls);
    preview = absoluteMediaUrl(preview);
    var progressive = cardVideoSourceInfo(player.getAttribute("packaged-media-json"));
    var autoplaySignal = cardVideoAutoplaySignal(player);
    var autoplay = !!autoplaySignal;
    try {
      if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        autoplay = false;
      }
    } catch (error) {
      autoplay = false;
    }
    return {
      kind: "video",
      url: poster,
      ratio: ratio,
      duration: meta.duration,
      hls: hls,
      preview: preview,
      fallbackUrl: preview || (progressive.length ? progressive[0].url : ""),
      mimeHint: /\.m3u8(\?|$)/i.test(hls) ? "application/x-mpegURL" : "video/mp4",
      autoplay: autoplay,
      autoplaySignal: autoplaySignal,
      player: player
    };
  }

  function cardDescriptor(post, slot) {
    var kind = cardKindFor(post, slot);
    if (!CARD_KINDS[kind]) {
      return null;
    }
    if (kind === "image") {
      return cardImageDescriptor(post, slot);
    }
    if (kind === "gallery") {
      return cardGalleryDescriptor(post, slot);
    }
    return cardVideoDescriptor(post, slot);
  }

  function cardHash(value) {
    var hash = 5381;
    var text = String(value || "");
    for (var i = 0; i < text.length; i++) {
      hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
    }
    return hash;
  }

  function cardKey(descriptor) {
    return [
      descriptor.kind,
      descriptor.url,
      Math.round(descriptor.ratio * 10000),
      descriptor.count || 0,
      descriptor.slides ? cardHash(descriptor.slides.map(function (slide) { return slide.url; }).join("~")) : 0,
      descriptor.hls ? cardHash(descriptor.hls) : 0,
      descriptor.fallbackUrl ? cardHash(descriptor.fallbackUrl) : 0
    ].join("|");
  }

  function cardDurationText(seconds) {
    var total = Math.round(cardNumber(seconds));
    if (!total) {
      return "";
    }
    var minutes = Math.floor(total / 60);
    var rest = total % 60;
    return minutes + ":" + (rest < 10 ? "0" : "") + rest;
  }

  /* v0.3c: never crop. The media box always follows the media's own ratio at
   * the card width; the 80 % viewport cap in cleanup.css only clamps it. When
   * the clamp binds, the media is contained and this blurred copy of the same
   * picture fills the leftover area, so there is neither a crop nor a blank
   * band. When the box is not clamped the contained media covers the backdrop
   * exactly and the backdrop is invisible. */
  function cardMediaSetRatio(media, ratio) {
    if (!media) {
      return false;
    }
    var value = cardNumber(ratio);
    if (!value) {
      return false;
    }
    var rounded = Math.round(value * 10000) / 10000;
    try {
      if (Math.abs(cardMediaCurrentRatio(media) - rounded) < 0.0005) {
        return false;
      }
      media.style.setProperty("aspect-ratio", String(rounded));
      media.setAttribute("data-butter-media-ratio", String(rounded));
    } catch (error) {
      /* a browser without CSSOM aspect-ratio keeps the descriptor attributes */
    }
    return true;
  }

  function cardMediaCurrentRatio(media) {
    if (!media) {
      return 0;
    }
    var value = 0;
    try {
      value = parseFloat(media.style.getPropertyValue("aspect-ratio") || "");
    } catch (error) {
      value = parseFloat(media.getAttribute("data-butter-media-ratio") || "");
    }
    return isFinite(value) && value > 0 ? value : 0;
  }

  /* The blurred fill is only needed when the 80 % cap binds: an uncapped box is
   * covered exactly by the contained media, so creating a blur layer there
   * would cost rendering for nothing. */
  function cardBackdropCap() {
    return Math.max(1, (window.innerHeight || 800) * 0.8);
  }

  function cardMediaWidth(element) {
    if (!element) {
      return 0;
    }
    try {
      return element.clientWidth || element.getBoundingClientRect().width || 0;
    } catch (error) {
      return 0;
    }
  }

  function cardNeedsBackdrop(element, ratio) {
    var width = cardMediaWidth(element);
    return width > 0 && ratio > 0 && (width / ratio) > cardBackdropCap() + 0.5;
  }

  function cardFindBackdrop(element) {
    if (!element) {
      return null;
    }
    try {
      return element.querySelector(":scope > .butter-card-backdrop");
    } catch (error) {
      return null;
    }
  }

  function cardBackdrop(url, loading) {
    var backdrop = document.createElement("img");
    backdrop.className = "butter-card-backdrop";
    backdrop.setAttribute("alt", "");
    backdrop.setAttribute("aria-hidden", "true");
    backdrop.setAttribute("decoding", "async");
    backdrop.setAttribute("draggable", "false");
    backdrop.setAttribute("loading", loading || "lazy");
    if (url) {
      backdrop.src = url;
    }
    return backdrop;
  }

  function cardEnsureBackdrop(element, url, ratio, loading) {
    if (!element) {
      return null;
    }
    var existing = cardFindBackdrop(element);
    if (!cardNeedsBackdrop(element, ratio)) {
      if (existing) {
        existing.remove();
      }
      return null;
    }
    if (existing) {
      if (url && existing.getAttribute("src") !== url) {
        existing.src = url;
      }
      return existing;
    }
    if (!url) {
      return null;
    }
    var backdrop = cardBackdrop(url, loading);
    try {
      element.insertBefore(backdrop, element.firstChild);
    } catch (error) {
      element.appendChild(backdrop);
    }
    return backdrop;
  }

  function cardBackdropSync(card) {
    if (!card || !card.isConnected) {
      return;
    }
    var kind = card.getAttribute("data-butter-card-kind");
    var media = null;
    try {
      media = card.querySelector(".butter-card-media");
    } catch (error) {
      media = null;
    }
    if (!media) {
      return;
    }
    if (kind === "gallery") {
      var slides = null;
      try {
        slides = card.querySelectorAll(".butter-gallery-slide");
      } catch (error) {
        slides = null;
      }
      if (!slides) {
        return;
      }
      for (var i = 0; i < slides.length; i++) {
        cardEnsureBackdrop(
          slides[i],
          slides[i].getAttribute("data-butter-slide-url") || "",
          cardGallerySlideRatio(slides[i]),
          "lazy"
        );
      }
      return;
    }
    var medium = null;
    try {
      medium = card.querySelector("video.butter-video") || card.querySelector(".butter-card-img");
    } catch (error) {
      medium = null;
    }
    if (!medium) {
      return;
    }
    var url = kind === "video" ? medium.getAttribute("poster") || "" : medium.getAttribute("src") || "";
    cardEnsureBackdrop(media, url, cardNaturalRatio(medium) || cardMediaCurrentRatio(media), "lazy");
  }

  function cardBackdropSyncAll() {
    var cards = null;
    try {
      cards = document.querySelectorAll(".butter-card");
    } catch (error) {
      return;
    }
    for (var i = 0; i < cards.length; i++) {
      cardBackdropSync(cards[i]);
    }
  }

  /* v0.3d: decode the next slide before the finger reaches it. A first swipe
   * right after launch used to pay for the incoming picture's decode inside the
   * gesture's frame budget. */
  function cardPredecode(image) {
    if (!image || typeof image.decode !== "function") {
      return;
    }
    try {
      var promise = image.decode();
      if (promise && promise.catch) {
        promise.catch(function () { /* decode is best effort */ });
      }
    } catch (error) {
      /* older engine */
    }
  }

  function cardNaturalRatio(image) {
    if (!image) {
      return 0;
    }
    var width = cardNumber(image.naturalWidth);
    var height = cardNumber(image.naturalHeight);
    if (width && height) {
      return width / height;
    }
    return 0;
  }

  function cardBuild(descriptor, initialIndex) {
    var card = document.createElement("div");
    card.className = "butter-card";
    card.setAttribute(CARD_NODE_ATTR, "1");
    card.setAttribute("data-butter-card-kind", descriptor.kind);
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");
    card.setAttribute(
      "aria-label",
      descriptor.kind === "video"
        ? "Play video"
        : descriptor.kind === "gallery"
          ? "Open gallery, " + descriptor.count + " images"
          : "Open image"
    );

    var media = document.createElement("div");
    media.className = "butter-card-media";
    try {
      media.style.setProperty("aspect-ratio", String(descriptor.ratio));
    } catch (error) {
      /* a browser without CSSOM aspect-ratio still gets the img attributes */
    }
    card.appendChild(media);

    if (descriptor.kind === "gallery") {
      cardGalleryBuild(card, media, descriptor, initialIndex);
    } else if (descriptor.kind === "video") {
      cardVideoBuild(card, media, descriptor);
    } else {
      var image = document.createElement("img");
      image.className = "butter-card-img";
      image.setAttribute("alt", "");
      image.setAttribute("loading", "lazy");
      image.setAttribute("decoding", "async");
      image.setAttribute("draggable", "false");
      image.src = descriptor.url;
      /* Reddit sometimes declares a container ratio the picture does not have
       * (or has no width/height at render time). Once the real pixels arrive,
       * the box follows them instead of cropping the picture. */
      image.addEventListener("load", function () {
        var natural = cardNaturalRatio(image);
        if (natural && card.isConnected) {
          cardMediaSetRatio(media, natural);
          cardBackdropSync(card);
        }
      });
      media.appendChild(image);
    }
    return card;
  }

  /* --- own inline gallery carousel (v0.2.2c) ------------------------------- */

  /* Reddit's gallery carousel is hidden under the card (v0.2.2b), so the card
   * owns the gesture: one flex track, one commit per gesture, page at 25 % of
   * the card width or by velocity, edge resistance that clamps, vertical
   * scrolling left to the browser (touch-action: pan-y). The dots and
   * data-butter-gallery-index are written at commit time, so the indicator
   * cannot lag behind the visible slide. There is no second animation and no
   * momentum: the track tweens once to the committed page and stops. */

  var CARD_GALLERY_PAGE_RATIO = 0.25;
  var CARD_GALLERY_VELOCITY = 0.35; /* px/ms */
  var CARD_GALLERY_EDGE_RESIST = 0.32;
  var CARD_GALLERY_ANIM_MIN = 120;
  var CARD_GALLERY_ANIM_MAX = 280;
  var CARD_GALLERY_CLICK_SUPPRESS_MS = 350;
  var cardGalleryStates = new WeakMap();
  var cardGalleryStats = {
    gestures: 0,
    commits: 0,
    snaps: 0,
    edges: 0,
    last: null
  };

  function cardGalleryCount(card) {
    return Math.max(0, parseInt(card.getAttribute("data-butter-gallery-count") || "0", 10) || 0);
  }

  function cardGalleryIndex(card) {
    return Math.max(0, parseInt(card.getAttribute("data-butter-gallery-index") || "0", 10) || 0);
  }

  function cardGalleryWidth(card) {
    var media = null;
    try {
      media = card.querySelector(".butter-card-media");
    } catch (error) {
      return 0;
    }
    if (!media) {
      return 0;
    }
    var box = media.getBoundingClientRect();
    return box && box.width > 0 ? box.width : media.clientWidth || 0;
  }

  function cardGallerySetOffset(state, offset) {
    state.offset = offset;
    try {
      state.track.style.transform = "translate3d(" + offset.toFixed(2) + "px,0,0)";
    } catch (error) {
      /* element gone */
    }
  }

  function cardGallerySlideRatio(frame) {
    if (!frame) {
      return 0;
    }
    var value = 0;
    try {
      value = parseFloat(frame.getAttribute("data-butter-slide-ratio") || "");
    } catch (error) {
      value = 0;
    }
    return isFinite(value) && value > 0 ? value : 0;
  }

  function cardSlideLoaded(card, frame, image, index) {
    return function () {
      var natural = cardNaturalRatio(image);
      if (!natural || !frame.isConnected) {
        return;
      }
      var current = cardGallerySlideRatio(frame);
      if (current && Math.abs(current - natural) < 0.0005) {
        return;
      }
      frame.setAttribute("data-butter-slide-ratio", String(Math.round(natural * 10000) / 10000));
      if (cardGalleryIndex(card) === index && card.getAttribute("data-butter-gesture") !== "1") {
        var media = null;
        try {
          media = card.querySelector(".butter-card-media");
        } catch (error) {
          media = null;
        }
        cardMediaSetRatio(media, natural);
      }
      cardBackdropSync(card);
    };
  }

  function cardGalleryUpdateMeta(state) {
    var card = state.card;
    card.setAttribute("data-butter-gallery-index", String(state.index));
    card.setAttribute("aria-label", "Gallery, slide " + (state.index + 1) + " of " + state.count);
    /* v0.3c: the box follows the committed slide's own ratio. v0.3d keeps any
     * natural-ratio correction off the box while the pointer is down. */
    var slides = null;
    try {
      slides = card.querySelectorAll(".butter-gallery-slide");
    } catch (error) {
      slides = null;
    }
    if (slides && slides[state.index]) {
      var ratio = cardGallerySlideRatio(slides[state.index]);
      if (ratio) {
        var media = null;
        try {
          media = card.querySelector(".butter-card-media");
        } catch (error) {
          media = null;
        }
        cardMediaSetRatio(media, ratio);
      }
    }
    cardBackdropSync(card);
    try {
      var images = state.card.querySelectorAll(".butter-gallery-slide .butter-gallery-img");
      for (var p = 0; p < images.length; p++) {
        if (Math.abs(p - state.index) <= 1) {
          if (images[p].getAttribute("loading") === "lazy") {
            images[p].setAttribute("loading", "eager");
            images[p].src = images[p].src;
          }
          cardPredecode(images[p]);
        }
      }
    } catch (preloadError) { /* preload is best effort */ }
    var dots = state.dots ? state.dots.children : [];
    for (var i = 0; i < dots.length; i++) {
      var active = i === state.index;
      if (active) {
        dots[i].classList.add("is-active");
      } else {
        dots[i].classList.remove("is-active");
      }
      dots[i].setAttribute("aria-current", active ? "true" : "false");
    }
  }

  function cardGalleryCancelAnimation(state) {
    if (state.raf) {
      try {
        window.cancelAnimationFrame(state.raf);
      } catch (error) { /* nothing */ }
      state.raf = 0;
    }
  }

  function cardGalleryAnimate(state, targetOffset, duration) {
    cardGalleryCancelAnimation(state);
    var start = performance.now();
    var from = state.offset;
    var distance = targetOffset - from;
    if (Math.abs(distance) < 0.5 || duration <= 0) {
      cardGallerySetOffset(state, targetOffset);
      return;
    }
    function step(now) {
      var progress = Math.min(1, (now - start) / duration);
      var eased = 1 - Math.pow(1 - progress, 3);
      cardGallerySetOffset(state, from + distance * eased);
      if (progress < 1) {
        state.raf = window.requestAnimationFrame(step);
      } else {
        state.raf = 0;
        cardGallerySetOffset(state, targetOffset);
        galleryDiag(
          "settle post=" + state.post + " index=" + state.index + " offset=" + Math.round(targetOffset) +
            " ms=" + Math.round(performance.now() - start)
        );
      }
    }
    state.raf = window.requestAnimationFrame(step);
  }

  function cardGalleryStateFor(card) {
    var state = cardGalleryStates.get(card);
    if (state) {
      return state;
    }
    var track = null;
    var dots = null;
    try {
      track = card.querySelector(".butter-gallery-track");
      dots = card.querySelector(".butter-gallery-dots");
    } catch (error) {
      return null;
    }
    if (!track) {
      return null;
    }
    state = {
      card: card,
      track: track,
      dots: dots,
      post: card.getAttribute("data-butter-gallery-post") || "?",
      count: cardGalleryCount(card),
      index: cardGalleryIndex(card),
      offset: -cardGalleryIndex(card) * cardGalleryWidth(card),
      raf: 0,
      drag: null,
      gestureTimer: 0,
      suppressUntil: 0
    };
    cardGalleryStates.set(card, state);
    cardGallerySetOffset(state, state.offset);
    cardGalleryUpdateMeta(state);
    return state;
  }

  function cardGalleryInit(card) {
    var state = cardGalleryStateFor(card);
    if (!state) {
      return;
    }
    cardGalleryCancelAnimation(state);
    state.index = Math.max(0, Math.min(state.index, state.count - 1));
    cardGalleryUpdateMeta(state);
    var width = cardGalleryWidth(card);
    if (width > 0) {
      cardGallerySetOffset(state, -state.index * width);
    }
  }

  function cardGallerySyncAll() {
    var cards = [];
    try {
      cards = document.querySelectorAll('.butter-card[data-butter-card-kind="gallery"]');
    } catch (error) {
      return;
    }
    for (var i = 0; i < cards.length; i++) {
      var state = cardGalleryStateFor(cards[i]);
      if (!state) {
        continue;
      }
      cardGalleryCancelAnimation(state);
      var width = cardGalleryWidth(state.card);
      if (width > 0) {
        cardGallerySetOffset(state, -state.index * width);
      }
      cardGalleryUpdateMeta(state);
    }
  }

  function cardGalleryTarget(state, direction) {
    return Math.max(0, Math.min(state.count - 1, state.index + direction));
  }

  function cardGalleryClearGesture(state) {
    if (!state || !state.card) {
      return;
    }
    try {
      state.card.removeAttribute("data-butter-gesture");
    } catch (error) {
      /* detached */
    }
    window.clearTimeout(state.gestureTimer);
    state.gestureTimer = 0;
  }

  function cardGalleryBeginDrag(state, event) {
    var width = cardGalleryWidth(state.card);
    if (width <= 0 || state.count < 2) {
      return;
    }
    /* v0.3d: a late hydration render must not tear the card out from under the
     * pointer. The sweep skips this post until the gesture ends. A lost
     * pointerup must not freeze the card forever, so the mark expires. */
    state.card.setAttribute("data-butter-gesture", "1");
    window.clearTimeout(state.gestureTimer);
    state.gestureTimer = window.setTimeout(function () {
      state.gestureTimer = 0;
      if (!state.drag) {
        return;
      }
      state.drag = null;
      cardGalleryClearGesture(state);
      scheduleCardSweep("gesture-timeout", 80);
    }, 4000);
    /* A new gesture always starts from the committed page: finish any in-flight
     * tween instantly instead of stacking a second animation. */
    cardGalleryCancelAnimation(state);
    cardGallerySetOffset(state, -state.index * width);
    state.drag = {
      id: event.pointerId,
      x0: event.clientX,
      y0: event.clientY,
      t0: performance.now(),
      lastX: event.clientX,
      lastT: performance.now(),
      axis: null,
      width: width,
      base: -state.index * width
    };
  }

  function cardGalleryMove(state, event) {
    var drag = state.drag;
    if (!drag || event.pointerId !== drag.id) {
      return;
    }
    var dx = event.clientX - drag.x0;
    var dy = event.clientY - drag.y0;
    if (!drag.axis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) {
        return;
      }
      if (Math.abs(dy) >= Math.abs(dx)) {
        /* Vertical intent: the browser keeps the scroll. */
        state.drag = null;
        cardGalleryClearGesture(state);
        scheduleCardSweep("gesture-cancel", 80);
        return;
      }
      drag.axis = "x";
      state.suppressUntil = performance.now() + CARD_GALLERY_CLICK_SUPPRESS_MS;
      try {
        state.track.setPointerCapture(event.pointerId);
      } catch (error) { /* capture is best effort */ }
      galleryDiag("drag post=" + state.post + " index=" + state.index);
    }
    if (drag.axis !== "x") {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    var now = performance.now();
    if (now - drag.lastT > 16) {
      drag.lastX = event.clientX;
      drag.lastT = now;
    }
    var offset = drag.base + dx;
    var min = -(state.count - 1) * drag.width;
    if (offset > 0) {
      offset = offset * CARD_GALLERY_EDGE_RESIST;
      cardGalleryStats.edges++;
    } else if (offset < min) {
      offset = min + (offset - min) * CARD_GALLERY_EDGE_RESIST;
      cardGalleryStats.edges++;
    }
    cardGallerySetOffset(state, offset);
  }

  function cardGalleryEndDrag(state, event, cancelled) {
    var drag = state.drag;
    if (!drag || (event && event.pointerId !== drag.id)) {
      return;
    }
    state.drag = null;
    if (drag.axis !== "x") {
      cardGalleryClearGesture(state);
      scheduleCardSweep("gesture-cancel", 80);
      return;
    }
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    var dx = (event ? event.clientX : drag.lastX) - drag.x0;
    var elapsed = Math.max(1, performance.now() - drag.t0);
    var velocity = dx / elapsed;
    var target = state.index;
    var passedDistance = Math.abs(dx) >= drag.width * CARD_GALLERY_PAGE_RATIO;
    var passedVelocity = Math.abs(velocity) >= CARD_GALLERY_VELOCITY &&
      (velocity < 0) === (dx < 0);
    if (!cancelled && (passedDistance || passedVelocity)) {
      target = cardGalleryTarget(state, dx < 0 ? 1 : -1);
    }
    var from = state.index;
    cardGalleryStats.gestures++;
    state.suppressUntil = performance.now() + CARD_GALLERY_CLICK_SUPPRESS_MS;
    if (target !== state.index) {
      state.index = target;
      cardGalleryStats.commits++;
    } else {
      cardGalleryStats.snaps++;
    }
    cardGalleryClearGesture(state);
    cardGalleryUpdateMeta(state);
    scheduleCardSweep("gesture-end", 80);
    var toOffset = -state.index * drag.width;
    var distance = Math.abs(toOffset - state.offset);
    var duration = Math.min(
      CARD_GALLERY_ANIM_MAX,
      Math.max(CARD_GALLERY_ANIM_MIN, 90 + (distance / drag.width) * 140)
    );
    cardGalleryStats.last = {
      from: from,
      to: state.index,
      dx: Math.round(dx),
      velocity: Math.round(velocity * 1000) / 1000,
      passedDistance: passedDistance,
      passedVelocity: passedVelocity,
      duration: Math.round(duration),
      cancelled: !!cancelled
    };
    galleryDiag(
      "commit post=" + state.post + " from=" + from + " to=" + state.index +
        " dx=" + Math.round(dx) + " v=" + (Math.round(velocity * 1000) / 1000) +
        " distance=" + (passedDistance ? 1 : 0) + " velocityPage=" + (passedVelocity ? 1 : 0) +
        " duration=" + Math.round(duration) + " cancelled=" + (cancelled ? 1 : 0)
    );
    cardGalleryAnimate(state, toOffset, duration);
  }

  function cardGalleryAttach(card, media) {
    var state = cardGalleryStateFor(card);
    if (!state) {
      return;
    }
    media.addEventListener("pointerdown", function (event) {
      if (event.pointerType === "mouse" && event.button !== 0) {
        return;
      }
      cardGalleryBeginDrag(state, event);
    }, { passive: true });
    media.addEventListener("pointermove", function (event) {
      cardGalleryMove(state, event);
    }, { passive: false });
    media.addEventListener("pointerup", function (event) {
      cardGalleryEndDrag(state, event, false);
    }, { passive: false });
    media.addEventListener("pointercancel", function (event) {
      cardGalleryEndDrag(state, event, true);
    }, { passive: false });
    cardGalleryInit(card);
  }

  function cardGalleryBuild(card, media, descriptor, initialIndex) {
    var slides = descriptor.slides || [];
    if (descriptor.postId) {
      card.setAttribute("data-butter-gallery-post", descriptor.postId);
    }
    var count = slides.length;
    var index = Math.max(0, Math.min(cardNumber(initialIndex) ? initialIndex : 0, count - 1));
    card.setAttribute("data-butter-gallery-count", String(count));
    card.setAttribute("data-butter-gallery-index", String(index));

    var track = document.createElement("div");
    track.className = "butter-gallery-track";
    for (var s = 0; s < slides.length; s++) {
      var frame = document.createElement("div");
      frame.className = "butter-gallery-slide";
      /* v0.3c: every slide carries its own ratio; the media box is resized to
       * the committed slide, so a wide, square or tall slide never crops and
       * never leaves the fixed 540 px gallery band underneath. */
      var slideRatio = slides[s].width && slides[s].height ? slides[s].width / slides[s].height : 0;
      if (slideRatio) {
        frame.setAttribute("data-butter-slide-ratio", String(Math.round(slideRatio * 10000) / 10000));
      }
      var eager = slides.length <= 5 || s <= 1;
      frame.setAttribute("data-butter-slide-url", slides[s].url);
      var slideImage = document.createElement("img");
      slideImage.className = "butter-card-img butter-gallery-img";
      slideImage.setAttribute("alt", "");
      /* Small galleries preload fully (one page of images); long galleries load
       * the first two and let the neighbors load when the track reveals them. */
      slideImage.setAttribute("loading", eager ? "eager" : "lazy");
      slideImage.setAttribute("decoding", "async");
      slideImage.setAttribute("draggable", "false");
      slideImage.src = slides[s].url;
      if (eager) {
        cardPredecode(slideImage);
      }
      slideImage.addEventListener("load", cardSlideLoaded(card, frame, slideImage, s));
      frame.appendChild(slideImage);
      track.appendChild(frame);
    }
    media.appendChild(track);

    var dots = document.createElement("div");
    dots.className = "butter-gallery-dots";
    dots.setAttribute("aria-hidden", "true");
    for (var d = 0; d < count; d++) {
      var dot = document.createElement("span");
      dot.className = "butter-gallery-dot" + (d === index ? " is-active" : "");
      dot.setAttribute("aria-current", d === index ? "true" : "false");
      dots.appendChild(dot);
    }
    media.appendChild(dots);
    cardGalleryAttach(card, media);
  }

  function openCardGallery(event, card, post) {
    var index = cardGalleryIndex(card);
    var slideImage = null;
    try {
      var images = card.querySelectorAll(".butter-gallery-slide .butter-gallery-img");
      slideImage = images[index] || images[0] || null;
    } catch (error) {
      slideImage = null;
    }
    log("card.activate kind=gallery postId=" + galleryPostId(post) + " index=" + index);
    return openGalleryFromPost(event, post, slideImage, "carousel", index);
  }

  /* --- own inline video (v0.2.2d) ----------------------------------------- */

  /* Reddit's own feed player is hidden under the card. The card feeds one
   * <video> from the page's signed HLS master URL (v0.2.2a spike: GeckoView 153
   * plays it with audio in one element, so there is no second stream and no
   * sync loop). Rules:
   * - autoplay is muted and only while the card is the most visible video;
   * - sound is only switched on from a click (pointerup/click, never
   *   pointerdown) and the UI is only shown as unmuted after the engine
   *   confirms !muted && !paused; otherwise it falls back to muted honestly;
   * - loading always has a spinner plus a readable status, a timeout and a
   *   retry;
   * - double tap opens Butter's fullscreen player with the verified HLS source
   *   as an explicit `sourceUrl`; the fallback/error path opens the post URL so
   *   the native player can resolve audio.
   *
   * v0.3a: the HLS load is retried before the card leaves full quality.
   * - A startup failure (media error, load timeout, mid-play stall) is retried
   *   up to CARD_VIDEO_HLS_MAX_ATTEMPTS total attempts with a short backoff.
   *   Each retry re-reads the player's `src`/`packaged-media-json`, so a
   *   signature Reddit refreshed in the meantime is used; a query-less URL gets
   *   a cache-buster because v.redd.it (Fastly) caches a 403/5xx by path and
   *   would otherwise replay the failed response.
   * - Only a card that exhausts its retries enters the fallback ladder, and the
   *   ladder starts with the full-resolution video-only progressive
   *   permutations (`packaged-media-json.playbackMp4s`), not with the small
   *   CMAF preview: the preview is 170x96 at 1 fps (measured with ffprobe on
   *   2026-12-11), which is the "low resolution and low frame rate" the user
   *   saw. The preview stays as the last resort. A fallback is marked on the
   *   card with data-butter-video-fallback / -reason.
   * - The old session-wide hard disable (two HLS failures and every later card
   *   played the preview) is gone; repeated genuine fallbacks only start a
   *   two-minute fast-probe window, and one successful HLS load clears it.
   *
   * v0.3.1a: the sound note no longer sits over the picture.
   * - The note exists for one case only: the inline stream has no usable audio
   *   (a video-only fallback) and sound therefore needs the fullscreen player.
   *   A normal HLS master carries audio, and a fallback permutation that
   *   declares or probes an audio track is audible inline, so neither ever
   *   shows the note.
   * - When it is needed, the note is a small bottom-left corner toast
   *   (.butter-video-note) shown once when that video-only fallback starts
   *   playing. It fades after CARD_VIDEO_SOUND_NOTE_MS (2.5 s) and is gone; it
   *   never uses the centred .butter-video-message pill (loading, error and
   *   retry flash only) and never covers the middle of the picture.
   * - The note is a button: tapping it, and tapping the mute control on a
   *   video-only fallback, opens Butter's fullscreen player with the post URL
   *   so native can resolve video+audio. On a stream that does have audio the
   *   mute control keeps its ordinary inline mute/unmute meaning.
   *
   * v0.3.1d: inline video loads as fast as the player and never covers a ready
   * poster with a stuck loading hint.
   * - The card starts metadata preload (preload="metadata") as soon as it is
   *   built and in/near the viewport (CARD_VIDEO_WARM_MARGIN), and for later
   *   cards as soon as they enter that margin; the most visible card starts its
   *   real HLS attempt at build/visibility instead of on first play. A warm
   *   source is adopted by the first active attempt (no second request).
   * - The loading hint (spinner + "Loading video…") appears only after
   *   CARD_VIDEO_LOADING_HINT_MS (300 ms) of an active load still below
   *   readyState 2, and hides as soon as metadata with a poster (readyState 1)
   *   or the first frame (readyState 2) is ready. The old 3.5 s "Still loading
   *   video…" text is gone.
   * - Retry belongs to real errors only (phase=error); it is no longer shown
   *   while loading or during a short flash.
   * - The 8 s load timeout, bounded HLS retries and the fallback ladder are
   *   unchanged; the play event no longer flips phase to playing before the
   *   first frame, so the load timeout actually covers the first-frame wait. */

  var CARD_VIDEO_TAP_DELAY = 280;
  var CARD_VIDEO_LOADING_HINT_MS = 300;
  var CARD_VIDEO_WARM_MARGIN = 600;
  var CARD_VIDEO_WARM_RETRY_MS = 10000;
  var CARD_VIDEO_VERIFY_DELAY = 180;
  var CARD_VIDEO_TAP_WINDOW = 320;
  var CARD_VIDEO_HLS_MAX_ATTEMPTS = 3;
  var CARD_VIDEO_RETRY_DELAYS = [400, 900];
  var CARD_VIDEO_RETRY_TIMEOUT = 4000;
  var CARD_VIDEO_COOLDOWN_MS = 120000;
  var CARD_VIDEO_FALLBACKS_BEFORE_COOLDOWN = 3;
  var CARD_VIDEO_COOLDOWN_TIMEOUT = 3000;
  var CARD_VIDEO_TIMEOUTS = { load: 8000, fallback: 6500 };
  var CARD_VIDEO_SOUND_NOTE_MS = 2500;
  var CARD_VIDEO_SOUND_NOTE_FADE_MS = 240;
  var cardVideoStates = new WeakMap();
  var cardVideoLive = new Set();
  var cardVideoPumpTimer = 0;
  /* Session HLS health. v0.3a removed the hard disable: these counters only
   * shorten the next attempt for two minutes after repeated genuine fallbacks,
   * HLS is always attempted again, and one success clears the window. */
  var cardVideoHlsFallbacks = 0;
  var cardVideoHlsCooldownUntil = 0;
  var cardVideoStats = {
    cards: 0,
    loads: 0,
    hls: 0,
    hlsRetries: 0,
    retryRecovered: 0,
    fallbacks: 0,
    fallbackSteps: 0,
    errors: 0,
    autoplays: 0,
    userPlays: 0,
    pauses: 0,
    unmuteAttempts: 0,
    unmuteVerified: 0,
    unmuteRejected: 0,
    fullscreen: 0,
    soundNotes: 0,
    warms: 0,
    loadHints: 0,
    last: null
  };

  function cardVideoReadTimeouts() {
    var load = 8000;
    var fallback = 6500;
    try {
      var params = new URLSearchParams(window.location.search);
      var override = parseInt(params.get("butter_video_timeout"), 10);
      if (override && override >= 400) {
        load = override;
        fallback = Math.max(400, Math.round(override * 0.8));
      }
    } catch (error) {
      /* default timeouts */
    }
    return { load: load, fallback: fallback };
  }

  function cardVideoSoundDefaultOn() {
    return !!(state.settings && state.settings.playSound);
  }

  function cardVideoTime(ms) {
    var numeric = Math.round(ms * 1000) / 1000;
    return numeric + "ms";
  }

  function cardVideoPostIdFor(state) {
    var post = state && state.card ? galleryPostFor(state.card) : null;
    return post ? galleryPostId(post) : "-";
  }

  function cardVideoLog(state, message) {
    log(
      "video.card postId=" + cardVideoPostIdFor(state) +
        " phase=" + (state.phase || "-") +
        " source=" + (state.sourceKind || "-") +
        " muted=" + (state.video && state.video.muted ? "1" : "0") +
        " paused=" + (state.video && state.video.paused ? "1" : "0") +
        " " + message
    );
  }

  /* v0.3b: the top-right badge is the card's time indicator. At rest it shows
   * the duration. Once this card has played or been seeked it shows elapsed /
   * duration, driven by timeupdate and the seek/metadata events; a pause simply
   * stops those events, so the last value stays without a timer or a frame
   * loop. Only the text of the existing pill changes, never the layout. */
  function cardVideoClockText(seconds) {
    var total = Math.floor(cardNumber(seconds));
    var minutes = Math.floor(total / 60);
    var rest = total % 60;
    return minutes + ":" + (rest < 10 ? "0" : "") + rest;
  }

  function cardVideoDurationValue(state) {
    var video = state && state.video;
    var duration = 0;
    try {
      duration = video && isFinite(video.duration) ? cardNumber(video.duration) : 0;
    } catch (error) {
      duration = 0;
    }
    if (!duration) {
      duration = cardNumber(state && state.descriptor && state.descriptor.duration);
    }
    return duration;
  }

  function cardVideoTimeText(state) {
    var elapsed = 0;
    try {
      elapsed = state.video && isFinite(state.video.currentTime) ? cardNumber(state.video.currentTime) : 0;
    } catch (error) {
      elapsed = 0;
    }
    if (elapsed > 0.2) {
      state.timeStarted = true;
    }
    var totalText = cardDurationText(cardVideoDurationValue(state));
    if (!totalText) {
      return state.timeStarted ? cardVideoClockText(elapsed) : "";
    }
    if (!state.timeStarted) {
      return totalText;
    }
    return cardVideoClockText(elapsed) + " / " + totalText;
  }

  function cardVideoSyncTimeLabel(state) {
    if (!state || !state.durationBadge) {
      return;
    }
    var text = cardVideoTimeText(state);
    if (!text || text === state.lastTimeText) {
      return;
    }
    state.lastTimeText = text;
    state.durationBadge.textContent = text;
  }

  function cardVideoIsCardVideo(video) {
    if (!video || !video.closest) {
      return false;
    }
    try {
      return !!video.closest(".butter-card");
    } catch (error) {
      return false;
    }
  }

  function cardVideoSourceInfo(raw) {
    var out = [];
    if (!raw) {
      return out;
    }
    var data = null;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      return out;
    }
    var keys = ["playbackMp4s", "playbackHls", "playbackDash"];
    for (var k = 0; k < keys.length; k++) {
      var playback = data && data[keys[k]];
      if (!playback || !playback.permutations) {
        continue;
      }
      for (var i = 0; i < playback.permutations.length; i++) {
        var source = playback.permutations[i] && playback.permutations[i].source;
        var url = source && source.url;
        if (!url || !/^https?:/i.test(url)) {
          continue;
        }
        var dims = source.dimensions || {};
        out.push({
          url: url,
          width: cardNumber(dims.width),
          height: cardNumber(dims.height),
          audio: !!(source.audioCodec || source.audioBitrate),
          codec: source.videoCodec || ""
        });
      }
    }
    out.sort(function (a, b) {
      return (b.width * b.height) - (a.width * a.height);
    });
    return out;
  }

  function cardVideoReadSources(state) {
    var player = state.player;
    if (!player) {
      return;
    }
    var hls = player.getAttribute("src") || "";
    var preview = player.getAttribute("preview") || "";
    function absoluteMediaUrl(url) {
      if (!url) {
        return "";
      }
      try {
        return new URL(url, window.location.href).href;
      } catch (error) {
        return url;
      }
    }
    hls = absoluteMediaUrl(hls);
    preview = absoluteMediaUrl(preview);
    var progressive = cardVideoSourceInfo(player.getAttribute("packaged-media-json"));
    var previousHls = state.hlsUrl || "";
    state.hlsUrl = hls || previousHls;
    state.mimeHint = /\.m3u8(\?|$)/i.test(state.hlsUrl)
      ? "application/x-mpegURL"
      : "video/mp4";
    /* v0.3a: keep the full-resolution permutations, largest first. They are
     * the first rung of the fallback ladder, so a real fallback still plays
     * the same renditions the DASH path serves instead of the 170x96 CMAF
     * preview. v0.3.1a also keeps each permutation's declared audio flag so a
     * fallback that actually carries audio is known to have sound inline. */
    var progressiveEntries = [];
    var progressiveUrls = [];
    for (var p = 0; p < progressive.length; p++) {
      if (progressive[p].url) {
        progressiveEntries.push({ url: progressive[p].url, audio: !!progressive[p].audio });
        progressiveUrls.push(progressive[p].url);
      }
    }
    state.progressiveEntries = progressiveEntries;
    state.progressiveUrls = progressiveUrls;
    state.previewUrl = preview;
    state.fallbackUrl = preview || (progressiveUrls.length ? progressiveUrls[0] : "");
    state.fallbackMime = /\.m3u8(\?|$)/i.test(state.fallbackUrl)
      ? "application/x-mpegURL"
      : "video/mp4";
    if (previousHls && hls && previousHls !== hls) {
      cardVideoLog(state, "source refreshed signed=" + (hls.indexOf("?") > 0 ? "1" : "0"));
    }
  }

  function cardVideoSchedulePump() {
    if (cardVideoPumpTimer) {
      return;
    }
    cardVideoPumpTimer = window.setTimeout(function () {
      cardVideoPumpTimer = 0;
      cardVideoPump();
    }, 120);
  }

  function cardVideoPauseAuto(state, reason) {
    if (!state || !state.video) {
      return;
    }
    try {
      if (!state.video.paused) {
        state.video.pause();
        cardVideoStats.pauses++;
        cardVideoLog(state, "pause reason=" + reason);
      }
    } catch (error) {
      /* detached */
    }
    state.autoPlaying = false;
    if (state.phase === "playing") {
      state.phase = "paused";
    }
    cardVideoSync(state);
  }

  function cardVideoPump() {
    if (!cardVideoLive.size) {
      return;
    }
    if (document.hidden) {
      cardVideoLive.forEach(function (state) {
        cardVideoPauseAuto(state, "page-hidden");
      });
      return;
    }
    /* v0.3.1d: preload metadata for cards in/near the viewport ahead of play,
     * independent of autoplay permission; cards further away stay idle. */
    cardVideoLive.forEach(function (state) {
      if (state.phase === "idle" && !state.warm) {
        cardVideoWarm(state, "near");
      }
    });
    var best = null;
    cardVideoLive.forEach(function (state) {
      /* Geometry decides the winner. Do not rely on state.near here: an IO
       * update can lag a scroll (or never cross a threshold when two cards stay
       * inside the rootMargin), and that stale flag made the wrong card the
       * autoplay candidate. Offscreen cards score 0 below. */
      if (state.userPaused || !cardVideoAutoplayPermitted(state)) {
        return;
      }
      if (state.phase === "error") {
        return;
      }
      /* v0.3a: while a retry is armed the card must not be played on the URL
       * that just failed; the retry callback owns the next attempt. */
      if (state.retryPending) {
        return;
      }
      /* intersectionRatio is relative to the rootMargin-expanded root, so two
       * cards can both read 1.0 while only one is on screen. Score the real
       * viewport overlap so the card the user is looking at wins. */
      var rect = null;
      try {
        rect = state.media.getBoundingClientRect();
      } catch (error) {
        rect = null;
      }
      if (!rect || rect.height <= 0) {
        return;
      }
      var overlap = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
      var fraction = overlap > 0 ? overlap / Math.min(rect.height, window.innerHeight) : 0;
      state.visibleFraction = Math.max(0, Math.min(1, fraction));
      if (state.visibleFraction < 0.5) {
        return;
      }
      /* v0.3.1d: two short 16:9 cards can both be fully visible (a scroll to
       * the next card leaves the previous one wholly on screen too); the old
       * strict `>` kept the older card and the card the user scrolled to only
       * played after the first one ended. On a tie, the card nearer the middle
       * of the viewport wins. */
      var centerDistance = Math.abs((rect.top + rect.bottom) / 2 - window.innerHeight / 2);
      if (!best || state.visibleFraction > best.visibleFraction + 0.001 ||
          (Math.abs(state.visibleFraction - best.visibleFraction) <= 0.001 &&
           centerDistance < best.centerDistance)) {
        best = state;
        best.centerDistance = centerDistance;
      }
    });
    if (window.__vfDebugPump) {
      var bestPost = best && best.card ? best.card.closest("shreddit-post") : null;
      log("video.pump best=" + (bestPost ? bestPost.id : "-") + " live=" + cardVideoLive.size);
    }
    cardVideoLive.forEach(function (state) {
      if (state === best) {
        if (state.phase === "idle" || !state.video.src) {
          cardVideoEnsureSource(state, false);
        }
        if (state.video.paused && !state.userPaused) {
          cardVideoPlay(state, { auto: true, reason: "autoplay" });
        }
      } else if (state.autoPlaying) {
        cardVideoPauseAuto(state, "not-most-visible");
      }
    });
  }

  function cardVideoSync(state) {
    if (!state || !state.card) {
      return;
    }
    var card = state.card;
    var video = state.video;
    var phase = state.phase || "idle";
    var effectiveMuted = state.soundPending ? true : !(video && !video.muted);
    card.setAttribute("data-butter-video-phase", phase);
    card.setAttribute("data-butter-video-sound", effectiveMuted ? "muted" : "unmuted");
    card.setAttribute("data-butter-video-source", state.sourceKind || "-");
    /* v0.3.1a: 1 when the current source carries usable audio (HLS, or a
     * fallback permutation with audio), 0 for the video-only fallback. */
    card.setAttribute("data-butter-video-audio", cardVideoStreamHasAudio(state) ? "1" : "0");
    if (card.getAttribute("data-butter-card-kind") === "video") {
      card.setAttribute(
        "aria-label",
        "Video, " + (phase === "playing" ? "playing" : phase === "error" ? "unavailable" : "paused") +
          ", " + (effectiveMuted ? "muted" : "sound on") +
          ". Tap to play or pause, double tap for fullscreen."
      );
    }
    /* v0.3.1d: the loading hint is shown only when an active load has been
     * waiting CARD_VIDEO_LOADING_HINT_MS and still has no metadata-with-poster
     * or first frame. A poster (readyState 1 + poster) or first frame
     * (readyState 2) hides it immediately; the hint never sits over a ready or
     * playing picture. Retry is for real errors only. */
    var readyForHint = cardVideoReadyForHint(video);
    var showLoadingHint = phase === "loading" && !!state.slowLoad && !readyForHint;
    if (state.spinner) {
      state.spinner.style.display = showLoadingHint ? "" : "none";
      state.spinner.setAttribute("aria-hidden", showLoadingHint ? "false" : "true");
    }
    if (state.playGlyph) {
      var showPlay = phase === "paused" || phase === "idle";
      state.playGlyph.style.display = showPlay ? "" : "none";
      state.playGlyph.setAttribute("aria-hidden", showPlay ? "false" : "true");
    }
    cardVideoSyncTimeLabel(state);
    if (state.message) {
      var text = "";
      if (state.flashText) {
        text = state.flashText;
      } else if (showLoadingHint) {
        text = "Loading video…";
      } else if (phase === "error") {
        text = "Video unavailable";
      }
      /* v0.3.1a: the centred message is for loading, error and short flashes
       * only. The sound note is a transient corner toast (.butter-video-note)
       * shown only for a video-only fallback, never here. */
      state.message.textContent = text;
      state.message.style.display = text ? "" : "none";
    }
    if (state.retry) {
      var showRetry = phase === "error";
      state.retry.style.display = showRetry ? "" : "none";
    }
    if (state.muteBtn) {
      var muted = effectiveMuted;
      var needsFullscreen = cardVideoNeedsFullscreenSound(state);
      state.muteBtn.setAttribute("aria-pressed", muted ? "false" : "true");
      state.muteBtn.setAttribute(
        "aria-label",
        needsFullscreen ? "Sound opens fullscreen" : muted ? "Unmute video" : "Mute video"
      );
      state.muteBtn.classList.toggle("is-unmuted", !muted);
      state.muteBtn.style.display = phase === "error" ? "none" : "";
    }
  }

  function cardVideoFlash(state, text, ms) {
    state.flashText = text;
    cardVideoSync(state);
    window.clearTimeout(state.flashTimer);
    state.flashTimer = window.setTimeout(function () {
      state.flashText = "";
      cardVideoSync(state);
    }, ms || 1800);
  }

  /* v0.3.1a: does the current source carry usable audio?
   * - HLS is the v.redd.it master with its audio group, so an HLS playback is
   *   always treated as audio-capable; the note never appears on normal HLS.
   * - A fallback permutation may declare audio (audioCodec/audioBitrate in
   *   packaged-media-json) and Gecko exposes the live truth as mozHasAudio;
   *   if either says audio, the picture is not video-only and gets no note.
   * - Only a fallback with neither is the video-only case the note explains. */
  function cardVideoStreamHasAudio(state) {
    if (!state) {
      return false;
    }
    if (!state.fallback) {
      return state.sourceKind === "hls";
    }
    if (state.fallbackAudio) {
      return true;
    }
    var video = state.video;
    if (video) {
      try {
        if (typeof video.mozHasAudio === "boolean") {
          return video.mozHasAudio;
        }
        if (video.audioTracks && video.audioTracks.length > 0) {
          return true;
        }
        if (video.webkitAudioDecodedByteCount > 0) {
          return true;
        }
      } catch (error) {
        /* no audio probe on this engine */
      }
    }
    return false;
  }

  function cardVideoNeedsFullscreenSound(state) {
    return !!state && !!state.fallback && !cardVideoStreamHasAudio(state);
  }

  function cardVideoHideSoundNote(state, reason) {
    if (!state || !state.note) {
      return;
    }
    var wasVisible = !!state.noteVisible;
    window.clearTimeout(state.noteTimer);
    window.clearTimeout(state.noteFadeTimer);
    state.noteTimer = 0;
    state.noteFadeTimer = 0;
    state.noteVisible = false;
    state.note.hidden = true;
    state.note.classList.remove("is-visible");
    cardVideoSetCardAttribute(state, "data-butter-video-note", "");
    if (wasVisible) {
      cardVideoLog(state, "sound note hide reason=" + (reason || "source-change"));
    }
  }

  /* Show the corner note once for a video-only fallback that is now playing;
   * it fades after CARD_VIDEO_SOUND_NOTE_MS. The fallback flag, source and
   * audio probe do the deciding, so a normal HLS card or an audio-bearing
   * fallback never gets it. */
  function cardVideoShowSoundNote(state, reason) {
    if (!state || !state.note || state.destroyed) {
      return;
    }
    if (state.noteShown || !cardVideoNeedsFullscreenSound(state)) {
      return;
    }
    state.noteShown = true;
    state.noteVisible = true;
    state.note.hidden = false;
    state.note.classList.add("is-visible");
    cardVideoSetCardAttribute(state, "data-butter-video-note", "visible");
    cardVideoStats.soundNotes++;
    cardVideoLog(
      state,
      "sound note show ms=" + CARD_VIDEO_SOUND_NOTE_MS + " reason=" + (reason || "playing")
    );
    window.clearTimeout(state.noteTimer);
    window.clearTimeout(state.noteFadeTimer);
    state.noteTimer = window.setTimeout(function () {
      state.noteTimer = 0;
      if (state.destroyed) {
        return;
      }
      state.note.classList.remove("is-visible");
      cardVideoSetCardAttribute(state, "data-butter-video-note", "fading");
      cardVideoLog(state, "sound note fade ms=" + CARD_VIDEO_SOUND_NOTE_FADE_MS);
      state.noteFadeTimer = window.setTimeout(function () {
        state.noteFadeTimer = 0;
        if (state.destroyed) {
          return;
        }
        state.noteVisible = false;
        state.note.hidden = true;
        cardVideoSetCardAttribute(state, "data-butter-video-note", "");
        cardVideoLog(state, "sound note hide reason=faded");
      }, CARD_VIDEO_SOUND_NOTE_FADE_MS);
    }, CARD_VIDEO_SOUND_NOTE_MS);
  }

  /* The loading/retry/verify timers only. The sound-note timers are owned by
   * cardVideoShowSoundNote/cardVideoHideSoundNote so clearing a load timer can
   * never leave a visible note behind without its fade. */
  function cardVideoClearTimers(state) {
    window.clearTimeout(state.loadTimer);
    window.clearTimeout(state.fallbackTimer);
    window.clearTimeout(state.slowTimer);
    window.clearTimeout(state.verifyTimer);
    window.clearTimeout(state.stallTimer);
    window.clearTimeout(state.retryTimer);
    state.loadTimer = 0;
    state.fallbackTimer = 0;
    state.slowTimer = 0;
    state.slowLoad = false;
    state.verifyTimer = 0;
    state.stallTimer = 0;
    state.retryTimer = 0;
  }

  function cardVideoSetCardAttribute(state, name, value) {
    if (!state || !state.card) {
      return;
    }
    try {
      if (value === "" || value === null) {
        state.card.removeAttribute(name);
      } else {
        state.card.setAttribute(name, value);
      }
    } catch (error) {
      /* detached */
    }
  }

  /* Buffering after playback started is not a broken HLS source: keep the
   * spinner and give the engine a longer stall window before retrying, so a
   * slow segment does not get mistaken for an unsupported stream. */
  function cardVideoArmStallTimeout(state) {
    window.clearTimeout(state.stallTimer);
    var ms = Math.max(6000, CARD_VIDEO_TIMEOUTS.load * 2);
    state.stallTimer = window.setTimeout(function () {
      if (state.destroyed || state.phase !== "loading") {
        return;
      }
      if (state.video.readyState >= 3) {
        state.phase = "paused";
        cardVideoSync(state);
        cardVideoLog(state, "stall recovered readyState=" + state.video.readyState);
        cardVideoSchedulePump();
        return;
      }
      cardVideoLog(state, "stall timeout readyState=" + state.video.readyState);
      if (state.sourceKind === "hls" && !state.fallback) {
        cardVideoHlsFailed(state, "stall-timeout");
      } else {
        cardVideoFallbackNext(state, "stall-timeout");
      }
    }, ms);
  }

  /* v0.3.1d: is the picture already there? readyState 1 (metadata) with a
   * poster is enough to hide the loading hint; readyState 2 is the first frame. */
  function cardVideoReadyForHint(video) {
    if (!video) {
      return false;
    }
    var ready = video.readyState || 0;
    if (ready >= 2) {
      return true;
    }
    if (ready >= 1) {
      try {
        if (video.getAttribute("poster")) {
          return true;
        }
      } catch (error) {
        /* detached */
      }
    }
    return false;
  }

  function cardVideoInWarmRange(state) {
    if (!state || !state.media) {
      return false;
    }
    var rect = null;
    try {
      rect = state.media.getBoundingClientRect();
    } catch (error) {
      rect = null;
    }
    if (!rect || rect.height <= 0) {
      return false;
    }
    return rect.bottom >= -CARD_VIDEO_WARM_MARGIN &&
      rect.top <= window.innerHeight + CARD_VIDEO_WARM_MARGIN;
  }

  /* Metadata preload ahead of play (v0.3.1d). The card starts it at build for
   * cards in/near the viewport, and as soon as a later card enters the warm
   * margin. The source is the same signed HLS master the active attempt uses;
   * cardVideoActivateWarm adopts it so there is no second request. */
  function cardVideoWarm(state, reason) {
    if (!state || state.destroyed || state.phase !== "idle" || state.warm) {
      return false;
    }
    if (state.video && (state.video.src || state.video.getAttribute("src"))) {
      return false;
    }
    if (state.warmFailures > 0 &&
        performance.now() - state.warmFailedAt < CARD_VIDEO_WARM_RETRY_MS) {
      return false;
    }
    if (!cardVideoInWarmRange(state) || !state.hlsUrl) {
      return false;
    }
    state.warm = true;
    state.warmReady = false;
    state.warmUrl = state.hlsUrl;
    state.warmStartedAt = performance.now();
    try {
      state.video.setAttribute("preload", "metadata");
      state.video.preload = "metadata";
      state.video.src = state.hlsUrl;
      state.video.load();
    } catch (error) {
      state.warm = false;
      state.warmReady = false;
      state.warmUrl = "";
      state.warmStartedAt = 0;
      return false;
    }
    cardVideoSetCardAttribute(state, "data-butter-video-warm", "metadata");
    cardVideoStats.warms++;
    cardVideoLog(
      state,
      "warm src=hls reason=" + reason + " url=" + state.hlsUrl.split("?")[0] +
        " margin=" + CARD_VIDEO_WARM_MARGIN
    );
    return true;
  }

  function cardVideoWarmReset(state, reason) {
    if (!state) {
      return;
    }
    var hadSource = !!(state.video && (state.video.src || state.video.getAttribute("src")));
    state.warm = false;
    state.warmReady = false;
    state.warmUrl = "";
    state.warmStartedAt = 0;
    cardVideoSetCardAttribute(state, "data-butter-video-warm", "");
    if (hadSource && state.phase === "idle" && !state.destroyed) {
      try {
        state.video.removeAttribute("src");
        state.video.setAttribute("preload", "metadata");
        state.video.preload = "metadata";
        state.video.load();
      } catch (error) {
        /* detached */
      }
      cardVideoLog(state, "warm reset reason=" + (reason || "reset"));
    }
  }

  /* Adopt the warm metadata source as attempt 1 of the active load. Returns
   * false after resetting the warm source when the page now offers a different
   * signed URL, so the caller starts a fresh attempt on the new URL. */
  function cardVideoActivateWarm(state, reason) {
    if (!state || !state.warm || state.phase !== "idle" || state.destroyed) {
      return false;
    }
    cardVideoInvalidatePlay(state);
    var warmUrl = state.warmUrl;
    cardVideoReadSources(state);
    if (!state.hlsUrl || (warmUrl && state.hlsUrl !== warmUrl)) {
      cardVideoWarmReset(state, "source-changed");
      return false;
    }
    cardVideoClearTimers(state);
    state.warm = false;
    state.warmReady = false;
    state.warmStartedAt = 0;
    state.warmUrl = state.hlsUrl;
    state.fallback = false;
    state.fallbackAudio = false;
    state.noteShown = false;
    state.fallbackReason = "";
    state.fallbackKind = "";
    state.fallbackLadder = [];
    state.fallbackIndex = 0;
    state.sourceKind = "hls";
    state.phase = "loading";
    state.slowLoad = false;
    state.flashText = "";
    state.retryPending = false;
    state.retryReason = "";
    state.hlsAttempts = 1;
    state.hlsRetry = 0;
    state.hlsMaxAttempts = performance.now() < cardVideoHlsCooldownUntil ? 1 : CARD_VIDEO_HLS_MAX_ATTEMPTS;
    state.attemptUrl = state.hlsUrl;
    cardVideoHideSoundNote(state, "warm-activate");
    cardVideoStats.loads++;
    cardVideoStats.hls++;
    cardVideoSetCardAttribute(state, "data-butter-video-warm", "active");
    cardVideoSetCardAttribute(state, "data-butter-video-attempts", "1");
    cardVideoSetCardAttribute(state, "data-butter-video-fallback", "");
    cardVideoSetCardAttribute(state, "data-butter-video-fallback-reason", "");
    try {
      state.video.muted = true;
      state.video.preload = "metadata";
      state.video.setAttribute("preload", "metadata");
    } catch (error) {
      /* detached */
    }
    cardVideoArmLoadingHint(state);
    cardVideoArmLoadTimeout(state, "hls");
    cardVideoSync(state);
    if (state.video.readyState >= 2) {
      cardVideoNoteHlsReady(state);
    }
    cardVideoLog(
      state,
      "source=hls attempt=1/" + state.hlsMaxAttempts + " warm=1 busted=0 reason=" + reason +
        " readyState=" + state.video.readyState
    );
    return true;
  }

  /* Metadata/poster or first frame arrived: tell the hint logic and mark a warm
   * source ready (the card is still idle until an active attempt adopts it). */
  function cardVideoNoteMediaReady(state, reason) {
    if (!state || !state.video) {
      return;
    }
    if (state.warm && state.phase === "idle" && !state.warmReady) {
      state.warmReady = true;
      cardVideoSetCardAttribute(state, "data-butter-video-warm", "ready");
      cardVideoLog(state, "warm ready readyState=" + state.video.readyState + " reason=" + reason);
    }
    if (state.phase === "loading" && (state.slowLoad || state.slowTimer) && cardVideoReadyForHint(state.video)) {
      var hadHint = !!state.slowLoad;
      window.clearTimeout(state.slowTimer);
      state.slowTimer = 0;
      state.slowLoad = false;
      cardVideoSync(state);
      cardVideoLog(
        state,
        "hint " + (hadHint ? "hide" : "spent") + " readyState=" + state.video.readyState + " reason=" + reason
      );
    }
  }

  function cardVideoArmLoadingHint(state) {
    window.clearTimeout(state.slowTimer);
    state.slowLoad = false;
    state.slowTimer = 0;
    if (cardVideoReadyForHint(state.video)) {
      return;
    }
    state.slowTimer = window.setTimeout(function () {
      state.slowTimer = 0;
      if (state.destroyed || state.phase !== "loading") {
        return;
      }
      if (cardVideoReadyForHint(state.video)) {
        return;
      }
      state.slowLoad = true;
      cardVideoStats.loadHints++;
      cardVideoSync(state);
      cardVideoLog(
        state,
        "loading hint ms=" + CARD_VIDEO_LOADING_HINT_MS + " readyState=" + state.video.readyState
      );
    }, CARD_VIDEO_LOADING_HINT_MS);
  }

  /* v0.3a: the first attempt gets the load timeout; a retry gets a shorter one
   * so three attempts cannot turn into a 24 s spinner, and the cooldown probe
   * is shorter still. */
  function cardVideoLoadTimeoutMs(state, sourceKind) {
    if (sourceKind === "fallback") {
      return CARD_VIDEO_TIMEOUTS.fallback;
    }
    if (state.hlsMaxAttempts < CARD_VIDEO_HLS_MAX_ATTEMPTS) {
      return CARD_VIDEO_COOLDOWN_TIMEOUT;
    }
    if (state.hlsAttempts > 1) {
      return CARD_VIDEO_RETRY_TIMEOUT;
    }
    return CARD_VIDEO_TIMEOUTS.load;
  }

  function cardVideoArmLoadTimeout(state, sourceKind) {
    window.clearTimeout(state.loadTimer);
    var ms = cardVideoLoadTimeoutMs(state, sourceKind);
    state.loadTimeoutMs = ms;
    state.loadTimer = window.setTimeout(function () {
      if (state.destroyed || state.phase !== "loading") {
        return;
      }
      if (state.sourceKind === "fallback") {
        cardVideoFallbackNext(state, "fallback-timeout");
      } else {
        cardVideoHlsFailed(state, "hls-timeout");
      }
    }, ms);
  }

  /* v0.3.1d: replacing a source aborts the old element's pending play(); that
   * rejection is about the source that was replaced, not the new attempt. */
  function cardVideoInvalidatePlay(state) {
    if (state) {
      state.playToken = (state.playToken || 0) + 1;
    }
  }

  function cardVideoError(state, reason) {
    if (!state || state.destroyed) {
      return;
    }
    cardVideoInvalidatePlay(state);
    state.phase = "error";
    state.autoPlaying = false;
    state.warm = false;
    state.warmReady = false;
    state.warmUrl = "";
    state.warmStartedAt = 0;
    cardVideoClearTimers(state);
    cardVideoSetCardAttribute(state, "data-butter-video-warm", "");
    cardVideoHideSoundNote(state, "error");
    try {
      state.video.pause();
    } catch (error) {
      /* detached */
    }
    cardVideoStats.errors++;
    state.flashText = "";
    cardVideoSync(state);
    cardVideoLog(state, "error reason=" + reason);
    cardVideoSchedulePump();
  }

  /* v0.3a: a retry must not replay a cached failure. v.redd.it serves the HLS
   * master both signed and unsigned, and Fastly keys its cached 403/5xx on the
   * path, so a query-less URL gets a cache-buster on every retry; a signed URL
   * is requested unchanged so its signature stays valid. */
  function cardVideoAttemptUrl(state) {
    var url = state.hlsUrl || "";
    if (!url) {
      return "";
    }
    if (state.hlsRetry > 0 && url.indexOf("?") < 0) {
      return url + "?butter_retry=" + state.hlsAttempts + "-" + Math.round(performance.now());
    }
    return url;
  }

  function cardVideoRememberPosition(state) {
    var position = 0;
    try {
      if (state.video && state.video.currentTime > 0.5) {
        position = state.video.currentTime;
      }
    } catch (error) {
      position = 0;
    }
    if (position) {
      state.resumeAt = position;
    }
  }

  function cardVideoStartHls(state, reason) {
    if (!state || state.destroyed || state.phase === "error") {
      return;
    }
    cardVideoInvalidatePlay(state);
    cardVideoRememberPosition(state);
    cardVideoClearTimers(state);
    state.retryPending = false;
    state.fallback = false;
    state.fallbackAudio = false;
    state.warm = false;
    state.warmReady = false;
    state.warmUrl = "";
    state.warmStartedAt = 0;
    cardVideoSetCardAttribute(state, "data-butter-video-warm", "");
    state.sourceKind = "hls";
    state.phase = "loading";
    state.slowLoad = false;
    /* An HLS attempt is audio-capable again; drop any fallback note and let a
     * later genuine video-only fallback show its own. */
    state.noteShown = false;
    cardVideoHideSoundNote(state, "hls-start");
    state.hlsAttempts++;
    if (state.hlsAttempts === 1) {
      cardVideoStats.hls++;
    } else {
      cardVideoStats.hlsRetries++;
    }
    var url = cardVideoAttemptUrl(state);
    state.attemptUrl = url;
    try {
      state.video.muted = true;
      state.video.src = url;
      state.video.load();
    } catch (error) {
      cardVideoHlsFailed(state, "hls-src-error");
      return;
    }
    cardVideoSetCardAttribute(state, "data-butter-video-attempts", String(state.hlsAttempts));
    cardVideoArmLoadingHint(state);
    cardVideoArmLoadTimeout(state, "hls");
    cardVideoSync(state);
    cardVideoLog(
      state,
      "source=hls attempt=" + state.hlsAttempts + "/" + state.hlsMaxAttempts +
        " busted=" + (url === state.hlsUrl ? "0" : "1") + " reason=" + reason
    );
  }

  /* v0.3a: bounded retry before the fallback ladder. Every HLS failure lands
   * here and the card only leaves full quality once its attempts are used up. */
  function cardVideoHlsFailed(state, reason) {
    if (!state || state.destroyed) {
      return;
    }
    cardVideoClearTimers(state);
    cardVideoRememberPosition(state);
    var max = state.hlsMaxAttempts || CARD_VIDEO_HLS_MAX_ATTEMPTS;
    /* A load/stall timeout already waited seconds for the source, so it gets one
     * retry; a fast media error (403, 404, decode) is cheap and gets two. */
    if (reason.indexOf("timeout") >= 0) {
      max = Math.min(max, 2);
    }
    if (state.hlsAttempts < max) {
      cardVideoLog(
        state,
        "hls failed attempt=" + state.hlsAttempts + "/" + max + " reason=" + reason + " next=retry"
      );
      cardVideoScheduleRetry(state, reason);
      return;
    }
    cardVideoLog(
      state,
      "hls failed attempt=" + state.hlsAttempts + "/" + max + " reason=" + reason + " next=fallback"
    );
    cardVideoStartFallback(state, reason);
  }

  function cardVideoScheduleRetry(state, reason) {
    var index = Math.min(state.hlsRetry, CARD_VIDEO_RETRY_DELAYS.length - 1);
    var delay = CARD_VIDEO_RETRY_DELAYS[index];
    state.hlsRetry++;
    state.retryPending = true;
    state.phase = "loading";
    state.slowLoad = false;
    state.flashText = "Retrying video…";
    state.retryReason = reason;
    cardVideoSync(state);
    cardVideoLog(state, "retry scheduled delay=" + delay + " reason=" + reason);
    window.clearTimeout(state.retryTimer);
    state.retryTimer = window.setTimeout(function () {
      if (state.destroyed) {
        return;
      }
      state.retryPending = false;
      state.flashText = "";
      /* Re-read the player so the retry uses the freshest source the page holds
       * (a signature Reddit refreshed shows up here), not the URL that failed. */
      cardVideoReadSources(state);
      cardVideoStartHls(state, reason + "-retry");
    }, delay);
  }

  /* v0.3a fallback ladder: full-resolution progressive permutations first (the
   * renditions DASH serves), the small CMAF preview last. v0.3.1a keeps each
   * permutation's declared audio flag on the rung: a rung that carries audio is
   * played muted like any autoplay but unmutes inline, and it never shows the
   * video-only sound note. */
  function cardVideoFallbackLadder(state) {
    var out = [];
    var seen = {};
    function add(url, kind, audio) {
      if (!url || seen[url]) {
        return;
      }
      seen[url] = 1;
      out.push({ url: url, kind: kind, audio: !!audio });
    }
    var progressive = state.progressiveEntries || [];
    for (var i = 0; i < progressive.length; i++) {
      add(progressive[i].url, "progressive", progressive[i].audio);
    }
    if (state.previewUrl) {
      add(state.previewUrl, "preview", false);
    } else if (state.fallbackUrl) {
      add(state.fallbackUrl, "preview", false);
    }
    return out;
  }

  function cardVideoStartFallback(state, reason) {
    if (!state || state.destroyed) {
      return;
    }
    cardVideoInvalidatePlay(state);
    var ladder = cardVideoFallbackLadder(state);
    if (!ladder.length) {
      cardVideoError(state, "no-fallback");
      return;
    }
    state.fallback = true;
    state.fallbackReason = reason;
    state.fallbackLadder = ladder;
    state.fallbackIndex = 0;
    state.sourceKind = "fallback";
    state.fallbackAudio = false;
    state.noteShown = false;
    cardVideoHideSoundNote(state, "fallback-start");
    cardVideoStats.fallbacks++;
    /* Session health: only a card that used up its retries counts here, and a
     * success clears the window, so a transient failure can no longer turn the
     * rest of the session into preview quality. */
    if (state.hlsUrl) {
      cardVideoHlsFallbacks++;
      if (cardVideoHlsFallbacks >= CARD_VIDEO_FALLBACKS_BEFORE_COOLDOWN) {
        cardVideoHlsCooldownUntil = performance.now() + CARD_VIDEO_COOLDOWN_MS;
        cardVideoLog(
          state,
          "hls cooldown start fallbacks=" + cardVideoHlsFallbacks + " ms=" + CARD_VIDEO_COOLDOWN_MS
        );
      }
    }
    cardVideoTryFallback(state, reason);
  }

  function cardVideoTryFallback(state, reason) {
    if (!state || state.destroyed) {
      return;
    }
    var entry = (state.fallbackLadder || [])[state.fallbackIndex];
    if (!entry) {
      cardVideoError(state, "fallback-exhausted");
      return;
    }
    state.fallback = true;
    state.fallbackKind = entry.kind;
    state.fallbackAudio = !!entry.audio;
    state.warm = false;
    state.warmReady = false;
    state.warmUrl = "";
    state.warmStartedAt = 0;
    cardVideoSetCardAttribute(state, "data-butter-video-warm", "");
    state.sourceKind = "fallback";
    state.phase = "loading";
    state.slowLoad = false;
    /* New rung: any previous source's note must not linger, and this rung may
     * earn its own note if it really is video-only. */
    state.noteShown = false;
    cardVideoHideSoundNote(state, "fallback-step");
    cardVideoStats.fallbackSteps++;
    cardVideoClearTimers(state);
    cardVideoSetCardAttribute(state, "data-butter-video-fallback", entry.kind);
    cardVideoSetCardAttribute(state, "data-butter-video-fallback-reason", reason);
    try {
      state.video.muted = true;
      state.video.src = entry.url;
      state.video.load();
    } catch (error) {
      cardVideoFallbackNext(state, "fallback-src-error");
      return;
    }
    cardVideoArmLoadingHint(state);
    cardVideoArmLoadTimeout(state, "fallback");
    cardVideoSync(state);
    cardVideoLog(
      state,
      "fallback step=" + state.fallbackIndex + " kind=" + entry.kind + " reason=" + reason
    );
  }

  function cardVideoFallbackNext(state, reason) {
    if (!state || state.destroyed) {
      return;
    }
    var ladder = state.fallbackLadder || [];
    cardVideoLog(
      state,
      "fallback step=" + state.fallbackIndex + " kind=" + (state.fallbackKind || "-") +
        " failed reason=" + reason
    );
    state.fallbackIndex++;
    if (state.fallbackIndex >= ladder.length) {
      cardVideoError(state, "fallback-exhausted-" + reason);
      return;
    }
    cardVideoTryFallback(state, reason);
  }

  /* v0.3a: a card that reaches HLS playback again clears the session health
   * counters, so the cooldown can never outlive the problem. */
  function cardVideoNoteHlsReady(state) {
    if (!state || state.sourceKind !== "hls") {
      return;
    }
    cardVideoHlsFallbacks = 0;
    cardVideoHlsCooldownUntil = 0;
    if (state.hlsAttempts > 1) {
      cardVideoStats.retryRecovered++;
      cardVideoLog(
        state,
        "retry recovered attempt=" + state.hlsAttempts + " reason=" + (state.retryReason || "-")
      );
      state.retryReason = "";
    }
    cardVideoSetCardAttribute(state, "data-butter-video-fallback", "");
    cardVideoSetCardAttribute(state, "data-butter-video-fallback-reason", "");
  }

  function cardVideoEnsureSource(state, force) {
    if (!state || state.destroyed || state.phase === "error") {
      return;
    }
    if (state.video.src && !force) {
      if (state.warm && state.phase === "idle") {
        if (cardVideoActivateWarm(state, "activate")) {
          return;
        }
        /* The page offers a different signed URL now; the warm source was
         * reset above and the fresh source starts below. */
      } else {
        return;
      }
    }
    cardVideoReadSources(state);
    cardVideoClearTimers(state);
    state.fallback = false;
    state.fallbackAudio = false;
    state.warm = false;
    state.warmReady = false;
    state.warmUrl = "";
    state.warmStartedAt = 0;
    cardVideoSetCardAttribute(state, "data-butter-video-warm", "");
    state.noteShown = false;
    state.fallbackReason = "";
    state.fallbackKind = "";
    state.fallbackLadder = [];
    state.fallbackIndex = 0;
    state.slowLoad = false;
    state.flashText = "";
    cardVideoHideSoundNote(state, "source-reset");
    state.hlsAttempts = 0;
    state.hlsRetry = 0;
    state.retryReason = "";
    state.phase = "loading";
    /* A cooldown window shortens the next attempt instead of skipping HLS: the
     * card must still recover by itself once the CDN is healthy again. */
    var cooldown = !force && performance.now() < cardVideoHlsCooldownUntil;
    state.hlsMaxAttempts = cooldown ? 1 : CARD_VIDEO_HLS_MAX_ATTEMPTS;
    cardVideoStats.loads++;
    cardVideoSetCardAttribute(state, "data-butter-video-fallback", "");
    cardVideoSetCardAttribute(state, "data-butter-video-fallback-reason", "");
    cardVideoSetCardAttribute(state, "data-butter-video-attempts", "0");
    if (!state.hlsUrl) {
      cardVideoStartFallback(state, "no-hls");
      return;
    }
    cardVideoStartHls(state, cooldown ? "hls-cooldown-probe" : force ? "manual" : "initial");
  }

  function cardVideoAttemptSound(state, reason) {
    if (!state || !state.video || state.phase === "error") {
      return;
    }
    if (cardVideoNeedsFullscreenSound(state)) {
      cardVideoOpenFullscreen(state, "fallback-sound");
      return;
    }
    var video = state.video;
    cardVideoStats.unmuteAttempts++;
    state.soundPending = true;
    try {
      video.muted = false;
    } catch (error) {
      /* detached */
    }
    cardVideoSync(state);
    if (video.paused) {
      try {
        var promise = video.play();
        if (promise && promise.catch) {
          promise.catch(function (error) {
            cardVideoLog(state, "unmute play rejected " + describeError(error));
          });
        }
      } catch (error) {
        /* play() threw; the verification below will put the UI back */
      }
    }
    window.clearTimeout(state.verifyTimer);
    state.verifyTimer = window.setTimeout(function () {
      var verified = !video.muted && !video.paused && !video.ended;
      if (verified) {
        state.userMuted = false;
        state.soundOn = true;
        state.soundPending = false;
        cardVideoStats.unmuteVerified++;
        cardVideoLog(state, "unmute verified=1 reason=" + reason);
        cardVideoSync(state);
      } else {
        try {
          video.muted = true;
        } catch (error) {
          /* detached */
        }
        state.userMuted = true;
        state.soundOn = false;
        state.soundPending = false;
        cardVideoStats.unmuteRejected++;
        cardVideoLog(
          state,
          "unmute verified=0 reason=" + reason +
            " error=" + describeError({ message: "engine refused audible playback" })
        );
        cardVideoFlash(state, "Sound unavailable", 1600);
        cardVideoSync(state);
      }
      cardVideoSchedulePump();
    }, CARD_VIDEO_VERIFY_DELAY);
  }

  function cardVideoMuteButton(state) {
    if (!state || !state.video) {
      return;
    }
    if (state.phase === "error") {
      cardVideoOpenFullscreen(state, "error-sound-button");
      return;
    }
    /* v0.3.1a: only a video-only fallback needs the fullscreen player for
     * sound. A fallback that carries audio (or normal HLS) keeps the ordinary
     * inline mute/unmute behaviour; the corner note explains the video-only
     * case when it plays, not with a permanent pill. */
    if (cardVideoNeedsFullscreenSound(state)) {
      cardVideoOpenFullscreen(state, "fallback-sound-button");
      return;
    }
    if (!state.video.muted || state.soundPending) {
      state.video.muted = true;
      state.userMuted = true;
      state.soundOn = false;
      state.soundPending = false;
      cardVideoLog(state, "mute reason=click");
      cardVideoSync(state);
      cardVideoSchedulePump();
      return;
    }
    cardVideoAttemptSound(state, "mute-button-click");
  }

  function cardVideoPauseOthers(state, reason) {
    cardVideoLive.forEach(function (other) {
      if (other === state || !other.video) {
        return;
      }
      try {
        if (!other.video.paused) {
          cardVideoPauseAuto(other, reason);
        }
      } catch (error) {
        /* detached */
      }
    });
  }

  function cardVideoPlay(state, options) {
    var opts = options || {};
    if (!state || !state.video || state.phase === "error") {
      if (state && state.phase === "error") {
        cardVideoOpenFullscreen(state, "error-tap");
      }
      return;
    }
    /* v0.3a: a retry is armed; playing the failed URL here would race the retry
     * callback and flip the phase out of loading. */
    if (state.retryPending) {
      return;
    }
    if (!state.video.src || state.phase === "idle") {
      /* v0.3.1d: a warmed card (metadata already loading) has a src but is
       * still idle; adopting it here arms the active-attempt timers and makes
       * the first attempt the warm request instead of a second one. */
      cardVideoEnsureSource(state, false);
    }
    /* Only one inline card may play at a time. Starting an autoplay (or a user
     * play) pauses any other card that was still playing, so a fast scroll can
     * never leave two autoplays running together. */
    cardVideoPauseOthers(state, opts.auto ? "another-autoplay" : "another-play");
    var video = state.video;
    var user = !!opts.user;
    if (opts.auto) {
      try {
        video.muted = true;
      } catch (error) {
        /* detached */
      }
      state.autoPlaying = true;
    }
    var soundIntent = user && cardVideoSoundDefaultOn() && !cardVideoNeedsFullscreenSound(state);
    if (soundIntent) {
      state.soundPending = true;
      try {
        video.muted = false;
      } catch (error) {
        /* detached */
      }
      cardVideoSync(state);
    }
    var promise = null;
    var playToken = state.playToken = (state.playToken || 0) + 1;
    try {
      promise = video.play();
    } catch (error) {
      cardVideoLog(state, "play threw " + describeError(error));
    }
    if (soundIntent) {
      cardVideoAttemptSound(state, "play-gesture");
    }
    if (promise && promise.then) {
      promise.then(
        function () {
          /* v0.3.1d: only the newest play() call may change the phase; a new
           * source attempt (or a newer play) has already superseded this one. */
          if (state.playToken !== playToken) {
            return;
          }
          state.phase = "playing";
          state.userPaused = false;
          if (user) {
            state.userStarted = true;
            state.autoPlaying = false;
            cardVideoStats.userPlays++;
            cardVideoLog(state, "play user=1 soundSetting=" + (cardVideoSoundDefaultOn() ? "1" : "0"));
            if (soundIntent) {
              cardVideoAttemptSound(state, "play-gesture");
            }
          } else {
            if (!state.autoPlaying) {
              /* The pump paused this card (another became most visible) while
               * play() was still pending; do not let the stale promise show it
               * as playing again. */
              try {
                state.video.pause();
              } catch (pauseError) {
                /* detached */
              }
              state.phase = "paused";
              cardVideoLog(state, "play auto=stale");
              cardVideoSync(state);
              cardVideoSchedulePump();
              return;
            }
            cardVideoStats.autoplays++;
            cardVideoLog(state, "play auto=1");
            cardVideoSchedulePump();
          }
          cardVideoSync(state);
        },
        function (error) {
          /* v0.3.1d: the aborted play() of a replaced source (timeout retry,
           * fallback rung, warm adoption) must not reset the new attempt. */
          if (state.playToken !== playToken) {
            cardVideoLog(state, "play rejected superseded " + describeError(error));
            return;
          }
          state.phase = "paused";
          state.autoPlaying = false;
          if (state.soundPending || (soundIntent && !state.video.muted && state.video.paused)) {
            try {
              state.video.muted = true;
            } catch (muteError) {
              /* detached */
            }
            state.soundPending = false;
            state.soundOn = false;
          }
          if (user && state.phase !== "error") {
            cardVideoFlash(state, "Tap to play", 1200);
          }
          cardVideoLog(state, "play rejected " + describeError(error));
          cardVideoSync(state);
        }
      );
    } else {
      state.phase = "playing";
      cardVideoSync(state);
    }
  }

  function cardVideoTogglePlay(state) {
    if (!state || !state.video) {
      return;
    }
    if (state.phase === "error") {
      cardVideoOpenFullscreen(state, "error-tap");
      return;
    }
    if (!state.video.paused) {
      state.video.pause();
      state.userPaused = true;
      state.autoPlaying = false;
      state.phase = "paused";
      cardVideoStats.pauses++;
      cardVideoLog(state, "pause user=1");
      cardVideoSync(state);
      return;
    }
    state.userPaused = false;
    cardVideoPlay(state, { user: true, reason: "tap" });
  }

  function cardVideoOpenFullscreen(state, reason) {
    if (!state) {
      return;
    }
    var post = galleryPostFor(state.card);
    if (!post) {
      return;
    }
    cardVideoStats.fullscreen++;
    cardVideoHideSoundNote(state, "fullscreen");
    try {
      state.video.pause();
    } catch (error) {
      /* detached */
    }
    state.phase = state.phase === "error" ? "error" : "paused";
    state.autoPlaying = false;
    cardVideoSync(state);
    var options = {};
    if (!state.fallback && state.hlsUrl) {
      options.sourceUrl = state.hlsUrl;
      options.mimeHint = state.mimeHint;
    }
    cardVideoLog(
      state,
      "fullscreen reason=" + reason +
        " explicit=" + (options.sourceUrl ? "1" : "0") +
        " fallback=" + (state.fallback ? "1" : "0")
    );
    requestNativePlayer(null, post, galleryPostId(post), options);
  }

  function cardVideoTap(state, event) {
    if (!state) {
      return false;
    }
    if (event && event.target && event.target.closest) {
      if (event.target.closest(".butter-video-retry")) {
        cardVideoRetry(state);
        return true;
      }
      /* v0.3.1a: the corner sound note is its own button; tapping it is the
       * same request as tapping the mute control on a video-only fallback. */
      if (event.target.closest(".butter-video-note")) {
        cardVideoOpenFullscreen(state, "fallback-note");
        return true;
      }
      if (event.target.closest(".butter-video-mute")) {
        cardVideoMuteButton(state);
        return true;
      }
    }
    if (event && event.type === "keydown") {
      cardVideoTogglePlay(state);
      return true;
    }
    var now = performance.now();
    window.clearTimeout(state.tapTimer);
    if (state.lastTapAt && now - state.lastTapAt <= CARD_VIDEO_TAP_WINDOW) {
      state.lastTapAt = 0;
      state.tapTimer = 0;
      cardVideoOpenFullscreen(state, "double-tap");
      return true;
    }
    state.lastTapAt = now;
    state.tapTimer = window.setTimeout(function () {
      state.tapTimer = 0;
      state.lastTapAt = 0;
      cardVideoTogglePlay(state);
    }, CARD_VIDEO_TAP_DELAY);
    return true;
  }

  function cardVideoRetry(state) {
    if (!state) {
      return;
    }
    state.retryCount++;
    state.phase = "loading";
    state.fallback = false;
    state.fallbackAudio = false;
    state.warm = false;
    state.warmReady = false;
    state.warmUrl = "";
    state.warmStartedAt = 0;
    cardVideoSetCardAttribute(state, "data-butter-video-warm", "");
    state.noteShown = false;
    cardVideoHideSoundNote(state, "retry");
    state.fallbackReason = "";
    state.fallbackKind = "";
    state.fallbackLadder = [];
    state.fallbackIndex = 0;
    state.error = "";
    state.flashText = "";
    state.resumeAt = 0;
    state.hlsAttempts = 0;
    state.hlsRetry = 0;
    cardVideoClearTimers(state);
    try {
      state.video.removeAttribute("src");
      state.video.load();
    } catch (error) {
      /* detached */
    }
    cardVideoReadSources(state);
    cardVideoLog(state, "retry count=" + state.retryCount);
    cardVideoSync(state);
    /* A user Retry always gets the full attempt budget, cooldown or not. */
    cardVideoEnsureSource(state, true);
  }

  function cardVideoOnStateChange(state, eventName) {
    var video = state.video;
    if (!video || !state || state.destroyed) {
      return;
    }
    if (
      eventName === "loadedmetadata" ||
      eventName === "durationchange" ||
      eventName === "timeupdate" ||
      eventName === "seeking" ||
      eventName === "seeked"
    ) {
      if (eventName === "loadedmetadata") {
        /* v0.3a: a retry that replaced a playing source resumes where the viewer
         * was instead of restarting the clip. */
        if (state.resumeAt > 0) {
          var resume = state.resumeAt;
          state.resumeAt = 0;
          try {
            if (!isFinite(video.duration) || resume < video.duration - 1) {
              video.currentTime = resume;
              cardVideoLog(state, "resume at=" + Math.round(resume * 10) / 10 + "s");
            }
          } catch (error) {
            /* seek not possible on this source */
          }
        }
        /* v0.3c: the encoded frame is the truth for the box shape; the card
         * contains it instead of cropping when the declared ratio was wrong. */
        if (video.videoWidth && video.videoHeight && state.media) {
          cardMediaSetRatio(state.media, video.videoWidth / video.videoHeight);
          cardBackdropSync(state.card);
        }
        /* v0.3.1d: metadata with a poster is enough to hide the loading hint
         * and marks a warm source ready (still idle until adopted). */
        cardVideoNoteMediaReady(state, "loadedmetadata");
      }
      cardVideoSyncTimeLabel(state);
      return;
    }
    /* v0.3b: a new source starts a new clock; the badge falls back to that
     * media's duration until playback or a seek starts the elapsed half. */
    if (eventName === "emptied" || eventName === "loadstart") {
      state.timeStarted = false;
      state.lastTimeText = "";
      cardVideoSyncTimeLabel(state);
      return;
    }
    if (eventName === "loadeddata") {
      /* v0.3.1d: readyState 2 is the first frame; hide any loading hint at
       * once and mark a warm source ready while the card stays idle. */
      cardVideoNoteMediaReady(state, "loadeddata");
      return;
    }
    if (eventName === "canplay" || eventName === "canplaythrough") {
      cardVideoNoteMediaReady(state, "canplay");
      if (state.phase === "loading") {
        state.phase = "paused";
        state.slowLoad = false;
        cardVideoClearTimers(state);
        cardVideoNoteHlsReady(state);
        cardVideoSetCardAttribute(state, "data-butter-video-warm", "");
        cardVideoLog(state, "ready readyState=" + video.readyState);
        cardVideoSync(state);
        cardVideoSchedulePump();
        if (state.pendingAuto) {
          state.pendingAuto = false;
          cardVideoPlay(state, { auto: true, reason: "canplay" });
        }
      }
      return;
    }
    if (eventName === "playing") {
      state.phase = "playing";
      state.slowLoad = false;
      state.flashText = "";
      state.timeStarted = true;
      cardVideoClearTimers(state);
      cardVideoSetCardAttribute(state, "data-butter-video-warm", "");
      cardVideoSync(state);
      /* v0.3.1a: the note is shown when a video-only fallback is actually
       * playing (not on a loading poster), once, in the bottom-left corner. */
      cardVideoShowSoundNote(state, "playing");
      return;
    }
    if (eventName === "waiting") {
      if (state.phase === "playing") {
        state.phase = "loading";
        state.slowLoad = false;
        window.clearTimeout(state.loadTimer);
        cardVideoArmLoadingHint(state);
        cardVideoArmStallTimeout(state);
        cardVideoSync(state);
      }
      return;
    }
    if (eventName === "pause") {
      if (state.phase === "playing") {
        state.phase = "paused";
      }
      cardVideoSync(state);
      return;
    }
    if (eventName === "play") {
      /* v0.3.1d: the play event fires when play() is called, before the first
       * frame is ready. Do not flip to playing here: the loading hint and the
       * 8 s timeout must cover the first-frame wait; `playing` or the play
       * promise resolution marks the actual start. */
      if (state.phase === "idle") {
        state.phase = "loading";
      }
      cardVideoSync(state);
      return;
    }
    if (eventName === "ended") {
      state.phase = "paused";
      state.userPaused = true;
      state.autoPlaying = false;
      cardVideoSync(state);
      return;
    }
    if (eventName === "volumechange") {
      cardVideoSync(state);
      return;
    }
    if (eventName === "error") {
      var code = video.error ? video.error.code : 0;
      cardVideoLog(state, "media error code=" + code + " source=" + state.sourceKind);
      /* v0.3.1d: a metadata preload that fails while the card is still idle is
       * not an active attempt: reset the warm source and leave the card idle.
       * The error is not turned into a retry/fallback chain until the card is
       * actually used (pump best card or a tap), so an offscreen preload can
       * never walk the fallback ladder by itself. Later warm attempts wait
       * CARD_VIDEO_WARM_RETRY_MS; an active attempt starts immediately. */
      if (state.phase === "idle") {
        cardVideoLog(state, "warm failed code=" + code);
        cardVideoWarmReset(state, "media-error-" + code);
        state.warmFailures = (state.warmFailures || 0) + 1;
        state.warmFailedAt = performance.now();
        return;
      }
      if (state.sourceKind === "hls" && !state.fallback) {
        cardVideoHlsFailed(state, "hls-media-error-" + code);
      } else if ((state.fallbackLadder || []).length) {
        cardVideoFallbackNext(state, "fallback-media-error-" + code);
      } else {
        cardVideoError(state, "media-error-" + code);
      }
    }
  }

  function cardVideoBuild(card, media, descriptor) {
    card.setAttribute("data-butter-video-phase", "idle");
    card.setAttribute("data-butter-video-sound", "muted");
    card.setAttribute("data-butter-video-source", descriptor.hls ? "hls" : "fallback");

    var video = document.createElement("video");
    video.className = "butter-video butter-card-video";
    video.setAttribute("playsinline", "");
    video.setAttribute("webkit-playsinline", "");
    /* v0.3.1d: metadata preload from the start instead of "none"; warm cards
     * fetch metadata as soon as they are built in/near the viewport. */
    video.setAttribute("preload", "metadata");
    video.preload = "metadata";
    video.setAttribute("disablepictureinpicture", "");
    video.setAttribute("muted", "");
    video.muted = true;
    video.setAttribute("poster", descriptor.url);
    video.setAttribute("aria-hidden", "true");
    media.appendChild(video);

    var layer = document.createElement("div");
    layer.className = "butter-video-layer";
    layer.setAttribute("aria-hidden", "true");
    media.appendChild(layer);

    var spinner = document.createElement("span");
    spinner.className = "butter-video-spinner";
    spinner.setAttribute("role", "progressbar");
    spinner.setAttribute("aria-label", "Loading video");
    layer.appendChild(spinner);

    var playGlyph = document.createElement("span");
    playGlyph.className = "butter-card-play butter-video-play";
    layer.appendChild(playGlyph);

    var message = document.createElement("span");
    message.className = "butter-video-message";
    layer.appendChild(message);

    var retry = document.createElement("button");
    retry.type = "button";
    retry.className = "butter-video-retry";
    retry.textContent = "Retry";
    layer.appendChild(retry);

    var muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.className = "butter-video-mute";
    muteBtn.setAttribute("aria-pressed", "false");
    muteBtn.setAttribute("aria-label", "Unmute video");
    muteBtn.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<path class="butter-video-speaker" d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4z"/>' +
      '<path class="butter-video-wave" d="M15.5 9a4.5 4.5 0 010 6"/>' +
      '<path class="butter-video-wave" d="M18.2 6.5a8.2 8.2 0 010 11"/>' +
      '<path class="butter-video-cross" d="M16.2 9.2l5.2 5.2M21.4 9.2l-5.2 5.2"/>' +
      "</svg>";
    media.appendChild(muteBtn);

    /* v0.3.1a: the sound note is a corner toast/button, hidden until a
     * video-only fallback actually plays. It is not part of the centred
     * .butter-video-layer, so it can never sit over the middle of the picture
     * and only the CSS corner position decides where it appears. */
    var note = document.createElement("button");
    note.type = "button";
    note.className = "butter-video-note";
    note.hidden = true;
    note.setAttribute("aria-label", "Sound opens fullscreen");
    note.textContent = "Sound opens fullscreen";
    media.appendChild(note);

    var durationBadge = null;
    var duration = cardDurationText(descriptor.duration);
    if (duration) {
      durationBadge = document.createElement("span");
      durationBadge.className = "butter-card-badge butter-card-duration";
      durationBadge.textContent = duration;
      media.appendChild(durationBadge);
    }

    var state = {
      card: card,
      media: media,
      video: video,
      spinner: spinner,
      playGlyph: playGlyph,
      message: message,
      retry: retry,
      muteBtn: muteBtn,
      note: note,
      durationBadge: durationBadge,
      descriptor: descriptor,
      player: descriptor.player || null,
      phase: "idle",
      sourceKind: descriptor.hls ? "hls" : "fallback",
      fallback: !descriptor.hls,
      hlsUrl: descriptor.hls || "",
      fallbackUrl: descriptor.fallbackUrl || "",
      previewUrl: descriptor.preview || "",
      progressiveEntries: [],
      progressiveUrls: [],
      fallbackAudio: false,
      noteShown: false,
      noteVisible: false,
      mimeHint: descriptor.mimeHint || "video/mp4",
      visibleRatio: 0,
      near: false,
      autoPlaying: false,
      userPaused: false,
      userStarted: false,
      slowLoad: false,
      /* v0.3.1d: token of the newest play() call. A new source attempt bumps it
       * so the aborted play() promise of the replaced source cannot reset the
       * new attempt's phase (a timeout retry used to be stranded in paused). */
      playToken: 0,
      /* v0.3.1d metadata warm-ahead state */
      warm: false,
      warmUrl: "",
      warmReady: false,
      warmStartedAt: 0,
      warmFailures: 0,
      warmFailedAt: 0,
      flashText: "",
      tapTimer: 0,
      lastTapAt: 0,
      loadTimer: 0,
      fallbackTimer: 0,
      slowTimer: 0,
      verifyTimer: 0,
      flashTimer: 0,
      retryTimer: 0,
      noteTimer: 0,
      noteFadeTimer: 0,
      retryCount: 0,
      soundOn: false,
      /* v0.3b time indicator: false shows only the duration, true shows
       * elapsed / duration; lastTimeText avoids redundant DOM writes. */
      timeStarted: false,
      lastTimeText: "",
      /* v0.3a retry/fallback bookkeeping */
      hlsAttempts: 0,
      hlsMaxAttempts: CARD_VIDEO_HLS_MAX_ATTEMPTS,
      hlsRetry: 0,
      retryPending: false,
      retryReason: "",
      attemptUrl: "",
      resumeAt: 0,
      fallbackReason: "",
      fallbackKind: "",
      fallbackLadder: [],
      fallbackIndex: 0,
      loadTimeoutMs: 0,
      destroyed: false
    };
    cardVideoReadSources(state);
    cardVideoStates.set(card, state);
    cardVideoLive.add(state);
    cardVideoStats.cards++;
    cardVideoSync(state);
    cardVideoLog(state, "card created ratio=" + Math.round(descriptor.ratio * 10000) / 10000);
    return state;
  }

  function cardVideoAttach(state) {
    if (!state || state.attached) {
      return;
    }
    state.attached = true;
    var video = state.video;
    [
      "loadedmetadata", "loadeddata", "durationchange", "canplay", "canplaythrough", "playing",
      "waiting", "timeupdate", "seeking", "seeked", "pause", "play", "ended",
      "volumechange", "emptied", "loadstart", "error"
    ]
      .forEach(function (name) {
        video.addEventListener(name, function () {
          cardVideoOnStateChange(state, name);
        });
      });
    if (typeof IntersectionObserver === "function") {
      try {
        state.io = new IntersectionObserver(function (entries) {
          for (var i = 0; i < entries.length; i++) {
            var entry = entries[i];
            if (entry.target !== state.media) {
              continue;
            }
            state.visibleRatio = entry.intersectionRatio || 0;
            state.near = entry.isIntersecting;
            if (entry.isIntersecting) {
              cardVideoWarm(state, "near");
            }
            if (!entry.isIntersecting && state.autoPlaying) {
              cardVideoPauseAuto(state, "offscreen");
            }
            cardVideoSchedulePump();
          }
        }, { threshold: [0, 0.25, 0.55, 0.9], rootMargin: "260px 0px" });
        state.io.observe(state.media);
      } catch (error) {
        state.near = true;
      }
    } else {
      state.near = true;
    }
    cardVideoSchedulePump();
  }

  function cardVideoInit(card) {
    var state = cardVideoStates.get(card);
    if (!state) {
      return;
    }
    cardVideoAttach(state);
    cardVideoWatchNativeAutoplay(state);
    if (!state.gateLogged) {
      state.gateLogged = true;
      cardVideoLog(state, "autoplay-gate allowed=" + (cardVideoAutoplayPermitted(state) ? "1" : "0") +
        " signal=" + (state.descriptor.autoplaySignal || "none"));
    }
    cardVideoSync(state);
    /* v0.3.1d: start loading at card build rather than on first play. A card
     * in/near the viewport starts metadata preload now, and the pump runs
     * immediately (not after its 120 ms debounce) so the most visible card
     * begins its real HLS attempt and play on the build frame. */
    cardVideoWarm(state, "init");
    cardVideoPump();
  }

  function cardVideoTeardown(card) {
    var state = cardVideoStates.get(card);
    if (!state) {
      return;
    }
    cardVideoStates.delete(card);
    cardVideoLive.delete(state);
    window.clearTimeout(state.tapTimer);
    window.clearTimeout(state.flashTimer);
    cardVideoHideSoundNote(state, "teardown");
    cardVideoClearTimers(state);
    if (state.nativeAutoplayHandler) {
      try {
        state.descriptor.player.removeEventListener("play", state.nativeAutoplayHandler);
        state.descriptor.player.removeEventListener("playing", state.nativeAutoplayHandler);
      } catch (error) {
        /* detached */
      }
      state.nativeAutoplayHandler = null;
    }
    try {
      if (state.io) {
        state.io.disconnect();
      }
    } catch (error) {
      /* already disconnected */
    }
    /* v0.3a: removing the source fires an error event on some engines; a torn
     * down card must never count as an HLS failure or reopen the fallback. */
    state.destroyed = true;
    try {
      state.video.pause();
      state.video.removeAttribute("src");
      state.video.load();
    } catch (error) {
      /* detached */
    }
    cardVideoLog(state, "teardown");
    cardVideoSchedulePump();
  }

  function cardVideoMuteAll(reason) {
    var muted = 0;
    cardVideoLive.forEach(function (state) {
      try {
        if (!state.video.muted) {
          state.video.muted = true;
          muted++;
        }
        state.soundOn = false;
        state.userMuted = true;
        state.soundPending = false;
      } catch (error) {
        /* detached */
      }
      cardVideoSync(state);
    });
    if (muted) {
      log("video.card mute-all reason=" + reason + " muted=" + muted);
    }
  }

  function cardVideoPauseAll(reason) {
    cardVideoLive.forEach(function (state) {
      try {
        if (!state.video.paused) {
          state.video.pause();
        }
      } catch (error) {
        /* detached */
      }
      state.autoPlaying = false;
      if (state.phase === "playing") {
        state.phase = "paused";
      }
      cardVideoSync(state);
    });
    log("video.card pause-all reason=" + reason + " count=" + cardVideoLive.size);
  }

  function cardVideoStateFor(card) {
    return cardVideoStates.get(card) || null;
  }

  function cardVideoDebugList() {
    var out = [];
    cardVideoLive.forEach(function (state) {
      out.push({
        postId: cardVideoPostIdFor(state),
        phase: state.phase,
        visibleFraction: Math.round((state.visibleFraction || 0) * 100) / 100,
        source: state.sourceKind,
        muted: !!state.video.muted,
        paused: !!state.video.paused,
        readyState: state.video.readyState,
        ratio: Math.round(state.visibleRatio * 100) / 100,
        near: !!state.near,
        userPaused: !!state.userPaused,
        autoPlaying: !!state.autoPlaying,
        gateAllowed: cardVideoAutoplayPermitted(state),
        fallback: !!state.fallback,
        fallbackKind: state.fallbackKind || "",
        fallbackReason: state.fallbackReason || "",
        hlsAttempts: state.hlsAttempts || 0,
        hlsMaxAttempts: state.hlsMaxAttempts || 0,
        hlsFallbacksSession: cardVideoHlsFallbacks,
        hlsCooldownMs: Math.max(0, Math.round(cardVideoHlsCooldownUntil - performance.now())),
        retries: state.retryCount
      });
    });
    return out;
  }


  var cardWatched = new WeakSet();

  /* Reddit hydrates a post's type/permalink in place (a crosspost or a video
   * arrives first as a generic card). Watching those attributes on each post
   * turns that into one debounced sweep instead of an attribute observer on the
   * whole document. */
  function cardWatchPost(post) {
    if (cardWatched.has(post)) {
      return;
    }
    cardWatched.add(post);
    try {
      var observer = new MutationObserver(function () {
        scheduleCardSweep("post-attr", 90);
      });
      observer.observe(post, {
        attributes: true,
        attributeFilter: ["post-type", "is-link-post", "permalink", "hidden", "blurred"]
      });
    } catch (error) {
      /* older engines: the click/boot sweeps still cover it */
    }
  }

  /* Remove every card under a post that is no longer a card surface, including
   * a card left behind when Reddit replaced the media container. */
  function cardCleanupPost(post) {
    var removed = false;
    try {
      var cards = post.querySelectorAll(".butter-card");
      for (var i = 0; i < cards.length; i++) {
        cardVideoTeardown(cards[i]);
        cards[i].remove();
        removed = true;
      }
      var marked = post.querySelectorAll("[data-butter-card]");
      for (var m = 0; m < marked.length; m++) {
        marked[m].removeAttribute(CARD_HIDE_ATTR);
      }
      /* v0.3c: give a crosspost's embedded medium Reddit's presentation back. */
      cardCrosspostShowMedia(post);
    } catch (error) {
      return removed;
    }
    if (removed) {
      cardStats.removed++;
      cardLog("cleanup postId=" + galleryPostId(post));
    }
    return removed;
  }

  function cardRemove(slot) {
    if (!slot) {
      return;
    }
    var existing = null;
    try {
      existing = slot.querySelector(":scope > .butter-card");
    } catch (error) {
      existing = null;
    }
    if (existing) {
      cardVideoTeardown(existing);
      try {
        existing.remove();
      } catch (error) { /* already gone */ }
      cardStats.removed++;
    }
    if (slot.hasAttribute(CARD_HIDE_ATTR)) {
      slot.removeAttribute(CARD_HIDE_ATTR);
    }
  }

  function cardPostIsGesturing(post) {
    if (!post) {
      return false;
    }
    try {
      return !!post.querySelector('.butter-card[data-butter-gesture="1"]');
    } catch (error) {
      return false;
    }
  }

  function cardRemoveStale(post, mount) {
    var cards = null;
    try {
      cards = post.querySelectorAll(".butter-card");
    } catch (error) {
      return;
    }
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      if (mount && mount.contains(card)) {
        continue;
      }
      cardVideoTeardown(card);
      try {
        card.remove();
      } catch (error) { /* already gone */ }
    }
  }

  function cardRender(post, surface) {
    if (!surface) {
      return false;
    }
    var descriptor = cardSurfaceDescriptor(post, surface);
    var mount = surface.mount;
    var existing = null;
    try {
      existing = mount.querySelector(":scope > .butter-card");
    } catch (error) {
      existing = null;
    }
    if (!descriptor) {
      if (existing) {
        cardCleanupPost(post);
        cardSkip("no-descriptor", post);
      } else if (!surface.crosspost && surface.slot.hasAttribute(CARD_HIDE_ATTR)) {
        cardRemove(surface.slot);
      }
      return false;
    }
    /* v0.3c: a post that turns into a crosspost (or stops being one) during
     * hydration changes the element that owns the card. Drop any card left at
     * the old surface and put Reddit's presentation back before rebuilding. */
    if (surface.crosspost) {
      surface.slot.removeAttribute(CARD_HIDE_ATTR);
    } else {
      cardCrosspostShowMedia(post);
    }
    cardRemoveStale(post, mount);
    var key = cardKey(descriptor);
    if (existing && existing.getAttribute("data-butter-card-key") === key) {
      if (surface.crosspost) {
        cardCrosspostHideMedia(post, surface);
      } else {
        surface.slot.setAttribute(CARD_HIDE_ATTR, descriptor.kind);
      }
      return false;
    }
    var previousIndex = 0;
    if (existing && descriptor.kind === "gallery") {
      previousIndex = cardGalleryIndex(existing);
    }
    if (existing) {
      cardVideoTeardown(existing);
      try {
        existing.remove();
      } catch (error) { /* already gone */ }
    }
    var card = cardBuild(descriptor, previousIndex);
    card.setAttribute("data-butter-card-key", key);
    if (surface.crosspost) {
      card.setAttribute("data-butter-card-crosspost", "1");
      cardCrosspostHideMedia(post, surface);
    } else {
      surface.slot.setAttribute(CARD_HIDE_ATTR, descriptor.kind);
    }
    try {
      mount.appendChild(card);
    } catch (error) {
      if (surface.crosspost) {
        cardCrosspostShowMedia(post);
      } else {
        surface.slot.removeAttribute(CARD_HIDE_ATTR);
      }
      return false;
    }
    if (descriptor.kind === "gallery") {
      cardGalleryInit(card);
    } else if (descriptor.kind === "video") {
      cardVideoInit(card);
    }
    window.setTimeout(function () {
      cardBackdropSync(card);
    }, 0);
    cardStats.rendered++;
    cardStats.byKind[descriptor.kind]++;
    cardLastSkip["delete"](post);
    cardLog(
      "render kind=" + descriptor.kind +
        " postId=" + galleryPostId(post) +
        " ratio=" + Math.round(descriptor.ratio * 1000) / 1000 +
        (surface.crosspost ? " crosspost=1" : "") +
        (descriptor.count ? " count=" + descriptor.count : "") +
        (descriptor.duration ? " duration=" + Math.round(descriptor.duration) : "")
    );
    return true;
  }

  function cardPostsIn(root) {
    var posts = [];
    if (!root || root.nodeType !== 1) {
      return posts;
    }
    var seen = new Set();
    function add(post) {
      if (post && !seen.has(post)) {
        seen.add(post);
        posts.push(post);
      }
    }
    try {
      if (root.tagName.toLowerCase() === "shreddit-post") {
        add(root);
      }
      if (root.closest) {
        add(root.closest("shreddit-post"));
      }
      if (root.querySelectorAll) {
        var found = root.querySelectorAll("shreddit-post");
        for (var i = 0; i < found.length; i++) {
          add(found[i]);
        }
      }
    } catch (error) {
      return posts;
    }
    return posts;
  }

  /* Cheap pre-check before a per-root sweep: only subtrees that hold (or are)
   * a post or a media slot can render a card. */
  function cardRootInteresting(root) {
    if (!root || root.nodeType !== 1) {
      return false;
    }
    try {
      if (root.tagName.toLowerCase() === "shreddit-post") {
        return true;
      }
      if (root.closest && root.closest("shreddit-post")) {
        return true;
      }
      return !!root.querySelector('[slot="post-media-container"], shreddit-post');
    } catch (error) {
      return false;
    }
  }

  function sweepCards(root) {
    var scope = root && root.nodeType === 1 ? root : document.documentElement;
    if (!scope) {
      return 0;
    }
    var posts = cardPostsIn(scope);
    var rendered = 0;
    for (var i = 0; i < posts.length; i++) {
      var post = posts[i];
      if (!cardPostInScope(post)) {
        continue;
      }
      cardWatchPost(post);
      cardWatchPostBlur(post);
      if (cardPostIsGesturing(post)) {
        /* v0.3d: a render here would remove the media the finger is dragging.
         * Retry after the pointer sequence ends. */
        scheduleCardSweep("gesture-active", 220);
        continue;
      }
      if (redditBlurredPost(post)) {
        cardCleanupPost(post);
        continue;
      }
      var surface = cardSurfaceFor(post);
      if (!surface) {
        cardCleanupPost(post);
        continue;
      }
      if (cardRender(post, surface)) {
        rendered++;
      }
    }
    return rendered;
  }

  function scheduleCardSweep(reason, delayMs) {
    cardSweepReasons[reason] = true;
    if (cardSweepTimer) {
      return;
    }
    cardSweepTimer = window.setTimeout(function () {
      cardSweepTimer = 0;
      var reasons = Object.keys(cardSweepReasons).join(",");
      cardSweepReasons = Object.create(null);
      if (state.debug) {
        log("card sweep reason=" + reasons);
      }
      sweepCards(document.documentElement);
    }, typeof delayMs === "number" ? delayMs : 120);
  }

  /* Our card sits inside the media slot, so the post-link and Reddit control
   * plumbing is untouched. A tap on the card must open Butter's viewer/player
   * before Reddit's own lightbox or the feed's post-link overlay sees it. */
  function cardOwner(target) {
    if (!target || target.nodeType !== 1 || !target.closest) {
      return null;
    }
    try {
      return target.closest(".butter-card");
    } catch (error) {
      return null;
    }
  }

  function activateCard(event, target) {
    var card = cardOwner(target);
    if (!card) {
      return false;
    }
    var post = galleryPostFor(card);
    if (!post) {
      return false;
    }
    var blurred = redditBlurredPost(post);
    if (blurred) {
      /* Reddit's own reveal keeps the tap; t5's routing fix builds on this. */
      log("card.skip reason=reddit-blur postId=" + galleryPostId(post) + " " + blurred);
      return false;
    }
    var kind = card.getAttribute("data-butter-card-kind") || "";
    if (kind === "gallery") {
      return openCardGallery(event, card, post);
    }
    if (kind === "video") {
      var videoState = cardVideoStateFor(card);
      if (!videoState) {
        return false;
      }
      var handled = cardVideoTap(videoState, event);
      if (handled) {
        log("card.activate kind=video postId=" + galleryPostId(post) + " via=inline");
      }
      return handled;
    }
    var image = null;
    try {
      image = card.querySelector(".butter-card-img");
    } catch (error) {
      image = null;
    }
    if (!image) {
      return false;
    }
    log("card.activate kind=" + kind + " postId=" + galleryPostId(post));
    return openGalleryFromPost(event, post, image, "card");
  }

  function cardGallerySuppressClick(target) {
    var card = cardOwner(target);
    if (!card) {
      return false;
    }
    var state = cardGalleryStateFor(card);
    if (!state) {
      return false;
    }
    return performance.now() < state.suppressUntil;
  }

  function onCardClick(event) {
    if (cardGallerySuppressClick(event.target)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (activateCard(event, event.target)) {
      /* The player payload path stops plain propagation only; the document has
       * other capture click handlers, so own the event completely. */
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }

  function onCardKey(event) {
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") {
      return;
    }
    if (cardGallerySuppressClick(event.target)) {
      return;
    }
    if (activateCard(event, event.target)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }

  function startCardRenderer() {
    CARD_VIDEO_TIMEOUTS = cardVideoReadTimeouts();
    log(
      "video.card config loadTimeout=" + CARD_VIDEO_TIMEOUTS.load +
        " fallbackTimeout=" + CARD_VIDEO_TIMEOUTS.fallback
    );
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        cardVideoPauseAll("page-hidden");
      } else {
        cardVideoSchedulePump();
      }
    }, { passive: true });
    /* IntersectionObserver only fires when a threshold is crossed. Scrolling
     * between two cards that both stay inside the rootMargin can otherwise
     * leave the old autoplaying card running next to the new most-visible one.
     * A throttled pump on scroll keeps exactly one muted autoplay. */
    var cardVideoOnScroll = function () {
      cardVideoSchedulePump();
    };
    document.addEventListener("scroll", cardVideoOnScroll, { passive: true, capture: true });
    window.addEventListener("resize", cardVideoOnScroll, { passive: true });
    document.addEventListener("click", onCardClick, true);
    document.addEventListener("keydown", onCardKey, true);
    /* Reddit reveals NSFW media and re-renders posts through attribute/class
     * changes the childList observer cannot see; a click means something
     * changed, so sweep shortly after it. */
    document.addEventListener(
      "click",
      function (event) {
        var target = event.target;
        var reveal = null;
        try {
          reveal = target && target.nodeType === 1 && target.closest
            ? target.closest("shreddit-blurred-container, [blurred]")
            : null;
        } catch (error) {
          reveal = null;
        }
        if (reveal) {
          /* Reddit's reveal flip is an attribute/shadow change; render the card
           * immediately so the next tap already hits it. */
          scheduleCardSweep("reveal", 0);
          scheduleCardSweep("reveal-late", 80);
          scheduleCardSweep("reveal-settled", 400);
        }
        scheduleCardSweep("click", 400);
        scheduleCardSweep("click-late", 1500);
      },
      true
    );
    whenDocumentElement(function () {
      scheduleCardSweep("boot", 0);
      scheduleCardSweep("boot-late", 1500);
    });
    window.addEventListener("load", function () {
      scheduleCardSweep("load", 0);
    });
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) {
        scheduleCardSweep("visible", 200);
        cardGallerySyncAll();
      }
    });
    var cardResizeTimer = 0;
    window.addEventListener("resize", function () {
      cardGallerySyncAll();
      window.clearTimeout(cardResizeTimer);
      cardResizeTimer = window.setTimeout(function () {
        cardResizeTimer = 0;
        cardBackdropSyncAll();
      }, 160);
    }, { passive: true });
    /* v0.3c: the card's own layout can change without a scroll event (a gallery
     * commit, the 80 % backdrop, an image ratio correction). Re-evaluate the
     * one muted autoplay candidate on a slow timer so a layout shift cannot
     * leave the wrong card playing or a visible card stuck unloaded. */
    window.setInterval(function () {
      if (!document.hidden && cardVideoLive.size) {
        cardVideoSchedulePump();
      }
    }, 1200);
  }

  /* --- in-place gallery sweeping (v0.2o) ----------------------------------- */

  /* Reddit's inline gallery is a <gallery-carousel> host whose light DOM is a
   * translated track (ul > li[slot="page-N"], one slide per page); its shadow
   * root holds the prev/next buttons and the pagination dots. The component has
   * no working touch drag (measured: a synthetic pointer drag leaves the track
   * at translateX(0)), so the skin implements a pointer-driven sweep on the
   * same track: the finger drives translateX directly, release snaps to the
   * nearest page by distance (about 25 % of the width) or velocity, slow drags
   * and fast flings both page, and a tap below the movement threshold is left
   * to the v0.2n handler (which opens the fullscreen overlay at the visible
   * slide). A drag swallows the following click, so it can never open the
   * overlay. No inline controls are added; Reddit's own arrows/dots are
   * intercepted and drive the same sweep. The host keeps its CSS height, so the
   * media box never jumps. */

  /* v0.2.1c: the gallery component is a second owner of the track's transform.
   * Measured on the live post page: while the component's own page index was
   * stale (1), it wrote `translateX(-404px)` to the track 4 ms after our commit
   * to page 4 and once more 260 ms later, so the image flew back and then
   * stopped on the wrong page. The skin therefore arms a guard on the track it
   * is driving: an external transform write is undone inside the
   * MutationObserver callback (a microtask, before the frame is painted), so
   * the user never sees a second movement. The guard disarms after 2.5 s of no
   * interaction and when the page is hidden or Reddit's lightbox opens. */
  var SWEEP_GUARD_MS = 2500;
  var sweepGuards = [];
  var sweepGuardByHost = new WeakMap();

  var SWEEP_TAP_SLOP = 8;
  var SWEEP_DISTANCE_RATIO = 0.25;
  var SWEEP_VELOCITY = 0.35; /* px per ms */
  var SWEEP_ANIM_MS = 220;
  var sweepStates = new WeakMap();
  var sweepSuppress = null;
  var sweepActiveHost = null;

  /* --- sweep diagnostics (v0.2.1c) ---------------------------------------- */

  /* One trace per sweep gesture answers the "follows the finger, bounces back,
   * then advances 0.5 s later" report: it samples, frame by frame, the track's
   * transform and the committed slide's on-screen offset, so a movement caused
   * by anything else (a Reddit transform write, a scroll, a second animation)
   * shows up with its own timestamp. It also watches the track's style
   * attribute and the host's attributes for external writes and listens for
   * transition events.
   *
   * Off by default; `?butter_sweep=1` (remembered as localStorage
   * "butter.sweep") enables the trace and its summary line without the
   * discovery noise, `?butter_debug=1` enables it plus the verbose pointer and
   * frame lines. The summary is the matrix check:
   *   [butter] sweep.diag summary from=2 to=3 decision=distance ratio=0.42
   *     vel=0.61 frames=14 ext=0 late=0 bounce=0 eyeEnd=0 finalIndex=3 count=5
   * `late=0` and `bounce=0` mean one owner of the gesture and no delayed second
   * movement; `ext` counts writes that were not ours. */
  var SWEEP_DIAG_WINDOW_MS = 1200;
  var SWEEP_DIAG_SETTLE_MS = 600;
  var sweepTrace = null;
  var sweepExpected = { x: null, at: 0 };

  function sweepDiagOn() {
    return state.sweepDiag === true || state.debug === true;
  }

  function sweepNowMs() {
    if (window.performance && typeof window.performance.now === "function") {
      return Math.round(window.performance.now() * 10) / 10;
    }
    return Date.now();
  }

  function sweepDiagLog(message) {
    if (sweepDiagOn()) {
      log("sweep.diag " + message);
    }
  }

  function sweepDiagVerbose() {
    return state.debug === true;
  }

  function sweepRound(value, digits) {
    var factor = Math.pow(10, digits || 0);
    return Math.round(value * factor) / factor;
  }

  function sweepSlideOffset(host, slide) {
    if (!host || !slide) {
      return "?";
    }
    try {
      return sweepRound(slide.getBoundingClientRect().left - host.getBoundingClientRect().left, 1);
    } catch (error) {
      return "?";
    }
  }

  function sweepInlineTransform(track) {
    if (!track || !track.style) {
      return "?";
    }
    return track.style.transform || "none";
  }

  function sweepTranslateFromInline(inline) {
    var match = /translateX\((-?[\d.]+)px\)/.exec(inline || "");
    return match ? parseFloat(match[1]) : null;
  }

  /* Every transform write of ours is announced here first, so the watchdog can
   * tell our write from a Reddit-initiated one. */
  function sweepNoteWrite(x) {
    sweepExpected.x = x;
    sweepExpected.at = sweepNowMs();
  }

  function sweepTraceStopSampler(trace) {
    if (trace && trace.raf) {
      try {
        window.cancelAnimationFrame(trace.raf);
      } catch (error) {
        /* ignore */
      }
      trace.raf = 0;
    }
  }

  function sweepTraceDispose(trace) {
    if (!trace) {
      return;
    }
    sweepTraceStopSampler(trace);
    if (trace.observer) {
      try {
        trace.observer.disconnect();
      } catch (error) {
        /* ignore */
      }
      trace.observer = null;
    }
    if (trace.watchTimer) {
      window.clearTimeout(trace.watchTimer);
      trace.watchTimer = 0;
    }
  }

  function sweepTraceFinish(trace) {
    if (!trace || sweepTrace !== trace) {
      return;
    }
    trace.finished = true;
    var finalIndex = "?";
    try {
      finalIndex = sweepIndex(trace.host);
    } catch (error) {
      finalIndex = "?";
    }
    var finalX = sweepTranslate(trace.track);
    var drift = trace.writtenX === null ? "?" : sweepRound(finalX - trace.writtenX, 1);
    sweepDiagLog(
      "summary from=" + trace.from +
        " to=" + (trace.to === null ? "-" : trace.to) +
        " decision=" + trace.decision +
        " ratio=" + trace.ratio +
        " vel=" + trace.vel +
        " frames=" + trace.frames +
        " ext=" + trace.ext +
        " late=" + trace.late +
        " tail=" + trace.tail +
        " tailPx=" + trace.tailPx +
        " tailAt=" + trace.tailAt +
        " bounce=" + trace.bounce +
        " undo=" + trace.undo +
        " eyeEnd=" + (trace.lastEye === null ? "?" : trace.lastEye) +
        " drift=" + drift +
        " finalIndex=" + finalIndex +
        " count=" + trace.slides
    );
    sweepTrace = null;
    sweepTraceDispose(trace);
  }

  function sweepTraceFrame(trace) {
    trace.raf = 0;
    if (sweepTrace !== trace) {
      return;
    }
    var track = trace.track;
    var x = sweepTranslate(track);
    var inline = sweepInlineTransform(track);
    var targetSlide = trace.slideList ? trace.slideList[trace.to] : null;
    var eye = sweepSlideOffset(trace.host, targetSlide);
    var scroll = 0;
    try {
      scroll = trace.host.scrollLeft || 0;
    } catch (error) {
      scroll = 0;
    }
    var now = sweepNowMs();
    var moved = trace.lastX === null || Math.abs(x - trace.lastX) >= 0.75;
    var eyeMoved = typeof eye === "number" &&
      (trace.lastEye === null || Math.abs(eye - trace.lastEye) >= 0.75);
    var scrollMoved = Math.abs(scroll - trace.lastScroll) >= 0.75;
    var t = sweepRound(now - trace.at, 1);
    var afterWrite = trace.writeAt ? sweepRound(now - trace.writeAt, 1) : -1;
    if (moved || eyeMoved || scrollMoved) {
      trace.frames++;
      if (trace.writeAt && now > trace.ownedUntil) {
        trace.late++;
      }
      /* The acceptance metric: any movement after the settle delay is the
       * "bounce back, then advance half a second later" the report describes. */
      if (trace.settleAt && now > trace.settleAt) {
        trace.tail++;
        trace.tailAt = t;
        if (eyeMoved) {
          trace.tailPx = Math.max(trace.tailPx, sweepRound(Math.abs(eye - trace.lastEye), 1));
        }
      }
      if (typeof eye === "number") {
        var distance = Math.abs(eye);
        if (trace.bestEye === null || distance < trace.bestEye) {
          trace.bestEye = distance;
        } else if (distance > trace.bestEye + 2) {
          trace.bounce = Math.max(trace.bounce, sweepRound(distance - trace.bestEye, 1));
        }
      }
      if (sweepDiagVerbose()) {
        sweepDiagLog(
          "frame t=" + t + " afterWrite=" + afterWrite + " x=" + sweepRound(x, 1) +
            " eye=" + eye + " scroll=" + scroll + " late=" + (trace.writeAt && now > trace.ownedUntil ? 1 : 0) +
            " inline=" + inline
        );
      }
    }
    if (sweepDiagVerbose()) {
      sweepDiagLog(
        "sample t=" + t + " afterWrite=" + afterWrite + " x=" + sweepRound(x, 1) +
          " eye=" + eye + " scroll=" + scroll
      );
    }
    trace.lastX = x;
    if (typeof eye === "number") {
      trace.lastEye = eye;
    }
    trace.lastScroll = scroll;
    if (sweepNowMs() - trace.at < SWEEP_DIAG_WINDOW_MS) {
      trace.raf = window.requestAnimationFrame(function () {
        sweepTraceFrame(trace);
      });
    } else {
      sweepTraceFinish(trace);
    }
  }

  function sweepTraceBegin(host) {
    if (!sweepDiagOn() || !host) {
      return null;
    }
    if (sweepTrace) {
      sweepTraceFinish(sweepTrace);
    }
    var track = sweepTrack(host);
    var slides = sweepSlides(host);
    var trace = {
      host: host,
      track: track,
      slideList: slides,
      slides: slides.length,
      from: sweepIndex(host),
      to: null,
      decision: "-",
      ratio: 0,
      vel: 0,
      at: sweepNowMs(),
      writeAt: 0,
      ownedUntil: 0,
      settleAt: 0,
      writtenX: null,
      frames: 0,
      ext: 0,
      late: 0,
      tail: 0,
      tailPx: 0,
      tailAt: 0,
      bounce: 0,
      undo: 0,
      bestEye: null,
      lastX: sweepTranslate(track),
      lastEye: null,
      lastScroll: 0,
      raf: 0,
      observer: null,
      watchTimer: 0,
      finished: false
    };
    sweepTrace = trace;
    sweepDiagLog(
      "down from=" + trace.from + " count=" + trace.slides +
        " x=" + sweepRound(trace.lastX, 1) +
        " width=" + sweepRound(sweepSlideWidth(host), 1) +
        " pitch=" + sweepRound(sweepPagePitch(host), 1) +
        " inline=" + sweepInlineTransform(track)
    );
    if (track && typeof MutationObserver === "function") {
      try {
        trace.observer = new MutationObserver(function (records) {
          if (trace.observer === null) {
            return;
          }
          for (var i = 0; i < records.length; i++) {
            var record = records[i];
            var source = record.target === track ? "track" :
              record.target === host ? "host" : "other";
            var ours = 0;
            if (source === "track" && record.attributeName === "style") {
              var value = sweepTranslateFromInline(sweepInlineTransform(track));
              ours = value !== null && sweepExpected.x !== null &&
                Math.abs(value - sweepExpected.x) < 0.75 ? 1 : 0;
            }
            if (!ours) {
              trace.ext++;
            }
            sweepDiagLog(
              "ext src=" + source + " attr=" + (record.attributeName || "?") +
                " inline=" + sweepInlineTransform(track) +
                " hostClass=" + ((host.className || "") + "").slice(0, 60) +
                " ours=" + ours +
                " after=" + (trace.writeAt ? sweepRound(sweepNowMs() - trace.writeAt, 1) : -1) +
                " active=" + (sweepTrace === trace ? 1 : 0) +
                " t=" + sweepRound(sweepNowMs() - trace.at, 1)
            );
          }
        });
        trace.observer.observe(track, { attributes: true, attributeFilter: ["style"] });
        trace.observer.observe(host, { attributes: true, attributeFilter: ["style", "class"] });
      } catch (error) {
        trace.observer = null;
      }
      try {
        if (!track.__butterSweepAnimBound) {
          track.__butterSweepAnimBound = true;
          ["transitionrun", "transitionstart", "transitionend", "transitioncancel"]
            .forEach(function (type) {
              track.addEventListener(type, function (event) {
                var active = sweepTrace;
                if (!active || active.track !== track) {
                  return;
                }
                sweepDiagLog(
                  "anim type=" + event.type + " property=" + (event.propertyName || "?") +
                    " after=" + (active.writeAt ? sweepRound(sweepNowMs() - active.writeAt, 1) : -1) +
                    " t=" + sweepRound(sweepNowMs() - active.at, 1)
                );
              });
            });
        }
      } catch (error) {
        /* ignore */
      }
    }
    trace.raf = window.requestAnimationFrame(function () {
      sweepTraceFrame(trace);
    });
    return trace;
  }

  function sweepTraceDescribeMove(step) {
    if (!sweepTrace) {
      return;
    }
    sweepTrace.writtenX = step.x;
    sweepNoteWrite(step.x);
    if (!sweepDiagVerbose()) {
      return;
    }
    sweepDiagLog(
      "move dx=" + sweepRound(step.dx, 1) + " dy=" + sweepRound(step.dy, 1) +
        " x=" + sweepRound(step.x, 1)
    );
  }

  function sweepTraceDescribeUp(step) {
    var trace = sweepTrace;
    if (!trace) {
      return;
    }
    trace.ratio = step.ratio;
    trace.vel = step.velocity;
    trace.to = step.target;
    trace.decision = step.decision;
    if (sweepDiagVerbose()) {
      sweepDiagLog(
        "up dx=" + sweepRound(step.dx, 1) + " dy=" + sweepRound(step.dy, 1) +
          " ratio=" + step.ratio + " vel=" + step.velocity +
          " totalMs=" + step.totalMs + " decision=" + step.decision +
          " target=" + step.target
      );
    }
  }

  function sweepTraceDescribeWrite(target, width) {
    var trace = sweepTrace;
    var x = -target * width;
    sweepNoteWrite(x);
    if (!trace) {
      return;
    }
    trace.writtenX = x;
    trace.writeAt = sweepNowMs();
    trace.ownedUntil = trace.writeAt + 320;
    trace.settleAt = trace.writeAt + SWEEP_DIAG_SETTLE_MS;
    trace.to = target;
    trace.bestEye = null;
    trace.tail = 0;
    trace.tailPx = 0;
    trace.tailAt = 0;
    trace.late = 0;
    if (sweepDiagVerbose()) {
      sweepDiagLog(
        "write to=" + target + " x=" + sweepRound(x, 1) +
          " width=" + sweepRound(width, 1) +
          " t=" + sweepRound(sweepNowMs() - trace.at, 1)
      );
    }
  }

  /* --- end sweep diagnostics ---------------------------------------------- */

  function sweepHostFromTarget(target) {
    try {
      return target.closest("gallery-carousel");
    } catch (error) {
      return null;
    }
  }

  function sweepTrack(host) {
    try {
      return host.querySelector(":scope > ul");
    } catch (error) {
      return null;
    }
  }

  function sweepSlides(host) {
    var slides = [];
    try {
      slides = host.querySelectorAll(':scope > ul > li[slot^="page-"]');
    } catch (error) {
      slides = [];
    }
    return slides;
  }

  function sweepSlideWidth(host) {
    var slides = sweepSlides(host);
    var width = slides.length ? slides[0].getBoundingClientRect().width : 0;
    if (width > 0) {
      return width;
    }
    return host.getBoundingClientRect().width;
  }

  /* The page step is the distance between two slide origins, not the slide's
   * own width: the live gallery lays its slides out 8 px apart, so a 364 px
   * slide sits 372 px from the next one. Using the slide width alone leaves the
   * committed page 8 px short per page (24-32 px on the third and fourth
   * slide), and a component that re-aligns to its own step then moves the track
   * again - the bounce-then-advance report. offsetLeft is layout, so transforms
   * cannot skew the measurement. */
  function sweepPagePitch(host) {
    var slides = sweepSlides(host);
    if (slides.length > 1) {
      try {
        /* Both boxes carry the same track transform, so the difference is the
         * laid-out page step: gap, margins and per-slide offsets included. */
        var pitch = slides[1].getBoundingClientRect().left -
          slides[0].getBoundingClientRect().left;
        if (isFinite(pitch) && pitch > 0) {
          return pitch;
        }
      } catch (error) {
        /* fall through */
      }
    }
    return sweepSlideWidth(host);
  }

  function sweepTranslate(track) {
    if (!track) {
      return 0;
    }
    var inline = track.style.transform || "";
    var match = /translateX\((-?[\d.]+)px\)/.exec(inline);
    if (match) {
      return parseFloat(match[1]);
    }
    try {
      var matrix = window.getComputedStyle(track).transform;
      var parts = /matrix\(([^)]+)\)/.exec(matrix);
      if (parts) {
        var values = parts[1].split(",");
        var value = parseFloat(values[4]);
        return isNaN(value) ? 0 : value;
      }
    } catch (error) {
      return 0;
    }
    return 0;
  }

  function sweepIndex(host) {
    var slides = sweepSlides(host);
    var width = sweepSlideWidth(host);
    if (!slides.length || width <= 0) {
      return 0;
    }
    var index = Math.round(-sweepTranslate(sweepTrack(host)) / sweepPagePitch(host));
    return Math.max(0, Math.min(slides.length - 1, index));
  }

  function sweepRevealSlides(host) {
    var slides = sweepSlides(host);
    for (var i = 0; i < slides.length; i++) {
      slides[i].style.visibility = "visible";
    }
  }

  /* Debug aid for the drag matrix: list the galleries on the page with their
   * slide count, page pitch and slide width, once per host. */
  function sweepDiagLogGalleries(root) {
    if (!sweepDiagOn() || !root || !root.querySelectorAll) {
      return;
    }
    var hosts = [];
    try {
      if (root.tagName === "GALLERY-CAROUSEL") {
        hosts.push(root);
      }
      hosts = hosts.concat(
        Array.prototype.slice.call(root.querySelectorAll("gallery-carousel"))
      );
    } catch (error) {
      return;
    }
    for (var i = 0; i < hosts.length; i++) {
      var host = hosts[i];
      if (!host || host.__butterSweepDiagLogged) {
        continue;
      }
      host.__butterSweepDiagLogged = true;
      var slides = sweepSlides(host);
      var rectPitch = "?";
      var offPitch = "?";
      var gap = "?";
      try {
        if (slides.length > 1) {
          rectPitch = sweepRound(
            slides[1].getBoundingClientRect().left - slides[0].getBoundingClientRect().left, 1
          );
          offPitch = slides[1].offsetLeft - slides[0].offsetLeft;
        }
        var ul = sweepTrack(host);
        var ulStyle = ul ? window.getComputedStyle(ul) : null;
        if (ulStyle) {
          gap = (ulStyle.columnGap || ulStyle.gap || "none") + "/" +
            (ulStyle.paddingLeft || "0") + "/" + (ulStyle.marginLeft || "0");
        }
      } catch (error) {
        /* leave the diagnostic values unknown */
      }
      var box = "?";
      var dpr = 1;
      var vh = 0;
      try {
        var hostBox = host.getBoundingClientRect();
        box = "left=" + sweepRound(hostBox.left, 1) +
          " top=" + sweepRound(hostBox.top, 1) +
          " right=" + sweepRound(hostBox.right, 1) +
          " bottom=" + sweepRound(hostBox.bottom, 1) +
          " w=" + sweepRound(hostBox.width, 1) +
          " h=" + sweepRound(hostBox.height, 1);
        dpr = window.devicePixelRatio || 1;
        vh = window.innerHeight;
      } catch (error) {
        /* leave unknown */
      }
      sweepDiagLog(
        "gallery count=" + slides.length +
          " pitch=" + sweepRound(sweepPagePitch(host), 1) +
          " rectPitch=" + rectPitch +
          " offPitch=" + offPitch +
          " width=" + sweepRound(sweepSlideWidth(host), 1) +
          " ulGapPadMargin=" + gap +
          " box=" + box +
          " dpr=" + dpr +
          " vh=" + vh +
          " postId=" + (galleryPostId(galleryPostFor(host)) || "-")
      );
    }
  }

  function sweepGuardDisarm(guard) {
    if (!guard) {
      return;
    }
    if (guard.timer) {
      window.clearTimeout(guard.timer);
      guard.timer = 0;
    }
    if (guard.observer) {
      try {
        guard.observer.disconnect();
      } catch (error) {
        /* ignore */
      }
      guard.observer = null;
    }
    var index = sweepGuards.indexOf(guard);
    if (index >= 0) {
      sweepGuards.splice(index, 1);
    }
    if (guard.host && sweepGuardByHost.get(guard.host) === guard) {
      sweepGuardByHost.delete(guard.host);
    }
  }

  function sweepGuardDisarmAll(reason) {
    var copy = sweepGuards.slice();
    for (var i = 0; i < copy.length; i++) {
      sweepDiagLog(
        "guard disarm reason=" + reason + " undoes=" + copy[i].undoes
      );
      sweepGuardDisarm(copy[i]);
    }
  }

  /* Arm (or re-arm) the guard for the gallery the skin is driving and record
   * the transform that must survive. Any other value written to the track is
   * restored in the same microtask. */
  function sweepGuardExpect(host, expectedX) {
    if (!host || typeof expectedX !== "number" || !isFinite(expectedX)) {
      return null;
    }
    var guard = sweepGuardByHost.get(host);
    var currentTrack = sweepTrack(host);
    if (guard && (!currentTrack || guard.track !== currentTrack)) {
      /* Reddit swapped the gallery's track element; the old observer is stale. */
      sweepGuardDisarm(guard);
      guard = null;
    }
    if (!guard) {
      var track = currentTrack;
      if (!track || typeof MutationObserver !== "function") {
        return null;
      }
      guard = {
        host: host,
        track: track,
        expected: expectedX,
        snapAt: 0,
        undoes: 0,
        timer: 0,
        observer: null
      };
      try {
        guard.observer = new MutationObserver(function (records) {
          if (!guard.observer) {
            return;
          }
          if (!host.isConnected) {
            sweepGuardDisarm(guard);
            return;
          }
          for (var i = 0; i < records.length; i++) {
            if (records[i].attributeName !== "style") {
              continue;
            }
            var value = sweepTranslateFromInline(sweepInlineTransform(track));
            if (value === null || Math.abs(value - guard.expected) < 0.75) {
              continue;
            }
            try {
              /* During our own commit animation the duration stays, so the
               * correction continues the animation instead of jumping; later
               * writes are corrected instantly. */
              if (!guard.snapAt || Date.now() - guard.snapAt > SWEEP_ANIM_MS + 60) {
                track.style.transitionDuration = "0ms";
              }
              track.style.transform = "translateX(" + guard.expected + "px)";
            } catch (error) {
              sweepGuardDisarm(guard);
              return;
            }
            guard.undoes++;
            if (sweepTrace) {
              sweepTrace.undo++;
            }
            sweepDiagLog(
              "guard undo expected=" + sweepRound(guard.expected, 1) +
                " saw=" + sweepRound(value, 1) +
                " undoes=" + guard.undoes
            );
          }
        });
        guard.observer.observe(track, { attributes: true, attributeFilter: ["style"] });
      } catch (error) {
        return null;
      }
      sweepGuards.push(guard);
      sweepGuardByHost.set(host, guard);
    }
    guard.expected = expectedX;
    if (guard.timer) {
      window.clearTimeout(guard.timer);
    }
    guard.timer = window.setTimeout(function () {
      guard.timer = 0;
      sweepDiagLog("guard idle undoes=" + guard.undoes);
      sweepGuardDisarm(guard);
    }, SWEEP_GUARD_MS);
    return guard;
  }

  function sweepCancelSettle(track) {
    if (!track || !track.__butterSweepSettleTimer) {
      return;
    }
    window.clearTimeout(track.__butterSweepSettleTimer);
    track.__butterSweepSettleTimer = 0;
  }

  function sweepSnap(host, target, from) {
    var track = sweepTrack(host);
    var slides = sweepSlides(host);
    if (!track || !slides.length) {
      return;
    }
    var width = sweepPagePitch(host);
    target = Math.max(0, Math.min(slides.length - 1, target));
    sweepRevealSlides(host);
    sweepTraceDescribeWrite(target, width);
    /* One commit per gesture: a pending settle from the previous snap is
     * dropped, so it can never re-apply an old transform in the middle of this
     * one (v0.2.1c: a quick second sweep used to be yanked back by the old
     * timer and then commit again half a second later). */
    sweepCancelSettle(track);
    var guard = sweepGuardExpect(host, -target * width);
    if (guard) {
      guard.snapAt = Date.now();
    }
    try {
      track.style.transitionDuration = SWEEP_ANIM_MS + "ms";
      track.style.transitionTimingFunction = "cubic-bezier(0.2, 0.8, 0.2, 1)";
      track.style.transform = "translateX(" + (-target * width) + "px)";
    } catch (error) {
      return;
    }
    /* Only the duration is reset after the animation; the transform is never
     * re-applied, because that was the second movement this task removes. */
    track.__butterSweepSettleTimer = window.setTimeout(function () {
      track.__butterSweepSettleTimer = 0;
      try {
        track.style.transitionDuration = "0ms";
      } catch (error) {
        /* element may be gone */
      }
    }, SWEEP_ANIM_MS + 40);
    if (from !== target) {
      log(
        "gallery.sweep page=" + from + "->" + target + " count=" + slides.length +
          " postId=" + (galleryPostId(galleryPostFor(host)) || "-")
      );
    }
  }

  function onSweepPointerDown(event) {
    if (/lightbox/i.test(window.location.hash || "")) {
      return;
    }
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    var host = sweepHostFromTarget(event.target);
    if (!host) {
      return;
    }
    var slides = sweepSlides(host);
    if (slides.length < 2) {
      return;
    }
    var state = {
      host: host,
      pointerId: event.pointerId,
      slides: slides.length,
      index: sweepIndex(host),
      startX: event.clientX || 0,
      startY: event.clientY || 0,
      startTime: Date.now(),
      lastX: event.clientX || 0,
      lastTime: Date.now(),
      prevX: event.clientX || 0,
      prevTime: Date.now(),
      velocity: 0,
      dx: 0,
      dy: 0,
      dragging: false,
      track: sweepTrack(host),
      width: sweepPagePitch(host)
    };
    sweepStates.set(host, state);
    sweepActiveHost = host;
    sweepGuardExpect(host, sweepTranslate(state.track));
    sweepTraceBegin(host);
    try {
      host.setPointerCapture(event.pointerId);
    } catch (error) {
      /* synthetic or inactive pointer; document listeners still see moves */
    }
  }

  function onSweepPointerMove(event) {
    var host = sweepHostFromTarget(event.target) || null;
    if (!host && sweepActiveHost) {
      host = sweepActiveHost;
    }
    var state = host ? sweepStates.get(host) : null;
    if (!state) {
      return;
    }
    if (state.pointerId !== event.pointerId) {
      return;
    }
    var dx = (event.clientX || 0) - state.startX;
    var dy = (event.clientY || 0) - state.startY;
    state.dx = dx;
    state.dy = dy;
    if (!state.dragging) {
      if (Math.abs(dx) < SWEEP_TAP_SLOP || Math.abs(dx) <= Math.abs(dy)) {
        return;
      }
      state.dragging = true;
      sweepCancelSettle(state.track);
      if (state.track) {
        try {
          state.track.style.transitionDuration = "0ms";
        } catch (error) {
          /* ignore */
        }
      }
      sweepRevealSlides(host);
      log(
        "gallery.sweep start index=" + state.index + " count=" + state.slides +
          " postId=" + (galleryPostId(galleryPostFor(host)) || "-")
      );
    }
    event.preventDefault();
    event.stopPropagation();
    var offset = -state.index * state.width + dx;
    var atStart = state.index === 0 && dx > 0;
    var atEnd = state.index === state.slides - 1 && dx < 0;
    if (atStart || atEnd) {
      offset = -state.index * state.width + dx * 0.35;
    }
    if (state.track) {
      try {
        state.track.style.transform = "translateX(" + offset + "px)";
      } catch (error) {
        /* ignore */
      }
    }
    sweepGuardExpect(host, offset);
    var now = Date.now();
    var dt = now - state.lastTime;
    if (dt > 0) {
      state.velocity = ((event.clientX || 0) - state.lastX) / dt;
    }
    state.prevX = state.lastX;
    state.prevTime = state.lastTime;
    state.lastX = event.clientX || 0;
    state.lastTime = now;
    sweepTraceDescribeMove({ dx: dx, dy: dy, x: offset });
  }

  function onSweepPointerUp(event) {
    var host = sweepHostFromTarget(event.target) || sweepActiveHost;
    var state = host ? sweepStates.get(host) : null;
    sweepActiveHost = null;
    if (!host || !state) {
      return;
    }
    sweepStates.delete(host);
    try {
      host.releasePointerCapture(event.pointerId);
    } catch (error) {
      /* not captured */
    }
    if (!state.dragging) {
      if (sweepTrace) {
        sweepTraceDescribeUp({
          dx: state.dx,
          dy: state.dy,
          ratio: 0,
          velocity: 0,
          totalMs: Math.max(1, Date.now() - state.startTime),
          decision: "tap",
          target: state.index
        });
      }
      return;
    }
    var velocity = state.velocity;
    if (Math.abs(velocity) < SWEEP_VELOCITY) {
      /* A slow drag stores small frame velocities; use the overall drag speed
       * as the tie-break so a long slow drag and a quick short fling both page. */
      var total = Math.max(1, Date.now() - state.startTime);
      velocity = state.dx / total;
    }
    var distance = Math.abs(state.dx);
    var ratio = state.width > 0 ? sweepRound(distance / state.width, 3) : 0;
    var advance = 0;
    var decision = "back";
    if (distance > state.width * SWEEP_DISTANCE_RATIO) {
      advance = state.dx < 0 ? 1 : -1;
      decision = "distance";
    } else if (Math.abs(velocity) > SWEEP_VELOCITY) {
      advance = state.dx < 0 ? 1 : -1;
      decision = "velocity";
    }
    var target = state.index + advance;
    sweepTraceDescribeUp({
      dx: state.dx,
      dy: state.dy,
      ratio: ratio,
      velocity: sweepRound(velocity, 3),
      totalMs: Math.max(1, Date.now() - state.startTime),
      decision: decision,
      target: target
    });
    sweepSuppress = {
      host: host,
      until: Date.now() + 350,
      x: event.clientX || 0,
      y: event.clientY || 0
    };
    sweepSnap(host, target, state.index);
  }

  function onSweepPointerCancel(event) {
    var host = sweepHostFromTarget(event.target) || sweepActiveHost;
    var state = host ? sweepStates.get(host) : null;
    sweepActiveHost = null;
    if (host && state) {
      sweepStates.delete(host);
      if (state.dragging) {
        if (sweepTrace) {
          sweepTraceDescribeUp({
            dx: state.dx,
            dy: state.dy,
            ratio: 0,
            velocity: 0,
            totalMs: Math.max(1, Date.now() - state.startTime),
            decision: "cancel",
            target: state.index
          });
        }
        sweepSuppress = {
          host: host,
          until: Date.now() + 600,
          x: event.clientX || 0,
          y: event.clientY || 0
        };
        sweepSnap(host, state.index, state.index);
      }
    }
  }

  /* A click right after a drag must not reach the v0.2n media handler (which
   * would open the fullscreen overlay), and the drag's own click must not reach
   * Reddit's arrows/dots either: a click landing on a dot at the lift point is
   * still the drag's click, and letting it through advanced the page a second
   * time (v0.2.1c). A deliberate control tap - later, or away from the lift
   * point - is left to Reddit and to the sweep control handler below. */
  function onSweepClickCapture(event) {
    if (!sweepSuppress) {
      return;
    }
    if (Date.now() > sweepSuppress.until) {
      sweepSuppress = null;
      return;
    }
    var host = sweepHostFromTarget(event.target);
    if (!host || host !== sweepSuppress.host) {
      return;
    }
    var path = [];
    try {
      path = event.composedPath ? event.composedPath() : [];
    } catch (error) {
      path = [];
    }
    var onButton = false;
    for (var i = 0; i < path.length; i++) {
      var node = path[i];
      if (node && node.nodeType === 1 && node.tagName === "BUTTON") {
        onButton = true;
        break;
      }
    }
    if (onButton) {
      var dx = Math.abs((event.clientX || 0) - (sweepSuppress.x || 0));
      var dy = Math.abs((event.clientY || 0) - (sweepSuppress.y || 0));
      var nearLift = dx <= 40 && dy <= 40;
      if (!nearLift) {
        /* A real tap on a control: Reddit's arrows/dots keep working. */
        return;
      }
    }
    sweepSuppress = null;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  /* Reddit's own arrows and pagination dots drive the same sweep, so its
   * internal page state can never desync from the track. */
  function onSweepControlClick(event) {
    var path = [];
    try {
      path = event.composedPath ? event.composedPath() : [];
    } catch (error) {
      path = [];
    }
    var host = null;
    var control = null;
    for (var i = 0; i < path.length; i++) {
      var node = path[i];
      if (!node || node.nodeType !== 1) {
        continue;
      }
      if (node.tagName === "GALLERY-CAROUSEL") {
        host = node;
      }
      if (!control && node.tagName === "BUTTON") {
        control = node;
      }
    }
    if (!host || !control) {
      return;
    }
    try {
      if (!host.shadowRoot || !host.shadowRoot.contains(control)) {
        return;
      }
    } catch (error) {
      return;
    }
    var label = (control.getAttribute("aria-label") || "") + " " +
      (control.getAttribute("data-testid") || "");
    var target = null;
    var index = sweepIndex(host);
    if (/next/i.test(label)) {
      target = index + 1;
    } else if (/previous|prev/i.test(label)) {
      target = index - 1;
    } else {
      var page = /(?:page|item)\s*(\d+)/i.exec(label);
      if (page) {
        target = parseInt(page[1], 10) - 1;
      }
    }
    if (target === null) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!sweepTrace) {
      sweepTraceBegin(host);
    }
    if (sweepTrace) {
      sweepTraceDescribeUp({
        dx: 0,
        dy: 0,
        ratio: 0,
        velocity: 0,
        totalMs: 0,
        decision: "control",
        target: target
      });
    }
    sweepSnap(host, target, index);
  }

  function startGallerySweep() {
    document.addEventListener("pointerdown", onSweepPointerDown, true);
    document.addEventListener("pointermove", onSweepPointerMove, true);
    document.addEventListener("pointerup", onSweepPointerUp, true);
    document.addEventListener("pointercancel", onSweepPointerCancel, true);
    document.addEventListener("click", onSweepClickCapture, true);
    document.addEventListener("click", onSweepControlClick, true);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        sweepGuardDisarmAll("hidden");
      }
    });
    window.addEventListener("hashchange", function () {
      if (/lightbox/i.test(window.location.hash || "")) {
        sweepGuardDisarmAll("lightbox");
      }
    });
    /* External scrolling of the gallery or one of its ancestors would be a
     * second movement system; the trace reports it when one is active. */
    document.addEventListener(
      "scroll",
      function (event) {
        var trace = sweepTrace;
        if (!trace || !trace.host) {
          return;
        }
        var target = event.target;
        if (!target || target.nodeType !== 1) {
          return;
        }
        var inside = false;
        var own = false;
        try {
          own = target === trace.host || trace.host.contains(target);
          inside = own || target.contains(trace.host);
        } catch (error) {
          inside = false;
        }
        if (!inside) {
          return;
        }
        /* Only a scroll of the gallery (or of something inside it) is a
         * competing movement system; a page scroll is reported, not counted. */
        if (own) {
          trace.ext++;
        }
        sweepDiagLog(
          "ext src=scroll target=" + (target.tagName || "?") +
            " id=" + (target.id || "-") +
            " left=" + (target.scrollLeft || 0) +
            " top=" + (target.scrollTop || 0) +
            " own=" + (own ? 1 : 0) +
            " t=" + sweepRound(sweepNowMs() - trace.at, 1)
        );
      },
      true
    );
  }

  /* --- in-place inline video (v0.2p) --------------------------------------- */

  /* Post media videos (feed cards and the post page) play in place: a single
   * tap toggles play/pause on the same player, a double tap opens Butter's
   * fullscreen player with the explicit source. Reddit's own autoplay follows
   * its account preference (v0.2.1b): the skin never starts, never pauses and
   * never blocks it, but a play the user did not start is always muted, so an
   * autoplay cannot be audible whatever the sound setting says. Sound is
   * applied by the tap and only if the sound setting is on. The skin adds no
   * buttons; it shows only a 3 px progress line that fades out by itself. A
   * long press stays with the native download trigger. Comment GIFs keep the
   * v0.2c/v0.2d path (autoplay muted, tap = fullscreen player). */

  var INLINE_VIDEO_DOUBLE_MS = 400;
  var INLINE_VIDEO_PRESS_LIMIT = 450;
  var inlineVideoPress = { at: 0, x: 0, y: 0 };
  var inlineVideoStates = new WeakMap();

  function inlineVideoRootFor(target) {
    try {
      return target.closest("shreddit-player, shreddit-player-2, video");
    } catch (error) {
      return null;
    }
  }

  function inlineVideoIsPostMedia(root) {
    if (!root) {
      return false;
    }
    try {
      if (!root.closest('[slot="post-media-container"]')) {
        return false;
      }
      if (root.closest(COMMENT_ROOT_SELECTOR)) {
        return false;
      }
      /* v0.2.2b: the media slot shows our card; Reddit's player underneath is
       * hidden and must not drive the inline progress line or inline playback.
       * v0.3c: a crosspost's embedded player is hidden the same way. */
      if (root.closest("[data-butter-card]") || root.closest("[data-butter-card-original]")) {
        return false;
      }
    } catch (error) {
      return false;
    }
    return true;
  }

  function inlineVideoElement(root) {
    if (!root) {
      return null;
    }
    try {
      if (root.tagName === "VIDEO") {
        return root;
      }
      var shadow = root.shadowRoot;
      if (shadow) {
        var shadowVideo = shadow.querySelector("video");
        if (shadowVideo) {
          return shadowVideo;
        }
      }
      return root.querySelector("video");
    } catch (error) {
      return null;
    }
  }

  function inlineVideoPost(target) {
    return galleryPostFor(target);
  }

  function inlineVideoId(target) {
    var post = inlineVideoPost(target);
    return post ? galleryPostId(post) : "-";
  }

  function inlineVideoState(target) {
    var key = inlineVideoPost(target) || target;
    var state = inlineVideoStates.get(key);
    if (!state) {
      state = {
        timer: 0,
        lastTapAt: 0,
        bar: null,
        hideTimer: 0,
        video: null
      };
      inlineVideoStates.set(key, state);
    }
    return state;
  }

  /* Nearest positioned ancestor for the progress line; the media container is
   * made relative only when nothing else is (no layout effect on a positioned
   * element, and the bar is absolutely positioned). */
  /* The bar lives on the media container itself: its box is the media box the
   * user sees, so bottom:0 is the visible edge even when the player sits inside
   * wrappers with zero height. */
  function inlineVideoHost(player) {
    var container = null;
    try {
      container = player.closest('[slot="post-media-container"]');
    } catch (error) {
      container = null;
    }
    if (container) {
      try {
        if (window.getComputedStyle(container).position === "static") {
          container.style.position = "relative";
        }
      } catch (error) {
        /* leave it */
      }
      return container;
    }
    return player.parentElement;
  }

  function inlineVideoBar(player, state) {
    if (state.bar && state.bar.isConnected) {
      return state.bar;
    }
    var host = inlineVideoHost(player);
    if (!host) {
      return null;
    }
    var bar = document.createElement("div");
    bar.className = "butter-inline-progress";
    bar.setAttribute("data-butter-node", "1");
    var fill = document.createElement("div");
    fill.className = "butter-inline-progress-fill";
    bar.appendChild(fill);
    try {
      host.appendChild(bar);
    } catch (error) {
      return null;
    }
    state.bar = bar;
    log(
      "video.inline bar postId=" +
        (galleryPostId(galleryPostFor(player)) || "-")
    );
    return bar;
  }

  function inlineVideoDrawBar(state, video) {
    if (!state.bar) {
      return;
    }
    var fill = state.bar.querySelector(".butter-inline-progress-fill");
    if (!fill) {
      return;
    }
    var duration = video.duration;
    var ratio = duration > 0 ? Math.max(0, Math.min(1, video.currentTime / duration)) : 0;
    fill.style.width = (ratio * 100).toFixed(2) + "%";
  }

  function inlineVideoShowBar(state, video, player) {
    var bar = inlineVideoBar(player || video, state);
    if (!bar) {
      return;
    }
    inlineVideoDrawBar(state, video);
    bar.classList.add("butter-inline-progress-visible");
    if (state.hideTimer) {
      window.clearTimeout(state.hideTimer);
    }
    state.hideTimer = window.setTimeout(function () {
      state.hideTimer = 0;
      if (state.bar) {
        state.bar.classList.remove("butter-inline-progress-visible");
      }
    }, 3500);
  }

  /* The post media container a shadow <video> belongs to, or null for anything
   * that is not post media (comment GIFs own their own path, ads and Reddit's
   * lightbox are left alone). */
  function inlineVideoMediaContainer(video) {
    var host = null;
    try {
      host = video.getRootNode ? video.getRootNode().host : null;
    } catch (error) {
      host = null;
    }
    var container = null;
    try {
      container = host && host.closest
        ? host.closest('[slot="post-media-container"]')
        : video.closest
          ? video.closest('[slot="post-media-container"]')
          : null;
    } catch (error) {
      container = null;
    }
    if (!container) {
      return null;
    }
    try {
      if (container.closest(COMMENT_ROOT_SELECTOR)) {
        return null;
      }
    } catch (error) {
      return null;
    }
    return container;
  }

  /* A play the user started (single tap) or unmuted (a tap on an autoplay) owns
   * its own sound state. Everything else is Reddit's autoplay and stays muted. */
  function inlineVideoUserOwned(video) {
    return !!(video && (video.__butterInlineUserPlay || video.__butterInlinePlaying));
  }

  /* v0.2.1b: an autoplay is allowed (Reddit decides) but never audible. The
   * video keeps playing; only the sound is forced off, whatever the sound
   * setting says, because no tap has asked for sound yet. */
  function inlineVideoMuteAutoplay(video, container) {
    if (!video || inlineVideoUserOwned(video)) {
      return;
    }
    var forced = 0;
    try {
      if (!video.muted) {
        video.muted = true;
        forced = 1;
      }
      if (!video.hasAttribute("muted")) {
        video.setAttribute("muted", "");
      }
    } catch (error) {
      /* detached */
    }
    video.__butterAutoplayMuted = true;
    if (!video.__butterAutoplayLogged) {
      video.__butterAutoplayLogged = true;
      log(
        "video.inline autoplay postId=" +
          (galleryPostId(galleryPostFor(container || video)) || "-") +
          " muted=1 forced=" + forced +
          " sound=" + (inlineVideoSoundOn() ? "1" : "0")
      );
    }
  }

  /* Hooks one post media <video>. Reddit's own muted autoplay is allowed by the
   * v0.2m session policy and is no longer paused (v0.2.1b); this keeps the
   * autoplay inaudible, and mutes it again if Reddit's player tries to unmute
   * something the user did not unmute. Comment media is excluded (v0.2d owns
   * its autoplay). Nothing here starts or pauses playback. */
  function inlineVideoGuard(video) {
    if (!video) {
      return;
    }
    var container = inlineVideoMediaContainer(video);
    if (!container) {
      return;
    }
    if (!video.__butterInlineGuarded) {
      video.__butterInlineGuarded = true;
      try {
        video.addEventListener("play", function () {
          inlineVideoMuteAutoplay(video, container);
        });
        video.addEventListener("volumechange", function () {
          if (video.__butterAutoplayMuted && !inlineVideoUserOwned(video) && !video.muted) {
            try {
              video.muted = true;
            } catch (error) {
              /* detached */
            }
          }
        });
      } catch (error) {
        /* detached */
      }
    }
    if (!video.paused) {
      inlineVideoMuteAutoplay(video, container);
    }
  }

  function inlineVideoHook(state, video) {
    if (!video || video.__butterInlineHooked) {
      return;
    }
    video.__butterInlineHooked = true;
    inlineVideoGuard(video);
    try {
      video.addEventListener("timeupdate", function () {
        inlineVideoDrawBar(state, video);
      });
      video.addEventListener("ended", function () {
        video.__butterInlinePlaying = false;
        if (state.bar) {
          inlineVideoDrawBar(state, video);
        }
      });
      /* A pause the skin did not issue ends the user-owned playback: Reddit
       * pausing on scroll-off, the document being hidden or Reddit's own
       * controls. The next play is therefore Reddit's autoplay and is muted
       * again until the user taps. */
      video.addEventListener("pause", function () {
        video.__butterInlineUserPlay = false;
        video.__butterInlinePlaying = false;
      });
    } catch (error) {
      /* detached */
    }
  }

  function inlineVideoToggle(player, post, state) {
    var video = inlineVideoElement(player);
    if (!video) {
      return false;
    }
    state.video = video;
    inlineVideoHook(state, video);
    video.__butterPlayer = player;
    var soundOn = inlineVideoSoundOn();
    try {
      if (video.paused) {
        /* An explicit tap starts playback: the flags are set before the mute so
         * the autoplay guard leaves this play alone, and the sound setting
         * decides the audio (a user gesture, so the engine allows it). */
        video.__butterInlineUserPlay = true;
        video.__butterInlinePlaying = true;
        video.__butterAutoplayMuted = false;
        video.muted = !soundOn;
        if (soundOn) {
          video.removeAttribute("data-butter-muted");
          video.removeAttribute("muted");
        }
        window.setTimeout(function () {
          video.__butterInlineUserPlay = false;
        }, 1200);
        var promise = video.play();
        if (promise && typeof promise.catch === "function") {
          promise.catch(function (error) {
            if (error && error.name === "AbortError") {
              return;
            }
            logWarn("video.inline play-failed " + describeError(error));
          });
        }
        log(
          "video.inline play postId=" + (post ? galleryPostId(post) : "-") +
            " muted=" + (video.muted ? "1" : "0") + " sound=" + (soundOn ? "1" : "0")
        );
      } else if (video.__butterAutoplayMuted && soundOn) {
        /* The video is already playing because Reddit autoplayed it. This tap
         * is the explicit action that applies sound (v0.2.1b); with the sound
         * setting off the tap keeps its play/pause meaning instead. */
        video.__butterInlineUserPlay = true;
        video.__butterInlinePlaying = true;
        video.__butterAutoplayMuted = false;
        video.muted = false;
        video.removeAttribute("data-butter-muted");
        video.removeAttribute("muted");
        window.setTimeout(function () {
          video.__butterInlineUserPlay = false;
        }, 1200);
        log(
          "video.inline unmute postId=" + (post ? galleryPostId(post) : "-") +
            " muted=0 sound=1"
        );
      } else {
        video.pause();
        video.__butterInlinePlaying = false;
        log("video.inline pause postId=" + (post ? galleryPostId(post) : "-"));
      }
      inlineVideoShowBar(state, video, player);
    } catch (error) {
      logWarn("video.inline failed " + describeError(error));
      return false;
    }
    return true;
  }

  function inlineVideoSoundOn() {
    return !!(state.settings && state.settings.playSound);
  }

  function onInlineVideoClick(event) {
    var target = event.target;
    if (!target || target.nodeType !== 1 || !target.closest) {
      return;
    }
    if (/lightbox/i.test(window.location.hash || "")) {
      return;
    }
    try {
      if (target.closest(COMMENT_ROOT_SELECTOR)) {
        /* Comment media keeps the v0.2c/v0.2d path. */
        return;
      }
    } catch (error) {
      return;
    }
    var player = inlineVideoRootFor(target);
    if (!player) {
      /* Feed cards put the post-link anchor over the player; resolve the media
       * under the point exactly like the v0.2n surface handler. */
      var container = null;
      try {
        container = target.closest('[slot="post-media-container"]');
      } catch (error) {
        container = null;
      }
      if (container) {
        var media = surfaceMediaUnderPoint(event, container);
        if (media && (media.tagName === "VIDEO" ||
            media.tagName === "SHREDDIT-PLAYER" || media.tagName === "SHREDDIT-PLAYER-2")) {
          player = media;
        }
      }
    }
    if (!player || !inlineVideoIsPostMedia(player)) {
      return;
    }
    if (surfacePostType(inlineVideoPost(target)) === "link") {
      return;
    }
    var blurred = redditBlurredPost(inlineVideoPost(target));
    if (blurred) {
      log("video.inline skip reason=reddit-blur postId=" + inlineVideoId(target) + " " + blurred);
      return;
    }
    var press = inlineVideoPress;
    inlineVideoPress = { at: 0, x: 0, y: 0 };
    if (press.at) {
      var elapsed = Date.now() - press.at;
      var dx = Math.abs((event.clientX || 0) - press.x);
      var dy = Math.abs((event.clientY || 0) - press.y);
      if (elapsed > INLINE_VIDEO_PRESS_LIMIT || dx > 12 || dy > 12) {
        log("video.inline skip reason=long-press postId=" + inlineVideoId(target));
        return;
      }
    }
    var video = inlineVideoElement(player);
    if (!video) {
      /* The custom element has not upgraded yet; fall back to the fullscreen
       * player rather than swallowing the tap. */
      event.preventDefault();
      event.stopImmediatePropagation();
      openExplicitPlayerForMedia(event, player, inlineVideoPost(target), "inline-novideo");
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    var state = inlineVideoState(target);
    var post = inlineVideoPost(target);
    var now = Date.now();
    if (state.lastTapAt && now - state.lastTapAt <= INLINE_VIDEO_DOUBLE_MS) {
      /* Double tap: open the fullscreen player. The first tap of the pair has
       * already toggled in place; opening the player pauses it, so no visible
       * extra state is left behind. */
      state.lastTapAt = 0;
      var inline = inlineVideoElement(player);
      if (inline) {
        try {
          if (!inline.paused) {
            inline.pause();
          }
          inline.__butterInlinePlaying = false;
        } catch (error) {
          /* detached */
        }
      }
      log("video.inline fullscreen postId=" + inlineVideoId(target));
      openExplicitPlayerForMedia(event, player, post, "inline-double");
      return;
    }
    state.lastTapAt = now;
    inlineVideoToggle(player, post, state);
  }

  function onInlineVideoPointerDown(event) {
    var target = event.target;
    if (!target || !target.closest) {
      return;
    }
    if (!inlineVideoRootFor(target) && !(target.closest && target.closest('[slot="post-media-container"]'))) {
      return;
    }
    try {
      if (target.closest(COMMENT_ROOT_SELECTOR)) {
        return;
      }
    } catch (error) {
      return;
    }
    inlineVideoPress = {
      at: Date.now(),
      x: event.clientX || 0,
      y: event.clientY || 0
    };
  }

  /* Startup sweep (600 ms x 25) and the media scan hook every post media
   * player, so a Reddit autoplay that started before the guard was attached is
   * muted too. It never pauses and never starts anything: Reddit's own
   * preference decides whether a video plays, and scroll-off behaviour stays
   * Reddit's. */
  function inlineVideoMuteSweep() {
    var players = [];
    try {
      players = document.querySelectorAll(
        '[slot="post-media-container"] shreddit-player, ' +
          '[slot="post-media-container"] shreddit-player-2, ' +
          '[slot="post-media-container"] video'
      );
    } catch (error) {
      players = [];
    }
    for (var i = 0; i < players.length; i++) {
      var player = players[i];
      if (!inlineVideoIsPostMedia(player)) {
        continue;
      }
      var video = player.tagName === "VIDEO" ? player : inlineVideoElement(player);
      if (!video) {
        continue;
      }
      inlineVideoGuard(video);
    }
  }

  /* Entering Reddit's post overlay, Butter's player or another app hides this
   * document. A feed video that was audible must not keep playing audibly
   * behind it: it keeps playing (Reddit's own state) but muted, and it stays
   * muted when it comes back, so only a tap can make it audible again. */
  function inlineVideoMuteHidden() {
    var videos = [];
    try {
      collectVideos(document.documentElement, videos);
    } catch (error) {
      videos = [];
    }
    var muted = 0;
    for (var i = 0; i < videos.length; i++) {
      var video = videos[i];
      if (!video) {
        continue;
      }
      video.__butterInlineUserPlay = false;
      video.__butterInlinePlaying = false;
      video.__butterAutoplayMuted = true;
      try {
        if (!video.muted) {
          video.muted = true;
          muted++;
        }
      } catch (error) {
        /* detached */
      }
    }
    if (muted) {
      log("video.inline hidden-mute count=" + muted);
    }
  }

  function startInlineVideo() {
    document.addEventListener("click", onInlineVideoClick, true);
    document.addEventListener("pointerdown", onInlineVideoPointerDown, true);
    inlineVideoMuteSweep();
    var sweeps = 0;
    var timer = window.setInterval(function () {
      sweeps++;
      if (sweeps > 25 || document.hidden) {
        if (sweeps > 25) {
          window.clearInterval(timer);
        }
        return;
      }
      inlineVideoMuteSweep();
    }, 600);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        inlineVideoMuteHidden();
      }
    });
  }

  /* --- native post overlay trigger (M7a) ----------------------------------- */

  /* On the feed, opening a post as a native overlay keeps the feed document
   * alive (no reload, no re-rank, no scroll restore). Capture the post link
   * click before Reddit's SPA navigation and hand the permalink to native.
   * Media, vote/join/overflow controls, external links, /comments/ pages and
   * long presses keep their existing paths. */
  var POST_LINK_SELECTOR = 'a[href*="/comments/"]';
  var postPress = { at: 0, x: 0, y: 0 };

  function isCommentsPage() {
    return /\/comments\//i.test(window.location.pathname || "");
  }

  function feedPostLinkFor(target) {
    if (!target || !target.closest || isCommentsPage()) {
      return null;
    }
    var link;
    try {
      link = target.closest(POST_LINK_SELECTOR);
    } catch (error) {
      link = null;
    }
    if (!link) {
      /* The comment-count control is not always an <a href*="/comments/">:
       * Reddit sometimes uses a button/faceplate-number that routes with JS.
       * Any click on it inside a post belongs to this trigger. */
      var countControl = null;
      try {
        countControl = target.closest(
          '[data-click-id="comments"], [slot="comment-count"], ' +
            'faceplate-number[data-click-id="comments"], ' +
            'button[aria-label*="comment" i], a[aria-label*="comment" i], ' +
            '[role="button"][aria-label*="comment" i], [data-testid*="comment" i]'
        );
      } catch (error) {
        countControl = null;
      }
      if (!countControl) {
        return null;
      }
      if (countControl.closest('[slot="text-body"], .md')) {
        return null;
      }
      var countPost = countControl.closest("shreddit-post");
      if (!countPost) {
        return null;
      }
      link = countPost;
    }
    var post = link.closest("shreddit-post") || link;
    if (!post || post.tagName.toLowerCase() !== "shreddit-post") {
      return null;
    }

    if (
      target.closest(
        'shreddit-gallery-carousel, gallery-carousel, figure, shreddit-player, ' +
          'shreddit-player-2, video, [data-testid="video-player"], ' +
          '[slot="post-media-container"] img, [slot="post-media-container"] video, ' +
          '[slot="post-media-container"] shreddit-player'
      )
    ) {
      return null;
    }
    if (
      target.closest(
        'shreddit-post-vote-button, button[aria-label*="vote" i], ' +
          'button[aria-label*="join" i], [aria-label*="join" i], ' +
          'shreddit-post-overflow-menu, [slot="overflow"], faceplate-dropdown-menu'
      )
    ) {
      return null;
    }
    if (link.closest('[slot="text-body"], .md, [slot="comment"]')) {
      return null;
    }
    return link;
  }

  function normalizedPostUrl(href) {
    if (!href) {
      return "";
    }
    try {
      var parsed = new URL(href, window.location.href);
      if (!/(^|\.)reddit\.com$/i.test(parsed.hostname)) {
        return "";
      }
      if (parsed.pathname.indexOf("/comments/") === -1) {
        return "";
      }
      parsed.hash = "";
      return parsed.href;
    } catch (error) {
      return "";
    }
  }

  function postUrlForLink(link) {
    if (!link) {
      return "";
    }
    if (link.tagName && link.tagName.toLowerCase() !== "shreddit-post") {
      var direct = normalizedPostUrl(link.getAttribute("href") || link.href || "");
      if (direct) {
        return direct;
      }
    }
    /* Comment-count controls can be JS-routed: take the post's permalink or
     * its title/comment anchor instead. */
    var post = link.closest ? link.closest("shreddit-post") : null;
    if (!post && link.tagName && link.tagName.toLowerCase() === "shreddit-post") {
      post = link;
    }
    if (!post) {
      return "";
    }
    var candidates = [
      post.getAttribute("permalink"),
      (function () {
        var title = post.querySelector('a[slot="full-post-link"], a[data-click-id="body"]');
        return title ? title.getAttribute("href") || title.href : "";
      })(),
      (function () {
        var comments = post.querySelector('a[data-click-id="comments"]');
        return comments ? comments.getAttribute("href") || comments.href : "";
      })()
    ];
    for (var i = 0; i < candidates.length; i++) {
      var url = normalizedPostUrl(candidates[i]);
      if (url) {
        return url;
      }
    }
    return "";
  }

  var lastOpenUrl = "";
  var lastOpenAt = 0;
  var feedSpaGuardInstalled = false;

  function requestPostOpen(url, source) {
    if (!url) {
      return;
    }
    var now = Date.now();
    if (url === lastOpenUrl && now - lastOpenAt < 800) {
      return;
    }
    lastOpenUrl = url;
    lastOpenAt = now;
    log("post.request url=" + url + (source ? " source=" + source : ""));
    sendNative({ action: "open_post", url: url }).then(
      function (reply) {
        log("post.request reply=" + safeJson(reply));
      },
      function (error) {
        logWarn("post.request failed: " + describeError(error));
      }
    );
  }

  /* Reddit may route the comment pill with history.pushState before/without a
   * click we can attribute. Intercepting the route change is the belt-and-braces
   * path: hand the post URL to native and keep the feed route untouched. */
  function installFeedSpaGuard() {
    if (feedSpaGuardInstalled || isCommentsPage()) {
      return;
    }
    feedSpaGuardInstalled = true;
    var originalPush = history.pushState.bind(history);
    var originalReplace = history.replaceState.bind(history);

    function intercepted(url) {
      if (isCommentsPage() || !url) {
        return false;
      }
      var absolute;
      try {
        absolute = new URL(url, window.location.href);
      } catch (error) {
        return false;
      }
      if (absolute.origin !== window.location.origin) {
        return false;
      }
      if (absolute.pathname.indexOf("/comments/") === -1) {
        return false;
      }
      var normalized = absolute.href.split("#")[0];
      log("spa.guard comments path=" + absolute.pathname + " url=" + normalized);
      requestPostOpen(normalized, "spa-guard");
      return true;
    }

    history.pushState = function (state, title, url) {
      if (intercepted(url)) {
        return;
      }
      return originalPush(state, title, url);
    };
    history.replaceState = function (state, title, url) {
      if (intercepted(url)) {
        return;
      }
      return originalReplace(state, title, url);
    };
  }

  /* Temporary diagnostic for the comment pill: logs the clicked element chain,
   * shadow retargeting and bounds so the exact control can be identified from a
   * real tap. One line per click inside a feed post. */
  function diagDescribe(element) {
    if (!element || element.nodeType !== 1) {
      return "?";
    }
    return (
      element.tagName.toLowerCase() +
      (element.id ? "#" + element.id : "") +
      "[role=" + (element.getAttribute("role") || "-") +
      ",aria=" + (element.getAttribute("aria-label") || "-").slice(0, 40) +
      ",clickId=" + (element.getAttribute("data-click-id") || "-") +
      ",slot=" + (element.getAttribute("slot") || "-") +
      ",testid=" + (element.getAttribute("data-testid") || "-") +
      ",href=" + (element.getAttribute("href") || "-").slice(0, 60) +
      ",class=" + (element.getAttribute("class") || "-").slice(0, 60) + "]"
    );
  }

  function logFeedClickDiagnostics(event) {
    if (isCommentsPage()) {
      return;
    }
    var target = event.target;
    if (!target || target.nodeType !== 1 || !target.closest) {
      return;
    }
    var post = target.closest("shreddit-post");
    var composed = event.composedPath ? event.composedPath() : [];
    if (!post) {
      for (var p = 0; p < composed.length; p++) {
        if (composed[p] && composed[p].tagName &&
            composed[p].tagName.toLowerCase() === "shreddit-post") {
          post = composed[p];
          break;
        }
      }
    }
    if (!post) {
      return;
    }
    var chain = [];
    var node = target;
    for (var depth = 0; depth < 8 && node && node.nodeType === 1; depth++) {
      chain.push(diagDescribe(node));
      if (node.parentElement) {
        node = node.parentElement;
      } else if (node.getRootNode) {
        var root = node.getRootNode();
        node = root && root.host ? root.host : null;
      } else {
        node = null;
      }
    }
    var shadowHosts = [];
    var walk = target;
    while (walk) {
      if (walk.shadowRoot) {
        shadowHosts.push(walk.tagName.toLowerCase());
      }
      walk = walk.parentElement;
    }
    var rect = target.getBoundingClientRect ? target.getBoundingClientRect() : null;
    var pathTags = composed.slice(0, 7).map(function (entry) {
      if (!entry || !entry.tagName) {
        return "?";
      }
      return entry.tagName.toLowerCase() + (entry.id ? "#" + entry.id : "");
    });
    log(
      "diag.feedclick shadowRetarget=" + (composed[0] !== target ? 1 : 0) +
        " shadowHosts=" + (shadowHosts.join(",") || "-") +
        " post=" + (post.id || post.getAttribute("permalink") || "-") +
        " postPermalink=" + (post.getAttribute("permalink") || "-") +
        " dpr=" + (window.devicePixelRatio || 1) +
        " rect=" + (rect
          ? Math.round(rect.left) + "," + Math.round(rect.top) + "," +
            Math.round(rect.width) + "x" + Math.round(rect.height)
          : "-") +
        " path=" + pathTags.join(">") +
        " target=" + diagDescribe(target) +
        " chain=" + chain.join(" < ")
    );
  }

  /* Reddit's action bar (comment pill, vote, share) lives inside an OPEN
   * shadow root. The click retargets to the shreddit-post host in the top
   * document, so selectors on event.target find nothing; the real control is
   * only visible in composedPath(). Walk it and decide: navigation link,
   * comment control, or a control that must keep Reddit's behaviour. */
  function composedPathPostIntent(event, post) {
    var path = event.composedPath ? event.composedPath() : [];
    var postId = post ? (post.id || post.getAttribute("permalink") || "-") : "-";
    var blockedChecks = [
      {
        reason: "vote",
        selector:
          'shreddit-post-vote-button, button[aria-label*="vote" i], ' +
          '[aria-label*="vote" i]'
      },
      {
        reason: "join",
        selector: 'button[aria-label*="join" i], [aria-label*="join" i]'
      },
      {
        reason: "overflow",
        selector:
          'shreddit-post-overflow-menu, [slot="overflow"], ' +
          '[aria-label*="user actions" i], [aria-label*="overflow" i]'
      },
      {
        reason: "share",
        selector:
          '[aria-label*="share" i], [data-click-id*="share" i], ' +
          '[data-testid*="share" i], [slot*="share" i]'
      },
      {
        reason: "repost",
        selector:
          '[aria-label*="repost" i], [data-click-id*="repost" i], ' +
          '[data-testid*="repost" i], [slot*="repost" i]'
      },
      {
        reason: "media",
        selector:
          'shreddit-gallery-carousel, gallery-carousel, shreddit-player, ' +
          'shreddit-player-2, video, [data-testid="video-player"], ' +
          '[slot="post-media-container"]'
      }
    ];

    function logFallback(blocked) {
      log("composed.fallback post=" + postId + " blocked=" + blocked);
    }

    /* Per-entry instrumentation: one line per composedPath element (capped) so
     * a missed pill names its anchor/control data without another round trip. */
    for (var d = 0; d < path.length && d < 10; d++) {
      var described = path[d];
      if (!described || described.nodeType !== 1) {
        continue;
      }
      var inActionBar = "0";
      try {
        if (
          described.closest &&
          described.closest(
            'rpl-action-bar, [data-testid*="action-bar"], [slot="action-bar"], ' +
              'shreddit-post-action-bar'
          )
        ) {
          inActionBar = "1";
        }
      } catch (error) {
        inActionBar = "0";
      }
      log(
        "composed.entry i=" + d +
          " " + diagDescribe(described) +
          " actionBar=" + inActionBar
      );
    }

    /* 1. Controls that must keep Reddit's own behaviour (vote/join/overflow/
     *    share/repost/media) win over everything else in the composed path. */
    for (var c = 0; c < blockedChecks.length; c++) {
      for (var i = 0; i < path.length; i++) {
        var node = path[i];
        if (!node || node.nodeType !== 1 || !node.closest) {
          continue;
        }
        var match = null;
        try {
          match = node.closest(blockedChecks[c].selector);
        } catch (error) {
          match = null;
        }
        if (match) {
          logFallback(blockedChecks[c].reason);
          return { blocked: true, reason: blockedChecks[c].reason };
        }
      }
    }

    /* 2. Real post navigation: a comments anchor, or a comment control that
     *    needs the post permalink. */
    for (var a = 0; a < path.length; a++) {
      var entry = path[a];
      if (!entry || entry.nodeType !== 1) {
        continue;
      }
      var tag = entry.tagName ? entry.tagName.toLowerCase() : "";
      if (tag === "a") {
        var href = entry.getAttribute("href") || "";
        var url = normalizedPostUrl(href);
        if (url) {
          log("composed.decision post=" + postId + " via=anchor");
          return { url: url };
        }
        /* A usable external link must not be turned into a post open. */
        if (href && href.indexOf("#") !== 0 && !/^javascript:/i.test(href)) {
          try {
            var absolute = new URL(href, window.location.href);
            if (absolute.origin !== window.location.origin) {
              logFallback("external");
              return { blocked: true, reason: "external" };
            }
          } catch (error) {
            /* unusable href, fall through to the permalink fallback */
          }
        }
      }
      if (
        tag === "faceplate-number" ||
        entry.getAttribute("data-click-id") === "comments" ||
        entry.getAttribute("slot") === "comment-count" ||
        /comment/i.test(entry.getAttribute("aria-label") || "") ||
        /comment/i.test(entry.getAttribute("data-testid") || "")
      ) {
        var postUrl = post ? postUrlForLink(post) : "";
        if (postUrl) {
          log("composed.decision post=" + postId + " via=comment-control");
          return { url: postUrl };
        }
      }
    }

    /* 3. Guarded fallback: on unread posts the action-bar anchor can have no
     *    usable href yet, so use the post permalink. Vote/share/repost/overflow/
     *    media/external controls were already excluded above. */
    var fallbackUrl = post ? postUrlForLink(post) : "";
    if (fallbackUrl) {
      logFallback("none");
      return { url: fallbackUrl, fallback: true };
    }
    logFallback("no-url");
    return null;
  }

  function consumePostPress(event) {
    var press = postPress;
    postPress = { at: 0, x: 0, y: 0 };
    if (!press.at) {
      return false;
    }
    var elapsed = Date.now() - press.at;
    /* A pointerdown older than ~1.2 s is stale (it became a scroll or a
     * handled path that never cleared it); ignore it instead of swallowing a
     * later legitimate tap. */
    if (elapsed > 1200) {
      return false;
    }
    var dx = Math.abs((event.clientX || 0) - press.x);
    var dy = Math.abs((event.clientY || 0) - press.y);
    return elapsed > 450 || dx > 12 || dy > 12;
  }

  function onPostClick(event) {
    if (isCommentsPage()) {
      return;
    }
    /* Reddit's blur/reveal sits above the media: while the blur is active the
     * tap belongs to Reddit's reveal button, never to a post open. Shadow DOM
     * retargeting makes the container the event target, so this also covers the
     * button itself. */
    var blurHost = null;
    try {
      blurHost = event.target && event.target.closest
        ? event.target.closest("shreddit-blurred-container, [blurred]")
        : null;
    } catch (error) {
      blurHost = null;
    }
    if (blurHost && redditBlurContainerActive(blurHost)) {
      log("post.skip reason=reddit-blur");
      return;
    }
    /* Always consume the pointerdown state first: every return path below must
     * leave no stale long-press timestamp behind. */
    if (consumePostPress(event)) {
      return;
    }
    var link = feedPostLinkFor(event.target);
    if (!link) {
      /* Retargeted shadow click: target is a shreddit-post host. Resolve the
       * intent from composedPath instead. */
      var path = event.composedPath ? event.composedPath() : [];
      var retargetPost = null;
      if (event.target && event.target.closest) {
        retargetPost = event.target.closest("shreddit-post");
      }
      if (!retargetPost) {
        for (var p = 0; p < path.length; p++) {
          if (path[p] && path[p].tagName &&
              path[p].tagName.toLowerCase() === "shreddit-post") {
            retargetPost = path[p];
            break;
          }
        }
      }
      if (!retargetPost) {
        return;
      }
      var intent = composedPathPostIntent(event, retargetPost);
      if (!intent || intent.blocked || !intent.url) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      requestPostOpen(intent.url, intent.fallback ? "composed-fallback" : "composed");
      return;
    }
    var url = postUrlForLink(link);
    if (!url) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    requestPostOpen(url, "click");
  }

  function startPostOverlayTrigger() {
    document.addEventListener(
      "pointerdown",
      function (event) {
        postPress = { at: 0, x: 0, y: 0 };
        var link = feedPostLinkFor(event.target);
        if (!link) {
          return;
        }
        postPress = {
          at: Date.now(),
          x: event.clientX || 0,
          y: event.clientY || 0
        };
      },
      true
    );
    document.addEventListener(
      "pointercancel",
      function () {
        postPress = { at: 0, x: 0, y: 0 };
      },
      true
    );
    window.addEventListener(
      "scroll",
      function () {
        postPress = { at: 0, x: 0, y: 0 };
      },
      { passive: true }
    );
    document.addEventListener("click", onPostClick, true);
    document.addEventListener("click", logFeedClickDiagnostics, true);
    installFeedSpaGuard();
  }

  /* --- media guard -------------------------------------------------------- */

  var mediaGuard = { loggedKey: null };

  function collectVideos(root, out) {
    if (!root) {
      return;
    }
    if (root.nodeType === 1 && root.tagName && root.tagName.toLowerCase() === "video" &&
        !cardVideoIsCardVideo(root)) {
      out.push(root);
    }
    if (!root.querySelectorAll) {
      return;
    }
    var videos = root.querySelectorAll("video");
    for (var i = 0; i < videos.length; i++) {
      if (!cardVideoIsCardVideo(videos[i])) {
        out.push(videos[i]);
      }
    }
    var players = root.querySelectorAll("shreddit-player");
    for (var p = 0; p < players.length; p++) {
      var shadow = players[p].shadowRoot;
      if (!shadow) {
        continue;
      }
      try {
        var shadowVideos = shadow.querySelectorAll("video");
        for (var k = 0; k < shadowVideos.length; k++) {
          out.push(shadowVideos[k]);
        }
      } catch (error) {
        /* closed shadow root: nothing to do */
      }
    }
  }

  /* v0.2.1b sound rule: sound is only ever applied by an explicit tap, so every
   * video Butter can see stays muted until the user starts or unmutes it. That
   * keeps a Reddit autoplay inaudible whatever the sound setting says, and it
   * lets Reddit's inaudible autoplay through the engine policy instead of
   * fighting it. Butter never pauses or starts a video: Reddit's own autoplay
   * preference decides playback. The inline toggle and the native player apply
   * the sound setting at the moment of the user's tap. */
  function guardMedia(root) {
    var videos = [];
    collectVideos(root, videos);
    var changed = 0;
    for (var i = 0; i < videos.length; i++) {
      var video = videos[i];
      if (!video) {
        continue;
      }
      inlineVideoGuard(video);
      if (inlineVideoUserOwned(video)) {
        continue;
      }
      try {
        if (!video.muted) {
          video.muted = true;
          video.setAttribute("data-butter-muted", "1");
          changed++;
        }
      } catch (error) {
        /* detached or media element not ready */
      }
    }
    var key = state.settings.playSound ? "on" : "off";
    if (changed && mediaGuard.loggedKey !== key) {
      mediaGuard.loggedKey = key;
      log(
        "media guard sound=" + (state.settings.playSound ? "1" : "0") +
          " changed=" + changed
      );
    }
  }

  /* The sound switch went off: nothing keeps audio. Playing videos are muted,
   * never paused, and they lose user ownership, so the next play is muted too.
   * Turning the switch on never unmutes anything by itself (v0.2.1b): sound
   * requires a tap. */
  function silenceMedia() {
    var videos = [];
    collectVideos(document.documentElement, videos);
    var muted = 0;
    for (var i = 0; i < videos.length; i++) {
      var video = videos[i];
      if (!video) {
        continue;
      }
      video.__butterInlineUserPlay = false;
      video.__butterInlinePlaying = false;
      try {
        if (!video.muted) {
          video.muted = true;
          video.setAttribute("data-butter-muted", "1");
          muted++;
        }
      } catch (error) {
        /* detached */
      }
    }
    if (muted) {
      log("media guard sound=0 muted=" + muted);
    }
    cardVideoMuteAll("silence-media");
  }

  /* --- hard gate: the app-install bottom sheet ---------------------------- */

  var panelState = { strategy: null, released: false };
  var lastPanelCheck = 0;

  /* Cheap during mutation storms: at most one document-wide query every 400 ms.
   * Timers call hideInstallSheet() directly for exact checks. */
  function hideInstallSheetThrottled() {
    var now = Date.now();
    if (now - lastPanelCheck < 400) {
      return;
    }
    lastPanelCheck = now;
    hideInstallSheet();
  }

  function firstMatch(selectors) {
    for (var i = 0; i < selectors.length; i++) {
      try {
        var found = document.querySelectorAll(selectors[i]);
        if (found.length) {
          return Array.prototype.slice.call(found);
        }
      } catch (error) {
        /* invalid selector, try the next one */
      }
    }
    return [];
  }

  function hidePanelElements(elements, strategy) {
    var matched = 0;
    for (var i = 0; i < elements.length; i++) {
      var element = elements[i];
      if (!element || element.nodeType !== 1) {
        continue;
      }
      matched++;
      if (element.getAttribute(ATTR_HIDDEN) !== "1") {
        element.setAttribute(ATTR_HIDDEN, "1");
        element.setAttribute(ATTR_RULE, "app.install_sheet");
      }
    }
    if (!matched) {
      return 0;
    }
    if (panelState.strategy !== strategy) {
      panelState.strategy = strategy;
      log("panel hidden strategy=" + strategy + " elements=" + matched);
    }
    /* Even when the rule engine already hid the sheet, the page can add the
     * scroll lock afterwards; always try to release it here. */
    releaseScrollLock();
    return matched;
  }

  /* Strategy 1 (shipped path): the real sheet by stable selector. */
  function hideInstallSheet() {
    var sheets = firstMatch(PANEL_SHEET_SELECTORS);
    if (!sheets.length) {
      return false;
    }
    hidePanelElements(sheets, "selector");
    return true;
  }

  function findPanelTextLeaf() {
    if (!document.body) {
      return null;
    }
    var walker;
    try {
      walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null, false);
    } catch (error) {
      return null;
    }
    var node = walker.nextNode();
    var budget = 8000;
    while (node && budget-- > 0) {
      var text = node.nodeValue;
      if (text && text.length > 8) {
        var lower = text.toLowerCase();
        for (var i = 0; i < PANEL_TEXT_HINTS.length; i++) {
          if (lower.indexOf(PANEL_TEXT_HINTS[i]) !== -1) {
            return node.parentElement;
          }
        }
      }
      node = walker.nextNode();
    }
    return null;
  }

  function panelAncestor(element) {
    var node = element;
    for (var depth = 0; node && node.nodeType === 1 && depth < 14; depth++) {
      var tag = node.tagName ? node.tagName.toLowerCase() : "";
      if (
        tag === "configured-xpromo-modal" ||
        (node.classList &&
          (node.classList.contains("rpl-bottom-sheet") || node.classList.contains("configured-xpromo"))) ||
        (node.id && node.id.indexOf("configured-xpromo") === 0) ||
        tag === "rpl-modal-card"
      ) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
  }

  /* Strategies 2 and 3, only when the selector path never fired. */
  function hideInstallPanelFallback() {
    if (panelState.strategy) {
      return;
    }
    /* Strategy 2: hide the async loader host that injects the sheet. */
    var hosts = firstMatch([PANEL_HOST_SELECTOR]);
    if (hosts.length) {
      hidePanelElements(hosts, "loader");
      return;
    }
    /* Strategy 3: text walk; hide the panel ancestor or the feed item. */
    var leaf = findPanelTextLeaf();
    if (!leaf) {
      return;
    }
    var container = panelAncestor(leaf);
    if (!container && leaf.closest) {
      container = leaf.closest("article, shreddit-post");
    }
    if (container) {
      hidePanelElements([container], "text");
    }
  }

  function hasVisibleDialog() {
    var nodes;
    try {
      nodes = document.querySelectorAll(
        "rpl-dialog-sheet, [role=\"dialog\"], rpl-modal-card[appearance=\"dialog\"], rpl-modal-card[appearance=\"bottom-sheet\"]"
      );
    } catch (error) {
      return false;
    }
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].closest && nodes[i].closest("[" + ATTR_HIDDEN + "=\"1\"]")) {
        continue;
      }
      try {
        if (nodes[i].getClientRects().length > 0) {
          return true;
        }
      } catch (error) {
        /* ignore */
      }
    }
    return false;
  }

  /* The sheet locks body scrolling while it is open. If it is hidden and no
   * other dialog is visible, release the lock so the feed can scroll. */
  function releaseScrollLock() {
    var body = document.body;
    if (!body || !body.classList || !body.classList.contains(SCROLL_LOCK_CLASS)) {
      return;
    }
    if (hasVisibleDialog()) {
      return;
    }
    body.classList.remove(SCROLL_LOCK_CLASS);
    if (!panelState.released) {
      panelState.released = true;
      log("panel scroll-lock released");
    }
  }

  function schedulePanelChecks() {
    [1500, 5000, 12000, 30000, 45000, 65000, 90000].forEach(function (delayMs) {
      window.setTimeout(function () {
        hideInstallSheet();
        if (!panelState.strategy) {
          /* Give the injection window (about 30 s) time to pass first. */
          if (delayMs >= 45000) {
            hideInstallPanelFallback();
          }
        } else {
          releaseScrollLock();
        }
      }, delayMs);
    });

    /* Reddit adds body.rpl-scroll-lock after inserting the sheet, and the
     * class change is not a childList mutation. Poll briefly around the known
     * 30 s injection window so the feed is never left frozen. */
    var polls = 0;
    var pollTimer = window.setInterval(function () {
      polls++;
      hideInstallSheet();
      releaseScrollLock();
      if (polls >= 30) {
        window.clearInterval(pollTimer);
      }
    }, 4000);
  }

  /* --- user-menu entry point ---------------------------------------------- */

  /* Reddit's own top-right user menu (logged in) and, when present, the
   * logged-out drawer. The row is additive: one anchor inserted at the top of
   * the menu, no restructuring of Reddit's markup. Selectors are the generic
   * menu containers discovered on 2026-12-06; the text/link test keeps the row
   * out of sort/filter menus. */
  var MENU_CONTAINER_SELECTORS = [
    // Logged-in user drawer, found on the device 2026-12-06:
    // div#hui-user-drawer-bottom-sheet.rpl-bottom-sheet
    //   > rpl-modal-card.user-drawer-modal-card > ul > user-drawer-* rows
    "#hui-user-drawer-bottom-sheet",
    "rpl-modal-card.user-drawer-modal-card",
    "[id^=\"hui-user-drawer\"]",
    // Logged-out navigation drawer (same faceplate pattern if Reddit ships it)
    "[id^=\"hui-navigation-drawer\"]",
    // Generic fallbacks for other menu surfaces
    "[role=\"menu\"]",
    "faceplate-dropdown-menu",
    "rpl-dropdown-menu",
    "#user-drawer",
    "[data-testid=\"user-drawer\"]",
    "reddit-user-drawer",
    "nav[aria-label*=\"user\" i]"
  ].join(",");

  var menuInjectionTimer = 0;

  function looksLikeUserMenu(container) {
    if (!container || container.nodeType !== 1) {
      return false;
    }
    if (container.querySelector("[" + MENU_ROW_ATTR + "]")) {
      return false;
    }
    var links;
    try {
      links = container.querySelectorAll("a[href]");
    } catch (error) {
      links = [];
    }
    for (var i = 0; i < links.length; i++) {
      var href = links[i].getAttribute("href") || "";
      if (href === "/settings" || href.indexOf("/settings?") === 0) {
        return true;
      }
      if (href.indexOf("/user/") === 0 || href.indexOf("/u/") === 0) {
        return true;
      }
    }
    var text = (container.textContent || "").toLowerCase();
    if (text.indexOf("profile") !== -1 || text.indexOf("log out") !== -1) {
      return true;
    }
    try {
      if (container.querySelector("user-drawer-logout, user-drawer-profile, user-drawer-settings")) {
        return true;
      }
    } catch (error) {
      /* fall through to the generic tests */
    }
    // Logged-out drawer: no /settings link, but the resources list is there.
    if (text.indexOf("about reddit") !== -1 && text.indexOf("log in") !== -1) {
      return true;
    }
    return false;
  }

  function onMenuRowClick(event) {
    event.preventDefault();
    event.stopPropagation();
    log("menu row click -> open_app_settings");
    sendNative({ type: "open_app_settings", source: "user-menu" }).then(
      function (reply) {
        log("menu row bridge reply=" + safeJson(reply));
      },
      function (error) {
        logWarn("menu row bridge failed: " + describeError(error));
      }
    );
  }

  function injectMenuRows(root) {
    if (!root || !root.querySelectorAll) {
      return;
    }
    /* One row per open menu: the drawer container and its inner card both match
     * the selector list, and only one "App settings" entry belongs there. */
    try {
      if (document.querySelector("[" + MENU_ROW_ATTR + "]")) {
        return;
      }
    } catch (error) {
      /* fall through */
    }
    var containers;
    try {
      containers = root.querySelectorAll(MENU_CONTAINER_SELECTORS);
    } catch (error) {
      return;
    }
    for (var i = 0; i < containers.length; i++) {
      if (i > 0) {
        try {
          if (document.querySelector("[" + MENU_ROW_ATTR + "]")) {
            break;
          }
        } catch (error) {
          break;
        }
      }
      var container = containers[i];
      /* Prefer the drawer card (its <ul> gives a native-looking row). The
       * outer bottom-sheet only handles the case where no card exists. */
      try {
        if (
          container.id &&
          container.id.indexOf("hui-user-drawer") === 0 &&
          container.querySelector("rpl-modal-card.user-drawer-modal-card")
        ) {
          continue;
        }
      } catch (error) {
        /* fall through to the outer container */
      }
      var matches = looksLikeUserMenu(container);
      if (state.debug) {
        log(
          "menu candidate tag=" + (container.tagName || "?").toLowerCase() +
            " id=" + (container.id || "-") +
            " class=" + JSON.stringify(truncate(container.getAttribute ? container.getAttribute("class") : "", 120)) +
            " match=" + (matches ? "1" : "0")
        );
      }
      if (!matches) {
        continue;
      }
      var list = null;
      var rowTag = "a";
      var insertionParent = container;
      try {
        var containerTag = container.tagName ? container.tagName.toLowerCase() : "";
        if (containerTag === "rpl-modal-card") {
          list = container.querySelector("ul");
        } else if (containerTag === "ul") {
          list = container;
        }
      } catch (error) {
        list = null;
      }
      if (list) {
        insertionParent = list;
        rowTag = "li";
      }
      var row = document.createElement(rowTag);
      row.className = "butter-menu-row";
      row.setAttribute(MENU_ROW_ATTR, "1");
      row.setAttribute("role", "menuitem");
      row.setAttribute("tabindex", "0");
      row.textContent = "App settings";
      row.addEventListener("click", onMenuRowClick);
      insertionParent.insertBefore(row, insertionParent.firstChild);
      log("menu row injected container=" + cssPath(container));
    }
  }

  function scheduleMenuInjection() {
    if (menuInjectionTimer) {
      return;
    }
    menuInjectionTimer = window.setTimeout(function () {
      menuInjectionTimer = 0;
      injectMenuRows(document);
    }, 300);
  }

  /* --- long-press target reporting (v0.3.1b) ------------------------------ */

  /* The native long-press menu used to assume that whatever was pressed
   * belonged to the post, so a link in a post with a video offered "Download
   * video with sound". The page now reports what was actually pressed: a press
   * that starts and stays within LONGPRESS_SLOP px for LONGPRESS_MS is
   * classified from the pointerdown event's composed path (shadow DOM
   * included), sent over the existing butter bridge as
   * {action:"longpress.target", kind, url, postId, videoUrl, text}, and logged
   * once as `[butter] longpress.target kind=...`.
   *
   * Kinds, in precedence order:
   *   video  the post video (Reddit player or Butter card) or a comment video/
   *          GIF player; url = post permalink, videoUrl = stream source.
   *   image  an inline/comment image (or an image/gallery card); url = image URL.
   *   link   a real <a> whose href resolves to http(s), including link
   *          previews; url = href.
   *   text   plain text or a comment body (snippet in text, url = post
   *          permalink).
   *   other  controls, avatars, blank areas, anything else.
   * Per image: an image wrapped in an anchor counts as an image only when the
   * anchor points at an image URL (a comment/body image link); an anchor to an
   * article wrapping a preview image is a link. Videos win over their wrapper
   * anchors (comment GIF markdown is <a><shreddit-player>).
   *
   * Presses are cancelled by pointerup before the timer, pointercancel,
   * movement over 12 px, scroll, window blur or a hidden document. The detector
   * only observes: it never prevents default, stops propagation or changes tap
   * routing, media cards, GIF autoplay or the link tap path.
   *
   * Fallback: an unclassifiable path is reported as kind "other" with the
   * nearest post context, still exactly once; the native side (v0.3.1c) shows
   * nothing for text/other or when no target arrives rather than guessing from
   * the post. */

  /* 450 ms: "about 500 ms" and the same long-press threshold the existing
   * tap handlers use, but just under the ~500 ms at which GeckoView's own
   * link/image context menu fires and cancels the pointer on device (measured
   * 508 ms after pointerdown); the report must land before that cancel. */
  var LONGPRESS_MS = 450;
  var LONGPRESS_SLOP = 12;
  var LONGPRESS_TEXT_MAX = 160;
  var longPressPending = null;

  /* Controls, vote/share/overflow plumbing and avatar/award regions are not
   * content: a long press there is "other" (the native menu stays silent).
   * .butter-card carries role=button as the media surface and is excluded by
   * :not(.butter-card); the buttons inside it (mute/retry/note) still match
   * `button`. */
  var LONGPRESS_OTHER_SELECTOR = [
    "button",
    "input",
    "select",
    "textarea",
    "summary",
    '[role="button"]:not(.butter-card)',
    '[role="menuitem"]',
    '[role="menu"]',
    "shreddit-post-vote-button",
    "faceplate-number",
    "shreddit-post-overflow-menu",
    "faceplate-dropdown-menu",
    '[slot="overflow"]',
    '[aria-label*="vote" i]',
    '[aria-label*="join" i]',
    '[aria-label*="share" i]',
    '[data-click-id*="share" i]',
    '[data-testid*="share" i]',
    '[aria-label*="repost" i]',
    '[data-click-id*="repost" i]',
    '[data-testid*="repost" i]',
    '[aria-label*="user actions" i]',
    '[aria-label*="overflow" i]',
    '[data-click-id="comments"]',
    '[slot="comment-count"]',
    ".butter-video-mute",
    ".butter-video-retry",
    ".butter-video-note",
    ".butter-gallery-dots",
    ".butter-card-play",
    '[slot="commentAvatar"]',
    '[slot="authorAvatar"]',
    '[data-testid="comment-avatar"]',
    "shreddit-comment-awards",
    '[data-testid="awards-tray"]'
  ].join(",");

  var LONGPRESS_TEXT_SELECTOR = [
    '[slot="title"]',
    '[slot="text-body"]',
    '[slot="comment"]',
    ".md",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "p",
    "blockquote",
    "li",
    "figcaption",
    ".post-title",
    '[slot="credit-bar"]',
    '[slot="commentMeta"]'
  ].join(",");

  function longPressCollapse(raw, max) {
    var value = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim();
    if (!value) {
      return "";
    }
    if (max && value.length > max) {
      return value.slice(0, max).trim();
    }
    return value;
  }

  function longPressHttpUrl(raw) {
    if (!raw) {
      return "";
    }
    var text = String(raw).trim();
    if (!text || text.charAt(0) === "#" || /^(javascript|mailto|tel|data|blob):/i.test(text)) {
      return "";
    }
    try {
      var parsed = new URL(text, window.location.href);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.href;
      }
    } catch (error) {
      /* unusable href */
    }
    return "";
  }

  function longPressImageLikeUrl(url) {
    if (!url) {
      return false;
    }
    try {
      var parsed = new URL(url, window.location.href);
      if (/^(i|preview|external-preview|cf\.preview)\.redd\.it$/i.test(parsed.hostname)) {
        return true;
      }
      return /\.(jpe?g|png|gif|webp|avif|bmp)$/i.test(parsed.pathname);
    } catch (error) {
      return false;
    }
  }

  function longPressPathElements(path) {
    var out = [];
    if (!path || !path.length) {
      return out;
    }
    for (var i = 0; i < path.length; i++) {
      var node = path[i];
      if (node && node.nodeType === 1) {
        out.push(node);
      }
    }
    return out;
  }

  function longPressTag(node) {
    return node && node.tagName ? String(node.tagName).toLowerCase() : "";
  }

  /* Closest match within each path entry; path order (target -> root) keeps
   * the most specific element first, and the entries later in the path carry
   * shadow hosts whose closest() crosses nothing but still matches the host. */
  function longPressFind(nodes, selector) {
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (!node || node.nodeType !== 1 || !node.closest) {
        continue;
      }
      try {
        var hit = node.closest(selector);
        if (hit) {
          return hit;
        }
      } catch (error) {
        /* selector not supported on this node */
      }
    }
    return null;
  }

  function longPressContext(nodes) {
    var comment = null;
    var post = null;
    for (var i = 0; i < nodes.length; i++) {
      var tag = longPressTag(nodes[i]);
      if (!comment && tag === "shreddit-comment") {
        comment = nodes[i];
      }
      if (!post && tag === "shreddit-post") {
        post = nodes[i];
      }
    }
    var ctx = { comment: comment, post: post, postId: "", url: "" };
    if (comment) {
      ctx.postId = commentPostId(comment);
      ctx.url = commentPostUrl(comment);
    }
    if (post && (!comment || !ctx.postId || !ctx.url)) {
      var postId = galleryPostId(post);
      if (postId && !ctx.postId) {
        ctx.postId = postId;
      }
      if (!ctx.url) {
        ctx.url = playerPostUrl(post);
      }
    }
    return ctx;
  }

  function longPressImageUrl(img) {
    if (!img) {
      return "";
    }
    var url = "";
    try {
      url = galleryUrlForImage(img);
    } catch (error) {
      url = "";
    }
    if (!url) {
      try {
        url = longPressHttpUrl(cardImageUrl(img));
      } catch (error) {
        url = "";
      }
    }
    return url;
  }

  function longPressNormalizedUrl(raw) {
    var normalized = "";
    try {
      normalized = normalizeGalleryUrl(raw);
    } catch (error) {
      normalized = "";
    }
    if (normalized) {
      return normalized;
    }
    return longPressHttpUrl(raw);
  }

  function longPressVideoSource(nodes, ctx, card, player, videoEl) {
    var source = "";
    if (player) {
      try {
        source = longPressHttpUrl(commentPlayerSource(player));
      } catch (error) {
        source = "";
      }
    }
    if (!source && videoEl) {
      source = longPressHttpUrl(videoEl.currentSrc || videoEl.getAttribute("src") || "");
    }
    if (!source && card) {
      var cardVideo = null;
      try {
        cardVideo = card.querySelector("video.butter-video");
      } catch (error) {
        cardVideo = null;
      }
      if (cardVideo) {
        source = longPressHttpUrl(cardVideo.currentSrc || cardVideo.getAttribute("src") || "");
      }
    }
    if (!source) {
      var host = ctx.comment || ctx.post;
      var hidden = null;
      try {
        hidden = host ? host.querySelector("shreddit-player, shreddit-player-2") : null;
      } catch (error) {
        hidden = null;
      }
      if (hidden) {
        try {
          source = longPressHttpUrl(commentPlayerSource(hidden));
        } catch (error) {
          source = "";
        }
      }
    }
    return source;
  }

  function longPressVideoInfo(nodes, ctx) {
    var card = longPressFind(nodes, ".butter-card");
    var cardKind = card ? card.getAttribute("data-butter-card-kind") || "" : "";
    if (cardKind && cardKind !== "video") {
      return null;
    }
    var player = longPressFind(nodes, "shreddit-player, shreddit-player-2");
    var videoEl = longPressFind(nodes, "video");
    var isVideo = cardKind === "video" || !!player || (!!videoEl && !!(ctx.comment || ctx.post));
    if (!isVideo || (!ctx.comment && !ctx.post)) {
      return null;
    }
    var source = longPressVideoSource(nodes, ctx, card, player, videoEl);
    var via = ctx.comment ? "comment-video" : cardKind === "video" ? "card-video" : "video";
    return { source: source, via: via };
  }

  function longPressImageInfo(nodes, ctx) {
    var card = longPressFind(nodes, ".butter-card");
    var cardKind = card ? card.getAttribute("data-butter-card-kind") || "" : "";
    if (cardKind === "image") {
      var cardImg = null;
      try {
        cardImg = card.querySelector(".butter-card-img");
      } catch (error) {
        cardImg = null;
      }
      var cardUrl = longPressImageUrl(cardImg);
      if (!cardUrl) {
        return null;
      }
      return {
        url: cardUrl,
        text: cardImg ? longPressCollapse(cardImg.getAttribute("alt"), 80) : "",
        imageEl: cardImg,
        cardImage: true,
        via: "card-image"
      };
    }
    if (cardKind === "gallery") {
      var slide = longPressFind(nodes, ".butter-gallery-slide");
      var galleryUrl = "";
      var galleryImg = null;
      if (slide) {
        galleryUrl = longPressNormalizedUrl(slide.getAttribute("data-butter-slide-url") || "");
        if (!galleryUrl) {
          galleryImg = slide.querySelector("img");
          galleryUrl = longPressImageUrl(galleryImg);
        }
      }
      if (!galleryUrl) {
        var index = cardGalleryIndex(card);
        var slides = [];
        try {
          slides = card.querySelectorAll(".butter-gallery-slide");
        } catch (error) {
          slides = [];
        }
        var current = slides[index] || slides[0] || null;
        if (current) {
          galleryUrl = longPressNormalizedUrl(current.getAttribute("data-butter-slide-url") || "");
          if (!galleryUrl) {
            galleryImg = current.querySelector("img");
            galleryUrl = longPressImageUrl(galleryImg);
          }
        }
      }
      if (!galleryUrl) {
        return null;
      }
      return {
        url: galleryUrl,
        text: galleryImg ? longPressCollapse(galleryImg.getAttribute("alt"), 80) : "",
        imageEl: galleryImg,
        cardImage: true,
        via: "card-gallery"
      };
    }
    var img = null;
    for (var i = 0; i < nodes.length && !img; i++) {
      if (longPressTag(nodes[i]) === "img") {
        img = nodes[i];
      }
    }
    if (!img) {
      var figure = longPressFind(nodes, "figure.rte-media, figure");
      if (figure) {
        img = figure.querySelector("img");
      }
    }
    if (!img) {
      var picture = longPressFind(nodes, "picture");
      if (picture) {
        img = picture.querySelector("img");
      }
    }
    if (!img) {
      return null;
    }
    try {
      if (img.closest(".butter-card")) {
        return null;
      }
    } catch (error) {
      /* ignore */
    }
    if (COMMENT_MEDIA_CLASS_EXCLUDE.test(img.getAttribute("class") || "")) {
      return null;
    }
    var url = longPressImageUrl(img);
    if (!url) {
      return null;
    }
    return {
      url: url,
      text: longPressCollapse(img.getAttribute("alt"), 80),
      imageEl: img,
      cardImage: false,
      via: "image"
    };
  }

  function longPressLinkInfo(nodes) {
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (longPressTag(node) !== "a") {
        continue;
      }
      var url = longPressHttpUrl(node.getAttribute("href"));
      if (!url) {
        continue;
      }
      var text = longPressCollapse(node.textContent || "", 120);
      if (!text) {
        text = longPressCollapse(node.getAttribute("aria-label") || "", 120);
      }
      if (!text) {
        var nestedImg = null;
        try {
          nestedImg = node.querySelector("img[alt]");
        } catch (error) {
          nestedImg = null;
        }
        if (nestedImg) {
          text = longPressCollapse(nestedImg.getAttribute("alt"), 120);
        }
      }
      return { url: url, text: text, anchor: node };
    }
    return null;
  }

  function longPressDirectText(node) {
    if (!node || node.nodeType !== 1) {
      return "";
    }
    var tag = longPressTag(node);
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") {
      return "";
    }
    var own = "";
    for (var c = 0; c < node.childNodes.length; c++) {
      var child = node.childNodes[c];
      if (child && child.nodeType === 3) {
        own += child.nodeValue || "";
      }
    }
    return longPressCollapse(own, LONGPRESS_TEXT_MAX);
  }

  function longPressTextInfo(nodes) {
    var block = longPressFind(nodes, LONGPRESS_TEXT_SELECTOR);
    if (block) {
      var blockText = longPressCollapse(block.textContent || "", LONGPRESS_TEXT_MAX);
      if (blockText) {
        return { text: blockText, via: "text-block" };
      }
    }
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var tag = longPressTag(node);
      if (tag === "img" || tag === "video" || tag === "shreddit-player" || tag === "shreddit-player-2" || tag === "a") {
        continue;
      }
      var own = longPressDirectText(node);
      if (own) {
        return { text: own, via: "direct-text" };
      }
    }
    return null;
  }

  function longPressClassify(path) {
    var nodes = longPressPathElements(path || []);
    var ctx = longPressContext(nodes);
    var base = { kind: "other", url: ctx.url || "", postId: ctx.postId || "", videoUrl: "", text: "", via: "none" };
    if (!nodes.length) {
      return base;
    }
    if (longPressFind(nodes, LONGPRESS_OTHER_SELECTOR)) {
      return { kind: "other", url: ctx.url || "", postId: ctx.postId || "", videoUrl: "", text: "", via: "control" };
    }
    var video = longPressVideoInfo(nodes, ctx);
    if (video) {
      return {
        kind: "video",
        url: ctx.url || "",
        postId: ctx.postId || "",
        videoUrl: video.source || "",
        text: "",
        via: video.via
      };
    }
    var image = longPressImageInfo(nodes, ctx);
    var link = longPressLinkInfo(nodes);
    if (image) {
      if (link) {
        var imageAnchor = null;
        if (image.imageEl && image.imageEl.closest) {
          try {
            imageAnchor = image.imageEl.closest("a[href]");
          } catch (error) {
            imageAnchor = null;
          }
        }
        if (imageAnchor && imageAnchor === link.anchor && !longPressImageLikeUrl(link.url)) {
          /* A real link preview: the anchor points at an article, not at an
           * image, even though a preview image is inside it. */
          return {
            kind: "link",
            url: link.url,
            postId: ctx.postId || "",
            videoUrl: "",
            text: link.text || "",
            via: "anchor-over-image"
          };
        }
      }
      return {
        kind: "image",
        url: image.url,
        postId: ctx.postId || "",
        videoUrl: "",
        text: image.text || "",
        via: image.via
      };
    }
    if (link) {
      return {
        kind: "link",
        url: link.url,
        postId: ctx.postId || "",
        videoUrl: "",
        text: link.text || "",
        via: "anchor"
      };
    }
    if (ctx.post || ctx.comment) {
      var textInfo = longPressTextInfo(nodes);
      if (textInfo) {
        return {
          kind: "text",
          url: ctx.url || "",
          postId: ctx.postId || "",
          videoUrl: "",
          text: textInfo.text,
          via: textInfo.via
        };
      }
    }
    return base;
  }

  function longPressCancel(reason) {
    var pending = longPressPending;
    if (!pending) {
      return;
    }
    longPressPending = null;
    if (pending.timer) {
      window.clearTimeout(pending.timer);
      pending.timer = 0;
    }
  }

  function longPressFire(pending) {
    if (!pending || longPressPending !== pending) {
      return;
    }
    longPressPending = null;
    pending.timer = 0;
    var elapsed = Math.round(performance.now() - pending.startedAt);
    var result;
    try {
      result = longPressClassify(pending.path);
    } catch (error) {
      result = {
        kind: "other",
        url: "",
        postId: "",
        videoUrl: "",
        text: "",
        via: "classify-error",
        error: describeError(error)
      };
    }
    var payload = {
      action: "longpress.target",
      kind: result.kind || "other",
      url: result.url || "",
      postId: result.postId || "",
      videoUrl: result.videoUrl || "",
      text: result.text || ""
    };
    var safeText = payload.text.replace(/\s+/g, " ").replace(/"/g, "'").slice(0, 80);
    log(
      "longpress.target kind=" + payload.kind +
        " url=" + (payload.url || "-") +
        " postId=" + (payload.postId || "-") +
        " videoUrl=" + (payload.videoUrl ? payload.videoUrl.split("?")[0] : "-") +
        " text=" + (safeText ? '"' + safeText + '"' : "-") +
        " via=" + (result.via || "-") +
        " ms=" + elapsed
    );
    sendNative(payload).then(
      function (reply) {
        log("longpress.reply kind=" + payload.kind + " reply=" + safeJson(reply));
      },
      function (error) {
        logWarn("longpress.failed kind=" + payload.kind + " error=" + describeError(error));
      }
    );
  }

  function onLongPressStart(event) {
    longPressCancel("new-press");
    if (event.isPrimary === false) {
      return;
    }
    if (typeof event.button === "number" && event.button > 0) {
      return;
    }
    var target = event.target;
    if (!target || target.nodeType !== 1) {
      return;
    }
    var path = [];
    try {
      path = event.composedPath ? event.composedPath() : [target];
    } catch (error) {
      path = [target];
    }
    if (!path || !path.length) {
      path = [target];
    }
    var pending = {
      pointerId: event.pointerId,
      x: event.clientX || 0,
      y: event.clientY || 0,
      path: path,
      startedAt: performance.now(),
      timer: 0
    };
    pending.timer = window.setTimeout(function () {
      longPressFire(pending);
    }, LONGPRESS_MS);
    longPressPending = pending;
  }

  function onLongPressMove(event) {
    var pending = longPressPending;
    if (!pending) {
      return;
    }
    if (event.pointerId !== undefined && pending.pointerId !== undefined && event.pointerId !== pending.pointerId) {
      return;
    }
    var dx = Math.abs((event.clientX || 0) - pending.x);
    var dy = Math.abs((event.clientY || 0) - pending.y);
    if (dx > LONGPRESS_SLOP || dy > LONGPRESS_SLOP) {
      longPressCancel("move");
    }
  }

  function onLongPressEnd(event) {
    var pending = longPressPending;
    if (!pending) {
      return;
    }
    if (event && event.pointerId !== undefined && pending.pointerId !== undefined && event.pointerId !== pending.pointerId) {
      return;
    }
    longPressCancel(event && event.type === "pointercancel" ? "pointercancel" : "pointerup");
  }

  function startLongPressTargetReporter() {
    document.addEventListener("pointerdown", onLongPressStart, { capture: true, passive: true });
    document.addEventListener("pointermove", onLongPressMove, { capture: true, passive: true });
    document.addEventListener("pointerup", onLongPressEnd, true);
    document.addEventListener("pointercancel", onLongPressEnd, true);
    var cancelScrolling = function () {
      longPressCancel("scroll");
    };
    window.addEventListener("scroll", cancelScrolling, { capture: true, passive: true });
    document.addEventListener("scroll", cancelScrolling, { capture: true, passive: true });
    window.addEventListener("blur", function () {
      longPressCancel("blur");
    });
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        longPressCancel("hidden");
      }
    });
    document.addEventListener("dragstart", function () {
      longPressCancel("drag");
    }, true);
  }

  /* --- marker badge and native probe ------------------------------------- */

  /* Debug only: prove that taps reach injected DOM, and show what they hit.
   * M3c's injected user-menu row depends on the same path. */
  function startClickLogging() {
    if (!state.debug) {
      return;
    }
    document.addEventListener(
      "click",
      function (event) {
        var target = event.target;
        if (!target || target.nodeType !== 1) {
          log("click target=" + (target ? String(target.nodeType) : "null"));
          return;
        }
        log("click tag=" + target.tagName.toLowerCase() + " id=" + (target.id || "-") + " path=" + cssPath(target));
      },
      true
    );
  }

  function ensureMarker() {
    if (!SHOW_MARKER) {
      return;
    }
    if (!document.body) {
      return;
    }
    if (document.getElementById(MARKER_ID)) {
      return;
    }
    var marker = document.createElement("div");
    marker.id = MARKER_ID;
    marker.setAttribute("data-butter-version", VERSION);
    marker.setAttribute("data-butter-debug", state.debug ? "1" : "0");
    marker.setAttribute(
      "title",
      "Butter skin " + VERSION + (state.debug ? " (debug: tap for the settings bridge probe)" : "")
    );
    marker.textContent = "butter " + VERSION;
    if (state.debug) {
      marker.setAttribute("role", "button");
      marker.addEventListener("click", onMarkerClick);
    }
    document.body.appendChild(marker);
    state.markerEl = marker;
    log("marker injected version=" + VERSION + " debug=" + (state.debug ? "1" : "0"));
  }

  function onMarkerClick(event) {
    event.preventDefault();
    event.stopPropagation();
    log("marker click -> native probe type=open_app_settings");
    sendNative({ type: "open_app_settings", source: "marker", debug: true }).then(
      function (reply) {
        log("bridge ok type=open_app_settings reply=" + safeJson(reply));
      },
      function (error) {
        logWarn("bridge failed type=open_app_settings error=" + describeError(error));
      }
    );
  }

  function safeJson(value) {
    try {
      return JSON.stringify(value);
    } catch (error) {
      return String(value);
    }
  }

  /* --- boot --------------------------------------------------------------- */

  function applyRules(rawRules) {
    state.rules = rawRules;
    state.compiled = compileRules(rawRules);
    state.css = buildCss(state.compiled);
    log(
      "rules loaded count=" + state.compiled.length +
        " ids=" + state.compiled.map(function (entry) { return entry.id; }).join(",")
    );
    whenDocumentElement(function () {
      ensureRulesStyle();
      markMatches(document.documentElement);
      guardMedia(document.documentElement);
      sweepDiagLogGalleries(document.documentElement);
      hideInstallSheet();
    });
    ensureMarker();
  }

  function boot() {
    state.debug = readDebugFlag();
    state.sweepDiag = readSweepDiagFlag();
    state.galleryDiag = readGalleryDiagFlag();
    log("skin " + VERSION + " boot debug=" + (state.debug ? "1" : "0") + " url=" + window.location.href);
    if (state.sweepDiag) {
      log("sweep.diag enabled window=" + SWEEP_DIAG_WINDOW_MS + "ms");
    }
    if (state.galleryDiag) {
      log("gallery.diag enabled");
    }

    startObserver();
    startCardRenderer();
    startClickLogging();
    startCommentMediaTrigger();
    startGallerySweep();
    startInlineVideo();
    startSurfaceMediaTrigger();
    startCommentGifAutoplay();
    document.addEventListener("click", onGalleryClick, true);
    startVideoPlayerTrigger();
    startPostOverlayTrigger();
    startLongPressTargetReporter();
    schedulePanelChecks();
    pollSettings();
    window.setInterval(function () {
      if (!document.hidden) {
        pollSettings();
      }
    }, 2000);
    document.addEventListener(
      "visibilitychange",
      function () {
        if (!document.hidden) {
          pollSettings();
        }
      },
      false
    );
    scheduleMenuInjection();
    startScrollRestoration();
    startSheetTracking();
    startOverlayReporting();
    scheduleMediaProbe();

    loadRules().then(
      function (rawRules) {
        applyRules(rawRules);
        /* The panel can render after the first paint (or fill its text later),
         * so sweep the finished DOM a few times while discovery is on. */
        if (state.debug) {
          [1500, 5000, 12000].forEach(function (delayMs) {
            window.setTimeout(function () {
              discoverySweep();
              ensureRulesStyle();
              ensureMarker();
            }, delayMs);
          });
        }
      },
      function (error) {
        logWarn("rules load failed: " + describeError(error));
        /* cleanup.css and the marker still work without rules.json. */
        ensureMarker();
      }
    );

    window.addEventListener(
      "pageshow",
      function () {
        ensureRulesStyle();
        ensureMarker();
        hideInstallSheet();
        releaseScrollLock();
        scheduleMenuInjection();
        reportOverlayStateNow();
        reportAtTop();
        /* Re-assert the text scale: a bfcache restore keeps the marker, a
         * fresh document does not have it until the next get_settings poll. */
        applyFontScale(state.settings.fontSize, state.settings.fontScale);
        logFontProbe("pageshow");
        logMediaProbe("pageshow");
        pollSettings();
      },
      false
    );
  }

  /* --- navigation helpers: scroll restoration + overlay state (M5) -------- */

  /* Scroll restoration across back/forward. The history key is Reddit's own
   * state key when present, otherwise a path+length fallback; the position is
   * kept per entry in sessionStorage. Reddit re-renders the feed after a back
   * navigation, so the restore retries briefly until the scroll position
   * sticks. The lightbox manages its own position and is skipped. */
  var SCROLL_PREFIX = "butter.scroll.";
  var SCROLL_URL_PREFIX = "butter.scroll.url.";
  var SCROLL_ANCHOR_PREFIX = "butter.scroll.anchor.";
  var SCROLL_ANCHOR_URL_PREFIX = "butter.scroll.anchor.url.";
  var SCROLL_PENDING_KEY = "butter.scroll.pending";
  var scrollSaveTimer = 0;
  var scrollRestoreAttempts = [0, 150, 400, 900, 1600, 2400];
  var restoredThisLoad = false;
  var maxScrollYSeen = 0;

  function scrollStorageKey() {
    try {
      var state = window.history.state;
      if (state && typeof state.key === "string" && state.key) {
        return state.key;
      }
    } catch (error) {
      /* fall through to the URL fallback */
    }
    return (
      window.location.pathname +
      window.location.search +
      "#" +
      window.history.length
    );
  }

  function scrollUrlKey() {
    return window.location.pathname + window.location.search;
  }

  function urlKeyForHref(href) {
    try {
      var url = new URL(href, window.location.href);
      if (url.origin !== window.location.origin) {
        return "";
      }
      return url.pathname + url.search;
    } catch (error) {
      return "";
    }
  }

  function postTitleElement(post) {
    if (!post || !post.querySelector) {
      return null;
    }
    var selectors = ['[slot="title"]', 'a[data-testid="post-title"]', "h1", "h2", "h3"];
    for (var i = 0; i < selectors.length; i++) {
      var match = null;
      try {
        match = post.querySelector(selectors[i]);
      } catch (error) {
        match = null;
      }
      if (match && (match.textContent || "").trim()) {
        return match;
      }
    }
    var candidates;
    try {
      candidates = post.querySelectorAll('a, h1, h2, h3, [role="heading"]');
    } catch (error) {
      return null;
    }
    for (var c = 0; c < candidates.length; c++) {
      if ((candidates[c].textContent || "").trim().length > 8) {
        return candidates[c];
      }
    }
    return null;
  }

  function titleSnippet(element) {
    if (!element) {
      return "";
    }
    return (element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
  }

  /* The first post that is actually on screen. Its id + viewport offset is the
   * invariant that survives Reddit re-ranking the feed on a back navigation
   * (pixel scroll alone lands on different posts). The offset is taken from the
   * post's TITLE when one exists, so the visible top title is the anchored one
   * even when the post container starts above the viewport. */
  function findTopVisiblePost() {
    var posts;
    try {
      posts = document.querySelectorAll("shreddit-post");
    } catch (error) {
      return null;
    }
    var viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    for (var i = 0; i < posts.length; i++) {
      var post = posts[i];
      var rect = post.getBoundingClientRect();
      if (rect.bottom <= 0 || (viewportHeight && rect.top >= viewportHeight)) {
        continue;
      }
      var id = post.id || "";
      if (!id) {
        var overflow = post.querySelector("shreddit-post-overflow-menu[post-id]");
        id = overflow ? overflow.getAttribute("post-id") || "" : "";
      }
      if (!id) {
        continue;
      }
      var title = postTitleElement(post);
      if (title) {
        var titleRect = title.getBoundingClientRect();
        if (titleRect.height > 0) {
          return {
            id: id,
            offset: Math.round(titleRect.top),
            y: Math.round(window.scrollY || 0),
            kind: "title",
            title: titleSnippet(title)
          };
        }
      }
      return {
        id: id,
        offset: Math.round(rect.top),
        y: Math.round(window.scrollY || 0),
        kind: "post"
      };
    }
    return null;
  }

  function readPendingRestore() {
    try {
      var raw = window.sessionStorage.getItem(SCROLL_PENDING_KEY);
      if (!raw) {
        return null;
      }
      var pending = JSON.parse(raw);
      if (!pending || typeof pending.url !== "string") {
        return null;
      }
      return pending;
    } catch (error) {
      return null;
    }
  }

  function clearPendingRestore() {
    try {
      window.sessionStorage.removeItem(SCROLL_PENDING_KEY);
    } catch (error) {
      /* storage unavailable */
    }
  }

  function pendingMatchesCurrentUrl() {
    var pending = readPendingRestore();
    return !!pending && pending.url === scrollUrlKey();
  }

  function saveScrollNow(reason) {
    /* A back/forward restore is in flight across Reddit's double document load.
     * The transient first document must not overwrite the good anchor with the
     * top-of-feed position. */
    if (pendingMatchesCurrentUrl()) {
      if (reason && reason !== "throttle") {
        log("scroll save skipped reason=pending");
      }
      return;
    }
    /* Reddit resets the scroll to 0 before unloading on back. Unload-time saves
     * at the top must not replace a deeper saved anchor; a real user scroll to
     * the top is still saved by the debounced/pointerdown save paths. */
    if (
      (reason === "pagehide" || reason === "beforeunload" || reason === "hidden") &&
      (window.scrollY || 0) <= 2 &&
      maxScrollYSeen > 100
    ) {
      log("scroll save skipped reason=top-reset maxY=" + Math.round(maxScrollYSeen));
      return;
    }
    var position = String(Math.round(window.scrollY || 0));
    var anchor = findTopVisiblePost();
    try {
      var historyKey = scrollStorageKey();
      var urlKey = scrollUrlKey();
      window.sessionStorage.setItem(SCROLL_PREFIX + historyKey, position);
      window.sessionStorage.setItem(SCROLL_URL_PREFIX + urlKey, position);
      if (anchor) {
        var payload = JSON.stringify(anchor);
        window.sessionStorage.setItem(SCROLL_ANCHOR_PREFIX + historyKey, payload);
        window.sessionStorage.setItem(SCROLL_ANCHOR_URL_PREFIX + urlKey, payload);
      }
    } catch (error) {
      /* storage unavailable (private mode or a page that blocks it) */
    }
    /* One line per navigation save (pagehide/hidden), never per scroll. */
    if (anchor && reason && reason !== "throttle") {
      log(
        "scroll save anchor=" + anchor.id +
          " kind=" + (anchor.kind || "post") +
          " offset=" + anchor.offset +
          " y=" + anchor.y +
          (anchor.title ? " title=" + JSON.stringify(anchor.title) : "") +
          " reason=" + reason
      );
    }
  }

  function scheduleScrollSave() {
    /* Idle debounce: save once the user has stopped scrolling, well before any
     * tap navigation can reset the page. */
    if (scrollSaveTimer) {
      window.clearTimeout(scrollSaveTimer);
    }
    scrollSaveTimer = window.setTimeout(function () {
      scrollSaveTimer = 0;
      saveScrollNow("throttle");
    }, 250);
  }

  function savedScrollFor(key, prefix) {
    try {
      var raw = window.sessionStorage.getItem((prefix || SCROLL_PREFIX) + key);
      if (raw === null) {
        return -1;
      }
      var value = parseInt(raw, 10);
      return isNaN(value) ? -1 : value;
    } catch (error) {
      return -1;
    }
  }

  function savedAnchorFor(key, prefix) {
    try {
      var raw = window.sessionStorage.getItem((prefix || SCROLL_ANCHOR_PREFIX) + key);
      if (!raw) {
        return null;
      }
      var anchor = JSON.parse(raw);
      if (!anchor || typeof anchor.id !== "string" || typeof anchor.offset !== "number") {
        return null;
      }
      return anchor;
    } catch (error) {
      return null;
    }
  }

  function anchorPrefixFor(prefix) {
    return prefix === SCROLL_URL_PREFIX ? SCROLL_ANCHOR_URL_PREFIX : SCROLL_ANCHOR_PREFIX;
  }

  function navigationTypeIsBackForward() {
    try {
      var entries = window.performance.getEntriesByType("navigation");
      if (entries && entries.length && entries[0].type) {
        return entries[0].type === "back_forward";
      }
      if (window.performance.navigation) {
        return window.performance.navigation.type === 2;
      }
    } catch (error) {
      /* fall through */
    }
    return false;
  }

  /* Restores the saved position with the retry loop Reddit's re-render needs.
   * Anchor first: find the saved post again and put its viewport offset back
   * where it was (posts mount late, so this may only work on attempt 3+). If
   * the post never appears, fall back to the saved pixel offset with an
   * explicit log. [source] is only for the log line: history or url. */
  var stabilityTimer = 0;

  function stopScrollStabilization() {
    if (stabilityTimer) {
      window.clearInterval(stabilityTimer);
      stabilityTimer = 0;
    }
  }

  /* Reddit can hydrate/re-render right after the restore and throw the offset
   * away. Pin the anchor for a short window, then log the settled position. */
  function startScrollStabilization(anchor) {
    stopScrollStabilization();
    if (!anchor || typeof anchor.id !== "string") {
      return;
    }
    var startedAt = Date.now();
    var reapplies = 0;
    var windowMs = 3500;
    stabilityTimer = window.setInterval(function () {
      if (Date.now() - startedAt >= windowMs) {
        window.clearInterval(stabilityTimer);
        stabilityTimer = 0;
        log(
          "scroll restore settled anchor=" + anchor.id +
            " kind=" + (anchor.kind || "post") +
            " offset=" + anchor.offset +
            " y=" + Math.round(window.scrollY || 0) +
            " reapply=" + reapplies
        );
        return;
      }
      var element = anchorTargetElement(anchor);
      if (!element) {
        return;
      }
      var rect = element.getBoundingClientRect();
      if (Math.abs(rect.top - anchor.offset) > 8) {
        var desired = Math.round((window.scrollY || 0) + rect.top - anchor.offset);
        try {
          window.scrollTo(0, Math.max(0, desired));
        } catch (error) {
          return;
        }
        reapplies++;
        log(
          "scroll restore reapply=" + reapplies + " anchor=" + anchor.id +
            " kind=" + (anchor.kind || "post") +
            " offset=" + anchor.offset +
            " y=" + Math.round(window.scrollY || 0)
        );
      }
    }, 250);
  }

  function anchorTargetElement(anchor) {
    if (!anchor || typeof anchor.id !== "string") {
      return null;
    }
    var post = document.getElementById(anchor.id);
    if (!post) {
      try {
        post = document.querySelector('shreddit-post[id="' + anchor.id + '"]');
      } catch (error) {
        post = null;
      }
    }
    if (!post) {
      return null;
    }
    if (anchor.kind === "title") {
      var title = postTitleElement(post);
      if (title) {
        return title;
      }
      /* Title node can be replaced during a re-render; the post is still a
       * usable fallback only if the saved offset was post-based. */
      return null;
    }
    return post;
  }

  function restoreWithValues(anchor, pixelTarget, source, fromPending, resumeTag) {
    if (restoredThisLoad) {
      return false;
    }
    if (/lightbox/i.test(window.location.hash || "")) {
      return false;
    }
    if (!anchor && pixelTarget <= 0) {
      return false;
    }
    restoredThisLoad = true;
    stopScrollStabilization();
    var attempt = 0;
    var anchorMissing = anchor ? 0 : 1;
    var pendingFlag = fromPending ? 1 : 0;
    var pendingResume = pendingFlag && resumeTag ? " resumed=" + resumeTag : "";

    function finish() {
      if (fromPending) {
        clearPendingRestore();
      }
    }

    function anchorElement() {
      return anchorTargetElement(anchor);
    }

    function pixelRestore(attemptsUsed) {
      if (pixelTarget <= 0) {
        log(
          "scroll restore none anchorMissing=" + anchorMissing +
            " attempts=" + attemptsUsed + " source=" + source +
            " pending=" + pendingFlag + pendingResume
        );
        finish();
        return;
      }
      try {
        window.scrollTo(0, pixelTarget);
      } catch (error) {
        /* engine refused the scroll */
      }
      log(
        "scroll restore pixel y=" + pixelTarget +
          " final=" + Math.round(window.scrollY || 0) +
          " anchorMissing=" + anchorMissing +
          " attempts=" + attemptsUsed + " source=" + source +
          " pending=" + pendingFlag
      );
      finish();
    }

    if (!anchor) {
      pixelRestore(1);
      return true;
    }

    function check() {
      attempt++;
      var element = anchorElement();
      if (element) {
        var rect = element.getBoundingClientRect();
        if (Math.abs(rect.top - anchor.offset) <= 6) {
          log(
            "scroll restore anchor=" + anchor.id +
              " kind=" + (anchor.kind || "post") +
              " offset=" + anchor.offset +
              " y=" + Math.round(window.scrollY || 0) +
              " attempts=" + attempt + " source=" + source +
              " pending=" + pendingFlag + pendingResume
          );
          startScrollStabilization(anchor);
          finish();
          return;
        }
        var desired = Math.round((window.scrollY || 0) + rect.top - anchor.offset);
        try {
          window.scrollTo(0, Math.max(0, desired));
        } catch (error) {
          /* engine refused the scroll; retry loop below still runs */
        }
        var rectAfter = element.getBoundingClientRect();
        if (Math.abs(rectAfter.top - anchor.offset) <= 6) {
          log(
            "scroll restore anchor=" + anchor.id +
              " kind=" + (anchor.kind || "post") +
              " offset=" + anchor.offset +
              " y=" + Math.round(window.scrollY || 0) +
              " attempts=" + attempt + " source=" + source +
              " pending=" + pendingFlag + pendingResume
          );
          startScrollStabilization(anchor);
          finish();
          return;
        }
      } else {
        anchorMissing = 1;
      }
      if (attempt < scrollRestoreAttempts.length) {
        window.setTimeout(check, scrollRestoreAttempts[attempt]);
        return;
      }
      pixelRestore(attempt);
    }

    window.setTimeout(check, scrollRestoreAttempts[0]);
    return true;
  }

  function restoreScrollForKey(key, prefix, source) {
    var pixelTarget = savedScrollFor(key, prefix);
    var anchor = savedAnchorFor(key, anchorPrefixFor(prefix));
    restoreWithValues(anchor, pixelTarget, source, false);
  }

  /* Persist the target before starting a back/forward restore: the first feed
   * document can be replaced before its retries mount the post, and its
   * pagehide then overwrites the URL-keyed entry with top-of-feed. */
  function persistPendingRestore() {
    var urlKey = scrollUrlKey();
    var anchor = savedAnchorFor(urlKey, SCROLL_ANCHOR_URL_PREFIX);
    var pixelTarget = savedScrollFor(urlKey, SCROLL_URL_PREFIX);
    if (!anchor && pixelTarget <= 0) {
      return;
    }
    /* A stale top anchor paired with a deep pixel was one of qa's failure
     * shapes; the anchor is the invariant, so use its scroll position. */
    if (
      anchor &&
      typeof anchor.y === "number" &&
      Math.abs(anchor.y - pixelTarget) > 8
    ) {
      log(
        "scroll pending coherent anchorY=" + anchor.y +
          " pixel=" + pixelTarget
      );
      pixelTarget = anchor.y;
    }
    try {
      window.sessionStorage.setItem(
        SCROLL_PENDING_KEY,
        JSON.stringify({
          url: urlKey,
          anchor: anchor,
          pixel: pixelTarget,
          origin: "back",
          createdAt: Date.now()
        })
      );
      log(
        "scroll pending saved url=" + urlKey +
          " anchor=" + (anchor ? anchor.id : "none") +
          " pixel=" + pixelTarget
      );
    } catch (error) {
      /* storage unavailable */
    }
  }

  function tryPendingRestore(allowNavigateContinuation) {
    var pending = readPendingRestore();
    if (!pending) {
      return false;
    }
    if (pending.url !== scrollUrlKey()) {
      clearPendingRestore();
      log("scroll pending cleared reason=url-mismatch");
      return false;
    }
    var age = typeof pending.createdAt === "number"
      ? Date.now() - pending.createdAt
      : Infinity;
    var isBackContinuation =
      allowNavigateContinuation &&
      pending.origin === "back" &&
      age >= 0 &&
      age < 15000;
    if (!isBackContinuation) {
      /* Only a narrow continuation of a pending back restore may resume on a
       * document that reports navigate/reload; everything else is forward. */
      clearPendingRestore();
      log("scroll pending cleared reason=forward");
      return false;
    }
    var pixelTarget = typeof pending.pixel === "number" ? pending.pixel : -1;
    var anchor = pending.anchor && typeof pending.anchor.id === "string"
      ? pending.anchor
      : null;
    var resumeTag = allowNavigateContinuation ? "navigate" : "";
    var started = restoreWithValues(anchor, pixelTarget, "url", true, resumeTag);
    if (!started) {
      /* Something already restored in this document; the pending entry is done. */
      clearPendingRestore();
    }
    return started;
  }

  function restoreScrollForHistory() {
    var key = scrollStorageKey();
    var target = savedScrollFor(key, SCROLL_PREFIX);
    var anchor = savedAnchorFor(key, SCROLL_ANCHOR_PREFIX);
    if (target > 0 || anchor) {
      restoreScrollForKey(key, SCROLL_PREFIX, "history");
      return;
    }
    /* SPA entries can change their history key; the URL entry is the fallback. */
    restoreScrollForKey(scrollUrlKey(), SCROLL_URL_PREFIX, "history");
  }

  /* Back/forward across a FULL document load: pageshow.persisted is false, the
   * history key changes (history.length resets), so the URL-keyed entry is the
   * only thing that survives. Detection: PerformanceNavigationTiming type
   * back_forward, or a same-origin referrer that has a saved entry. */
  function maybeRestoreAfterLoad(persisted) {
    if (restoredThisLoad || /lightbox/i.test(window.location.hash || "")) {
      return;
    }
    var backForward = navigationTypeIsBackForward();
    var pending = readPendingRestore();
    if (pending) {
      if (pending.url !== scrollUrlKey()) {
        clearPendingRestore();
        log("scroll pending cleared reason=url-mismatch");
      } else if (persisted || backForward) {
        if (tryPendingRestore(false)) {
          return;
        }
      } else if (tryPendingRestore(true)) {
        /* Reddit's second document of a back navigation can report navigate;
         * the narrow continuation resumes the unclaimed back restore once. */
        return;
      }
    }
    /* Back/forward wins over the referrer: restore the CURRENT URL's saved
     * values, exactly as before the referrer hint was added. */
    if (persisted || backForward) {
      log(
        "scroll restore branch persisted=" + (persisted ? "1" : "0") +
          " backForward=" + (backForward ? "1" : "0") +
          " referrerSaved=0"
      );
      persistPendingRestore();
      restoreScrollForKey(scrollUrlKey(), SCROLL_URL_PREFIX, "url");
      return;
    }
    var referrerKey = document.referrer ? urlKeyForHref(document.referrer) : "";
    var referrerSaved = referrerKey
      ? (savedScrollFor(referrerKey, SCROLL_URL_PREFIX) > 0 ||
          !!savedAnchorFor(referrerKey, SCROLL_ANCHOR_URL_PREFIX))
      : false;
    if (referrerSaved) {
      /* Referrer is only a detection hint; never copy the referrer page's
       * anchor/pixel onto this page. */
      log(
        "scroll restore branch persisted=" + (persisted ? "1" : "0") +
          " backForward=" + (backForward ? "1" : "0") +
          " referrerSaved=1 source=referrer"
      );
      persistPendingRestore();
      restoreScrollForKey(scrollUrlKey(), SCROLL_URL_PREFIX, "referrer");
    }
  }

  var lastAtTop = null;

  function reportAtTop() {
    var atTop = (window.scrollY || 0) <= 2;
    if (atTop === lastAtTop) {
      return;
    }
    lastAtTop = atTop;
    log("at_top value=" + (atTop ? "1" : "0"));
    sendNative({ type: "at_top", atTop: atTop }).then(
      function () {},
      function () {}
    );
  }

  function startScrollRestoration() {
    window.addEventListener(
      "scroll",
      function () {
        maxScrollYSeen = Math.max(maxScrollYSeen, Math.round(window.scrollY || 0));
        scheduleScrollSave();
        reportAtTop();
      },
      { passive: true }
    );
    window.addEventListener("popstate", function () {
      restoreScrollForHistory();
      updateLightboxState();
      reportOverlayStateNow();
    });
    window.addEventListener("hashchange", function () {
      updateLightboxState();
      reportOverlayStateNow();
    });
    window.addEventListener("pageshow", function (event) {
      maybeRestoreAfterLoad(event.persisted);
    });
    /* Unload: cancel any debounce armed by Reddit's scroll reset so it cannot
     * write y=0 after the top-reset guard has kept the deeper anchor. */
    function cancelScheduledScrollSave() {
      if (scrollSaveTimer) {
        window.clearTimeout(scrollSaveTimer);
        scrollSaveTimer = 0;
      }
    }
    window.addEventListener("pagehide", function () {
      cancelScheduledScrollSave();
      saveScrollNow("pagehide");
    });
    window.addEventListener("beforeunload", function () {
      cancelScheduledScrollSave();
      saveScrollNow("beforeunload");
    });
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        cancelScheduledScrollSave();
        saveScrollNow("hidden");
      }
    });
    window.setTimeout(function () {
      maybeRestoreAfterLoad(false);
    }, 350);
    /* An abandoned back must not pin a stale position: any real user scroll
     * input clears the pending restore. */
    function clearPendingOnUserScroll() {
      stopScrollStabilization();
      if (readPendingRestore()) {
        clearPendingRestore();
      }
    }
    window.addEventListener("wheel", clearPendingOnUserScroll, { passive: true });
    window.addEventListener("touchmove", clearPendingOnUserScroll, { passive: true });
    document.addEventListener(
      "pointerdown",
      function () {
        stopScrollStabilization();
      },
      true
    );

    /* Save the anchor before a tap can navigate away, and never let a pending
     * back restore leak into a new forward navigation. */
    function isPostNavigationTarget(target) {
      if (!target || !target.closest) {
        return false;
      }
      try {
        return !!target.closest(
          'a[href*="/comments/"], shreddit-post a, a[slot="full-post-link"], ' +
            'a[data-testid="post-title"]'
        );
      } catch (error) {
        return false;
      }
    }

    document.addEventListener(
      "pointerdown",
      function (event) {
        if (!isPostNavigationTarget(event.target)) {
          return;
        }
        clearPendingRestore();
        saveScrollNow("pointerdown");
      },
      true
    );
    document.addEventListener(
      "keydown",
      function (event) {
        if (event.key !== "Enter" || !isPostNavigationTarget(event.target)) {
          return;
        }
        clearPendingRestore();
        saveScrollNow("pointerdown");
      },
      true
    );
    document.addEventListener(
      "click",
      function (event) {
        if (isPostNavigationTarget(event.target)) {
          clearPendingRestore();
        }
      },
      true
    );
    window.setTimeout(reportAtTop, 800);
  }

  /* Overlay state for the native back handling. Reddit renders its sheets in
   * open light DOM (the visible Options sheet is the exception: it is closed
   * shadow, so it is reported through body.rpl-scroll-lock when nothing else
   * matches). Only changes are sent, so the native side gets an event, not a
   * poll. */
  var lastOverlaySignature = null;
  var overlayReportTimer = 0;

  function elementVisible(element) {
    if (!element || !element.getClientRects) {
      return false;
    }
    try {
      if (element.getClientRects().length === 0) {
        return false;
      }
      var rect = element.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) {
        return false;
      }
      var style = window.getComputedStyle(element);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.opacity === "0" ||
        style.pointerEvents === "none"
      ) {
        return false;
      }
      if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true") {
        return false;
      }
      if (element.inert === true) {
        return false;
      }
      if (element.closest('[aria-hidden="true"], [hidden], [inert]')) {
        return false;
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  function insideLightbox(element) {
    try {
      return !!element.closest("shreddit-media-lightbox");
    } catch (error) {
      return false;
    }
  }

  /* Reddit's Options/share sheets are closed-shadow with no useful light-DOM
   * state (device diagnostics: the trigger has no aria-haspopup/aria-expanded,
   * the rpl-* hosts keep rect 0 and no open/visible attribute even while the
   * sheet is on screen, and body.rpl-scroll-lock clears ~2 s after opening
   * while the sheet stays). The one reliable signal is the trigger click, so
   * the sheet state is tracked from it and cleared on Escape, a close control,
   * a click outside the sheet, or a navigation. */
  var sheetState = { open: false, kind: null, at: 0 };

  function setSheetState(open, kind) {
    if (sheetState.open === open && sheetState.kind === kind) {
      return;
    }
    sheetState = { open: open, kind: open ? kind : null, at: Date.now() };
    reportOverlayStateNow();
  }

  function isHeaderTrigger(element) {
    try {
      return !!element.closest(
        "shreddit-header-small, shreddit-header-large, header, #hui-user-drawer-bottom-sheet"
      );
    } catch (error) {
      return false;
    }
  }

  function startSheetTracking() {
    document.addEventListener(
      "click",
      function (event) {
        var target = event.target;
        if (!target || !target.closest) {
          return;
        }
        var trigger = target.closest('button, [role="button"]');
        if (!trigger) {
          return;
        }
        var label = (trigger.getAttribute("aria-label") || "").toLowerCase();
        if (label.indexOf("open user actions") !== -1) {
          if (isHeaderTrigger(trigger)) {
            setSheetState(true, "dialog");
          } else {
            setSheetState(true, "options_sheet");
          }
          return;
        }
        if (label.indexOf("share") !== -1) {
          setSheetState(true, "share_sheet");
          return;
        }
        if (sheetState.open) {
          var closeish = target.closest(
            'button[aria-label*="close" i], [data-testid*="close" i], [aria-label*="backdrop" i]'
          );
          /* A click that is not on a sheet row dismisses the sheet in Reddit
           * (backdrop/X). Clicks inside the sheet are ignored. */
          if (closeish || !target.closest('rpl-dialog-sheet, rpl-bottom-sheet, [role="dialog"]')) {
            setSheetState(false, null);
          }
        }
      },
      true
    );
    document.addEventListener(
      "keydown",
      function (event) {
        if (event.key === "Escape" || event.key === "Esc") {
          setSheetState(false, null);
        }
      },
      true
    );
    window.addEventListener("popstate", function () {
      setSheetState(false, null);
    });
  }

  /* Reddit's post Options/share sheets are closed-shadow: their content is not
   * reachable, but the trigger button is light DOM and carries
   * aria-haspopup + aria-expanded="true" while its sheet is open (t10). This is
   * the primary signal for those sheets; the visible-sheet scan below remains
   * for the account drawer and any light-DOM dialogs. */
  function triggerOverlayKind() {
    var triggers;
    try {
      triggers = document.querySelectorAll(
        '[aria-haspopup][aria-expanded="true"], [aria-expanded="true"][aria-controls]'
      );
    } catch (error) {
      return null;
    }
    for (var i = 0; i < triggers.length; i++) {
      var trigger = triggers[i];
      if (!elementVisible(trigger)) {
        continue;
      }
      var label = (
        (trigger.getAttribute("aria-label") || "") + " " + (trigger.textContent || "")
      ).toLowerCase();
      if (label.indexOf("user actions") !== -1 || label.indexOf("account") !== -1) {
        return "dialog";
      }
      if (label.indexOf("share") !== -1) {
        return "share_sheet";
      }
      return "options_sheet";
    }
    return null;
  }

  function detectOverlay() {
    if (sheetState.open) {
      return { open: true, kind: sheetState.kind || "options_sheet" };
    }
    var lightbox = document.querySelector("shreddit-media-lightbox");
    /* Only the marker (fullscreen geometry + real media content) means the
     * lightbox is open; the element alone also exists behind the account
     * drawer and must not report a lightbox overlay (t19). */
    if (lightbox && lightbox.getAttribute("data-butter-lightbox") === "open") {
      return { open: true, kind: "lightbox" };
    }

    var triggerKind = triggerOverlayKind();
    if (triggerKind) {
      return { open: true, kind: triggerKind };
    }

    var sheets = document.querySelectorAll(
      'rpl-dialog-sheet, rpl-bottom-sheet, [role="dialog"], #hui-user-drawer-bottom-sheet'
    );
    for (var i = 0; i < sheets.length; i++) {
      var sheet = sheets[i];
      if (!elementVisible(sheet) || insideLightbox(sheet)) {
        continue;
      }
      var text = (sheet.textContent || "").toLowerCase();
      if (text.indexOf("log out") !== -1 || text.indexOf("view profile") !== -1) {
        return { open: true, kind: "dialog" };
      }
      if (text.indexOf("report") !== -1 || text.indexOf("options") !== -1) {
        return { open: true, kind: "options_sheet" };
      }
      if (text.indexOf("share") !== -1) {
        return { open: true, kind: "share_sheet" };
      }
      return { open: true, kind: "dialog" };
    }

    var menus = document.querySelectorAll(
      'shreddit-post-overflow-menu [role="menu"], faceplate-dropdown-menu, rpl-dropdown-menu'
    );
    for (var m = 0; m < menus.length; m++) {
      if (elementVisible(menus[m]) && !insideLightbox(menus[m])) {
        return { open: true, kind: "options_sheet" };
      }
    }

    /* body.rpl-scroll-lock alone is not an overlay: Reddit often leaves it set
     * after navigation, which caused a phantom dialog on post pages (t10). */
    return { open: false, kind: null };
  }

  /* The lightbox element lives in the DOM while closed, and Reddit sets
   * body.rpl-scroll-lock for the account drawer too. The CSS keys its
   * fullscreen takeover on these two markers, which only exist while the
   * lightbox is actually visible (t19: the old rpl-scroll-lock gate painted a
   * black fixed layer over the account drawer). */
  function updateLightboxState() {
    var lightbox = document.querySelector("shreddit-media-lightbox");
    if (!lightbox) {
      return;
    }
    /* The lightbox element exists in the feed DOM too (it wraps post media), so
     * visibility alone is not enough: the open lightbox covers the viewport.
     * Requiring that geometry keeps the drawer and feed from ever being painted
     * over, and the marker is removed as soon as the element hides on close. */
    /* Reddit marks the open media lightbox with #lightbox in the URL (verified
     * on device: tap -> .../#lightbox, close -> no fragment). That is the only
     * signal that is both reliable and drawer-safe: the element itself also
     * exists while closed, and its container can be zero-height before our CSS
     * applies, which made the geometry gate under-trigger and the CSS never
     * applied (t19b regression). */
    var open = /lightbox/i.test(window.location.hash || "");
    var marked = lightbox.getAttribute("data-butter-lightbox") === "open";
    if (open === marked) {
      return;
    }
    if (open) {
      lightbox.setAttribute("data-butter-lightbox", "open");
    } else {
      lightbox.removeAttribute("data-butter-lightbox");
    }
    if (document.body) {
      document.body.classList.toggle("butter-lightbox-open", open);
    }
    var rectText = "";
    try {
      var r = lightbox.getBoundingClientRect();
      rectText = " rect=" + Math.round(r.width) + "x" + Math.round(r.height) +
        " viewport=" + window.innerWidth + "x" + window.innerHeight;
    } catch (error) {
      rectText = "";
    }
    log("lightbox state open=" + (open ? "1" : "0") + rectText);
  }

  var pendingOverlaySignature = null;
  var pendingOverlayCount = 0;

  function reportOverlayStateNow() {
    updateLightboxState();
    var state = detectOverlay();
    var signature = state.open ? state.kind : "closed";
    if (signature === lastOverlaySignature) {
      pendingOverlaySignature = null;
      pendingOverlayCount = 0;
      return;
    }
    if (state.open) {
      /* A single transient frame is not an overlay: require it to survive two
       * polls (Reddit creates and removes sheets during hydration). */
      if (pendingOverlaySignature === signature) {
        pendingOverlayCount++;
      } else {
        pendingOverlaySignature = signature;
        pendingOverlayCount = 1;
      }
      /* A trigger click is an explicit open signal, so it reports at once;
       * only passive detection needs the two-poll confirmation. */
      if (pendingOverlayCount < (sheetState.open ? 1 : 2)) {
        return;
      }
    }
    pendingOverlaySignature = null;
    pendingOverlayCount = 0;
    lastOverlaySignature = signature;
    log("overlay state open=" + (state.open ? "1" : "0") + " kind=" + (state.kind || "none"));
    sendNative({ type: "overlay_state", open: state.open, kind: state.kind }).then(
      function () {},
      function () {}
    );
  }

  function scheduleOverlayReport() {
    if (overlayReportTimer) {
      return;
    }
    overlayReportTimer = window.setTimeout(function () {
      overlayReportTimer = 0;
      reportOverlayStateNow();
    }, 150);
  }

  function startOverlayReporting() {
    scheduleOverlayReport();
    window.setTimeout(reportOverlayStateNow, 1200);
    /* Some overlays are opened/closed by a class or aria attribute rather than
     * by adding nodes (and Reddit's scroll lock toggles a body class), which the
     * MutationObserver childList path does not see. A light poll keeps the
     * native back handling in sync without a message unless the state changes. */
    window.setInterval(function () {
      if (!document.hidden) {
        reportOverlayStateNow();
      }
    }, 800);
  }

  /* Exposed for manual debugging from the content-script console; the page's
   * own JS runs in a separate world and cannot see it. */
  window.__butterSkin = {
    version: VERSION,
    state: state,
    cards: {
      sweep: sweepCards,
      stats: cardStats,
      describe: function (postId) {
        var post = document.getElementById(postId);
        if (!post) {
          return null;
        }
        return cardSurfaceDescriptor(post, cardSurfaceFor(post));
      }
    },
    gallery: {
      stats: cardGalleryStats,
      sync: cardGallerySyncAll
    },
    video: {
      stats: cardVideoStats,
      list: cardVideoDebugList,
      muteAll: cardVideoMuteAll,
      pauseAll: cardVideoPauseAll,
      timeouts: function () { return CARD_VIDEO_TIMEOUTS; }
    }
  };

  boot();
})();
