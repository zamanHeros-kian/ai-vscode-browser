/*
 * Content script: receives tool ops from the service worker and acts inside
 * the page. Long operations poll the cancelled set so the bridge's kill
 * switch takes effect within ~a second.
 */
(function () {
  if (window.__AIC_contentLoaded) {
    return;
  }
  window.__AIC_contentLoaded = true;

  const cancelled = new Set();
  let lastElements = null; // Map<index, element> from the last extract()

  function respond(payload) {
    return payload;
  }

  function fail(message) {
    return { __error: message };
  }

  function checkCancelled(reqId) {
    if (reqId && cancelled.has(reqId)) {
      throw new Error('cancelled');
    }
  }

  function resolveElement(msg) {
    if (typeof msg.element === 'number') {
      const el = lastElements && lastElements.get(msg.element);
      if (!el) {
        throw new Error(`Element index ${msg.element} is stale — call get_interactive_elements again.`);
      }
      return el;
    }
    if (msg.selector) {
      const el = document.querySelector(msg.selector);
      if (!el) {
        throw new Error(`No element matches selector: ${msg.selector}`);
      }
      return el;
    }
    throw new Error('Provide an element index or a selector.');
  }

  function infoOf(el, index) {
    const r = el.getBoundingClientRect();
    const sens = window.__AIC_isSensitive ? window.__AIC_isSensitive(el) : { sensitive: false };
    const info = {
      index: index ?? -1,
      tag: el.tagName ? el.tagName.toLowerCase() : 'unknown',
      ariaLabel: el.getAttribute ? el.getAttribute('aria-label') || undefined : undefined,
      placeholder: el.placeholder || undefined,
      inputType: el instanceof HTMLInputElement ? el.type : undefined,
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      sensitive: !!sens.sensitive,
      sensitiveKind: sens.kind,
    };
    const t = (el.innerText || '').trim().replace(/\s+/g, ' ');
    if (t) {
      info.text = t.slice(0, 120);
    }
    return info;
  }

  function setNativeValue(el, value) {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      desc && desc.set && desc.set.call(el, value);
    } else if (el.isContentEditable) {
      el.textContent = value;
    }
  }

  function fireInputEvents(el) {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  const handlers = {
    ping() {
      return respond({ ok: true });
    },

    getText() {
      const text = (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 40000);
      return respond({ text, url: location.href, title: document.title });
    },

    extract() {
      const els = window.__AIC_extract ? window.__AIC_extract({}) : [];
      const index = buildRectIndex();
      lastElements = new Map();
      for (const info of els) {
        const byRect = index.get(rectKey(info.tag, info.rect));
        if (byRect) {
          lastElements.set(info.index, byRect);
        }
      }
      return respond({ url: location.href, title: document.title, elements: els });
    },

    find(msg) {
      const results = window.__AIC_find ? window.__AIC_find(msg.description) : [];
      const index = buildRectIndex();
      if (!lastElements) {
        lastElements = new Map();
      }
      for (const info of results) {
        const el = index.get(rectKey(info.tag, info.rect));
        if (el) {
          lastElements.set(info.index, el);
        }
      }
      return respond({ url: location.href, title: document.title, elements: results });
    },

    inspect(msg) {
      let el = null;
      if (typeof msg.x === 'number' && typeof msg.y === 'number') {
        el = document.elementFromPoint(msg.x, msg.y);
      } else {
        el = resolveElement(msg);
      }
      if (!el) {
        return fail('No element at that position.');
      }
      return respond({ target: infoOf(el, typeof msg.element === 'number' ? msg.element : -1), url: location.href });
    },

    focus(msg) {
      const el = resolveElement(msg);
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.focus({ preventScroll: true });
      return respond({ focused: true });
    },

    click(msg) {
      checkCancelled(msg.reqId);
      const el = resolveElement(msg);
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      if (el.disabled) {
        return fail(`Element <${el.tagName.toLowerCase()}> is disabled.`);
      }
      const opts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: 0, clientY: 0 };
      el.dispatchEvent(new PointerEvent('pointerover', opts));
      el.dispatchEvent(new MouseEvent('mouseover', opts));
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      if (typeof el.focus === 'function') {
        el.focus({ preventScroll: true });
      }
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.dispatchEvent(new MouseEvent('click', opts));
      return respond({ target: infoOf(el, typeof msg.element === 'number' ? msg.element : -1) });
    },

    setValue(msg) {
      checkCancelled(msg.reqId);
      const el = resolveElement(msg);
      if (el.disabled || el.readOnly) {
        return fail(`Element <${el.tagName.toLowerCase()}> is ${el.disabled ? 'disabled' : 'read-only'}.`);
      }
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) {
        return fail(`Element <${el.tagName.toLowerCase()}> is not a text field.`);
      }
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.focus({ preventScroll: true });
      setNativeValue(el, msg.clear === false && el.value ? el.value + msg.text : msg.text);
      fireInputEvents(el);
      return respond({ target: infoOf(el, typeof msg.element === 'number' ? msg.element : -1), length: String(msg.text).length });
    },

    scroll(msg) {
      const dx = msg.direction === 'left' ? -(msg.amount || 600) : msg.direction === 'right' ? msg.amount || 600 : 0;
      const dy = msg.direction === 'up' ? -(msg.amount || 600) : msg.direction === 'down' ? msg.amount || 600 : 0;
      window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
      return respond({ scrollY: Math.round(window.scrollY), scrollX: Math.round(window.scrollX) });
    },

    scrollBy(msg) {
      window.scrollBy({ left: Number(msg.dx) || 0, top: Number(msg.dy) || 0, behavior: 'instant' });
      return respond({ scrollY: Math.round(window.scrollY), scrollX: Math.round(window.scrollX) });
    },

    viewport() {
      return respond({
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        scrollY: Math.round(window.scrollY),
        url: location.href,
        title: document.title,
      });
    },

    async waitFor(msg) {
      const deadline = Date.now() + (msg.deadlineMs || 10000);
      if (!msg.selector) {
        await sleep(Math.min(msg.deadlineMs || 1000, 5000));
        checkCancelled(msg.reqId);
        return respond({ waited: true });
      }
      for (;;) {
        checkCancelled(msg.reqId);
        const el = document.querySelector(msg.selector);
        if (el) {
          return respond({ found: true, selector: msg.selector });
        }
        if (Date.now() > deadline) {
          return fail(`Timed out after ${msg.deadlineMs}ms waiting for ${msg.selector}`);
        }
        await sleep(200);
      }
    },

    selectorFor(msg) {
      const el = resolveElement(msg);
      const selector = buildSelector(el);
      return respond({ selector });
    },

    cancel(msg) {
      if (msg.reqId) {
        cancelled.add(msg.reqId);
      }
      return respond({ ok: true });
    },
  };

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function rectKey(tag, rect) {
    return `${tag}|${rect.x}|${rect.y}|${rect.width}|${rect.height}`;
  }

  /**
   * One pass over interactive-ish elements keyed by tag+rounded rect, so
   * mapping a serialized info back to its live element is O(1) per element
   * instead of a fresh querySelectorAll scan per element.
   */
  function buildRectIndex() {
    const index = new Map();
    for (const el of document.querySelectorAll('a, button, input, textarea, select, summary, [role], [onclick], [contenteditable="true"], [tabindex]:not([tabindex="-1"])')) {
      const r = el.getBoundingClientRect();
      index.set(rectKey(el.tagName.toLowerCase(), { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }), el);
    }
    return index;
  }

  function buildSelector(el) {
    if (el.id) {
      return `#${CSS.escape(el.id)}`;
    }
    const name = el.getAttribute && el.getAttribute('name');
    if (name) {
      return `${el.tagName.toLowerCase()}[name="${name}"]`;
    }
    if (el instanceof HTMLInputElement && el.type) {
      return `${el.tagName.toLowerCase()}[type="${el.type}"]`;
    }
    return el.tagName.toLowerCase();
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const handler = handlers[msg && msg.op];
    if (!handler) {
      return false;
    }
    Promise.resolve()
      .then(() => handler(msg))
      .then(
        (result) => sendResponse(result),
        (e) => sendResponse({ __error: e && e.message ? e.message : String(e) })
      );
    return true; // keep the message channel open for the async response
  });
})();
