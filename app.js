/* POCUS Passport app. Talks to the Google Apps Script backend (doPost JSON API) of the user's own Google Sheet.
   Entries are written to IndexedDB first, then sent; anything that can't be sent waits in a queue and retries. */
(function () {
  'use strict';
  var VERSION = '1.7.0';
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
      return api(item.kind === 'scan' ? 'saveScan' : item.kind === 'edit' ? 'updateScan' : item.kind === 'course' ? 'addCourse' : 'requestAssessment', form);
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
        var what = x.kind === 'scan' || x.kind === 'edit' ? (x.kind === 'edit' ? 'Logbook edit: ' : 'Logbook: ') + f.scanType + ', ' + f.date : x.kind === 'course' ? 'Course: ' + f.name + ', ' + f.start : 'Assessment: ' + f.module + ' ' + (f.type || '') + ', ' + f.date + (f.logRow ? ' (logbook entry)' : '');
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
    renderLogPick();
    $('m-counts').innerHTML = d.counts.map(function (c) {
      return '<tr><td>' + esc(c.module) + '</td><td class="n">' + c.logged + '</td><td class="n">' + c.approved + '</td><td class="n">' + c.adequate + '</td><td class="n">' + c.formative + '</td><td class="n">' + c.summative + '</td></tr>';
    }).join('');
    $('m-log').innerHTML = d.recentLog.length ? d.recentLog.map(function (x) {
      var act = x.status === 'Awaiting supervisor' ? '<br><button class="act warn" data-act="retract-log" data-row="' + x.row + '">Retract</button>'
        : (x.status === 'Not sent' || x.status === 'Retracted' || x.status === 'Returned for revision') ? '<br><button class="act" data-act="send" data-row="' + x.row + '">Send for sign-off</button><br><button class="act" data-act="edit-log" data-row="' + x.row + '">Edit</button>' : '';
      var pk = (d.logPick || []).filter(function (p) { return p.row === x.row; })[0];
      if (pk) act += '<br><button class="act" data-act="assess-log" data-row="' + x.row + '">Send for assessment</button>';
      act += delBtn('log', x.row, x.date + '|' + x.type, x.status, x.type + ', ' + x.date);
      return '<tr><td>' + esc(x.date) + '</td><td>' + esc(x.type) + '</td><td>' + pill(x.status) + act + '</td><td>' + esc(x.rating) +
        (x.entrust ? '<br><span class="hint">' + esc(x.entrust) + '</span>' : '') +
        (/^https:\/\//.test(x.pdf || '') ? ' <a href="' + esc(x.pdf) + '" target="_blank" rel="noopener">UCAT PDF</a>' : '') + '</td></tr>';
    }).join('') : '<tr><td colspan="4"><i>No entries yet</i></td></tr>';
    $('m-assess').innerHTML = d.recentAssess.length ? d.recentAssess.map(function (x) {
      var act = x.status === 'Awaiting supervisor' && x.row ? '<br><button class="act warn" data-act="retract-assess" data-row="' + x.row + '">Retract</button>' : '';
      if (x.row && x.log) act += '<br><button class="act" data-act="view-assess" data-row="' + x.row + '" data-id="' + esc(x.id) + '">View entry</button>';
      if (x.row) act += delBtn('assess', x.row, x.id, x.status, x.id + ' (' + x.module + ', ' + x.type + ')');
      return '<tr><td>' + esc(x.date) + '</td><td>' + esc(x.module) + (x.form === 'UCAT' ? ' (UCAT)' : '') + ', ' + esc(x.type) + (x.log ? '<br><span class="hint">Logbook: ' + esc(x.log) + '</span>' : '') + '</td><td>' + pill(x.status) + act + '</td><td>' +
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

  /* --- assess an existing logbook entry --- */
  function pickKey(p) { return p.row + '#' + p.check; }
  function pickedLog() {
    var v = $('a-log').value;
    return ((D && D.logPick) || []).filter(function (p) { return pickKey(p) === v; })[0] || null;
  }
  function renderLogPick() {
    var list = D.logPick || [], cur = $('a-log').value;
    $('a-logbox').classList.toggle('hide', !D.logPick);            // hidden until the Google script is updated too
    $('a-log').innerHTML = '<option value="">None (new assessment)</option>' + list.map(function (p) {
      var t = p.interp.replace(/\s+/g, ' ');
      return '<option value="' + esc(pickKey(p)) + '">' + esc(p.date + ' · ' + p.type + (p.other ? ' (' + p.other + ')' : '') + (t ? ' · ' + t.slice(0, 45) + (t.length > 45 ? '…' : '') : '')) + '</option>';
    }).join('');
    $('a-log').value = cur;
    if ($('a-log').selectedIndex < 0) $('a-log').value = '';
    showPickedLog();
  }
  function showPickedLog() {
    var p = pickedLog(), box = $('a-loginfo');
    box.classList.toggle('hide', !p); ['a-logview', 'a-logedit'].forEach(function (id) { $(id).classList.toggle('hide', !p); });
    box.innerHTML = p ? '<b>' + esc(p.type + (p.other ? ' (' + p.other + ')' : '') + ', ' + p.date) + '</b><br>' + esc(p.interp) + (p.interp.length >= 160 ? '…' : '') +
      '<br>' + (p.clips ? p.clips + ' clip' + (p.clips === 1 ? '' : 's') + ' from this entry will be sent too. No need to upload again.' : 'This entry has no clips. You can add some below.') : '';
  }
  function onPickLog() {
    var p = pickedLog();
    if (p) {
      var ucat = D.modules.indexOf(p.type) < 0;                  // "Other" scans only have the generic UCAT form
      if (ucat && picked('a-form') !== 'UCAT') document.querySelector('input[name="a-form"][value="UCAT"]').click();
      $('a-mod').value = ucat ? 'Other' : p.type;
      onFormChange();
      if (p.type === 'Needle Guidance' && p.other && !$('a-proc').value) $('a-proc').value = p.other;
    }
    showPickedLog();
  }
  /* --- edit a logbook entry: the Log form, filled in --- */
  var EDIT = null;
  function setPick(name, val) {
    document.querySelectorAll('input[name="' + name + '"]').forEach(function (o) { o.checked = o.value === val; o.parentNode.classList.toggle('on', o.checked); });
  }
  function editUi() {
    $('l-title').textContent = EDIT ? 'Edit entry' : 'Log a scan';
    $('l-go').textContent = EDIT ? 'Save changes' : 'Save to logbook';
    $('l-editbar').classList.toggle('hide', !EDIT); $('l-ids').classList.toggle('hide', !!EDIT);
    $('l-editinfo').textContent = EDIT ? 'Editing: ' + EDIT.label + '. This changes the entry in your logbook.' : '';
    $('l-old').innerHTML = EDIT ? EDIT.clips.map(function (u, i) {
      return '<div><a href="' + esc(/^https:\/\//.test(u) ? u : '#') + '" target="_blank" rel="noopener">Clip ' + (i + 1) + ' (already in this entry)</a><button type="button" data-oldrm="' + i + '">Remove</button></div>';
    }).join('') : '';
  }
  function clearLog() {
    ['l-other', 'l-context', 'l-interp', 'l-gold', 'l-learn', 'l-mrn', 'l-dob'].forEach(function (id) { $(id).value = ''; });
    FILES.l = []; renderFiles('l'); $('l-deid').checked = false; setPick('l-ind', ''); setPick('l-pos', '');
  }
  function endEdit() {
    EDIT = null; clearLog(); $('l-date').value = today(); $('l-send').checked = true;
    $('l-sname').value = (D && D.supName) || ''; $('l-semail').value = (D && D.supEmail) || '';
    editUi();
  }
  function startEdit(row, from, btn) {
    var p = ((D && D.logPick) || []).filter(function (x) { return x.row === row; })[0];
    if (!p) return;
    if (p.status === 'Approved') return alert('This entry is already signed off, so it cannot be edited.');
    if (p.status === 'Awaiting supervisor') return alert('This entry is with your supervisor. Retract it first (Passport tab), then edit it.');
    if (!navigator.onLine) return alert('You are offline. Connect to the internet to do this.');
    if (($('l-interp').value.trim() || $('l-context').value.trim() || FILES.l.length) && !confirm('The Log page has unsaved text or clips. Replace them with this entry?')) return;
    btn.disabled = true;
    api('viewEntry', { row: p.row, check: p.check }).then(function (r) {
      var e = r.edit;
      clearLog();
      EDIT = { row: p.row, check: p.check, clips: r.clips.slice(), from: from, label: r.entry.scanType + ', ' + r.entry.date };
      $('l-date').value = e.date; $('l-type').value = e.scanType; $('l-other').value = e.otherType; $('l-context').value = e.context;
      $('l-interp').value = e.interp; $('l-gold').value = e.gold; $('l-learn').value = e.learning;
      setPick('l-ind', r.entry.indicated); setPick('l-pos', r.entry.positive);
      $('l-sname').value = e.supName || D.supName || ''; $('l-semail').value = e.supEmail || D.supEmail || '';
      $('l-send').checked = false; msg('l-msg', ''); editUi();
      document.querySelector('nav.tabs button[data-tab=log]').click();
    }).catch(function (e) { alert(e && e.server ? e.message : 'Could not load the entry. Check your connection and try again.'); })
      .then(function () { btn.disabled = false; });
  }

  /** Show the whole entry (as the assessor sees it): the selected logbook entry, or the copy sent with an assessment. */
  function viewEntry(d) {
    $('ov-b').innerHTML = '<p class="hint">Loading...</p>'; $('ov').classList.remove('hide'); $('ov-x').focus();
    var mine = viewEntry.n = (viewEntry.n || 0) + 1;
    api('viewEntry', d).then(function (r) {
      if (mine !== viewEntry.n) return;
      var e = r.entry;
      $('ov-b').innerHTML = '<dl>' + [['Scan', e.scanType + ', ' + e.date], ['Clinical context', e.context], ['Indicated?', e.indicated], ['Positive / successful?', e.positive],
        ['My interpretation', e.interp], ['Result of gold standard', e.gold], ['Learning points', e.learning]].map(function (x) {
        return '<dt>' + x[0] + '</dt><dd>' + (x[1] ? esc(x[1]) : '<span class="hint">Not filled in</span>') + '</dd>';
      }).join('') + '<dt>Clips and images</dt><dd>' + (r.clips.filter(function (u) { return /^https:\/\//.test(u); }).map(function (u, i) {
        return '<a href="' + esc(u) + '" target="_blank" rel="noopener">Clip ' + (i + 1) + '</a>';
      }).join('  ') || '<span class="hint">None</span>') + '</dd></dl>';
    }).catch(function (e) {
      if (mine === viewEntry.n) $('ov-b').innerHTML = '<p>' + esc(e && e.server ? e.message : 'Could not load the entry. Check your connection and try again.') + '</p>';
    });
  }
  function assessLog(row) {
    var p = ((D && D.logPick) || []).filter(function (x) { return x.row === row; })[0];
    if (!p) return;
    document.querySelector('nav.tabs button[data-tab=assess]').click();
    $('a-log').value = pickKey(p); msg('a-msg', ''); onPickLog();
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
    var ed = EDIT;
    if (ed) { delete f.mrn; delete f.dob; f.row = ed.row; f.check = ed.check; f.keep = ed.clips.slice(); }
    submit(ed ? 'edit' : 'scan', f, FILES.l.slice(), f.date + ' ' + f.scanType, $('l-go'), 'l-msg', function (r, online) {
      if (ed) {
        var bad2 = online && r.sent && r.sent.indexOf('Not sent') === 0;
        var t = online ? 'Changes saved.' + (r.sent ? '\n' + (bad2 ? r.sent : 'Sent for sign-off: ' + r.sent) : '') : 'No connection. Your changes are saved on this phone and will send automatically when you are back online.';
        endEdit(); msg('l-msg', t, bad2 ? 'bad' : online ? 'ok' : 'info');
        if (online) loadData().then(function () { if (ed.from === 'assess' && !bad2) { assessLog(ed.row); msg('a-msg', t, 'ok'); } });
        return;
      }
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
    }).then(editUi);
  }

  function requestAssessment() {
    var f = {
      form: picked('a-form') === 'UCAT' ? 'UCAT' : 'Module', module: $('a-mod').value, type: picked('a-type'),
      date: $('a-date').value, hospital: $('a-hosp').value.trim(), procedure: $('a-proc').value.trim(), notes: $('a-notes').value.trim(),
      supName: $('a-sname').value.trim(), supEmail: $('a-semail').value.trim()
    };
    var pl = pickedLog();
    if (pl) {
      f.logRow = pl.row; f.logCheck = pl.check;
      if (f.module !== (D.modules.indexOf(pl.type) < 0 ? 'Other' : pl.type)) return msg('a-msg', 'The module does not match the logbook entry (' + pl.type + '). Change one of them.');
    }
    if (!f.type) return msg('a-msg', 'Choose formative or summative.');
    if (!f.date) return msg('a-msg', 'Add the date of the assessment.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.supEmail || (D && D.supEmail) || '')) return msg('a-msg', 'Add the assessor email.');
    var bad = checkFiles('a'); if (bad) return msg('a-msg', bad);
    submit('assess', f, FILES.a.slice(), f.date + ' assessment ' + f.module, $('a-go'), 'a-msg', function (r, online) {
      msg('a-msg', online ? 'Assessment ' + r.id + ' sent to ' + r.to + '. The signed form will arrive by email.'
        : 'No connection. Saved on this phone and will send automatically when you are back online.', online ? 'ok' : 'info');
      $('a-notes').value = ''; $('a-proc').value = ''; FILES.a = []; renderFiles('a'); $('a-deid').checked = false;
      $('a-log').value = ''; showPickedLog();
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
    if (act === 'assess-log') return assessLog(row);
    if (act === 'view-log') { var vp = pickedLog(); return vp && viewEntry({ row: vp.row, check: vp.check }); }
    if (act === 'edit-picked') { var ep = pickedLog(); return ep && startEdit(ep.row, 'assess', btn); }
    if (act === 'edit-log') return startEdit(row, 'me', btn);
    if (act === 'view-assess') return viewEntry({ assessRow: row, id: btn.getAttribute('data-id') });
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

  /* ---------------------------------------------------------------- export (Excel / PDF) */
  var LIBS = {
    xlsx: { src: 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js', name: 'XLSX' },
    pdf: { src: 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js', name: 'PDFLib' }
  };
  function loadLib(k) {
    var L = LIBS[k];
    if (window[L.name]) return Promise.resolve(window[L.name]);
    if (L.p) return L.p;
    L.p = new Promise(function (ok, fail) {
      var s = document.createElement('script'); s.src = L.src; s.async = true;
      s.onload = function () { window[L.name] ? ok(window[L.name]) : fail(new Error('Could not load the export tool.')); };
      s.onerror = function () { L.p = null; fail(new Error('Could not load the export tool. Check your connection and try again.')); };
      document.head.appendChild(s);
    });
    return L.p;
  }
  function b64bytes(b64) { var s = atob(b64), a = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }
  function fileName(d, ext) {
    var who = String(d.candidate || 'Candidate').replace(/[^A-Za-z0-9 ._-]+/g, '').trim() || 'Candidate';
    return 'POCUS Passport - ' + who + ' - ' + new Date().toISOString().slice(0, 10) + '.' + ext;
  }

  function buildXlsx(d) {
    var X = window.XLSX, wb = X.utils.book_new();
    function sheet(rows, widths, linkCols) {
      var ws = X.utils.aoa_to_sheet(rows);
      ws['!cols'] = widths.map(function (w) { return { wch: w }; });
      (linkCols || []).forEach(function (c) {
        for (var r = 1; r < rows.length; r++) {
          var v = rows[r][c]; if (!/^https:\/\//.test(v || '')) continue;
          var ref = X.utils.encode_cell({ r: r, c: c }); ws[ref].l = { Target: String(v).split('\n')[0] };
        }
      });
      return ws;
    }
    var sum = [['POCUS Passport'], [d.candidate], [d.hospital], ['Generated', d.generated], [],
      ['Module', 'Logged', 'Signed off', 'Adequate', 'Formative (signed)', 'Summative passed']]
      .concat(d.counts.map(function (c) { return [c.module, c.logged, c.approved, c.adequate, c.formative, c.summative]; }))
      .concat([[], ['Scans logged', d.log.length], ['Signed assessments', d.assess.filter(function (a) { return a.status === 'Signed off'; }).length],
        ['Courses', d.courses.length], ['Course hours', d.courseHours || 0], ['Hours as faculty', d.facultyHours || 0], [],
        ['Patient identifiers (MRN, date of birth) are not included in this export.']]);
    X.utils.book_append_sheet(wb, sheet(sum, [26, 10, 11, 10, 18, 17]), 'Summary');
    var lh = ['Date', 'Scan type', 'Other scan type', 'Clinical context', 'Indicated', 'Positive / successful', 'My interpretation', 'Gold standard result',
      'Learning points', 'Qualitative assessment', 'Supervisor comments', 'Supervisor', 'Initials', 'Status', 'Sent', 'Reviewed', 'Signed by (verified email)',
      'UCAT entrustment', 'UCAT domain ratings', 'Signed UCAT form', 'Clips'];
    X.utils.book_append_sheet(wb, sheet([lh].concat(d.log.map(function (e) {
      return [e.date, e.scan, e.other, e.context, e.indicated, e.positive, e.interp, e.gold, e.learning, e.rating, e.comments, e.supervisor, e.initials,
        e.status, e.sentOn, e.reviewedOn, e.signedBy, e.entrust, e.ucat, e.pdf, e.clips.join('\n')];
    })), [12, 14, 14, 26, 9, 10, 34, 22, 26, 22, 30, 22, 8, 16, 17, 17, 30, 26, 40, 30, 30], [19, 20]), 'Logbook');
    var ah = ['ID', 'Date', 'Module', 'Form', 'Type', 'Hospital', 'Procedure', 'Assessor', 'Qualifications', 'Status', 'Outcome', 'Entrustment',
      'Domain ratings', 'Assessor comments', 'Reviewed', 'Signed by (verified email)', 'Signed form', 'Clips', 'Logbook entry'];
    X.utils.book_append_sheet(wb, sheet([ah].concat(d.assess.map(function (a) {
      return [a.id, a.date, a.module, a.form, a.type, a.hospital, a.procedure, a.supervisor, a.qual, a.status, a.outcome, a.entrust, a.summary, a.comments,
        a.reviewedOn, a.signedBy, a.pdf, a.clips.join('\n'), a.logEntry || ''];
    })), [14, 12, 14, 10, 11, 18, 20, 22, 16, 12, 22, 26, 40, 30, 17, 30, 30, 30, 26], [16, 17]), 'Assessments');
    var ch = ['Date', 'Course / workshop', 'Role', 'Organiser', 'Location', 'Hours', 'Modules', 'Certificate'];
    X.utils.book_append_sheet(wb, sheet([ch].concat(d.courses.map(function (c) {
      return [c.date, c.name, c.role, c.organiser, c.location, c.hours, c.modules, (c.certs || []).join('\n')];
    })), [26, 34, 10, 24, 18, 7, 26, 40], [7]), 'Courses');
    var out = X.write(wb, { bookType: 'xlsx', type: 'array' });
    return { blob: new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), note: '' };
  }

  function buildPdf(d) {
    var P = window.PDFLib, doc, font, skipped = [];
    return P.PDFDocument.create().then(function (x) { doc = x; return doc.embedFont(P.StandardFonts.Helvetica); })
      .then(function (f) { font = f; return append(d.summaryPdf); })
      .then(function () {
        return d.attachments.reduce(function (chain, a) {
          return chain.then(function () {
            if (a.missing || !a.b64) { skipped.push(a.title); return; }
            if (a.mime === 'application/pdf') return append(a.b64).catch(function () { skipped.push(a.title); });
            if (a.mime === 'image/jpeg' || a.mime === 'image/png') return image(a).catch(function () { skipped.push(a.title); });
            skipped.push(a.title + ' (' + a.mime + ')');
          });
        }, Promise.resolve());
      })
      .then(function () { doc.setTitle('POCUS Passport - ' + d.candidate); doc.setAuthor(d.candidate); return doc.save(); })
      .then(function (bytes) {
        return { blob: new Blob([bytes], { type: 'application/pdf' }), note: skipped.length ? skipped.length + ' item(s) could not be added: ' + skipped.join('; ') : '' };
      });
    function append(b64) {
      return P.PDFDocument.load(b64bytes(b64), { ignoreEncryption: true }).then(function (src) {
        return doc.copyPages(src, src.getPageIndices()).then(function (pages) { pages.forEach(function (p) { doc.addPage(p); }); });
      });
    }
    function image(a) {
      var bytes = b64bytes(a.b64);
      return (a.mime === 'image/png' ? doc.embedPng(bytes) : doc.embedJpg(bytes)).then(function (img) {
        var W = 595.28, H = 841.89, m = 36, top = 30;
        var page = doc.addPage([W, H]);
        page.drawText(a.title.slice(0, 95), { x: m, y: H - m - 10, size: 11, font: font, color: P.rgb(0.11, 0.27, 0.53) });
        var s = Math.min((W - 2 * m) / img.width, (H - 2 * m - top) / img.height, 1);
        page.drawImage(img, { x: (W - img.width * s) / 2, y: H - m - top - img.height * s, width: img.width * s, height: img.height * s });
      });
    }
  }

  function exportPassport(fmt, btn) {
    if (!navigator.onLine) { msg('x-msg', 'You are offline. Connect to the internet to export.'); return; }
    var idle = btn.textContent; btn.disabled = true; btn.textContent = 'Preparing...';
    msg('x-msg', fmt === 'pdf' ? 'Collecting your entries and signed forms. This can take up to a minute.' : 'Collecting your entries...', 'info');
    $('x-file').innerHTML = '';
    var req = { format: fmt, forms: $('x-forms').checked, certs: $('x-certs').checked };
    Promise.all([api('exportData', req), loadLib(fmt === 'pdf' ? 'pdf' : 'xlsx')])
      .then(function (r) { var d = r[0]; return Promise.resolve(fmt === 'pdf' ? buildPdf(d) : buildXlsx(d)).then(function (o) { o.name = fileName(d, fmt); return o; }); })
      .then(function (o) {
        var url = URL.createObjectURL(o.blob);
        var a = document.createElement('a'); a.href = url; a.download = o.name; a.textContent = 'Download ' + o.name; a.className = 'dl';
        $('x-file').appendChild(a);
        var file = window.File ? new File([o.blob], o.name, { type: o.blob.type }) : null;
        if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
          var sh = document.createElement('button'); sh.className = 'act'; sh.textContent = 'Share / save to Files'; sh.style.marginLeft = '8px';
          sh.onclick = function () { navigator.share({ files: [file], title: o.name }).catch(function () {}); };
          $('x-file').appendChild(sh);
        }
        a.click();
        msg('x-msg', 'Ready: ' + o.name + ' (' + Math.max(1, Math.round(o.blob.size / 1024)) + ' KB).' + (o.note ? '\n' + o.note : ''), o.note ? 'info' : 'ok');
      })
      .catch(function (e) { msg('x-msg', e && e.message ? e.message : 'Export failed. Try again.'); })
      .then(function () { btn.disabled = false; btn.textContent = idle; });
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
    $('a-log').onchange = onPickLog;
    $('ov-x').onclick = function () { $('ov').classList.add('hide'); };
    $('ov').onclick = function (e) { if (e.target === this) this.classList.add('hide'); };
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
    $('l-cancel').onclick = function () { if (confirm('Discard your changes to this entry?')) { endEdit(); msg('l-msg', ''); } };
    $('l-old').onclick = function (e) {
      var i = e.target.getAttribute('data-oldrm');
      if (i !== null && EDIT) { EDIT.clips.splice(+i, 1); editUi(); }
    };
    $('a-go').onclick = requestAssessment;
    $('k-go').onclick = saveCourse;
    $('x-pdf').onclick = function () { exportPassport('pdf', this); };
    $('x-xlsx').onclick = function () { exportPassport('xlsx', this); };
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
