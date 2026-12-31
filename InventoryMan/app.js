(function () {

  var K = {
    token: 'inv_token',
    user: 'inv_user',
    master: 'inv_master',
    rows: 'inv_rows2',
    mt: 'inv_master_at',
    syncQueue: 'inv_sync_queue'
  };

  var $ = function (id) {
    return document.getElementById(id);
  };

  // Detect the Android WebView download bridge once when this page loads.
  // Expose the flag globally so other page scripts can inspect it if needed.
  window.ANDROID_DOWNLOAD_AVAILABLE = !!(
    window.Android && typeof window.Android.download === 'function'
  );

  // Route text downloads through the Android bridge in WebView, and use the
  // normal Blob download path in browsers such as Chrome.
  function downloadTextFile(filename, content, mimeType) {
    if (window.ANDROID_DOWNLOAD_AVAILABLE) {
      try {
        window.Android.download(filename, String(content));
        return true;
      } catch (err) {
        // If the bridge is present but fails, retain the browser fallback.
      }
    }

    var blob = new Blob([content], { type: mimeType });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    return true;
  }

  function emptyMaster() {
    return { vendors: {}, categories: {}, returnability: {}, products: [] };
  }

  function normalizeMaster(m) {
    if (!m || typeof m !== 'object') return emptyMaster();
    if (Array.isArray(m)) {
      return { vendors: {}, categories: {}, returnability: {}, products: m };
    }
    return {
      vendors: m.vendors && typeof m.vendors === 'object' ? m.vendors : {},
      categories: m.categories && typeof m.categories === 'object' ? m.categories : {},
      returnability: m.returnability && typeof m.returnability === 'object' ? m.returnability : {},
      products: Array.isArray(m.products) ? m.products : []
    };
  }

  // sb = barcode currently stored on the user's sheet.
  // sb === null means the row has not been saved to the sheet yet.
  var S = {
    token: null,
    user: null,
    master: emptyMaster(),
    rows: []
  };

  // Image visibility is a local display preference, independent of app data.
  var IMAGES_ENABLED_KEY = 'inv_images_enabled';
  var imagesEnabled = true;

  function applyImageVisibility() {
    document.body.classList.toggle('images-disabled', !imagesEnabled);
    var button = $('toggleImagesBtn');
    var state = $('toggleImagesState');
    if (button) {
      button.setAttribute('aria-pressed', String(imagesEnabled));
      button.title = imagesEnabled ? 'Product images are visible' : 'Product images are hidden';
    }
    if (state) state.textContent = imagesEnabled ? 'On' : 'Off';
  }

  function loadImageVisibilityPreference() {
    try {
      imagesEnabled = localStorage.getItem(IMAGES_ENABLED_KEY) !== 'false';
    } catch (e) {
      imagesEnabled = true;
    }
    applyImageVisibility();
  }

  function toggleImageVisibility() {
    imagesEnabled = !imagesEnabled;
    try { localStorage.setItem(IMAGES_ENABLED_KEY, String(imagesEnabled)); } catch (e) {}
    applyImageVisibility();
  }

  loadImageVisibilityPreference();

  function load(k, d) {
    try {
      var v = localStorage.getItem(k);
      return v === null ? d : JSON.parse(v);
    } catch (e) {
      return d;
    }
  }

  function save(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch (e) {}
  }

  // Master DB is stored in localStorage as the raw JSON text.
  // Parsing happens only in the browser, not on the Apps Script server.
  function loadMasterRaw() {
    try {
      var raw = localStorage.getItem(K.master);
      if (!raw) return null;
      return normalizeMaster(JSON.parse(raw));
    } catch (e) {
      return null;
    }
  }

  function saveMasterRaw(raw) {
    try {
      localStorage.setItem(K.master, raw);
      return true;
    } catch (e) {
      return false;
    }
  }

  // Authentication boundaries always start with an empty browser-side app state.
  function clearAppLocalData() {
    // Keep the explicit image-visibility preference while clearing all user/session data.
    var keepImagesEnabled = imagesEnabled;
    try { localStorage.clear(); } catch (e) {}
    try { localStorage.setItem(IMAGES_ENABLED_KEY, String(keepImagesEnabled)); } catch (e) {}
    try { sessionStorage.clear(); } catch (e) {}
    applyImageVisibility();

    S = {
      token: null,
      user: null,
      master: emptyMaster(),
      rows: []
    };
    syncQueue = [];
    syncRunning = false;
    sprsEntrySelectedDates = [];
    sprsActiveDocsByType = {};
    sprsDocs = [];
    sprsActiveDocId = null;
    sprsCheckedItems = Object.create(null);
    sprsLineIdCounter = 0;
    sprsType = 'vendorInvoice';
    sprsDisplayPriceWithVat = false;
    sprsDisplayTotalPricePerUnit = false;
    sprsRenderBarcodeVisible = false;
    sprsBarcodeToolsVisible = true;
    sprsSubtabsVisible = true;
    usedSprsIds = {};
    pinnedTabs = [];
    activeTabId = 'searchTab';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      }[c];
    });
  }

  var tt;

  function toast(msg, err) {
    var t = $('toast');
    if (!t) return;
    t.textContent = msg;
    t.className = 'show' + (err ? ' err' : '');

    clearTimeout(tt);

    tt = setTimeout(function () {
      t.className = '';
    }, 2600);
  }

  function call(fn) {
    var args = [].slice.call(arguments, 1);

    return new Promise(function (resolve) {
      var settled = false;

      function finish(result) {
        if (settled) return;
        settled = true;
        // Apps Script can return undefined when a server function has no
        // explicit return value. Always give callers a predictable object.
        resolve(result && typeof result === 'object' ? result : { ok: true, data: result });
      }

      if (!navigator.onLine) {
        return finish({ ok: false, error: 'NETWORK' });
      }

      try {
        if (!window.INVENTORY_API_URL || window.INVENTORY_API_URL.indexOf('PASTE_YOUR') !== -1) {
          return finish({ ok: false, error: 'CONFIG', message: 'Set INVENTORY_API_URL in config.js to your deployed Apps Script web app URL.' });
        }

        fetch(window.INVENTORY_API_URL, {
          method: 'POST',
          // text/plain is intentional: it avoids a CORS preflight OPTIONS request.
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ action: fn, args: args }),
          redirect: 'follow'
        }).then(function (response) {
          if (!response.ok) throw new Error('HTTP ' + response.status);
          return response.json();
        }).then(finish).catch(function (err) {
          finish({ ok: false, error: 'NETWORK', message: err && err.message ? err.message : '' });
        });
      } catch (e) {
        finish({ ok: false, error: 'SERVER', message: e && e.message ? e.message : '' });
      }
    });
  }

  /* --------------------------------
     OFFLINE-FIRST LOCAL EDIT QUEUE
     Local row data is the source of truth for the UI. Each edit is persisted
     separately in syncQueue and is synced to the user's sheet in the background.
  -------------------------------- */
  var syncQueue = [];
  var syncRunning = false;

  function syncQueueKey() {
    return K.syncQueue + ':' + String(S.user || '');
  }

  function loadSyncQueue() {
    var q = load(syncQueueKey(), []);
    syncQueue = Array.isArray(q) ? q : [];
  }

  function ensureLocalRowId(r) {
    if (!r._localId) {
      r._localId = 'row_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    }
    return r._localId;
  }

  function parseExpiredQty(value) {
    if (!value) return {};
    if (typeof value === 'object' && !Array.isArray(value)) return value;
    try {
      var parsed = JSON.parse(String(value));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  function expiredQtyTotal(value) {
    var map = parseExpiredQty(value);
    return Object.keys(map).reduce(function (sum, date) {
      var qty = Number(map[date]) || 0;
      return sum + (Number.isInteger(qty) && qty > 0 ? qty : 0);
    }, 0);
  }

  function normalizeRow(x) {
    var barcode = x[0];
    var row = {
      b: barcode,
      p: x[1],
      n: x[2],
      x: x[3] || '',
      expiredQty: parseExpiredQty(x[4]),
      sb: barcode,
      _serverBarcode: barcode || null,
      editing: false
    };
    ensureLocalRowId(row);
    return row;
  }

  function persistQueue() {
    if (S.user) save(syncQueueKey(), syncQueue);
  }

  function queueHasFailed() {
    return syncQueue.some(function (q) { return q.status === 'failed'; });
  }

  function updateBackgroundActivity() {
    var el = $('bgActivity');
    if (!el) return;
    var failed = queueHasFailed();
    var pending = syncRunning || syncQueue.some(function (q) { return q.status === 'pending'; });
    el.classList.toggle('hidden', !failed && !pending);
    el.classList.toggle('failed', failed);
    el.classList.toggle('pending', !failed && pending);
    el.innerHTML = failed
      ? '<span class="bg-error" aria-hidden="true">!</span>'
      : '<span class="bg-spinner" aria-hidden="true"></span>';
    el.title = failed ? 'Background sync needs attention' : 'Background sync in progress';
    el.setAttribute('aria-label', failed ? 'Background sync needs attention' : 'Background sync in progress');
  }

  function queueLabel(q) {
    if (q.type === 'upsert') {
      var targetBarcode = (q.payload && q.payload.barcode) || q.oldBarcode || 'item';
      var label = q.oldBarcode ? 'Edit barcode ' + q.oldBarcode : 'Add barcode ' + targetBarcode;
      if (Number(q.combinedCount || 1) > 1) {
        label += ' (' + Number(q.combinedCount) + ' changes)';
      }
      return label;
    }
    if (q.type === 'expiryState') {
      var expiryLabel = 'Update expiry ' + (q.oldBarcode || (q.payload && q.payload.barcode) || 'item');
      if (Number(q.combinedCount || 1) > 1) {
        expiryLabel += ' (' + Number(q.combinedCount) + ' changes)';
      }
      return expiryLabel;
    }
    if (q.type === 'delete') {
      return 'Delete barcode ' + (q.oldBarcode || 'item');
    }
    return q.type;
  }

  function openSyncQueue() {
    var modal = $('syncQueueModal');
    var list = $('syncQueueList');
    if (!modal || !list) return;

    if (!syncQueue.length) {
      list.innerHTML = '<div class="sync-empty">No background changes are waiting.</div>';
    } else {
      list.innerHTML = syncQueue.map(function (q, i) {
        var failed = q.status === 'failed';
        var status = failed ? 'Failed' : (navigator.onLine ? 'Queued' : 'Offline');
        var message = failed ? (q.message || 'Sync failed') : (navigator.onLine ? 'Waiting for batch synchronization' : 'Saved on this device; will sync when online');
        return '<div class="sync-item ' + (failed ? 'failed' : '') + '" data-sync-index="' + i + '">' +
          '<div class="sync-item-main">' +
            '<strong>' + esc(queueLabel(q)) + '</strong>' +
            '<span>' + esc(message) + '</span>' +
          '</div>' +
          '<div class="sync-item-actions">' +
            '<span class="sync-status">' + esc(status) + '</span>' +
            (failed ? '<button type="button" class="primary sync-retry" data-sync-retry="' + i + '">Retry</button>' : '') +
          '</div>' +
        '</div>';
      }).join('');
    }

    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
  }

  function closeSyncQueue() {
    var modal = $('syncQueueModal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
  }

  function removeQueueItemAt(i) {
    if (i < 0 || i >= syncQueue.length) return;
    syncQueue.splice(i, 1);
    persistQueue();
    updateBackgroundActivity();
  }

  function combineQueuedEditsForRetry(i) {
    var base = syncQueue[i];
    if (!base || (base.type !== 'upsert' && base.type !== 'expiryState') || base.status !== 'failed') return i;

    var localId = base.localId;
    var queueType = base.type;
    var finalPayload = base.payload;
    var lastAttempts = Number(base.attempts || 0);
    var combinedCount = Number(base.combinedCount || 1);
    var removeIndexes = [];

    for (var j = i + 1; j < syncQueue.length; j++) {
      var later = syncQueue[j];
      if (!later || later.localId !== localId || later.type !== queueType) continue;

      finalPayload = later.payload;
      lastAttempts += Number(later.attempts || 0);
      combinedCount += Number(later.combinedCount || 1);
      removeIndexes.push(j);
    }

    if (!removeIndexes.length) return i;

    base.payload = finalPayload;
    base.status = 'pending';
    base.message = '';
    base.attempts = lastAttempts + 1;
    base.combinedCount = combinedCount;
    base.combinedAt = Date.now();

    for (var k = removeIndexes.length - 1; k >= 0; k--) {
      syncQueue.splice(removeIndexes[k], 1);
    }

    persistQueue();
    updateBackgroundActivity();
    return i;
  }

  var retryBatchRunning = false;
  var syncRequestedWhileRunning = false;

  /**
   * Send queued operations in ordered batches.
   * Offline means queue-only: no API request is attempted.
   * The backend accepts up to 250 operations per request.
   */
  async function processBatchSyncQueue() {
    if (!S.token || !S.user || !syncQueue.length) {
      updateBackgroundActivity();
      return;
    }
    if (!navigator.onLine) {
      updateBackgroundActivity();
      return;
    }
    if (retryBatchRunning || syncRunning) {
      syncRequestedWhileRunning = true;
      return;
    }

    syncRequestedWhileRunning = false;
    retryBatchRunning = true;
    syncRunning = true;
    updateBackgroundActivity();

    try {
      while (syncQueue.length && navigator.onLine) {
        // SPRS barcode records are allowed into the batch only when the
        // barcode is already confirmed in Store, or an earlier Store upsert
        // in this queue will create it first. This also cleans up stale
        // queued SPRS records from older versions before they reach batchapi.
        var localOnlySprsIndexes = [];
        syncQueue.forEach(function (queuedItem, queuedIndex) {
          if (!queuedItem || queuedItem.type !== 'sprsBarcode') return;
          var queuedBarcode = String(queuedItem.payload && queuedItem.payload.barcode || '').trim();
          if (!queuedBarcode || sprsBarcodeExistsInStoreDatabase(queuedBarcode)) return;
          var hasEarlierStoreInsert = syncQueue.slice(0, queuedIndex).some(function (earlier) {
            return earlier && earlier.type === 'upsert' &&
              String(earlier.payload && earlier.payload.barcode || '').trim().toLowerCase() === queuedBarcode.toLowerCase();
          });
          if (!hasEarlierStoreInsert) localOnlySprsIndexes.push(queuedIndex);
        });
        for (var localOnlyIndex = localOnlySprsIndexes.length - 1; localOnlyIndex >= 0; localOnlyIndex--) {
          syncQueue.splice(localOnlySprsIndexes[localOnlyIndex], 1);
        }
        if (localOnlySprsIndexes.length) {
          persistQueue();
          updateBackgroundActivity();
        }
        if (!syncQueue.length) break;

        // Always process the queue head in order. Do not skip failed entries.
        var count = Math.min(250, syncQueue.length);
        var sourceBatch = syncQueue.slice(0, count);
        var batch = sourceBatch.map(function (q) {
          var copy = JSON.parse(JSON.stringify(q));
          var row = S.rows.find(function (r) { return r._localId === copy.localId; });
          // Seed each batch with the latest known server barcode. The backend
          // tracks barcode changes between operations for a localId in-batch.
          copy.currentBarcode = row
            ? (row._serverBarcode || row.sb || row.b || null)
            : (copy.currentBarcode || null);
          copy.attempts = Number(copy.attempts || 0) + 1;
          copy.status = 'pending';
          copy.message = '';
          return copy;
        });

        sourceBatch.forEach(function (q) {
          q.status = 'pending';
          q.message = '';
          q.attempts = Number(q.attempts || 0) + 1;
        });
        persistQueue();
        updateBackgroundActivity();

        var res;
        try {
          res = await call('api_batchSync', S.token, batch);
        } catch (requestError) {
          res = { ok: false, error: 'NETWORK', message: requestError && requestError.message };
        }

        if (res && res.error === 'AUTH') {
          forceLogout();
          return;
        }

        if (!res || !res.ok) {
          var failedIndex = Number(res && res.failedIndex);
          var hasFailedIndex = Number.isInteger(failedIndex) && failedIndex >= 0 && failedIndex < count;
          // The backend applies no writes for a validation failure. Preserve
          // the entire current and remaining queue for a safe retry.
          syncQueue.forEach(function (q, index) {
            q.status = 'failed';
            if (index < count && hasFailedIndex && index === failedIndex) {
              q.message = (res && (res.message || res.error)) || 'This operation could not be applied.';
            } else if (index < count && hasFailedIndex) {
              q.message = 'Batch not applied because another operation failed.';
            } else {
              q.message = (res && res.message) || 'Batch synchronization could not be confirmed. Retry when connected.';
            }
          });
          persistQueue();
          toast((res && (res.message || res.error)) || 'Batch synchronization failed. Queued changes were preserved.', true);
          return;
        }

        var results = Array.isArray(res.results) ? res.results : [];
        if (results.length !== batch.length) {
          throw new Error('The server returned an incomplete batch confirmation.');
        }

        // Apply confirmed server values before removing this confirmed prefix.
        results.forEach(function (result) {
          var row = S.rows.find(function (r) { return r._localId === result.localId; });
          if (!row) return;
          if (result.barcode != null) {
            // sb/_serverBarcode describe the server-confirmed identity.
            // Keep b/x/expiredQty untouched: they are the latest local UI
            // values and may already include later queued edits not in this
            // confirmed chunk (for example, when a queue exceeds 250 items).
            row._serverBarcode = result.barcode;
            row.sb = result.barcode;
          }
        });

        // Only discard the exact prefix the server confirmed.
        syncQueue.splice(0, count);
        persist();
        persistQueue();
        render();
        renderExpiry();
      }

      // Successful background sync is silent; errors still show a toast.
    } catch (err) {
      // The request may have reached GAS even if its response was lost.
      // Keep the queue; batch operations are designed to be safe to replay.
      syncQueue.forEach(function (q) {
        q.status = 'failed';
        q.message = 'Could not confirm batch synchronization. Retry when connected.';
      });
      persistQueue();
      if (navigator.onLine) {
        toast(err && err.message ? err.message : 'Could not confirm batch synchronization.', true);
      }
    } finally {
      retryBatchRunning = false;
      syncRunning = false;
      persistQueue();
      updateBackgroundActivity();
      if ($('syncQueueModal') && !$('syncQueueModal').classList.contains('hidden')) openSyncQueue();
      var runAgain = syncRequestedWhileRunning && navigator.onLine && syncQueue.length > 0;
      syncRequestedWhileRunning = false;
      if (runAgain) processBatchSyncQueue();
    }
  }

  // Manual Retry and automatic online recovery use the same batch pipeline.
  function retryQueueItem() {
    if (!navigator.onLine) {

      return;
    }
    processBatchSyncQueue();
  }

  function drainSyncQueue() {
    // Backward-compatible entry point used by existing enqueue/boot code.
    // There is deliberately no one-operation-at-a-time sync path anymore.
    processBatchSyncQueue();
  }

  // Add a local change to the durable queue. This function intentionally
  // queues first; processBatchSyncQueue() will do nothing while offline.
  function enqueueSyncItem(item) {
    if (!item || typeof item !== 'object') return;

    item.id = item.id || ('sync_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10));
    item.status = 'pending';
    item.message = '';
    item.createdAt = item.createdAt || Date.now();

    syncQueue.push(item);
    persistQueue();
    updateBackgroundActivity();

    // Online: batch the queue. Offline: this exits without making a request.
    drainSyncQueue();
  }

  $('bgActivity').addEventListener('click', function () {
    openSyncQueue();
  });

  $('syncQueueModal').addEventListener('click', function (e) {
    if (e.target.matches('[data-sync-queue-close]')) {
      closeSyncQueue();
      return;
    }
    var retry = e.target.closest('[data-sync-retry]');
    if (retry) {
      retryQueueItem(Number(retry.dataset.syncRetry));
    }
  });

  /* --------------------------------
     SHOW LOGIN / APP
  -------------------------------- */

  function show(v) {
    $('loginView').classList.toggle('hidden', v !== 'login');
    $('appView').classList.toggle('hidden', v !== 'app');
    if (v === 'app') placeUserMenu();
  }

  /* --------------------------------
     USER ONLINE / OFFLINE STATUS
  -------------------------------- */

  function updateUserStatus() {
    var on = navigator.onLine;

    $('who').classList.toggle('offline', !on);
    $('who').title = on ? 'Online' : 'Offline';
  }

  /* --------------------------------
     MASTER LIST SEARCH
  -------------------------------- */

  function masterProducts() {
    if (Array.isArray(S.master)) return S.master;
    return S.master && Array.isArray(S.master.products) ? S.master.products : [];
  }

  // Shared O(1) master lookup. The map is rebuilt only when the products
  // array is replaced (for example, after Refresh DB), never per row/render.
  var masterLookupProductsRef = null;
  var masterLookupByCode = Object.create(null);

  function ensureMasterLookup() {
    var products = masterProducts();
    if (masterLookupProductsRef === products) return;

    var lookup = Object.create(null);
    products.forEach(function (product) {
      if (!product) return;
      var skuCode = String(product[0] == null ? '' : product[0]).trim().toLowerCase();
      var barcode = String(product[1] == null ? '' : product[1]).trim().toLowerCase();
      if (skuCode && !lookup[skuCode]) lookup[skuCode] = product;
      if (barcode && !lookup[barcode]) lookup[barcode] = product;
    });

    masterLookupByCode = lookup;
    masterLookupProductsRef = products;
  }

  function masterFind(code) {
    code = String(code || '').trim().toLowerCase();
    if (!code) return null;
    ensureMasterLookup();
    return masterLookupByCode[code] || null;
  }

  function productInfo(b) {
    var m = masterFind(b);
    if (!m) return null;
    return {
      sku: m[0],
      barcode: m[1],
      details: m[2],
      vendorId: m[3],
      categoryId: m[4]
    };
  }

  function details(b) {
    var m = masterFind(b);
    return m ? m[2] : '';
  }

  function vendorInfo(b) {
    var m = masterFind(b);
    if (!m || !S.master || Array.isArray(S.master)) return null;
    var v = S.master.vendors && S.master.vendors[m[3]];
    return v || null;
  }

  function categoryName(b) {
    var m = masterFind(b);
    if (!m || !S.master || Array.isArray(S.master)) return '';
    return (S.master.categories && S.master.categories[m[4]]) || '';
  }

  function sku(b) {
    var m = masterFind(b);
    return m ? m[0] : '';
  }

  function vendorName(b) {
    var v = vendorInfo(b);
    return v && v[1] != null ? String(v[1]) : '';
  }

  function returnabilityName(b) {
    var v = vendorInfo(b);
    if (!v || v[2] == null || !S.master || Array.isArray(S.master)) return '';
    return (S.master.returnability && S.master.returnability[v[2]]) || '';
  }

  /* ROW COUNTS */
  function persist() { save(K.rows, S.rows); }

  function counts() {
    // storeDisplayRows is the exact data source rendered by My Store.
    // When its view is current, report the filtered count rather than the
    // total inventory count. Fall back to the source count while a rebuild
    // is pending (render() rebuilds the view before calling counts()).
    var visibleStoreCount = storeViewDirty ? S.rows.length : storeDisplayRows.length;
    $('storeCount').textContent = visibleStoreCount + ' items';
    $('empty').classList.toggle('hidden', S.rows.length > 0);
  }

  /* --------------------------------
     ITEM MODAL
  -------------------------------- */
  function syncModalLockState() {
    var hasOpenModal = Boolean(document.querySelector('.modal:not(.hidden)'));
    document.documentElement.classList.toggle('modal-open', hasOpenModal);
    document.body.classList.toggle('modal-open', hasOpenModal);
  }

  function updateModalViewportHeight() {
    var vv = window.visualViewport;
    var root = document.documentElement;
    if (vv) {
      root.style.setProperty('--visual-viewport-height', vv.height + 'px');
      root.style.setProperty('--visual-viewport-width', vv.width + 'px');
      if (window.innerWidth <= 600) {
        root.style.setProperty('--modal-top', vv.offsetTop + 'px');
        root.style.setProperty('--modal-left', vv.offsetLeft + 'px');
        root.style.setProperty('--modal-transform', 'none');
      } else {
        root.style.setProperty('--modal-top', (vv.offsetTop + vv.height / 2) + 'px');
        root.style.setProperty('--modal-left', (vv.offsetLeft + vv.width / 2) + 'px');
        root.style.setProperty('--modal-transform', 'translate(-50%, -50%)');
      }
    } else {
      root.style.setProperty('--visual-viewport-height', window.innerHeight + 'px');
      root.style.setProperty('--visual-viewport-width', window.innerWidth + 'px');
      if (window.innerWidth <= 600) {
        root.style.setProperty('--modal-top', '0px');
        root.style.setProperty('--modal-left', '0px');
        root.style.setProperty('--modal-transform', 'none');
      } else {
        root.style.setProperty('--modal-top', '50%');
        root.style.setProperty('--modal-left', '50%');
        root.style.setProperty('--modal-transform', 'translate(-50%, -50%)');
      }
    }
  }

  updateModalViewportHeight();
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', updateModalViewportHeight);
    window.visualViewport.addEventListener('scroll', updateModalViewportHeight);
  }

  var modalState = {
    row: null,
    mode: null,
    expiryDateLabel: null
  };

  var modalExpiryEditIndex = -1;
  var customPickerState = {
    step: 'day', // 'day' | 'month' | 'year'
    day: '',
    month: '',
    year: ''
  };
  // The shared three-step picker can commit either a Store expiry date or an SPRS item date.
  var customPickerTarget = 'store';

  function ensureCustomDatePickerUi() {
    var nativePicker = $('modalExpiryPicker');
    if (nativePicker) {
      nativePicker.classList.add('hidden');
      nativePicker.setAttribute('aria-hidden', 'true');
    }

    if ($('customDatePickerModal')) return;

    var style = document.createElement('style');
    style.id = 'customDatePickerStyles';
    style.textContent = [
      '#customDatePickerModal.hidden { display: none; }',
      '#customDatePickerModal { position: fixed; inset: 0; z-index: 1200; display: flex; align-items: center; justify-content: center; padding: 16px; }',
      '.cdp-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.55); }',
      '.cdp-dialog { position: relative; z-index: 1; width: 100%; max-width: 380px; background: #fff; color: #111; border-radius: 12px; padding: 16px; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28); }',
      '.cdp-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }',
      '.cdp-title { font-size: 16px; font-weight: 700; margin: 0; }',
      '.cdp-close { background: transparent; border: none; font-size: 22px; line-height: 1; cursor: pointer; padding: 4px 8px; color: #444; }',
      '.cdp-preview { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; font-size: 13px; color: #444; }',
      '.cdp-part { padding: 3px 8px; border-radius: 6px; background: #f1f3f5; font-weight: 600; }',
      '.cdp-part.active { background: #1a73e8; color: #fff; }',
      '.cdp-grid { display: grid; gap: 8px; }',
      '.cdp-grid.days { grid-template-columns: repeat(6, 1fr); }',
      '.cdp-grid.months { grid-template-columns: repeat(4, 1fr); }',
      '.cdp-grid.years { grid-template-columns: repeat(2, 1fr); }',
      '.cdp-num-btn { padding: 10px 6px; border: 1px solid #d0d7de; border-radius: 8px; background: #fff; color: #111; font-size: 14px; font-weight: 600; cursor: pointer; }',
      '.cdp-num-btn:hover, .cdp-num-btn:focus-visible { background: #e8f0fe; border-color: #1a73e8; outline: none; }',
      '.cdp-footer { display: flex; justify-content: flex-end; margin-top: 12px; gap: 8px; }'
    ].join('\n');
    document.head.appendChild(style);

    var modal = document.createElement('div');
    modal.id = 'customDatePickerModal';
    modal.className = 'hidden';
    modal.setAttribute('aria-hidden', 'true');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = [
      '<div class="cdp-backdrop" data-cdp-close="1"></div>',
      '<div class="cdp-dialog">',
        '<div class="cdp-header">',
          '<h3 id="cdpTitle" class="cdp-title">Select Day (1–31)</h3>',
          '<button type="button" class="cdp-close" data-cdp-close="1" aria-label="Close date picker">×</button>',
        '</div>',
        '<div id="cdpPreview" class="cdp-preview"></div>',
        '<div id="cdpGrid" class="cdp-grid"></div>',
        '<div class="cdp-footer">',
          '<button type="button" data-cdp-close="1">Cancel</button>',
        '</div>',
      '</div>'
    ].join('');

    document.body.appendChild(modal);

    modal.addEventListener('click', function (e) {
      if (e.target && e.target.getAttribute('data-cdp-close')) {
        closeCustomDatePicker();
      }
      var btn = e.target && e.target.closest ? e.target.closest('[data-cdp-value]') : null;
      if (!btn) return;
      handleCustomPickerValue(btn.getAttribute('data-cdp-value'));
    });

    document.addEventListener('keydown', function (e) {
      var m = $('customDatePickerModal');
      if (!m || m.classList.contains('hidden')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeCustomDatePicker();
      }
    });
  }

  function renderCustomDatePickerStep() {
    ensureCustomDatePickerUi();
    var titleEl = $('cdpTitle');
    var previewEl = $('cdpPreview');
    var gridEl = $('cdpGrid');
    if (!titleEl || !previewEl || !gridEl) return;

    var dLabel = customPickerState.day || 'DD';
    var mLabel = customPickerState.month || 'MM';
    var yLabel = customPickerState.year || 'YYYY';

    previewEl.innerHTML =
      '<span class="cdp-part' + (customPickerState.step === 'day' ? ' active' : '') + '">Day: ' + esc(dLabel) + '</span>' +
      '<span>-</span>' +
      '<span class="cdp-part' + (customPickerState.step === 'month' ? ' active' : '') + '">Month: ' + esc(mLabel) + '</span>' +
      '<span>-</span>' +
      '<span class="cdp-part' + (customPickerState.step === 'year' ? ' active' : '') + '">Year: ' + esc(yLabel) + '</span>';

    if (customPickerState.step === 'day') {
      titleEl.textContent = 'Select Day (1–31)';
      gridEl.className = 'cdp-grid days';
      var dayBtns = [];
      for (var d = 1; d <= 31; d++) {
        var paddedDay = String(d).padStart(2, '0');
        dayBtns.push('<button type="button" class="cdp-num-btn" data-cdp-value="' + paddedDay + '">' + d + '</button>');
      }
      gridEl.innerHTML = dayBtns.join('');
      return;
    }

    if (customPickerState.step === 'month') {
      titleEl.textContent = 'Select Month (1–12)';
      gridEl.className = 'cdp-grid months';
      var monthBtns = [];
      for (var m = 1; m <= 12; m++) {
        var paddedMonth = String(m).padStart(2, '0');
        monthBtns.push('<button type="button" class="cdp-num-btn" data-cdp-value="' + paddedMonth + '">' + m + '</button>');
      }
      gridEl.innerHTML = monthBtns.join('');
      return;
    }

    var currentYear = new Date().getFullYear();
    titleEl.textContent = 'Select Year';
    gridEl.className = 'cdp-grid years';
    var yearBtns = [];
    for (var offset = -4; offset <= 5; offset++) {
      var yr = currentYear + offset;
      yearBtns.push('<button type="button" class="cdp-num-btn" data-cdp-value="' + yr + '">' + yr + '</button>');
    }
    gridEl.innerHTML = yearBtns.join('');
  }

  var sprsEntrySelectedDates = [];
  function renderSprsEntryDateChip() {
    var list = $('sprsEntryDates');
    if (!list) return;
    var dates = Array.isArray(sprsEntrySelectedDates) ? sprsEntrySelectedDates : [];
    if (!dates.length) {
      list.innerHTML = '<span class="expiry-date-empty">No dates added</span>';
      return;
    }
    list.innerHTML = dates.map(function (iso, index) {
      var label = String(iso).split('-').reverse().join('-');
      return '<div class="expiry-date-chip"><span>' + esc(label) + '</span>' +
        '<button type="button" class="expiry-date-delete" data-sprs-date-index="' + index +
        '" aria-label="Remove ' + esc(label) + '">×</button></div>';
    }).join('');
    list.querySelectorAll('[data-sprs-date-index]').forEach(function (button) {
      button.addEventListener('click', function () {
        sprsEntrySelectedDates.splice(Number(this.getAttribute('data-sprs-date-index')), 1);
        renderSprsEntryDateChip();
      });
    });
  }

  function openCustomDatePicker(target) {
    customPickerTarget = target === 'sprs' ? 'sprs' : 'store';
    ensureCustomDatePickerUi();
    customPickerState.step = 'day';
    customPickerState.day = '';
    customPickerState.month = '';
    customPickerState.year = '';
    renderCustomDatePickerStep();

    var modal = $('customDatePickerModal');
    if (modal) {
      modal.classList.remove('hidden');
      modal.setAttribute('aria-hidden', 'false');
    }
  }

  function closeCustomDatePicker() {
    var modal = $('customDatePickerModal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
  }

  function handleCustomPickerValue(val) {
    if (customPickerState.step === 'day') {
      customPickerState.day = String(val);
      customPickerState.step = 'month';
      renderCustomDatePickerStep();
      return;
    }

    if (customPickerState.step === 'month') {
      customPickerState.month = String(val);
      customPickerState.step = 'year';
      renderCustomDatePickerStep();
      return;
    }

    customPickerState.year = String(val);
    var finalLabel = customPickerState.day + '-' + customPickerState.month + '-' + customPickerState.year;

    // The date is committed here. Clear the picker state before saving so
    // saveModalItem() does not try to add the same date a second time.
    customPickerState.day = '';
    customPickerState.month = '';
    customPickerState.year = '';
    customPickerState.step = 'day';

    closeCustomDatePicker();
    if (customPickerTarget === 'sprs') {
      var parts = finalLabel.split('-');
      var isoDate = parts[2] + '-' + parts[1] + '-' + parts[0];
      var dateInput = $('sprsEntryDate');
      var dateLabel = $('sprsEntryDateLabel');
      if (dateInput) dateInput.value = isoDate;
      if (dateLabel) dateLabel.textContent = 'Add date';
      if (sprsEntrySelectedDates.indexOf(isoDate) === -1) sprsEntrySelectedDates.push(isoDate);
      renderSprsEntryDateChip();
      customPickerTarget = 'store';
      return;
    }
    customPickerTarget = 'store';
    addOrUpdateModalExpiryDate({ label: finalLabel });
  }

  ensureCustomDatePickerUi();

  function syncExpiryPickerLabel() {
    var btn = $('modalExpiryPickerBtn');
    if (!btn) return;
    var labelSpan = btn.querySelector('span');
    var text = modalExpiryEditIndex >= 0
      ? 'Update date'
      : (getModalExpiryDates().length ? 'Add date' : 'Pick Date');
    if (labelSpan) {
      labelSpan.textContent = text;
    } else {
      btn.textContent = text;
    }
  }

  function formatPriceValue(val) {
    var raw = String(val == null ? '' : val).trim();
    if (!raw) return '';
    var num = Number(raw);
    if (!isFinite(num)) return raw;
    return num.toFixed(2);
  }

  /* --------------------------------
     CODE 128 BARCODE SVG RENDERER
  -------------------------------- */
  var CODE128_PATTERNS = [
    '212222','222122','222221','121223','121322','131222','122213','122312','132212','221213',
    '221312','231212','112232','122132','122231','113222','123122','123221','223211','221132',
    '221231','213212','223112','312131','311222','321122','321221','312212','322112','322211',
    '212123','212321','232121','111323','131123','131321','112313','132113','132311','211313',
    '231113','231311','112133','112331','132131','113123','113321','133121','313121','211331',
    '231131','213113','213311','213131','311123','311321','331121','312113','312311','332111',
    '314111','221411','431111','111224','111422','121124','121421','141122','141221','112214',
    '112412','122114','122411','142112','142211','241211','221114','413111','241112','134111',
    '111242','121142','121241','114212','124112','124211','411212','421112','421211','212141',
    '214121','412121','111143','111341','131141','114113','114311','411113','411311','113141',
    '114131','311141','411131','211412','211214','211232','2331112'
  ];

  function encodeCode128(text) {
    var str = String(text == null ? '' : text);
    // Filter to printable ASCII (32..126) for Code 128B
    var clean = '';
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code >= 32 && code <= 126) clean += str.charAt(i);
    }
    if (!clean) return null;

    var codes = [];
    // Use Code C if even-length all digits (or optimize numeric runs), otherwise Code B
    var isAllDigits = /^\d+$/.test(clean);
    if (isAllDigits && clean.length >= 4 && clean.length % 2 === 0) {
      codes.push(105); // Start C
      for (var j = 0; j < clean.length; j += 2) {
        codes.push(parseInt(clean.slice(j, j + 2), 10));
      }
    } else {
      codes.push(104); // Start B
      var idx = 0;
      while (idx < clean.length) {
        var remDigits = clean.slice(idx).match(/^\d+/);
        var digitLen = remDigits ? remDigits[0].length : 0;
        if (digitLen >= 4) {
          if (digitLen % 2 === 1) {
            codes.push(clean.charCodeAt(idx) - 32);
            idx += 1;
            digitLen -= 1;
          }
          codes.push(99); // Code C
          for (var k = 0; k < digitLen; k += 2) {
            codes.push(parseInt(clean.slice(idx + k, idx + k + 2), 10));
          }
          idx += digitLen;
          if (idx < clean.length) {
            codes.push(100); // Code B
          }
        } else {
          codes.push(clean.charCodeAt(idx) - 32);
          idx += 1;
        }
      }
    }

    var checksum = codes[0];
    for (var c = 1; c < codes.length; c++) {
      checksum += codes[c] * c;
    }
    codes.push(checksum % 103);
    codes.push(106); // Stop

    return codes.map(function (v) { return CODE128_PATTERNS[v]; }).join('');
  }

  function renderModalBarcode(value) {
    var wrap = $('modalBarcodeWrap');
    var svg = $('modalBarcodeSvg');
    var label = $('modalBarcodeText');
    if (!wrap || !svg || !label) return;

    var text = String(value == null ? '' : value).trim();
    label.textContent = text;
    var pattern = encodeCode128(text);
    if (!pattern) {
      svg.innerHTML = '';
      svg.setAttribute('viewBox', '0 0 100 46');
      return;
    }

    var quiet = 10;
    var height = 46;
    var x = quiet;
    var rects = [];
    for (var i = 0; i < pattern.length; i++) {
      var w = Number(pattern.charAt(i));
      if (i % 2 === 0) {
        rects.push('<rect x="' + x + '" y="0" width="' + w + '" height="' + height + '" fill="#111"/>');
      }
      x += w;
    }
    var totalWidth = x + quiet;
    svg.setAttribute('viewBox', '0 0 ' + totalWidth + ' ' + height);
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    svg.setAttribute('aria-label', 'Barcode ' + text);
    svg.innerHTML = rects.join('');
  }

  function setModalValue(id, value) {
    var el = $(id);
    if (el) el.value = value == null ? '' : String(value);
  }

  function parseSingleExpiryTimestamp(label) {
    var parsed = parseExpiryDates(label);
    return parsed.length ? parsed[0].date.getTime() : 0;
  }

  function getModalExpiryDates() {
    var el = $('modalExpiry');
    if (!el) return [];
    return String(el.value || '')
      .split(',')
      .map(function (v) { return v.trim(); })
      .filter(Boolean);
  }

  function setModalExpiryDates(dates) {
    var clean = dates.map(function (d) { return String(d || '').trim(); }).filter(Boolean);
    setModalValue('modalExpiry', clean.join(', '));
    syncExpiryPickerLabel();
    renderModalExpiryDates();
  }

  function renderModalExpiryDates() {
    var list = $('modalExpiryDates');
    if (!list) return;
    var dates = getModalExpiryDates();
    list.innerHTML = dates.length ? dates.map(function (date, i) {
      return '<div class="expiry-date-chip"><span>' + esc(date) + '</span>' +
        '<button type="button" class="expiry-date-delete" data-expiry-delete="' + i + '" aria-label="Remove ' + esc(date) + '">×</button></div>';
    }).join('') : '<span class="expiry-date-empty">No expiry dates added</span>';

    list.querySelectorAll('[data-expiry-delete]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var i = Number(this.dataset.expiryDelete);
        var currentDates = getModalExpiryDates();
        currentDates.splice(i, 1);
        if (modalExpiryEditIndex === i) {
          modalExpiryEditIndex = -1;
          setModalValue('modalExpiryPicker', '');
        } else if (modalExpiryEditIndex > i) {
          modalExpiryEditIndex--;
        }
        setModalExpiryDates(currentDates);
      });
    });
  }

  function addOrUpdateModalExpiryDate(opts) {
    var label = opts && opts.label ? String(opts.label).trim() : '';
    var silentIfEmpty = !!(opts && opts.silentIfEmpty);

    if (!label) {
      if (silentIfEmpty) return true;
      toast('Select an expiry date first', true);
      return false;
    }

    var dates = getModalExpiryDates();

    if (modalExpiryEditIndex >= 0) {
      if (dates.some(function (d, i) { return i !== modalExpiryEditIndex && d === label; })) {
        toast('That expiry date is already added', true);
        return false;
      }
      dates[modalExpiryEditIndex] = label;
      modalExpiryEditIndex = -1;
    } else {
      if (dates.indexOf(label) !== -1) {
        toast('That expiry date is already added', true);
        return false;
      }
      dates.push(label);
    }

    dates.sort(function (a, b) {
      return parseSingleExpiryTimestamp(a) - parseSingleExpiryTimestamp(b);
    });

    setModalValue('modalExpiryPicker', '');
    setModalExpiryDates(dates);
    return true;
  }

  function openItemModal(row, mode, expiryDateLabel, focusFieldId) {
    modalState.row = row;
    modalState.mode = mode || 'store';
    modalState.expiryDateLabel = expiryDateLabel || null;
    modalExpiryEditIndex = -1;

    var info = productInfo(row.b);

    if (mode === 'expiry') {
      $('itemModal').querySelector('.modal-card').classList.add('expiry-remove-mode');
      $('itemModalTitle').textContent = String(row.b || '');
      $('itemModalSubtitle').textContent = info ? (info.details || 'Product details') : String(row.b || '');
      $('itemModalSubtitle').classList.add('hidden');
      if ($('modalCancelBtn')) $('modalCancelBtn').classList.add('hidden');
      setModalValue('modalRemoveQty', '');
      var isExpiredTab = expiryRange === 'expired';
      var availableExpiryDates = isExpiredTab
        ? Object.keys(parseExpiredQty(row.expiredQty)).filter(function (date) { return Number(row.expiredQty[date]) > 0; })
        : parseExpiryDates(row.x).map(function (x) { return x.label; });
      var dateSelect = $('modalExpiryDateSelect');
      dateSelect.innerHTML = availableExpiryDates.map(function (date) {
        return '<option value="' + esc(date) + '">' + esc(date) + '</option>';
      }).join('');
      if (expiryDateLabel && availableExpiryDates.indexOf(expiryDateLabel) !== -1) {
        dateSelect.value = expiryDateLabel;
      }
      $('expiryRemovalReasonBlock').classList.toggle('hidden', isExpiredTab || !expiryDateLabel || !availableExpiryDates.length);
      // Each removal starts with Expiry selected; a previous item's choice must not carry over.
      document.querySelectorAll('input[name="expiryRemovalReason"]').forEach(function (radio) {
        radio.checked = radio.value === 'expiry';
      });
      $('expiredRemovalPanel').classList.remove('hidden');
      $('expiredQtyBlock').classList.remove('hidden');
      $('modalSaveBtn').classList.add('hidden');
      $('modalDeleteBtn').classList.remove('hidden');
      $('modalDeleteBtn').disabled = false;
      $('modalDeleteBtn').textContent = 'Remove';
      // Show the barcode for the item currently being processed.
      if ($('modalBarcodeWrap')) $('modalBarcodeWrap').classList.remove('hidden');
      renderModalBarcode(row.b || '');
      if ($('modalPrice')) $('modalPrice').classList.add('hidden');
      if ($('modalNotes')) $('modalNotes').classList.add('hidden');
      $('modalExpiry').closest('.modal-expiry-editor').classList.add('hidden');
      $('itemModal').classList.remove('hidden');
      $('itemModal').setAttribute('aria-hidden', 'false');
      updateModalViewportHeight();
      syncModalLockState();
      setTimeout(function () {
        var qtyInput = $('modalRemoveQty');
        if (qtyInput) qtyInput.focus();
      }, 0);
      return;
    }

    $('itemModal').querySelector('.modal-card').classList.remove('expiry-remove-mode');
    $('itemModalSubtitle').classList.remove('hidden');
    if ($('modalCancelBtn')) $('modalCancelBtn').classList.remove('hidden');
    if ($('modalBarcodeWrap')) $('modalBarcodeWrap').classList.remove('hidden');
    if ($('modalPrice')) $('modalPrice').classList.remove('hidden');
    if ($('modalNotes')) $('modalNotes').classList.remove('hidden');
    $('modalExpiry').closest('.modal-expiry-editor').classList.remove('hidden');
    $('expiredRemovalPanel').classList.add('hidden');
    $('modalSaveBtn').classList.remove('hidden');
    $('modalDeleteBtn').disabled = false;
    $('modalDeleteBtn').textContent = 'Remove';
    $('modalDeleteBtn').classList.toggle('hidden', row.sb === null && !row._serverBarcode);

    renderModalBarcode(row.b || '');
    setModalValue('modalPrice', formatPriceValue(row.p));
    setModalValue('modalNotes', row.n || '');
    setModalValue('modalExpiry', row.x || '');
    setModalValue('modalExpiryPicker', '');
    syncExpiryPickerLabel();
    renderModalExpiryDates();

    $('itemModalTitle').textContent = info && info.details ? String(info.details) : 'Item not in DB';
    $('itemModalSubtitle').textContent = '';
    $('itemModal').classList.remove('hidden');
    $('itemModal').setAttribute('aria-hidden', 'false');
      updateModalViewportHeight();
      syncModalLockState();

    var targetField = $(focusFieldId || 'modalPrice') || $('modalPrice');
    setTimeout(function () {
      if (targetField) targetField.focus();
    }, 0);
  }

  function closeItemModal() {
    $('itemModal').classList.add('hidden');
    $('itemModal').setAttribute('aria-hidden', 'true');
    syncModalLockState();
    modalState.row = null;
    modalState.mode = null;
    modalState.expiryDateLabel = null;
    modalExpiryEditIndex = -1;
  }

  document.querySelectorAll('[data-modal-close]').forEach(function (el) {
    el.addEventListener('click', closeItemModal);
  });

  document.addEventListener('focusin', function (e) {
    var el = e.target;
    if (!el.matches('input, textarea, select')) return;
    if (!el.closest('#itemModal')) return;
    if (el.disabled || el.type === 'hidden') return;

    if (typeof el.select === 'function' && el.type !== 'date') {
      setTimeout(function () {
        try { el.select(); } catch (_) {}
      }, 0);
    }
  });

  document.addEventListener('keydown', function (e) {
    if ($('itemModal').classList.contains('hidden')) return;

    if (e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      closeItemModal();
      return;
    }

    if (e.key !== 'Enter' || e.defaultPrevented) return;

    var active = document.activeElement;
    if (!active || !active.closest('#itemModal')) return;
    if (active.tagName === 'BUTTON') return;

    if (active.type === 'date') {
      e.preventDefault();
      return;
    }

    e.preventDefault();

    if (modalState.mode === 'expiry') {
      removeFromExpiryModal();
    } else {
      var saveBtn = $('modalSaveBtn');
      if (saveBtn && !saveBtn.disabled) saveBtn.click();
    }
  });

  // Enter is handled once by the modal-level document keydown listener above.
  // Do not attach duplicate per-field keyboard handlers here.

  if ($('modalPrice')) {
    $('modalPrice').addEventListener('blur', function () {
      var formatted = formatPriceValue(this.value);
      if (formatted !== this.value) this.value = formatted;
    });
  }

  if ($('modalExpiryPickerBtn')) {
    $('modalExpiryPickerBtn').addEventListener('click', function () {
      openCustomDatePicker();
    });
  }

  $('modalDeleteBtn').onclick = function () {
    if (!modalState.row) return;
    if (modalState.mode === 'expiry') {
      removeFromExpiryModal();
      return;
    }
    if (modalState.mode !== 'store') return;
    removeStoreItem(modalState.row);
  };

  function disableRemoveButton() {
    var btn = $('modalDeleteBtn');
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = 'Removing…';
  }

  function removeStoreItem(r) {
    var i = S.rows.indexOf(r);
    if (i < 0) return;

    disableRemoveButton();

    ensureLocalRowId(r);
    var serverBarcode = r._serverBarcode || r.sb || null;

    S.rows.splice(i, 1);
    searchRowsRef = null;
    persist();
    closeItemModal();
    render();


    if (!serverBarcode) {
      updateBackgroundActivity();
      return;
    }

    enqueueSyncItem({
      type: 'delete',
      localId: r._localId,
      oldBarcode: serverBarcode
    });
  }

  $('modalSaveBtn').onclick = function () {
    saveModalItem(this);
  };

  function saveModalItem() {
    var r = modalState.row;
    if (!r) return;

    if (customPickerState.day && customPickerState.month && customPickerState.year) {
      var pendingCustom = customPickerState.day + '-' + customPickerState.month + '-' + customPickerState.year;
      customPickerState.day = '';
      customPickerState.month = '';
      customPickerState.year = '';
      addOrUpdateModalExpiryDate({ label: pendingCustom, silentIfEmpty: true });
    }

    var barcode = String((r && r.b) || '').trim();
    var expiry = String(($('modalExpiry') && $('modalExpiry').value) || '').trim();
    var price = $('modalPrice') ? formatPriceValue($('modalPrice').value) : '';
    var notes = $('modalNotes') ? $('modalNotes').value : '';

    if (!barcode) return toast('Enter a barcode first', true);
    if (!validExpiryInput(expiry)) return toast('Use dd-mm-yyyy dates separated by commas', true);

    ensureLocalRowId(r);
    if (r._serverBarcode === undefined) r._serverBarcode = r.sb || null;

    r.b = barcode;
    searchRowsRef = null;
    r.p = price;
    r.n = notes;
    r.x = expiry;
    r.editing = false;

    if (S.rows.indexOf(r) === -1) {
      S.rows.unshift(r);
      searchRowsRef = null;
      // New rows are promoted independently of sorting; preserve the frozen
      // relative order of existing rows until another sort is selected.
      if (storeAppliedOrderIds) {
        var newKey = storeRowKey(r, 0);
        storeAppliedOrderIds = [newKey].concat(storeAppliedOrderIds.filter(function (id) {
          return id !== newKey;
        }));
      }
    }

    syncQueue = syncQueue.filter(function (item) {
      return !(item.localId === r._localId && item.status === 'failed');
    });

    var hasActiveRowItem = syncQueue.some(function (item) {
      return item.localId === r._localId && item.status !== 'failed';
    });

    var q = {
      type: 'upsert',
      localId: r._localId,
      oldBarcode: r._serverBarcode || null,
      useCurrentServerBarcode: hasActiveRowItem,
      payload: {
        barcode: barcode,
        price: price,
        notes: notes,
        expiryDates: expiry
      }
    };

    persist();
    enqueueSyncItem(q);
    closeItemModal();
    render();
  }

  $('modalExpiryDateSelect').addEventListener('change', function () {
    modalState.expiryDateLabel = this.value || null;
  });

  function removeFromExpiryModal() {
    var r = modalState.row;
    if (!r) return;

    var raw = String(($('modalRemoveQty') && $('modalRemoveQty').value) || '').trim();
    var isExpiredTab = expiryRange === 'expired';
    var selectedReason = document.querySelector('input[name="expiryRemovalReason"]:checked');
    var removalReason = selectedReason ? selectedReason.value : 'expiry';
    var isSold = !isExpiredTab && removalReason === 'sold';
    var qty = Number(raw);
    if (!isSold && (!raw || !isFinite(qty) || qty <= 0 || Math.floor(qty) !== qty)) {
      return toast('Enter a whole quantity greater than zero', true);
    }

    var dateSelect = $('modalExpiryDateSelect');
    var selectedExpiryDate = dateSelect && dateSelect.value ? dateSelect.value : null;
    if (!selectedExpiryDate) return toast('Select an expiry date', true);

    var qtyByDate = parseExpiredQty(r.expiredQty);
    var currentDates = parseExpiryDates(r.x).map(function (x) { return x.label; });
    var nextDates = currentDates.slice();
    var dateQty = isExpiredTab ? Number(qtyByDate[selectedExpiryDate]) || 0 : 0;

    if (isExpiredTab) {
      if (qty > dateQty) return toast('Quantity cannot be greater than the expired quantity (' + dateQty + ')', true);
      var remaining = dateQty - qty;
      if (remaining > 0) qtyByDate[selectedExpiryDate] = remaining;
      else delete qtyByDate[selectedExpiryDate];
    } else {
      if (currentDates.indexOf(selectedExpiryDate) === -1) {
        return toast('That expiry date is no longer in the local record', true);
      }
      if (!isSold) {
        qtyByDate[selectedExpiryDate] = (Number(qtyByDate[selectedExpiryDate]) || 0) + qty;
      }
      // EXPIRY and SOLD remove the date from My Store; DAMAGED leaves it there.
      if (removalReason === 'expiry' || isSold) {
        nextDates = nextDates.filter(function (date) { return date !== selectedExpiryDate; });
      }
    }

    ensureLocalRowId(r);
    if (r._serverBarcode === undefined) r._serverBarcode = r.sb || null;
    if (!isExpiredTab) r.x = nextDates.join(', ');
    r.expiredQty = qtyByDate;
    persist();
    closeItemModal();
    renderExpiry();
    render();

    syncQueue = syncQueue.filter(function (item) {
      return !(item.localId === r._localId && item.type === 'expiryState' && item.status === 'failed');
    });

    var hasActiveRowItem = syncQueue.some(function (item) {
      return item.localId === r._localId && item.status !== 'failed';
    });

    enqueueSyncItem({
      type: 'expiryState',
      localId: r._localId,
      oldBarcode: r._serverBarcode || r.sb || r.b || null,
      useCurrentServerBarcode: hasActiveRowItem,
      payload: {
        expiryDates: r.x || '',
        expiredQty: JSON.stringify(r.expiredQty)
      }
    });
  }

  function formatExpiryList(val) {
    return String(val || '')
      .split(',')
      .map(function (s) { return s.trim(); })
      .filter(Boolean)
      .join(', ');
  }

  /* RENDER MY STORE: virtualized window keeps the full data array but only
     mounts cards near the viewport. Measured heights support wrapped content. */
  var activeTabId = 'searchTab';
  var storeNeedsRender = true;
  var expiryNeedsRender = true;
  var expirySubmissionNeedsRender = true;
  var expirySubmissionCategory = '';
  var expirySubmissionRows = [];
  var expirySubmissionEstimatedCardHeight = 390;
  var expirySubmissionBuffer = 5;

  var storeCardHeightCache = Object.create(null);
  var storeSortMode = '';
  // Row IDs in the exact order produced by the last explicit sort selection.
  // Data edits and inventory mutations never recalculate this order.
  var storeAppliedOrderIds = null;
  var storeVendorFilter = '';
  var storeCategoryFilter = '';
  var storeReturnabilityFilter = '';
  var storeDisplayRows = [];
  var storeViewDirty = true;
  var storeFilterOptionsDirty = true;
  var storeHeightPrefixCache = null;
  var storeWindowContentDirty = true;
  var storeRenderedStart = -1;
  var storeRenderedEnd = -1;
  var storeEstimatedCardHeight = 112;
  var storeVirtualBuffer = 8;
  var storeVirtualFrame = 0;

  // Search tab has independent controls and only retains the latest query.
  var searchQuery = '';
  var searchDimension = 'barcode';
  var searchSortMode = 'barcode-asc';
  var searchVendorFilter = '';
  var searchCategoryFilter = '';
  var searchReturnabilityFilter = '';
  var searchResultRows = [];


  var priceCategoryFilter = '';
  var priceVendorFilter = '';
  var priceBarcodeSearch = '';
  var priceNeedsRender = true;

  function storeRowKey(row, index) {
    if (row) return String(ensureLocalRowId(row));
    return 'row-' + index;
  }

  function moveStoreRowToTop(row) {
    if (!row) return;
    var index = S.rows.indexOf(row);
    if (index <= 0) return;

    S.rows.splice(index, 1);
    S.rows.unshift(row);
    searchRowsRef = null;

    // Scanning is independent of sorting: promote this row while preserving
    // the relative order of every other row in the last applied sort.
    if (storeAppliedOrderIds) {
      var key = storeRowKey(row, index);
      storeAppliedOrderIds = [key].concat(storeAppliedOrderIds.filter(function (id) {
        return id !== key;
      }));
    }

    storeViewDirty = true;
    storeHeightPrefixCache = null;
    storeCardHeightCache = Object.create(null);
    storeWindowContentDirty = true;
    storeNeedsRender = true;
    persist();
    render();
  }

  function storeCardMarkup(r, i, showProductImage) {
    var v = vendorInfo(r.b) || [];
    var vendorCode = v[0] == null ? '' : String(v[0]);
    var vendorNameText = v[1] == null ? '' : String(v[1]);
    var categoryDetails = categoryName(r.b);
    var returnabilityDetails = returnabilityName(r.b);
    var expiryText = formatExpiryList(r.x);
    var notesText = r.n == null ? '' : String(r.n);
    var stateClass = r.editing ? ' edited' : '';
    var priceText = r.p == null ? '' : formatPriceValue(r.p);
    // This value must be local to each card render. Without it,
    // storeCardMarkup throws ReferenceError and neither Store nor Search
    // can render any product cards.
    var hasPrice = r.p != null && String(r.p).trim() !== '';

    var imageRow = '<div class="search-card-image-row image-slot image-pending"><span class="image-fallback">Image Unavailable</span><img src="https://armanhossaindeveloper.github.io/ArmanHostPages/assets/images/barcodeproducts/' + encodeURIComponent(String(r.b || '')) + '" alt="Product image" loading="lazy" decoding="async" fetchpriority="low" onload="this.parentNode.classList.remove(\'image-pending\');this.parentNode.classList.add(\'image-loaded\')" onerror="this.style.display=\'none\';this.parentNode.classList.remove(\'image-pending\');this.parentNode.classList.add(\'image-error\')"></div>';
    return '<article class="store-item-card expanded' + stateClass + '" data-i="' + i + '" data-vkey="' + esc(storeRowKey(r, i)) + '">' + imageRow +
      '<div class="store-card-row store-card-row-1"><span class="store-card-barcode">' + esc(r.b || '') + '</span>' +
      (hasPrice ? '<span class="store-card-price">' + esc(priceText) + '</span>' : '') + '</div>' +
      '<div class="store-card-row store-card-row-2">' + esc(joinWithDash(sku(r.b), details(r.b))) + '</div>' +
      '<div class="store-card-row store-card-row-3">' + esc(joinWithDash(vendorCode, vendorNameText)) + '</div>' +
      '<div class="store-card-row store-card-row-4">' + esc(joinWithDash(categoryDetails, returnabilityDetails)) + '</div>' +
      '<div class="store-card-row store-card-row-5">' + esc(expiryText) + '</div>' +
      '<div class="store-card-row store-card-row-6">' + esc(notesText) + '</div>' +
      '</article>';
  }

  function storeHeightPrefix() {
    if (storeHeightPrefixCache) return storeHeightPrefixCache;
    var prefix = new Array(storeDisplayRows.length + 1);
    prefix[0] = 0;
    for (var i = 0; i < storeDisplayRows.length; i++) {
      var entry = storeDisplayRows[i];
      prefix[i + 1] = prefix[i] + (storeCardHeightCache[storeRowKey(entry.row, entry.index)] || storeEstimatedCardHeight) + 8;
    }
    storeHeightPrefixCache = prefix;
    return prefix;
  }

  function storeMasterInfo(row) {
    var m = masterFind(row && row.b);
    var vendorId = m && m[3] != null ? String(m[3]) : '';
    var categoryId = m && m[4] != null ? String(m[4]) : '';
    var vendor = S.master && !Array.isArray(S.master) && S.master.vendors ? S.master.vendors[vendorId] : null;
    var returnabilityId = vendor && vendor[2] != null ? String(vendor[2]) : '';
    return { vendorId: vendorId, categoryId: categoryId, returnabilityId: returnabilityId };
  }

  function storeSortValue(a, b, mode) {
    var av, bv;
    if (mode.indexOf('barcode') === 0) { av = a.row.b || ''; bv = b.row.b || ''; }
    else if (mode.indexOf('vendor') === 0) { av = a.info.vendorId; bv = b.info.vendorId; }
    else if (mode.indexOf('category') === 0) { av = a.info.categoryId; bv = b.info.categoryId; }
    else { av = a.price; bv = b.price; }
    var cmp = mode.indexOf('price') === 0 ? av - bv : String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: 'base' });
    return mode.endsWith('desc') ? -cmp : cmp;
  }

  // This predicate is the single source of truth for My Store filtering.
  // Both initial list construction and live synchronization must use it.
  function storeRowMatchesFilters(row) {
    var info = storeMasterInfo(row);
    return (!storeVendorFilter || info.vendorId === storeVendorFilter) &&
      (!storeCategoryFilter || info.categoryId === storeCategoryFilter) &&
      (!storeReturnabilityFilter || info.returnabilityId === storeReturnabilityFilter);
  }

  function buildStoreDisplayRows() {
    var next = [];
    var rowsById = Object.create(null);
    var indexById = Object.create(null);
    var orderedRows = [];

    // Build current-row lookup once. This avoids re-running the selected
    // sort when prices, vendor/category metadata, or the inventory changes.
    for (var i = 0; i < S.rows.length; i++) {
      var currentRow = S.rows[i];
      var currentId = storeRowKey(currentRow, i);
      rowsById[currentId] = currentRow;
      indexById[currentId] = i;
    }

    if (storeAppliedOrderIds) {
      var seen = Object.create(null);

      // Preserve the exact order captured when the user last selected a sort.
      for (var oi = 0; oi < storeAppliedOrderIds.length; oi++) {
        var orderedId = storeAppliedOrderIds[oi];
        if (rowsById[orderedId]) {
          orderedRows.push(rowsById[orderedId]);
          seen[orderedId] = true;
        }
      }

      // New rows are not automatically sorted. Keep their normal insertion
      // order ahead of the frozen snapshot, without moving existing rows.
      for (var ni = 0; ni < S.rows.length; ni++) {
        var newRow = S.rows[ni];
        var newId = storeRowKey(newRow, ni);
        if (!seen[newId]) orderedRows.unshift(newRow);
      }
    } else {
      orderedRows = S.rows.slice();
    }

    for (var j = 0; j < orderedRows.length; j++) {
      var row = orderedRows[j];
      var rowId = storeRowKey(row, j);
      var info = storeMasterInfo(row);
      if ((storeVendorFilter && info.vendorId !== storeVendorFilter) ||
          (storeCategoryFilter && info.categoryId !== storeCategoryFilter) ||
          (storeReturnabilityFilter && info.returnabilityId !== storeReturnabilityFilter)) continue;
      next.push({
        row: row,
        index: indexById[rowId] == null ? S.rows.indexOf(row) : indexById[rowId],
        info: info,
        price: Number(row.p) || 0
      });
    }

    storeDisplayRows = next;
    storeHeightPrefixCache = null;
    storeWindowContentDirty = true;
  }

  function populateStoreFilterOptions() {
    var vendorSelect = $('storeVendorFilter');
    var categorySelect = $('storeCategoryFilter');
    var returnSelect = $('storeReturnabilityFilter');
    if (!vendorSelect || !categorySelect || !returnSelect) return;
    var vendors = {}, categories = {}, returns = {};
    S.rows.forEach(function (row) {
      var info = storeMasterInfo(row);
      if (info.vendorId) vendors[info.vendorId] = true;
      if (info.categoryId) categories[info.categoryId] = true;
      if (info.returnabilityId) returns[info.returnabilityId] = true;
    });
    function fill(select, firstLabel, values, labels, current) {
      var ids = Object.keys(values).sort(function (a, b) { return String(labels[a] || a).localeCompare(String(labels[b] || b), undefined, { numeric: true, sensitivity: 'base' }); });
      select.innerHTML = '<option value="">' + firstLabel + '</option>' + ids.map(function (id) { return '<option value="' + esc(id) + '">' + esc(labels[id] || id) + '</option>'; }).join('');
      select.value = values[current] ? current : '';
    }
    var master = S.master && !Array.isArray(S.master) ? S.master : {};
    var vendorLabels = {}, categoryLabels = {}, returnLabels = {};
    Object.keys(vendors).forEach(function (id) { var v = master.vendors && master.vendors[id] || []; vendorLabels[id] = [v[0], v[1]].filter(Boolean).join(' — ') || ('Vendor ' + id); });
    Object.keys(categories).forEach(function (id) { categoryLabels[id] = master.categories && master.categories[id] || ('Category ' + id); });
    Object.keys(returns).forEach(function (id) { returnLabels[id] = master.returnability && master.returnability[id] || id; });
    fill(vendorSelect, 'All vendors', vendors, vendorLabels, storeVendorFilter);
    fill(categorySelect, 'All categories', categories, categoryLabels, storeCategoryFilter);
    fill(returnSelect, 'All returnability', returns, returnLabels, storeReturnabilityFilter);
  }

  function storeIndexAtOffset(prefix, offset) {
    var lo = 0, hi = prefix.length - 1;
    while (lo < hi) {
      var mid = Math.floor((lo + hi + 1) / 2);
      if (prefix[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return Math.min(lo, Math.max(0, storeDisplayRows.length - 1));
  }

  function renderStoreWindow() {
    // Do not build or measure the Store list while its tab is hidden.
    if (activeTabId !== 'inventoryTab') {
      storeNeedsRender = true;
      return;
    }
    var host = $('rows');
    if (!host) return;
    if (storeFilterOptionsDirty) {
      populateStoreFilterOptions();
      storeFilterOptionsDirty = false;
    }
    if (storeViewDirty) {
      buildStoreDisplayRows();
      storeViewDirty = false;
    }
    if (!storeDisplayRows.length) {
      var emptyMarkup = S.rows.length ? '<div class="expiry-empty">No store items match these filters.</div>' : '';
      if (storeWindowContentDirty || storeRenderedStart !== 0 || host.innerHTML !== emptyMarkup) host.innerHTML = emptyMarkup;
      storeRenderedStart = 0;
      storeRenderedEnd = 0;
      storeWindowContentDirty = false;
      storeNeedsRender = false;
      return;
    }

    var prefix = storeHeightPrefix();
    // The My Store list owns its scroll area, so virtualize against its local scrollTop.
    var viewportTop = Math.max(0, host.scrollTop - 300);
    var viewportBottom = Math.max(0, host.scrollTop + host.clientHeight + 300);
    var start = Math.max(0, storeIndexAtOffset(prefix, viewportTop) - storeVirtualBuffer);
    var end = Math.min(storeDisplayRows.length, storeIndexAtOffset(prefix, viewportBottom) + storeVirtualBuffer + 1);

    // Scrolling within the already-mounted virtual window needs no DOM work.
    if (!storeWindowContentDirty && start === storeRenderedStart && end === storeRenderedEnd) {
      storeNeedsRender = false;
      return;
    }

    var html = '<div class="store-virtual-spacer" aria-hidden="true" style="height:' + prefix[start] + 'px"></div>';
    for (var i = start; i < end; i++) {
      var entry = storeDisplayRows[i];
      html += storeCardMarkup(entry.row, entry.index, true);
    }
    html += '<div class="store-virtual-spacer" aria-hidden="true" style="height:' + Math.max(0, prefix[storeDisplayRows.length] - prefix[end]) + 'px"></div>';
    host.innerHTML = html;
    storeRenderedStart = start;
    storeRenderedEnd = end;
    storeWindowContentDirty = false;

    // Measure actual card heights so long notes / wrapped text remain accurately scrollable.
    var cards = host.querySelectorAll('.store-item-card');
    var changed = false;
    cards.forEach(function (card) {
      var key = card.getAttribute('data-vkey');
      var height = card.getBoundingClientRect().height;
      if (key && height > 0 && Math.abs((storeCardHeightCache[key] || 0) - height) > 1) {
        storeCardHeightCache[key] = height;
        changed = true;
      }
    });
    if (changed) {
      storeHeightPrefixCache = null;
      var measuredPrefix = storeHeightPrefix();
      var spacers = host.querySelectorAll('.store-virtual-spacer');
      if (spacers[0]) spacers[0].style.height = measuredPrefix[start] + 'px';
      if (spacers[1]) spacers[1].style.height = Math.max(0, measuredPrefix[storeDisplayRows.length] - measuredPrefix[end]) + 'px';
    }
    storeNeedsRender = false;
  }

  function scheduleStoreWindowRender() {
    if (activeTabId !== 'inventoryTab' || storeVirtualFrame) return;
    storeVirtualFrame = window.requestAnimationFrame(function () {
      storeVirtualFrame = 0;
      renderStoreWindow();
    });
  }

  var storeRowsHost = $('rows');
  if (storeRowsHost) storeRowsHost.addEventListener('scroll', scheduleStoreWindowRender, { passive: true });
  window.addEventListener('scroll', scheduleStoreWindowRender, { passive: true });
  window.addEventListener('resize', scheduleStoreWindowRender);

  function populatePriceCheckFilters() {
    var vendorSelect = $('priceVendorFilter');
    var categorySelect = $('priceCategoryFilter');
    if (!vendorSelect || !categorySelect) return;
    var vendors = {}, categories = {};
    S.rows.forEach(function (row) {
      var info = storeMasterInfo(row);
      if (info.vendorId) vendors[info.vendorId] = true;
      if (info.categoryId) categories[info.categoryId] = true;
    });
    var master = S.master && !Array.isArray(S.master) ? S.master : {};
    var vendorLabels = {}, categoryLabels = {};
    Object.keys(vendors).forEach(function (id) {
      var v = master.vendors && master.vendors[id] || [];
      vendorLabels[id] = [v[0], v[1]].filter(Boolean).join(' — ') || ('Vendor ' + id);
    });
    Object.keys(categories).forEach(function (id) {
      categoryLabels[id] = master.categories && master.categories[id] || ('Category ' + id);
    });
    function fill(select, label, values, labels, current) {
      var ids = Object.keys(values).sort(function (a, b) {
        return String(labels[a] || a).localeCompare(String(labels[b] || b), undefined,
          { numeric: true, sensitivity: 'base' });
      });
      select.innerHTML = '<option value="">' + label + '</option>' +
        ids.map(function (id) {
          return '<option value="' + esc(id) + '">' + esc(labels[id] || id) + '</option>';
        }).join('');
      select.value = values[current] ? current : '';
    }
    fill(categorySelect, 'All categories', categories, categoryLabels, priceCategoryFilter);
    fill(vendorSelect, 'All vendors', vendors, vendorLabels, priceVendorFilter);
    priceCategoryFilter = categorySelect.value;
    priceVendorFilter = vendorSelect.value;
  }

  function renderPriceCheck() {
    if (activeTabId !== 'priceTab') {
      priceNeedsRender = true;
      return;
    }
    populatePriceCheckFilters();
    var list = $('priceCheckList');
    var empty = $('priceCheckEmpty');
    if (!list || !empty) return;
    var rows;
    if (priceBarcodeSearch) {
      var match = findStoreRowByBarcode(priceBarcodeSearch);
      rows = match ? [match] : [];
    } else {
      rows = S.rows.filter(function (row) {
        var info = storeMasterInfo(row);
        return (!priceCategoryFilter || info.categoryId === priceCategoryFilter) &&
          (!priceVendorFilter || info.vendorId === priceVendorFilter);
      });
    }
    list.innerHTML = rows.map(function (row) {
      var price = row.p == null || String(row.p).trim() === '' ? '—' : formatPriceValue(row.p);
      var itemDescription = details(row.b);
      return '<article class="store-item-card price-check-item">' +
        '<div class="store-card-row store-card-row-1">' +
          '<span class="store-card-barcode">' + esc(row.b || '') + '</span>' +
          '<span class="store-card-price">' + esc(price) + '</span>' +
        '</div>' +
        '<div class="store-card-row store-card-row-2">' + esc(itemDescription) + '</div>' +
        '</article>';
    }).join('');
    empty.classList.toggle('hidden', rows.length > 0);
    empty.textContent = priceBarcodeSearch
      ? 'No matching item found in My Store.'
      : 'No store items match these filters.';
    priceNeedsRender = false;
  }

  function handlePriceBarcodeLookup(rawCode) {
    var code = String(rawCode || '').trim();
    if (!code) return;
    if ($('priceBarcodeInput')) $('priceBarcodeInput').value = '';
    var existing = findStoreRowByBarcode(code);
    if (!existing) {
      priceBarcodeSearch = '';
      renderPriceCheck();
      toast('Barcode not found in My Store', true);
      return;
    }
    priceBarcodeSearch = String(existing.b || code).trim();
    renderPriceCheck();
  }

  function render() {
    $('whoName').textContent = S.user || '';
    updateUserStatus();
    // render() follows inventory mutations: rebuild the filtered view once here,
    // never from the scroll handler. Scroll frames only render the cached window.
    storeViewDirty = true;
    storeFilterOptionsDirty = true;
    storeNeedsRender = true;
    priceNeedsRender = true;
    expirySubmissionNeedsRender = true;
    renderStoreWindow();
    renderPriceCheck();
    counts();
    renderExpiry();
    if (activeTabId === 'expirySubmissionTab') renderExpirySubmission();
  }

  function joinWithDash(a, b) {
    a = a == null ? '' : String(a).trim();
    b = b == null ? '' : String(b).trim();
    if (a && b) return a + ' - ' + b;
    return a || b;
  }

  ['priceCategoryFilter', 'priceVendorFilter'].forEach(function (id) {
    $(id).addEventListener('change', function () {
      if (id === 'priceCategoryFilter') priceCategoryFilter = this.value || '';
      if (id === 'priceVendorFilter') priceVendorFilter = this.value || '';
      priceBarcodeSearch = '';
      priceNeedsRender = true;
      renderPriceCheck();
    });
  });

  $('priceBarcodeInput').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    handlePriceBarcodeLookup(this.value);
  });

  $('priceClearSearchBtn').addEventListener('click', function () {
    priceBarcodeSearch = '';
    if ($('priceBarcodeInput')) $('priceBarcodeInput').value = '';
    renderPriceCheck();
  });

  $('priceScanBarcodeBtn').addEventListener('click', function () {
    activeBarcodeScanHandler = handlePriceBarcodeLookup;
    startBarcodeScanner();
  });

  $('storeSort').addEventListener('change', function () {
    storeSortMode = this.value || '';
    if (storeSortMode) {
      var sortableRows = S.rows.map(function (row, index) {
        return {
          row: row,
          index: index,
          info: storeMasterInfo(row),
          price: Number(row.p) || 0
        };
      });
      sortableRows.sort(function (a, b) {
        return storeSortValue(a, b, storeSortMode) || (a.index - b.index);
      });
      storeAppliedOrderIds = sortableRows.map(function (entry) {
        return storeRowKey(entry.row, entry.index);
      });
    } else {
      // Manual Order is also an explicit user choice.
      storeAppliedOrderIds = null;
    }
    storeViewDirty = true;
    storeHeightPrefixCache = null;
    storeCardHeightCache = Object.create(null);
    storeNeedsRender = true;
    renderStoreWindow();
  });
  ['storeVendorFilter', 'storeCategoryFilter', 'storeReturnabilityFilter'].forEach(function (id) {
    $(id).addEventListener('change', function () {
      if (id === 'storeVendorFilter') storeVendorFilter = this.value;
      if (id === 'storeCategoryFilter') storeCategoryFilter = this.value;
      if (id === 'storeReturnabilityFilter') storeReturnabilityFilter = this.value;
      storeViewDirty = true;
      storeCardHeightCache = Object.create(null);
      storeNeedsRender = true;
      renderStoreWindow();
      counts();
    });
  });
  $('storeClearFilters').addEventListener('click', function () {
    storeVendorFilter = storeCategoryFilter = storeReturnabilityFilter = '';
    storeViewDirty = true;
    storeHeightPrefixCache = null;
    storeNeedsRender = true;
    renderStoreWindow();
    counts();
  });

  $('rows').addEventListener('click', function (e) {
    var card = e.target.closest('.store-item-card');
    if (!card) return;

    var i = +card.dataset.i;
    var r = S.rows[i];
    if (r) openItemModal(r, 'store');
  });

  /* --------------------------------
     MY STORE BARCODE INPUT & SCANNER
  -------------------------------- */
  function findStoreRowByBarcode(code) {
    var target = String(code || '').trim().toLowerCase();
    if (!target) return null;

    return S.rows.find(function (r) {
      return String(r && r.b ? r.b : '').trim().toLowerCase() === target;
    }) || null;
  }

  function handleStoreBarcodeLookup(rawCode) {
    var code = String(rawCode || '').trim();
    if (!code) return;

    var existing = findStoreRowByBarcode(code);
    if ($('storeBarcodeInput')) {
      $('storeBarcodeInput').value = '';
    }

    if (existing) {
      // Scanning always promotes the matched item, without reapplying sort.
      moveStoreRowToTop(existing);
      openItemModal(existing, 'store', null, 'modalExpiryPicker');
      return;
    }

    openItemModal({
      b: code,
      p: '',
      n: '',
      x: '',
      sb: null,
      _serverBarcode: null,
      expiredQty: {},
      editing: false
    }, 'store', null, 'modalExpiryPicker');
  }

  $('storeBarcodeInput').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    handleStoreBarcodeLookup(this.value);
  });

  var barcodeStream = null;
  var barcodeDetector = null;
  var barcodeScanFrame = null;
  var scannerActive = false;
  var barcodeScanBusy = false;
  var barcodeVideo = null;
  var html5BarcodeScanner = null;
  var activeBarcodeScanHandler = handleStoreBarcodeLookup;

  // Keep this list aligned with the linear formats used by the native scanner.
  // QR Code, Data Matrix, Aztec and PDF417 are intentionally excluded.
  var supportedLinearBarcodeFormats = [
    'code_128', 'code_39', 'code_93', 'codabar',
    'ean_13', 'ean_8', 'itf', 'upc_a', 'upc_e'
  ];

  // html5-qrcode uses its own enum names for the same linear formats.
  function getHtml5BarcodeFormats() {
    if (!window.Html5QrcodeSupportedFormats) return [];
    var names = [
      'CODE_128', 'CODE_39', 'CODE_93', 'CODABAR',
      'EAN_13', 'EAN_8', 'ITF', 'UPC_A', 'UPC_E'
    ];
    return names.map(function (name) {
      return window.Html5QrcodeSupportedFormats[name];
    }).filter(function (format) {
      return typeof format === 'number';
    });
  }

  // This is deliberately global so the scan workflow can make one simple
  // capability check regardless of which screen initiated the scan.
  window.isBarcodeDetector = false;

  function loadHtml5QrcodeLibrary() {
    // This function is called only when native BarcodeDetector is unavailable.
    // No html5-qrcode script request is made on browsers using the native API.
    return new Promise(function (resolve, reject) {
      if (typeof window.Html5Qrcode === 'function') {
        resolve();
        return;
      }

      var script = document.createElement('script');
      script.src = 'https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js';
      script.async = true;
      script.onload = function () {
        if (typeof window.Html5Qrcode === 'function') {
          resolve();
        } else {
          reject(new Error('The fallback barcode scanner library did not initialize.'));
        }
      };
      script.onerror = function () {
        reject(new Error('The fallback barcode scanner library could not be loaded. Check your internet connection and reload the page.'));
      };
      document.head.appendChild(script);
    });
  }

  async function initializeBarcodeScannerSupport() {
    window.isBarcodeDetector = false;

    if ('BarcodeDetector' in window &&
        typeof window.BarcodeDetector.getSupportedFormats === 'function') {
      try {
        var nativeFormats = await window.BarcodeDetector.getSupportedFormats();
        window.isBarcodeDetector = supportedLinearBarcodeFormats.some(function (format) {
          return nativeFormats.indexOf(format) !== -1;
        });
      } catch (err) {
        window.isBarcodeDetector = false;
      }
    }

    // Load the fallback library only on browsers that cannot use the native
    // BarcodeDetector for any of this project's supported linear formats.
    if (!window.isBarcodeDetector) {
      await loadHtml5QrcodeLibrary();
    }
  }

  // Run capability detection as soon as this page's app code loads.
  var barcodeDetectorSupportReady = initializeBarcodeScannerSupport();

  async function stopBarcodeScanner() {
    var modal = $('scannerModal');
    if (modal) {
      modal.classList.add('hidden');
      modal.setAttribute('aria-hidden', 'true');
    }

    scannerActive = false;
    barcodeScanBusy = false;

    if (barcodeScanFrame !== null) {
      cancelAnimationFrame(barcodeScanFrame);
      barcodeScanFrame = null;
    }

    if (html5BarcodeScanner) {
      var scannerToClear = html5BarcodeScanner;
      html5BarcodeScanner = null;
      try {
        await scannerToClear.stop();
      } catch (_) {}
      try {
        await scannerToClear.clear();
      } catch (_) {}
    }

    if (barcodeVideo) {
      try { barcodeVideo.pause(); } catch (_) {}
      barcodeVideo.srcObject = null;
      barcodeVideo.remove();
      barcodeVideo = null;
    }

    if (barcodeStream) {
      barcodeStream.getTracks().forEach(function (track) {
        try { track.stop(); } catch (_) {}
      });
      barcodeStream = null;
    }

    barcodeDetector = null;
    var reader = $('barcodeReader');
    if (reader) reader.replaceChildren();
  }

  async function handleDetectedBarcode(code) {
    var normalizedCode = String(code || '').trim();
    if (!normalizedCode || !scannerActive) return;

    scannerActive = false;
    await stopBarcodeScanner();
    (activeBarcodeScanHandler || handleStoreBarcodeLookup)(normalizedCode);
    activeBarcodeScanHandler = handleStoreBarcodeLookup;
  }

  async function scanBarcodeFrame() {
    if (!scannerActive || !barcodeVideo || !barcodeDetector) return;

    if (!barcodeScanBusy && barcodeVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      barcodeScanBusy = true;
      try {
        var results = await barcodeDetector.detect(barcodeVideo);
        if (scannerActive && results && results.length) {
          var code = String(results[0].rawValue || '').trim();
          if (code) {
            await handleDetectedBarcode(code);
            return;
          }
        }
      } catch (err) {
        // A frame may be undecodable while the camera is moving; keep scanning.
      } finally {
        barcodeScanBusy = false;
      }
    }

    if (scannerActive) {
      barcodeScanFrame = requestAnimationFrame(scanBarcodeFrame);
    }
  }

  async function startNativeBarcodeScanner(reader, statusEl) {
    var supported = await window.BarcodeDetector.getSupportedFormats();
    var formats = supported.filter(function (format) {
      return supportedLinearBarcodeFormats.indexOf(format) !== -1;
    });

    if (!formats.length) {
      throw new Error('This browser does not report any supported linear barcode formats.');
    }

    barcodeDetector = new window.BarcodeDetector({ formats: formats });
    barcodeStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 }
      }
    });

    barcodeVideo = document.createElement('video');
    barcodeVideo.className = 'barcode-video';
    barcodeVideo.setAttribute('playsinline', '');
    barcodeVideo.setAttribute('autoplay', '');
    barcodeVideo.setAttribute('muted', '');
    barcodeVideo.muted = true;
    barcodeVideo.srcObject = barcodeStream;

    reader.replaceChildren(barcodeVideo);
    await barcodeVideo.play();

    scannerActive = true;
    if (statusEl) statusEl.textContent = 'Point your camera at a barcode';
    barcodeScanFrame = requestAnimationFrame(scanBarcodeFrame);
  }

  async function startHtml5BarcodeScanner(reader, statusEl) {
    if (typeof window.Html5Qrcode !== 'function') {
      throw new Error('The fallback barcode scanner library could not be loaded. Check your internet connection and reload the page.');
    }

    var formats = getHtml5BarcodeFormats();
    if (!formats.length) {
      throw new Error('No supported linear barcode formats are available in the fallback scanner.');
    }

    reader.replaceChildren();
    html5BarcodeScanner = new window.Html5Qrcode('barcodeReader', {
      formatsToSupport: formats,
      verbose: false
    });

    scannerActive = true;
    if (statusEl) statusEl.textContent = 'Starting camera…';

    await html5BarcodeScanner.start(
      { facingMode: 'environment' },
      {
        fps: 12,
        formatsToSupport: formats,
        qrbox: function (viewfinderWidth, viewfinderHeight) {
          return {
            width: Math.floor(viewfinderWidth * 0.9),
            height: Math.floor(viewfinderHeight * 0.35)
          };
        },
        aspectRatio: 1.777778
      },
      function (decodedText) {
        if (scannerActive) handleDetectedBarcode(decodedText);
      },
      function () {
        // Ignore per-frame decode misses; scanning continues.
      }
    );

    if (statusEl) statusEl.textContent = 'Point your camera at a barcode';
  }

  async function startBarcodeScanner() {
    var modal = $('scannerModal');
    var statusEl = $('scannerStatus');
    var reader = $('barcodeReader');
    if (!modal || !reader) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('Camera access requires HTTPS and a supported browser.', true);
      return;
    }

    await stopBarcodeScanner();

    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    if (statusEl) statusEl.textContent = 'Starting camera…';

    try {
      await barcodeDetectorSupportReady;
      if (window.isBarcodeDetector) {
        await startNativeBarcodeScanner(reader, statusEl);
      } else {
        await startHtml5BarcodeScanner(reader, statusEl);
      }
    } catch (err) {
      await stopBarcodeScanner();
      if (statusEl) statusEl.textContent = 'Camera unavailable. Check camera permission and try again.';
      toast(
        'Could not start barcode scanner: ' +
          (err && err.message ? err.message : 'Camera permission denied or unavailable'),
        true
      );
    }
  }

  $('scanBarcodeBtn').addEventListener('click', function () {
    activeBarcodeScanHandler = handleStoreBarcodeLookup;
    startBarcodeScanner();
  });

  document.querySelectorAll('[data-scanner-close]').forEach(function (el) {
    el.addEventListener('click', function () {
      stopBarcodeScanner();
    });
  });

  /* CONFIRM EDIT TO USER SHEET */
  function validExpiryInput(value) {
    var raw = String(value || '').trim();
    if (!raw) return true;
    return raw.split(',').every(function (part) {
      var m = part.trim().match(/^(\d{2})-(\d{2})-(\d{4})$/);
      if (!m) return false;
      var day = Number(m[1]);
      var month = Number(m[2]);
      return day >= 0 && day <= 31 && month >= 1 && month <= 12;
    });
  }

  /* --------------------------------
     SEARCH TAB
     Read-only search across the full master product database: numeric terms match exact barcode and SKU; text terms match product names.
  -------------------------------- */

  function searchTextNormalize(value) {
    return String(value == null ? '' : value).toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function productNameContains(query, name) {
    var q = searchTextNormalize(query);
    var n = searchTextNormalize(name);
    return !!q && n.indexOf(q) !== -1;
  }

  function searchIsNumericOnly(query) {
    return /^\d+$/.test(String(query || '').trim());
  }

  function searchCatalogEntries() {
    var storedByBarcode = Object.create(null);
    S.rows.forEach(function (row) {
      storedByBarcode[String(row && row.b || '').trim()] = row;
    });

    return masterProducts().map(function (product, index) {
      if (!product || product[1] == null || String(product[1]).trim() === '') return null;
      var barcode = String(product[1]).trim();
      // Reuse Store data when available; otherwise make a display-only row
      // backed by the master catalog product.
      var row = storedByBarcode[barcode] || { b: barcode, p: '', x: '', n: '' };
      return { row: row, index: index, product: product };
    }).filter(Boolean);
  }

  // Build searchable indexes once per master-products array. Barcode and SKU
  // searches then use direct lookups instead of scanning every product on each
  // Enter press. Product-name search reuses pre-normalized names.
  var searchIndexProductsRef = null;
  var searchBarcodeIndex = Object.create(null);
  var searchSkuIndex = Object.create(null);
  var searchNameIndex = [];
  var searchRowsRef = null;
  var searchRowsByBarcode = Object.create(null);

  function ensureSearchRowMap() {
    if (searchRowsRef === S.rows) return;
    searchRowsRef = S.rows;
    searchRowsByBarcode = Object.create(null);
    S.rows.forEach(function (row) {
      var code = String(row && row.b || '').trim();
      if (code) searchRowsByBarcode[code] = row;
    });
  }

  function ensureSearchIndexes() {
    var products = masterProducts();
    if (searchIndexProductsRef === products) return;
    searchIndexProductsRef = products;
    searchBarcodeIndex = Object.create(null);
    searchSkuIndex = Object.create(null);
    searchNameIndex = [];
    products.forEach(function (product, index) {
      if (!product || product[1] == null || String(product[1]).trim() === '') return;
      var entry = { product: product, index: index };
      var barcode = String(product[1]).trim();
      var skuValue = String(product[0] == null ? '' : product[0]).trim();
      if (barcode) (searchBarcodeIndex[barcode] || (searchBarcodeIndex[barcode] = [])).push(entry);
      if (skuValue) (searchSkuIndex[skuValue] || (searchSkuIndex[skuValue] = [])).push(entry);
      var normalizedName = searchTextNormalize(product[2]);
      if (normalizedName) searchNameIndex.push({ entry: entry, name: normalizedName });
    });
  }

  function searchIndexedRows(query, dimension) {
    ensureSearchIndexes();
    var target = String(query || '').trim();
    var matches = [];
    var index = dimension === 'barcode' ? searchBarcodeIndex :
      (dimension === 'sku' ? searchSkuIndex : null);

    if (index) {
      var found = index[target] || [];
      ensureSearchRowMap();
      found.forEach(function (item) {
        var barcode = String(item.product[1]).trim();
        var row = searchRowsByBarcode[barcode] || { b: barcode, p: '', x: '', n: '' };
        var info = storeMasterInfo(row);
        matches.push({ row: row, index: item.index, info: info, price: Number(row.p) || 0 });
      });
      return matches;
    }

    var normalizedQuery = searchTextNormalize(target);
    if (!normalizedQuery) return matches;
    ensureSearchRowMap();
    searchNameIndex.forEach(function (item) {
      if (item.name.indexOf(normalizedQuery) !== -1) {
        var barcode = String(item.entry.product[1]).trim();
        var row = searchRowsByBarcode[barcode] || { b: barcode, p: '', x: '', n: '' };
        var info = storeMasterInfo(row);
        matches.push({ row: row, index: item.entry.index, info: info, price: Number(row.p) || 0 });
      }
    });
    return matches;
  }

  function searchPassesFilters(entry) {
    var info = entry.info;
    return (!searchVendorFilter || info.vendorId === searchVendorFilter) &&
      (!searchCategoryFilter || info.categoryId === searchCategoryFilter) &&
      (!searchReturnabilityFilter || info.returnabilityId === searchReturnabilityFilter);
  }

  // Filter choices depend on the master catalog, not on the current query.
  // Cache the generated option lists instead of rebuilding them on each render.
  var searchFilterMasterRef = null;

  function populateSearchFilters() {
    var masterRef = S.master;
    if (searchFilterMasterRef === masterRef) return;
    searchFilterMasterRef = masterRef;

    var vendors = {}, categories = {}, returns = {};
    searchCatalogEntries().forEach(function (entry) {
      var info = storeMasterInfo(entry.row);
      if (info.vendorId) vendors[info.vendorId] = true;
      if (info.categoryId) categories[info.categoryId] = true;
      if (info.returnabilityId) returns[info.returnabilityId] = true;
    });
    var master = S.master && !Array.isArray(S.master) ? S.master : {};
    var vendorLabels = {}, categoryLabels = {}, returnLabels = {};
    Object.keys(vendors).forEach(function (id) {
      var v = master.vendors && master.vendors[id] || [];
      vendorLabels[id] = [v[0], v[1]].filter(Boolean).join(' — ') || ('Vendor ' + id);
    });
    Object.keys(categories).forEach(function (id) {
      categoryLabels[id] = master.categories && master.categories[id] || ('Category ' + id);
    });
    Object.keys(returns).forEach(function (id) {
      returnLabels[id] = master.returnability && master.returnability[id] || id;
    });
    var searchFilterCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    function fill(id, label, values, labels) {
      var select = $(id);
      var ids = Object.keys(values).sort(function (a, b) {
        return searchFilterCollator.compare(String(labels[a] || a), String(labels[b] || b));
      });
      select.innerHTML = '<option value="">'+ label +'</option>' +
        ids.map(function (key) { return '<option value="' + esc(key) + '">' + esc(labels[key] || key) + '</option>'; }).join('');
    }
    fill('searchVendorFilter', 'All vendors', vendors, vendorLabels);
    fill('searchCategoryFilter', 'All categories', categories, categoryLabels);
    fill('searchReturnabilityFilter', 'All returnability', returns, returnLabels);
  }

  function renderSearchResults() {
    var host = $('searchRows');
    if (!host) return;
    populateSearchFilters();
    var rows = searchResultRows.filter(searchPassesFilters);
    if (searchSortMode) rows.sort(function (a, b) {
      return storeSortValue(a, b, searchSortMode) || (a.index - b.index);
    });
    $('searchCount').textContent = rows.length + ' items';
    if (!searchQuery) {
      host.innerHTML = '';
      $('searchEmpty').textContent = 'Enter a barcode, SKU, or product name to search the product database.';
      $('searchEmpty').classList.remove('hidden');
      return;
    }
    if (!rows.length) {
      host.innerHTML = '';
      $('searchEmpty').textContent = 'No matching products found in the database.';
      $('searchEmpty').classList.remove('hidden');
      return;
    }
    $('searchEmpty').classList.add('hidden');
    host.innerHTML = rows.map(function (entry) {
      return storeCardMarkup(entry.row, entry.index, true);
    }).join('');
  }


  function searchBarcodeMarkup(value) {
    var raw = String(value == null ? '' : value).trim();
    return '<div class="detail-barcode-wrap">' +
      code128SvgMarkup(raw, 'search-detail-barcode-svg') +
      '<span class="search-detail-barcode-text">' + esc(raw) + '</span></div>';
  }

  function openSearchDetails(entry) {
    if (!entry) return;
    var row = entry.row;
    var vendor = vendorInfo(row.b) || [];
    var vendorCode = vendor[0] == null ? '' : String(vendor[0]);
    var vendorNameText = vendor[1] == null ? '' : String(vendor[1]);
    var categoryDetails = categoryName(row.b);
    var returnabilityDetails = returnabilityName(row.b);
    var priceText = row.p == null || row.p === '' ? '—' : formatPriceValue(row.p);
    var expiryText = formatExpiryList(row.x);
    var notesText = row.n == null ? '' : String(row.n);
    $('searchDetailsContent').innerHTML =
      '<div class="search-detail-image image-slot image-pending"><span class="image-fallback">Image Unavailable</span><img src="https://armanhossaindeveloper.github.io/ArmanHostPages/assets/images/barcodeproducts/' + encodeURIComponent(String(row.b || '')) + '" alt="Product image" loading="lazy" decoding="async" fetchpriority="low" onload="this.parentNode.classList.remove(\'image-pending\');this.parentNode.classList.add(\'image-loaded\')" onerror="this.style.display=\'none\';this.parentNode.classList.remove(\'image-pending\');this.parentNode.classList.add(\'image-error\')"></div>' +
      '<div class="search-detail-price-row">' + searchBarcodeMarkup(row.b || '') +
      '<strong class="search-detail-price">' + esc(priceText) + '</strong></div>' +
      '<div class="store-card-row store-card-row-2">' + esc(joinWithDash(sku(row.b), details(row.b))) + '</div>' +
      '<div class="store-card-row store-card-row-3">' + esc(joinWithDash(vendorCode, vendorNameText)) + '</div>' +
      '<div class="store-card-row store-card-row-4">' + esc(joinWithDash(categoryDetails, returnabilityDetails)) + '</div>' +
      '<div class="store-card-row store-card-row-5">' + esc(expiryText) + '</div>' +
      '<div class="store-card-row store-card-row-6">' + esc(notesText) + '</div>';
    var modal = $('searchDetailsModal');
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
  }

  function closeSearchDetails() {
    var modal = $('searchDetailsModal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
  }

  $('searchRows').addEventListener('click', function (event) {
    var card = event.target.closest('.store-item-card');
    if (!card) return;
    var barcodeEl = card.querySelector('.store-card-barcode');
    var barcode = String(barcodeEl ? barcodeEl.textContent : '');
    var entry = searchResultRows.find(function (item) {
      return String(item.row.b || '') === barcode;
    });
    if (entry) openSearchDetails(entry);
  });

  $('searchDetailsModal').addEventListener('click', function (event) {
    if (event.target.hasAttribute('data-search-details-close')) closeSearchDetails();
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') closeSearchDetails();
  });

  function runStoreSearch(query) {
    searchQuery = String(query || '').trim();
    searchResultRows = [];
    $('searchRows').innerHTML = '';

    if (!searchQuery) {
      renderSearchResults();
      return;
    }

    // Only inspect the selected field: barcode, SKU, or product name.
    searchResultRows = searchIndexedRows(searchQuery, searchDimension);
    renderSearchResults();
  }

  // Select the existing query whenever the search field receives focus so
  // the next scan or typed query can replace it immediately.
  $('scan').addEventListener('focus', function () {
    this.select();
  });

  $('scan').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    runStoreSearch(this.value);

    // Keep the query selected after confirmation. On touch-first devices,
    // blur the field as well so the mobile soft keyboard closes.
    this.select();
    var isTouchDevice = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    if (isTouchDevice) this.blur();
  });
  $('scan').addEventListener('input', function () {
    searchQuery = '';
    searchResultRows = [];
    $('searchRows').innerHTML = '';
    $('searchCount').textContent = '0 items';
    $('searchEmpty').textContent = 'Press Enter to search your store.';
    $('searchEmpty').classList.remove('hidden');
  });
  Array.prototype.forEach.call(document.querySelectorAll('input[name="searchDimension"]'), function (radio) {
    radio.addEventListener('change', function () {
      if (!this.checked) return;
      searchDimension = this.value;
      if ($('scan').value.trim()) runStoreSearch($('scan').value);
    });
  });
  $('searchScanBarcodeBtn').addEventListener('click', function () {
    searchDimension = 'barcode';
    var barcodeRadio = document.querySelector('input[name="searchDimension"][value="barcode"]');
    if (barcodeRadio) barcodeRadio.checked = true;
    activeBarcodeScanHandler = function (code) {
      $('scan').value = code;
      runStoreSearch(code);
      activeBarcodeScanHandler = handleStoreBarcodeLookup;
    };
    startBarcodeScanner();
  });
  $('searchSort').addEventListener('change', function () {
    searchSortMode = this.value || 'barcode-asc';
    renderSearchResults();
  });
  ['searchVendorFilter', 'searchCategoryFilter', 'searchReturnabilityFilter'].forEach(function (id) {
    $(id).addEventListener('change', function () {
      if (id === 'searchVendorFilter') searchVendorFilter = this.value;
      if (id === 'searchCategoryFilter') searchCategoryFilter = this.value;
      if (id === 'searchReturnabilityFilter') searchReturnabilityFilter = this.value;
      renderSearchResults();
    });
  });
  $('searchClearFilters').addEventListener('click', function () {
    searchVendorFilter = searchCategoryFilter = searchReturnabilityFilter = '';
    renderSearchResults();
  });

  // No click handler is attached to search result cards: they are read-only.

  /* --------------------------------
     UPDATE DB
     Fetch latest master list.
  -------------------------------- */

  $('syncBtn').onclick = async function () {
    $('userDropdown').classList.add('hidden');

    var b = this;

    b.disabled = true;
    b.textContent = '⟳ Updating…';

    var m = await call('api_getMaster', S.token);

    b.disabled = false;
    b.textContent = '⟳ Refresh DB';

    if (m.error === 'AUTH') {
      return forceLogout();
    }

    if (!m.ok) {
      if (!navigator.onLine || m.error === 'NETWORK') {
        return toast('Offline – using the saved database', true);
      }
      return toast('Database update failed: ' + (m.message || m.error || 'Unknown server error') + ' – using the saved database', true);
    }

    var masterRaw = typeof m.data === 'string' ? m.data : JSON.stringify(m.data);

    try {
      S.master = normalizeMaster(JSON.parse(masterRaw));
    } catch (e) {
      return toast('Database file contains invalid JSON.', true);
    }

    if (!saveMasterRaw(masterRaw)) {
      return toast('Database is too large for localStorage.', true);
    }

    save(K.mt, m.at);

    render();

  };

  /* --------------------------------
     REFRESH STORE FROM USER SHEET
  -------------------------------- */

  $('refreshStoreBtn').onclick = async function () {
    $('userDropdown').classList.add('hidden');
    var b = this;
    b.disabled = true;
    b.textContent = '↻ Refreshing…';

    var res = await call('api_getUser', S.token);

    b.disabled = false;
    b.textContent = '↻ Refresh Store';

    if (res.error === 'AUTH') return forceLogout();
    if (!res.ok) return toast('Could not refresh store. Check your connection.', true);

    S.rows = Array.isArray(res.data) ? res.data.map(normalizeRow) : [];

    // Refresh Store is the explicit boundary for clearing SPRS-only local
    // records. Until this action, missing-Store barcodes remain in the local
    // document copy across reloads and server pulls.
    sprsDiscardLocalOnlyLinesAfterStoreRefresh();
    persist();
    render();

  };

  /* --------------------------------
     EXPIRY MONITORING
  -------------------------------- */
  var expiryRange = 'daily';
  var expiryVendorFilter = '';
  var expiryReturnabilityFilter = '';
  var expiryCategoryFilter = '';

  function vendorFilterOptions() {
    var select = $('expiryVendorFilter');
    if (!select) return;
    var available = {};
    S.rows.forEach(function (row) {
      var info = storeMasterInfo(row);
      if (info.vendorId) available[info.vendorId] = true;
    });
    var vendors = S.master && !Array.isArray(S.master) ? (S.master.vendors || {}) : {};
    var ids = Object.keys(available).sort(function (a, b) {
      var an = vendors[a] && vendors[a][1] != null ? String(vendors[a][1]) : '';
      var bn = vendors[b] && vendors[b][1] != null ? String(vendors[b][1]) : '';
      return an.localeCompare(bn, undefined, { numeric: true, sensitivity: 'base' });
    });
    select.innerHTML = '<option value="">All Vendors</option>' + ids.map(function (id) {
      var v = vendors[id] || [];
      var number = v[0] == null ? '' : String(v[0]);
      var name = v[1] == null ? '' : String(v[1]);
      var label = number && name ? number + ' — ' + name : number || name || ('Vendor ' + id);
      return '<option value="' + esc(id) + '">' + esc(label) + '</option>';
    }).join('');
    if (available[String(expiryVendorFilter)]) select.value = String(expiryVendorFilter);
    else { expiryVendorFilter = ''; select.value = ''; }

    var returnSelect = $('expiryReturnabilityFilter');
    if (returnSelect) {
      var availableReturnability = {};
      S.rows.forEach(function (row) {
        var info = storeMasterInfo(row);
        if (info.returnabilityId) availableReturnability[info.returnabilityId] = true;
      });
      var returnability = S.master && !Array.isArray(S.master) ? (S.master.returnability || {}) : {};
      var returnIds = Object.keys(availableReturnability).sort(function (a, b) {
        return String(returnability[a] || a).localeCompare(String(returnability[b] || b), undefined, { numeric: true, sensitivity: 'base' });
      });
      returnSelect.innerHTML = '<option value="">All Returnability</option>' + returnIds.map(function (id) {
        return '<option value="' + esc(id) + '">' + esc(returnability[id] || ('Returnability ' + id)) + '</option>';
      }).join('');
      if (availableReturnability[String(expiryReturnabilityFilter)]) returnSelect.value = String(expiryReturnabilityFilter);
      else { expiryReturnabilityFilter = ''; returnSelect.value = ''; }
    }

    var categorySelect = $('expiryCategoryFilter');
    if (categorySelect) {
      var availableCategories = {};
      S.rows.forEach(function (row) {
        var info = storeMasterInfo(row);
        if (info.categoryId) availableCategories[info.categoryId] = true;
      });
      var categories = S.master && !Array.isArray(S.master) ? (S.master.categories || {}) : {};
      var categoryIds = Object.keys(availableCategories).sort(function (a, b) {
        return String(categories[a] || ('Category ' + a)).localeCompare(String(categories[b] || ('Category ' + b)), undefined, { numeric: true, sensitivity: 'base' });
      });
      categorySelect.innerHTML = '<option value="">All Categories</option>' + categoryIds.map(function (id) {
        return '<option value="' + esc(id) + '">' + esc(categories[id] || ('Category ' + id)) + '</option>';
      }).join('');
      if (availableCategories[String(expiryCategoryFilter)]) categorySelect.value = String(expiryCategoryFilter);
      else { expiryCategoryFilter = ''; categorySelect.value = ''; }
    }
  }

  function matchesExpiryVendor(row) {
    if (expiryVendorFilter) {
      var m = masterFind(row.b);
      if (!m || String(m[3]) !== String(expiryVendorFilter)) return false;
    }
    if (expiryReturnabilityFilter) {
      var info = storeMasterInfo(row);
      if (!info.returnabilityId || String(info.returnabilityId) !== String(expiryReturnabilityFilter)) return false;
    }
    if (expiryCategoryFilter) {
      var categoryInfo = storeMasterInfo(row);
      if (!categoryInfo.categoryId || String(categoryInfo.categoryId) !== String(expiryCategoryFilter)) return false;
    }
    return true;
  }

  function parseExpiryDates(value) {
    return String(value || '').split(',').map(function (part) {
      var m = part.trim().match(/^(\d{2})-(\d{2})-(\d{4})$/);
      if (!m) return null;
      var day = Number(m[1]);
      var month = Number(m[2]);
      var year = Number(m[3]);
      if (day < 0 || day > 31 || month < 1 || month > 12) return null;
      var safeDay = day === 0 ? 1 : day;
      var d = new Date(year, month - 1, safeDay);
      if (isNaN(d.getTime())) return null;
      d.setHours(0, 0, 0, 0);
      return { date: d, label: part.trim() };
    }).filter(Boolean);
  }

  function renderExpiry() {
    // Expiry calculations and card DOM are deferred until this tab is visible.
    if (activeTabId !== 'expiryTab') {
      expiryNeedsRender = true;
      return;
    }
    vendorFilterOptions();
    expiryNeedsRender = false;

    var host = $('expiryList');
    if (!host) return;

    if (expiryRange === 'expired') {
      var recorded = [];
      S.rows.forEach(function (r) {
        if (!matchesExpiryVendor(r)) return;
        var qtyByDate = parseExpiredQty(r.expiredQty);
        Object.keys(qtyByDate).forEach(function (date) {
          var qty = Number(qtyByDate[date]) || 0;
          if (qty > 0) recorded.push({ row: r, date: date, qty: qty });
        });
      });
      recorded.sort(function (a, b) {
        return String(a.row.b).localeCompare(String(b.row.b)) || String(a.date).localeCompare(String(b.date));
      });
      if (!recorded.length) {
        host.innerHTML = '<div class="expiry-empty">No expired quantities recorded yet.</div>';
        return;
      }
      host.innerHTML = '<div class="expiry-card-list">' + recorded.map(function (item, i) {
        return expiryCardMarkup(item.row, {
          barcode: item.row.b,
          expiryHtml: '<span class="expiry-overdue">' + esc(item.date) + ' (Expired)</span>',
          extraHtml: '<div class="expiry-card-meta">Expired quantity: <strong>' + esc(item.qty) + '</strong></div>',
          index: i,
          kind: 'expired'
        });
      }).join('') + '</div>';

      host.querySelectorAll('[data-expiry-card]').forEach(function (card) {
        card.addEventListener('click', function () {
          var item = recorded[Number(card.dataset.expiryCard)];
          if (item) openItemModal(item.row, 'expiry', item.date);
        });
      });
      return;
    }

    // Exclusive expiry windows: Daily (0-2 days), Weekly (3-7),
    // Monthly (8-30), and Long Expiry (31+). Past-due dates remain in Daily.
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var items = [];
    S.rows.forEach(function (r) {
      if (!matchesExpiryVendor(r)) return;
      var relevant = parseExpiryDates(r.x).filter(function (x) {
        var diff = Math.floor((x.date.getTime() - today.getTime()) / 86400000);
        if (expiryRange === 'daily') return diff <= 2;
        if (expiryRange === 'weekly') return diff > 2 && diff <= 7;
        if (expiryRange === 'monthly') return diff > 7 && diff <= 30;
        if (expiryRange === 'long') return diff > 30;
        return false;
      }).sort(function (a, b) { return a.date - b.date; });
      if (relevant.length) items.push({ row: r, dates: relevant });
    });
    items.sort(function (a, b) { return a.dates[0].date - b.dates[0].date; });
    if (!items.length) {
      host.innerHTML = '<div class="expiry-empty">No items expiring in this period.</div>';
      return;
    }
    host.innerHTML = '<div class="expiry-card-list">' + items.map(function (item, i) {
      var dateHtml = item.dates.map(function (x) {
        var diff = Math.floor((x.date.getTime() - today.getTime()) / 86400000);
        var cls = diff < 0 ? 'expiry-overdue' : 'expiry-soon';
        var suffix = diff < 0 ? ' (Expired)' : diff === 0 ? ' (Today)' : '';
        return '<span class="' + cls + '">' + esc(x.label + suffix) + '</span>';
      }).join('<span class="expiry-card-date-separator"> · </span>');
      return expiryCardMarkup(item.row, {
        barcode: item.row.b,
        expiryHtml: dateHtml,
        extraHtml: '',
        index: i,
        kind: 'active'
      });
    }).join('') + '</div>';

    host.querySelectorAll('[data-expiry-card]').forEach(function (card) {
      card.addEventListener('click', function () {
        var item = items[Number(card.dataset.expiryCard)];
        if (item) openItemModal(item.row, 'expiry', item.dates[0].label);
      });
    });
  }

  function expiryCardMarkup(row, options) {
    var imageUrl = 'https://armanhossaindeveloper.github.io/ArmanHostPages/assets/images/barcodeproducts/' +
      encodeURIComponent(String(row.b || ''));
    var name = details(row.b) || 'Unnamed item';
    var vendor = vendorName(row.b);
    var returnability = returnabilityName(row.b);
    var vendorLine = [vendor, returnability].filter(Boolean).join(' — ');
    return '<article class="expiry-item-card" role="button" tabindex="0" data-expiry-card="' + options.index + '">' +
      '<div class="expiry-card-image-row image-slot image-pending"><span class="image-fallback">Image Unavailable</span><img src="' + imageUrl + '" alt="" loading="lazy" decoding="async" fetchpriority="low" onload="this.parentNode.classList.remove(\'image-pending\');this.parentNode.classList.add(\'image-loaded\')" onerror="this.style.display=\'none\';this.parentNode.classList.remove(\'image-pending\');this.parentNode.classList.add(\'image-error\')"></div>' +
      '<div class="expiry-card-barcode">' + esc(options.barcode || row.b || '') + '</div>' +
      '<div class="expiry-card-name">' + esc(name) + '</div>' +
      (vendorLine ? '<div class="expiry-card-vendor">' + esc(vendorLine) + '</div>' : '') +
      '<div class="expiry-card-dates">' + options.expiryHtml + '</div>' +
      (options.extraHtml || '') +
      '</article>';
  }

  document.querySelectorAll('.subtab').forEach(function (button) {
    button.addEventListener('click', function () {
      expiryRange = this.dataset.expiry;
      document.querySelectorAll('.subtab').forEach(function (b) { b.classList.toggle('active', b === button); });
      renderExpiry();
    });
  });

  $('expiryVendorFilter').addEventListener('change', function () {
    expiryVendorFilter = this.value;
    renderExpiry();
  });
  $('expiryReturnabilityFilter').addEventListener('change', function () {
    expiryReturnabilityFilter = this.value;
    renderExpiry();
  });
  $('expiryCategoryFilter').addEventListener('change', function () {
    expiryCategoryFilter = this.value;
    renderExpiry();
  });

  /* --------------------------------
     NAVIGATION & USER DROPDOWNS
  -------------------------------- */

  var navMenuBtn = $('navMenuBtn');
  var navDropdown = $('navDropdown');
  var desktopUserMount = $('desktopUserMount');
  var mobileUserMount = $('mobileUserMount');
  var pinnedTabsBar = $('pinnedTabsBar');

  var tabIconMap = {
    searchTab: '⌕',
    priceTab: '＄',
    expirySubmissionTab: '＋',
    expiryTab: '◷',
    inventoryTab: '▤',
    stockTab: '▦',
    sprsTab: '▣',
    cashClosingTab: 'ر',
    stickerPrintingTab: '▥'
  };
  var pinnedTabs = [];
  try {
    var savedPinnedTabs = JSON.parse(localStorage.getItem('inv_pinned_tabs') || '[]');
    if (Array.isArray(savedPinnedTabs)) pinnedTabs = savedPinnedTabs.filter(function (id) {
      return !!document.querySelector('.tab[data-tab="' + id + '"]');
    });
  } catch (e) {}

  function savePinnedTabs() {
    try { localStorage.setItem('inv_pinned_tabs', JSON.stringify(pinnedTabs)); } catch (e) {}
  }

  function renderPinnedTabs() {
    document.querySelectorAll('.tab[data-tab]').forEach(function (tab) {
      var id = tab.dataset.tab;
      var label = tab.getAttribute('data-label') || tab.textContent.trim();
      tab.setAttribute('data-label', label);
      tab.innerHTML = '<span class="tab-icon" aria-hidden="true">' + (tabIconMap[id] || '•') +
        '</span><span class="tab-label">' + label + '</span>' +
        '<span class="tab-pin-toggle" role="button" tabindex="0" data-pin-tab="' + id + '" aria-label="' +
        (pinnedTabs.indexOf(id) >= 0 ? 'Unpin ' : 'Pin ') + label + '" title="' +
        (pinnedTabs.indexOf(id) >= 0 ? 'Unpin tab' : 'Pin tab') + '">' +
        (pinnedTabs.indexOf(id) >= 0 ? '📌' : '⌖') + '</span>';
    });

    if (!pinnedTabsBar) return;
    pinnedTabsBar.innerHTML = pinnedTabs.map(function (id) {
      var tab = document.querySelector('.tab[data-tab="' + id + '"]');
      if (!tab) return '';
      return '<button type="button" class="pinned-tab-icon' + (id === activeTabId ? ' active' : '') +
        '" data-open-pinned-tab="' + id + '" aria-label="' + tab.getAttribute('data-label') +
        '" title="' + tab.getAttribute('data-label') + '">' + (tabIconMap[id] || '•') + '</button>';
    }).join('');
  }

  if (navDropdown) {
    function togglePinnedTab(e) {
      var pinButton = e.target.closest('[data-pin-tab]');
      if (!pinButton) return;
      e.preventDefault();
      e.stopPropagation();
      var id = pinButton.getAttribute('data-pin-tab');
      var index = pinnedTabs.indexOf(id);
      if (index >= 0) pinnedTabs.splice(index, 1);
      else pinnedTabs.push(id);
      savePinnedTabs();
      renderPinnedTabs();
    }
    navDropdown.addEventListener('click', togglePinnedTab, true);
    navDropdown.addEventListener('keydown', function (e) {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('[data-pin-tab]')) {
        togglePinnedTab(e);
      }
    }, true);
  }

  if (pinnedTabsBar) {
    pinnedTabsBar.addEventListener('click', function (e) {
      var button = e.target.closest('[data-open-pinned-tab]');
      if (!button) return;
      switchTab(button.getAttribute('data-open-pinned-tab'));
      closeNavDropdown();
    });
  }

  renderPinnedTabs();

  function placeUserMenu() {
    var menu = document.querySelector('#appView .user-menu');
    if (!menu || !desktopUserMount || !mobileUserMount) return;
    var isMobile = window.innerWidth <= 600;
    var target = isMobile ? mobileUserMount : desktopUserMount;
    if (menu.parentElement !== target) {
      target.appendChild(menu);
    }
  }

  placeUserMenu();
  window.addEventListener('resize', placeUserMenu);

  function closeNavDropdown() {
    if (!navDropdown || !navMenuBtn) return;
    navDropdown.classList.remove('open');
    navMenuBtn.setAttribute('aria-expanded', 'false');
  }

  if (navMenuBtn && navDropdown) {
    navMenuBtn.onclick = function (e) {
      e.stopPropagation();
      $('userDropdown').classList.add('hidden');
      var isOpen = navDropdown.classList.toggle('open');
      navMenuBtn.setAttribute('aria-expanded', String(isOpen));
    };

    navDropdown.onclick = function (e) {
      e.stopPropagation();
    };
  }

  $('who').onclick = function (e) {
    e.stopPropagation();
    closeNavDropdown();
    $('userDropdown').classList.toggle('hidden');
  };

  $('userDropdown').onclick = function (e) {
    e.stopPropagation();
  };

  $('toggleImagesBtn').onclick = function (e) {
    e.stopPropagation();
    toggleImageVisibility();
  };

  document.addEventListener('click', function () {
    $('userDropdown').classList.add('hidden');
    closeNavDropdown();
  });


  /* --------------------------------
     STICKER PRINTING — VECTOR SVG / A4
  -------------------------------- */
  (function initStickerPrinting() {
    var svg = $('stickerCanvas');
    if (!svg) return;
    // Canvas is used only for accurate font measurement; all visible and printed
    // artwork is SVG vector geometry and remains sharp at any print resolution.
    var measureCanvas = document.createElement('canvas');
    var ctx = measureCanvas.getContext('2d');
    var pageWidthMm = 210;
    var pageHeightMm = 297;
    var pxPerMm = 300 / 25.4;
    var $sticker = function (id) { return $(id); };

    function escapeXml(value) {
      return String(value).replace(/[&<>"']/g, function (ch) {
        return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch];
      });
    }
    function fitFont(text, preferred, maxWidth) {
      var size = preferred;
      ctx.font = '500 ' + size + 'px Arial, sans-serif';
      while (size > 7 && ctx.measureText(text).width > maxWidth) {
        size -= 1;
        ctx.font = '500 ' + size + 'px Arial, sans-serif';
      }
      return size;
    }
    function fullWidthDetailFont(text, targetWidth) {
      ctx.font = '600 1px Arial, sans-serif';
      var measuredAtOnePx = ctx.measureText(text).width;
      return measuredAtOnePx > 0 ? targetWidth / measuredAtOnePx : 1;
    }

    function drawStickerPage() {
      var raw = $sticker('stickerBarcode').value;
      var detailsMode = $sticker('stickerDetails').checked;
      var widthMm = Number($sticker('stickerWidth').value);
      var heightMm = Number($sticker('stickerHeight').value);
      var layout = $sticker('stickerLayout').value;
      var gapMm = Number($sticker('stickerGap').value);
      var sideMarginMm = Number($sticker('stickerSideMargin').value);
      var centerHorizontally = $sticker('stickerCenterHorizontally').checked;
      var status = $sticker('stickerStatus');

      var tokens = raw.split(/\r?\n/).map(function (line) { return line.trim(); }).filter(function (line) { return line.length > 0; });
      var stickers = [];
      if (detailsMode) {
        for (var k = 0; k + 1 < tokens.length; k += 2) stickers.push({ details: tokens[k], barcode: tokens[k + 1] });
        if (tokens.length % 2 !== 0) status.textContent = 'Add a barcode on the line after the last details value.';
      } else {
        tokens.forEach(function (barcode) { stickers.push({ details: '', barcode: barcode }); });
      }

      svg.innerHTML = '<rect x="0" y="0" width="210" height="297" fill="#fff"/>';
      if (!stickers.length) { status.textContent = ''; return false; }
      if (!isFinite(widthMm) || !isFinite(heightMm) || widthMm < 5 || heightMm < 5 ||
          widthMm > 200 || heightMm > 100 || !isFinite(gapMm) || gapMm < 0 || gapMm > 50 ||
          !isFinite(sideMarginMm) || sideMarginMm < 0 || sideMarginMm > 100) {
        status.textContent = 'Invalid size, gap, or side margin.'; return false;
      }
      var patterns = stickers.map(function (item) { return encodeCode128(item.barcode); });
      if (patterns.some(function (pattern) { return !pattern; })) {
        status.textContent = 'Barcode values must contain printable ASCII text (Code 128).'; return false;
      }

      var availableWidth = pageWidthMm - 2 * sideMarginMm;
      var requested = stickers.length;
      var widthPx = widthMm * pxPerMm;
      var detailFonts = detailsMode ? stickers.map(function (item) { return fullWidthDetailFont(item.details, widthPx); }) : [];
      var maxDetailHeightPx = detailsMode && detailFonts.length ? Math.max.apply(null, detailFonts.map(function (font) { return font * 1.2; })) : 0;
      var detailInnerGapPx = detailsMode ? heightMm * pxPerMm * 0.025 : 0;
      var detailBandMm = (maxDetailHeightPx + detailInnerGapPx) / pxPerMm;
      var maxCols = Math.floor((availableWidth + gapMm + 1e-9) / (widthMm + gapMm));
      var rowPitchMm = heightMm + detailBandMm + gapMm;
      var maxRows = Math.floor((pageHeightMm - gapMm + 1e-9) / rowPitchMm);
      if (maxCols < 1 || maxRows < 1) { status.textContent = 'Barcode and details do not fit on A4.'; return false; }
      var capacity = maxCols * maxRows;
      if (requested > capacity) { status.textContent = 'Only ' + capacity + ' fit on A4 with this size and gap.'; return false; }

      var parts = ['<rect x="0" y="0" width="210" height="297" fill="#fff"/>'];
      for (var n = 0; n < requested; n++) {
        var item = stickers[n];
        var pattern = patterns[n];
        var col = layout === 'horizontal' ? n % maxCols : Math.floor(n / maxRows);
        var row = layout === 'horizontal' ? Math.floor(n / maxCols) : n % maxRows;
        var centeredColumns = layout === 'horizontal' ? Math.min(requested, maxCols) : Math.ceil(requested / maxRows);
        var centeredGridWidthMm = centeredColumns * widthMm + Math.max(0, centeredColumns - 1) * gapMm;
        var centeredStartXmm = (pageWidthMm - centeredGridWidthMm) / 2;
        var startXmm = centerHorizontally ? Math.max(sideMarginMm, centeredStartXmm) : sideMarginMm;
        var x = startXmm + col * (widthMm + gapMm);
        var y = gapMm + row * (heightMm + detailBandMm + gapMm);
        var patternUnits = 0;
        for (var i = 0; i < pattern.length; i++) patternUnits += Number(pattern.charAt(i));
        var moduleWidth = widthMm / patternUnits;
        var detailFont = detailsMode ? detailFonts[n] : 0;
        var detailHeight = detailsMode ? detailFont * 1.2 : 0;
        var codeTextHeight = heightMm * 0.20;
        var innerGap = heightMm * 0.025;
        var barHeight = heightMm - codeTextHeight - innerGap;
        var barY = y + maxDetailHeightPx / pxPerMm + (detailsMode ? detailInnerGapPx / pxPerMm : 0);
        var cursor = x;
        for (var j = 0; j < pattern.length; j++) {
          var segment = Number(pattern.charAt(j)) * moduleWidth;
          if (j % 2 === 0) parts.push('<rect x="' + cursor.toFixed(4) + '" y="' + barY.toFixed(4) + '" width="' + segment.toFixed(4) + '" height="' + barHeight.toFixed(4) + '" fill="#000"/>');
          cursor += segment;
        }
        if (detailsMode) {
          parts.push('<text x="' + (x + widthMm / 2).toFixed(4) + '" y="' + (y + maxDetailHeightPx / pxPerMm).toFixed(4) + '" text-anchor="middle" font-family="Arial, sans-serif" font-size="' + (detailFont / pxPerMm).toFixed(4) + '" font-weight="600" fill="#000">' + escapeXml(item.details) + '</text>');
        }
        var codeFont = fitFont(item.barcode, Math.max(10, Math.min(38, codeTextHeight * pxPerMm * 0.62)), widthPx * 0.94);
        var codeY = barY + heightMm - codeTextHeight / 2;
        parts.push('<text x="' + (x + widthMm / 2).toFixed(4) + '" y="' + codeY.toFixed(4) + '" text-anchor="middle" dominant-baseline="middle" font-family="Arial, sans-serif" font-size="' + (codeFont / pxPerMm).toFixed(4) + '" font-weight="500" fill="#000">' + escapeXml(item.barcode) + '</text>');
      }
      svg.innerHTML = parts.join('');
      if (!(detailsMode && tokens.length % 2 !== 0)) status.textContent = requested + ' sticker' + (requested === 1 ? '' : 's') + ' · A4 · Vector SVG';
      return true;
    }

    ['stickerBarcode', 'stickerWidth', 'stickerHeight', 'stickerLayout', 'stickerGap', 'stickerSideMargin', 'stickerDetails', 'stickerCenterHorizontally']
      .forEach(function (id) { $sticker(id).addEventListener('input', drawStickerPage); $sticker(id).addEventListener('change', drawStickerPage); });
    [['stickerWidth', 'stickerWidthRange'], ['stickerHeight', 'stickerHeightRange'], ['stickerGap', 'stickerGapRange'], ['stickerSideMargin', 'stickerSideMarginRange']].forEach(function (pair) {
      var numberInput = $sticker(pair[0]); var rangeInput = $sticker(pair[1]);
      numberInput.addEventListener('input', function () { var value = Number(numberInput.value); if (numberInput.value !== '' && isFinite(value)) rangeInput.value = String(Math.min(Number(rangeInput.max), Math.max(Number(rangeInput.min), value))); });
      rangeInput.addEventListener('input', function () { numberInput.value = rangeInput.value; drawStickerPage(); });
    });
    $sticker('stickerPrintBtn').addEventListener('click', function () {
      if (!drawStickerPage()) return;
      var svgMarkup = new XMLSerializer().serializeToString(svg);
      var printWindow = window.open('', '_blank');
      if (!printWindow) { toast('Allow pop-ups to print the A4 sheet.', true); return; }
      printWindow.document.open();
      printWindow.document.write('<!doctype html><html><head><title>Sticker Printing</title>' +
        '<style>@page{size:A4 portrait;margin:0}html,body{margin:0;padding:0;width:210mm;height:297mm}svg{display:block;width:210mm;height:297mm}</style></head><body>' +
        svgMarkup + '<script>window.onload=function(){window.focus();window.print();};<\/script></body></html>');
      printWindow.document.close();
    });
    drawStickerPage();
  })();

  /* --------------------------------
     TAB NAVIGATION
  -------------------------------- */

  function expirySubmissionCategoryId(row) {
    var m = masterFind(row && row.b);
    return m && m[4] != null ? String(m[4]) : '';
  }

  function expirySubmissionLatestDate(row) {
    var dates = parseExpiryDates(row && row.x);
    if (!dates.length) return '';
    dates.sort(function (a, b) { return b.date.getTime() - a.date.getTime(); });
    var d = dates[0].date;
    return String(d.getDate()).padStart(2, '0') + String(d.getMonth() + 1).padStart(2, '0') + String(d.getFullYear());
  }

  // Stable pseudo-random number per product barcode, in the requested 3–24 range.
  // Prefix with "00" so handheld barcode scanners can reliably read the value.
  // This avoids changing the second barcode when the virtual list is re-rendered.
  function expirySubmissionRandom(row) {
    var value = String(row && row.b || '');
    var hash = 2166136261;
    for (var i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return String(3 + ((hash >>> 0) % 22)).padStart(4, '0');
  }

  function code128SvgMarkup(value, className) {
    var text = String(value == null ? '' : value).trim();
    var pattern = encodeCode128(text);
    if (!pattern) return '<div class="expiry-submission-no-barcode">No expiry date</div>';
    // Match the edit modal barcode: same quiet zone, 46px viewBox height,
    // and proportional xMidYMid rendering (never stretch the bars).
    var quiet = 10, height = 46, x = quiet, rects = [];
    for (var i = 0; i < pattern.length; i++) {
      var w = Number(pattern.charAt(i));
      if (i % 2 === 0) rects.push('<rect x="' + x + '" y="0" width="' + w + '" height="' + height + '" fill="#111"/>');
      x += w;
    }
    var width = x + quiet;
    return '<svg class="' + (className || 'expiry-submission-barcode-svg') + '" viewBox="0 0 ' + width + ' ' + height + '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Code 128 barcode ' + esc(text) + '">' + rects.join('') + '</svg>';
  }

  function expirySubmissionCardMarkup(row, index) {
    var latest = expirySubmissionLatestDate(row);
    var values = [String(row.b || ''), String(expirySubmissionRandom(row)), latest];
    return '<article class="expiry-submission-card" data-submission-index="' + index + '">' +
      values.map(function (value) {
        return '<div class="expiry-submission-barcode-row">' +
          code128SvgMarkup(value, 'expiry-submission-barcode-svg') +
          '<div class="expiry-submission-barcode-text">' + esc(value) + '</div>' +
          '</div>';
      }).join('') + '</article>';
  }

  function populateExpirySubmissionCategories() {
    var select = $('expirySubmissionCategory');
    if (!select) return;
    var ids = Object.create(null);
    S.rows.forEach(function (row) {
      // Only products with at least one valid expiry date belong in this tab.
      if (!expirySubmissionLatestDate(row)) return;
      var id = expirySubmissionCategoryId(row);
      if (id) ids[id] = true;
    });
    var master = S.master && !Array.isArray(S.master) ? S.master : {};
    var values = Object.keys(ids).sort(function (a, b) {
      return String((master.categories || {})[a] || a).localeCompare(String((master.categories || {})[b] || b), undefined, { numeric: true, sensitivity: 'base' });
    });
    select.innerHTML = '<option value="">All categories</option>' +
      '<option value="__uncategorized__">Uncategorized</option>' +
      '<option value="__unrecognized__">Unrecognized</option>' +
      values.map(function (id) {
        return '<option value="' + esc(id) + '">' + esc((master.categories || {})[id] || ('Category ' + id)) + '</option>';
      }).join('');
    select.value = (expirySubmissionCategory === '__unrecognized__' || expirySubmissionCategory === '__uncategorized__')
      ? expirySubmissionCategory
      : (ids[expirySubmissionCategory] ? expirySubmissionCategory : '');
    expirySubmissionCategory = select.value;
  }

  function renderExpirySubmission() {
    if (activeTabId !== 'expirySubmissionTab') {
      expirySubmissionNeedsRender = true;
      return;
    }
    populateExpirySubmissionCategories();
    expirySubmissionRows = S.rows.filter(function (row) {
      // Unrecognized means store barcodes absent from the master product database,
      // regardless of whether the store row has an expiry date.
      if (expirySubmissionCategory === '__unrecognized__') {
        var barcode = String(row && row.b || '').trim();
        return !!barcode && !masterFind(barcode);
      }
      // Other views contain only products with a valid expiry date.
      if (!expirySubmissionLatestDate(row)) return false;
      if (!expirySubmissionCategory) return true;
      if (expirySubmissionCategory === '__uncategorized__') return !expirySubmissionCategoryId(row);
      return expirySubmissionCategoryId(row) === expirySubmissionCategory;
    });
    $('expirySubmissionCount').textContent = String(expirySubmissionRows.length);
    var host = $('expirySubmissionList');
    if (!host) return;
    if (!expirySubmissionRows.length) {
      host.innerHTML = '<div class="expiry-empty">No items in this category.</div>';
      expirySubmissionNeedsRender = false;
      return;
    }
    renderExpirySubmissionWindow();
    expirySubmissionNeedsRender = false;
  }

  function renderExpirySubmissionWindow() {
    if (activeTabId !== 'expirySubmissionTab') {
      expirySubmissionNeedsRender = true;
      return;
    }
    var host = $('expirySubmissionList');
    if (!host || !expirySubmissionRows.length) return;
    var cardHeight = expirySubmissionEstimatedCardHeight;
    // The results container is the only scrolling region in this tab.
    // Virtualize against its own scroll position, not the document viewport.
    var top = Math.max(0, host.scrollTop - 260);
    var bottom = Math.max(0, host.scrollTop + host.clientHeight + 260);
    var start = Math.max(0, Math.floor(top / cardHeight) - expirySubmissionBuffer);
    var end = Math.min(expirySubmissionRows.length, Math.ceil(bottom / cardHeight) + expirySubmissionBuffer);
    var html = '<div class="expiry-submission-spacer" style="height:' + (start * cardHeight) + 'px"></div>';
    for (var i = start; i < end; i++) html += expirySubmissionCardMarkup(expirySubmissionRows[i], i);
    html += '<div class="expiry-submission-spacer" style="height:' + Math.max(0, (expirySubmissionRows.length - end) * cardHeight) + 'px"></div>';
    host.innerHTML = html;
  }

  $('expirySubmissionCategory').addEventListener('change', function () {
    expirySubmissionCategory = this.value || '';
    var list = $('expirySubmissionList');
    if (list) list.scrollTop = 0;
    renderExpirySubmission();
  });

  $('expirySubmissionCopyJsonBtn').addEventListener('click', async function () {
    // Export the currently filtered rows, including the same generated barcode
    // value and latest expiry date shown in the Expiry Submission list.
    var exportRows = expirySubmissionRows.map(function (row) {
      return [
        String(row.b || ''),
        String(expirySubmissionRandom(row)),
        expirySubmissionLatestDate(row)
      ];
    });
    var json = `
		const data = ${JSON.stringify(exportRows)};
		
		(async function importExpiryData() {
		  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
		
		  const results = [];
		
		  function toExpiryDate(value) {
		    const s = String(value).trim();
		
		    if (!/^\\d{8}$/.test(s)) {
		      throw new Error("Date must contain exactly 8 digits (DDMMYYYY)");
		    }
		
		    const day = Number(s.slice(0, 2));
		    const month = Number(s.slice(2, 4));
		    const year = Number(s.slice(4, 8));
		
		    const d = new Date(year, month - 1, day);
		
		    if (
		      d.getFullYear() !== year ||
		      d.getMonth() !== month - 1 ||
		      d.getDate() !== day
		    ) {
		      throw new Error("Invalid calendar date");
		    }
		
		    return \`\${String(day).padStart(2, "0")}/\${String(month).padStart(2, "0")}/\${year}\`;
		  }
		
		  function record(barcode, status, reason = "") {
		    results.push({ barcode, status, reason });
		  }
		
		  if (
		    typeof handleScan !== "function" ||
		    typeof updateRow !== "function" ||
		    !Array.isArray(scannedProducts)
		  ) {
		    throw new Error("Main Expiry Entry is not ready.");
		  }
		
		  if (
		    !currentStoreValid ||
		    !document.getElementById("categoryDropdown").value
		  ) {
		    throw new Error("Verify the store and select a category first.");
		  }
		
		  console.log(\`Starting import: \${data.length} items\`);
		
		  for (const row of data) {
		    const barcode = String(row[0] ?? "").trim();
		
		    try {
		      const qtyRaw = String(row[1] ?? "").trim();
		
		      if (!barcode) throw new Error("Empty barcode");
		
		      if (!/^\\d+$/.test(qtyRaw)) {
		        throw new Error("Invalid quantity");
		      }
		
		      const qty = Number(qtyRaw);
		
		      if (!Number.isSafeInteger(qty) || qty <= 0) {
		        throw new Error("Quantity must be greater than zero");
		      }
		
		      const expiry = toExpiryDate(row[2]);
		
		      if (expiryProductLookupBusy || itemCompletionRequired) {
		        throw new Error("Page is busy or another item is incomplete");
		      }
		
		      const before = scannedProducts.length;
		
		      handleScan(barcode);
		
		      let attempts = 0;
		
		      while (
		        scannedProducts.length === before &&
		        expiryProductLookupBusy &&
		        attempts < 100
		      ) {
		        await wait(200);
		        attempts++;
		      }
		
		      if (scannedProducts.length !== before + 1) {
		        throw new Error(
		          "Product was not added. Check barcode, category, or confirmation dialog."
		        );
		      }
		
		      const index = scannedProducts.length - 1;
		
		      const qtyInput = document.getElementById(\`qty_\${index}\`);
		      const expInput = document.getElementById(\`exp_\${index}\`);
		
		      if (!qtyInput || !expInput) {
		        throw new Error("Could not find quantity or expiry input");
		      }
		
		      qtyInput.value = String(qty);
		      expInput.value = expiry;
		
		      updateRow(index);
		      updateItemCompletionStatus();
		
		      if (
		        Number(scannedProducts[index].Qty) !== qty ||
		        scannedProducts[index].ExpiryDate !== expiry
		      ) {
		        throw new Error("Rejected by expiry or duplicate-date validation");
		      }
		
		      record(barcode, "SUCCESS", "");
		
		    } catch (error) {
		      record(barcode, "FAILED", error.message || String(error));
		
		      /* Do not leave an incomplete item blocking the next barcode. */
		      if (
		        scannedProducts.length > 0 &&
		        currentAutoFillRowIndex >= 0
		      ) {
		        const current = scannedProducts[currentAutoFillRowIndex];
		
		        if (current && (!current.Qty || !current.ExpiryDate)) {
		          /* Remove only the incomplete row created by this import. */
		          const index = currentAutoFillRowIndex;
		
		          if (index === scannedProducts.length - 1) {
		            scannedProducts.splice(index, 1);
		            resetItemCompletionState();
		            renderAllRows();
		          }
		        }
		      }
		    }
		
		    await wait(300);
		  }
		
		  const success = results.filter(x => x.status === "SUCCESS").length;
		  const failed = results.filter(x => x.status === "FAILED").length;
		
		  console.log("========== IMPORT SUMMARY ==========");
		  console.log("Total tried:", results.length);
		  console.log("Successful:", success);
		  console.log("Failed:", failed);
		  console.log("====================================");
		
		  window.expiryImportResults = results;
		
		  console.log(
		    "Operaton complete."
		  );
		})();
`;




    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(json);
      } else {
        var textarea = document.createElement('textarea');
        textarea.value = json;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        var copied = document.execCommand('copy');
        document.body.removeChild(textarea);
        if (!copied) throw new Error('Clipboard copy was not successful.');
      }

    } catch (error) {
      toast('Could not copy JSON. Please allow clipboard access.', true);
    }
  });

  $('expirySubmissionCopyBarcodesBtn').addEventListener('click', async function () {
    var barcodes = expirySubmissionRows
      .map(function (row) { return String(row && row.b || '').trim(); })
      .filter(Boolean);
    var text = barcodes.join('\n');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        var textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        var copied = document.execCommand('copy');
        document.body.removeChild(textarea);
        if (!copied) throw new Error('Clipboard copy was not successful.');
      }
      toast('Copied ' + barcodes.length + ' barcode' + (barcodes.length === 1 ? '' : 's') + '.');
    } catch (error) {
      toast('Could not copy barcodes. Please allow clipboard access.', true);
    }
  });

  $('expirySubmissionList').addEventListener('scroll', function () {
    if (activeTabId === 'expirySubmissionTab') renderExpirySubmissionWindow();
  }, { passive: true });
  window.addEventListener('resize', function () {
    if (activeTabId === 'expirySubmissionTab') renderExpirySubmissionWindow();
  });

  function switchTab(tabId) {
    activeTabId = tabId;
    renderPinnedTabs();
    var appView = $('appView');
    if (appView) {
      appView.classList.toggle('price-check-mode', tabId === 'priceTab');
      appView.classList.toggle('my-store-mode', tabId === 'inventoryTab');
      appView.classList.toggle('search-results-mode', tabId === 'searchTab');
      appView.classList.toggle('expiry-submission-mode', tabId === 'expirySubmissionTab');
      appView.classList.toggle('sprs-mode', tabId === 'sprsTab');
    }
    document.querySelectorAll('.tab').forEach(function (tab) {
      tab.classList.toggle(
        'active',
        tab.dataset.tab === tabId
      );
    });

    document.querySelectorAll('.tab-content').forEach(function (section) {
      section.classList.toggle(
        'active',
        section.id === tabId
      );
    });

    // Mount/update only the data-heavy view the user has opened.
    if (tabId === 'inventoryTab') {
      storeNeedsRender = true;
      renderStoreWindow();
    }
    if (tabId === 'searchTab' && searchQuery) renderSearchResults();
    if (tabId === 'priceTab' && priceNeedsRender) renderPriceCheck();
    if (tabId === 'expiryTab' && expiryNeedsRender) renderExpiry();
    if (tabId === 'expirySubmissionTab' && expirySubmissionNeedsRender) renderExpirySubmission();

    try {
      sessionStorage.setItem('inv_active_tab', tabId);
    } catch (e) {}
  }

  document.querySelectorAll('.tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      switchTab(this.dataset.tab);
      closeNavDropdown();
    });
  });

  /* --------------------------------
     BACKUP & RESTORE
  -------------------------------- */
  var selectedBackupFileData = null;

  function cloneBackupValue(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function backupPayload() {
    // STORE DATA ARRAY
    // Column order (documented here, not stored as a header row):
    // barcode, price, name, expiryDates, expiredQtyJson, sprsBarcodeDataJson.
    var storeData = [];

    (Array.isArray(S.rows) ? S.rows : []).forEach(function (row) {
      var barcode = String(row.b || '');
      var sprsEntries = [];
      (Array.isArray(sprsDocs) ? sprsDocs : []).forEach(function (doc) {
        (Array.isArray(doc.lines) ? doc.lines : []).forEach(function (line) {
          if (String(line.barcode || '').trim() === barcode.trim()) {
            sprsEntries.push([
              Number(doc.id),
              Number(line.qty || 0),
              Array.isArray(line.dates) ? line.dates.slice() : [],
              line.price == null ? '' : String(line.price)
            ]);
          }
        });
      });
      storeData.push([
        barcode,
        row.p == null ? '' : row.p,
        row.n == null ? '' : row.n,
        row.x == null ? '' : row.x,
        JSON.stringify(row.expiredQty || {}),
        JSON.stringify(sprsEntries)
      ]);
    });

    return {
      app: 'InventoryMan',
      formatVersion: 6,
      exportedAt: new Date().toISOString(),
      exportedFor: String(S.user || ''),
      storeData: storeData,
      // Three-dimensional array grouped by SPRS document type:
      // [typeIndex][documentIndex] = [documentId, documentName].
      sprsDocumentData: sprsDocumentIndex()
    };
  }

  function openBackupRestore() {
    selectedBackupFileData = null;
    $('backupFileInput').value = '';
    $('backupFileName').textContent = 'No backup file selected';
    $('restoreBackupBtn').disabled = true;
    $('backupRestoreMode').value = 'merge';
    updateBackupRestoreHint();
    $('userDropdown').classList.add('hidden');
    var modal = $('backupRestoreModal');
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
  }

  function closeBackupRestore() {
    var modal = $('backupRestoreModal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    selectedBackupFileData = null;
  }

  function updateBackupRestoreHint() {
    var modeEl = $('backupRestoreMode');
    var hintEl = $('backupRestoreHint');
    if (!modeEl || !hintEl) return;

    var mode = modeEl.value;
    hintEl.textContent = mode === 'replace'
      ? 'Replace queues individual deletes for existing sheet rows, then queues every backup row to be restored.'
      : 'Merge updates matching rows by barcode, adds new rows, and queues the backup rows to sync.';
  }

  function downloadInventoryBackup() {
    try {
      var payload = backupPayload();

      var filename = 'InventoryMan backup ' + getDateStamp() + '.json';
      downloadTextFile(filename, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8;');
    } catch (err) {
      toast('Could not create the backup file.', true);
    }
  }
  function getDateStamp() {
    const date = new Date();
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const year = date.getFullYear();

    const formattedDate = `${day}-${month}-${year}`;
    return formattedDate;
  }

  function validateBackupPayload(data) {
    if (!data || typeof data !== 'object' || data.app !== 'InventoryMan' || data.formatVersion !== 6) {
      throw new Error('This is not a current InventoryMan backup file (format version 5).');
    }
    if (!Array.isArray(data.storeData)) {
      throw new Error('The backup file is incomplete or has an invalid format.');
    }

    data.storeData.forEach(function (row) {
      if (!Array.isArray(row) || row.length !== 6 || !String(row[0] || '').trim()) {
        throw new Error('The backup contains an inventory record without a valid barcode.');
      }
      try {
        var expired = JSON.parse(String(row[4] || '{}'));
        if (!expired || typeof expired !== 'object' || Array.isArray(expired)) throw new Error();
      } catch (e) {
        throw new Error('The backup contains invalid expired-quantity data.');
      }
      try {
        var sprsEntries = JSON.parse(String(row[5] || '[]'));
        if (!Array.isArray(sprsEntries) || sprsEntries.some(function (entry) {
          return !Array.isArray(entry) || entry.length !== 4 || !Number.isInteger(Number(entry[0])) || !Array.isArray(entry[2]);
        })) throw new Error();
      } catch (e) {
        throw new Error('The backup contains invalid SPRS barcode data.');
      }
    });
    if (!Array.isArray(data.sprsDocumentData) || data.sprsDocumentData.length !== 8 || data.sprsDocumentData.some(function (group) {
      return !Array.isArray(group) || group.some(function (pair) {
        return !Array.isArray(pair) || pair.length !== 2 || !Number.isInteger(Number(pair[0]));
      });
    })) {
      throw new Error('The backup contains invalid SPRS document header data.');
    }
    return data;
  }

  function backupStoreRowsToObjects(storeData) {
    return storeData.map(function (cells) {
      var barcode = String(cells[0] || '').trim();
      return {
        b: barcode,
        p: cells[1],
        n: cells[2],
        x: cells[3] == null ? '' : cells[3],
        expiredQty: JSON.parse(String(cells[4] || '{}')),
        sb: null,
        _serverBarcode: null,
        editing: false
      };
    });
  }

  function mergeBackupRowsByBarcode(existingRows, backupRows) {
    var result = existingRows.map(function (row) { return cloneBackupValue(row); });
    var indexes = Object.create(null);

    result.forEach(function (row, index) {
      var barcode = String(row && row.b || '').trim();
      if (barcode) indexes[barcode] = index;
    });

    backupRows.forEach(function (sourceRow) {
      var row = cloneBackupValue(sourceRow);
      var barcode = String(row.b || '').trim();
      if (!barcode) throw new Error('Cannot merge an inventory record without a barcode.');

      if (Object.prototype.hasOwnProperty.call(indexes, barcode)) {
        // Preserve the existing local and server identity for a barcode match.
        var existing = result[indexes[barcode]];
        if (existing._localId) row._localId = existing._localId;
        row.sb = existing._serverBarcode || existing.sb || null;
        row._serverBarcode = existing._serverBarcode || existing.sb || null;
        result[indexes[barcode]] = row;
      } else {
        ensureLocalRowId(row);
        indexes[barcode] = result.length;
        result.push(row);
      }
    });

    result.forEach(function (row) { ensureLocalRowId(row); });
    return result;
  }

  function makeRestoreQueueItem(item) {
    item.id = item.id || ('sync_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10));
    item.status = 'pending';
    item.message = '';
    item.createdAt = Date.now();
    return item;
  }

  function makeRestoreUpsert(row, queueBefore) {
    ensureLocalRowId(row);
    var hasEarlierOperation = (queueBefore || []).some(function (item) {
      return item && item.localId === row._localId && item.status !== 'failed';
    });
    return makeRestoreQueueItem({
      type: 'upsert',
      localId: row._localId,
      oldBarcode: row._serverBarcode || row.sb || null,
      useCurrentServerBarcode: hasEarlierOperation,
      payload: {
        barcode: String(row.b || '').trim(),
        price: row.p == null ? '' : row.p,
        notes: row.n == null ? '' : row.n,
        expiryDates: row.x || ''
      }
    });
  }

  function makeReplaceDeleteQueue(existingRows, existingQueue) {
    var deletes = [];
    var seen = Object.create(null);

    function addDelete(barcode, localId) {
      barcode = String(barcode || '').trim();
      if (!barcode || seen[barcode]) return;
      seen[barcode] = true;
      deletes.push(makeRestoreQueueItem({
        type: 'delete',
        localId: localId || ('restore_delete_' + barcode),
        oldBarcode: barcode,
        currentBarcode: barcode
      }));
    }

    // Include current local rows that have a server-side identity.
    (existingRows || []).forEach(function (row) {
      addDelete(row && (row._serverBarcode || row.sb), row && row._localId);
    });

    // A row already removed locally may still have a queued server delete.
    // Carry that delete into replace so it is not lost when the old queue is reset.
    (existingQueue || []).forEach(function (item) {
      if (item && item.type === 'delete') addDelete(item.oldBarcode || item.currentBarcode, item.localId);
    });

    return deletes;
  }

  function backupSprsDocumentsToObjects(data) {
    var docs = [];
    data.sprsDocumentData.forEach(function (group, typeIndex) {
      group.forEach(function (pair) {
        docs.push({
          id: Number(pair[0]),
          type: sprsTypes[typeIndex].id,
          name: String(pair[1] || ''),
          lines: [],
          createdAt: '',
          updatedAt: ''
        });
      });
    });
    var byId = Object.create(null);
    docs.forEach(function (doc) { byId[String(doc.id)] = doc; });
    data.storeData.forEach(function (row) {
      var barcode = String(row[0] || '').trim();
      var entries = JSON.parse(String(row[5] || '[]'));
      entries.forEach(function (entry) {
        var doc = byId[String(Number(entry[0]))];
        if (!doc) throw new Error('SPRS barcode data refers to a missing document.');
        doc.lines.push({
          barcode: barcode,
          price: entry[3] == null ? '' : String(entry[3]),
          qty: entry[1] == null ? '' : String(entry[1]),
          dates: entry[2].map(String)
        });
      });
    });
    return docs;
  }

  function mergeBackupSprsDocuments(existingDocs, backupDocs) {
    var result = (existingDocs || []).map(function (doc) { return cloneBackupValue(doc); });
    backupDocs.forEach(function (backupDoc) {
      var index = result.findIndex(function (doc) { return Number(doc.id) === Number(backupDoc.id); });
      if (index >= 0) result[index] = cloneBackupValue(backupDoc);
      else result.push(cloneBackupValue(backupDoc));
    });
    return result;
  }

  function applyBackupRestore() {
    if (!selectedBackupFileData) return toast('Choose a backup file first.', true);

    try {
      var mode = $('backupRestoreMode').value;
      var backupRows = backupStoreRowsToObjects(selectedBackupFileData.storeData);
      var backupSprsDocs = backupSprsDocumentsToObjects(selectedBackupFileData);
      var nextSprsDocs = mode === 'replace'
        ? backupSprsDocs
        : mergeBackupSprsDocuments(sprsDocs, backupSprsDocs);
      var nextRows;
      var nextQueue;

      if (mode === 'replace') {
        nextRows = backupRows;
        nextRows.forEach(function (row) { ensureLocalRowId(row); });
        // Queue individual server deletes first, followed by every restored row.
        // The batch processor preserves queue order, including across 250-item batches.
        nextQueue = makeReplaceDeleteQueue(S.rows, syncQueue);
        backupRows.forEach(function (row) { nextQueue.push(makeRestoreUpsert(row)); });
      } else {
        nextRows = mergeBackupRowsByBarcode(S.rows, backupRows);
        nextQueue = (syncQueue || []).map(function (item) { return cloneBackupValue(item); });
        // Every imported row is queued, whether it was added or updated by barcode.
        backupRows.forEach(function (backupRow) {
          var merged = nextRows.find(function (row) {
            return String(row && row.b || '').trim() === String(backupRow.b || '').trim();
          });
          if (merged) nextQueue.push(makeRestoreUpsert(merged, nextQueue));
        });
      }

      var oldRows = localStorage.getItem(K.rows);
      var oldQueue = localStorage.getItem(syncQueueKey());
      var oldSprsDocs = localStorage.getItem('inv_sprs_documents_v1');

      try {
        localStorage.setItem(K.rows, JSON.stringify(nextRows));
        localStorage.setItem(syncQueueKey(), JSON.stringify(nextQueue));
        localStorage.setItem('inv_sprs_documents_v1', JSON.stringify(nextSprsDocs));
      } catch (err) {
        try {
          if (oldRows == null) localStorage.removeItem(K.rows);
          else localStorage.setItem(K.rows, oldRows);
          if (oldQueue == null) localStorage.removeItem(syncQueueKey());
          else localStorage.setItem(syncQueueKey(), oldQueue);
          if (oldSprsDocs == null) localStorage.removeItem('inv_sprs_documents_v1');
          else localStorage.setItem('inv_sprs_documents_v1', oldSprsDocs);
        } catch (rollbackError) {}
        return toast('Restore failed. Your existing application data was kept. The backup may be too large for this device.', true);
      }

      S.rows = nextRows;
      syncQueue = nextQueue;
      sprsDocs = nextSprsDocs;
      sprsRestoreActiveDoc();
      saveSprsDocs();
      // Re-queue restored SPRS metadata and barcode entries so the restored
      // data is also written back to the account's server-side SPRS columns.
      sprsQueueDocumentIndex();
      var restoredSprsBarcodes = Object.create(null);
      sprsDocs.forEach(function (doc) {
        (doc.lines || []).forEach(function (line) {
          var code = String(line.barcode || '').trim();
          if (code) restoredSprsBarcodes[code] = true;
        });
      });
      Object.keys(restoredSprsBarcodes).forEach(sprsQueueBarcode);
      storeViewDirty = true;
      searchRowsRef = null;
      closeBackupRestore();
      render();
      renderExpiry();
      renderExpirySubmission();
      sprsRender();
      updateBackgroundActivity();

      if (navigator.onLine && syncQueue.length) drainSyncQueue();
    } catch (err) {
      console.error('Backup restore failed:', err);
      toast('Restore failed: ' + (err && err.message ? err.message : 'Unexpected error.'), true);
    }
  }

  $('backupRestoreBtn').onclick = openBackupRestore;
  $('downloadBackupBtn').onclick = downloadInventoryBackup;
  $('chooseBackupFileBtn').onclick = function () { $('backupFileInput').click(); };
  $('backupRestoreMode').addEventListener('change', updateBackupRestoreHint);
  $('restoreBackupBtn').onclick = applyBackupRestore;
  $('backupRestoreModal').addEventListener('click', function (e) {
    if (e.target.matches('[data-backup-close]')) closeBackupRestore();
  });
  $('backupFileInput').addEventListener('change', function () {
    var file = this.files && this.files[0];
    selectedBackupFileData = null;
    $('restoreBackupBtn').disabled = true;
    if (!file) {
      $('backupFileName').textContent = 'No backup file selected';
      return;
    }
    $('backupFileName').textContent = file.name;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        selectedBackupFileData = validateBackupPayload(JSON.parse(String(reader.result || '')));
        $('restoreBackupBtn').disabled = false;
        $('backupFileName').textContent = file.name + ' · Backup file ready';
      } catch (err) {
        $('backupFileName').textContent = file.name + ' · Invalid backup';
        toast(err.message || 'Could not read the backup file.', true);
      }
    };
    reader.onerror = function () {
      $('backupFileName').textContent = file.name + ' · Could not read file';
      toast('Could not read the selected backup file.', true);
    };
    reader.readAsText(file);
  });

  /* --------------------------------
     LOGIN / LOGOUT
  -------------------------------- */

  refreshLoginGuardUI();
  $('loginBtn').onclick = doLogin;

  $('pass').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      doLogin();
    }
  });

  $('logoutBtn').onclick = async function () {
    $('userDropdown').classList.add('hidden');

    if (S.token) {
      await call('api_logout', S.token);
    }

    forceLogout();
  };

  /* --------------------------------
     LOGIN BRUTE-FORCE GUARD
  -------------------------------- */
  var LOGIN_GUARD_KEY = 'inv_login_guard_v1';

  function readLoginGuard() {
    try {
      var raw = sessionStorage.getItem(LOGIN_GUARD_KEY);
      var g = raw ? JSON.parse(raw) : null;
      if (!g || typeof g !== 'object') return { attempts: 0, lockedUntil: 0 };
      return {
        attempts: Math.max(0, Number(g.attempts) || 0),
        lockedUntil: Math.max(0, Number(g.lockedUntil) || 0)
      };
    } catch (e) {
      return { attempts: 0, lockedUntil: 0 };
    }
  }

  function writeLoginGuard(g) {
    try {
      sessionStorage.setItem(LOGIN_GUARD_KEY, JSON.stringify(g));
    } catch (e) {}
  }

  function clearLoginGuard() {
    try { sessionStorage.removeItem(LOGIN_GUARD_KEY); } catch (e) {}
  }

  function loginLockSeconds(g) {
    var remaining = Math.ceil((g.lockedUntil - Date.now()) / 1000);
    return Math.max(0, remaining);
  }

  function loginLockMessage(seconds) {
    return 'Too many failed login attempts. Try again in ' + seconds + ' second' + (seconds === 1 ? '' : 's') + '.';
  }

  var loginGuardTimer = null;

  function refreshLoginGuardUI() {
    var g = readLoginGuard();
    var seconds = loginLockSeconds(g);
    var btn = $('loginBtn');
    var msg = $('loginMsg');

    if (seconds > 0) {
      if (btn) btn.disabled = true;
      if (msg) msg.textContent = loginLockMessage(seconds);

      if (!loginGuardTimer) {
        loginGuardTimer = setInterval(function () {
          var current = readLoginGuard();
          var left = loginLockSeconds(current);

          if (left > 0) {
            if (btn) btn.disabled = true;
            if (msg) msg.textContent = loginLockMessage(left);
          } else {
            clearInterval(loginGuardTimer);
            loginGuardTimer = null;
            current.lockedUntil = 0;
            writeLoginGuard(current);
            if (btn) btn.disabled = false;
            if (msg) msg.textContent = '';
          }
        }, 250);
      }
      return true;
    }

    if (loginGuardTimer) {
      clearInterval(loginGuardTimer);
      loginGuardTimer = null;
    }
    if (btn) btn.disabled = false;
    return false;
  }

  function registerFailedLogin() {
    var g = readLoginGuard();
    g.attempts += 1;

    var seconds = 5 * Math.pow(2, g.attempts - 1);
    g.lockedUntil = Date.now() + (seconds * 1000);
    writeLoginGuard(g);
    refreshLoginGuardUI();
  }

  async function doLogin() {
    if (refreshLoginGuardUI()) return;

    var u = $('user').value.trim();
    var p = $('pass').value;

    if (!u || !p) {
      $('loginMsg').textContent = 'Enter username and password.';
      return;
    }

    $('loginBtn').disabled = true;
    $('loginMsg').textContent = 'Signing in…';

    var r = await call('api_login', u, p);

    if (!r.ok) {
      if (r.error === 'BAD_LOGIN') {
        registerFailedLogin();
      } else {
        $('loginBtn').disabled = false;
        $('loginMsg').textContent =
          r.error === 'NETWORK'
            ? 'You must be online to log in.'
            : 'Unable to sign in right now.';
      }
      return;
    }

    clearLoginGuard();
    refreshLoginGuardUI();

    // Discard all browser-side data before initializing the new user session.
    clearAppLocalData();

    $('pass').value = '';
    $('loginMsg').textContent = '';

    S = {
      token: r.token,
      user: r.user,
      master: emptyMaster(),
      rows: []
    };

    save(K.token, S.token);
    save(K.user, S.user);
    save(K.rows, []);
    loadSyncQueue();

    show('app');
    render();

    switchTab('searchTab');

    $('syncBtn').click();
    if (!syncQueue.length) pullUser();
    sprsPullFromServer();
  }

  async function pullUser() {
    if (syncQueue.length) return;

    var res = await call('api_getUser', S.token);

    if (res.error === 'AUTH') {
      return forceLogout();
    }

    if (!res.ok) {
      return;
    }

    S.rows = Array.isArray(res.data) ? res.data.map(normalizeRow) : [];

    persist();
    render();
  }

  function forceLogout() {
    clearAppLocalData();
    updateBackgroundActivity();

    $('userDropdown').classList.add('hidden');
    closeNavDropdown();

    show('login');
  }

  /* --------------------------------
     NETWORK STATUS
  -------------------------------- */

  window.addEventListener('online', function () {
    updateUserStatus();
    processBatchSyncQueue();
  });

  window.addEventListener('offline', function () {
    updateUserStatus();
    updateBackgroundActivity();
  });


  /* --------------------------------
     SPRS — isolated local-only documents.
     Intentionally does not call API, sync queue, or mutate S.rows.
  -------------------------------- */
  var sprsTypes = [
    { id: 'vendorInvoice', label: 'Vendor Invoice' },
    { id: 'vendorReturn', label: 'Vendor Return' },
    { id: 'warehouseTransfer', label: 'Warehouse Transfer' },
    { id: 'warehouseReceive', label: 'Warehouse Receive' },
    { id: 'storeTransfer', label: 'Store Transfer' },
    { id: 'storeReceive', label: 'Store Receive' },
    { id: 'wastage', label: 'Wastage' },
    { id: 'barcodeCount', label: 'Barcode Count' }
  ];
  var sprsType = 'vendorInvoice';
  // Subtab visibility is deliberately volatile: visible again after every reload.
  var sprsSubtabsVisible = true;
  // Barcode entry controls can be hidden temporarily to maximize document workspace.
  var sprsBarcodeToolsVisible = true;
  // Generated barcode rows are an optional, session-only display mode.
  var sprsRenderBarcodeVisible = false;
  var sprsActiveDocId = null;
  var sprsActiveDocsByType = load('inv_sprs_active_docs_v1', {});
  if (!sprsActiveDocsByType || typeof sprsActiveDocsByType !== 'object' || Array.isArray(sprsActiveDocsByType)) sprsActiveDocsByType = {};
  var sprsDocs = load('inv_sprs_documents_v1', []);
  // Display-only price modifiers; in-memory state resets to OFF on every reload.
  var sprsDisplayPriceWithVat = false;
  var sprsDisplayTotalPricePerUnit = false;
  // Volatile SPRS item checkmarks; intentionally not persisted.
  var sprsCheckedItems = Object.create(null);
  var sprsLineIdCounter = 0;
  function sprsItemCheckKey(doc, line) {
    return String(doc.id) + ':' + String(line && line._sprsItemId || '');
  }
  if (!Array.isArray(sprsDocs)) sprsDocs = [];
  // Normalize legacy SPRS items into the intentionally minimal local schema:
  // barcode, price, qty, and dates only. Never import My Store pricing.
  sprsDocs.forEach(function (doc) {
    if (!doc) return;
    if (!Number.isInteger(Number(doc.id))) doc.id = null;
    else doc.id = Number(doc.id);
    if (!Array.isArray(doc.lines)) doc.lines = [];
    doc.lines = doc.lines.map(function (line, index) {
      line = line || {};
      var dates = Array.isArray(line.dates) ? line.dates.slice() : (line.date ? [line.date] : []);
      return {
        _sprsItemId: line._sprsItemId || ('legacy-' + doc.id + '-' + index),
        barcode: String(line.barcode || ''),
        price: line.price == null ? '' : String(line.price),
        qty: line.qty != null ? String(line.qty) : (line.quantity == null ? '' : String(line.quantity)),
        dates: dates.filter(function (d, i, a) { return /^\d{4}-\d{2}-\d{2}$/.test(String(d)) && a.indexOf(d) === i; })
      };
    });
  });
  var usedSprsIds = {};
  sprsDocs.forEach(function (doc) { if (Number.isInteger(doc.id)) usedSprsIds[doc.id] = true; });
  sprsDocs.forEach(function (doc) {
    if (Number.isInteger(doc.id)) return;
    var candidate = 1;
    while (usedSprsIds[candidate]) candidate++;
    doc.id = candidate; usedSprsIds[candidate] = true;
  });
  save('inv_sprs_documents_v1', sprsDocs);

  function sprsRememberActiveDoc() {
    if (sprsActiveDocId) sprsActiveDocsByType[sprsType] = sprsActiveDocId;
    else delete sprsActiveDocsByType[sprsType];
    save('inv_sprs_active_docs_v1', sprsActiveDocsByType);
  }
  function sprsRestoreActiveDoc() {
    var docs = sprsDocsForType();
    var remembered = sprsActiveDocsByType[sprsType];
    sprsActiveDocId = docs.some(function (d) { return d.id === remembered; })
      ? remembered
      : (docs.length ? docs[0].id : null);
    if (sprsActiveDocId) sprsActiveDocsByType[sprsType] = sprsActiveDocId;
    else delete sprsActiveDocsByType[sprsType];
    save('inv_sprs_active_docs_v1', sprsActiveDocsByType);
  }

  function sprsTypeLabel(id) {
    var found = sprsTypes.find(function (t) { return t.id === id; });
    return found ? found.label : 'SPRS Document';
  }
  function saveSprsDocs() {
    save('inv_sprs_documents_v1', sprsDocs);
  }
  function sprsDocumentIndex() {
    return sprsTypes.map(function (type) {
      return sprsDocs.filter(function (d) { return d.type === type.id; })
        .map(function (d) { return [Number(d.id), String(d.name || '')]; });
    });
  }
  function sprsQueueOperation(type, payload, suffix) {
    if (!S.token || !S.user) return;
    enqueueSyncItem({
      type: type,
      localId: 'sprs_' + suffix,
      oldBarcode: '',
      payload: payload
    });
  }
  function sprsQueueDocumentIndex() {
    sprsQueueOperation('sprsMeta', { documents: sprsDocumentIndex() }, 'documents');
  }
  function sprsBarcodeExistsInStoreDatabase(barcode) {
    var target = String(barcode || '').trim().toLowerCase();
    if (!target) return false;
    var row = findStoreRowByBarcode(target);
    if (!row) return false;
    // b is the local value; sb/_serverBarcode are only set from confirmed
    // server data. A locally-created Store row is not yet in the database.
    return [row._serverBarcode, row.sb].some(function (value) {
      return String(value == null ? '' : value).trim().toLowerCase() === target;
    });
  }

  function sprsQueueBarcode(barcode, forceAfterStoreSubmit, omitDraftPrice) {
    barcode = String(barcode || '').trim();
    if (!barcode || (!forceAfterStoreSubmit && !sprsBarcodeExistsInStoreDatabase(barcode))) return;
    var entries = [];
    sprsDocs.forEach(function (doc) {
      (doc.lines || []).forEach(function (line) {
        if (String(line.barcode || '').trim() === barcode) {
          entries.push([
            Number(doc.id),
            omitDraftPrice ? '' : (line.price == null ? '' : String(line.price)),
            line.qty == null ? '' : String(line.qty),
            Array.isArray(line.dates) ? line.dates.map(String) : []
          ]);
        }
      });
    });
    sprsQueueOperation('sprsBarcode', { barcode: barcode, data: JSON.stringify(entries) }, 'barcode_' + barcode);
  }
  function sprsDiscardLocalOnlyLinesAfterStoreRefresh() {
    if (!Array.isArray(sprsDocs)) return;
    sprsDocs.forEach(function (doc) {
      if (!doc || !Array.isArray(doc.lines)) return;
      doc.lines = doc.lines.filter(function (line) {
        return sprsBarcodeExistsInStoreDatabase(line && line.barcode);
      });
    });
    saveSprsDocs();
    sprsRestoreActiveDoc();
  }

  function sprsMergeServerDocumentsWithLocalOnlyItems(serverDocs, localDocs) {
    var localById = {};
    (Array.isArray(localDocs) ? localDocs : []).forEach(function (doc) {
      if (doc && doc.id != null) localById[String(doc.id)] = doc;
    });
    var merged = (Array.isArray(serverDocs) ? serverDocs : []).map(function (serverDoc) {
      var localDoc = localById[String(serverDoc.id)];
      var result = Object.assign({}, serverDoc, { lines: (serverDoc.lines || []).slice() });
      if (localDoc && Array.isArray(localDoc.lines)) {
        localDoc.lines.forEach(function (line) {
          if (!sprsBarcodeExistsInStoreDatabase(line && line.barcode)) {
            result.lines.push(Object.assign({}, line));
          }
        });
      }
      return result;
    });
    var mergedIds = {};
    merged.forEach(function (doc) { mergedIds[String(doc.id)] = true; });
    (Array.isArray(localDocs) ? localDocs : []).forEach(function (localDoc) {
      if (!localDoc || mergedIds[String(localDoc.id)] || !Array.isArray(localDoc.lines)) return;
      var localOnlyLines = localDoc.lines.filter(function (line) {
        return !sprsBarcodeExistsInStoreDatabase(line && line.barcode);
      }).map(function (line) { return Object.assign({}, line); });
      if (localOnlyLines.length) {
        merged.push(Object.assign({}, localDoc, { lines: localOnlyLines }));
        mergedIds[String(localDoc.id)] = true;
      }
    });
    return merged;
  }

  async function sprsPullFromServer() {
    if (!S.token || !S.user) return;
    var response = await call('api_getSprs', S.token);
    if (!response || !response.ok) return;
    var index = Array.isArray(response.documents) && response.documents.length === 8
      ? response.documents : [[], [], [], [], [], [], [], []];
    var restored = [];
    index.forEach(function (group, typeIndex) {
      (Array.isArray(group) ? group : []).forEach(function (pair) {
        if (!Array.isArray(pair) || !Number.isInteger(Number(pair[0]))) return;
        restored.push({
          id: Number(pair[0]), type: sprsTypes[typeIndex].id, name: String(pair[1] || ''),
          lines: [], createdAt: '', updatedAt: ''
        });
      });
    });
    var byId = {};
    restored.forEach(function (doc) { byId[String(doc.id)] = doc; });
    var barcodeMap = response.barcodes && typeof response.barcodes === 'object' ? response.barcodes : {};
    Object.keys(barcodeMap).forEach(function (barcode) {
      (Array.isArray(barcodeMap[barcode]) ? barcodeMap[barcode] : []).forEach(function (entry) {
        if (!Array.isArray(entry) || entry.length !== 4) return;
        // Canonical SPRS row: [docID, price, qty, dates].
        var doc = byId[String(entry[0])];
        if (!doc) return;
        doc.lines.push({
          barcode: barcode,
          price: entry[1] == null ? '' : String(entry[1]),
          qty: entry[2] == null ? '' : String(entry[2]),
          dates: Array.isArray(entry[3]) ? entry[3].map(String) : []
        });
      });
    });
    // Do not overwrite local changes that are still waiting for confirmation.
    if (syncQueue.some(function (q) { return q.type === 'sprsMeta' || q.type === 'sprsBarcode'; })) return;
    // One-time migration for documents created by the former local-only SPRS.
    if (!restored.length && sprsDocs.length) {
      sprsQueueDocumentIndex();
      var legacyBarcodes = {};
      sprsDocs.forEach(function (doc) { (doc.lines || []).forEach(function (line) { legacyBarcodes[line.barcode] = true; }); });
      Object.keys(legacyBarcodes).forEach(sprsQueueBarcode);
      return;
    }
    // The server only knows Store-backed barcodes. Preserve every local-only
    // item from the browser's document copy when refreshing the server view.
    sprsDocs = sprsMergeServerDocumentsWithLocalOnlyItems(restored, sprsDocs);
    saveSprsDocs();
    sprsRestoreActiveDoc();
    sprsRender();
  }
  function sprsDocsForType() {
    return sprsDocs.filter(function (d) { return d.type === sprsType; });
  }
  function sprsRenderList() {
    var select = $('sprsDocumentSelect');
    if (!select) return;
    var docs = sprsDocsForType();
    // New documents are inserted at the beginning of sprsDocs, so preserve that
    // creation order in the selector (newest first).
    select.innerHTML = '<option value="">Select document</option>' + docs.map(function (d) {
      return '<option value="' + esc(d.id) + '">' + esc(d.name) + '</option>';
    }).join('');
    select.value = docs.some(function (d) { return d.id === sprsActiveDocId; }) ? sprsActiveDocId : '';
    ['sprsEditDocNameBtn','sprsSubmitDocBtn','sprsDeleteDocBtn','sprsImportClipboardBtn','sprsRemoveLocalItemsBtn'].forEach(function (id) { var b = $(id); if (b) b.disabled = !sprsActiveDocId; });
    var moveButton = $('sprsMoveItemsBtn');
    var activeDoc = docs.find(function (d) { return d.id === sprsActiveDocId; });
    var hasSelectedItems = !!(activeDoc && (activeDoc.lines || []).some(function (line) {
      return !!sprsCheckedItems[sprsItemCheckKey(activeDoc, line)];
    }));
    if (moveButton) moveButton.disabled = !sprsActiveDocId || !hasSelectedItems;
  }
  // Read the existing expiry date(s) from My Store without changing store data.
  function sprsStoreExistingDate(barcode) {
    var target = String(barcode || '').trim().toLowerCase();
    if (!target) return '';
    var storeRow = S.rows.find(function (row) {
      return String(row && row.b || '').trim().toLowerCase() === target;
    });
    return storeRow ? formatExpiryList(storeRow.x) : '';
  }

  // Return the total quantity previously moved into Expiry Monitoring's
  // EXPIRED subtab for this barcode. This is read-only SPRS display data.
  function sprsStoreExpiredQty(barcode) {
    var target = String(barcode || '').trim().toLowerCase();
    if (!target) return 0;
    var storeRow = S.rows.find(function (row) {
      return String(row && row.b || '').trim().toLowerCase() === target;
    });
    return storeRow ? expiredQtyTotal(storeRow.expiredQty) : 0;
  }

  function sprsSummaryMarkup(lines) {
    lines = Array.isArray(lines) ? lines : [];
    var beforeVat = 0;
    lines.forEach(function (line) {
      line = line || {};
      var rawPrice = String(line.price == null ? '' : line.price).trim();
      if (!rawPrice) return;
      var enteredPrice = Number(rawPrice);
      if (!Number.isFinite(enteredPrice)) return;

      // "Input total price" means the entered amount is for the whole line.
      // Otherwise the entered amount is per unit and is multiplied by quantity.
      var lineAmount = enteredPrice;
      if (!sprsDisplayTotalPricePerUnit) {
        var qtyRaw = String(line.qty == null ? '' : line.qty).trim();
        var qty = qtyRaw === '' ? 1 : Number(qtyRaw);
        if (!Number.isFinite(qty) || qty < 0) return;
        lineAmount *= qty;
      }

      // "Input price without VAT" means the entered amount is VAT-exclusive.
      // When that toggle is off, the entered amount already includes VAT.
      beforeVat += sprsDisplayPriceWithVat ? lineAmount : lineAmount / 1.15;
    });
    var afterVat = beforeVat * 1.15;
    function money(value) {
      return value.toLocaleString(undefined, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      });
    }
    var totalPcs = lines.reduce(function (total, line) {
      var qtyRaw = String(line && line.qty != null ? line.qty : '').trim();
      if (!qtyRaw) return total;
      var qty = Number(qtyRaw);
      return Number.isFinite(qty) && qty > 0 ? total + qty : total;
    }, 0);
    var pcsText = totalPcs.toLocaleString(undefined, { maximumFractionDigits: 4 });
    return '<div class="sprs-status-bar" role="status" aria-live="polite">' +
      '<span><strong>' + lines.length + '</strong> items</span>' +
      '<span><strong>' + pcsText + '</strong> pcs</span>' +
      '<span>Before VAT: <strong>' + money(beforeVat) + '</strong></span>' +
      '<span>After VAT: <strong>' + money(afterVat) + '</strong></span>' +
      '</div>';
  }

  // Volatile comparison state: intentionally not persisted to localStorage.
  var sprsQtyComparison = null;
  function sprsComparedQty(barcode, currentDocId) {
    if (!sprsQtyComparison || sprsQtyComparison.currentDocId !== currentDocId) return null;
    var compareDoc = sprsDocs.find(function (d) { return d.id === sprsQtyComparison.compareDocId; });
    if (!compareDoc || !Array.isArray(compareDoc.lines)) return null;
    var key = String(barcode || '').trim().toLowerCase();
    var matches = compareDoc.lines.filter(function (line) { return String(line.barcode || '').trim().toLowerCase() === key; });
    if (!matches.length) return null;
    var total = matches.reduce(function (sum, line) { var n = Number(line.qty != null ? line.qty : line.quantity); return Number.isFinite(n) ? sum + n : sum; }, 0);
    return { qty: total, documentName: compareDoc.name || 'Comparison document' };
  }

  function sprsRenderEditor() {
    var host = $('sprsEditor');
    if (!host) return;
    var doc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
    if (!doc) {
      host.innerHTML = '<div class="sprs-editor-empty"></div>';
      return;
    }
    var lines = Array.isArray(doc.lines) ? doc.lines : [];
    lines.forEach(function (line) {
      if (!line._sprsItemId) line._sprsItemId = 'new-' + doc.id + '-' + (++sprsLineIdCounter);
    });
    host.innerHTML = '<div class="sprs-entry-barcode-row' + (sprsBarcodeToolsVisible ? '' : ' hidden') + '">' +
      '<input id="sprsBarcodeInput" class="sprs-barcode-entry" type="text" inputmode="numeric" autocomplete="off" placeholder="Type barcode" aria-label="Barcode">' +
      '<button type="button" id="sprsScanBarcodeBtn" class="primary store-scan-btn sprs-scan-btn">Scan Barcode</button>' +
      '</div>' +
      '<div id="sprsLines" class="sprs-lines-list">' + (lines.length ? lines.map(function (line, i) {
        var code = String(line.barcode || '');
        var info = productInfo(code);
        var v = vendorInfo(code) || [];
        var vendorCode = v[0] == null ? '' : String(v[0]);
        var vendorText = v[1] == null ? '' : String(v[1]);
        var categoryDetails = categoryName(code);
        var returnabilityDetails = returnabilityName(code);
        var lineDates = Array.isArray(line.dates) ? line.dates : [];
        var dateText = lineDates.map(function (d) { return String(d).split('-').reverse().join('-'); }).join(', ');
        var storeExistingDate = sprsStoreExistingDate(code);
        var storeExpiredQty = sprsStoreExpiredQty(code);
        var rawPrice = line.price == null ? '' : String(line.price).trim();
        var hasPrice = rawPrice !== '';
        var displayedPrice = rawPrice;
        if (hasPrice) {
          var numericPrice = Number(rawPrice);
          if (Number.isFinite(numericPrice)) {
            if (sprsDisplayPriceWithVat) numericPrice *= 1.15;
            if (sprsDisplayTotalPricePerUnit) {
              var displayQty = Number(line.qty);
              if (Number.isFinite(displayQty) && displayQty > 0) numericPrice /= displayQty;
            }
            displayedPrice = Number(numericPrice.toFixed(4)).toString();
          }
        }
        var priceText = displayedPrice;
        var checkKey = sprsItemCheckKey(doc, line);
        var isChecked = !!sprsCheckedItems[checkKey];
        // A local Store row is enough to restore the normal barcode color; backend
        // confirmation remains a separate concern handled by sprsBarcodeExistsInStoreDatabase.
        var barcodeMissingFromStore = !findStoreRowByBarcode(code);
        return '<article class="store-item-card expanded sprs-item-card' + (isChecked ? ' sprs-item-checked' : '') + (barcodeMissingFromStore ? ' sprs-barcode-missing' : '') + '" data-sprs-edit-line="' + i + '" data-sprs-check-key="' + esc(checkKey) + '" data-barcode="' + esc(code) + '" data-qty="' + esc(line.qty == null ? '' : line.qty) + '" data-price="' + esc(line.price == null ? '' : line.price) + '" data-dates="' + esc(lineDates.join(',')) + '">' +
          '<div class="search-card-image-row image-slot image-pending"><span class="image-fallback">Image Unavailable</span><img src="https://armanhossaindeveloper.github.io/ArmanHostPages/assets/images/barcodeproducts/' + encodeURIComponent(String(code || '')) + '" alt="Product image" loading="lazy" decoding="async" fetchpriority="low" onload="this.parentNode.classList.remove(\'image-pending\');this.parentNode.classList.add(\'image-loaded\')" onerror="this.style.display=\'none\';this.parentNode.classList.remove(\'image-pending\');this.parentNode.classList.add(\'image-error\')"></div>' +
          '<div class="store-card-row store-card-row-1"><span class="store-card-barcode">' + esc(code) + '</span>' + (hasPrice ? '<span class="store-card-price">' + esc(priceText) + '</span>' : '') + '<input class="sprs-item-check" type="checkbox" aria-label="Mark item checked"' + (isChecked ? ' checked' : '') + '></div>' +
          (sprsRenderBarcodeVisible ? '<div class="store-card-row sprs-generated-barcode-row">' + code128SvgMarkup(code, 'sprs-generated-barcode-svg') + '</div>' : '') +
          '<div class="store-card-row store-card-row-2">' + esc(joinWithDash(info ? info.sku : '', info ? info.details : '')) + '</div>' +
          '<div class="store-card-row store-card-row-3">' + esc(joinWithDash(vendorCode, vendorText)) + '</div>' +
          '<div class="store-card-row store-card-row-4">' + esc(joinWithDash(categoryDetails, returnabilityDetails)) + '</div>' +
          (sprsType === 'vendorReturn'
            ? '<div class="store-card-row sprs-store-existing-date">Expired: ' + esc(storeExpiredQty) + ' pcs</div>'
            : (storeExistingDate ? '<div class="store-card-row sprs-store-existing-date">' + esc(storeExistingDate) + '</div>' : '')) +
          '<div class="store-card-row store-card-row-7 sprs-qty-date"><strong>' + esc(line.qty == null ? '' : line.qty) + '</strong><strong> pcs</strong>' +
          (dateText ? '<span> - ' + esc(dateText) + '</span>' : '') +
          '</div>' +
          (function () { var comparison = sprsComparedQty(code, doc.id); return comparison ? '<div class="store-card-row sprs-compare-qty">Compare qty (' + esc(comparison.documentName) + '): <strong>' + esc(comparison.qty) + ' pcs</strong></div>' : ''; })() +
          '</article>';
      }).join('') : '<div class="sprs-editor-empty"></div>') + '</div>' + sprsSummaryMarkup(lines);  }
  function sprsRender() {
    var tabs = document.querySelectorAll('[data-sprs-type]');
    tabs.forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-sprs-type') === sprsType);
    });
    sprsRenderList();
    sprsRenderEditor();
  }
  function sprsCreateDocument() {
    var now = new Date();
    var dd = String(now.getDate()).padStart(2, '0');
    var mm = String(now.getMonth() + 1).padStart(2, '0');
    var yyyy = now.getFullYear();
    var name = sprsTypeLabel(sprsType) + ' ' + dd + '-' + mm + '-' + yyyy;
    var used = {};
    sprsDocs.forEach(function (d) { used[Number(d.id)] = true; });
    var nextId = 1;
    while (used[nextId]) nextId++;
    var doc = { id: nextId, type: sprsType,
      name: name, lines: [],
      createdAt: new Date().toLocaleString(), updatedAt: new Date().toLocaleString() };
    sprsDocs.unshift(doc);
    sprsActiveDocId = doc.id;
    sprsRememberActiveDoc();
    saveSprsDocs();
    sprsQueueDocumentIndex();
    sprsRender();
  }
  function sprsCollectEditor() {
    var doc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
    if (!doc || !$('sprsLines')) return null;
    var existingLines = Array.isArray(doc.lines) ? doc.lines : [];
    doc.lines = Array.prototype.slice.call($('sprsLines').querySelectorAll('.sprs-item-card')).map(function (row, index) {
      var existing = existingLines[index] || {};
      var barcode = row.getAttribute('data-barcode');
      var price = row.getAttribute('data-price');
      var qty = row.getAttribute('data-qty');
      var dates = row.getAttribute('data-dates');
      return {
        _sprsItemId: row.getAttribute('data-sprs-check-key') ? row.getAttribute('data-sprs-check-key').split(':').slice(1).join(':') : (existing._sprsItemId || ('new-' + doc.id + '-' + (++sprsLineIdCounter))),
        barcode: barcode == null || barcode === '' ? String(existing.barcode || '') : barcode,
        price: price == null || price === '' ? (existing.price == null ? '' : String(existing.price)) : price,
        qty: qty == null || qty === '' ? (existing.qty == null ? '' : String(existing.qty)) : qty,
        dates: dates == null || dates === ''
          ? (Array.isArray(existing.dates) ? existing.dates.slice() : [])
          : dates.split(',').filter(Boolean)
      };
    });
    doc.updatedAt = new Date().toLocaleString();
    return doc;
  }

  var sprsPendingBarcode = '';
  var sprsEditingLineIndex = null;
  function sprsOpenEntryModal(barcode, editIndex) {
    sprsPendingBarcode = String(barcode || '').trim();
    if (!sprsPendingBarcode) return;
    var doc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
    // Match My Store: opening a barcode already in this document edits that item.
    if (Number.isInteger(editIndex)) {
      sprsEditingLineIndex = editIndex;
    } else {
      var targetBarcode = sprsPendingBarcode.toLowerCase();
      var matchingIndex = doc && Array.isArray(doc.lines)
        ? doc.lines.findIndex(function (line) { return String(line.barcode || '').trim().toLowerCase() === targetBarcode; })
        : -1;
      if (matchingIndex >= 0) {
        // Match My Store: a scan/type lookup promotes an existing SPRS item
        // to the first position before opening its editor.
        var matchedLine = doc.lines.splice(matchingIndex, 1)[0];
        doc.lines.unshift(matchedLine);
        doc.updatedAt = new Date().toLocaleString();
        saveSprsDocs();
        sprsRenderEditor();
        sprsEditingLineIndex = 0;
      } else {
        sprsEditingLineIndex = null;
      }
    }
    var existingLine = sprsEditingLineIndex !== null && doc && doc.lines ? doc.lines[sprsEditingLineIndex] : null;
    var sprsInfo = productInfo(sprsPendingBarcode);
    $('sprsEntryModalTitle').textContent = sprsInfo && sprsInfo.details ? String(sprsInfo.details) : 'Item not in DB';
    $('sprsEntrySaveBtn').textContent = existingLine ? 'Save changes' : 'Add item';
    $('sprsEntryRemoveBtn').classList.toggle('hidden', !existingLine);
    $('sprsEntryBarcode').textContent = '';
    renderModalBarcode(sprsPendingBarcode);
    var sprsSvg = $('sprsEntryBarcodeSvg');
    var sprsText = $('sprsEntryBarcodeText');
    if (sprsSvg && $('modalBarcodeSvg')) sprsSvg.innerHTML = $('modalBarcodeSvg').innerHTML;
    if (sprsSvg && $('modalBarcodeSvg')) {
      sprsSvg.setAttribute('viewBox', $('modalBarcodeSvg').getAttribute('viewBox') || '0 0 100 46');
      sprsSvg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      sprsSvg.setAttribute('aria-label', 'Barcode ' + sprsPendingBarcode);
    }
    if (sprsText) sprsText.textContent = sprsPendingBarcode;
    $('sprsEntryPrice').disabled = false;
    $('sprsEntryPrice').value = existingLine && existingLine.price != null ? existingLine.price : '';
    $('sprsEntryQty').value = existingLine ? (existingLine.qty != null ? existingLine.qty : existingLine.quantity || '') : '';
    var compareQtyEl = $('sprsEntryCompareQty');
    var comparisonQty = sprsComparedQty(sprsPendingBarcode, doc && doc.id);
    if (compareQtyEl) { compareQtyEl.textContent = comparisonQty ? 'Compare qty (' + comparisonQty.documentName + '): ' + comparisonQty.qty + ' pcs' : ''; compareQtyEl.classList.toggle('hidden', !comparisonQty); }
    var savedDates = existingLine && Array.isArray(existingLine.dates)
      ? existingLine.dates.slice()
      : (existingLine && existingLine.date ? [existingLine.date] : []);
    sprsEntrySelectedDates = savedDates.filter(function (d, i, a) {
      return /^\d{4}-\d{2}-\d{2}$/.test(String(d)) && a.indexOf(d) === i;
    });
    $('sprsEntryDate').value = '';
    $('sprsEntryDateLabel').textContent = 'Add date';
    renderSprsEntryDateChip();
    var storeDateEl = $('sprsEntryStoreExistingDate');
    if (storeDateEl) {
      var storeExistingDate = sprsStoreExistingDate(sprsPendingBarcode);
      var storeExpiredQty = sprsStoreExpiredQty(sprsPendingBarcode);
      if (sprsType === 'vendorReturn') {
        storeDateEl.textContent = 'Expired: ' + storeExpiredQty + ' pcs';
        storeDateEl.classList.remove('hidden');
      } else {
        storeDateEl.textContent = storeExistingDate ? 'Store date: ' + storeExistingDate : '';
        storeDateEl.classList.toggle('hidden', !storeExistingDate);
      }
    }
    var modal = $('sprsEntryModal');
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    // Lock the page behind the dialog while it is open. This prevents the
    // mobile browser from scrolling the SPRS workspace when the keyboard opens.
    document.documentElement.classList.add('modal-open');
    document.body.classList.add('modal-open');
    // Focus synchronously while the scan/Enter/click event is still active.
    // Deferring focus with setTimeout can cause mobile browsers to focus the
    // field without presenting the soft keyboard (especially after a scan).
    var qtyInput = $('sprsEntryQty');
    if (qtyInput) {
      try { qtyInput.focus({ preventScroll: true }); }
      catch (_) { qtyInput.focus(); }
      if (typeof qtyInput.select === 'function') qtyInput.select();
    }
  }
  function sprsCloseEntryModal() {
    var modal = $('sprsEntryModal');
    var focused = document.activeElement;
    if (focused && modal.contains(focused) && typeof focused.blur === 'function') focused.blur();
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    document.documentElement.classList.remove('modal-open');
    document.body.classList.remove('modal-open');
    sprsPendingBarcode = '';
    sprsEditingLineIndex = null;
    // Do not refocus the barcode field here: doing so immediately reopens the
    // soft keyboard after Save, Cancel, backdrop, or Escape.
    var input = $('sprsBarcodeInput');
    if (input) input.value = '';
  }
  function sprsSaveEntryModal() {
    var qtyRaw = String($('sprsEntryQty').value || '').trim();
    var dates = sprsEntrySelectedDates.slice();
    var priceRaw = String($('sprsEntryPrice').value || '').trim();
    var qty = qtyRaw === '' ? '' : Number(qtyRaw);
    if (qtyRaw !== '' && (!Number.isFinite(qty) || qty <= 0)) {
      toast('Enter a quantity greater than zero, or leave it empty.', true);
      $('sprsEntryQty').focus();
      return;
    }
    var doc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
    if (!doc) { toast('Select or create a document first.', true); return; }
    if (!Array.isArray(doc.lines)) doc.lines = [];
    var wasEditing = sprsEditingLineIndex !== null;
    var savedLine = { barcode: sprsPendingBarcode, price: priceRaw, qty: qty === '' ? '' : String(qty), dates: dates };
    // Guard against duplicate barcodes even if the list changed while the modal was open.
    var duplicateIndex = doc.lines.findIndex(function (line, index) {
      return index !== sprsEditingLineIndex && String(line && line.barcode || '').trim().toLowerCase() === sprsPendingBarcode.toLowerCase();
    });
    if (duplicateIndex >= 0) {
      doc.lines.splice(duplicateIndex, 1);
      if (sprsEditingLineIndex !== null && duplicateIndex < sprsEditingLineIndex) sprsEditingLineIndex--;
    }
    if (sprsEditingLineIndex !== null && doc.lines[sprsEditingLineIndex]) {
      // Saving an edited item promotes it to the top, matching My Store.
      doc.lines.splice(sprsEditingLineIndex, 1);
      doc.lines.unshift(savedLine);
    } else {
      // New items are always inserted at the top.
      doc.lines.unshift(savedLine);
    }
    doc.updatedAt = new Date().toLocaleString();
    saveSprsDocs();
    sprsQueueBarcode(sprsPendingBarcode);
    sprsCloseEntryModal();
    sprsRenderEditor();
    sprsRenderList();

    // Keep barcode entry ready on desktop after saving an item. On touch-first
    // devices, do not focus it because that would open the soft keyboard.
    var desktopInput = window.matchMedia &&
      window.matchMedia('(hover: hover) and (pointer: fine)').matches;
    if (desktopInput) {
      requestAnimationFrame(function () {
        var barcodeInput = $('sprsBarcodeInput');
        if (!barcodeInput) return;
        try { barcodeInput.focus({ preventScroll: true }); }
        catch (_) { barcodeInput.focus(); }
      });
    }
  }


  document.querySelectorAll('[data-sprs-type]').forEach(function (button) {
    button.addEventListener('click', function () {
      var active = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
      if (active) {
        sprsCollectEditor();
        saveSprsDocs();
      }
      sprsRememberActiveDoc();
      sprsType = this.getAttribute('data-sprs-type');
      sprsRestoreActiveDoc();
      sprsRender();
    });
  });
  var sprsSubtabs = $('sprsSubtabs');
  var sprsToggleSubtabsBtn = $('sprsToggleSubtabsBtn');
  function sprsUpdateSubtabsVisibility() {
    if (!sprsSubtabs || !sprsToggleSubtabsBtn) return;
    sprsSubtabs.classList.toggle('is-hidden', !sprsSubtabsVisible);
    sprsToggleSubtabsBtn.textContent = 'Toggle Subtabs';
    sprsToggleSubtabsBtn.title = sprsSubtabsVisible ? 'Hide document type tabs' : 'Show document type tabs';
    sprsToggleSubtabsBtn.setAttribute('aria-expanded', sprsSubtabsVisible ? 'true' : 'false');
  }
  // Guard the optional menu control so a cached/older HTML shell cannot
  // abort the rest of app initialization (including Store and Search).
  if (sprsToggleSubtabsBtn) {
    sprsToggleSubtabsBtn.addEventListener('click', function () {
      sprsSubtabsVisible = !sprsSubtabsVisible;
      sprsUpdateSubtabsVisibility();
    });
  }
  sprsUpdateSubtabsVisibility();

  var sprsToggleBarcodeToolsBtn = $('sprsToggleBarcodeToolsBtn');
  function sprsUpdateBarcodeToolsVisibility() {
    if (sprsToggleBarcodeToolsBtn) {
      sprsToggleBarcodeToolsBtn.textContent = sprsBarcodeToolsVisible
        ? 'Hide Barcode Input & Scanner'
        : 'Show Barcode Input & Scanner';
      sprsToggleBarcodeToolsBtn.title = sprsBarcodeToolsVisible
        ? 'Hide barcode input and scanner controls to save space'
        : 'Show barcode input and scanner controls';
      sprsToggleBarcodeToolsBtn.setAttribute('aria-checked', sprsBarcodeToolsVisible ? 'true' : 'false');
    }
    var row = $('sprsEditor') && $('sprsEditor').querySelector('.sprs-entry-barcode-row');
    if (row) row.classList.toggle('hidden', !sprsBarcodeToolsVisible);
  }
  sprsListen('sprsToggleBarcodeToolsBtn', 'click', function () {
    sprsBarcodeToolsVisible = !sprsBarcodeToolsVisible;
    sprsUpdateBarcodeToolsVisibility();
    sprsCloseMoreMenu();
  });
  sprsUpdateBarcodeToolsVisibility();

  sprsListen('sprsRenderBarcodeBtn', 'click', function () {
    sprsRenderBarcodeVisible = !sprsRenderBarcodeVisible;
    this.setAttribute('aria-checked', String(sprsRenderBarcodeVisible));
    sprsRenderEditor();
    sprsCloseMoreMenu();
  });

  // Keep optional SPRS controls from aborting the entire application when an older HTML shell is cached/deployed.
  function sprsListen(id, eventName, handler) {
    var element = $(id);
    if (element) element.addEventListener(eventName, handler);
    return element;
  }

  var sprsMoreBtn = $('sprsMoreBtn');
  var sprsMoreMenu = $('sprsMoreMenu');
  function sprsCloseMoreMenu() {
    if (!sprsMoreMenu || !sprsMoreBtn) return;
    sprsMoreMenu.classList.add('hidden');
    sprsMoreBtn.setAttribute('aria-expanded', 'false');
  }
  if (sprsMoreBtn && sprsMoreMenu) {
    sprsMoreBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var opening = sprsMoreMenu.classList.contains('hidden');
      sprsMoreMenu.classList.toggle('hidden', !opening);
      sprsMoreBtn.setAttribute('aria-expanded', opening ? 'true' : 'false');
    });
    sprsMoreMenu.addEventListener('click', function (e) { e.stopPropagation(); });
  }
  var sprsLayoutMenuBtn = $('sprsLayoutMenuBtn');
  var sprsLayoutModal = $('sprsLayoutModal');
  var sprsPriceModifierBtn = $('sprsPriceModifierBtn');
  var sprsPriceModifierModal = $('sprsPriceModifierModal');
  function sprsOpenPriceModifierModal() {
    if (!sprsPriceModifierModal) return;
    sprsCloseMoreMenu();
    sprsPriceModifierModal.classList.remove('hidden');
    sprsPriceModifierModal.setAttribute('aria-hidden', 'false');
  }
  function sprsClosePriceModifierModal() {
    if (!sprsPriceModifierModal) return;
    sprsPriceModifierModal.classList.add('hidden');
    sprsPriceModifierModal.setAttribute('aria-hidden', 'true');
  }
  if (sprsPriceModifierBtn) {
    sprsPriceModifierBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      sprsOpenPriceModifierModal();
    });
  }
  if (sprsPriceModifierModal) {
    sprsPriceModifierModal.addEventListener('click', function (e) { e.stopPropagation(); });
  }
  document.querySelectorAll('[data-sprs-price-modifier-close]').forEach(function (el) {
    el.addEventListener('click', sprsClosePriceModifierModal);
  });
  function sprsOpenLayoutModal() {
    if (!sprsLayoutModal) return;
    sprsCloseMoreMenu();
    sprsLayoutModal.classList.remove('hidden');
    sprsLayoutModal.setAttribute('aria-hidden', 'false');
  }
  function sprsCloseLayoutModal() {
    if (!sprsLayoutModal) return;
    sprsLayoutModal.classList.add('hidden');
    sprsLayoutModal.setAttribute('aria-hidden', 'true');
    if (sprsLayoutMenuBtn) sprsLayoutMenuBtn.setAttribute('aria-expanded', 'false');
  }
  if (sprsLayoutMenuBtn) {
    sprsLayoutMenuBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      sprsOpenLayoutModal();
    });
  }
  if (sprsLayoutModal) {
    sprsLayoutModal.addEventListener('click', function (e) { e.stopPropagation(); });
  }
  document.querySelectorAll('[data-sprs-layout-close]').forEach(function (el) {
    el.addEventListener('click', sprsCloseLayoutModal);
  });
  document.addEventListener('click', sprsCloseMoreMenu);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { sprsCloseMoreMenu(); sprsCloseLayoutModal(); sprsClosePriceModifierModal(); } });
  sprsListen('sprsCreateDocBtn', 'click', function () { sprsCloseMoreMenu(); sprsCreateDocument(); });
  sprsListen('sprsDocumentSelect', 'change', function () {
    if (sprsActiveDocId) { sprsCollectEditor(); saveSprsDocs(); }
    // HTML select values are always strings, while SPRS document IDs are numbers.
    // Keep the active ID numeric so strict document lookups continue to match.
    var selectedId = Number(this.value);
    sprsActiveDocId = this.value && Number.isInteger(selectedId) ? selectedId : null;
    sprsRememberActiveDoc();
    sprsRender();
  });
  var sprsVendorImportModal = $('sprsVendorImportModal');
  var sprsVendorImportList = $('sprsVendorImportList');
  var sprsVendorImportStoreOnly = false;

  function sprsCloseVendorImportModal() {
    if (!sprsVendorImportModal) return;
    sprsVendorImportModal.classList.add('hidden');
    sprsVendorImportModal.setAttribute('aria-hidden', 'true');
    document.documentElement.classList.remove('modal-open');
    document.body.classList.remove('modal-open');
  }

  function sprsRenderVendorImportList() {
    if (!sprsVendorImportList) return;
    var vendors = S.master && !Array.isArray(S.master) ? (S.master.vendors || {}) : {};
    var products = S.master && !Array.isArray(S.master) && Array.isArray(S.master.products) ? S.master.products : [];
    var storeBarcodes = Object.create(null);
    S.rows.forEach(function (row) {
      var barcode = String(row && row.b != null ? row.b : '').trim().toLowerCase();
      if (barcode) storeBarcodes[barcode] = true;
    });
    var barcodeCounts = Object.create(null);
    products.forEach(function (product) {
      if (!Array.isArray(product)) return;
      var vendorId = String(product[3] == null ? '' : product[3]);
      var barcode = String(product[1] == null ? '' : product[1]).trim();
      if (!vendorId || !barcode) return;
      if (!barcodeCounts[vendorId]) barcodeCounts[vendorId] = Object.create(null);
      var key = barcode.toLowerCase();
      if (!barcodeCounts[vendorId][key]) barcodeCounts[vendorId][key] = { inStore: !!storeBarcodes[key] };
    });
    var vendorIds = Object.keys(vendors).sort(function (a, b) {
      var av = vendors[a] || [], bv = vendors[b] || [];
      var ac = String(av[0] == null ? a : av[0]).trim();
      var bc = String(bv[0] == null ? b : bv[0]).trim();
      return ac.localeCompare(bc, undefined, { numeric: true, sensitivity: 'base' }) || String(a).localeCompare(String(b), undefined, { numeric: true });
    });
    var rows = vendorIds.map(function (id) {
      var items = Object.keys(barcodeCounts[id] || {}).map(function (key) { return barcodeCounts[id][key]; });
      var count = sprsVendorImportStoreOnly ? items.filter(function (item) { return item.inStore; }).length : items.length;
      return { id: id, vendor: vendors[id] || [], count: count };
    }).filter(function (entry) { return !sprsVendorImportStoreOnly || entry.count > 0; });
    var filterMarkup = '<label class="sprs-vendor-import-filter"><input type="checkbox" id="sprsVendorImportStoreOnly"' +
      (sprsVendorImportStoreOnly ? ' checked' : '') + '> <span>Store only</span></label>';
    var itemsMarkup = rows.map(function (entry) {
      var code = entry.vendor[0] == null ? String(entry.id) : String(entry.vendor[0]);
      var name = entry.vendor[1] == null ? '' : String(entry.vendor[1]);
      return '<button type="button" class="sprs-vendor-import-item" data-sprs-vendor-id="' + esc(entry.id) + '">' +
        '<span class="sprs-vendor-import-name"><span class="sprs-vendor-import-code">' + esc(code) + '</span><span>' + esc(name || ('Vendor ' + code)) + '</span></span>' +
        '<span class="sprs-vendor-import-meta">' + entry.count + ' item' + (entry.count === 1 ? '' : 's') + '</span>' +
        '</button>';
    }).join('');
    sprsVendorImportList.innerHTML = filterMarkup + (itemsMarkup || '<div class="sprs-vendor-import-empty">' +
      (vendorIds.length ? (sprsVendorImportStoreOnly ? 'No vendor items are currently in the store database.' : 'No vendor items found.') : 'No vendors found in the master data.') +
      '</div>');
  }

  function sprsOpenVendorImportModal() {
    var doc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
    if (!doc) {
      toast('Select or create an SPRS document first.', true);
      return;
    }
    if (!sprsVendorImportModal || !sprsVendorImportList) return;
    sprsVendorImportStoreOnly = false;
    sprsRenderVendorImportList();
    sprsVendorImportModal.classList.remove('hidden');
    sprsVendorImportModal.setAttribute('aria-hidden', 'false');
    document.documentElement.classList.add('modal-open');
    document.body.classList.add('modal-open');
  }

  sprsListen('sprsImportVendorBtn', 'click', function () {
    sprsCloseCsvDataModal();
    sprsCloseMoreMenu();
    sprsOpenVendorImportModal();
  });

  if (sprsVendorImportModal) {
    sprsVendorImportModal.querySelectorAll('[data-sprs-vendor-modal-close]').forEach(function (element) {
      element.addEventListener('click', sprsCloseVendorImportModal);
    });
  }

  sprsListen('sprsVendorImportList', 'change', function (event) {
    if (event.target && event.target.id === 'sprsVendorImportStoreOnly') {
      sprsVendorImportStoreOnly = !!event.target.checked;
      sprsRenderVendorImportList();
    }
  });

  sprsListen('sprsVendorImportList', 'click', function (event) {
    var button = event.target.closest('[data-sprs-vendor-id]');
    if (!button) return;
    var vendorId = button.getAttribute('data-sprs-vendor-id');
    var doc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
    if (!doc) {
      sprsCloseVendorImportModal();
      toast('Select or create an SPRS document first.', true);
      return;
    }

    // Preserve edits currently visible in the editor before adding catalog rows.
    doc = sprsCollectEditor() || doc;
    if (!Array.isArray(doc.lines)) doc.lines = [];

    var products = S.master && !Array.isArray(S.master) && Array.isArray(S.master.products) ? S.master.products : [];
    var selectedBarcodes = Object.create(null);
    products.forEach(function (product) {
      if (!Array.isArray(product) || String(product[3] == null ? '' : product[3]) !== vendorId) return;
      var barcode = String(product[1] == null ? '' : product[1]).trim();
      var key = barcode.toLowerCase();
      if (barcode && (!sprsVendorImportStoreOnly || S.rows.some(function (row) {
        return String(row && row.b != null ? row.b : '').trim().toLowerCase() === key;
      })) && !selectedBarcodes[key]) selectedBarcodes[key] = barcode;
    });

    var existing = Object.create(null);
    doc.lines.forEach(function (line) {
      var barcode = String(line && line.barcode || '').trim().toLowerCase();
      if (barcode) existing[barcode] = true;
    });

    var importedBarcodes = [];
    Object.keys(selectedBarcodes).forEach(function (key) {
      if (existing[key]) return;
      var barcode = selectedBarcodes[key];
      doc.lines.unshift({ barcode: barcode, qty: '', dates: [] });
      existing[key] = true;
      importedBarcodes.push(barcode);
    });

    if (importedBarcodes.length) {
      doc.updatedAt = new Date().toLocaleString();
      saveSprsDocs();
      importedBarcodes.forEach(sprsQueueBarcode);
      sprsRender();
    }

    sprsCloseVendorImportModal();
    toast(importedBarcodes.length + ' barcode' + (importedBarcodes.length === 1 ? '' : 's') + ' imported.');
  });

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') sprsCloseVendorImportModal();
  });

  sprsListen('sprsImportClipboardBtn', 'click', async function () {
    sprsCloseCsvDataModal();
    sprsCloseMoreMenu();
    var doc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
    if (!doc) {
      toast('Select or create an SPRS document first.', true);
      return;
    }
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
      toast('Clipboard access is unavailable. Use a secure connection and allow clipboard access.', true);
      return;
    }

    var clipboardText = '';
    try {
      clipboardText = await navigator.clipboard.readText();
    } catch (error) {
      toast('Could not read clipboard. Please allow clipboard access and try again.', true);
      return;
    }
    if (!String(clipboardText || '').trim()) {
      toast('Clipboard is empty.', true);
      return;
    }

    // Preserve any edits currently visible in the SPRS editor before importing.
    doc = sprsCollectEditor() || doc;
    if (!Array.isArray(doc.lines)) doc.lines = [];

    var imported = 0;
    var missing = [];
    var invalid = 0;
    var importedBarcodes = Object.create(null);
    String(clipboardText).replace(/^\uFEFF/, '').split(/\r?\n/).forEach(function (rawLine) {
      if (!rawLine.trim()) return;

      // Supported clipboard layouts:
      // 1) Existing spreadsheet export: SKU - description, qty, ..., price (tab-separated).
      // 2) Compact list: barcode + qty, or 7-digit SKU + qty (space/tab separated).
      var columns = rawLine.split('\t');
      var skuCode = '';
      var qtyText = '';
      var priceText = '';
      var hasPrice = false;
      var isCompactRow = false;

      if (columns.length >= 5) {
        var itemText = String(columns[0] || '').trim();
        var skuMatch = itemText.match(/^(.+?)\s*-\s*/);
        skuCode = skuMatch ? skuMatch[1].trim() : itemText;
        qtyText = String(columns[1] || '').trim().replace(/,/g, '');
        priceText = String(columns[4] || '').trim().replace(/,/g, '');
        hasPrice = true;
      } else if (columns.length === 3) {
        // New three-item layout: SKU - details<TAB>quantity<TAB>ignored.
        // Only the SKU and quantity are imported; the third item is intentionally ignored.
        var threeItemText = String(columns[0] || '').trim();
        var threeItemSkuMatch = threeItemText.match(/^(.+?)\s*-\s*/);
        skuCode = threeItemSkuMatch ? threeItemSkuMatch[1].trim() : threeItemText;
        qtyText = String(columns[1] || '').trim().replace(/,/g, '');
      } else {
        // Whitespace splitting supports spaces and tabs for both compact formats.
        var compactColumns = rawLine.trim().split(/[\t ]+/);
        if (compactColumns.length === 2) {
          skuCode = compactColumns[0].trim();
          qtyText = compactColumns[1].trim().replace(/,/g, '');
          isCompactRow = true;
        } else {
          invalid++;
          return;
        }
      }

      var qty = Number(qtyText);
      var price = hasPrice ? Number(priceText) : null;
      if (!skuCode || !Number.isFinite(qty) || qty <= 0 ||
          (hasPrice && (!Number.isFinite(price) || price < 0))) {
        invalid++;
        return;
      }

      var product = masterFind(skuCode);
      var barcode = '';
      if (isCompactRow && /^\d{7}$/.test(skuCode)) {
        // A 7-digit compact code is a SKU and must resolve through the master catalog.
        barcode = product ? String(product[1] == null ? '' : product[1]).trim() : '';
      } else if (isCompactRow) {
        // Other compact codes are barcodes; normalize to the catalog barcode when found.
        barcode = product
          ? String(product[1] == null ? '' : product[1]).trim()
          : skuCode;
      } else {
        barcode = product && String(product[1] == null ? '' : product[1]).trim();
      }
      if (!barcode) {
        missing.push(skuCode);
        return;
      }

      var newLine = { barcode: barcode, qty: String(qty), dates: [] };
      if (hasPrice) newLine.price = String(price);

      var existingLine = doc.lines.find(function (line) {
        return String(line && line.barcode || '').trim().toLowerCase() === barcode.toLowerCase();
      });
      if (existingLine) {
        // Merge duplicate imports into the existing SPRS row instead of replacing it.
        // This also accumulates repeated barcodes encountered later in the clipboard.
        var existingQty = Number(String(existingLine.qty == null ? '' : existingLine.qty).replace(/,/g, ''));
        if (!Number.isFinite(existingQty) || existingQty < 0) existingQty = 0;
        existingLine.qty = String(existingQty + qty);
        // Keep existing dates and other row metadata; update price only when supplied.
        if (hasPrice) existingLine.price = String(price);
      } else {
        doc.lines.unshift(newLine);
      }
      importedBarcodes[barcode] = true;
      imported++;
    });

    if (imported) {
      doc.updatedAt = new Date().toLocaleString();
      saveSprsDocs();
      Object.keys(importedBarcodes).forEach(sprsQueueBarcode);
      sprsRender();
    }

    var message = imported + ' item' + (imported === 1 ? '' : 's') + ' imported.';
    if (missing.length) message += ' SKU not found: ' + missing.join(', ') + '.';
    if (invalid) message += ' ' + invalid + ' invalid row' + (invalid === 1 ? '' : 's') + ' skipped.';
    toast(message, missing.length > 0 || invalid > 0);
  });

  sprsListen('sprsEditDocNameBtn', 'click', function () {
    sprsCloseMoreMenu();
    var doc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
    if (!doc) return;
    sprsCollectEditor();
    var updatedName = prompt('Edit document name:', doc.name);
    if (updatedName === null) return;
    updatedName = updatedName.trim();
    if (!updatedName) { toast('Document name cannot be empty.', true); return; }
    doc.name = updatedName.slice(0, 80);
    doc.updatedAt = new Date().toLocaleString();
    saveSprsDocs();
    sprsQueueDocumentIndex();
    sprsRender();
  });
  sprsListen('sprsEditor', 'keydown', function (e) {
    if (e.target.id === 'sprsBarcodeInput' && e.key === 'Enter') {
      e.preventDefault();
      var barcode = e.target.value.trim();
      if (!barcode) return;
      sprsCollectEditor();
      sprsOpenEntryModal(barcode);
    } else if ((e.target.id === 'sprsEntryQty' || e.target.id === 'sprsEntryPrice') && e.key === 'Enter') {
      e.preventDefault();
      sprsSaveEntryModal();
    }
  });
  sprsListen('sprsEditor', 'click', function (e) {
    if (!e.target.closest('#sprsScanBarcodeBtn')) return;
    activeBarcodeScanHandler = function (code) {
      sprsCollectEditor();
      sprsOpenEntryModal(code);
      activeBarcodeScanHandler = handleStoreBarcodeLookup;
    };
    startBarcodeScanner();
  });
  sprsListen('sprsEntryQty', 'focus', function () {
    var input = this;
    // Defer selection until the mobile browser has completed focus handling.
    setTimeout(function () {
      if (document.activeElement === input && typeof input.select === 'function') input.select();
    }, 0);
  });
  sprsListen('sprsEntrySaveBtn', 'click', sprsSaveEntryModal);
  sprsListen('sprsEntryRemoveBtn', 'click', function () {
    if (sprsEditingLineIndex === null) return;
    if (!confirm('Remove this item from the SPRS document?')) return;
    var doc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
    if (!doc || !Array.isArray(doc.lines) || !doc.lines[sprsEditingLineIndex]) return;
    var removedBarcode = doc.lines[sprsEditingLineIndex].barcode;
    doc.lines.splice(sprsEditingLineIndex, 1);
    doc.updatedAt = new Date().toLocaleString();
    saveSprsDocs();
    sprsQueueBarcode(removedBarcode);
    sprsCloseEntryModal();
    sprsRenderEditor();

  });
  sprsListen('sprsEntryModal', 'click', function (e) {
    if (e.target.hasAttribute('data-sprs-modal-close')) sprsCloseEntryModal();
  });
  sprsListen('sprsEntryDateBtn', 'click', function () {
    openCustomDatePicker('sprs');
  });
  // Tapping a non-field control or the backdrop must release the current
  // field focus so Android/iOS dismisses the soft keyboard immediately.
  document.addEventListener('pointerdown', function (e) {
    var modal = $('sprsEntryModal');
    if (!modal || modal.classList.contains('hidden')) return;
    var focused = document.activeElement;
    if (!focused || !modal.contains(focused)) return;
    var target = e.target;
    if (target && target.closest && target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (typeof focused.blur === 'function') focused.blur();
  }, true);
  document.addEventListener('keydown', function (e) {
    if ($('sprsEntryModal').classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      sprsCloseEntryModal();
    } else if (e.key === 'Enter' && (e.target.id === 'sprsEntryQty' || e.target.id === 'sprsEntryPrice')) {
      e.preventDefault();
      sprsSaveEntryModal();
    } else if (e.key === 'Enter' && e.target.id === 'sprsEntryDate') {
      e.preventDefault();
      sprsSaveEntryModal();
    }
  });
  sprsListen('sprsEditor', 'click', function (e) {
    if (e.target.closest('.sprs-item-check')) { e.stopPropagation(); return; }
    var editCard = e.target.closest('[data-sprs-edit-line]');
    if (editCard) {
      sprsCollectEditor();
      var currentDoc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
      var lineIndex = Number(editCard.getAttribute('data-sprs-edit-line'));
      var line = currentDoc && currentDoc.lines ? currentDoc.lines[lineIndex] : null;
      if (line) sprsOpenEntryModal(line.barcode, lineIndex);
    }
  });
  sprsListen('sprsEditor', 'change', function (e) {
    if (e.target.matches('.sprs-item-check')) {
      var checkedCard = e.target.closest('[data-sprs-check-key]');
      if (checkedCard) {
        var checkedKey = checkedCard.getAttribute('data-sprs-check-key');
        if (e.target.checked) sprsCheckedItems[checkedKey] = true;
        else delete sprsCheckedItems[checkedKey];
        checkedCard.classList.toggle('sprs-item-checked', e.target.checked);
      }
      var moveButton = $('sprsMoveItemsBtn');
      if (moveButton) {
        var activeDoc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId; });
        var hasSelectedItems = !!(activeDoc && (activeDoc.lines || []).some(function (line) {
          return !!sprsCheckedItems[sprsItemCheckKey(activeDoc, line)];
        }));
        moveButton.disabled = !sprsActiveDocId || !hasSelectedItems;
      }
      return;
    }
    if (e.target.matches('.sprs-quantity,.sprs-date')) {
      sprsCollectEditor();
      saveSprsDocs();
      var changedDoc = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
      (changedDoc && changedDoc.lines || []).forEach(function (line) { sprsQueueBarcode(line.barcode); });
    }
  });
  function sprsCsvCell(value) {
    var text = String(value == null ? '' : value);
    // Quote only fields that require it. This keeps the first header cell
    // readable in Google Sheets while preserving commas, quotes and newlines.
    return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }
  function sprsDownloadSelectedCsv() {
    if (!sprsActiveDocId) return;
    var doc = sprsCollectEditor() || sprsDocs.find(function (d) {
      return d.id === sprsActiveDocId && d.type === sprsType;
    });
    if (!doc) return;
    saveSprsDocs();

    var rows = [['SL', 'SKU', 'Barcode', 'Description', 'Price', 'Qty', 'Dates']];
    (Array.isArray(doc.lines) ? doc.lines : []).forEach(function (line, index) {
      var info = productInfo(line.barcode);
      var dates = Array.isArray(line.dates) ? line.dates.map(function (date) {
        return String(date).split('-').reverse().join('-');
      }).join(', ') : '';
      rows.push([
        index + 1,
        info ? info.sku : '',
        (line.barcode == null ? '' : "'" + String(line.barcode)),
        info ? info.details : '',
        line.price == null ? '' : line.price,
        line.qty == null ? '' : line.qty,
        dates
      ]);
    });

    var csv = rows.map(function (row) {
      return row.map(sprsCsvCell).join(',');
    }).join('\r\n');
    var safeName = String(doc.name || 'SPRS document').replace(/[\\\\/:*?"<>|]+/g, '_').trim();
    var filename = (safeName || 'SPRS document') + '.csv';
    downloadTextFile(filename, csv, 'text/csv;charset=utf-8;');
  }
  function sprsOpenCsvDataModal() {
    sprsCloseMoreMenu();
    $('sprsCsvDataModal').classList.remove('hidden');
    $('sprsCsvDataModal').setAttribute('aria-hidden', 'false');
  }
  function sprsCloseCsvDataModal() {
    $('sprsCsvDataModal').classList.add('hidden');
    $('sprsCsvDataModal').setAttribute('aria-hidden', 'true');
  }
  sprsListen('sprsDownloadCsvBtn', 'click', sprsOpenCsvDataModal);
  document.querySelectorAll('[data-sprs-csv-close]').forEach(function (el) {
    el.addEventListener('click', sprsCloseCsvDataModal);
  });
  sprsListen('sprsCsvDownloadAction', 'click', function () {
    sprsCloseCsvDataModal();
    sprsDownloadSelectedCsv();
  });
  sprsListen('sprsCsvImportAction', 'click', function () {
    if (!sprsActiveDocId && !sprsDocsForType().length) {
      // Import creates its own document; no active document is required.
    } else if (sprsActiveDocId) {
      sprsCollectEditor();
      saveSprsDocs();
    }
    sprsCloseCsvDataModal();
    var input = $('sprsCsvFileInput');
    input.value = '';
    input.click();
  });

  function sprsParseCsvText(text) {
    var rows = [], row = [], cell = '', quoted = false;
    text = String(text || '').replace(/^\uFEFF/, '');
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cell += ch;
      } else if (ch === '"' && cell === '') quoted = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); cell = '';
        if (row.some(function (v) { return String(v).trim() !== ''; })) rows.push(row);
        row = [];
      } else cell += ch;
    }
    row.push(cell);
    if (row.some(function (v) { return String(v).trim() !== ''; })) rows.push(row);
    return rows;
  }
  sprsListen('sprsCsvFileInput', 'change', function (e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var rows = sprsParseCsvText(reader.result);
        if (rows.length < 2) { toast('The CSV file does not contain any item rows.', true); return; }
        var headers = rows[0].map(function (h) { return String(h || '').trim().toLowerCase(); });
        var barcodeIndex = headers.findIndex(function (h) { return h === 'barcode' || h === 'bar code'; });
        var priceIndex = headers.indexOf('price');
        var qtyIndex = headers.findIndex(function (h) { return h === 'qty' || h === 'quantity'; });
        var datesIndex = headers.indexOf('dates');
        if (barcodeIndex < 0) { toast('CSV must contain a Barcode column.', true); return; }

        var importedLines = [];
        rows.slice(1).forEach(function (cells) {
          var barcode = String(cells[barcodeIndex] == null ? '' : cells[barcodeIndex]).trim().replace(/^'/, '');
          if (!barcode) return;
          var rawDates = datesIndex >= 0 ? String(cells[datesIndex] || '').trim() : '';
          var dates = rawDates ? rawDates.split(/\s*,\s*/).filter(Boolean).map(function (date) {
            var parts = date.split('-');
            return parts.length === 3 ? parts.reverse().join('-') : date;
          }) : [];
          importedLines.push({
            _sprsItemId: 'csv-' + Date.now() + '-' + importedLines.length,
            barcode: barcode,
            price: priceIndex >= 0 ? String(cells[priceIndex] || '').trim() : '',
            qty: qtyIndex >= 0 ? String(cells[qtyIndex] || '').trim() : '',
            dates: dates
          });
        });
        if (!importedLines.length) { toast('No valid barcodes were found in the CSV file.', true); return; }

        var used = {};
        sprsDocs.forEach(function (d) { used[Number(d.id)] = true; });
        var nextId = 1;
        while (used[nextId]) nextId++;
        var docName = String(file.name || 'Imported CSV').replace(/\.csv$/i, '').trim() || 'Imported CSV';
        var now = new Date().toLocaleString();
        var newDoc = { id: nextId, type: sprsType, name: docName, lines: importedLines, createdAt: now, updatedAt: now };
        sprsDocs.unshift(newDoc);
        sprsActiveDocId = newDoc.id;
        sprsRememberActiveDoc();
        saveSprsDocs();
        sprsQueueDocumentIndex();
        sprsRender();
        toast(importedLines.length + ' item(s) imported into "' + docName + '".');
      } catch (err) {
        toast('Unable to import this CSV file.', true);
      }
    };
    reader.onerror = function () { toast('Unable to read this CSV file.', true); };
    reader.readAsText(file);
  });

  function updateSprsPriceDisplayToggles() {
    var vatButton = $('sprsInputPriceWithoutVatBtn');
    var totalButton = $('sprsInputTotalPriceBtn');
    if (vatButton) {
      vatButton.classList.toggle('is-active', sprsDisplayPriceWithVat);
      vatButton.setAttribute('aria-checked', String(sprsDisplayPriceWithVat));
    }
    if (totalButton) {
      totalButton.classList.toggle('is-active', sprsDisplayTotalPricePerUnit);
      totalButton.setAttribute('aria-checked', String(sprsDisplayTotalPricePerUnit));
    }
  }
  sprsListen('sprsInputPriceWithoutVatBtn', 'click', function () {
    sprsDisplayPriceWithVat = !sprsDisplayPriceWithVat;
    updateSprsPriceDisplayToggles();
    sprsRenderEditor();
  });
  sprsListen('sprsInputTotalPriceBtn', 'click', function () {
    sprsDisplayTotalPricePerUnit = !sprsDisplayTotalPricePerUnit;
    updateSprsPriceDisplayToggles();
    sprsRenderEditor();
  });
  updateSprsPriceDisplayToggles();

  sprsListen('sprsToggleAllChecksBtn', 'click', function () {
    sprsCloseMoreMenu();
    var cards = Array.prototype.slice.call($('sprsLines').querySelectorAll('.sprs-item-card'));
    if (!cards.length) return;
    var shouldCheck = cards.some(function (card) {
      var checkbox = card.querySelector('.sprs-item-check');
      return checkbox && !checkbox.checked;
    });
    cards.forEach(function (card) {
      var checkbox = card.querySelector('.sprs-item-check');
      if (!checkbox) return;
      checkbox.checked = shouldCheck;
      var key = card.getAttribute('data-sprs-check-key');
      if (shouldCheck) sprsCheckedItems[key] = true;
      else delete sprsCheckedItems[key];
      card.classList.toggle('sprs-item-checked', shouldCheck);
    });
    var moveButton = $('sprsMoveItemsBtn');
    if (moveButton) moveButton.disabled = !shouldCheck;
  });

  sprsListen('sprsSubmitDocBtn', 'click', function () {
    sprsCloseMoreMenu();
    if (!sprsActiveDocId) return;

    var doc = sprsCollectEditor() || sprsDocs.find(function (d) {
      return d.id === sprsActiveDocId && d.type === sprsType;
    });
    if (!doc || !Array.isArray(doc.lines)) {
      toast('Unable to read this SPRS document.', true);
      return;
    }

    var selectedIndexes = [];
    doc.lines.forEach(function (line, index) {
      if (sprsCheckedItems[sprsItemCheckKey(doc, line)]) selectedIndexes.push(index);
    });
    var selectedOnly = selectedIndexes.length > 0;
    var linesToSubmit = selectedOnly
      ? selectedIndexes.map(function (index) { return doc.lines[index]; })
      : doc.lines.slice();

    if (!linesToSubmit.length) {
      toast('There are no items to submit.', true);
      return;
    }

    var isReturnSubmission = sprsType === 'vendorReturn';
    var confirmText = selectedOnly
      ? (isReturnSubmission
          ? 'Submit ' + linesToSubmit.length + ' selected return item(s)? Their quantities will be deducted from Expired quantities, oldest expiry dates first. Quantities will not go below zero. Only selected items will be removed; ' + (doc.lines.length - linesToSubmit.length) + ' unselected item(s) will remain.'
          : 'Submit ' + linesToSubmit.length + ' selected item(s) to My Store? For each selected item, valid expiry dates will be added to its barcode; existing dates will be kept and duplicate dates skipped. Items without dates or with invalid dates will be skipped. Only the selected items will be removed from this SPRS document; ' + (doc.lines.length - linesToSubmit.length) + ' unselected item(s) will remain.')
      : (isReturnSubmission
          ? 'Submit all ' + linesToSubmit.length + ' return item(s)? Their quantities will be deducted from Expired quantities, oldest expiry dates first. Quantities will not go below zero. This SPRS document will be deleted.'
          : 'Submit all ' + linesToSubmit.length + ' item(s) in this SPRS document to My Store? Valid expiry dates will be added to their barcodes; existing dates will be kept and duplicate dates skipped. Items without dates or with invalid dates will be skipped. After submission, this SPRS document will be deleted.');
    if (!confirm(confirmText)) return;

    var updates = [];
    var skippedNoDate = 0;
    var skippedInvalid = 0;
    var addedBarcodes = 0;
    var returnedQty = 0;
    var unmatchedBarcodes = 0;

    if (isReturnSubmission) {
      // Aggregate per store row so multiple lines for the same barcode are applied together.
      var returnUpdatesById = Object.create(null);
      linesToSubmit.forEach(function (line) {
        var barcode = String(line && line.barcode || '').trim();
        var qty = Number(line && line.qty);
        if (!barcode || !Number.isInteger(qty) || qty <= 0) {
          skippedInvalid++;
          return;
        }
        var storeRow = findStoreRowByBarcode(barcode);
        if (!storeRow) {
          unmatchedBarcodes++;
          return;
        }
        ensureLocalRowId(storeRow);
        var key = storeRow._localId;
        if (!returnUpdatesById[key]) {
          returnUpdatesById[key] = {
            row: storeRow,
            qtyByDate: parseExpiredQty(storeRow.expiredQty)
          };
        }
        returnUpdatesById[key].remainingToDeduct =
          (returnUpdatesById[key].remainingToDeduct || 0) + qty;
        returnedQty += qty;
      });

      Object.keys(returnUpdatesById).forEach(function (key) {
        var update = returnUpdatesById[key];
        // Sort every expiry bucket from oldest to newest, then carry any
        // remaining return quantity into the next bucket after one reaches zero.
        function expirySortValue(label) {
          var text = String(label || '').trim();
          var match = text.match(/^(\d{2})-(\d{2})-(\d{4})$/);
          if (match) {
            return new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1])).getTime();
          }
          match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
          if (match) {
            return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
          }
          var parsed = parseExpiryDates(text);
          return parsed.length ? parsed[0].date.getTime() : Number.MAX_SAFE_INTEGER;
        }
        var dateKeys = Object.keys(update.qtyByDate).sort(function (a, b) {
          return expirySortValue(a) - expirySortValue(b) || String(a).localeCompare(String(b));
        });
        var remaining = update.remainingToDeduct;
        for (var dateIndex = 0; dateIndex < dateKeys.length && remaining > 0; dateIndex++) {
          var date = dateKeys[dateIndex];
          var available = Number(update.qtyByDate[date]);
          if (!Number.isFinite(available) || available <= 0) {
            delete update.qtyByDate[date];
            continue;
          }
          var deduction = Math.min(available, remaining);
          var nextQty = available - deduction;
          remaining -= deduction;
          if (nextQty > 0) update.qtyByDate[date] = nextQty;
          else delete update.qtyByDate[date];
        }
        update.row.expiredQty = update.qtyByDate;
        updates.push({ row: update.row, barcode: String(update.row.b || '').trim(), expiredQty: update.qtyByDate });
      });

      updates.forEach(function (update) {
        var row = update.row;
        ensureLocalRowId(row);
        if (row._serverBarcode === undefined) row._serverBarcode = row.sb || null;
        syncQueue = syncQueue.filter(function (item) {
          return !(item.localId === row._localId && item.type === 'expiryState' && item.status === 'failed');
        });
        var hasActiveRowItem = syncQueue.some(function (item) {
          return item.localId === row._localId && item.status !== 'failed';
        });
        enqueueSyncItem({
          type: 'expiryState',
          localId: row._localId,
          oldBarcode: row._serverBarcode || row.sb || row.b || null,
          useCurrentServerBarcode: hasActiveRowItem,
          payload: {
            expiryDates: row.x || '',
            expiredQty: JSON.stringify(row.expiredQty)
          }
        });
      });
    } else {
      linesToSubmit.forEach(function (line) {
        var barcode = String(line && line.barcode || '').trim();
        if (!barcode) return;

        var rawDates = Array.isArray(line && line.dates) ? line.dates : [];
        var storeRow = findStoreRowByBarcode(barcode);
        var needsStoreInsert = !sprsBarcodeExistsInStoreDatabase(barcode);
        if (!rawDates.length && !needsStoreInsert) {
          skippedNoDate++;
          return;
        }

        var validDates = [];
        rawDates.forEach(function (isoDate) {
          var parts = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
          if (!parts) { skippedInvalid++; return; }
          var date = parts[3] + '-' + parts[2] + '-' + parts[1];
          if (validDates.indexOf(date) === -1) validDates.push(date);
        });
        if (!validDates.length && !needsStoreInsert) return;

        if (!storeRow) {
          storeRow = {
            b: barcode, p: '', n: '', x: '', sb: null,
            _serverBarcode: null, expiredQty: {}, editing: false
          };
          ensureLocalRowId(storeRow);
          S.rows.unshift(storeRow);
          searchRowsRef = null;
          storeViewDirty = true;
          storeHeightPrefixCache = null;
          addedBarcodes++;
          if (storeAppliedOrderIds) {
            var newKey = storeRowKey(storeRow, 0);
            storeAppliedOrderIds = [newKey].concat(storeAppliedOrderIds.filter(function (id) {
              return id !== newKey;
            }));
          }
        }

        var existingDates = String(storeRow.x || '').split(',').map(function (value) {
          return value.trim();
        }).filter(Boolean);
        var mergedDates = existingDates.slice();
        validDates.forEach(function (date) {
          if (mergedDates.indexOf(date) === -1) mergedDates.push(date);
        });
        updates.push({ row: storeRow, barcode: barcode, expiry: mergedDates.join(', ') });
      });

      updates.forEach(function (update) {
        var row = update.row;
        ensureLocalRowId(row);
        if (row._serverBarcode === undefined) row._serverBarcode = row.sb || null;
        row.x = update.expiry;
        syncQueue = syncQueue.filter(function (item) {
          return !(item.localId === row._localId && item.status === 'failed');
        });
        var hasActiveRowItem = syncQueue.some(function (item) {
          return item.localId === row._localId && item.status !== 'failed';
        });
        enqueueSyncItem({
          type: 'upsert',
          localId: row._localId,
          oldBarcode: row._serverBarcode || null,
          useCurrentServerBarcode: hasActiveRowItem,
          payload: {
            barcode: String(row.b || '').trim(),
            price: row.p || '',
            notes: row.n || '',
            expiryDates: row.x
          }
        });
      });
    }

    persist();
    if (selectedOnly) {
      var selectedSet = Object.create(null);
      selectedIndexes.forEach(function (index) { selectedSet[index] = true; });
      var removedBarcodes = linesToSubmit.map(function (line) { return line && line.barcode; }).filter(Boolean);
      doc.lines = doc.lines.filter(function (_, index) { return !selectedSet[index]; });
      removedBarcodes.forEach(sprsQueueBarcode);
      Object.keys(sprsCheckedItems).forEach(function (key) {
        if (key.indexOf(String(doc.id) + ':') === 0) delete sprsCheckedItems[key];
      });
      // Keep the SPRS document even when the selected submission removes its last item.
      doc.updatedAt = new Date().toLocaleString();
      sprsActiveDocId = doc.id;
      saveSprsDocs();
      sprsQueueDocumentIndex();
      sprsRender();
    } else {
      var submittedDocId = sprsActiveDocId;
      sprsDocs = sprsDocs.filter(function (item) { return item.id !== submittedDocId; });
      sprsActiveDocId = null;
      sprsRememberActiveDoc();
      sprsRestoreActiveDoc();
      saveSprsDocs();
      sprsQueueDocumentIndex();
      sprsRender();
    }
    updates.forEach(function (update) { sprsQueueBarcode(update.barcode, true); });
    render();
    renderExpiry();

    var summary = selectedOnly
      ? linesToSubmit.length + (isReturnSubmission ? ' selected return item(s) processed; selected items removed from the SPRS document.' : ' selected item(s) submitted; selected items removed from the SPRS document.')
      : (isReturnSubmission ? 'SPRS return document processed and deleted.' : 'SPRS document submitted and deleted.');
    summary += ' ' + updates.length + ' barcode(s) processed.';
    if (isReturnSubmission) {
      summary += ' Requested return quantity: ' + returnedQty + '.';
      if (unmatchedBarcodes) summary += ' ' + unmatchedBarcodes + ' barcode(s) not found in My Store.';
    } else if (addedBarcodes) {
      summary += ' ' + addedBarcodes + ' new barcode(s) added.';
    }
    if (skippedNoDate) summary += ' ' + skippedNoDate + ' item(s) without dates skipped.';
    if (skippedInvalid) summary += ' ' + skippedInvalid + ' invalid item/date(s) skipped.';
    toast(summary);
  });

  function sprsCloseCompareQtyModal() {
    var modal = $('sprsCompareQtyModal');
    if (modal) { modal.classList.add('hidden'); modal.setAttribute('aria-hidden', 'true'); }
  }
  function sprsOpenCompareQtyModal() {
    var current = sprsCollectEditor() || sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
    if (!current) return;
    var list = $('sprsCompareQtyDocumentList');
    list.innerHTML = '';
    var docs = sprsDocs.filter(function (d) { return d.id !== current.id; });
    if (!docs.length) { list.innerHTML = '<div class="sprs-move-empty">No other SPRS documents available.</div>'; }
    docs.sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || '')); }).forEach(function (doc) {
      var button = document.createElement('button'); button.type = 'button'; button.className = 'sprs-move-document';
      button.setAttribute('data-sprs-compare-document', String(doc.id));
      var name = document.createElement('span'); name.className = 'sprs-move-document-name'; name.textContent = doc.name || 'Untitled document';
      var meta = document.createElement('span'); meta.className = 'sprs-move-document-meta'; meta.textContent = (doc.lines || []).length + ' items · ' + sprsTypeLabel(doc.type);
      button.appendChild(name); button.appendChild(meta); list.appendChild(button);
    });
    $('sprsCompareQtyModal').classList.remove('hidden'); $('sprsCompareQtyModal').setAttribute('aria-hidden', 'false');
  }
  sprsListen('sprsCompareQtyBtn', 'click', function () {
    sprsCloseMoreMenu();
    sprsCloseLayoutModal();
    if (sprsQtyComparison && sprsQtyComparison.currentDocId === sprsActiveDocId) {
      sprsQtyComparison = null; sprsCloseCompareQtyModal(); sprsRenderEditor(); toast('Quantity comparison closed.'); return;
    }
    sprsOpenCompareQtyModal();
  });
  sprsListen('sprsCompareQtyDocumentList', 'click', function (e) {
    var button = e.target.closest('[data-sprs-compare-document]'); if (!button) return;
    var current = sprsDocs.find(function (d) { return d.id === sprsActiveDocId && d.type === sprsType; });
    var compareId = Number(button.getAttribute('data-sprs-compare-document'));
    if (!current || !sprsDocs.some(function (d) { return d.id === compareId; })) return;
    sprsQtyComparison = { currentDocId: current.id, compareDocId: compareId };
    sprsCloseCompareQtyModal(); sprsRenderEditor(); toast('Quantity comparison enabled.');
  });
  sprsListen('sprsCompareQtyModal', 'click', function (e) { if (e.target.closest('[data-sprs-compare-close]')) sprsCloseCompareQtyModal(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') sprsCloseCompareQtyModal(); });

  var sprsMoveSourceDoc = null;
  var sprsMoveDestinationDoc = null;
  var sprsMoveSelectedIndexes = [];
  var sprsTransferMode = 'move';

  function sprsCloseMoveModal() {
    var modal = $('sprsMoveModal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    sprsMoveSourceDoc = null;
    sprsMoveDestinationDoc = null;
    sprsMoveSelectedIndexes = [];
  }

  function sprsShowMoveConfirmation(destinationDoc) {
    sprsMoveDestinationDoc = destinationDoc;
    $('sprsMoveDocumentList').classList.add('hidden');
    $('sprsMoveConfirm').classList.remove('hidden');
    $('sprsMoveBackBtn').classList.remove('hidden');
    $('sprsMoveConfirmBtn').classList.remove('hidden');
    $('sprsMoveSubtitle').textContent = 'Review your move before confirming.';
    $('sprsMoveTitle').textContent = sprsTransferMode === 'copy' ? 'Confirm copy' : 'Confirm move';
    $('sprsMoveConfirmBtn').textContent = sprsTransferMode === 'copy' ? 'Confirm copy' : 'Confirm move';
    $('sprsMoveConfirmText').textContent =
      (sprsTransferMode === 'copy' ? 'Copy ' : 'Move ') + sprsMoveSelectedIndexes.length + ' selected item(s) from "' +
      sprsMoveSourceDoc.name + '" (' + sprsTypeLabel(sprsMoveSourceDoc.type) +
      ') to "' + destinationDoc.name + '" (' + sprsTypeLabel(destinationDoc.type) +
      ')? The selected items will be added to the destination' +
      (sprsTransferMode === 'copy' ? '; the source items will remain unchanged.' : ' and removed from the source. Other items will remain unchanged.');
  }

  function sprsRenderMoveDestinations() {
    var list = $('sprsMoveDocumentList');
    if (!list) return;
    list.innerHTML = '';
    sprsTypes.forEach(function (type) {
      var groupDocs = sprsDocs.filter(function (doc) {
        return doc.id !== sprsMoveSourceDoc.id && doc.type === type.id;
      });
      var group = document.createElement('section');
      group.className = 'sprs-move-group';
      var heading = document.createElement('div');
      heading.className = 'sprs-move-group-title';
      heading.textContent = type.label + ' · ' + groupDocs.length;
      group.appendChild(heading);
      if (!groupDocs.length) {
        var empty = document.createElement('div');
        empty.className = 'sprs-move-empty';
        empty.textContent = 'No other documents in this subtab';
        group.appendChild(empty);
      } else {
        groupDocs.sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || '')); });
        groupDocs.forEach(function (doc) {
          var button = document.createElement('button');
          button.type = 'button';
          button.className = 'sprs-move-document';
          button.setAttribute('data-sprs-move-destination', String(doc.id));
          var name = document.createElement('span');
          name.className = 'sprs-move-document-name';
          name.textContent = doc.name || 'Untitled document';
          var meta = document.createElement('span');
          meta.className = 'sprs-move-document-meta';
          meta.textContent = (doc.lines || []).length + ' items';
          button.appendChild(name);
          button.appendChild(meta);
          group.appendChild(button);
        });
      }
      list.appendChild(group);
    });
  }

  function sprsOpenTransferPicker(mode) {
    sprsTransferMode = mode;
    sprsCloseMoreMenu();
    if (!sprsActiveDocId) return;

    var sourceDoc = sprsCollectEditor() || sprsDocs.find(function (d) {
      return d.id === sprsActiveDocId && d.type === sprsType;
    });
    if (!sourceDoc || !Array.isArray(sourceDoc.lines)) {
      toast('Unable to read this SPRS document.', true);
      return;
    }

    var selectedIndexes = [];
    sourceDoc.lines.forEach(function (line, index) {
      if (sprsCheckedItems[sprsItemCheckKey(sourceDoc, line)]) selectedIndexes.push(index);
    });
    if (!selectedIndexes.length) {
      toast('Select the item(s) you want to ' + (mode === 'copy' ? 'copy' : 'move') + ' first.', true);
      return;
    }
    var destinations = sprsDocs.filter(function (doc) { return doc.id !== sourceDoc.id; });
    if (!destinations.length) {
      toast('Create another SPRS document before ' + (mode === 'copy' ? 'copying' : 'moving') + ' items.', true);
      return;
    }

    sprsMoveSourceDoc = sourceDoc;
    sprsMoveSelectedIndexes = selectedIndexes;
    sprsMoveDestinationDoc = null;
    $('sprsMoveTitle').textContent = mode === 'copy' ? 'Copy selected items' : 'Move selected items';
    $('sprsMoveSubtitle').textContent = selectedIndexes.length +
      ' selected item(s) · Documents from all 8 subtabs';
    $('sprsMoveDocumentList').classList.remove('hidden');
    $('sprsMoveConfirm').classList.add('hidden');
    $('sprsMoveBackBtn').classList.add('hidden');
    $('sprsMoveConfirmBtn').classList.add('hidden');
    sprsRenderMoveDestinations();
    $('sprsMoveConfirmBtn').textContent = mode === 'copy' ? 'Confirm copy' : 'Confirm move';
    $('sprsMoveModal').classList.remove('hidden');
    $('sprsMoveModal').setAttribute('aria-hidden', 'false');
  }
  function sprsOpenDataOperationModal() {
    sprsCloseMoreMenu();
    $('sprsDataOperationModal').classList.remove('hidden');
    $('sprsDataOperationModal').setAttribute('aria-hidden', 'false');
  }
  function sprsCloseDataOperationModal() {
    $('sprsDataOperationModal').classList.add('hidden');
    $('sprsDataOperationModal').setAttribute('aria-hidden', 'true');
  }
  sprsListen('sprsDataOperationBtn', 'click', sprsOpenDataOperationModal);
  document.querySelectorAll('[data-sprs-operation-close]').forEach(function (el) {
    el.addEventListener('click', sprsCloseDataOperationModal);
  });
  sprsListen('sprsOperationMoveBtn', 'click', function () {
    sprsCloseDataOperationModal();
    $('sprsMoveItemsBtn').click();
  });
  sprsListen('sprsOperationCopyBtn', 'click', function () {
    sprsCloseDataOperationModal();
    $('sprsCopyItemsBtn').click();
  });
  sprsListen('sprsOperationSaveLocalBtn', 'click', function () {
    sprsCloseDataOperationModal();
    $('sprsSaveLocalItemsBtn').click();
  });
  sprsListen('sprsOperationRemoveLocalBtn', 'click', function () {
    sprsCloseDataOperationModal();
    $('sprsRemoveLocalItemsBtn').click();
  });

  sprsListen('sprsMoveItemsBtn', 'click', function () { sprsOpenTransferPicker('move'); });
  sprsListen('sprsCopyItemsBtn', 'click', function () { sprsOpenTransferPicker('copy'); });

  sprsListen('sprsMoveDocumentList', 'click', function (e) {
    var button = e.target.closest('[data-sprs-move-destination]');
    if (!button) return;
    var id = Number(button.getAttribute('data-sprs-move-destination'));
    var destination = sprsDocs.find(function (doc) { return doc.id === id; });
    if (destination && sprsMoveSourceDoc && destination.id !== sprsMoveSourceDoc.id) {
      sprsShowMoveConfirmation(destination);
    }
  });

  sprsListen('sprsMoveBackBtn', 'click', function () {
    sprsMoveDestinationDoc = null;
    $('sprsMoveDocumentList').classList.remove('hidden');
    $('sprsMoveConfirm').classList.add('hidden');
    $('sprsMoveBackBtn').classList.add('hidden');
    $('sprsMoveConfirmBtn').classList.add('hidden');
    $('sprsMoveSubtitle').textContent = sprsMoveSelectedIndexes.length +
      ' selected item(s) · Documents from all 8 subtabs';
  });

  sprsListen('sprsMoveConfirmBtn', 'click', function () {
    var sourceDoc = sprsMoveSourceDoc;
    var destinationDoc = sprsMoveDestinationDoc;
    if (!sourceDoc || !destinationDoc || destinationDoc.id === sourceDoc.id) return;

    var selectedSet = Object.create(null);
    sprsMoveSelectedIndexes.forEach(function (index) { selectedSet[index] = true; });
    var movingLines = [];
    sourceDoc.lines.forEach(function (line, index) {
      if (selectedSet[index]) {
        if (sprsTransferMode === 'copy') {
          var copiedLine = Object.assign({}, line);
          if (Array.isArray(line.dates)) copiedLine.dates = line.dates.slice();
          movingLines.push(copiedLine);
        } else {
          movingLines.push(line);
        }
      }
    });
    if (!movingLines.length) {
      sprsCloseMoveModal();
      toast('No selected items were available to move.', true);
      return;
    }

    // Merge moved items into an existing destination item when their barcodes
    // match (case-insensitive). Quantities are added and expiry dates are
    // combined without duplicates; destination price is retained unless blank.
    var destinationLines = Array.isArray(destinationDoc.lines) ? destinationDoc.lines : [];
    var destinationByBarcode = Object.create(null);
    destinationLines.forEach(function (line) {
      var barcode = String(line && line.barcode || '').trim().toLowerCase();
      if (barcode && !destinationByBarcode[barcode]) destinationByBarcode[barcode] = line;
    });

    var mergedCount = 0;
    var addedCount = 0;
    movingLines.forEach(function (movingLine) {
      var barcode = String(movingLine && movingLine.barcode || '').trim().toLowerCase();
      var existingLine = barcode ? destinationByBarcode[barcode] : null;
      if (!existingLine) {
        destinationLines.push(movingLine);
        if (barcode) destinationByBarcode[barcode] = movingLine;
        addedCount++;
        return;
      }

      var existingQty = Number(existingLine.qty != null ? existingLine.qty : existingLine.quantity);
      var movingQty = Number(movingLine.qty != null ? movingLine.qty : movingLine.quantity);
      if (isFinite(existingQty) && isFinite(movingQty)) {
        var combinedQty = existingQty + movingQty;
        if (existingLine.qty != null || movingLine.qty != null) existingLine.qty = String(combinedQty);
        else existingLine.quantity = String(combinedQty);
      } else if (!String(existingLine.qty != null ? existingLine.qty : existingLine.quantity || '').trim()) {
        var incomingQty = movingLine.qty != null ? movingLine.qty : movingLine.quantity;
        if (incomingQty != null) existingLine.qty = incomingQty;
      }

      var combinedDates = (Array.isArray(existingLine.dates) ? existingLine.dates : [])
        .concat(Array.isArray(movingLine.dates) ? movingLine.dates : []);
      existingLine.dates = combinedDates.filter(function (date, index, all) {
        return date && all.indexOf(date) === index;
      });
      if ((existingLine.price == null || String(existingLine.price).trim() === '') &&
          movingLine.price != null) {
        existingLine.price = movingLine.price;
      }
      mergedCount++;
    });

    destinationDoc.lines = destinationLines;
    if (sprsTransferMode === 'move') {
      sourceDoc.lines = sourceDoc.lines.filter(function (_, index) { return !selectedSet[index]; });
      Object.keys(sprsCheckedItems).forEach(function (key) {
        if (key.indexOf(String(sourceDoc.id) + ':') === 0) delete sprsCheckedItems[key];
      });
    }

    var now = new Date().toLocaleString();
    if (sprsTransferMode === 'move') sourceDoc.updatedAt = now;
    destinationDoc.updatedAt = now;
    saveSprsDocs();
    sprsQueueDocumentIndex();
    // Only confirmed Store barcodes may enter the backend sync queue.
    movingLines.forEach(function (line) {
      if (line && line.barcode && sprsBarcodeExistsInStoreDatabase(line.barcode)) {
        sprsQueueBarcode(line.barcode);
      }
    });

    var destinationName = destinationDoc.name;
    if (sprsTransferMode === 'move' && !sourceDoc.lines.length) {
      // Keep empty source documents; moving their last item must not delete them.
      // Preserve the existing navigation behavior by opening the destination.
      sprsType = destinationDoc.type;
      sprsActiveDocId = destinationDoc.id;
      sprsRememberActiveDoc();
    }
    sprsCloseMoveModal();
    sprsRender();
    toast(movingLines.length + ' item(s) ' + (sprsTransferMode === 'copy' ? 'copied' : 'moved') + ' to "' + destinationName + '" (' +
      addedCount + ' added, ' + mergedCount + ' merged).');
  });

  sprsListen('sprsMoveModal', 'click', function (e) {
    if (e.target.hasAttribute('data-sprs-move-close')) sprsCloseMoveModal();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && $('sprsMoveModal') && !$('sprsMoveModal').classList.contains('hidden')) {
      sprsCloseMoveModal();
    }
  });

  sprsListen('sprsSaveLocalItemsBtn', 'click', function () {
    sprsCloseDataOperationModal();
    sprsCloseMoreMenu();
    if (!sprsActiveDocId) return;

    var doc = sprsCollectEditor() || sprsDocs.find(function (d) {
      return d.id === sprsActiveDocId && d.type === sprsType;
    });
    if (!doc || !Array.isArray(doc.lines)) return;

    var selectedLines = doc.lines.filter(function (line) {
      return !!sprsCheckedItems[sprsItemCheckKey(doc, line)];
    });
    if (!selectedLines.length) {
      toast('Mark the local item(s) you want to save first.', true);
      return;
    }

    var localLinesByBarcode = Object.create(null);
    selectedLines.forEach(function (line) {
      var barcode = String(line && line.barcode || '').trim();
      if (!barcode || sprsBarcodeExistsInStoreDatabase(barcode)) return;
      var key = barcode.toLowerCase();
      if (!localLinesByBarcode[key]) localLinesByBarcode[key] = line;
    });
    var barcodes = Object.keys(localLinesByBarcode);
    if (!barcodes.length) {
      toast('The marked items are already saved in the Store database.');
      return;
    }

    var savedCount = 0;
    barcodes.forEach(function (key) {
      var line = localLinesByBarcode[key];
      var barcode = String(line.barcode || '').trim();
      var row = findStoreRowByBarcode(barcode);

      if (!row) {
        row = {
          b: barcode,
          p: '',
          n: '',
          x: '',
          sb: null,
          _serverBarcode: null,
          expiredQty: {}
        };
        S.rows.unshift(row);
      }
      ensureLocalRowId(row);
      if (row._serverBarcode === undefined) row._serverBarcode = row.sb || null;

      // Persist the Store-level fields locally. SPRS dates are ISO yyyy-mm-dd;
      // the Store expiry editor/API uses dd-mm-yyyy.
      var dates = Array.isArray(line.dates) ? line.dates : [];
      var expiryDates = dates.map(function (date) {
        var match = String(date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
        return match ? match[3] + '-' + match[2] + '-' + match[1] : String(date || '').trim();
      }).filter(Boolean);
      row.b = barcode;
      if (expiryDates.length) {
        var existingDates = String(row.x || '').split(/\s*,\s*/).filter(Boolean);
        expiryDates.forEach(function (date) {
          if (existingDates.indexOf(date) === -1) existingDates.push(date);
        });
        row.x = existingDates.join(', ');
      }
      row.editing = false;

      // First create/upgrade the Store record. Its confirmation establishes
      // the server barcode identity used by the following SPRS metadata op.
      syncQueue = syncQueue.filter(function (item) {
        return !(item.localId === row._localId && item.status === 'failed');
      });
      var hasActiveRowItem = syncQueue.some(function (item) {
        return item.localId === row._localId && item.status !== 'failed';
      });
      enqueueSyncItem({
        type: 'upsert',
        localId: row._localId,
        oldBarcode: row._serverBarcode || null,
        useCurrentServerBarcode: hasActiveRowItem,
        payload: {
          barcode: barcode,
          price: row.p == null ? '' : row.p,
          notes: row.n == null ? '' : row.n,
          expiryDates: row.x || ''
        }
      });

      // Then persist the complete SPRS data (document association, item
      // quantity, draft price and every expiry date) through the SPRS batch API.
      // The draft price belongs to the SPRS document only; it is deliberately
      // excluded from the Store upsert payload above, but retained in SPRS sync.
      // forceAfterStoreSubmit is safe here because the Store upsert is queued
      // immediately before this operation; the batch processor preserves order.
      sprsQueueBarcode(barcode, true, false);
      savedCount++;
    });

    if (savedCount) {
      saveSprsDocs();
      searchRowsRef = null;
      persist();
      render();
      // Rebuild the SPRS cards after inserting the Store rows. This removes
      // the missing-barcode styling immediately and refreshes the visible barcode.
      sprsRender();
      toast(savedCount + ' local-only item(s) saved to Store and SPRS data queued for backend sync.');
    }
  });

  sprsListen('sprsRemoveLocalItemsBtn', 'click', function () {
    sprsCloseDataOperationModal();
    sprsCloseMoreMenu();
    if (!sprsActiveDocId) return;
    var doc = sprsCollectEditor() || sprsDocs.find(function (d) {
      return d.id === sprsActiveDocId && d.type === sprsType;
    });
    if (!doc || !Array.isArray(doc.lines)) return;

    var localLines = doc.lines.filter(function (line) {
      return !sprsBarcodeExistsInStoreDatabase(line && line.barcode);
    });
    if (!localLines.length) {
      toast('There are no local-only items in this document.');
      return;
    }
    if (!confirm('Remove all ' + localLines.length + ' local-only item(s) from this document? Items in the Store database will be kept.')) return;

    var removedBarcodes = Object.create(null);
    localLines.forEach(function (line) {
      var barcode = String(line && line.barcode || '').trim();
      if (barcode) removedBarcodes[barcode] = true;
    });
    doc.lines = doc.lines.filter(function (line) {
      return sprsBarcodeExistsInStoreDatabase(line && line.barcode);
    });
    Object.keys(sprsCheckedItems).forEach(function (key) {
      if (key.indexOf(String(doc.id) + ':') === 0) delete sprsCheckedItems[key];
    });
    Object.keys(removedBarcodes).forEach(sprsQueueBarcode);
    doc.updatedAt = new Date().toLocaleString();
    saveSprsDocs();
    sprsRender();
    toast(localLines.length + ' local-only item(s) removed.');
  });

  sprsListen('sprsDeleteDocBtn', 'click', function () {
    sprsCloseMoreMenu();
    if (!sprsActiveDocId) return;
    var doc = sprsCollectEditor() || sprsDocs.find(function (d) {
      return d.id === sprsActiveDocId && d.type === sprsType;
    });
    if (!doc) return;

    var selectedIndexes = [];
    (doc.lines || []).forEach(function (line, index) {
      if (sprsCheckedItems[sprsItemCheckKey(doc, line)]) selectedIndexes.push(index);
    });
    var selectedOnly = selectedIndexes.length > 0;

    if (selectedOnly) {
      if (!confirm('Delete ' + selectedIndexes.length + ' selected item(s) from this SPRS document? Only the selected items will be permanently removed. ' + (doc.lines.length - selectedIndexes.length) + ' unselected item(s) will remain.')) return;
      var removed = [];
      var selectedSet = Object.create(null);
      selectedIndexes.forEach(function (index) { selectedSet[index] = true; });
      doc.lines.forEach(function (line, index) {
        if (selectedSet[index] && line && line.barcode) removed.push(line.barcode);
      });
      doc.lines = doc.lines.filter(function (_, index) { return !selectedSet[index]; });
      removed.forEach(sprsQueueBarcode);
      Object.keys(sprsCheckedItems).forEach(function (key) {
        if (key.indexOf(String(doc.id) + ':') === 0) delete sprsCheckedItems[key];
      });
      // Deleting selected items must never delete the document itself.
      // Empty documents remain available until the user explicitly deletes the document.
      doc.updatedAt = new Date().toLocaleString();
      sprsActiveDocId = doc.id;
      sprsRememberActiveDoc();
      saveSprsDocs();
      sprsQueueDocumentIndex();
      sprsRender();
      toast(selectedIndexes.length + ' selected item(s) deleted.');
      return;
    }

    if (!confirm('Delete the entire SPRS document "' + doc.name + '" and all ' + (doc.lines || []).length + ' item(s)? This cannot be undone.')) return;
    var affectedBarcodes = Array.isArray(doc.lines)
      ? doc.lines.map(function (line) { return line.barcode; }) : [];
    sprsDocs = sprsDocs.filter(function (d) { return d.id !== sprsActiveDocId; });
    sprsActiveDocId = null;
    sprsRememberActiveDoc();
    sprsRestoreActiveDoc();
    saveSprsDocs();
    sprsQueueDocumentIndex();
    affectedBarcodes.forEach(sprsQueueBarcode);
    sprsRender();
    toast('SPRS document deleted.');
  });
  /* --------------------------------
     BOOT
     Load cached data first.
  -------------------------------- */

  updateUserStatus();

  S.token = load(K.token, null);

  if (!S.token) {
    show('login');
    return;
  }

  S.user = load(K.user, '');
  loadSyncQueue();

  S.master = loadMasterRaw() || emptyMaster();

  S.rows = load(K.rows, []).map(function (r) {
    ensureLocalRowId(r);
    r.editing = false;
    delete r.backup;
    delete r._bgBase;
    delete r._bgVersion;
    delete r._bgConfirmed;
    delete r._bgPending;
    r._serverBarcode = r._serverBarcode === undefined ? (r.sb || null) : r._serverBarcode;
    return r;
  });

  show('app');
  render();

  // Initialize SPRS only after both the master catalog and My Store rows are
  // loaded. This prevents SPRS startup from observing partially initialized
  // application data or interfering with the first Store/Search render.
  try {
    sprsRestoreActiveDoc();
    sprsRender();
    Promise.resolve(sprsPullFromServer()).catch(function (sprsPullError) {
      console.error('SPRS server restore failed:', sprsPullError);
    });
  } catch (sprsInitError) {
    console.error('SPRS initialization failed; continuing with Store and Search.', sprsInitError);
  }

  updateBackgroundActivity();
  drainSyncQueue();

  var savedTab = 'searchTab';

  try {
    savedTab = sessionStorage.getItem('inv_active_tab') || 'searchTab';
  } catch (e) {}

  var validTabs = [
    'searchTab',
    'priceTab',
    'expiryTab',
    'inventoryTab',
    'stockTab',
    'sprsTab',
    'cashClosingTab',
    'stickerPrintingTab'
  ];

  if (validTabs.indexOf(savedTab) === -1) {
    savedTab = 'searchTab';
  }

  switchTab(savedTab);

  call('api_check', S.token).then(function (r) {
    if (r.error === 'AUTH') {
      return forceLogout();
    }

    if (r.ok) {
      if (!syncQueue.length) pullUser();

      if (!masterProducts().length) {
        $('syncBtn').click();
      }
    }
  });


  /* --------------------------------
     CASH CLOSING - QR RECONCILIATION
  -------------------------------- */
  (function initCashClosing() {
    var modal = $('cashQrModal');
    var reader = $('cashQrReader');
    var status = $('cashQrStatus');
    var scanBtn = $('scanAtmBtn');
    var output = $('atmTotalOutput');
    var appInput = $('cashSascoApp');
    var saleInput = $('cashTotalSale');
    var atmValue = 0;
    var stream = null;
    var video = null;
    var detector = null;
    var frame = 0;
    var html5Scanner = null;
    var scanning = false;

    function closeQrScanner() {
      scanning = false;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (html5Scanner) {
        try { html5Scanner.stop().catch(function () {}); } catch (e) {}
        try { html5Scanner.clear(); } catch (e) {}
        html5Scanner = null;
      }
      if (stream) stream.getTracks().forEach(function (track) { track.stop(); });
      stream = null;
      video = null;
      detector = null;
      if (modal) {
        modal.classList.add('hidden');
        modal.setAttribute('aria-hidden', 'true');
      }
      if (reader) reader.replaceChildren();
    }

    function updateCashClosing() {
      var appValue = Number(appInput && appInput.value) || 0;
      var saleValue = Number(saleInput && saleInput.value) || 0;
      var combinedValue = atmValue + appValue;
      var cashValue = saleValue - combinedValue;
      var values = {
        cashAtmValue: atmValue,
        cashAppValue: appValue,
        cashCombinedValue: combinedValue,
        cashSaleValue: saleValue,
        cashCashValue: cashValue
      };
      Object.keys(values).forEach(function (id) {
        var el = $(id);
        if (el) el.textContent = values[id].toFixed(2);
      });
    }

    if (appInput) appInput.addEventListener('input', updateCashClosing);
    if (saleInput) saleInput.addEventListener('input', updateCashClosing);
    updateCashClosing();

    async function processQrUrl(rawValue) {
      var url;
      try { url = new URL(String(rawValue).trim()); } catch (e) {
        throw new Error('The QR code does not contain a valid webpage URL.');
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error('The QR code must contain an HTTP or HTTPS webpage URL.');
      }
      if (status) status.textContent = 'Reading receipt on server…';

      var result = await call('api_getAtmTotal', S.token, url.href);
      if (!result || !result.ok) {
        throw new Error(result && (result.message || result.error)
          ? (result.message || result.error)
          : 'Could not read the receipt.');
      }
      var total = Number(result.total);
      if (!Number.isFinite(total)) throw new Error('The server returned an invalid receipt total.');

      atmValue = total;
      updateCashClosing();
      closeQrScanner();
    }

    async function handleQr(rawValue) {
      if (!scanning) return;
      scanning = false;
      if (status) status.textContent = 'Reading receipt…';
      try {
        await processQrUrl(rawValue);
      } catch (error) {
        if (status) status.textContent = error && error.message ? error.message : 'Could not read this receipt.';
        toast(error && error.message ? error.message : 'Could not read this receipt.', true);
        scanning = true;
        if (detector && video) frame = requestAnimationFrame(scanFrame);
      }
    }

    async function scanFrame() {
      if (!scanning || !detector || !video) return;
      if (video.readyState >= 2) {
        try {
          var codes = await detector.detect(video);
          if (codes && codes.length && codes[0].rawValue) {
            await handleQr(codes[0].rawValue);
            return;
          }
        } catch (e) {}
      }
      if (scanning) frame = requestAnimationFrame(scanFrame);
    }

    async function startQrScanner() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Camera access requires HTTPS and a supported browser.');
      }
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' } }
      });
      if ('BarcodeDetector' in window) {
        try {
          var formats = await window.BarcodeDetector.getSupportedFormats();
          if (formats.indexOf('qr_code') !== -1) detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        } catch (e) {}
      }
      if (detector) {
        video = document.createElement('video');
        video.className = 'barcode-video';
        video.setAttribute('playsinline', '');
        video.muted = true;
        video.srcObject = stream;
        reader.replaceChildren(video);
        await video.play();
        scanning = true;
        if (status) status.textContent = 'Point your camera at the QR code';
        frame = requestAnimationFrame(scanFrame);
        return;
      }

      // Fallback QR scanner for browsers without native QR BarcodeDetector.
      stream.getTracks().forEach(function (track) { track.stop(); });
      stream = null;
      await new Promise(function (resolve, reject) {
        if (typeof window.Html5Qrcode === 'function') return resolve();
        var script = document.createElement('script');
        script.src = 'https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js';
        script.async = true;
        script.onload = function () {
          if (typeof window.Html5Qrcode === 'function') resolve();
          else reject(new Error('QR scanner could not be initialized.'));
        };
        script.onerror = function () { reject(new Error('Could not load the QR scanner. Check your internet connection.')); };
        document.head.appendChild(script);
      });
      html5Scanner = new window.Html5Qrcode('cashQrReader', { verbose: false });
      scanning = true;
      await html5Scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 230, height: 230 }, aspectRatio: 1 },
        function (decodedText) { handleQr(decodedText); },
        function () {}
      );
      if (status) status.textContent = 'Point your camera at the QR code';
    }

    if (scanBtn) scanBtn.addEventListener('click', async function () {
      if (!modal) return;
      modal.classList.remove('hidden');
      modal.setAttribute('aria-hidden', 'false');
      if (status) status.textContent = 'Starting camera…';
      try {
        await startQrScanner();
      } catch (error) {
        closeQrScanner();
        toast(error && error.message ? error.message : 'Unable to start QR scanner.', true);
      }
    });

    document.querySelectorAll('[data-cash-qr-close]').forEach(function (el) {
      el.addEventListener('click', closeQrScanner);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && modal && !modal.classList.contains('hidden')) closeQrScanner();
    });
  })();

})();