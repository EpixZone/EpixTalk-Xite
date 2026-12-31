(function (global, factory) {
  typeof exports === 'object' && typeof module !== 'undefined' ? factory(exports) :
  typeof define === 'function' && define.amd ? define(['exports'], factory) :
  (global = typeof globalThis !== 'undefined' ? globalThis : global || self, factory(global.EpixFrameModule = {}));
})(this, (function (exports) { 'use strict';

  // Walk back once, even for long runs of punctuation after a URL.
  function trimLinkPunctuation(token) {
    let end = token.length;
    while (end && /[.,!;:?)\]}"'”]/.test(token[end - 1])) end--;
    return token.slice(0, end);
  }

  // Pure link helpers. Parsing a link never connects to a wrapper or requests a file.
  function validAddress(value) {
    if (typeof value !== 'string') return false;
    const hybrid = value.length === 63;
    if ((!hybrid && value.length !== 43) || !value.startsWith('epix1')) return false;
    const words = [3, 3, 3, 3, 0, 5, 16, 9, 24];
    for (const letter of value.slice(5)) {
      const word = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'.indexOf(letter);
      if (word < 0) return false;
      words.push(word);
    }
    if (hybrid && (words.at(-7) & 15)) return false;
    return polymod(words) === (hybrid ? 0x2bc830a3 : 1);
  }

  function polymod(words) {
    const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let checksum = 1;
    for (const word of words) {
      const top = checksum >>> 25;
      checksum = ((checksum & 0x1ffffff) << 5) ^ word;
      for (const [bit, generator] of generators.entries()) {
        if ((top >>> bit) & 1) checksum ^= generator;
      }
    }
    return checksum;
  }

  // Validate raw paths before any URL parser can collapse dot segments.
  // Exclude wrapper capabilities even if the caller accepts the destination.
  function splitRef(ref) {
    if (typeof ref !== 'string' || ref.length > 2048) return null;
    const watch = /^epix:\/\/(epix1[a-z0-9]{38,58})(\/\?Watch\/[a-zA-Z0-9_-]{1,128})$/.exec(ref);
    if (watch && validAddress(watch[1])) return { address: watch[1], path: watch[2] };
    const parts = /^epix:\/\/(epix1[a-z0-9]{38,58})(\/[a-zA-Z0-9_.~/-]*(?:\?[a-zA-Z0-9_.~=&-]+)?)$/.exec(ref);
    if (!parts || !validAddress(parts[1])) return null;
    if (/\/{2}|\/\.\.?(?:[/?]|$)|[?&](?:ajax_key|wrapper_nonce|access_token|auth|token|session)=/i.test(parts[2])) return null;
    return { address: parts[1], path: parts[2] };
  }

  // Match the node's public_file slot policy before sending a read or write.
  function validPublicSlot(directory, filename) {
    return typeof directory === 'string' && typeof filename === 'string'
      && /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.epix$/.test(directory)
      && filename !== 'content.json' && /^[a-z][a-z0-9._-]{0,63}$/.test(filename);
  }

  function parsePublicFile(href) {
    const ref = splitRef(href);
    if (!ref) return null;
    const match = /^\/data\/users\/([^/]+)\/([^/?]+)\?sha512=([0-9a-f]{64})$/.exec(ref.path);
    if (!match || !validPublicSlot(match[1], match[2])) return null;
    return { address: ref.address, directory: match[1], filename: match[2], sha512: match[3] };
  }

  function toEpix(href) {
    if (typeof href !== 'string' || href.length > 2048) return null;
    const web = /^https?:\/\/(\[::1\]|[a-z0-9.-]+)(?::(\d{1,5}))?(\/.*)$/i.exec(href);
    if (!web || (web[2] && (+web[2] < 1 || +web[2] > 65535))) return null;
    const host = web[1].toLowerCase();
    let target;
    if (['127.0.0.1', 'localhost', '[::1]'].includes(host)) {
      target = web[3].slice(1);
    } else {
      const alias = /^(epix1[a-z0-9]+)\.(?:content\.)?epix$/.exec(host);
      const local = /^(epix1[a-z0-9]{58})\.localhost$/.exec(host);
      const legacy = /^epix-(epix1[a-z0-9]{38})\.localhost$/.exec(host);
      const address = (alias || local || legacy)?.[1];
      if (!address) return null;
      target = address + web[3];
    }
    const ref = 'epix://' + target;
    return splitRef(ref) ? ref : null;
  }

  // Use the trusted wrapper origin. The content iframe can be on another host.
  function toLocal(ref, origin) {
    const parts = splitRef(ref);
    if (!parts || typeof origin !== 'string') return null;
    let node;
    try {
      node = new URL(origin);
    } catch {
      return null;
    }
    if (node.origin !== origin || !/^https?:$/.test(node.protocol)) return null;
    if (node.hostname.endsWith('.epix')) {
      node.hostname = parts.address + '.epix';
      return node.origin + parts.path;
    }
    return node.origin + '/' + parts.address + parts.path;
  }

  // Track Markdown code even outside the pasted selection. All offsets are
  // in the original draft so multiple replacements do not shift the range.
  function portableText(text, accepts, start = 0, end = text.length) {
    if (!/https?:\/\//i.test(text)) return text;
    let fence = "";
    return text.replace(/^.*$/gm, (line, offset) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        if (marker?.[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = "";
        return line;
      }
      if (marker) {
        fence = marker[1];
        return line;
      }
      if (/^(?: {4}|\t)/.test(line) || offset + line.length <= start || offset >= end) return line;
      return convertLine(line, accepts, start - offset, end - offset);
    });
  }

  function convertLine(line, accepts, start, end) {
    let code = 0;
    const tokens = /`+|(?<![^\s([{"'“<])https?:\/\/[^\s<>"'`]+/gi;
    return line.replace(tokens, (token, index) => {
      if (token[0] === "`") {
        if (!code || code === token.length) code = code ? 0 : token.length;
        return token;
      }
      if (code || index < start || token.length > 2048) return token;
      const href = trimLinkPunctuation(token);
      if (index + href.length > end) return token;
      const ref = toEpix(href);
      return ref && accepts(ref) ? ref + token.slice(href.length) : token;
    });
  }

  // Parse in the surrounding Markdown so a paste into a code sample stays
  // literal. Only replace the selection, leaving earlier text and undo intact.
  function portablePaste(value, start, end, pasted, accepts) {
    const suffix = value.slice(end);
    const draft = value.slice(0, start) + pasted + suffix;
    const converted = portableText(draft, accepts, start, start + pasted.length);
    return converted.slice(start, converted.length - suffix.length);
  }

  function insertRich(editor, pasted, accepts) {
    const doc = editor.ownerDocument;
    const anchor = doc.getSelection()?.anchorNode;
    const element = anchor?.nodeType === 1 ? anchor : anchor?.parentElement;
    if (editor !== doc.activeElement || !editor.contains(anchor) || element?.closest('code, pre')) return false;
    const converted = portableText(pasted, accepts);
    return converted !== pasted && doc.execCommand?.('insertText', false, converted);
  }

  function insertPlain(editor, pasted, accepts) {
    const doc = editor.ownerDocument;
    const { selectionStart: start, selectionEnd: end } = editor;
    if (start == null || typeof editor.setRangeText !== 'function') return false;
    const converted = portablePaste(editor.value, start, end, pasted, accepts);
    if (converted === pasted) return false;
    if (editor === doc.activeElement && doc.execCommand?.('insertText', false, converted)) return true;
    editor.setRangeText(converted, start, end, 'end');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }

  // Opt in on a single editor, or delegate to matching editors under a root.
  // Native text insertion keeps an undo step and never interprets pasted HTML.
  function installPaste(root, accepts, selector) {
    function onPaste(event) {
      if (event.defaultPrevented) return;
      const editor = selector ? event.target.closest?.(selector) : root;
      if (!editor || editor.readOnly || editor.disabled) return;
      const pasted = event.clipboardData?.getData('text/plain');
      if (!pasted) return;
      const insert = editor.isContentEditable ? insertRich : insertPlain;
      if (!insert(editor, pasted, accepts)) return;
      event.preventDefault();
      // Rich editors can insert the original clipboard data a second time.
      if (editor.isContentEditable) event.stopImmediatePropagation();
    }
    root.addEventListener('paste', onPaste);
    return () => root.removeEventListener('paste', onPaste);
  }

  const xiteLinks = Object.freeze({
    validAddress, parsePublicFile, toEpix, toLocal, portableText, portablePaste, installPaste
  });

  const loaded = new WeakMap();

  function validateAddress(address) {
    if (!xiteLinks.validAddress(address)) throw new TypeError('Invalid prerequisite address');
  }

  async function prerequisite(frame, address, download = false) {
    validateAddress(address);
    if (typeof download !== 'boolean') throw new TypeError('Expected a download flag');
    const result = await frame.cmd('xitePrerequisite', { address, download });
    if (result?.address !== address || !['missing', 'declined', 'downloading', 'ready'].includes(result.status)) {
      throw new Error('Invalid prerequisite status');
    }
    return result;
  }

  // Only the first request may open a confirmation. Subsequent requests check
  // the same download, even if the node has to find a new peer.
  async function ensureXite(frame, address, signal) {
    signal?.throwIfAborted();
    let result = await prerequisite(frame, address, true);
    const deadline = Date.now() + 120000;
    while (result.status === 'downloading' && Date.now() < deadline) {
      signal?.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 1500));
      signal?.throwIfAborted();
      result = await prerequisite(frame, address);
    }
    signal?.throwIfAborted();
    if (result.status === 'declined') throw new Error('Prerequisite download declined.');
    if (result.status !== 'ready') throw new Error('The prerequisite is still unavailable. Retry when a peer is online.');
    return result;
  }

  async function requireStartup(frame, signal) {
    const info = await frame.siteInfo();
    const list = info?.content?.prerequisites ?? [];
    if (!Array.isArray(list) || list.length > 8) throw new Error('Invalid prerequisites');
    for (const entry of list) {
      if (entry.required === true) await ensureXite(frame, entry.address, signal);
    }
  }

  function asset(url) {
    const match = typeof url === 'string' && url.length <= 410 &&
      /^epix:\/\/(epix1[a-z0-9]{38,58})\/([A-Za-z0-9_./-]+\.(js|css))\?sha512=([0-9a-f]{64})$/.exec(url);
    if (!match || !xiteLinks.validAddress(match[1]) || match[2].length > 256 ||
        match[2].split('/').some(segment => !segment || segment.startsWith('.'))) {
      throw new TypeError('Expected a pinned public asset');
    }
    return {address: match[1], type: match[3], digest: match[4]};
  }

  // The node checks the installed provider's signed export list and file hash.
  // This read alone never initiates a download or grants access to a directory.
  async function sharedAsset(frame, url) {
    const {digest} = asset(url);
    const data = await frame.cmd('sharedAssetGet', {url});
    const limit = 2 * 1024 * 1024;
    if (typeof data !== 'string' || !data.length || data.length > Math.ceil(limit / 3) * 4) {
      throw new Error('Shared asset unavailable');
    }
    const bytes = Uint8Array.from(atob(data), c => c.codePointAt(0));
    if (bytes.length > limit) throw new Error('Shared asset exceeds 2 MiB');
    if (globalThis.crypto?.subtle) {
      const hash = await crypto.subtle.digest('SHA-512', bytes);
      const pin = Array.from(new Uint8Array(hash, 0, 32), byte => byte.toString(16).padStart(2, '0')).join('');
      if (pin !== digest) throw new Error('The installed library does not match its pinned revision.');
    }
    return bytes;
  }

  function runScript(bytes) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const src = URL.createObjectURL(new Blob([bytes], {type: 'text/javascript'}));
      function finish(ok) {
        URL.revokeObjectURL(src);
        script.remove();
        if (ok) resolve();
        else reject(new Error('Could not start the shared library.'));
      }
      script.onload = () => finish(true);
      script.onerror = () => finish(false);
      script.src = src;
      document.head.append(script);
    });
  }

  // Only call with pins from the consumer's own signed code. A shared script
  // executes in the caller's page, with the caller's authority.
  async function loadSharedScript(frame, url, signal) {
    const {type} = asset(url);
    if (type !== 'js') throw new TypeError('Expected a JavaScript asset');
    signal?.throwIfAborted();
    if (!loaded.has(frame)) loaded.set(frame, new Map());
    const scripts = loaded.get(frame);
    if (!scripts.has(url)) {
      const promise = sharedAsset(frame, url).then(bytes => {
        signal?.throwIfAborted();
        return runScript(bytes);
      });
      scripts.set(url, promise);
      promise.catch(() => scripts.delete(url));
    }
    await scripts.get(url);
    signal?.throwIfAborted();
  }

  // Watch existing dbQuery results using the wrapper's scoped siteChanged events.
  // Each subscription keeps one active read and one pending invalidation.
  function watchDbQuery(frame, query, params, onRows, options = {}) {
    if (typeof params === 'function') {
      options = onRows ?? {};
      onRows = params;
      params = null;
    }
    if (typeof onRows !== 'function') throw new TypeError('Expected a row callback');
    if (typeof query !== 'string' && typeof query !== 'function') throw new TypeError('Expected a SQL query');
    const {
      matches, distinct = true, interval = 300, retries = 2,
      retryDelay = attempt => 500 * attempt,
      timeout = 60000, onError = error => console.error('watchDbQuery', error)
    } = options;

    if (!Number.isFinite(interval) || interval < 0 || !Number.isFinite(timeout) || timeout < 0 ||
        !Number.isSafeInteger(retries) || retries < 0) {
      throw new RangeError('Invalid watch timing or retry count');
    }

    let stopped = false;
    let pending = false;
    let forced = false;
    let nextRead = 0;
    let scheduled;
    let active;
    let delivery = 0;
    let lastRows;
    const page = typeof document === 'undefined' ? null : document;

    function report(error) {
      try {
        onError(error);
      } catch (err) {
        console.error('watchDbQuery error handler', err);
      }
    }

    function schedule(attempt = 0, delay = 0) {
      if (stopped || active || frame._socketClosed || page?.hidden) return;
      if (!forced) delay = Math.max(delay, nextRead - Date.now());
      if (delay <= 0) {
        read(attempt);
      } else if (scheduled == null) {
        scheduled = setTimeout(() => {
          scheduled = undefined;
          schedule(attempt);
        }, delay);
      }
    }

    function invalidate(force = false) {
      if (stopped) return;
      pending = true;
      if (force) {
        forced = true;
        clearTimeout(scheduled);
        scheduled = undefined;
      }
      if (scheduled == null) schedule();
    }

    function read(attempt) {
      const run = { force: forced };
      active = run;
      pending = forced = false;
      nextRead = Date.now() + interval;
      try {
        const sql = typeof query === 'function' ? query() : query;
        if (typeof sql !== 'string') throw new TypeError('Expected a SQL string');
        const args = params == null ? [sql] : [sql, params];
        if (timeout > 0) {
          run.timer = setTimeout(() => {
            run.cancel?.();
            received(run, attempt, { error: 'dbQuery timed out' });
          }, timeout);
          run.timer?.unref?.();
        }
        run.cancel = frame._watchDbRead(args, rows => received(run, attempt, rows));
      } catch (error) {
        finish(run, error);
      }
    }

    function retryRead(run, attempt, error) {
      if (attempt >= retries) return finish(run, error ?? new Error('Invalid dbQuery response'));
      active = undefined;
      forced ||= run.force;
      try {
        const delay = retryDelay(attempt + 1);
        if (!Number.isFinite(delay) || delay < 0) throw new RangeError('Invalid retry delay');
        schedule(attempt + 1, delay);
      } catch (err) {
        report(err);
      }
    }

    function received(run, attempt, rows) {
      if (active !== run) return;
      clearTimeout(run.timer);
      if (!Array.isArray(rows)) return retryRead(run, attempt, rows);
      try {
        // Take the snapshot before the renderer annotates rows in place.
        const snapshot = distinct ? JSON.stringify(rows) : undefined;
        if (distinct && !run.force && lastRows === snapshot) return finish(run);
        const version = ++delivery;
        const result = onRows(rows, () => version === delivery);
        const rendered = () => {
          if (active === run) lastRows = snapshot;
          finish(run);
        };
        if (typeof result?.then === 'function') {
          // A dependent query can also lose its reply. Do not let one
          // unfinished renderer permanently block the next notification.
          if (timeout > 0) {
            run.timer = setTimeout(() => finish(run, new Error('Row callback timed out')), timeout);
            run.timer?.unref?.();
          }
          Promise.resolve(result).then(rendered, error => finish(run, error));
        } else {
          rendered();
        }
      } catch (error) {
        finish(run, error);
      }
    }

    function finish(run, error) {
      if (active !== run) return;
      clearTimeout(run.timer);
      active = undefined;
      if (error != null) {
        ++delivery;
        lastRows = undefined;
        report(error);
      }
      if (pending) schedule();
    }

    function reset() {
      // Retire any deferred work attached to a lost socket. Deliver the
      // first snapshot on its replacement even when the same rows come back.
      ++delivery;
      lastRows = undefined;
      clearTimeout(scheduled);
      scheduled = undefined;
      clearTimeout(active?.timer);
      active?.cancel?.();
      active = undefined;
      nextRead = 0;
    }

    function changed(info) {
      const [kind, path] = Array.isArray(info?.event) ? info.event : [];
      if (kind === 'file_done') {
        if (typeof path !== 'string' || !path.endsWith('.json')) return;
      } else if (kind !== 'file_deleted' && kind !== 'updated' && kind !== 'site_done') {
        return;
      }
      try {
        if (!matches || matches(info)) invalidate();
      } catch (error) {
        report(error);
      }
    }

    function visible() {
      if (!page.hidden) invalidate();
    }

    const watch = { changed, invalidate, reset };
    frame._dbWatches.add(watch);
    page?.addEventListener?.('visibilitychange', visible);
    invalidate();
    return {
      refresh() { invalidate(true); },
      unsubscribe() {
        if (stopped) return;
        stopped = true;
        reset();
        frame._dbWatches.delete(watch);
        page?.removeEventListener?.('visibilitychange', visible);
      }
    };
  }

  /**
   * EpixFrame  - Unified communication library for EpixNet sites.
   *
   * Provides the iframe <-> wrapper postMessage bridge, convenience methods
   * for every EpixNet API command, and a minimal EventEmitter.
   *
   * Usage:
   *   Script tag:  window.EpixFrame (constructor), window.epixFrame (singleton)
   *   ES module:   import { EpixFrame, epixFrame } from './js/lib/epixframe.esm.js'
   *                (epixFrame is the shared instance; epixFrame() also returns it)
   *   CoffeeScript: class MyApp extends EpixFrame
   *
   * @license MIT
   * @version 1.1.1
   */

  // `u` (a URL) with the xite's ajax_key appended to its query, before any
  // fragment.
  function withKey(u, key) {
    var hash = u.hash;
    var bare = u.href.slice(0, u.href.length - hash.length);
    var sep = '?';
    if (u.search) sep = '&';
    else if (bare.charAt(bare.length - 1) === '?') sep = '';
    return bare + sep + 'ajax_key=' + encodeURIComponent(key) + hash;
  }

  function validPublicContent(content) {
    const limit = 256 * 1024;
    if (typeof content !== 'string' || !content || content.length % 4 !== 0 ||
        content.length > Math.ceil(limit / 3) * 4) return false;
    const padding = content.endsWith('==') ? 2 : Number(content.endsWith('='));
    return content.length / 4 * 3 - padding <= limit && /^[A-Za-z0-9+/]+={0,2}$/.test(content);
  }

  function writesDatabase({cmd, params}) {
    if (cmd === 'fileWrite' || cmd === 'fileDelete') {
      let path = params;
      if (Array.isArray(params)) path = params[0];
      else if (typeof params === 'object') path = params?.inner_path;
      return typeof path === 'string' && path.endsWith('.json');
    }
    return ['fileWriteSign', 'siteSign', 'sitePublish', 'dbReload', 'dbRebuild', 'mergerSiteDelete'].includes(cmd);
  }

  class EpixFrame {
    static links = xiteLinks;

    _target = null;
    _nextId = 1;
    _waitingCb = {};
    _listeners = {};
    _historyState = {};
    _connected = false;
    _ajaxKey = null;
    _dbWatches = new Set();
    _watchRequests = new WeakMap();
    _socketClosed = false;
    _xitePicker = false;

    constructor(url) {
      this.url = url || null;

      // For CoffeeScript compat  - waiting_cb accessible
      this.waiting_cb = this._waitingCb;
      this.next_message_id = this._nextId;
      this.history_state = this._historyState;

      // Extract nonce from URL
      this._wrapperNonce = this._extractNonce();
      this.wrapper_nonce = this._wrapperNonce;

      // Connect to wrapper
      if (typeof window !== 'undefined') {
        this._connect();
      }

      // Overridable init hook
      this.init();
    }

    // ---------------------------------------------------------------------------
    // Overridable hooks (CoffeeScript subclass pattern)
    //
    // The matching on() events ('openWebsocket', 'closeWebsocket', 'request')
    // are emitted by the message handler right after the hook runs, so a
    // subclass may override a hook without calling super and on() listeners
    // still fire.
    // ---------------------------------------------------------------------------

    init() {
      return this;
    }

    onOpenWebsocket() {
      this.log('Websocket open');
    }

    onCloseWebsocket() {
      this.log('Websocket close');
    }

    onRequest(cmd, message) {
      this.log('Unknown request', cmd, message);
    }

    // ---------------------------------------------------------------------------
    // Core communication
    // ---------------------------------------------------------------------------

    /**
     * Send a command to the EpixNet wrapper.
     *
     * Calling conventions:
     *   cmd('name')                    → Promise
     *   cmd('name', params)            → Promise
     *   cmd('name', callback)          → void (callback style)
     *   cmd('name', params, callback)  → void (callback style)
     */
    cmd(cmd, params, cb) {
      if (typeof params === 'function') {
        cb = params;
        params = {};
      }
      if (params == null) {
        params = {};
      }

      var message = { cmd: cmd, params: params };

      if (cb) {
        this._send(message, cb);
      } else {
        return new Promise((resolve, reject) => {
          this._send(message, null, resolve, reject);
        });
      }
    }

    /**
     * Respond to a wrapper request.
     */
    response(to, result) {
      this._sendRaw({
        cmd: 'response',
        to: to,
        result: result
      });
    }

    /**
     * Log with [ClassName] prefix (replaces CoffeeScript Class.log).
     * Subclasses automatically get their own name, e.g. [EpixTalk].
     */
    log(...args) {
      console.log('[' + this.constructor.name + ']', ...args);
    }

    logStart(name, ...args) {
      if (!this._logTimers) this._logTimers = {};
      this._logTimers[name] = Date.now();
      if (args.length) this.log(name, ...args, '(started)');
    }

    logEnd(name, ...args) {
      const ms = Date.now() - (this._logTimers?.[name] || 0);
      this.log(name, ...args, '(Done in ' + ms + 'ms)');
    }

    // ---------------------------------------------------------------------------
    // Event system
    // ---------------------------------------------------------------------------

    on(event, fn) {
      if (!this._listeners[event]) this._listeners[event] = [];
      this._listeners[event].push(fn);
      return this;
    }

    off(event, fn) {
      if (!this._listeners[event]) return this;
      if (!fn) {
        delete this._listeners[event];
        return this;
      }
      this._listeners[event] = this._listeners[event].filter(function (f) { return f !== fn; });
      return this;
    }

    once(event, fn) {
      const wrapper = (...args) => {
        this.off(event, wrapper);
        fn.call(this, ...args);
      };
      return this.on(event, wrapper);
    }

    // ---------------------------------------------------------------------------
    // Properties
    // ---------------------------------------------------------------------------

    get isEmbedded() {
      return this._wrapperNonce !== null;
    }

    // Send the port directly to the authenticated wrapper. Files and
    // replies belong to these two documents, never to a websocket command.
    openPicker(address) {
      if (!xiteLinks.validAddress(address)) throw new TypeError('Invalid picker address.');
      if (!this._xitePicker || !this._wrapperNonce || this._wrapperOrigins?.length !== 1 ||
          typeof MessageChannel !== 'function') {
        throw new Error('Open this Xite on an updated local EpixNet node to attach files.');
      }
      const {port1, port2} = new MessageChannel();
      try {
        this._target.postMessage({
          cmd: 'wrapperOpenPicker', wrapper_nonce: this._wrapperNonce, address
        }, this._wrapperOrigins[0], [port2]);
        return port1;
      } catch (error) {
        port1.close();
        port2.close();
        throw error;
      }
    }

    // ---------------------------------------------------------------------------
    // Wrapper convenience methods
    // ---------------------------------------------------------------------------

    // An isolated content iframe uses a different host from its gateway.
    localUrl(reference) {
      return xiteLinks.toLocal(reference, this._wrapperOrigins?.[0]);
    }

    serverInfo() { return this.cmd('serverInfo'); }
    siteInfo() { return this.cmd('siteInfo'); }

    /**
     * Read this xite's wrapper-side storage (per xite and identity).
     * Data written by EpixFrame 1.0.x was stored wrapped in a one-element
     * array; that shape is unwrapped here so it keeps reading back as written.
     */
    getLocalStorage() {
      return this.cmd('wrapperGetLocalStorage').then(function (data) {
        return Array.isArray(data) && data.length === 1 ? data[0] : data;
      });
    }

    /** Write this xite's wrapper-side storage. `data` is stored as given. */
    setLocalStorage(data) { return this.cmd('wrapperSetLocalStorage', data); }

    getState() { return this.cmd('wrapperGetState'); }

    // The wrapper never answers the following commands, so they are posted
    // without registering a callback and return an already resolved Promise
    // (resolved once the message is posted, not when the wrapper acts on it).

    pushState(state) { return this._post('wrapperPushState', [state, null]); }
    replaceState(state) { return this._post('wrapperReplaceState', [state, null]); }

    setViewport(viewport) { return this._post('wrapperSetViewport', viewport); }
    setTitle(title) { return this._post('wrapperSetTitle', title); }

    notify(type, message, timeout) {
      var params = [type, message];
      if (timeout != null) params.push(timeout);
      return this._post('wrapperNotification', params);
    }

    /**
     * Show a confirmation dialog. Resolves `true` when the user clicks the
     * button (the wrapper answers 1). The wrapper sends nothing when the
     * dialog is dismissed with its close button, so the Promise then stays
     * pending.
     */
    confirm(message) {
      return this.cmd('wrapperConfirm', [message]).then(function (res) {
        return res === 1 || res === true;
      });
    }

    /**
     * Show a prompt dialog: `type` is the input type (default 'text'),
     * `caption` the button label (default 'OK'), `placeholder` the input
     * placeholder. Resolves with the entered text.
     */
    prompt(message, type, caption, placeholder) {
      return this.cmd('wrapperPrompt', [message, type || 'text', caption || '', placeholder || '']);
    }

    openWindow(url) { return this._post('wrapperOpenWindow', [url]); }
    innerLoaded() { return this._post('wrapperInnerLoaded'); }

    /**
     * Ask the user to grant this xite a permission (e.g. 'ADMIN',
     * 'Merger:EpixPost'). Resolves with the node's answer once the user
     * grants it. If the xite already holds the permission the wrapper sends
     * no answer, so check siteInfo().settings.permissions first.
     */
    requestPermission(permission) { return this.cmd('wrapperPermissionAdd', permission); }

    // ---------------------------------------------------------------------------
    // File operations
    // ---------------------------------------------------------------------------

    // Requesting read permission is always an explicit action. Neither public
    // file helper prompts for access on the caller's behalf.
    xitePrerequisite(address, download = false) { return prerequisite(this, address, download); }
    ensurePrerequisite(address, signal) { return ensureXite(this, address, signal); }
    ensurePrerequisites(signal) { return requireStartup(this, signal); }
    sharedAssetGet(url) { return sharedAsset(this, url); }
    loadSharedScript(url, signal) { return loadSharedScript(this, url, signal); }

    async corsPermission(address) {
      if (!xiteLinks.validAddress(address)) throw new TypeError('Invalid Xite address');
      return this.cmd('corsPermission', [address]);
    }

    // A distinct command keeps older nodes from silently fetching a slot.
    async publicFileGetLocal(url) {
      if (!xiteLinks.parsePublicFile(url)) throw new TypeError('Invalid public file reference');
      return this.cmd('publicFileGetLocal', {url});
    }

    async publicFileGet(url, options = {}) {
      if (!xiteLinks.parsePublicFile(url)) throw new TypeError('Invalid public file reference');
      if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Invalid read options');
      const params = { url };
      if (options.prepare_only !== undefined) {
        if (typeof options.prepare_only !== 'boolean') throw new TypeError('Invalid prepare_only');
        params.prepare_only = options.prepare_only;
      }
      return this.cmd('publicFileGet', params);
    }

    async publicFilePublish({address, directory, filename, content_base64}) {
      if (!xiteLinks.validAddress(address) || !validPublicSlot(directory, filename)) {
        throw new TypeError('Invalid public file slot');
      }
      if (!validPublicContent(content_base64)) {
        throw new TypeError('Expected base64 data for a public file of 1 to 262144 bytes');
      }
      return this.cmd('publicFilePublish', {address, directory, filename, content_base64});
    }

    fileGet(path, opts) {
      var params = { inner_path: path };
      if (opts) {
        for (var k in opts) {
          if (opts.hasOwnProperty(k)) params[k] = opts[k];
        }
      }
      return this.cmd('fileGet', params);
    }

    fileUpload(params) { return this.cmd('fileUpload', params); }
    fileReadRange(params) { return this.cmd('fileReadRange', params); }
    fileWrite(path, content) { return this.cmd('fileWrite', [path, content]); }
    fileDelete(path) { return this.cmd('fileDelete', path); }
    fileList(path) { return this.cmd('fileList', path); }
    fileRules(path) { return this.cmd('fileRules', path); }
    fileNeed(path, opts) {
      var params = { inner_path: path };
      if (opts) {
        for (var k in opts) {
          if (opts.hasOwnProperty(k)) params[k] = opts[k];
        }
      }
      return this.cmd('fileNeed', params);
    }

    /**
     * List a directory's entries. With `opts.stats` the node returns
     * `[{name, is_dir, size}]`, otherwise just the names.
     */
    dirList(path, opts) {
      var params = { inner_path: path || '' };
      if (opts) {
        for (var k in opts) {
          if (opts.hasOwnProperty(k)) params[k] = opts[k];
        }
      }
      return this.cmd('dirList', params);
    }

    // ---------------------------------------------------------------------------
    // Database
    // ---------------------------------------------------------------------------

    dbQuery(query, params) {
      var args = [query];
      if (params != null) args.push(params);
      return this.cmd('dbQuery', args);
    }

    /** Subscribe to local query results until the returned handle is unsubscribed. */
    watchDbQuery(query, params, onRows, options) {
      return watchDbQuery(this, query, params, onRows, options);
    }

    // Use the instance's cmd override, including any row filters it applies.
    // Associate the request by its own argument array, never by guessing the
    // next message ID. Dropping a watch can then release a lost callback.
    _watchDbRead(args, cb) {
      const request = {};
      this._watchRequests.set(args, request);
      void this.cmd('dbQuery', args, cb);
      const entry = this._waitingCb[request.id];
      return () => {
        if (entry && this._waitingCb[request.id] === entry) delete this._waitingCb[request.id];
      };
    }

    // ---------------------------------------------------------------------------
    // Site management
    // ---------------------------------------------------------------------------

    siteSign(privatekey, innerPath, opts) {
      var params = {};
      if (privatekey != null) params.privatekey = privatekey;
      if (innerPath != null) params.inner_path = innerPath;
      if (opts) {
        for (var k in opts) {
          if (opts.hasOwnProperty(k)) params[k] = opts[k];
        }
      }
      return this.cmd('siteSign', params);
    }

    sitePublish(privatekey, innerPath, opts) {
      var params = {};
      if (privatekey != null) params.privatekey = privatekey;
      if (innerPath != null) params.inner_path = innerPath;
      if (opts) {
        for (var k in opts) {
          if (opts.hasOwnProperty(k)) params[k] = opts[k];
        }
      }
      return this.cmd('sitePublish', params);
    }

    // ---------------------------------------------------------------------------
    // Identity (xID)
    // ---------------------------------------------------------------------------

    certSelect() { return this.cmd('certXid'); }
    xidResolve(address) { return this.cmd('xidResolve', { address: address }); }
    xidResolveName(name) { return this.cmd('xidResolveName', { name: name }); }
    xidResolveBatch(addresses) { return this.cmd('xidResolveBatch', { addresses: addresses }); }
    xidResolveIdentity(address) { return this.cmd('xidResolveIdentity', { address: address }); }

    /**
     * @deprecated The EpixNet node has no xidResolveSite command. This always
     * rejects. For the current xite's verified domain read
     * `siteInfo().canonical_domain`; to resolve a name use `xidResolveName`.
     */
    xidResolveSite(site) {
      var message = 'xidResolveSite is not implemented by the EpixNet node: use siteInfo().canonical_domain ' +
        'for the current xite, or xidResolveName(name)';
      if (typeof console !== 'undefined' && console.warn) console.warn('[EpixFrame] ' + message, site);
      // An Error, with the message also on `.error` like a node error reply.
      var error = new Error(message);
      error.error = message;
      return Promise.reject(error);
    }

    // ---------------------------------------------------------------------------
    // Encryption / Signing
    // ---------------------------------------------------------------------------

    encrypt(text, publickey) { return this.cmd('eciesEncrypt', [text, publickey]); }
    decrypt(text) { return this.cmd('eciesDecrypt', [text]); }
    sign(text) { return this.cmd('ecdsaSign', [text]); }
    verify(text, address, signature) { return this.cmd('ecdsaVerify', [text, address, signature]); }
    getPublicKey(index) { return this.cmd('userPublickey', [index || 0]); }
    pubToAddr(pubkey) { return this.cmd('eccPubToAddr', [pubkey]); }

    // ---------------------------------------------------------------------------
    // Feed / Newsfeed
    // ---------------------------------------------------------------------------

    feedFollow(feeds) { return this.cmd('feedFollow', [feeds]); }
    feedList() { return this.cmd('feedListFollow'); }
    /** Requires the ADMIN permission (the node refuses it otherwise). */
    feedQuery(params) { return this.cmd('feedQuery', params); }
    /** Requires the ADMIN permission (the node refuses it otherwise). */
    feedSearch(query) { return this.cmd('feedSearch', [query]); }

    // ---------------------------------------------------------------------------
    // Content filtering / Mute
    // ---------------------------------------------------------------------------

    muteAdd(authAddress, certUserId, reason) { return this.cmd('muteAdd', [authAddress, certUserId, reason]); }
    muteRemove(authAddress) { return this.cmd('muteRemove', [authAddress]); }
    /** Requires the ADMIN permission (the node refuses it otherwise). */
    muteList() { return this.cmd('muteList'); }

    // ---------------------------------------------------------------------------
    // Optional files
    // ---------------------------------------------------------------------------

    optionalFilePin(path) { return this.cmd('optionalFilePin', [path]); }
    optionalFileUnpin(path) { return this.cmd('optionalFileUnpin', [path]); }
    optionalFileDelete(path) { return this.cmd('optionalFileDelete', path); }
    optionalFileInfo(path) { return this.cmd('optionalFileInfo', path); }

    /**
     * List optional files. `filterInnerPath` is a SQL LIKE pattern on the
     * inner path ('%' matches anything, e.g. 'data/videos/%'); pass null to
     * list all. `opts` are the node's named options: `address` (another
     * xite, needs permission for it), `filter` (default 'downloaded'; a
     * comma list such as 'downloaded,bigfile'), `orderby` (default
     * 'time_downloaded DESC') and `limit`. An options object may also be
     * passed as the only argument.
     */
    optionalFileList(filterInnerPath, opts) {
      if (filterInnerPath && typeof filterInnerPath === 'object') {
        opts = filterInnerPath;
        filterInnerPath = null;
      }
      var params = {};
      if (filterInnerPath != null && filterInnerPath !== '') params.filter_inner_path = filterInnerPath;
      if (opts) {
        for (var k in opts) {
          if (opts.hasOwnProperty(k)) params[k] = opts[k];
        }
      }
      return this.cmd('optionalFileList', params);
    }
    optionalHelp(directory, title, address) { return this.cmd('optionalHelp', [directory, title, address]); }
    optionalHelpRemove(directory, address) { return this.cmd('optionalHelpRemove', [directory, address]); }

    // ---------------------------------------------------------------------------
    // Merger sites
    // ---------------------------------------------------------------------------

    mergerSiteAdd(addresses) { return this.cmd('mergerSiteAdd', addresses); }
    mergerSiteDelete(address) { return this.cmd('mergerSiteDelete', address); }
    mergerSiteList(querySiteInfo) { return this.cmd('mergerSiteList', querySiteInfo); }

    // ---------------------------------------------------------------------------
    // VRF beacon
    // ---------------------------------------------------------------------------

    vrfGetBeacon(height) { return this.cmd('vrfGetBeacon', [height]); }
    vrfLatestBeacon() { return this.cmd('vrfLatestBeacon'); }
    /**
     * Derive `count` deterministic 32-byte hex values from a beacon (the hex
     * `beacon` string of a VrfBeacon) and a seed. Resolves with a plain array
     * of hex strings: value[i] = sha256(beacon + seed + i).
     */
    vrfDeriveRandom(beacon, seed, count) { return this.cmd('vrfDeriveRandom', [beacon, seed, count]); }
    vrfMultiBlockBeacon(endHeight, blocks) { return this.cmd('vrfMultiBlockBeacon', [endHeight, blocks]); }
    vrfInvalidateCache() { return this.cmd('vrfInvalidateCache'); }

    // ---------------------------------------------------------------------------
    // Chain RPC URLs (fetched from serverInfo, cached)
    // ---------------------------------------------------------------------------

    async chainRpcUrl() {
      if (!this._serverInfoCache) this._serverInfoCache = await this.serverInfo();
      return this._serverInfoCache.chain_rpc_url || null;
    }

    async chainEvmRpcUrl() {
      if (!this._serverInfoCache) this._serverInfoCache = await this.serverInfo();
      return this._serverInfoCache.chain_evm_rpc_url || null;
    }

    async chainBlockExplorerUrl() {
      if (!this._serverInfoCache) this._serverInfoCache = await this.serverInfo();
      return this._serverInfoCache.chain_block_explorer_url || null;
    }

    // ---------------------------------------------------------------------------
    // Ajax monkey-patching
    // ---------------------------------------------------------------------------

    /**
     * Patch fetch and XMLHttpRequest so requests to this node's own host carry
     * the xite's ajax_key (required to read the xite's files from the
     * sandboxed frame). Requests to any other host are left untouched, so the
     * key never leaks to RPC endpoints or other third parties. Same-host
     * requests made before the wrapper has handed over the key wait for it
     * (fetch is delayed; an async XHR's open/setRequestHeader/send are queued).
     * Resolves once the key is known. Calling it again returns the same
     * Promise. Outside the wrapper (top-level window) nothing is patched.
     */
    monkeyPatchAjax() {
      if (this._ajaxKeyPromise != null) return this._ajaxKeyPromise;
      if (typeof window === 'undefined' || window.parent === window) {
        this._ajaxKeyPromise = Promise.resolve();
        return this._ajaxKeyPromise;
      }

      // Resolves with the key, or null when it cannot be had (the request
      // then goes out unkeyed, exactly as without the patch).
      var keyReady = this.cmd('wrapperGetAjaxKey').then(key => {
        this._ajaxKey = key;
        return key;
      }, err => {
        this.log('wrapperGetAjaxKey failed', err);
        return null;
      });
      this._ajaxKeyPromise = keyReady.then(function () {});

      if (window.__epixFrameAjaxPatched) return this._ajaxKeyPromise;
      window.__epixFrameAjaxPatched = true;

      // The URL to key, or null when `url` is not on this node's host or
      // already carries a key.
      function keyable(url) {
        var loc = window.location;
        var u;
        try {
          u = new URL(String(url), loc.href);
        } catch (e) {
          return null;
        }
        if (u.protocol !== loc.protocol || u.host !== loc.host) return null;
        if (u.searchParams.has('ajax_key')) return null;
        return u;
      }

      if (typeof XMLHttpRequest !== 'undefined') {
        const getKey = () => this._ajaxKey;
        const log = (...args) => this.log(...args);
        var proto = XMLHttpRequest.prototype;
        var realOpen = proto.open;
        var realSend = proto.send;
        var realSetRequestHeader = proto.setRequestHeader;
        var realAbort = proto.abort;
        if (!proto._realOpen) proto._realOpen = realOpen;

        proto.open = function (method, url) {
          var args = Array.prototype.slice.call(arguments);
          this._epixDeferred = null;
          var u = keyable(url);
          if (u) {
            const key = getKey();
            if (key != null) {
              args[1] = withKey(u, key);
            } else if (args.length < 3 || args[2] !== false) {
              // Async request before the key arrived: replay it once it does.
              this._epixDeferred = { open: args, url: u, headers: [] };
              return;
            } else {
              log('Synchronous XHR before the ajax key arrived, sent without it:', url);
            }
          }
          return realOpen.apply(this, args);
        };

        proto.setRequestHeader = function () {
          if (this._epixDeferred) {
            this._epixDeferred.headers.push(Array.prototype.slice.call(arguments));
            return;
          }
          return realSetRequestHeader.apply(this, arguments);
        };

        proto.send = function () {
          var deferred = this._epixDeferred;
          if (!deferred) return realSend.apply(this, arguments);
          var sendArgs = Array.prototype.slice.call(arguments);
          // Arrow function: `this` stays the XHR being replayed.
          keyReady.then((key) => {
            if (this._epixDeferred !== deferred) return; // aborted or reopened
            this._epixDeferred = null;
            var openArgs = deferred.open.slice();
            if (key != null) openArgs[1] = withKey(deferred.url, key);
            realOpen.apply(this, openArgs);
            for (var header of deferred.headers) {
              realSetRequestHeader.apply(this, header);
            }
            realSend.apply(this, sendArgs);
          }).catch(function (err) {
            // send() already returned, so the caller cannot see this throw.
            log('Deferred XHR could not be sent:', err);
          });
        };

        proto.abort = function () {
          if (this._epixDeferred) {
            this._epixDeferred = null;
            return;
          }
          return realAbort.apply(this, arguments);
        };
      }

      if (window.fetch) {
        var realFetch = window.fetch;
        if (!window._realFetch) window._realFetch = realFetch;
        window.fetch = function (input) {
          var args = Array.prototype.slice.call(arguments);
          var isRequest = typeof Request !== 'undefined' && input instanceof Request;
          var u = keyable(isRequest ? input.url : input);
          if (!u) return realFetch.apply(window, args);
          return keyReady.then(function (key) {
            if (key != null) {
              var keyed = withKey(u, key);
              args[0] = isRequest ? new Request(keyed, input) : keyed;
            }
            return realFetch.apply(window, args);
          });
        };
      }

      return this._ajaxKeyPromise;
    }

    // ---------------------------------------------------------------------------
    // Private methods
    // ---------------------------------------------------------------------------

    _extractNonce() {
      if (typeof document === 'undefined') return null;
      var match = /wrapper_nonce=([A-Za-z0-9]+)/.exec(document.location.href);
      return match ? match[1] : null;
    }

    // Match the node's wrapper routes. The inner sandbox can have a null
    // security origin, so derive the host from its URL, not window.origin.
    static #wrapperOrigins(location) {
      const url = new URL(location.href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return [];

      // Firefox also supports bare addresses. A loopback wrapper can use any
      // of the node's three listener aliases on the content server's port.
      const content = /^([^.]+)\.content\.epix$/.exec(url.hostname);
      let hosts;
      if (content) {
        const label = content[1];
        hosts = [label + '.epix'];
        if (label.startsWith('epix1') && label.length > 20) hosts.push(label);
      } else if (/^(?:epix-epix1[023456789acdefghjklmnpqrstuvwxyz]{38}|epix1[023456789acdefghjklmnpqrstuvwxyz]{58})\.localhost$/.test(url.hostname)) {
        // Native addresses use all 63 characters of a DNS label. Only legacy
        // addresses carry the extra epix- prefix on the node's content port.
        hosts = ['127.0.0.1', 'localhost', '[::1]'];
      } else {
        return [url.origin];
      }

      // Gecko may omit ancestorOrigins and the referrer policy can hide the parent.
      const aliases = hosts.map(host => {
        url.hostname = host;
        return url.origin;
      });
      const parentOrigin = location.ancestorOrigins?.[0];
      return aliases.includes(parentOrigin) ? [parentOrigin] : aliases;
    }

    _connect() {
      this._target = window.parent;
      this.target = this._target; // CoffeeScript compat

      this._wrapperOrigins = EpixFrame.#wrapperOrigins(window.location);
      window.addEventListener('message', event => {
        if (event.source !== this._target || !this._wrapperOrigins.includes(event.origin)) return;
        if (this._wrapperOrigins.length > 1) this._wrapperOrigins = [event.origin];
        this._onMessage(event);
      });

      this._sendRaw({ cmd: 'innerReady', params: {} });
      this._connected = true;

      window.addEventListener('beforeunload', () => {
        this.history_state.scrollTop = window.pageYOffset || document.documentElement.scrollTop || 0;
        void this._post('wrapperReplaceState', [this.history_state, null]);
      });

      void this.cmd('wrapperGetState', {}, state => {
        if (state) { this._historyState = state; this.history_state = state; }
        if ((window.pageYOffset || 0) === 0 && state?.scrollTop) {
          window.scroll(window.pageXOffset || 0, state.scrollTop);
        }
      });
    }

    _onResponse({ to, result }) {
      if (!Object.hasOwn(this._waitingCb, to)) return;
      const entry = this._waitingCb[to];
      delete this._waitingCb[to];
      if (entry.writesDb && result === 'ok') {
        for (const watch of this._dbWatches) watch.invalidate();
      }
      if (entry.cb) {
        entry.cb(result);
      } else if (result?.error) {
        entry.reject(result);
      } else {
        entry.resolve(result);
      }
    }

    _onWrapperOpen() {
      // The wrapper may suppress a brief close, so an open alone also
      // invalidates outstanding reads. New watches in the hook start once.
      this._socketClosed = false;
      for (const watch of this._dbWatches) {
        watch.reset();
        watch.invalidate();
      }
      this.onOpenWebsocket();
      this._emit('openWebsocket');
    }

    _onMessage(e) {
      var data = e.data;
      if (!data || typeof data !== 'object' || !data.cmd) return;

      var cmd = data.cmd;

      if (cmd === 'response') {
        this._onResponse(data);
      } else if (cmd === 'wrapperReady') {
        this._sendRaw({ cmd: 'innerReady', params: {} });
      } else if (cmd === 'ping') {
        this.response(data.id, 'pong');
      } else if (cmd === 'wrapperOpenedWebsocket') {
        this._xitePicker = data.xitePicker === true;
        this._onWrapperOpen();
      } else if (cmd === 'wrapperClosedWebsocket') {
        this._xitePicker = false;
        this._socketClosed = true;
        for (const watch of this._dbWatches) watch.reset();
        this.onCloseWebsocket();
        this._emit('closeWebsocket');
      } else {
        this.onRequest(cmd, data);
        if (cmd === 'setSiteInfo') {
          for (const watch of this._dbWatches) watch.changed(data.params);
        }
        this._emit('request', cmd, data);
      }
    }

    // The wrapper reserves IDs from 1,000,000 upward. Long transfers may
    // wrap repeatedly while earlier requests are still awaiting a response.
    _takeId() {
      const last = 999999;
      for (let tried = 0; tried < last; tried++) {
        const id = this._nextId;
        this._nextId = id === last ? 1 : id + 1;
        if (!Object.hasOwn(this._waitingCb, id)) return id;
      }
      throw new Error('Too many outstanding EpixNet requests.');
    }

    _send(message, cb, resolve, reject) {
      message.wrapper_nonce = this._wrapperNonce;
      message.id = this._takeId();
      this.next_message_id = message.id; // CoffeeScript compat

      this._postToWrapper(message);

      const request = this._watchRequests.get(message.params);
      if (request && message.cmd === 'dbQuery') request.id = message.id;
      if (cb || resolve) {
        const entry = cb ? { cb } : { resolve, reject };
        // The writer is excluded from its own file_done and file_deleted.
        if (writesDatabase(message)) entry.writesDb = true;
        this._waitingCb[message.id] = entry;
      }
    }

    _sendRaw(message) {
      message.wrapper_nonce = this._wrapperNonce;
      message.id = this._takeId();
      this._postToWrapper(message);
    }

    _postToWrapper(message) {
      if (!this._target) return;
      // Only the parent at the matching origin receives the message.
      for (const origin of this._wrapperOrigins) {
        this._target.postMessage(message, origin);
      }
    }

    // Fire-and-forget: post a command the wrapper never answers, without
    // leaving an entry in the pending-callback map.
    _post(cmd, params) {
      this._sendRaw({ cmd: cmd, params: params == null ? {} : params });
      return Promise.resolve();
    }

    _emit(event, ...args) {
      var listeners = this._listeners[event];
      if (!listeners) return;
      for (const listener of listeners) {
        listener.call(this, ...args);
      }
    }
  }

  // Shared instance, created lazily on first use so that loading the library
  // never starts a frame that would compete with a subclass instance.
  var _singleton = null;

  function getEpixFrame() {
    if (!_singleton) _singleton = new EpixFrame();
    return _singleton;
  }

  // `epixFrame` behaves as the shared instance (`epixFrame.siteInfo()`, the
  // same object as the UMD window.epixFrame) and, for 1.0.x code, can still be
  // called: `epixFrame()` returns that instance. The instance is created on the
  // first property access or call, not at import.
  const epixFrame = new Proxy(() => {}, {
    apply: function () {
      return getEpixFrame();
    },
    get: function (target, prop) {
      var instance = getEpixFrame();
      var value = instance[prop];
      return typeof value === 'function' && prop !== 'constructor' ? value.bind(instance) : value;
    },
    set: function (target, prop, value) {
      getEpixFrame()[prop] = value;
      return true;
    },
    has: function (target, prop) {
      return prop in getEpixFrame();
    },
    getPrototypeOf: function () {
      return Object.getPrototypeOf(getEpixFrame());
    }
  });

  exports.EpixFrame = EpixFrame;
  exports.epixFrame = epixFrame;

}));

if (typeof window !== 'undefined') {
  window.EpixFrame = EpixFrameModule.EpixFrame;
  // The module's lazy shared instance (the one the ESM export proxies), so
  // window.epixFrame and EpixFrameModule.epixFrame are the same frame.
  Object.defineProperty(window, 'epixFrame', {
    get: function() {
      return EpixFrameModule.epixFrame();
    },
    configurable: true
  });
}
