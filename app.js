/* POCUS Passport app. Talks to the Google Apps Script backend (doPost JSON API) of the user's own Google Sheet.
   Entries are written to IndexedDB first, then sent; anything that can't be sent waits in a queue and retries. */
(function () {
  'use strict';
  var VERSION = '1.3.0';
  var LS_CONN = 'pp.conn', LS_DATA = 'pp.data';
  var CONN = null, D = null, FILES = { l: [], a: [], k: [] }, syncing = false, deferredInstall = null;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function today() { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  function picked(n) { var x = document.querySelector('input[name="' + n + '"]:checked'); return x ? x.value : ''; }
  function msg(id, text, kind) { var m = $(id); m.textContent = text; m.className = 'msg ' + (kind || 'bad'); m.style.display = text ? 'block' : 'none'; }
  function uid() { return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6); }

  /* ---------------------------------------------------------------- backend */
  function ServerError(m) { this.message = m; this.server = true; }
  ServerError.prototype = Object.create(Error.prototype);

  function parsePortalLink(s) {
    try {
      var u = new URL(String(s || '').trim());
      var k = u.searchParams.get('k');
      if (!k || !/\/exec$/.test(u.pathname) || !/^https?:$/.test(u.protocol)) return null;
      return { url: u.origin + u.pathname, key: k };
    } catch (e) { return null; }
  }

  function api(action, data, conn) {
    conn = conn || CONN;
    // text/plain body = "simple" request, which Apps Script web apps accept from another site
    return fetch(conn.url, { method: 'POST', body: JSON.stringify({ action: action, key: conn.key, data: data || {} }), redirect: 'follow' })
      .then(function (res) { return res.text(); })
      .then(function (txt) {
        var j;
        try { j = JSON.parse(txt); } catch (e) {
          throw new ServerError('The server replied unexpectedly. Check the web app is deployed with "Who has access: Anyone".');
        }
        if (!j.ok) throw new ServerError(j.err || 'Server error');
        return j.val;
      });
  }

  /* ---------------------------------------------------------------- offline queue (IndexedDB) */
  var DB = {
    db: null,
    open: function () {
      var self = this;
      if (self.db) return Promise.resolve(self.db);
      return new Promise(function (res, rej) {
        var r = indexedDB.open('pocus-passport', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('queue', { keyPath: 'id' }); };
        r.onsuccess = function () { self.db = r.result; res(self.db); };
        r.onerror = function () { rej(r.error); };
      });
    },
    run: function (mode, fn) {
      return this.open().then(function (db) {
        return new Promise(function (res, rej) {
          var t = db.transaction('queue', mode), req = fn(t.objectStore('queue'));
          t.oncomplete = function () { res(req ? req.result : undefined); };
          t.onerror = function () { rej(t.error); };
        });
      });
    },
    put: function (item) { return this.run('readwrite', function (s) { return s.put(item); }); },
    del: function (id) { return this.run('readwrite', function (s) { return s.delete(id); }); },
    all: function () { return this.run('readonly', function (s) { return s.getAll(); }); }
  };

  function blobToB64(blob) {
    return new Promise(function (res, rej) {
      var r = new FileReader();
      r.onload = function () { res(String(r.result).split(',')[1] || ''); };
      r.onerror = function () { rej(new Error('Could not read a file')); };
      r.readAsDataURL(blob);
    });
  }

  /** Upload remaining files, then save. Progress is stored after each file so a retry never re-uploads. */
  function processItem(item, onStep) {
    var i = item.uploaded.length;
    function next() {
      if (i >= item.files.length) return Promise.resolve();
      var f = item.files[i];
      onStep && onStep('Uploading ' + (i + 1) + ' of ' + item.files.length + '...');
      return blobToB64(f.blob)
        .then(function (b64) { return api('uploadClip', { name: f.name, mime: f.type, data: b64, label: item.label, kind: item.kind === 'course' ? 'certificate' : 'clip' }); })
        .then(function (r) { item.uploaded.push(r.url); i++; return DB.put(item); })
        .then(next);
    }
    return next().then(function () {
      onStep && onStep('Saving...');
      var form = Object.assign({}, item.form, { clips: item.uploaded, clientId: item.id });
      return api(item.kind === 'scan' ? 'saveScan' : item.kind === 'course' ? 'addCourse' : 'requestAssessment', form);
    }).then(function (r) { return DB.del(item.id).then(function () { return r; }); });
  }

  function submit(kind, form, files, label, btn, msgId, onDone) {
    var item = { id: uid(), kind: kind, form: form, label: label, uploaded: [], created: Date.now(), error: '',
      files: files.map(function (f) { return { name: f.name || ('clip-' + Date.now()), type: f.type || 'video/mp4', blob: f }; }) };
    var idle = btn.textContent;
    btn.disabled = true; msg(msgId, '');
    return DB.put(item)                                           // nothing is lost from here on
      .then(function () { return processItem(item, function (t) { btn.textContent = t; }); })
      .then(function (r) { onDone(r, true); })
      .catch(function (e) {
        if (e && e.server) {                                     // the server refused it: let the user fix the form
          return DB.del(item.id).then(function () { msg(msgId, e.message, 'bad'); });
        }
        onDone(null, false);                                    // no connection: it waits in the queue
      })
      .then(function () { btn.disabled = false; btn.textContent = idle; refreshQueue(); });
  }

  function syncQueue() {
    if (syncing || !CONN) return Promise.resolve();
    syncing = true;
    return DB.all().then(function (items) {
      items.sort(function (a, b) { return a.created - b.created; });
      var chain = Promise.resolve(), stop = false;
      items.forEach(function (item) {
        chain = chain.then(function () {
          if (stop) return;
          return processItem(item).catch(function (e) {
            if (e && e.server) { item.error = e.message; return DB.put(item); }
            stop = true;                                         // still offline: try again later
          });
        });
      });
      return chain;
    }).then(function () { syncing = false; refreshQueue(); loadData(); }, function () { syncing = false; refreshQueue(); });
  }

  function refreshQueue() {
    return DB.all().then(function (items) {
      var b = $('badge');
      b.textContent = items.length + ' waiting'; b.style.display = items.length ? 'inline-block' : 'none';
      $('q-empty').classList.toggle('hide', items.length > 0);
      $('q-list').innerHTML = items.map(function (x) {
        var f = x.form;
        var what = x.kind === 'scan' ? 'Logbook: ' + f.scanType + ', ' + f.date : x.kind === 'course' ? 'Course: ' + f.name + ', ' + f.start : 'Assessment: ' + f.module + ' ' + (f.type || '') + ', ' + f.date;
        return '<div class="q"><b>' + esc(what) + '</b><div class="hint">' + x.files.length + ' file(s), saved ' + esc(new Date(x.created).toLocaleString()) + '</div>' +
          (x.error ? '<div class="e">Not accepted: ' + esc(x.error) + '</div>' : '') +
          '<div class="a"><button data-del="' + esc(x.id) + '">Delete</button></div></div>';
      }).join('');
    });
  }

  /* ---------------------------------------------------------------- data + rendering */
  function pill(s) { var k = String(s || '').split(' ')[0]; return '<span class="pill ' + esc(k) + '">' + esc(s) + '</span>'; }

  function render(d) {
    if (!d) return;
    D = d;
    $('who').textContent = (d.candidate || 'Candidate') + (d.hospital ? ' · ' + d.hospital : '');
    if (!$('l-type').options.length) {
      $('l-type').innerHTML = d.scanTypes.map(function (m) { return '<option>' + esc(m) + '</option>'; }).join('');
      $('a-hosp').value = d.hospital || '';
      ['l', 'a'].forEach(function (p) { $(p + '-sname').value = d.supName || ''; $(p + '-semail').value = d.supEmail || ''; });
      onFormChange();
    }
    $('m-counts').innerHTML = d.counts.map(function (c) {
      return '<tr><td>' + esc(c.module) + '</td><td class="n">' + c.logged + '</td><td class="n">' + c.approved + '</td><td class="n">' + c.adequate + '</td><td class="n">' + c.formative + '</td><td class="n">' + c.summative + '</td></tr>';
    }).join('');
    $('m-log').innerHTML = d.recentLog.length ? d.recentLog.map(function (x) {
      var act = x.status === 'Awaiting supervisor' ? '<br><button class="act warn" data-act="retract-log" data-row="' + x.row + '">Retract</button>'
        : (x.status === 'Not sent' || x.status === 'Retracted' || x.status === 'Returned for revision') ? '<br><button class="act" data-act="send" data-row="' + x.row + '">Send for sign-off</button>' : '';
      act += delBtn('log', x.row, x.date + '|' + x.type, x.status, x.type + ', ' + x.date);
      return '<tr><td>' + esc(x.date) + '</td><td>' + esc(x.type) + '</td><td>' + pill(x.status) + act + '</td><td>' + esc(x.rating) +
        (x.entrust ? '<br><span class="hint">' + esc(x.entrust) + '</span>' : '') +
        (/^https:\/\//.test(x.pdf || '') ? ' <a href="' + esc(x.pdf) + '" target="_blank" rel="noopener">UCAT PDF</a>' : '') + '</td></tr>';
    }).join('') : '<tr><td colspan="4"><i>No entries yet</i></td></tr>';
    $('m-assess').innerHTML = d.recentAssess.length ? d.recentAssess.map(function (x) {
      var act = x.status === 'Awaiting supervisor' && x.row ? '<br><button class="act warn" data-act="retract-assess" data-row="' + x.row + '">Retract</button>' : '';
      if (x.row) act += delBtn('assess', x.row, x.id, x.status, x.id + ' (' + x.module + ', ' + x.type + ')');
      return '<tr><td>' + esc(x.date) + '</td><td>' + esc(x.module) + (x.form === 'UCAT' ? ' (UCAT)' : '') + ', ' + esc(x.type) + '</td><td>' + pill(x.status) + act + '</td><td>' +
        esc(x.outcome) + (/^https:\/\//.test(x.pdf) ? ' <a href="' + esc(x.pdf) + '" target="_blank" rel="noopener">PDF</a>' : '') + '</td></tr>';
    }).join('') : '<tr><td colspan="4"><i>No assessments yet</i></td></tr>';
    var cs = d.courses || [];
    $('k-total').textContent = cs.length ? '(' + cs.length + ' course' + (cs.length === 1 ? '' : 's') + (d.courseHours ? ', ' + d.courseHours + ' h' : '') +
      (d.facultyHours ? ', ' + d.facultyHours + ' h as faculty' : '') + ')' : '';
    $('k-list').innerHTML = cs.length ? cs.map(function (c) {
      return '<div class="course"><b>' + esc(c.name) + '</b> <span class="pill ' + (c.role === 'Faculty' ? 'Faculty' : 'Delegate') + '">' + esc(c.role || 'Delegate') + '</span><div class="meta">' + esc([c.organiser, c.date, c.location, c.hours !== '' && c.hours != null ? c.hours + ' h' : ''].filter(Boolean).join(' · ')) + '</div>' +
        (c.modules ? '<div class="meta">Modules: ' + esc(c.modules) + '</div>' : '') +
        (c.certs || []).filter(function (u) { return /^https:\/\//.test(u); }).map(function (u, i) { return '<a href="' + esc(u) + '" target="_blank" rel="noopener">Certificate' + ((c.certs.length > 1) ? ' ' + (i + 1) : '') + '</a> '; }).join('') +
        (c.row ? delBtn('course', c.row, c.id, '', c.name).replace('<br>', ' ') : '') + '</div>';
    }).join('') : '<p class="hint">No courses yet.</p>';
    if (!$('k-mods').children.length) {
      $('k-mods').innerHTML = (d.modules || []).concat(['General POCUS', 'Other']).map(function (m) { return '<label><input type="checkbox" value="' + esc(m) + '">' + esc(m) + '</label>'; }).join('');
      $('k-mods').querySelectorAll('input').forEach(function (i) { i.addEventListener('change', function () { i.parentNode.classList.toggle('on', i.checked); }); });
    }
    $('m-asof').textContent = d._at ? 'Updated ' + new Date(d._at).toLocaleString() : '';
  }

  function loadData() {
    if (!CONN) return Promise.resolve();
    return api('portalData').then(function (d) {
      d._at = Date.now();
      try { localStorage.setItem(LS_DATA, JSON.stringify(d)); } catch (e) { /* storage full: fine */ }
      render(d);
    }).catch(function (e) {
      if (e && e.server && /Portal link not valid/.test(e.message)) { msg('l-msg', 'This device is no longer connected (the portal key changed). Reconnect under More.', 'bad'); }
    });
  }

  /* ---------------------------------------------------------------- forms */
  function onFormChange() {
    var ucat = picked('a-form') === 'UCAT';
    var mods = D ? D.modules.slice() : ['AAA', 'eFAST', 'FELS', 'Lung', 'Needle Guidance'];
    if (ucat) mods.push('Other');
    var cur = $('a-mod').value;
    $('a-mod').innerHTML = mods.map(function (m) { return '<option>' + esc(m) + '</option>'; }).join('');
    if (mods.indexOf(cur) >= 0) $('a-mod').value = cur;
    $('a-procbox').classList.toggle('hide', $('a-mod').value !== 'Needle Guidance');
  }

  function renderFiles(p) {
    var max = (D ? D.maxMb : 20) * 1048576;
    $(p + '-flist').innerHTML = FILES[p].map(function (f, i) {
      var big = f.size > max;
      return '<div><span>' + (big ? '&#9888; ' : '') + esc(f.name || 'clip') + ' (' + (f.size / 1048576).toFixed(1) + ' MB' + (big ? ', too large' : '') + ')</span><button data-rm="' + p + ':' + i + '">Remove</button></div>';
    }).join('');
  }

  function checkFiles(p) {
    var max = (D ? D.maxMb : 20) * 1048576;
    var big = FILES[p].filter(function (f) { return f.size > max; });
    if (big.length) return big[0].name + ' is larger than ' + (D ? D.maxMb : 20) + ' MB.';
    if (FILES[p].length && !$(p + '-deid').checked) return 'Confirm the files are de-identified.';
    return '';
  }

  function saveScan() {
    var f = {
      date: $('l-date').value, scanType: $('l-type').value, otherType: $('l-other').value.trim(), context: $('l-context').value.trim(),
      indicated: picked('l-ind') === 'Yes', positive: picked('l-pos'), interp: $('l-interp').value.trim(), gold: $('l-gold').value.trim(),
      learning: $('l-learn').value.trim(), mrn: $('l-mrn').value.trim(), dob: $('l-dob').value.trim(),
      supName: $('l-sname').value.trim(), supEmail: $('l-semail').value.trim(), send: $('l-send').checked
    };
    if (!f.date || !f.scanType) return msg('l-msg', 'Date and scan type are required.');
    if (!f.interp) return msg('l-msg', 'Add your interpretation.');
    if (f.send && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.supEmail || (D && D.supEmail) || '')) return msg('l-msg', 'Add the supervisor email, or untick "Send to supervisor now".');
    var bad = checkFiles('l'); if (bad) return msg('l-msg', bad);
    submit('scan', f, FILES.l.slice(), f.date + ' ' + f.scanType, $('l-go'), 'l-msg', function (r, online) {
      if (online) {
        var sentBad = r.sent && r.sent.indexOf('Not sent') === 0;
        msg('l-msg', 'Saved to logbook row ' + r.row + '.' + (r.sent ? '\n' + (sentBad ? r.sent : 'Sent for sign-off: ' + r.sent) : ''), sentBad ? 'bad' : 'ok');
        loadData();
      } else {
        msg('l-msg', 'No connection. Saved on this phone and will send automatically when you are back online.', 'info');
      }
      ['l-other', 'l-context', 'l-interp', 'l-gold', 'l-learn', 'l-mrn', 'l-dob'].forEach(function (id) { $(id).value = ''; });
      FILES.l = []; renderFiles('l'); $('l-deid').checked = false;
      document.querySelectorAll('input[name=l-ind],input[name=l-pos]').forEach(function (o) { o.checked = false; o.parentNode.classList.remove('on'); });
      window.scrollTo(0, document.body.scrollHeight);
    });
  }

  function requestAssessment() {
    var f = {
      form: picked('a-form') === 'UCAT' ? 'UCAT' : 'Module', module: $('a-mod').value, type: picked('a-type'),
      date: $('a-date').value, hospital: $('a-hosp').value.trim(), procedure: $('a-proc').value.trim(), notes: $('a-notes').value.trim(),
      supName: $('a-sname').value.trim(), supEmail: $('a-semail').value.trim()
    };
    if (!f.type) return msg('a-msg', 'Choose formative or summative.');
    if (!f.date) return msg('a-msg', 'Add the date of the assessment.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.supEmail || (D && D.supEmail) || '')) return msg('a-msg', 'Add the assessor email.');
    var bad = checkFiles('a'); if (bad) return msg('a-msg', bad);
    submit('assess', f, FILES.a.slice(), f.date + ' assessment ' + f.module, $('a-go'), 'a-msg', function (r, online) {
      msg('a-msg', online ? 'Assessment ' + r.id + ' sent to ' + r.to + '. The signed form will arrive by email.'
        : 'No connection. Saved on this phone and will send automatically when you are back online.', online ? 'ok' : 'info');
      $('a-notes').value = ''; $('a-proc').value = ''; FILES.a = []; renderFiles('a'); $('a-deid').checked = false;
      if (online) loadData();
    });
  }

  function saveCourse() {
    var f = {
      name: $('k-name').value.trim(), organiser: $('k-org').value.trim(), location: $('k-loc').value.trim(),
      start: $('k-start').value, end: $('k-end').value, hours: $('k-hours').value.trim(), notes: $('k-notes').value.trim(), role: picked('k-role'),
      modules: [].map.call(document.querySelectorAll('#k-mods input:checked'), function (i) { return i.value; })
    };
    if (!f.name) return msg('k-msg', 'Add the course name.');
    if (!f.role) return msg('k-msg', 'Choose whether you attended as a delegate or faculty.');
    if (!f.start) return msg('k-msg', 'Add the course date.');
    if (f.end && f.end < f.start) return msg('k-msg', 'The end date is before the start date.');
    if (f.hours && !/^\d+(\.\d+)?$/.test(f.hours)) return msg('k-msg', 'Hours should be a number, e.g. 8 or 7.5');
    var max = (D ? D.maxMb : 20) * 1048576;
    var big = FILES.k.filter(function (x) { return x.size > max; });
    if (big.length) return msg('k-msg', big[0].name + ' is larger than ' + (D ? D.maxMb : 20) + ' MB.');
    submit('course', f, FILES.k.slice(), 'Certificates', $('k-go'), 'k-msg', function (r, online) {
      msg('k-msg', online ? 'Saved: ' + f.name + ' (' + r.id + ').' : 'No connection. Saved on this phone and will send automatically when you are back online.', online ? 'ok' : 'info');
      ['k-name', 'k-org', 'k-loc', 'k-end', 'k-hours', 'k-notes'].forEach(function (id) { $(id).value = ''; });
      document.querySelectorAll('#k-mods input').forEach(function (i) { i.checked = false; i.parentNode.classList.remove('on'); });
      FILES.k = []; renderFiles('k');
      if (online) loadData();
    });
  }

  function delBtn(kind, row, check, status, label) {
    return '<br><button class="act del" data-act="del-' + kind + '" data-row="' + row + '" data-check="' + esc(check) + '" data-st="' + esc(status || '') + '" data-label="' + esc(label) + '">Delete</button>';
  }

  /** Retract a request awaiting sign-off, send an unsent/retracted/returned logbook entry, or delete an entry. Needs a connection. */
  function rowAction(act, row, btn) {
    if (!navigator.onLine) { alert('You are offline. Connect to the internet to do this.'); return; }
    var call, done;
    if (act.indexOf('del-') === 0) {
      var dk = act.slice(4), st = btn.getAttribute('data-st'), label = btn.getAttribute('data-label');
      var noun = dk === 'log' ? 'logbook entry' : dk === 'assess' ? 'assessment' : 'course';
      var signed = st === 'Approved' || st === 'Signed off';
      var files = dk === 'course' ? 'its certificate' : 'its clips' + (signed ? ' and signed PDF' : '');
      if (!confirm('Delete this ' + noun + '?\n\n' + label + '\n\nIt is removed from your sheet, and ' + files + ' move to Drive\'s trash (recoverable there for 30 days).' +
        (signed ? '\n\nThis one is already SIGNED OFF. Deleting it removes that sign-off from your passport.' : ''))) return;
      var dnotify = false;
      if (st === 'Awaiting supervisor') dnotify = confirm('It is still waiting for your supervisor. Email them to say it has been withdrawn?\n\nOK = email them, Cancel = delete quietly');
      call = api('deleteEntry', { kind: dk, row: row, check: btn.getAttribute('data-check'), notify: dnotify });
      done = function (r) { alert('Deleted: ' + r.deleted + '.' + (r.trashed ? ' ' + r.trashed + ' file' + (r.trashed === 1 ? '' : 's') + ' moved to Drive\'s trash.' : '') + (r.notified ? ' Your supervisor (' + r.notified + ') has been told.' : '')); };
    } else if (act === 'send') {
      if (!confirm('Send this logbook entry to your supervisor for sign-off?')) return;
      call = api('sendEntry', { row: row });
      done = function (r) { alert('Sent for sign-off: ' + r.sent); };
    } else {
      var kind = act === 'retract-assess' ? 'assess' : 'log';
      if (!confirm('Retract this ' + (kind === 'assess' ? 'assessment' : 'sign-off') + ' request? The link in your supervisor\'s email will stop working.')) return;
      var notify = confirm('Also email your supervisor to say it has been withdrawn?\n\nOK = email them, Cancel = retract quietly');
      call = api('retract', { kind: kind, row: row, notify: notify });
      done = function (r) { alert('Retracted.' + (r.notified ? ' Your supervisor (' + r.notified + ') has been told.' : '') + (kind === 'log' ? ' You can edit it in your sheet and send it again.' : '')); };
    }
    btn.disabled = true; btn.textContent = '...';
    call.then(function (r) { done(r); loadData(); })
      .catch(function (e) { alert(e && e.message ? e.message : 'Could not reach the server. Try again.'); btn.disabled = false; btn.textContent = act === 'send' ? 'Send for sign-off' : act.indexOf('del-') === 0 ? 'Delete' : 'Retract'; });
  }

  /* ---------------------------------------------------------------- connect */
  function connect(link) {
    var c = parsePortalLink(link);
    if (!c) return Promise.reject(new Error('That is not a portal link. It should look like https://script.google.com/macros/s/.../exec?k=...'));
    return api('ping', {}, c).then(function (r) {
      CONN = c; localStorage.setItem(LS_CONN, JSON.stringify(c));
      return r;
    });
  }

  function showApp() {
    $('connect').classList.add('hide'); $('appRoot').classList.remove('hide');
    $('connInfo').innerHTML = 'Backend: ' + esc(CONN.url.replace(/^https:\/\//, '').slice(0, 60)) + '...<br>Key: ' + esc(CONN.key.slice(0, 6)) + '... (stored on this device only)';
    try { render(JSON.parse(localStorage.getItem(LS_DATA))); } catch (e) { /* no cache yet */ }
    loadData(); refreshQueue(); syncQueue();
  }

  function showConnect(prefill) {
    $('appRoot').classList.add('hide'); $('connect').classList.remove('hide');
    if (prefill) $('c-link').value = prefill;
  }

  /* ---------------------------------------------------------------- wiring */
  function init() {
    $('ver').textContent = VERSION;
    $('l-date').value = today(); $('a-date').value = today();

    document.querySelectorAll('nav.tabs button').forEach(function (b) {
      b.onclick = function () {
        var tab = b.getAttribute('data-tab');
        document.querySelectorAll('nav.tabs button').forEach(function (x) { x.classList.toggle('on', x === b); });
        ['log', 'assess', 'courses', 'me', 'more'].forEach(function (t) { $('t-' + t).classList.toggle('hide', t !== tab); });
        window.scrollTo(0, 0);
        if (tab === 'me' || tab === 'courses') loadData();
        if (tab === 'more') refreshQueue();
      };
    });
    document.querySelectorAll('.seg input').forEach(function (inp) {
      inp.addEventListener('change', function () {
        document.querySelectorAll('input[name="' + inp.name + '"]').forEach(function (o) { o.parentNode.classList.toggle('on', o.checked); });
        onFormChange();
      });
    });
    $('a-mod').onchange = onFormChange;
    document.querySelectorAll('input[data-add]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var p = inp.getAttribute('data-add');
        [].forEach.call(inp.files, function (f) { FILES[p].push(f); });
        inp.value = ''; renderFiles(p);
      });
    });
    document.addEventListener('click', function (e) {
      var rm = e.target.getAttribute && e.target.getAttribute('data-rm');
      if (rm) { var parts = rm.split(':'); FILES[parts[0]].splice(+parts[1], 1); renderFiles(parts[0]); }
      var del = e.target.getAttribute && e.target.getAttribute('data-del');
      if (del && confirm('Delete this unsent entry from the phone?')) DB.del(del).then(refreshQueue);
      var act = e.target.getAttribute && e.target.getAttribute('data-act');
      if (act) rowAction(act, Number(e.target.getAttribute('data-row')), e.target);
    });
    $('l-go').onclick = saveScan;
    $('a-go').onclick = requestAssessment;
    $('k-go').onclick = saveCourse;
    $('k-start').value = today();
    $('q-sync').onclick = function () { syncQueue(); };
    $('badge').onclick = function () { document.querySelector('nav.tabs button[data-tab=more]').click(); };

    $('c-go').onclick = function () {
      var b = this; b.disabled = true; msg('c-msg', '');
      connect($('c-link').value).then(function (r) { showApp(); })
        .catch(function (e) { msg('c-msg', e && e.server ? e.message : (e && e.message && !/fetch/i.test(e.message) ? e.message : 'Could not reach the server. Check your connection and try again.')); })
        .then(function () { b.disabled = false; });
    };
    $('disconnect').onclick = function () {
      if (!confirm('Disconnect this device? Unsent entries stay on the phone.')) return;
      localStorage.removeItem(LS_CONN); localStorage.removeItem(LS_DATA); CONN = null; showConnect('');
    };

    function setNet() { $('net').classList.toggle('off', !navigator.onLine); }
    window.addEventListener('online', function () { setNet(); syncQueue(); });
    window.addEventListener('offline', setNet);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) syncQueue(); });
    setNet();

    window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferredInstall = e; $('installBtn').classList.remove('hide'); });
    $('installBtn').onclick = function () { if (deferredInstall) { deferredInstall.prompt(); deferredInstall = null; $('installBtn').classList.add('hide'); } };
    if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) $('installCard').classList.add('hide');

    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () { /* still works online */ });

    try { CONN = JSON.parse(localStorage.getItem(LS_CONN)); } catch (e) { CONN = null; }
    window.addEventListener('hashchange', route);
    route();
  }

  /** Opening the one-tap link (...#connect=<portal link>) connects this device; otherwise show app or connect screen. */
  function route() {
    var m = location.hash.match(/connect=([^&]+)/);
    var fromHash = m ? decodeURIComponent(m[1]) : '';
    if (fromHash) history.replaceState(null, '', location.pathname);   // keep the key out of the address bar
    var fromConn = parsePortalLink(fromHash);
    if (fromHash && (!CONN || !fromConn || fromConn.key !== CONN.key)) {
      showConnect(fromHash);
      $('c-go').click();
    } else if (CONN && CONN.url && CONN.key) {
      if ($('appRoot').classList.contains('hide')) showApp();
    } else {
      showConnect('');
    }
  }

  window.__pp = { syncQueue: syncQueue, DB: DB };   // for testing
  init();
})();
