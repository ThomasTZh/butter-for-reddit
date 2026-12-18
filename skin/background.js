/*
 * Butter skin - background relay.
 *
 * The content script cannot call runtime.sendNativeMessage (it is an
 * extension-page-only API), so this event page forwards two kinds of message:
 *
 *   butter.get_rules  content script -> here -> rules.json content
 *   butter.native     content script -> here -> runtime.sendNativeMessage()
 *                     -> SkinBridge.kt (GeckoView MessageDelegate)
 *
 * Every line is prefixed with [butter] so one logcat filter shows both the
 * content script and this relay. GeckoView 153 has no ConsoleDelegate, page
 * console.* output reaches logcat under the GeckoConsole tag (see
 * app/src/main/java/io/github/thomastzh/butter/ButterRuntime.kt).
 */
"use strict";

const RULES_URL = browser.runtime.getURL("rules.json");
const PREFIX = "[butter]";

// Native application name declared on the app side in SkinBridge.NATIVE_APP.
const NATIVE_APP = "butter";

let rulesPromise = null;

function loadRules() {
  if (rulesPromise) {
    return rulesPromise;
  }
  rulesPromise = fetch(RULES_URL)
    .then(function (response) {
      if (!response.ok) {
        throw new Error("HTTP " + response.status + " for " + RULES_URL);
      }
      return response.json();
    })
    .then(function (rules) {
      if (!Array.isArray(rules)) {
        throw new Error("rules.json must be a JSON array");
      }
      console.info(PREFIX + " background rules loaded count=" + rules.length);
      return rules;
    })
    .catch(function (error) {
      // Drop the cache so a later request can retry after a transient failure.
      rulesPromise = null;
      console.error(PREFIX + " background rules load failed: " + describe(error));
      throw error;
    });
  return rulesPromise;
}

function describe(error) {
  if (!error) {
    return "unknown";
  }
  if (error.message) {
    return error.message;
  }
  return String(error);
}

browser.runtime.onMessage.addListener(function (message, sender) {
  if (!message || typeof message.type !== "string") {
    return undefined;
  }

  if (message.type === "butter.get_rules") {
    return loadRules().then(
      function (rules) {
        return rules;
      },
      function (error) {
        return { error: describe(error) };
      }
    );
  }

  if (message.type === "butter.native") {
    const payload = message.payload || {};
    const label = typeof payload.type === "string" ? payload.type : "unknown";
    console.info(PREFIX + " background native send type=" + label);
    return browser.runtime.sendNativeMessage(NATIVE_APP, payload).then(
      function (reply) {
        console.info(PREFIX + " background native reply type=" + label + " reply=" + safeJson(reply));
        return reply;
      },
      function (error) {
        console.error(PREFIX + " background native failed type=" + label + ": " + describe(error));
        return { error: describe(error) };
      }
    );
  }

  return undefined;
});

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    return String(value);
  }
}
