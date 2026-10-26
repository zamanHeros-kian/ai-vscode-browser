/*
 * Shared page-analysis functions, injected into pages by the companion
 * extension AND evaluated by the Playwright sandbox driver. Defines
 * window.__AIC_* helpers; safe to inject twice.
 */
(function () {
  if (typeof window.__AIC_extract === 'function') {
    return;
  }

  var PAYMENT_HINT = /(cc-|card|cvv|cvc|expir|checkout|payment)/i;
  var CLICKABLE_TAGS = { A: 1, BUTTON: 1, INPUT: 1, TEXTAREA: 1, SELECT: 1, SUMMARY: 1, OPTION: 1, LABEL: 1 };
  var CLICK_ROLES = /button|link|tab|menuitem|checkbox|radio|option|switch|combobox|listbox|searchbox|textbox|slider|treeitem/i;

  function rectOf(el) {
    var r = el.getBoundingClientRect();
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  }

  function isVisible(el) {
    var style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    var r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  }

  function inViewport(r) {
    return r.y < window.innerHeight && r.y + r.height > 0 && r.x < window.innerWidth && r.x + r.width > 0;
  }

  function isSensitive(el) {
    if (el instanceof HTMLInputElement && el.type === 'password') {
      return { sensitive: true, kind: 'password' };
    }
    var ac = el.getAttribute && el.getAttribute('autocomplete');
    if (ac && /^cc-/.test(ac)) {
      return { sensitive: true, kind: 'payment' };
    }
    var hint = [el.name, el.id, el.getAttribute && el.getAttribute('data-testid'), el.placeholder]
      .filter(Boolean)
      .join(' ');
    if (hint && PAYMENT_HINT.test(hint) && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
      return { sensitive: true, kind: 'payment' };
    }
    return { sensitive: false };
  }

  window.__AIC_isSensitive = isSensitive;

  function elementInfo(el, index) {
    var tag = el.tagName ? el.tagName.toLowerCase() : 'unknown';
    var role = el.getAttribute && el.getAttribute('role');
    var r = rectOf(el);
    var sens = isSensitive(el);
    var info = {
      index: index,
      tag: tag,
      role: role || undefined,
      ariaLabel: (el.getAttribute && el.getAttribute('aria-label')) || undefined,
      placeholder: el.placeholder || undefined,
      href: tag === 'a' && el.href ? el.href : undefined,
      inputType: el instanceof HTMLInputElement ? el.type : undefined,
      rect: r,
      visible: isVisible(el) && inViewport(r),
      sensitive: sens.sensitive,
      sensitiveKind: sens.kind,
      disabled: el.disabled === true ? true : undefined,
    };
    var t = (el.innerText || el.value || '').trim().replace(/\s+/g, ' ');
    if (t) {
      info.text = t.slice(0, 120);
    }
    if (el instanceof HTMLInputElement && el.type !== 'password' && el.value) {
      info.value = String(el.value).slice(0, 80);
    }
    return info;
  }

  function collectCandidates() {
    var selector =
      'a, button, input, textarea, select, summary, [role], [onclick], [contenteditable="true"], [tabindex]:not([tabindex="-1"])';
    return Array.from(document.querySelectorAll(selector));
  }

  window.__AIC_extract = function (opts) {
    opts = opts || {};
    var maxVisible = opts.maxVisible || 300;
    var candidates = collectCandidates();
    var visible = [];
    var hidden = [];
    var seen = new Set();
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (seen.has(el)) {
        continue;
      }
      seen.add(el);
      if (el.closest('[aria-hidden="true"]')) {
        continue;
      }
      var info = elementInfo(el, 0);
      if (info.visible) {
        visible.push([el, info]);
      } else if (info.rect.width > 0 || info.rect.height > 0) {
        hidden.push([el, info]);
      }
    }
    visible.sort(function (a, b) {
      return a[1].rect.y - b[1].rect.y || a[1].rect.x - b[1].rect.x;
    });
    var out = [];
    var take = visible.slice(0, maxVisible).concat(hidden.slice(0, 100));
    for (var j = 0; j < take.length; j++) {
      var info2 = take[j][1];
      info2.index = j;
      out.push(info2);
    }
    return out;
  };

  window.__AIC_find = function (description) {
    var tokens = String(description || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(function (t) {
        return t.length > 1;
      });
    var elements = window.__AIC_extract({ maxVisible: 500 });
    var scored = elements.map(function (info) {
      var hay = [info.text, info.ariaLabel, info.placeholder, info.role, info.tag, info.href]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      var score = 0;
      for (var i = 0; i < tokens.length; i++) {
        if (hay.indexOf(tokens[i]) !== -1) {
          score += info.text && info.text.toLowerCase().indexOf(tokens[i]) !== -1 ? 3 : 1;
        }
      }
      if (score > 0 && info.visible) {
        score += 1;
      }
      return { info: info, score: score };
    });
    scored.sort(function (a, b) {
      return b.score - a.score;
    });
    return scored.slice(0, 5).filter(function (s) {
      return s.score >= 2;
    }).map(function (s) {
      return s.info;
    });
  };
})();
