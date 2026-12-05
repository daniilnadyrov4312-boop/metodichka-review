(function () {
  'use strict';

  var STORE_KEY = 'pdfRemarks.v1';
  var NAME_KEY = 'pdfRemarks.name.v1';
  var QUOTE_LIMIT = 500;
  var MSG_LIMIT = 4000;
  var SEND_TIMEOUT = 10000;
  var PDFJS_VERSION = '3.11.174';
  var WORKER_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@' + PDFJS_VERSION + '/legacy/build/pdf.worker.min.js';
  var ERROR_TEXT = 'Не ушло (возможно, Telegram недоступен без VPN). Замечание сохранено, его можно скопировать в «Мои замечания»';

  var els = {};
  var pdfDoc = null;
  var numPages = 0;
  var pageStates = [];
  var pageRatio = 1.4142;
  var currentWidth = 0;
  var records = [];
  var pending = null;
  var sending = false;
  var resendBusy = false;
  var renderQueue = [];
  var pumping = false;
  var observer = null;
  var fallbackScroll = false;
  var selectionTimer = null;
  var fabHideTimer = null;
  var toastTimer = null;
  var resizeTimer = null;
  var scrollFrame = false;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  function init() {
    cacheEls();
    if (window.CFG && window.CFG.TITLE) {
      document.title = window.CFG.TITLE;
      els.title.textContent = window.CFG.TITLE;
    }
    records = loadRecords();
    updateSentCount();
    bindEvents();

    if (!window.CFG || !window.CFG.PDF_URL) {
      showStatus('Не найден config.js с настройками.', true);
      return;
    }
    if (!window.pdfjsLib) {
      showStatus('Не загрузился PDF.js. Проверьте интернет и обновите страницу.', true);
      return;
    }

    window.pdfjsLib.GlobalWorkerOptions.workerSrc = WORKER_URL;

    setTimeout(function () {
      resendUnsent(false);
    }, 1200);

    loadPdf();
  }

  function cacheEls() {
    els.title = document.getElementById('doc-title');
    els.status = document.getElementById('status');
    els.pages = document.getElementById('pages');
    els.fab = document.getElementById('fab');
    els.modal = document.getElementById('modal');
    els.list = document.getElementById('list-overlay');
    els.form = document.getElementById('remark-form');
    els.quoteBox = document.getElementById('quote-box');
    els.fQuote = document.getElementById('f-quote');
    els.fPage = document.getElementById('f-page');
    els.fComment = document.getElementById('f-comment');
    els.fName = document.getElementById('f-name');
    els.btnSend = document.getElementById('btn-send');
    els.btnCancel = document.getElementById('btn-cancel');
    els.btnMy = document.getElementById('btn-my');
    els.btnCopy = document.getElementById('btn-copy');
    els.btnResend = document.getElementById('btn-resend');
    els.listBody = document.getElementById('list-body');
    els.sentCount = document.getElementById('sent-count');
    els.toast = document.getElementById('toast');
  }

  function bindEvents() {
    els.pages.addEventListener('click', onPagesClick);
    els.btnMy.addEventListener('click', openList);

    els.form.addEventListener('submit', onSubmit);
    els.btnCancel.addEventListener('click', closeRemark);
    document.getElementById('modal-x').addEventListener('click', closeRemark);
    document.getElementById('quote-clear').addEventListener('click', function () {
      els.fQuote.value = '';
    });

    els.modal.addEventListener('click', function (e) {
      if (e.target === els.modal) closeRemark();
    });

    document.getElementById('btn-list-close').addEventListener('click', closeList);
    document.getElementById('list-x').addEventListener('click', closeList);
    els.list.addEventListener('click', function (e) {
      if (e.target === els.list) closeList();
    });

    els.btnCopy.addEventListener('click', onCopyAll);
    els.btnResend.addEventListener('click', function () {
      resendUnsent(true);
    });

    els.fName.addEventListener('input', function () {
      saveName(els.fName.value.trim());
    });

    els.fab.addEventListener('mousedown', function (e) {
      e.preventDefault();
      clearTimeout(fabHideTimer);
    });
    els.fab.addEventListener('touchstart', function () {
      clearTimeout(fabHideTimer);
    }, { passive: true });
    els.fab.addEventListener('click', function () {
      clearTimeout(fabHideTimer);
      if (pending) openRemark(pending.page, pending.quote);
    });

    document.addEventListener('selectionchange', onSelectionChanged);
    document.addEventListener('mouseup', onSelectionChanged);
    document.addEventListener('touchend', function () {
      setTimeout(onSelectionChanged, 80);
    }, { passive: true });

    window.addEventListener('scroll', function () {
      if (els.modal.hidden && els.list.hidden) els.fab.hidden = true;
    }, { passive: true });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) {
        if (!els.list.hidden) closeList();
        else if (!els.modal.hidden) closeRemark();
      }
    });

    window.addEventListener('resize', function () {
      if (!pdfDoc) return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(relayout, 400);
    });
  }

  function showStatus(text, isError) {
    els.status.textContent = text;
    els.status.hidden = false;
    els.status.className = isError ? 'status error' : 'status';
  }

  function loadPdf() {
    var task;
    try {
      task = window.pdfjsLib.getDocument({ url: window.CFG.PDF_URL });
    } catch (e) {
      showStatus('Не удалось открыть PDF. Проверьте, что файл metodichka.pdf лежит рядом со страницей.', true);
      return;
    }

    task.promise.then(function (doc) {
      pdfDoc = doc;
      numPages = doc.numPages;
      return doc.getPage(1);
    }).then(function (firstPage) {
      var viewport = firstPage.getViewport({ scale: 1 });
      pageRatio = viewport.height / viewport.width;
      buildPages();
      els.status.hidden = true;
    }).catch(function (err) {
      if (err && err.name === 'RenderingCancelledException') return;
      if (window.console && console.error) console.error('PDF load:', err);
      showStatus('Не удалось загрузить PDF. Проверьте, что файл metodichka.pdf лежит рядом со страницей.', true);
    });
  }

  function buildPages() {
    var width = getPageWidth();
    currentWidth = width;
    pageStates = new Array(numPages + 1);
    renderQueue = [];
    els.pages.textContent = '';

    for (var n = 1; n <= numPages; n++) {
      var section = document.createElement('section');
      section.className = 'page';
      section.setAttribute('data-page', String(n));
      section.setAttribute('aria-label', 'Страница ' + n);

      var bar = document.createElement('div');
      bar.className = 'page-bar';

      var num = document.createElement('span');
      num.className = 'page-num';
      num.textContent = 'Стр. ' + n;

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'page-note';
      btn.setAttribute('data-page', String(n));
      btn.textContent = 'Замечание к странице';

      bar.appendChild(num);
      bar.appendChild(btn);

      var body = document.createElement('div');
      body.className = 'page-body';
      body.style.height = Math.round(width * pageRatio) + 'px';

      var canvas = document.createElement('canvas');
      canvas.className = 'page-canvas';
      canvas.width = 0;
      canvas.height = 0;

      var textLayer = document.createElement('div');
      textLayer.className = 'textLayer';

      body.appendChild(canvas);
      body.appendChild(textLayer);
      section.appendChild(bar);
      section.appendChild(body);
      els.pages.appendChild(section);

      pageStates[n] = {
        n: n,
        el: section,
        body: body,
        canvas: canvas,
        textLayer: textLayer,
        rendered: false,
        queued: false,
        rendering: false,
        failed: false,
        renderTask: null,
        textTask: null
      };
    }

    setupObserver();
  }

  function getPageWidth() {
    var width = els.pages.clientWidth;
    var style = window.getComputedStyle ? window.getComputedStyle(els.pages) : null;
    var padding = 0;
    if (style) {
      padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    }
    return Math.max(200, width - padding);
  }

  function setupObserver() {
    if (observer) observer.disconnect();
    fallbackScroll = false;

    if (!('IntersectionObserver' in window)) {
      fallbackScroll = true;
      renderVisiblePages();
      return;
    }

    observer = new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].isIntersecting) {
          var n = parseInt(entries[i].target.getAttribute('data-page'), 10);
          scheduleRender(n);
          observer.unobserve(entries[i].target);
        }
      }
    }, { rootMargin: '900px 0px' });

    for (var n = 1; n <= numPages; n++) {
      observer.observe(pageStates[n].el);
    }
  }

  function scheduleRender(n) {
    var st = pageStates[n];
    if (!st || st.rendered || st.queued || st.rendering || st.failed) return;
    st.queued = true;
    renderQueue.push(n);
    pumpQueue();
  }

  function pumpQueue() {
    if (pumping) return;
    var n = renderQueue.shift();
    if (!n) return;
    pumping = true;
    var st = pageStates[n];
    if (st) st.queued = false;
    renderPage(n).then(function () {
      pumping = false;
      pumpQueue();
    }, function () {
      pumping = false;
      pumpQueue();
    });
  }

  function renderPage(n) {
    var st = pageStates[n];
    if (!st || !pdfDoc) return Promise.resolve();
    if (st.rendering) return Promise.resolve();

    st.rendering = true;
    st.failed = false;
    var widthAtStart = currentWidth;
    var pageObj = null;
    var pageViewport = null;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);

    return pdfDoc.getPage(n).then(function (page) {
      pageObj = page;
      var base = page.getViewport({ scale: 1 });
      var scale = currentWidth / base.width;
      pageViewport = page.getViewport({ scale: scale });
      var renderViewport = page.getViewport({ scale: scale * dpr });

      st.body.style.height = Math.ceil(pageViewport.height) + 'px';
      st.canvas.width = Math.floor(renderViewport.width);
      st.canvas.height = Math.floor(renderViewport.height);
      st.canvas.style.width = Math.floor(pageViewport.width) + 'px';
      st.canvas.style.height = Math.floor(pageViewport.height) + 'px';
      st.textLayer.textContent = '';
      if (st.textLayer.style.setProperty) {
        st.textLayer.style.setProperty('--scale-factor', String(scale));
      }

      var ctx = st.canvas.getContext('2d', { alpha: false });
      if (!ctx) throw new Error('canvas 2d is not available');

      var task = page.render({
        canvasContext: ctx,
        viewport: pageViewport,
        transform: [dpr, 0, 0, dpr, 0, 0]
      });
      st.renderTask = task;
      return task.promise;
    }).then(function () {
      return pageObj.getTextContent();
    }).then(function (textContent) {
      var task = window.pdfjsLib.renderTextLayer({
        textContentSource: textContent,
        container: st.textLayer,
        viewport: pageViewport,
        textDivs: []
      });
      st.textTask = task;
      return task.promise;
    }).then(function () {
      if (Math.abs(currentWidth - widthAtStart) > 1) {
        st.rendered = false;
        return;
      }
      st.rendered = true;
      st.el.classList.add('is-rendered');
    }).catch(function (err) {
      var cancelled = err && (err.name === 'RenderingCancelledException' || err.name === 'AbortException');
      if (!cancelled) {
        st.failed = true;
        if (window.console && console.error) console.error('PDF page ' + n + ':', err);
      }
    }).then(function () {
      st.rendering = false;
      st.renderTask = null;
      st.textTask = null;
      if (!st.rendered && !st.failed && observer) {
        observer.observe(st.el);
      }
    });
  }

  function relayout() {
    if (!pdfDoc) return;
    var width = getPageWidth();
    if (Math.abs(width - currentWidth) < 8) return;

    currentWidth = width;
    renderQueue = [];
    if (observer) observer.disconnect();

    for (var n = 1; n <= numPages; n++) {
      var st = pageStates[n];
      if (!st) continue;
      st.body.style.height = Math.round(width * pageRatio) + 'px';
      if (st.renderTask) {
        try { st.renderTask.cancel(); } catch (e) {}
      }
      if (st.textTask) {
        try { st.textTask.cancel(); } catch (e) {}
      }
      st.rendered = false;
      st.queued = false;
      st.failed = false;
      st.canvas.width = 0;
      st.canvas.height = 0;
      st.canvas.style.width = '';
      st.canvas.style.height = '';
      st.textLayer.textContent = '';
      st.el.classList.remove('is-rendered');
    }

    setupObserver();
  }

  function renderVisiblePages() {
    var vh = window.innerHeight || document.documentElement.clientHeight;
    for (var n = 1; n <= numPages; n++) {
      var st = pageStates[n];
      if (!st || st.rendered || st.rendering || st.queued || st.failed) continue;
      var rect = st.el.getBoundingClientRect();
      if (rect.top < vh + 900 && rect.bottom > -900) scheduleRender(n);
    }
  }

  if (!('IntersectionObserver' in window)) {
    window.addEventListener('scroll', function () {
      if (!fallbackScroll || scrollFrame) return;
      scrollFrame = true;
      var run = function () {
        scrollFrame = false;
        renderVisiblePages();
      };
      if (window.requestAnimationFrame) window.requestAnimationFrame(run);
      else setTimeout(run, 100);
    }, { passive: true });
  }

  function onPagesClick(e) {
    var node = e.target;
    while (node && node !== els.pages) {
      if (node.classList && node.classList.contains('page-note')) {
        var page = parseInt(node.getAttribute('data-page'), 10);
        if (page) openRemark(page, '');
        return;
      }
      node = node.parentNode;
    }
  }

  function openRemark(page, quote) {
    if (!numPages) {
      showToast('PDF еще не загрузился, подождите немного', true);
      return;
    }
    pending = { page: page, quote: quote || '' };
    els.quoteBox.hidden = !quote;
    els.fQuote.value = quote || '';
    els.fPage.value = String(page || 1);
    els.fPage.max = String(numPages);
    els.fComment.value = '';
    els.fName.value = getSavedName();
    els.modal.hidden = false;
    els.fab.hidden = true;
    updateLock();
  }

  function closeRemark() {
    if (sending) return;
    els.modal.hidden = true;
    updateLock();
  }

  function openList() {
    renderList();
    els.list.hidden = false;
    els.fab.hidden = true;
    updateLock();
  }

  function closeList() {
    els.list.hidden = true;
    updateLock();
  }

  function updateLock() {
    var locked = !els.modal.hidden || !els.list.hidden;
    if (locked) document.body.classList.add('is-locked');
    else document.body.classList.remove('is-locked');
  }

  function onSubmit(e) {
    e.preventDefault();
    if (sending) return;

    var comment = els.fComment.value.trim();
    if (!comment) {
      els.fComment.focus();
      showToast('Напишите, что не так', true);
      return;
    }

    var page = parseInt(els.fPage.value, 10);
    if (!page || page < 1) {
      els.fPage.focus();
      showToast('Укажите номер страницы', true);
      return;
    }
    if (numPages && page > numPages) {
      els.fPage.focus();
      showToast('В PDF всего ' + numPages + ' страниц', true);
      return;
    }

    var name = els.fName.value.trim().slice(0, 100);
    var quote = els.fQuote.value.trim().slice(0, QUOTE_LIMIT);
    saveName(name);

    var rec = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      page: page,
      quote: quote,
      comment: comment,
      name: name,
      createdAt: new Date().toISOString(),
      sent: false
    };

    records.push(rec);
    saveRecords();

    sending = true;
    els.btnSend.disabled = true;
    els.btnCancel.disabled = true;
    els.btnSend.textContent = 'Отправляю...';

    sendRecord(rec).then(function (ok) {
      sending = false;
      els.btnSend.disabled = false;
      els.btnCancel.disabled = false;
      els.btnSend.textContent = 'Отправить';

      if (ok) {
        rec.sent = true;
        saveRecords();
        updateSentCount();
        closeRemark();
        showToast('Отправлено, спасибо');
      } else {
        saveRecords();
        closeRemark();
        showToast(ERROR_TEXT, true);
      }
    });
  }

  function sendRecord(rec) {
    var cfg = window.CFG || {};
    var url;
    var payload;

    if (cfg.SEND_URL) {
      url = cfg.SEND_URL;
      payload = {
        page: rec.page,
        quote: rec.quote,
        comment: rec.comment,
        name: rec.name
      };
    } else {
      url = 'https://api.telegram.org/bot' + cfg.BOT_TOKEN + '/sendMessage';
      payload = {
        chat_id: cfg.CHAT_ID,
        text: buildMessage(rec),
        parse_mode: 'HTML',
        disable_web_page_preview: true
      };
    }

    var controller = null;
    try {
      controller = new AbortController();
    } catch (e) {}

    var timer = setTimeout(function () {
      if (controller) controller.abort();
    }, SEND_TIMEOUT);

    var options = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    };
    if (controller) options.signal = controller.signal;

    try {
      return fetch(url, options).then(function (res) {
        clearTimeout(timer);
        if (cfg.SEND_URL) return res.ok;
        return res.json().then(function (data) {
          return !!(res.ok && data && data.ok === true);
        }, function () {
          return false;
        });
      }).catch(function () {
        clearTimeout(timer);
        return false;
      });
    } catch (e) {
      clearTimeout(timer);
      return Promise.resolve(false);
    }
  }

  function buildMessage(rec) {
    var when = dateText(rec.createdAt);
    var name = rec.name || 'Аноним';

    function compose(quote, comment) {
      var text = '#стр' + rec.page;
      if (quote) text += '\n<blockquote>' + escapeHtml(quote) + '</blockquote>';
      text += '\n💬 ' + escapeHtml(comment);
      text += '\n👤 ' + escapeHtml(name) + ' · ' + when;
      return text;
    }

    var quote = rec.quote || '';
    var comment = rec.comment || '';
    var message = compose(quote, comment);

    if (message.length > MSG_LIMIT && quote) {
      while (message.length > MSG_LIMIT && quote.length) {
        quote = quote.slice(0, Math.max(0, quote.length - 50));
        message = compose(quote, comment);
      }
    }

    if (message.length > MSG_LIMIT) {
      while (message.length > MSG_LIMIT && comment.length) {
        comment = comment.slice(0, Math.max(0, comment.length - 50));
        message = compose(quote, comment);
      }
    }

    return message;
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function dateText(iso) {
    var date = iso ? new Date(iso) : new Date();
    if (isNaN(date.getTime())) date = new Date();
    try {
      return date.toLocaleString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch (e) {
      return date.toLocaleString();
    }
  }

  function onSelectionChanged() {
    if (!els.modal.hidden || !els.list.hidden) return;
    var active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(checkSelection, 80);
  }

  function checkSelection() {
    if (!els.modal.hidden || !els.list.hidden) return;

    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      hideFabSoon();
      return;
    }

    var range = sel.getRangeAt(0);
    var startLayer = closestClass(range.startContainer, 'textLayer');
    var endLayer = closestClass(range.endContainer, 'textLayer');
    if (!startLayer || !endLayer) {
      hideFabSoon();
      return;
    }

    var pageEl = closestClass(startLayer, 'page');
    if (!pageEl) {
      hideFabSoon();
      return;
    }

    var quote = normalizeQuote(sel.toString());
    if (!quote) {
      hideFabSoon();
      return;
    }

    pending = {
      page: parseInt(pageEl.getAttribute('data-page'), 10),
      quote: quote
    };
    showFab(range);
  }

  function normalizeQuote(text) {
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, QUOTE_LIMIT);
  }

  function closestClass(node, className) {
    var el = node;
    while (el && el !== document) {
      if (el.nodeType === 1 && el.classList && el.classList.contains(className)) return el;
      el = el.parentNode;
    }
    return null;
  }

  function showFab(range) {
    clearTimeout(fabHideTimer);
    var mobile = isMobile();
    els.fab.hidden = false;
    els.fab.className = mobile ? 'fab is-mobile' : 'fab';

    if (mobile) {
      els.fab.style.top = '';
      els.fab.style.left = '';
      return;
    }

    var rect = range.getBoundingClientRect();
    var top = rect.top - 46;
    if (top < 8) top = Math.min(rect.bottom + 8, window.innerHeight - 52);
    var left = rect.left + rect.width / 2;
    left = Math.max(70, Math.min(left, window.innerWidth - 70));
    els.fab.style.top = Math.round(top) + 'px';
    els.fab.style.left = Math.round(left) + 'px';
  }

  function isMobile() {
    if (window.matchMedia) {
      try {
        if (window.matchMedia('(pointer: coarse)').matches) return true;
      } catch (e) {}
    }
    return window.innerWidth < 700;
  }

  function hideFabSoon() {
    clearTimeout(fabHideTimer);
    fabHideTimer = setTimeout(function () {
      if (!els.modal.hidden || !els.list.hidden) return;
      els.fab.hidden = true;
    }, 250);
  }

  function onCopyAll() {
    if (!records.length) {
      showToast('Пока нет замечаний');
      return;
    }
    copyText(buildCopyText()).then(function (ok) {
      if (ok) showToast('Скопировано');
      else showToast('Не удалось скопировать. Выделите текст в списке вручную.', true);
    });
  }

  function buildCopyText() {
    var parts = [];
    for (var i = 0; i < records.length; i++) {
      var rec = records[i];
      var lines = ['#стр' + rec.page];
      if (rec.quote) lines.push('> ' + rec.quote);
      lines.push(rec.comment);
      lines.push((rec.name || 'Аноним') + ' · ' + dateText(rec.createdAt));
      parts.push(lines.join('\n'));
    }
    return parts.join('\n\n---\n\n');
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () {
        return true;
      }, function () {
        return fallbackCopy(text);
      });
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '-9999px';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    var ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (e) {
      ok = false;
    }
    document.body.removeChild(area);
    return ok;
  }

  function renderList() {
    els.listBody.textContent = '';

    if (!records.length) {
      var empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = 'Пока нет замечаний.';
      els.listBody.appendChild(empty);
      return;
    }

    for (var i = records.length - 1; i >= 0; i--) {
      var rec = records[i];
      var item = document.createElement('div');
      item.className = 'remark';

      var meta = document.createElement('div');
      meta.className = 'remark-meta';

      var page = document.createElement('span');
      page.textContent = 'Стр. ' + rec.page;

      var badge = document.createElement('span');
      badge.className = 'badge ' + (rec.sent ? 'sent' : 'unsent');
      badge.textContent = rec.sent ? 'отправлено' : 'не отправлено';

      var date = document.createElement('span');
      date.textContent = dateText(rec.createdAt);

      meta.appendChild(page);
      meta.appendChild(badge);
      meta.appendChild(date);

      item.appendChild(meta);

      if (rec.quote) {
        var quote = document.createElement('blockquote');
        quote.textContent = rec.quote;
        item.appendChild(quote);
      }

      var comment = document.createElement('p');
      comment.textContent = rec.comment;
      item.appendChild(comment);

      var who = document.createElement('div');
      who.className = 'who';
      who.textContent = rec.name || 'Аноним';
      item.appendChild(who);

      els.listBody.appendChild(item);
    }
  }

  function resendUnsent(showResult) {
    if (resendBusy) {
      if (showResult) showToast('Отправка уже идет', true);
      return Promise.resolve(null);
    }

    var list = [];
    for (var i = 0; i < records.length; i++) {
      if (!records[i].sent) list.push(records[i]);
    }

    if (!list.length) {
      if (showResult) showToast('Неотправленных нет');
      return Promise.resolve({ ok: 0, fail: 0 });
    }

    resendBusy = true;
    if (showResult) els.btnResend.disabled = true;

    var okCount = 0;
    var failCount = 0;
    var index = 0;

    function step() {
      if (index >= list.length) return Promise.resolve();
      var rec = list[index++];
      return sendRecord(rec).then(function (ok) {
        if (ok) {
          rec.sent = true;
          okCount++;
          saveRecords();
          updateSentCount();
        } else {
          failCount++;
        }
        return step();
      });
    }

    return step().then(function () {
      resendBusy = false;
      els.btnResend.disabled = false;
      if (!els.list.hidden) renderList();

      if (showResult) {
        if (okCount && !failCount) showToast('Отправлено: ' + okCount);
        else if (okCount && failCount) showToast('Отправлено: ' + okCount + ', не ушло: ' + failCount, true);
        else if (failCount) showToast(ERROR_TEXT, true);
        else showToast('Неотправленных нет');
      }

      return { ok: okCount, fail: failCount };
    });
  }

  function updateSentCount() {
    var count = 0;
    for (var i = 0; i < records.length; i++) {
      if (records[i].sent) count++;
    }
    els.sentCount.textContent = 'Отправлено: ' + count;
  }

  function loadRecords() {
    try {
      var raw = window.localStorage.getItem(STORE_KEY);
      if (!raw) return [];
      var data = JSON.parse(raw);
      if (!data || !data.length) return [];
      var result = [];
      for (var i = 0; i < data.length; i++) {
        var rec = data[i];
        if (!rec || typeof rec !== 'object') continue;
        result.push({
          id: String(rec.id || ('r' + i)),
          page: parseInt(rec.page, 10) || 1,
          quote: typeof rec.quote === 'string' ? rec.quote.slice(0, QUOTE_LIMIT) : '',
          comment: typeof rec.comment === 'string' ? rec.comment : '',
          name: typeof rec.name === 'string' ? rec.name.slice(0, 100) : '',
          createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date().toISOString(),
          sent: rec.sent === true
        });
      }
      return result;
    } catch (e) {
      return [];
    }
  }

  function saveRecords() {
    try {
      var plain = [];
      for (var i = 0; i < records.length; i++) {
        var rec = records[i];
        plain.push({
          id: rec.id,
          page: rec.page,
          quote: rec.quote,
          comment: rec.comment,
          name: rec.name,
          createdAt: rec.createdAt,
          sent: rec.sent === true
        });
      }
      window.localStorage.setItem(STORE_KEY, JSON.stringify(plain));
    } catch (e) {
      if (window.console && console.error) console.error('localStorage:', e);
    }
  }

  function getSavedName() {
    try {
      return window.localStorage.getItem(NAME_KEY) || '';
    } catch (e) {
      return '';
    }
  }

  function saveName(name) {
    try {
      if (name) window.localStorage.setItem(NAME_KEY, name);
      else window.localStorage.removeItem(NAME_KEY);
    } catch (e) {}
  }

  function showToast(text, isError) {
    els.toast.textContent = text;
    els.toast.className = isError ? 'toast error' : 'toast';
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      els.toast.hidden = true;
    }, isError ? 6500 : 3200);
  }
})();
