import eventEmitter from './eventEmitter.js';


/**
 * Navig — navigation state manager and URL helper.
 *
 * Keeps track of the two controllers that matter at any point in time:
 *   - previous  → the controller the user is leaving
 *   - current   → the controller the user just arrived at
 *
 * On every route change, navigMdw() is called by the router. It:
 *   1. Saves the current controller as "previous".
 *   2. Tears down the previous controller (runs __destroy, clears listeners, empties model).
 *   3. Records the newly activated controller as "current".
 *
 * A single shared instance (`navig`) is exported at the bottom of this file.
 * Use it anywhere in your app: `import navig from '...'`.
 */
class Navig {

  constructor() {
    // Each slot holds { uri: string, ctrl: Controller | null }.
    this.previous = { uri: '', ctrl: null };
    this.current  = { uri: '', ctrl: null };
  }



  /********** INTERNAL: SETTERS & RESETTERS ********/

  /**
   * Snapshot the current slot into the previous slot.
   * Called at the very start of every navigation, before the new controller loads.
   */
  _setPrevious() {
    this.previous = { ...this.current };
  }

  /**
   * Record the newly activated controller as "current".
   * @param {Controller} ctrl - the controller instance that just became active
   */
  _setCurrent(ctrl) {
    const uri = this.getCurrentURI();
    this.current = { uri, ctrl };
  }


  /**
   * Tear down the previous controller completely so it does not interfere with the next page.
   *
   * Teardown order:
   *   1. Run __destroy() — the user's cleanup hook (unload CSS/JS, clean up timers, etc.).
   *   2. Cancel any reactive renders queued during __destroy() — assigning this.$model.*
   *      inside __destroy() schedules debounced renders via setTimeout. Those callbacks fire
   *      AFTER this method deletes _renderTimers/_renderQueue, which would crash with
   *      "Cannot convert undefined or null to object". Cancelling them here prevents that.
   *   3. Run $destroyflight() — optional second cleanup hook.
   *   4. Remove all DOM event listeners attached by dd- directives.
   *   5. Clear the reactive model ($model → {}).
   *   6. Delete every controller property that does NOT start with '$' (framework internals
   *      like _renderTimers, _renderQueue, __initFinished and any user-defined properties).
   *      Properties with the '$' prefix are intentionally kept so the next controller
   *      (which reuses the same instance) still has $fridge, $auth, $httpClient, etc.
   *   7. Reset sub-properties of the kept '$' properties to empty starting values.
   */
  async _resetPreviousController() {
    const ctrl_prev = this.previous.ctrl;
    if (!ctrl_prev) { return; } // first navigation — no previous controller exists yet

    // 1. Run the user's __destroy() lifecycle hook.
    await ctrl_prev.__destroy();

    // 2. Cancel renders scheduled by $model assignments inside __destroy().
    //    Each this.$model.x = y inside __destroy() registers a setTimeout via the proxy.
    //    By the time those timeouts fire, _renderTimers and _renderQueue have been deleted
    //    (step 6 below), causing a runtime crash. Flushing the timers here prevents that.
    if (ctrl_prev._renderTimers) {
      for (const key of Object.keys(ctrl_prev._renderTimers)) {
        clearTimeout(ctrl_prev._renderTimers[key].timer);
        ctrl_prev._renderTimers[key].resolve(); // resolve the promise so callers don't hang
      }
      ctrl_prev._renderTimers = {};
    }

    // 3. Run $destroyflight() — an optional second cleanup hook for things that
    //    must happen after __destroy but before listeners and model are cleared.
    if (!!ctrl_prev.$destroyflight) { await ctrl_prev.$destroyflight(); }

    // 4. Remove all DOM event listeners registered by dd-click, dd-change, dd-model, etc.
    ctrl_prev.ddUNLISTEN();

    // 5. Clear the reactive $model so stale data does not leak into the next page.
    ctrl_prev.emptyModel();

    // 6. Delete every property that does NOT carry the '$' prefix.
    //    This covers all framework internals (_renderTimers, _renderQueue, __initFinished, …)
    //    and any custom properties the developer set directly on the controller (this.myThing = …).
    //    '$'-prefixed properties (injected by App.js into every controller) are preserved so
    //    the shared controller instance can be reused on the next route without re-injecting them.
    const ctrlProps = Object.keys(ctrl_prev);
    for (const ctrlProp of ctrlProps) {
      if (
        // App.js injected references — keep these alive across routes
        ctrlProp !== '$appName' &&
        ctrlProp !== '$auth' &&
        ctrlProp !== '$fridge' &&
        ctrlProp !== '$httpClient' &&
        ctrlProp !== '$debugOpts' &&
        ctrlProp !== '$destroyflight' &&

        // Model.js — keep the proxy shell; contents are cleared in step 7
        ctrlProp !== '$model' &&
        ctrlProp !== '$modeler' &&

        // Dd.js — keep the registry object; listener list is cleared in step 7
        ctrlProp !== '$dd'
      ) {
        delete ctrl_prev[ctrlProp];
      }
    }

    // 7. Reset the internals of the preserved '$' objects to clean starting values.
    ctrl_prev.$elem = {};           // element cache used by dd-elem
    ctrl_prev.$dd.listeners = [];   // listener registry used by ddUNLISTEN
    ctrl_prev.$model = {};          // reactive model (proxy is re-created on next controllerMdw)
  }


  /**
   * Router middleware — called by the router on every route change.
   *
   * This is the single entry point that coordinates a full navigation cycle:
   *   _setPrevious  → snapshot who we're leaving
   *   _resetPreviousController → tear down the old page
   *   _setCurrent   → record who just arrived
   *
   * @param {Controller} ctrl - the controller instance for the route we just navigated to
   */
  async navigMdw(ctrl) {
    navig._setPrevious();                   // remember who we're leaving
    await navig._resetPreviousController(); // destroy + clean up the previous controller
    navig._setCurrent(ctrl);               // record the newly active controller
  }



  /********** GETTERS ************/

  /**
   * Returns the URI (path + query string, no hash) of the previous page.
   * Example: "/products?category=shoes"
   * @returns {string}
   */
  getPrevioustURI() {
    return this.previous.uri;
  }

  /**
   * Returns the URI (path + query string, no hash) of the current page.
   * Example: "/products/42?ref=home"
   * @returns {string}
   */
  getCurrentURI() {
    return window.location.pathname + window.location.search;
  }



  /********** EVENT LISTENERS ************/

  /**
   * Subscribe to the internal 'pushstate' event.
   * This event fires whenever a dd-href link is clicked (programmatic navigation),
   * NOT when the browser Back/Forward buttons are used.
   * @param {Function} listener - callback receiving the state object, e.g. state => { ... }
   * @returns {void}
   */
  onPushstate(listener) {
    eventEmitter.on('pushstate', listener);
  }

  /**
   * Subscribe to the browser 'popstate' event.
   * Fires when the user clicks Back or Forward, or when history.back() / history.forward() /
   * history.go() are called in code. Also fires when any <a href="…"> link is clicked
   * (including href="#" anchor-only links).
   * Access the pushed state via event.state.
   * @param {Function} listener - callback receiving the PopStateEvent, e.g. event => { ... }
   * @returns {void}
   */
  onPopstate(listener) {
    window.addEventListener('popstate', listener);
  }

  /**
   * Subscribe to the browser 'hashchange' event.
   * Fires when only the hash portion of the URL changes, e.g. /product#images → /product#reviews.
   * The page is NOT reloaded; only the hash part differs.
   * @param {Function} listener - callback receiving the HashChangeEvent, e.g. event => { ... }
   * @returns {void}
   */
  onHashchange(listener) {
    window.addEventListener('hashchange', listener);
  }

  /**
   * Subscribe to ALL URL changes — both programmatic (dd-href / goto) and browser Back/Forward.
   * Combines onPushstate + onPopstate into a single convenience subscription.
   * Note: hash-only changes (#anchor) are NOT included; use onHashchange() for those.
   * @param {Function} listener - callback, e.g. event => { ... }
   * @returns {void}
   */
  onUrlChange(listener) {
    this.onPushstate(listener);
    this.onPopstate(listener);
  }



  /************ NAVIGATION METHODS ************/

  /**
   * Navigate to a URL — changes the address bar AND runs the matching controller middlewares.
   * Use this for normal in-app navigation (the equivalent of clicking a link).
   * Internally pushes a history entry and emits the 'pushstate' event that the router listens to.
   * @param {string} url   - absolute path, e.g. "/customer/product/25?limit=25"
   * @param {any}    state - arbitrary data attached to this history entry; read it back via event.detail
   * @param {string} title - document title for this history entry (browsers mostly ignore this)
   */
  goto(url, state, title) {
    if (!url) { throw new Error('The argument "url" is not defined'); }
    if (!state) { state = {}; }
    if (!title) { title = ''; }
    state = { ...state, url };
    window.history.pushState(state, title, url); // update the address bar
    eventEmitter.emit('pushstate', state);        // trigger the router
  }

  /**
   * Change the address bar URL silently — WITHOUT running any controller middlewares.
   * Useful for updating the URL to reflect UI state (e.g. active tab, scroll position)
   * without triggering a full page transition.
   * @param {string}  url       - absolute path, e.g. "/customer/product/25?limit=25"
   * @param {any}     state     - arbitrary data for this history entry
   * @param {string}  title     - document title (mostly ignored by browsers)
   * @param {boolean} toReplace - if true (default), replaces the current entry so Back skips it;
   *                              if false, pushes a new entry so Back returns to the previous URL
   */
  goblind(url, state, title, toReplace = true) {
    if (!url) { throw new Error('The argument "url" is not defined'); }
    if (!state) { state = {}; }
    if (!title) { title = ''; }
    state = { ...state, url };
    toReplace
      ? window.history.replaceState(null, '', url)
      : window.history.pushState(state, title, url);
  }

  /**
   * Go one step forward in browser history — equivalent to clicking the Forward button.
   */
  forward() {
    window.history.forward();
  }

  /**
   * Go one step back in browser history — equivalent to clicking the Back button.
   */
  back() {
    window.history.back();
  }

  /**
   * Jump a specific number of steps through browser history.
   * Positive delta = forward, negative = backward.
   * Example: navig.history(-2) skips back two pages.
   * @param {number} delta - number of history steps, e.g. -1 (back one), 2 (forward two)
   */
  history(delta) {
    window.history.go(delta);
  }

  /**
   * Reload the current page — equivalent to pressing the browser Refresh button.
   * All controller lifecycle hooks (__loader, __init, __rend, __postrend) will re-run.
   */
  reload() {
    window.location.reload();
  }



  /************ URL METHODS ************/

  /**
   * Get the full current URL including protocol, host, path, query and hash.
   * Example: "http://localhost:8001/products?sort=asc#section2"
   * @returns {string}
   */
  getCurrentURL() {
    return window.location.href;
  }

  /**
   * Build a URL with query parameters merged in, optionally overriding the pathname.
   * Useful for constructing pagination or filter URLs without manual string concatenation.
   *
   * Examples:
   *   navig.defineURL('http://localhost/products', { page: 2, sort: 'asc' })
   *   // → "http://localhost/products?page=2&sort=asc"
   *
   *   navig.defineURL('http://localhost/old-path', {}, '/new-path')
   *   // → "http://localhost/new-path"
   *
   * @param {string} url         - base URL (full or path-only)
   * @param {object} queryObject - key/value pairs to set as search params, e.g. { page: 2 }
   * @param {string} [pathname]  - optional new pathname to replace the one in `url`
   * @returns {string} - the composed URL string
   */
  defineURL(url, queryObject = {}, pathname = '') {
    if (!url) { throw new TypeError('The argument "url" is not defined'); }
    const urlObj = new URL(url, window.location.href);

    if (pathname) {
      urlObj.pathname = pathname.startsWith('/') ? pathname : `/${pathname}`;
    }

    for (const key in queryObject) {
      if (queryObject.hasOwnProperty(key)) {
        urlObj.searchParams.set(key, queryObject[key]);
      }
    }

    return urlObj.toString();
  }


}


const navig = new Navig();

export default navig;
