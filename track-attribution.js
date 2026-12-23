/*
 * track-attribution.js — Frame Roofing Utah
 *
 * Captures ad click IDs (gclid/fbclid/msclkid/gbraid/wbraid) + UTM params on
 * page load, persists across navigation, exposes payload on
 * window.FrameAttribution.get() for forms to merge in before submit.
 *
 * Behavior:
 *  - Click IDs: last-touch — if URL has one, overwrite existing. Persists 90
 *    days in localStorage to match Google Ads conversion window. Without this,
 *    offline-conversion-import API uploads can't happen.
 *  - UTM params: first-touch this session — tells the channel that originally
 *    brought the user (don't overwrite on internal navigation).
 *  - idea_id: first-touch this session, same rule as UTMs. Accepted only when
 *    the URL has exactly one idea_id, it matches the Frame Utah regex, it is
 *    at most 40 characters, and it contains no reserved word. Invalid,
 *    duplicate, or reserved values are dropped. Never overwrites a valid ID
 *    already stored this session.
 *  - landing_page: first URL hit this session (with query string).
 *  - referrer: external document.referrer, captured once per session.
 *
 * Designed to be loaded as early as possible in <head> with defer so it runs
 * before any form submit. Self-contained — no dependencies.
 */
(function () {
  'use strict';

  var CLICK_IDS = ['gclid', 'fbclid', 'msclkid', 'gbraid', 'wbraid'];
  var UTMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
  var CLICK_ID_TTL_DAYS = 90; // matches Google Ads conversion window
  var STORAGE_PREFIX = 'fru_attr_';
  var IDEA_ID_MAX_LENGTH = 40;
  var IDEA_ID_PATTERN = /^ut-[0-9]{4}q[1-4]-[a-z0-9]+(-[a-z0-9]+)*-[0-9]{2}$/;
  var IDEA_ID_RESERVED = [
    'google', 'bing', 'facebook', 'instagram', 'cpc', 'manual', 'ads',
    'yelp', 'birdeye', 'bbb', 'homeadvisor', 'angi', 'thumbtack', 'nextdoor'
  ];

  function safeGet(storage, key) {
    try { return storage.getItem(key); } catch (e) { return null; }
  }
  function safeSet(storage, key, val) {
    try { storage.setItem(key, val); } catch (e) { /* quota exceeded or storage disabled — silently no-op */ }
  }
  function safeRemove(storage, key) {
    try { storage.removeItem(key); } catch (e) { /* no-op */ }
  }

  function parseURLParams() {
    var params = {};
    try {
      var qs = new URLSearchParams(window.location.search);
      qs.forEach(function (value, key) { params[key.toLowerCase()] = value; });
    } catch (e) { /* old browser — leave params empty */ }
    return params;
  }

  function ideaIdContainsReserved(value) {
    for (var i = 0; i < IDEA_ID_RESERVED.length; i++) {
      if (value.indexOf(IDEA_ID_RESERVED[i]) !== -1) return true;
    }
    return false;
  }

  function normalizeIdeaId(value) {
    if (typeof value !== 'string') return '';
    var trimmed = value.trim();
    if (!trimmed || trimmed.length > IDEA_ID_MAX_LENGTH) return '';
    if (!IDEA_ID_PATTERN.test(trimmed)) return '';
    if (ideaIdContainsReserved(trimmed)) return '';
    return trimmed;
  }

  // Duplicate idea_id params are ambiguous, so the value is dropped rather
  // than taking the last one the way other query keys currently do.
  function readIdeaIdFromUrl() {
    try {
      var values = new URLSearchParams(window.location.search).getAll('idea_id');
      if (values.length !== 1) return '';
      return normalizeIdeaId(values[0]);
    } catch (e) {
      return '';
    }
  }

  function capture() {
    var params = parseURLParams();
    var nowMs = Date.now();
    var ttlMs = CLICK_ID_TTL_DAYS * 24 * 60 * 60 * 1000;

    CLICK_IDS.forEach(function (k) {
      if (params[k]) {
        safeSet(localStorage, STORAGE_PREFIX + k, params[k]);
        safeSet(localStorage, STORAGE_PREFIX + k + '_ts', String(nowMs));
      } else {
        var ts = parseInt(safeGet(localStorage, STORAGE_PREFIX + k + '_ts') || '0', 10);
        if (ts && (nowMs - ts) > ttlMs) {
          safeRemove(localStorage, STORAGE_PREFIX + k);
          safeRemove(localStorage, STORAGE_PREFIX + k + '_ts');
        }
      }
    });

    UTMS.forEach(function (k) {
      if (params[k] && !safeGet(sessionStorage, STORAGE_PREFIX + k)) {
        safeSet(sessionStorage, STORAGE_PREFIX + k, params[k]);
      }
    });

    var storedIdeaId = normalizeIdeaId(safeGet(sessionStorage, STORAGE_PREFIX + 'idea_id'));
    if (!storedIdeaId) {
      var ideaId = readIdeaIdFromUrl();
      if (ideaId) safeSet(sessionStorage, STORAGE_PREFIX + 'idea_id', ideaId);
    }

    if (!safeGet(sessionStorage, STORAGE_PREFIX + 'landing_page')) {
      safeSet(sessionStorage, STORAGE_PREFIX + 'landing_page',
              window.location.pathname + window.location.search);
    }

    if (!safeGet(sessionStorage, STORAGE_PREFIX + 'referrer')) {
      var ref = document.referrer || '';
      if (ref) {
        try {
          if (new URL(ref).hostname !== window.location.hostname) {
            safeSet(sessionStorage, STORAGE_PREFIX + 'referrer', ref);
          }
        } catch (e) {
          safeSet(sessionStorage, STORAGE_PREFIX + 'referrer', ref);
        }
      }
    }
  }

  function get() {
    var out = {};
    CLICK_IDS.forEach(function (k) {
      var v = safeGet(localStorage, STORAGE_PREFIX + k);
      if (v) out[k] = v;
    });
    UTMS.forEach(function (k) {
      var v = safeGet(sessionStorage, STORAGE_PREFIX + k);
      if (v) out[k] = v;
    });
    var lp = safeGet(sessionStorage, STORAGE_PREFIX + 'landing_page');
    if (lp) out.landing_page = lp;
    var ref = safeGet(sessionStorage, STORAGE_PREFIX + 'referrer');
    if (ref) out.referrer = ref;
    var ideaId = normalizeIdeaId(safeGet(sessionStorage, STORAGE_PREFIX + 'idea_id'));
    if (ideaId) out.idea_id = ideaId;
    return out;
  }

  capture();

  window.FrameAttribution = { get: get, _capture: capture };
})();
