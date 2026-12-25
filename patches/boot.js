// MyJLBTC 看课脚本 v3（全帧注入：每个帧只处理自己看得见的东西）
//
// 结构移植自 OCS (https://github.com/ocsjs/ocsjs, MIT)，只保留学习通。关键差异：
// OCS 靠油猴把脚本注入所有 frame；我们用 WebView 的 addDocumentStartJavaScript 注入
// `https://*.chaoxing.com` 的所有帧（含跨域 iframe），因此本脚本会在每个帧里各跑一份：
//   · 目录帧（有章节列表）→ 暴露 window.__MYJLBTC_NEXT__（点下一个未完成章节）
//   · 内容帧（有 video/#reader/弹题）→ 自动播放/翻页/答题/人脸检测
//   · 帧间协调由应用侧中转（内容帧报 video-ended → 应用调主帧 __MYJLBTC_NEXT__）
//
// 版本口径：静音 + 一倍速；人脸只提醒不绕过；答案经应用桥（__MYJLBTC_ANSWER__）回填。
(function () {
  if (window.__MYJLBTC_WATCH_V3__) return;
  window.__MYJLBTC_WATCH_V3__ = true;

  // 后台静默刷：让页面始终认为自己在"可见 + 有焦点"——学习通的计时/上报会检查这个，
  // 被判定隐藏时不累计观看时长（真机踩过：本地播完一整章，服务器进度不动）。
  try {
    var def = function (obj, prop, value) {
      try {
        Object.defineProperty(obj, prop, { get: function () { return value; }, configurable: true });
      } catch (e) {}
    };
    def(document, 'hidden', false);
    def(document, 'visibilityState', 'visible');
    def(document, 'webkitHidden', false);
    def(document, 'webkitVisibilityState', 'visible');
    def(document, 'hasFocus', function () { return true; });
  } catch (e) {}

  var S = window.MyJLBTC_SETTINGS || {};
  var AI = S.ai || {};
  var aiReady = (AI.provider === 'custom' ? !!(AI.baseUrl && AI.apiKey) : !!AI.token);

  // ── 诊断日志输出（Lead fork）：把每个事件和每 6 秒一次的状态快照发到本机
  // 127.0.0.1:17890 的日志服务（由维护侧在 DSH 里启动）。服务没开时静默失败，
  // 不影响看课。日志不经过任何外网。
  // Public release: local diagnostic logging is opt-in only.
  var REMOTE_LOG_ENABLED = false;
  var LOG_URL = 'http://127.0.0.1:17890/log';
  var logQueue = [];
  var logFlushTimer = 0;
  function flushRemoteLogs() {
    logFlushTimer = 0;
    if (!logQueue.length) return;
    var batch = logQueue;
    logQueue = [];
    try {
      var body = JSON.stringify(batch);
      try {
        fetch(LOG_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body: body,
          keepalive: true,
        }).catch(function () {});
      } catch (e2) {
        try { if (navigator.sendBeacon) navigator.sendBeacon(LOG_URL, body); } catch (e3) {}
      }
    } catch (e) {}
  }
  function remoteLog(kind, data) {
    var item = {
      at: Date.now(),
      href: (location.href || '').slice(0, 240),
      top: window.top === window,
      kind: kind,
      data: data,
    };
    // 导出日志（正式版）：始终把日志交给原生层，持续写到
    // Download/DSH-Go/myocs-watch-log.txt；不走网络，可由用户随时取出。
    try {
      var bridge = window.MyJLBTCWatch;
      if (bridge && typeof bridge.appendLog === 'function') {
        bridge.appendLog(JSON.stringify(item));
      }
    } catch (e) {}
    if (!REMOTE_LOG_ENABLED) return;
    try {
      logQueue.push(item);
      if (logQueue.length > 150) logQueue.splice(0, logQueue.length - 150);
      if (!logFlushTimer) logFlushTimer = setTimeout(flushRemoteLogs, 700);
    } catch (e) {}
  }

  function post(event, data) {
    try {
      // 别把自己发往日志服务的请求再当事件上报，否则会无限自激
      if (event === 'net' && data && (String(data.u || '') === '/log' || String(data.u || '').indexOf('127.0.0.1:17890') >= 0)) return;
      var payload = Object.assign({ event: event }, data || {});
      if (window.MyJLBTCWatch) window.MyJLBTCWatch.event(JSON.stringify(payload));
      try { remoteLog('event', payload); } catch (e) {}
    } catch (e) {}
  }

  // ── 修复（Lead fork）：测验期间别让 App 的 20 秒探针把页面误判成"没视频"而重载，
  // 也避免视频弹题等待 AI 时被「2.5 分钟没动 → 跳下一节」截断。
  // 测验帧用 postMessage 通知主帧；主帧的 __MYJLBTC_STATE__ 在测验期间返回空串，
  // 原生侧见不到 "{" 就不会发 probe 事件。期间由 announceQuiz 定期发 frame 事件
  // （非 probe，会重置 App 的 120 秒卡死计时器），不会误跳章节。
  var lastQuizBeat = 0;
  function isQuizBusyNow() {
    try {
      return !!document.querySelector('.TiMu, .questionLi, .ans-videoquiz');
    } catch (e) { return false; }
  }
  /** 本帧有内容在忙（视频/阅读/测验/作业）？跨帧告诉主帧，别让目录 8 秒后误点下一章 */
  function frameContentBusy() {
    try {
      if (document.querySelector('.TiMu, .questionLi, .ans-videoquiz, #reader, .ans-attach-ct')) return true;
      var vids = document.querySelectorAll('video, audio');
      for (var i = 0; i < vids.length; i++) {
        var v = vids[i];
        if (v && (v.duration > 0 || v.currentSrc) && !v.ended) return true;
      }
    } catch (e) {}
    return false;
  }
  function announceBusy() {
    try {
      if (!frameContentBusy()) return;
      try { window.top.postMessage({ __myjlbtcBusy: 1, at: Date.now() }, '*'); } catch (e) {}
    } catch (e) {}
  }
  function announceQuiz() {
    try {
      if (!isQuizBusyNow()) return;
      try { window.top.postMessage({ __myjlbtcQuiz: 1, at: Date.now() }, '*'); } catch (e) {}
      if (Date.now() - lastQuizBeat > 10000) {
        lastQuizBeat = Date.now();
        post('frame', { url: '', catalog: false, content: true, isTop: window.top === window, quiz: true });
      }
    } catch (e) {}
  }
  window.addEventListener('message', function (ev) {
    try {
      if (ev.data && ev.data.__myjlbtcQuiz) window.__myjlbtcQuizAt = Date.now();
      if (ev.data && ev.data.__myjlbtcBusy) window.__myjlbtcBusyAt = Date.now();
    } catch (e) {}
  });

  // 页面 JS 报错钩子：模块自己的播放器/上报脚本如果在我们这儿抛异常，立刻能看见
  (function () {
    var n = 0;
    window.addEventListener('error', function (e) {
      if (n++ >= 6) return;
      try {
        var err = e && e.error;
        post('jserr', {
          msg: String((e && (e.message || (err && err.message))) || '').slice(0, 120),
          src: String((e && (e.filename || (e.target && e.target.src))) || '').slice(-60),
          line: (e && e.lineno) || 0,
          stack: err && err.stack ? String(err.stack).split('\n')[0].slice(0, 110) : '',
        });
      } catch (x) {}
    }, true);
    window.addEventListener('unhandledrejection', function (e) {
      if (n++ >= 6) return;
      try {
        post('jserr', { msg: 'promise: ' + String((e && e.reason && e.reason.message) || e.reason || '').slice(0, 110) });
      } catch (x) {}
    });
  })();

  // ── 网络诊断钩子（升级版）：方法 / 状态码 / POST 体都报回来 ──
  (function () {
    var interesting = /log|status|keeper|report|chapter|ananas|marklist|work\//i;
    var budget = 60; // 别再多了，避免刷屏
    function emit(o) {
      if (budget-- <= 0) return;
      if (o && (String(o.u || '') === '/log' || String(o.u || '').indexOf('127.0.0.1:17890') >= 0)) return;
      post('net', o);
    }
    try {
      var ox = XMLHttpRequest.prototype.open;
      var os = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (m, u) {
        this.__m = m; this.__u = String(u);
        return ox.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function (body) {
        var x = this;
        try {
          // 学习上报本身就带着播放位置：用它同步通知进度（比我们自己的 15 秒轮询更贴服务器）
          if (String(x.__u || '').indexOf('multimedia/log') >= 0) {
            var pm = /[?&]playingTime=(\d+)/.exec(x.__u);
            var dm = /[?&]duration=(\d+)/.exec(x.__u);
            if (pm) post('video', { t: parseInt(pm[1], 10), d: dm ? parseInt(dm[1], 10) : 0, src: 'log' });
            x.addEventListener('load', function () {
              try {
                window.__myjlbtcLogResp = {
                  t: pm ? parseInt(pm[1], 10) : 0,
                  d: dm ? parseInt(dm[1], 10) : 0,
                  status: x.status,
                  at: Date.now(),
                };
              } catch (e) {}
            });
          }
          x.addEventListener('load', function () {
            if (/work\/validate/i.test(x.__u || '')) {
              // 提交前的一次校验：status=1 表示账号异常（页面只 alert，WebView 里会被吞掉）
              post('quiz-validate', { body: String(x.responseText || '').slice(0, 120) });
            }
            if (interesting.test(x.__u || '')) {
              var isSubmit = /addStudentWork|submitWork|work\/add|work\/validate/i.test(x.__u || '');
              emit({
                k: 'xhr', m: x.__m,
                u: (x.__u || '').replace(/^https?:\/\/[^/]+/, '').slice(0, 110),
                s: x.status,
                b: String(body || '').slice(0, 130),
                r: isSubmit ? String(x.responseText || '').slice(0, 160) : '',
              });
            }
          });
        } catch (e) {}
        return os.apply(this, arguments);
      };
    } catch (e) {}
    try {
      var of = window.fetch;
      window.fetch = function () {
        var u = String(arguments[0]);
        var opt = arguments[1] || {};
        return of.apply(this, arguments).then(function (resp) {
          try {
            if (interesting.test(u)) {
              emit({ k: 'fetch', m: opt.method || 'GET', u: u.replace(/^https?:\/\/[^/]+/, '').slice(0, 110), s: resp.status });
            }
          } catch (e) {}
          return resp;
        });
      };
    } catch (e) {}
  })();

  // ── 答案回填桥 ──
  var pending = {};
  // ⚠️ 应用侧是在**主帧**执行这个函数的，而提问方几乎总在子帧里：
  // 主帧是 mooc2-ans 的目录页，视频/测验内容在 mooc1 的 iframe 里——**跨源**，
  // 直接读子帧函数会被 SecurityError 拦掉（真机踩过：答案永远回不到提问的那一帧）。
  // 所以同源就直接调，跨源走 postMessage 广播（这个跨源允许）。
  function resolvePending(id, answer) {
    var r = pending[id];
    if (r) { delete pending[id]; r(answer); return true; }
    return false;
  }
  window.addEventListener('message', function (ev) {
    try {
      var d = ev.data;
      if (d && d.__myjlbtcAnswer) {
        var hit = resolvePending(d.__myjlbtcAnswer.id, d.__myjlbtcAnswer.answer);
        post('answer-recv', { id: d.__myjlbtcAnswer.id, hit: hit });
      }
    } catch (e) {}
  });
  function broadcastAnswer(w, d, id, answer) {
    if (d > 5) return;
    var frames;
    try { frames = w.frames; } catch (e) { return; }
    for (var i = 0; i < frames.length; i++) {
      try {
        if (frames[i].__MYJLBTC_ANSWER__ && frames[i].__MYJLBTC_ANSWER__ !== window.__MYJLBTC_ANSWER__) {
          frames[i].__MYJLBTC_ANSWER__(id, answer); // 同源直呼
        }
      } catch (e) {
        try { frames[i].postMessage({ __myjlbtcAnswer: { id: id, answer: answer } }, '*'); } catch (x) {}
      }
      broadcastAnswer(frames[i], d + 1, id, answer);
    }
  }
  // 熄屏时 Chromium 会挂起媒体：原生侧定时叫一下"续播"（见 WatchBridge 的 kick）。
  // 同源直呼、跨源 postMessage，与答案回填同一套转发方式。
  // 注册媒体会话：没有它，系统会把"后台有声播放"当成可疑行为而掐掉；
  // 有了它，锁屏/通知栏会显示播放控件，后台播放也被允许（音乐类应用就是这么干的）。
  function setupMediaSession() {
    try {
      if (!navigator.mediaSession || window.__myjlbtcSession) return;
      window.__myjlbtcSession = true;
      if (typeof MediaMetadata === 'function') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: (document.title || '课程视频').slice(0, 40),
          artist: 'MyJLBTC',
          album: '学习通看课',
        });
      }
      try { navigator.mediaSession.playbackState = 'playing'; } catch (e) {}
    } catch (e) {}
  }

  // ── 自动续播：学 OCS 的做法（`media.addEventListener('pause', playFunction)`）──
  // 为什么事件驱动比轮询可靠：页面被隐藏（退后台）时**定时器会被节流**（可能一分钟才跑一次），
  // 但媒体事件照常触发。超星模块一暂停我们的 play() 就被它覆盖，靠轮询要等一分钟才补回来
  //（表现为"退到后台就不走了"）；监听 pause 事件则秒级续上。
  function attachAutoResume(v) {
    if (!v || v.__myjlbtcResumeHooked) return;
    v.__myjlbtcResumeHooked = true;
    v.addEventListener('pause', function () {
      setTimeout(function () {
        try {
          if (v.ended || !v.paused) return;
          if (!(v.duration > 0)) return; // 无源元素别管
          // 模块故意暂停的场景不抢：弹题、人脸识别验证
          if (document.querySelector('.ans-videoquiz, .chapterVideoFaceMaskDiv')) return;
          // 页面隐藏时被暂停，且不是模块故意停的 → 可能"静音"这台机器不认
          //（浏览器会挂起没声音的媒体）→ 退回极低音量口径，优先保住后台能刷
          if (realHidden()) {
            try {
              var _a = v.__myjlbtcAudio;
              if (_a && _a.mode === 'mute') {
                _a.pauses++;
                if (_a.pauses >= 2) {
                  _a.mode = 'low';
                  v.muted = false;
                  v.volume = 0.0001;
                  post('audio-fallback', { n: _a.pauses });
                }
              }
            } catch (e) {}
          }
          var p2 = v.play();
          if (p2 && p2.catch) p2.catch(function () {});
        } catch (e) {}
      }, 1000);
    });
  }

  function kickVideos() {
    var n = 0;
    try {
      // 页面正在弹题/等人脸验证时不要抢播（那是模块故意暂停的）
      if (document.querySelector('.ans-videoquiz, .chapterVideoFaceMaskDiv')) return 0;
      videoEls().forEach(function (v) {
        try {
          if (v.paused && !v.ended) { var p = v.play(); if (p && p.catch) p.catch(function () {}); n++; }
        } catch (e) {}
      });
    } catch (e) {}
    return n;
  }
  // ── 让页面始终以为自己"可见" ─────────────────────────────────────
  // 真机踩到：页面一转后台，超星播放器自己就开始疯狂重发 /multimedia/log（一秒几十条），
  // 几秒后播放器报错、连 video 元素都没了 —— 看课就这么"挂"了（四台机器全中）。
  // 它按 document.hidden 走的那套"转后台"逻辑就是崩的源头，所以：对页面撒谎，
  // 让它永远看到 visible；我们自己的逻辑改用 realHidden()（读真实值）。
  var _realVisState = null;
  try {
    _realVisState = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState').get;
  } catch (e) {}
  function realHidden() {
    try {
      if (_realVisState) return _realVisState.call(document) === 'hidden';
    } catch (e) {}
    return false;
  }
  try {
    Object.defineProperty(document, 'hidden', { configurable: true, get: function () { return false; } });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: function () { return 'visible'; } });
  } catch (e) {}

  /** 状态查询：原生侧每 20 秒问一次（熄屏时页面自己的定时器可能被挂起，只能从外面问） */
  window.__MYJLBTC_STATE__ = function () {
    // 修复：测验/弹题页面没有视频，或弹题把视频停住。此时返回空串让原生跳过这次探针，
    // 避免 App 的 noVideoProbes 在 100 秒后重载看课页，把正在作答的测验打断。
    try {
      if (isQuizBusyNow() || (window.__myjlbtcQuizAt && Date.now() - window.__myjlbtcQuizAt < 15000)) return '';
    } catch (e) {}
    // ⚠️ 视频在子帧里（主帧 querySelector 看不到），必须跨帧聚合 —— 之前只查了本帧，
    // 于是永远报 vids=0，续播也跟着失效（真机踩过）。
    // 取"时长最长的那个"当基准（页面上常有一个 0/0 的空元素）。
    var out = { videos: 0, vids: 0, paused: 0, t: 0, d: 0 };
    function collect(doc) {
      try {
        var vids = doc.querySelectorAll('video, audio');
        for (var i = 0; i < vids.length; i++) {
          var v = vids[i];
          out.vids++; // 元素总数：vids>0 而 videos=0 = 元素还在但媒体被释放了
          var d = Math.floor(v.duration || 0);
          if (d <= 0) continue; // 忽略无源元素
          out.videos++;
          if (v.paused) out.paused++;
          if (d > out.d) { out.t = Math.floor(v.currentTime || 0); out.d = d; }
        }
      } catch (e) {}
    }
    collect(document);
    try {
      (function walk(w, depth) {
        if (depth > 5) return;
        var frames;
        try { frames = w.frames; } catch (e) { return; }
        for (var i = 0; i < frames.length; i++) {
          try { collect(frames[i].document); } catch (e) {}
          walk(frames[i], depth + 1);
        }
      })(window, 0);
    } catch (e) {}
    return JSON.stringify(out);
  };

  window.__MYJLBTC_KICK__ = function () {
    var n = kickVideos();
    try {
      (function walk(w, d) {
        if (d > 5) return;
        var frames;
        try { frames = w.frames; } catch (e) { return; }
        for (var i = 0; i < frames.length; i++) {
          var f = frames[i];
          try {
            if (f.__MYJLBTC_KICK__ && f.__MYJLBTC_KICK__ !== window.__MYJLBTC_KICK__) {
              n += 1 + (f.__MYJLBTC_KICK__() | 0);
            }
          } catch (e) {
            try { f.postMessage({ __myjlbtcKick: 1 }, '*'); } catch (x) {}
          }
          walk(f, d + 1);
        }
      })(window, 0);
    } catch (e) {}
    return n;
  };
  window.addEventListener('message', function (ev) {
    try { if (ev.data && ev.data.__myjlbtcKick) kickVideos(); } catch (e) {}
  });

  window.__MYJLBTC_ANSWER__ = function (id, answer) {
    if (resolvePending(id, answer)) { post('answer-local', { id: id }); return true; }
    post('answer-broadcast', { id: id, pending: Object.keys(pending).length });
    try { broadcastAnswer(window, 0, id, answer); } catch (e) {}
    return true;
  };
  function askApp(payload, timeoutMs) {
    var id = 'q' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
    payload.id = id;
    return new Promise(function (resolve) {
      pending[id] = resolve;
      post('question', payload);
      setTimeout(function () {
        if (pending[id]) { delete pending[id]; resolve(''); }
      }, timeoutMs || 330000);
    });
  }

  // ════════════════ 目录角色（章节列表）════════════════
  // ⚠️ 主帧每次整页加载都会重置这个变量：不持久化的话，目录页加载 8 秒后又会点一次章节，
  // 把正在进行中的测验/答题整个导航掉（真机踩过：AI 刚答完，页面已被点走）。
  var lastClickedId = (function () {
    try { return sessionStorage.getItem('__myjlbtcLastChapter') || ''; } catch (e) { return ''; }
  })();
  function rememberChapter(id) {
    lastClickedId = id;
    try { sessionStorage.setItem('__myjlbtcLastChapter', id); } catch (e) {}
  }
  // 本次会话已经看完的章节：目录 DOM 更新会滞后（5.5 完了目录还标未完成），
  // 不记住的话 __MYJLBTC_NEXT__ 会把刚看完的章节又点回来，来回跳。
  var DONE_KEY = '__myjlbtcDoneChapters';
  function loadDoneChapters() {
    try {
      var a = JSON.parse(sessionStorage.getItem(DONE_KEY) || '[]');
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }
  function markChapterDone(key) {
    if (!key) return;
    try {
      var a = loadDoneChapters();
      if (a.indexOf(key) < 0) {
        a.push(key);
        sessionStorage.setItem(DONE_KEY, JSON.stringify(a.slice(-300)));
      }
    } catch (e) {}
  }
  function isChapterDone(key) {
    return !!key && loadDoneChapters().indexOf(key) >= 0;
  }

  function chapterTitle(el) {
    try {
      var sbar = el.querySelector('.catalog_sbar');
      var nameEl = el.querySelector('.catalog_name span, .catalog_name');
      var num = sbar ? (sbar.innerText || '').trim() : '';
      var name = nameEl ? (nameEl.innerText || '').trim() : '';
      // 有的课程章节名自带编号（"1.3 为什么要学习…"），跟左侧编号段重复 → 去掉一份
      if (num && name.indexOf(num) === 0) name = name.slice(num.length).replace(/^[\s.、]+/, '');
      var t = ((num ? num + ' ' : '') + name).trim();
      return t.replace(/\s+/g, ' ').slice(0, 40);
    } catch (e) { return ''; }
  }

  /** 目录可能在同源子帧里（如 #frame_content-zj）——把同源帧的文档都收进来 */
  function catalogDocs() {
    var docs = [];
    (function walk(w, d) {
      if (d > 3) return;
      try { docs.push(w.document); } catch (e) { return; }
      try {
        for (var i = 0; i < w.frames.length; i++) walk(w.frames[i], d + 1);
      } catch (e) {}
    })(window, 0);
    return docs;
  }

  /** 收集未完成章节（新版 .chapter_item[id^=cur] 无 .icon_yiwanc；老版 getTeacherAjax + 未完成数） */
  function unfinishedChapters() {
    var out = [];
    var docs = catalogDocs();
    for (var k = 0; k < docs.length; k++) {
      try {
        var doc = docs[k];
        // 新版（mooc2：toOld 跳转）
        var items = doc.querySelectorAll('.chapter_item[id^="cur"]');
        for (var i = 0; i < items.length; i++) {
          var el = items[i];
          var done = el.querySelector('.icon_yiwanc');
          var jindu = el.querySelector('.catalog_jindu');
          if (done) continue; // 已完成
          if (!jindu && !el.querySelector('.catalog_task')) continue; // 不是任务点
          var cntEl = el.querySelector('.catalog_points_yi');
          out.push({
            el: el,
            id: el.id || '',
            count: cntEl ? parseInt(cntEl.innerText, 10) || 1 : 1,
            name: chapterTitle(el),
          });
        }
        // 老版（mooc1：getTeacherAjax）
        var links = doc.querySelectorAll('[onclick^="getTeacherAjax"]');
        for (var j = 0; j < links.length; j++) {
          var a = links[j];
          var holder = a.parentElement ? a.parentElement.querySelector('.jobUnfinishCount') : null;
          var cnt = parseInt((holder && holder.value) || '0', 10) || 0;
          if (cnt > 0) {
            out.push({ el: a, id: '', count: cnt, name: (a.innerText || '').trim().slice(0, 40) });
          }
        }
      } catch (e) {}
    }
    return out;
  }

  function hasCatalogNow() {
    var docs = catalogDocs();
    for (var k = 0; k < docs.length; k++) {
      try {
        if (docs[k].querySelector('.chapter_item[id^="cur"], [onclick^="getTeacherAjax"]')) return true;
      } catch (e) {}
    }
    return false;
  }

  // 页面在后台时**绝不换章/换任务点**：换章要加载新内容，而后台的渲染/网络经常
  // 加载不出来 —— 一换就变成"连 video 元素都没有"的空壳，看课就挂了，回前台也不会
  // 自己恢复，还会因为反复请求把超星反爬招出来（vivo/一加/努比亚/小米 全踩过）。
  // 后台只干一件事：把手里这一节放完；换章动作记账，等页面可见了再干。
  var pendingNext = false;       // 主帧：欠一次"点下一章"
  var pendingTaskPoint = false;  // 内容帧：欠一次"切下一个任务点（num+1）"

  var lastNextAt = 0;

  /** 点下一个未完成章节：跳过"刚刚点过的"，实现顺序推进 */
  window.__MYJLBTC_NEXT__ = function () {
    if (realHidden()) { pendingNext = true; return; }
    // 换章请求节流：跳已完成章节时可能几秒内连点好几次，超星会判异常弹【9010】人机验证
    //（真机踩过一晚好几次）。两次换章之间至少隔 6 秒，欠的先记账、交给目录那一拍补
    if (Date.now() - lastNextAt < 6000) { pendingNext = true; return; }
    lastNextAt = Date.now();
    // 这次 NEXT 是刚看完 lastClickedId 那一节后触发的：先记为已完成
    if (lastClickedId) markChapterDone(lastClickedId);
    var list = unfinishedChapters();
    if (!list.length) { post('all-done', {}); return; }
    var pick = null;
    for (var i = 0; i < list.length; i++) {
      var key = list[i].id || list[i].name;
      if (key === lastClickedId) continue;
      if (isChapterDone(key)) continue;
      pick = list[i];
      break;
    }
    if (!pick) {
      // 目录里剩下的“未完成”都是本次会话已看完的（DOM 更新滞后），别再来回点
      post('all-done', { staleCatalog: true });
      return;
    }
    rememberChapter(pick.id || pick.name);
    post('chapter-click', { name: pick.name, left: pick.count });
    try { pick.el.click(); } catch (e) { post('error', { where: 'next', msg: String(e) }); }
  };

  /** 内容帧里正在干活吗（视频在播 / 有弹题 / 测验页面在）——忙的时候别去点下一章 */
  function contentBusy() {
    try {
      var docs = catalogDocs();
      for (var k = 0; k < docs.length; k++) {
        var d = docs[k];
        if (d.querySelector('.TiMu, .ans-videoquiz, #reader')) return true;
        var vids = d.querySelectorAll('video');
        for (var i = 0; i < vids.length; i++) {
          var v = vids[i];
          if (!v.paused && !v.ended && (v.currentTime || 0) > 1) return true;
        }
      }
    } catch (e) {}
    return false;
  }

  function tickCatalog() {
    // 只有主帧驱动目录（目录可能在自己的同源子帧里，catalogDocs 会跨进去）；
    // 其他帧实例不碰目录，避免多份实例重复点击。
    if (window.top !== window) return false;
    if (realHidden()) return false; // 后台不点章节（见 __MYJLBTC_NEXT__ 上面的说明）
    if (pendingNext) { pendingNext = false; window.__MYJLBTC_NEXT__(); return true; }
    // 目录是 AJAX 加载的：每拍重探测，别只信启动那一瞬
    if (!hasCatalogNow()) return false;
    var remoteBusy = !!(window.__myjlbtcBusyAt && Date.now() - window.__myjlbtcBusyAt < 15000);
    if (lastClickedId === '' && Date.now() - bootAt > 8000 && !contentBusy() && !remoteBusy) {
      window.__MYJLBTC_NEXT__();
    }
    return true;
  }
  var bootAt = Date.now();

  // ════════════════ 内容角色（视频/阅读器/弹题/人脸）════════════════
  function videoEls() {
    try { return Array.from(document.querySelectorAll('video, audio')); } catch (e) { return []; }
  }
  function hasContent() {
    try {
      return videoEls().length > 0 || !!document.querySelector('#reader') || !!document.querySelector('.ans-videoquiz');
    } catch (e) { return false; }
  }

  var faceAlerted = false;
  function faceActive() {
    try {
      var imgs = document.querySelectorAll('#fcqrimg');
      for (var i = 0; i < imgs.length; i++) if (imgs[i].getAttribute('src')) return true;
      var masks = document.querySelectorAll('.chapterVideoFaceMaskDiv');
      for (var j = 0; j < masks.length; j++) {
        if (masks[j].style.display !== 'none') return true;
      }
    } catch (e) {}
    return false;
  }

  function handleFace() {
    if (!faceActive()) {
      if (faceAlerted) { faceAlerted = false; post('face-cleared', {}); }
      return false;
    }
    videoEls().forEach(function (v) { try { v.pause(); } catch (e) {} });
    if (!faceAlerted) {
      faceAlerted = true;
      post('face', { title: (document.title || '').slice(0, 30) });
    }
    return true;
  }

  function videoQuizPopcount(x) {
    var c = 0;
    while (x) { c += x & 1; x >>= 1; }
    return c;
  }
  function quizBankRead() {
    try { return JSON.parse(localStorage.getItem('__myjlbtcQuizBank_v1') || '{}') || {}; } catch (e) { return {}; }
  }
  function quizBankWrite(b) {
    try { localStorage.setItem('__myjlbtcQuizBank_v1', JSON.stringify(b)); } catch (e) {}
  }
  function videoQuizBankKey(isMulti, title, texts) {
    return (isMulti ? 'M:' : 'S:') + String(title || '').slice(0, 120) + '||' + (texts || []).join('|').slice(0, 300);
  }
  function videoQuizBankSave(isMulti, title, texts, picks) {
    try {
      var b = quizBankRead();
      b[videoQuizBankKey(isMulti, title, texts)] = { picks: picks.slice(), at: Date.now() };
      var keys = Object.keys(b);
      if (keys.length > 300) {
        keys.sort(function (a, c) { return (b[a].at || 0) - (b[c].at || 0); });
        for (var i = 0; i < keys.length - 300; i++) delete b[keys[i]];
      }
      quizBankWrite(b);
    } catch (e) {}
  }
  function videoQuizBankLoad(isMulti, title, texts, count) {
    try {
      var b = quizBankRead();
      var c = b[videoQuizBankKey(isMulti, title, texts)];
      if (c && Object.prototype.toString.call(c.picks) === '[object Array]' && c.picks.length) {
        var out = c.picks.filter(function (k) { return typeof k === 'number' && k >= 0 && k < count; });
        if (out.length) return out;
      }
    } catch (e) {}
    return null;
  }

  function videoQuizOptSelected(label) {
    try {
      var inp = label.querySelector('input');
      if (!inp && label.parentElement) inp = label.parentElement.querySelector('input');
      if (inp && inp.checked) return true;
      var el = label;
      for (var k = 0; k < 3 && el; k++) {
        var cls = typeof el.className === 'string' ? el.className : '';
        if (/(^|[\s_-])(selected|checked|active|cur|on|check)(\b|$)/i.test(cls)) return true;
        el = el.parentElement;
      }
    } catch (e) {}
    return false;
  }
  function nextVideoQuizCombo(st, n, isMulti) {
    if (!st.queue) {
      var q = [];
      if (isMulti && n <= 6) {
        for (var m = (1 << n) - 1; m >= 1; m--) q.push(m);
        q.sort(function (a, b) { return videoQuizPopcount(b) - videoQuizPopcount(a) || b - a; });
      } else if (isMulti) {
        q.push((1 << n) - 1);
        for (var m2 = 1; m2 < (1 << n) - 1; m2++) q.push(m2);
      } else {
        for (var i = 0; i < n; i++) q.push(1 << i);
      }
      st.queue = q;
      st.queueIdx = 0;
    }
    while (st.queueIdx < st.queue.length) {
      var mask = st.queue[st.queueIdx++];
      var arr = [];
      for (var i2 = 0; i2 < n; i2++) if (mask & (1 << i2)) arr.push(i2);
      if (!st.tried[arr.join(',')]) return arr;
    }
    return null;
  }

  async function handleQuiz() {
    var box = document.querySelector('.ans-videoquiz');
    if (!box) return false;
    var st = box.__myjlbtcQuiz;
    if (!st) st = box.__myjlbtcQuiz = { busy: false, tries: 0, nextAt: 0, notified: false, manual: false, tried: {}, aiPicks: null, queue: null, queueIdx: 0 };
    if (st.busy) return true;
    if (Date.now() < (st.nextAt || 0)) return true;

    var labels = Array.from(document.querySelectorAll('.ans-videoquiz-opt label'));
    var texts = labels.map(function (l) { return (l.innerText || '').trim().replace(/\s+/g, ' '); });
    var bodyText = '';
    try { bodyText = (document.body.innerText || '').replace(/\s+/g, ' ').trim(); } catch (e) {}
    var title = '', isMulti = false;
    try {
      // 超星视频弹题的题干不一定在 .ans-videoquiz-title 里（真机匹配到空串）。
      // 从整个 body 文本里、第一项选项之前提取，同时识别「多选题」。
      var firstOpt = texts.length ? bodyText.indexOf(texts[0]) : -1;
      var pre = firstOpt > 0 ? bodyText.slice(0, firstOpt) : bodyText.slice(0, 300);
      var kws = ['多选题', '单选题', '判断题'], pos = -1, kw = '';
      for (var ki = 0; ki < kws.length; ki++) {
        var p = pre.lastIndexOf(kws[ki]);
        if (p > pos) { pos = p; kw = kws[ki]; }
      }
      if (pos >= 0) {
        title = pre.slice(pos + kw.length).trim();
        isMulti = kw === '多选题';
      } else {
        title = pre.slice(-150).trim();
      }
      if (!title) {
        var te = document.querySelector('.ans-videoquiz-title, .ans-videoquiz .title');
        if (te) title = (te.innerText || '').trim().replace(/\s+/g, ' ');
      }
      title = title.replace(/\s*(提交|回答错误|回答正确).*$/, '').trim();
    } catch (e) {}

    if (!S.videoQuiz) {
      if (!st.notified) { st.notified = true; post('question-manual', { kind: 'videoquiz', title: title }); }
      return true;
    }
    if (!aiReady) {
      if (!st.notified) { st.notified = true; post('question-no-ai', { kind: 'videoquiz', title: title, options: texts }); }
      return true;
    }

    st.busy = true;
    st.tries++;
    // 等 AI 期间每 12 秒给 App 报一次真实视频状态（paused: true）：重置 120 秒卡死计时器。
    var hb = setInterval(function () {
      try {
        var v = videoEls()[0];
        if (v) {
          post('video', {
            t: Math.floor(v.currentTime || 0),
            d: Math.floor(v.duration || 0),
            paused: true,
            rate: v.playbackRate,
            vol: v.volume,
            muted: !!v.muted,
            quizWait: true,
          });
        } else {
          post('frame', { url: '', catalog: false, content: true, isTop: window.top === window, quiz: true });
        }
      } catch (e) {}
    }, 12000);
    try {
      // 1) 首次向 AI 要答案；答错后的重试不再反复问 AI，而是本地枚举选项组合。
      //    同一道题上次答对过 → 直接读本地题库，省掉 AI 与试错。
      var bankKey = videoQuizBankKey(isMulti, title, texts);
      if (st.aiPicks === null) {
        var cachedPicks = videoQuizBankLoad(isMulti, title, texts, labels.length);
        if (cachedPicks) {
          st.aiPicks = cachedPicks;
          post('question-cache-hit', { picks: cachedPicks.join(','), multi: isMulti, title: (isMulti ? '多选题 ' : '') + title });
        }
      }
      if (st.aiPicks === null) {
        var askKind = isMulti ? 'work-multi' : 'videoquiz';
        var askTitle = (isMulti ? '多选题 ' : '') + title;
        post('question-asking', { kind: 'videoquiz', title: askTitle, multi: isMulti, try: st.tries });
        var answer = await askApp({ kind: askKind, title: askTitle, options: texts }, 330000);
        if (!answer) {
          post('question-timeout', { kind: 'videoquiz', try: st.tries });
          st.nextAt = Date.now() + Math.min(60000, 4000 * st.tries);
          if (st.tries >= 3 && !st.manual) {
            st.manual = true;
            post('question-manual', { kind: 'videoquiz', title: title });
          }
          return true;
        }
        var picks = pickIndices(answer, labels.length);
        if (!picks.length) {
          for (var i = 0; i < texts.length; i++) {
            if (texts[i] && answer.indexOf(texts[i]) >= 0) picks.push(i);
          }
        }
        st.aiPicks = picks;
        post('question-ai', {
          picks: picks.map(function (k) { return texts[k]; }).join(' | '),
          answer: String(answer).slice(0, 80),
          multi: isMulti,
        });
      }

      // 2) 选一个还没试过的组合（AI 的答案优先）
      var keyOf = function (arr) { return arr.slice().sort(function (a, b) { return a - b; }).join(','); };
      var cand = st.aiPicks || [];
      if (!cand.length || st.tried[keyOf(cand)]) cand = nextVideoQuizCombo(st, labels.length, isMulti);
      if (!cand || !cand.length) {
        post('question-exhausted', { kind: 'videoquiz', title: title });
        st.aiPicks = null; st.tried = {}; st.queue = null;
        st.nextAt = Date.now() + 20000;
        return true;
      }
      var key = keyOf(cand);
      st.tried[key] = 1;

      // 3) 按当前选中状态切换选项，避免重复点变成取消
      var want = {};
      cand.forEach(function (k) { want[k] = 1; });
      var beforeSel = [];
      for (var i3 = 0; i3 < labels.length; i3++) {
        var sel = videoQuizOptSelected(labels[i3]);
        beforeSel.push(sel ? 1 : 0);
        if (!!want[i3] !== sel) {
          try { labels[i3].click(); } catch (e) {}
          await sleep(160);
        }
      }
      var submit = document.querySelector('#videoquiz-submit') || document.querySelector('.ans-videoquiz-submit');
      if (submit) { try { submit.click(); } catch (e) {} }
      post('question-answered', {
        kind: 'videoquiz',
        multi: isMulti,
        pick: cand.map(function (k) { return texts[k]; }).join(' | '),
        beforeSel: beforeSel.join(''),
        try: st.tries,
      });

      // 4) 等结果：回答错误则下一轮换一个组合；回答正确/弹题框消失即成功
      var outcome = 'unknown';
      for (var w = 0; w < 8; w++) {
        await sleep(400);
        var still = document.querySelector('.ans-videoquiz');
        if (!still) { outcome = 'correct'; break; }
        var bt = '';
        try { bt = (document.body.innerText || '').replace(/\s+/g, ' '); } catch (e) {}
        if (bt.indexOf('回答正确') >= 0) { outcome = 'correct'; break; }
        if (bt.indexOf('回答错误') >= 0) { outcome = 'wrong'; break; }
      }
      post('question-result', { outcome: outcome, pick: cand.map(function (k) { return texts[k]; }).join(' | ') });
      if (outcome === 'wrong') {
        st.nextAt = Date.now() + 500;
      } else if (outcome === 'correct') {
        videoQuizBankSave(isMulti, title, texts, cand);
        st.aiPicks = null; st.tried = {}; st.queue = null;
      } else {
        delete st.tried[key];
        st.nextAt = Date.now() + 2000;
      }
      return true;
    } catch (e) {
      post('error', { where: 'videoquiz', msg: String(e) });
      st.nextAt = Date.now() + 3000;
      return true;
    } finally {
      clearInterval(hb);
      st.busy = false;
    }
  }

  var readerLastTurn = 0;
  function handleReader() {
    if (!document.querySelector('#reader')) return false;
    if (!S.autoDocument) return true;
    var jumper = document.querySelector('#pagejump');
    if (!jumper) return true;
    if (Date.now() - readerLastTurn < 9000) return true;
    readerLastTurn = Date.now();
    var opts = Array.from(jumper.options || []);
    var cur = parseInt(jumper.value, 10) || 1;
    if (cur < opts.length) {
      jumper.value = String(cur + 1);
      jumper.dispatchEvent(new Event('change', { bubbles: true }));
      post('reader-turn', { page: cur + 1, total: opts.length });
    } else {
      post('reader-done', { total: opts.length });
    }
    return true;
  }

  var endedReported = {};
  var pausedReported = {};
  function handleVideos() {
    var vids = videoEls();
    if (!vids.length) return false;
    vids.forEach(function (v, i) {
      // 暂停且未结束 → 报一次（诊断：是谁把视频停了）
      try {
        if (v.paused && !v.ended && !pausedReported[i]) {
          pausedReported[i] = true;
          post('video-paused', { idx: i, t: Math.floor(v.currentTime || 0), d: Math.floor(v.duration || 0) });
        } else if (!v.paused && pausedReported[i]) {
          pausedReported[i] = false;
        }
      } catch (e) {}
    });
    for (var i = 0; i < vids.length; i++) {
      var v = vids[i];
      try {
        attachAutoResume(v);
        // 后台保活（官方口径 + 实测）：
        // ① 前台服务声明 mediaPlayback 类型（Android 12+ 后台放媒体必须）
        // ② 音量必须**非零且别太小**：静音（muted / volume 0）和"图里消音"（WebAudio 增益 0）
        //    都会让 Chromium 把这段媒体当"无声的"，页面一隐藏就把视频释放掉 ——
        //    实测过：muted 挂、WebAudio 增益 0 挂，只有留一点真实音量才活（真机四台都验过）
        // ③ 注册 MediaSession，系统才把我们当播放器（媒体控件/后台放行）
        // ④ 页面自己的播放器会把音量设回 100%（读它存的状态），所以每次都按住它
        // 音频口径（2026-10-12 大改，真机 dumpsys audio 复盘出来的）：
        // **默认静音**（muted=true，且完全不碰 volume）——两个理由：
        //  ① 看课不该出声；
        //  ② 更关键：只要出一点声，Chromium 就会去抢音频焦点，跟前台应用（抖音那类）
        //     来回抢：每抢一次对方就被 fade/duck 一次 → 用户听到"音量突然变小"，
        //     每 3 秒循环（vivo 上 dumpsys audio 的焦点日志看得一清二楚）。
        //     静音的媒体不申请焦点，这条循环就断了。
        // 万一这台机器"静音 + 页面隐藏"会被浏览器挂起（老版本实测过），自愈退回极低音量：
        // volume=0.0001（听不见但非零，后台能活）——见上面 pause 处理里的回退。
        try {
          if (!v.__myjlbtcAudio) v.__myjlbtcAudio = { mode: 'mute', pauses: 0 };
          var _aud = v.__myjlbtcAudio;
          if (_aud.mode === 'mute') {
            v.muted = true;
          } else if (S.skipVolumeTweak) {
            // vivo/OriginOS6+：用户口径"不自动改音量" → 连回退都不压，交回页面自己
            v.muted = false;
          } else {
            v.muted = false;
            if (!(v.volume > 0 && v.volume <= 0.0002)) v.volume = 0.0001;
          }
        } catch (e) {}
        setupMediaSession();
        v.playbackRate = 1.0;        // 默认一倍速
        // "播完"有两种形态：v.ended 为 true，或停在最后一帧（超星播放器常见，
        // ended 不置 true，模块也不发 ended —— 真机踩过：看完了不切下一节）。
        var durExact = Number(v.duration) || 0;
        var dur = Math.floor(durExact);
        // 不能提前哪怕 1 秒宣告播完：最后一次播放心跳没发出去，超星会判本节未完成，
        // 下一轮目录又把这一节点回来（回跳循环）。
        // 到结尾后还要等平台的 /multimedia/log 末次上报完成（带 playingTime=duration）
        // 再通知 App 切节；否则长视频会停在上一次 30 秒心跳处，回来只剩最后三十几秒。
        var atEnd = !!v.ended || (durExact > 0 && (v.currentTime || 0) >= durExact - 0.08);
        if (atEnd) {
          if (!endedReported[i]) {
            if (!v.__endAt) v.__endAt = Date.now();
            var waited = Date.now() - v.__endAt;
            var lg = window.__myjlbtcLogResp || null;
            var logOk = !!(lg && lg.at >= v.__endAt - 1500 && lg.status >= 200 && lg.status < 300 &&
              (lg.d <= 0 || lg.t >= dur - 1));
            var ready = logOk ? waited >= 500 : waited >= (v.ended ? 1800 : 3500);
            if (ready) {
              endedReported[i] = true;
              post('video-ended', {
                src: (v.currentSrc || '').slice(-40),
                t: Math.min(dur, Math.ceil(v.currentTime || 0)),
                d: dur,
                logT: lg ? lg.t : -1,
              });
            }
          }
          continue;
        }
        if (v.paused && S.autoPlay !== false) {
          var p = v.play();
          if (p && p.catch) p.catch(function () {});
        }
        // 视频进度：15 秒一次（进度条看着顺；倒计时本身由系统计时器实时走）
        if (Date.now() - (v.__lastReport || 0) > 15000) {
          v.__lastReport = Date.now();
          post('video', {
            t: Math.floor(v.currentTime || 0),
            d: Math.floor(v.duration || 0),
            paused: !!v.paused,
            rate: v.playbackRate,
            // 音量现状（排查"后台被挂/有声音"用）：muted 必须为 false，vol 必须 > 0
            vol: v.volume, muted: !!v.muted,
          });
        }
      } catch (e) {}
    }
    // 视频报错 → 交给应用侧跳过
    try {
      var errDiv = document.querySelector('.vjs-modal-dialog-content');
      var txt = errDiv ? (errDiv.innerText || '') : '';
      if (['视频文件损坏', '网络错误导致视频下载中途失败', '视频因格式不支持', '网络的问题无法加载']
            .some(function (s) { return txt.indexOf(s) >= 0; })) {
        post('video-error', {});
      }
    } catch (e) {}
    return true;
  }

  // ── 空章跳过：本章视频任务点都已通过、或压根没有视频任务点 → 让应用推进下一章 ──
  // 没有这一步，脚本会把已经看完的视频从头再播一遍（实测浪费一整晚）。
  var skipPosted = false;
  function chapterTaskState() {
    try {
      if (!document.querySelectorAll('.ans-attach-ct').length) return null; // 不是卡片帧
      var atts = window.mArg && window.mArg.attachments;
      if (atts && atts.length) {
        var vids = atts.filter(function (a) { return a && a.type === 'video'; });
        var rest = atts.filter(function (a) { return a && a.type !== 'video'; });
        return {
          videos: vids.length,
          videoUnfinished: vids.filter(function (a) { return a.isPassed !== true; }).length,
          otherUnfinished: rest.filter(function (a) { return a.isPassed !== true; }).length,
        };
      }
      // mArg 读不到时退回 DOM：任务点图标 aria-label="任务点未完成/已完成"
      var icons = document.querySelectorAll('.ans-attach-ct .ans-job-video');
      if (!icons.length) return { videos: 0, videoUnfinished: 0, otherUnfinished: 1 };
      var un = 0;
      for (var i = 0; i < icons.length; i++) {
        var lab = icons[i].getAttribute('aria-label') || '';
        if (lab.indexOf('未完成') >= 0) un++;
      }
      return { videos: icons.length, videoUnfinished: un, otherUnfinished: 0 };
    } catch (e) { return null; }
  }
  /** 当前任务点页里本身就有作业/测验附件？（有的课把测验直接挂在 cards num=0，而不是 num=1） */
  function hasWorkTaskHere() {
    try {
      if (document.querySelector(
        'iframe[src*="ananas/modules/work"], iframe[src*="doHomeWorkNew"], iframe[src*="/work/"], iframe[src*="selectWorkQuestion"]'
      )) return true;
      var atts = window.mArg && window.mArg.attachments;
      if (atts && atts.length) {
        for (var i = 0; i < atts.length; i++) {
          var a = atts[i];
          var t = String((a && a.type) || '').toLowerCase();
          if (a && a.isPassed !== true && /work|exam|homework|test|quiz/.test(t)) return true;
        }
      }
    } catch (e) {}
    return false;
  }
  function handleSkipChapter() {
    var st = chapterTaskState();
    if (!st) return false;
    // 还有没看完的视频 → 干活
    if (st.videoUnfinished > 0) { skipPosted = false; return false; }
    // 视频看完了。开了自动答题时：
    //   · num=0 页只列当前任务点，看不到后面的测验 → 先去 num=1 看一眼（没测验会在那儿被跳过）
    //   · num=1 上还有未完成任务 → 交给测验处理器，别自作主张跳章
    if (S.autoTest !== false) {
      var num = currentTaskPoint();
      if (num === '0') {
        // 修复：当前页自己就有作业/测验时，别再跳到 num=1（那页是"暂无内容"），
        // 否则测验 iframe 刚渲染好就被导航掉，App 永远卡在"看课已暂停"。
        if (hasWorkTaskHere()) return false;
        if (skipPosted) return true;
        skipPosted = true;
        post('chapter-skip', { reason: 'goto-quiz', videos: st.videos, other: st.otherUnfinished });
        if (realHidden()) { pendingTaskPoint = true; return true; } // 后台先记账
        nextTaskPoint();
        return true;
      }
      if (st.otherUnfinished > 0) return false;
    }
    if (skipPosted) return true;
    skipPosted = true;
    post('chapter-skip', {
      videos: st.videos,
      reason: st.videos ? 'video-done' : 'no-video',
      other: st.otherUnfinished,
    });
    post('video-ended', { src: 'skip' });
    return true;
  }

  /** 当前是本章第几个任务点（cards 页 URL 的 num 参数） */
  function currentTaskPoint() {
    try {
      var m = /[?&]num=(\d+)/.exec(location.href);
      return m ? m[1] : '0';
    } catch (e) { return '0'; }
  }

  /** 切到下一个任务点（章节测验通常就是 num=1） */
  function nextTaskPoint() {
    try {
      try { flushRemoteLogs(); } catch (e) {}
      var n = (parseInt(currentTaskPoint(), 10) || 0) + 1;
      if (/[?&]num=\d+/.test(location.href)) {
        location.href = location.href.replace(/([?&]num=)\d+/, '$1' + n);
      } else {
        location.href = location.href + (location.href.indexOf('?') >= 0 ? '&' : '?') + 'num=' + n;
      }
    } catch (e) { post('error', { where: 'nextTaskPoint', msg: String(e).slice(0, 60) }); }
  }

  // ════════════════ 测验角色（章节测验 / 作业：整卷自动作答）════════════════
  // 题干被超星用"字形置换"字体加密（HTML 里是乱码，靠内嵌字体渲染成正确文字），
  // 所以先用 fontdec.js 还原文字，再逐题问 AI、点选项、最后点提交。选择器取自 OCS。
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function quizDoc() {
    try {
      var hasQ = document.querySelector('.TiMu, .questionLi');
      if (!hasQ) return null;
      // 修复：章节测验的题目常在 ananas/modules/work/index.html 这个嵌套帧里，
      // 提交按钮可能在父帧；旧判断只认 work/doHomeWorkNew 路径，识别不到就卡住。
      var isWork = /work\/(doHomeWorkNew|dowork|selectWorkQuestion|doWork)|ananas\/modules\/work|mycourse\/work/i.test(location.href);
      if (!isWork && !document.querySelector('.btnSubmit, [onclick*="btnBlueSubmit"]')) return null;
      return document;
    } catch (e) { return null; }
  }

  /** 同源父帧的 document（章节测验模块帧的提交按钮/函数可能在父帧） */
  function parentDocOf(doc) {
    try {
      var w = doc && doc.defaultView;
      if (w && w.parent && w.parent !== w && w.parent.document) return w.parent.document;
    } catch (e) {}
    return null;
  }
  /** 先在当前帧找，再去同源父帧找 */
  function qsel(doc, selector) {
    try {
      var el = doc.querySelector(selector);
      if (el) return el;
      var p = parentDocOf(doc);
      if (p) return p.querySelector(selector);
    } catch (e) {}
    return null;
  }

  var _refTable = null, _refTried = false;
  async function refTable() {
    if (_refTable || _refTried) return _refTable;
    _refTried = true;
    try {
      if (!window.MyJLBTCWatch || !MyJLBTCWatch.fontTable) return null;
      var b64 = '', i = 0, chunk = '';
      do {
        chunk = MyJLBTCWatch.fontTable(String(i++));
        if (chunk) b64 += chunk;
      } while (chunk && i < 40);
      if (!b64) return null;
      var raw = window.atob(b64), bytes = new Uint8Array(raw.length);
      for (var j = 0; j < raw.length; j++) bytes[j] = raw.charCodeAt(j);
      _refTable = MYJLBTC_FONTDEC.parseRefTable(bytes.buffer);
      post('font-table', { kb: Math.round(raw.length / 1024) });
    } catch (e) {
      post('error', { where: 'refTable', msg: String(e).slice(0, 80) });
    }
    return _refTable;
  }

  /** 把本帧里被加密的文字就地还原（没有加密字体时直接返回 true） */
  async function decryptQuizText(doc) {
    try {
      if (!window.MYJLBTC_FONTDEC) return false;
      var buf = MYJLBTC_FONTDEC.extractFontFromStyle(doc, 'font-cxsecret');
      var els = Array.prototype.slice.call(doc.querySelectorAll('.font-cxsecret'));
      if (!buf || !els.length) return true;
      var table = await refTable();
      if (!table) return false;
      var t0 = Date.now();
      var r = await MYJLBTC_FONTDEC.crackFont(buf, MYJLBTC_FONTDEC.collectChars(els), table);
      MYJLBTC_FONTDEC.decryptElements(els, r.map);
      els.forEach(function (e) { try { e.classList.remove('font-cxsecret'); } catch (x) {} });
      var low = r.details.filter(function (d) { return d.margin < 0.3; });
      post('quiz-decrypted', { n: r.count, low: low.length, ms: Date.now() - t0 });
      return true;
    } catch (e) {
      post('error', { where: 'decrypt', msg: String(e).slice(0, 80) });
      return false;
    }
  }

  function quizQuestions(doc) {
    var list = [];
    var nodes = doc.querySelectorAll('.TiMu');
    if (!nodes.length) nodes = doc.querySelectorAll('.questionLi');
    Array.prototype.forEach.call(nodes, function (q, qi) {
      var typeEl = q.querySelector('.newZy_TItle');
      var type = typeEl ? (typeEl.innerText || '').trim() : '';
      var titleEl = q.querySelector('.Zy_TItle .fontLabel') || q.querySelector('.Zy_TItle') || q.querySelector('h3');
      var title = ((titleEl && titleEl.innerText) || '').replace(/\s+/g, ' ').trim();
      title = title.replace(/^【[^】]*】\s*/, '');
      var opts = [];
      var lis = q.querySelectorAll('ul.Zy_ulTop li');
      if (!lis.length) lis = q.querySelectorAll('.answerBg .answer_p');
      Array.prototype.forEach.call(lis, function (li) {
        var a = li.querySelector('a.after') || li.querySelector('a');
        var t = a ? ((a.innerText || '') + '') : '';
        if (!t.trim()) t = (li.innerText || '').replace(/^[A-Za-z]\s*/, '');
        opts.push({ el: li, text: t.replace(/\s+/g, ' ').trim() });
      });
      if (opts.length) list.push({ i: qi, type: type, title: title, options: opts });
    });
    return list;
  }

  /** 从 AI 回复里取出若干选项序号（多选：0,2 / A、C；单选：2 / B） */
  function pickIndices(answer, count) {
    var out = [], seen = {};
    var text = String(answer || '').replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30); });
    var marked = /(?:答案|answer)\s*[:：是为]?\s*([0-9A-Za-z][0-9A-Za-z,，、\s]*)/i.exec(text);
    var scope = marked ? marked[1] : text;
    // 连续字母（如 "ABCD"）优先按选项字母拆开；先处理，别被下面的英文单词过滤吃掉
    var compact = scope.replace(/[\s,，、;；]+/g, '').toUpperCase();
    if (/^[A-Z]+$/.test(compact) && compact.length <= count) {
      var allIn = true;
      for (var c = 0; c < compact.length; c++) {
        var ci = compact.charCodeAt(c) - 65;
        if (ci < 0 || ci >= count) { allIn = false; break; }
      }
      if (allIn) {
        for (var c2 = 0; c2 < compact.length; c2++) {
          var ii = compact.charCodeAt(c2) - 65;
          if (!seen[ii]) { seen[ii] = 1; out.push(ii); }
        }
        return out.sort(function (a, b) { return a - b; });
      }
    }
    var nums = scope.match(/[0-9]+/g) || [];
    for (var i = 0; i < nums.length; i++) {
      var v = parseInt(nums[i], 10);
      if (v >= 0 && v < count && !seen[v]) { seen[v] = 1; out.push(v); }
    }
    if (!out.length) {
      var letters = scope.replace(/[a-zA-Z]{2,}/g, '').match(/[A-Za-z]/g) || [];
      for (var k = 0; k < letters.length; k++) {
        var idx = letters[k].toUpperCase().charCodeAt(0) - 65;
        if (idx >= 0 && idx < count && !seen[idx]) { seen[idx] = 1; out.push(idx); }
      }
    }
    return out.sort(function (a, b) { return a - b; });
  }

  var quizRunning = false, quizDone = false, quizEmptyTries = 0;
  var quizClaimId = 'q' + Date.now() + '_' + Math.floor(Math.random() * 1e6);

  /**
   * 本次测验的"页身份"。
   * 为什么需要它：交卷走的是**表单 POST**（页面整页跳转），跳转后这一帧的 JS
   * 从头初始化，交卷那段的 `await sleep(7000)` 和随后的 `post('quiz-done')`
   * 会被整段掐死 —— 应用侧永远等不到"测验完成"，就一直卡着不切下一节（真机踩过）。
   * 所以交卷前把身份写进 sessionStorage，跳转回来再认出"这页是刚交过的那份"。
   */
  function quizPageKey() {
    try {
      var u = location.href || '';
      var m = /(?:workId|jobid|chapterId|knowledgeid|workid)[=/](\d+)/i.exec(u);
      if (m) return 'k' + m[1];
      return 'u' + u.replace(/[?&](_dc|t|time)=\d+/gi, '').slice(0, 140);
    } catch (e) { return 'x'; }
  }

  function markQuizSubmitted() {
    try { sessionStorage.setItem('__myjlbtcQuizSubmitted', quizPageKey()); } catch (e) {}
  }

  /** 本页 = 刚交过卷的那份测验？还能作答就不算（别把没交上去的卷当交过了） */
  function quizAlreadySubmittedHere() {
    try {
      var k = sessionStorage.getItem('__myjlbtcQuizSubmitted') || '';
      if (!k || k !== quizPageKey()) return false;
      if (document.querySelector('.btnSubmit, [onclick*="btnBlueSubmit"]')) return false;
      return true;
    } catch (e) { return false; }
  }

  /** 同一份测验可能被加载出多个帧（重复导航），只让一个实例作答，免得互相取消答案 */
  function claimQuiz() {
    try {
      var top = window.top;
      var c = top.__MYJLBTC_QUIZ_CLAIM__;
      var now = Date.now();
      // 修复：锁只对同一份测验生效，过期 12 秒（持有者每秒心跳续期）；持有帧崩了不白等
      var pageKey = quizPageKey();
      if (c && c.id !== quizClaimId && c.key === pageKey && now - c.t < 12000) return false;
      top.__MYJLBTC_QUIZ_CLAIM__ = { id: quizClaimId, t: now, key: pageKey };
      return true;
    } catch (e) { return true; }
  }
  function beatQuiz() {
    try {
      var top = window.top;
      var c = top.__MYJLBTC_QUIZ_CLAIM__;
      if (c && c.id === quizClaimId) c.t = Date.now();
    } catch (e) {}
  }

  async function handleQuizPage() {
    var doc = quizDoc();
    if (!doc) return false;
    if (quizDone || quizRunning) return true;
    if (!claimQuiz()) return true;
    if (S.autoTest === false) {
      if (!quizDone) { quizDone = true; post('quiz-manual', {}); }
      return true;
    }
    quizRunning = true;
    try {
      var dec = await decryptQuizText(doc);
      var qs = quizQuestions(doc);
      if (!qs.length) {
        // 修复：以前这里直接 quizDone = true 什么事件都不发，App 会永远停在测验态。
        // 可能是页面还在渲染，也可能是整卷只有填空/简答这类无选项题（脚本只认选择题）。
        // 先等三次 tick 再放弃；放弃时补发 quiz-give-up + quiz-done，让 App 推进下一节。
        quizEmptyTries++;
        post('frame', { url: '', catalog: false, content: true, isTop: window.top === window, quiz: true, quizEmpty: quizEmptyTries });
        if (quizEmptyTries < 4) return true;
        post('quiz-give-up', { n: 0, skipped: 0, reason: 'no-choice' });
        post('quiz-done', { answered: 0, skipped: 0, score: '', reason: 'no-choice' });
        quizDone = true;
        return true;
      }
      quizEmptyTries = 0;
      post('quiz-start', { n: qs.length, decrypted: dec });

      var answered = 0, skipped = 0;
      // 测验期间每秒刷一次进度（用户要求：测验按秒，看视频按分钟）
      var tickTimer = setInterval(function () {
        try { beatQuiz(); post('quiz-tick', { i: answered, n: qs.length }); } catch (e) {}
      }, 1000);
      beatQuiz();
      for (var i = 0; i < qs.length; i++) {
        beatQuiz();
        var q = qs[i];
        var isMulti = /多选/.test(q.type);
        // 填空/简答/论述这类没有选项的，先不碰（不在本次范围）
        if (!isMulti && /填空|简答|论述|计算|其他/.test(q.type)) { skipped++; continue; }
        post('quiz-ask', { i: i + 1, n: qs.length, type: q.type });
        var ans = await askApp({
          kind: isMulti ? 'work-multi' : 'work',
          title: q.title,
          options: q.options.map(function (o) { return o.text; }),
        }, 330000);
        var picks = pickIndices(ans, q.options.length);
        post('quiz-picks', { i: i + 1, ans: String(ans).slice(0, 12), picks: picks.join(','), opts: q.options.length });
        for (var k = 0; k < picks.length; k++) {
          var opt = q.options[picks[k]];
          // addChoice 是"切换"：已选中的再点一次会取消，重复帧/重跑都会把答案点掉
          var mark = opt.el.querySelector('.num_option');
          if (mark && mark.classList && mark.classList.contains('check_answer')) continue;
          try { opt.el.click(); } catch (e) {}
          await sleep(250);
          if (mark && mark.classList && !mark.classList.contains('check_answer')) {
            post('quiz-click-miss', { i: i + 1, k: picks[k] });
          }
        }
        if (picks.length) answered++;
        post('quiz-answer', { i: i + 1, n: qs.length, pick: picks.join(','), clicked: picks.length });
        await sleep(150);
      }

      if (!answered) {
        // 修复：只发 quiz-give-up 时 App 不会推进下一节；补发 quiz-done 让它继续刷
        post('quiz-give-up', { n: qs.length, skipped: skipped });
        post('quiz-done', { answered: 0, skipped: skipped, score: '' });
        quizDone = true;
        return true;
      }

      var submit = qsel(doc, 'a.btnSubmit') || qsel(doc, '[onclick*="btnBlueSubmit"]');
      if (submit) {
        markQuizSubmitted(); // 先落盘再交卷：跳转后靠它补报"已完成"
        post('quiz-submit', { answered: answered, skipped: skipped });
        // 先走页面自己的提交链（会先打 /work/validate 再交卷）；它有时会在
        // toadd 那一步静默结束（无头 WebView 里 alert 被吞、jQuery 回调异常），
        // 所以下面还有一步"直接调 confirmSubmitWork"的兜底。
        var pageWin = doc.defaultView;
        var pageFn = pageWin && pageWin.btnBlueSubmit;
        if (typeof pageFn !== 'function') {
          try {
            var pd0 = parentDocOf(doc);
            if (pd0 && pd0.defaultView && typeof pd0.defaultView.btnBlueSubmit === 'function') {
              pageWin = pd0.defaultView;
              pageFn = pageWin.btnBlueSubmit;
            }
          } catch (e) {}
        }
        if (typeof pageFn === 'function') {
          try { pageFn.call(pageWin); } catch (e) { post('quiz-submit-call', { err: String(e).slice(0, 90) }); }
        } else {
          try { submit.click(); } catch (e) {}
        }
        // 有漏答的题时页面会弹确认框（#workpop：提示 + 提交/取消），点它的"提交"才真的交卷
        await sleep(1500);
        try {
          var pop = qsel(doc, '#workpop');
          var shown = pop && (pop.style.display !== 'none') && pop.offsetParent !== null;
          post('quiz-pop', { shown: !!shown });
          if (shown) {
            var okBtn = null;
            Array.prototype.forEach.call(pop.querySelectorAll('a,button'), function (b) {
              if (!okBtn && (b.innerText || '').trim() === '提交') okBtn = b;
            });
            if (okBtn) { post('quiz-confirm', {}); okBtn.click(); }
          }
        } catch (e) {}
        // 兜底：直接调页面自己的 confirmSubmitWork()（真正 POST addStudentWorkNewWeb 的那个），
        // 内部 submitLock 保证与上面的链路重复调用也安全。
        await sleep(2500);
        try {
          var w3 = doc.defaultView;
          do {
            if (w3 && typeof w3.confirmSubmitWork === 'function') break;
            if (w3 && w3.parent && w3.parent !== w3) {
              try { if (w3.parent.document) { w3 = w3.parent; continue; } } catch (e) {}
            }
            w3 = null;
          } while (false);
          var w3doc = (w3 && (w3.document || doc)) || doc;
          var ids = [];
          for (var qi = 0; qi < qs.length; qi++) {
            var firstLi = qs[qi].options[0] && qs[qi].options[0].el;
            var qid = firstLi && firstLi.getAttribute ? firstLi.getAttribute('qid') : '';
            if (qid) ids.push(qid);
          }
          var awb = qsel(doc, '#answerwqbid');
          if (awb && ids.length) awb.value = ids.join(',') + ',';
          var pf = qsel(doc, '#pyFlag');
          if (pf) pf.value = '';
          if (typeof w3.confirmSubmitWork === 'function') {
            w3.confirmSubmitWork();
            post('quiz-submit-direct', { qids: ids.length });
          }
        } catch (e) {
          post('quiz-submit-direct', { err: String((e && e.message) || e).slice(0, 90) });
        }
        await sleep(7000);
        // 提交后页面会刷新成结果页，尽量把分数捞出来给通知用
        var score = '';
        try {
          var pdoc = parentDocOf(doc) || doc;
          var allText = ((doc.body && doc.body.innerText) || '') + ' ' +
            (pdoc !== doc && pdoc.body ? (pdoc.body.innerText || '') : '');
          var m = /(?:得分|成绩)[^0-9]{0,6}([0-9.]+)/.exec(allText.replace(/\s+/g, ' '));
          if (m) score = m[1];
          var se = qsel(doc, '.score, .CeYan_score, .workScore');
          if (!score && se) score = (se.innerText || '').replace(/\s+/g, ' ').slice(0, 12);
        } catch (e) {}
        post('quiz-done', { answered: answered, skipped: skipped, score: score });
      } else {
        post('quiz-no-submit', {});
      }
      quizDone = true;
    } catch (e) {
      post('error', { where: 'quiz', msg: String(e).slice(0, 100) });
    } finally {
      if (typeof tickTimer !== 'undefined' && tickTimer) clearInterval(tickTimer);
      quizRunning = false;
    }
    return true;
  }

  async function tick() {
    // 测验/弹题期间：通知主帧跳过探针，并定期发 frame 事件重置 App 的卡死计时器
    try { announceBusy(); } catch (e) {}
    try { announceQuiz(); } catch (e) {}
    // 交卷后的结果页：补报一次"测验完成"，把推进信号交给应用侧
    if (!quizDone && quizAlreadySubmittedHere()) {
      quizDone = true;
      post('quiz-done', { resumed: true, answered: 0, skipped: 0, score: '' });
      return;
    }
    if (!realHidden() && pendingTaskPoint) { // 回到可见：把欠的"切下一个任务点"补上
      pendingTaskPoint = false;
      nextTaskPoint();
      return;
    }
    if (handleFace()) return;
    if (await handleQuiz()) return;        // 视频内弹题
    if (await handleQuizPage()) return;    // 章节测验整卷
    // 空章判断要在 handleVideos 之前：卡片帧里常有个 0/0 的空 video 元素，
    // 它会让 handleVideos 直接 return，跳过判断就永远轮不到（真机踩过）。
    if (handleSkipChapter()) return;
    if (handleVideos()) return;
    if (handleReader()) return;
    tickCatalog();
  }

  post('frame', {
    url: (location.href || '').slice(0, 90),
    catalog: hasCatalogNow(),
    content: hasContent(),
    isTop: window.top === window,
  });
  try {
    remoteLog('boot', {
      url: (location.href || '').slice(0, 240),
      title: (document.title || '').slice(0, 80),
      isTop: window.top === window,
    });
  } catch (e) {}
  // 诊断快照：把各帧 URL / DOM 计数 / 视频状态 / 测验状态发到本机日志服务。
  // 刚加载时额外抓两次（测验模块帧可能两秒就被导航掉），之后每 2 秒一次。
  function snapNow() {
    try {
      remoteLog('snap', {
        url: (location.href || '').slice(0, 240),
        title: (document.title || '').slice(0, 80),
        top: window.top === window,
        TiMu: document.querySelectorAll('.TiMu').length,
        questionLi: document.querySelectorAll('.questionLi').length,
        btnSubmit: document.querySelectorAll('.btnSubmit, [onclick*="btnBlueSubmit"]').length,
        videoQuiz: document.querySelectorAll('.ans-videoquiz').length,
        attachCt: document.querySelectorAll('.ans-attach-ct').length,
        chapterItem: document.querySelectorAll('.chapter_item').length,
        workpop: document.querySelectorAll('#workpop').length,
        workHere: hasWorkTaskHere ? hasWorkTaskHere() : false,
        bodyText: ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').slice(0, 240),
        nodes: document.getElementsByTagName('*').length,
        videos: videoEls().map(function (v) {
          return {
            t: Math.floor(v.currentTime || 0),
            d: Math.floor(v.duration || 0),
            paused: !!v.paused,
            ended: !!v.ended,
            muted: !!v.muted,
            vol: v.volume,
          };
        }),
        iframes: Array.prototype.slice.call(document.querySelectorAll('iframe'), 0, 8).map(function (f) {
          return (f.src || '').slice(0, 140);
        }),
        quiz: { running: quizRunning, done: quizDone, empty: quizEmptyTries },
        claim: (function () {
          try { return window.top === window ? (window.__MYJLBTC_QUIZ_CLAIM__ || null) : null; } catch (e) { return null; }
        })(),
        hasCatalog: hasCatalogNow(),
        content: hasContent(),
        hidden: document.hidden,
      });
    } catch (e) {}
  }
  snapNow();
  setTimeout(snapNow, 500);
  setTimeout(snapNow, 1500);
  setInterval(snapNow, 2000);
  // 页面从隐藏恢复可见（切后台回来/息屏唤醒）→ 立刻续播一次
  try {
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) {
        try {
          // 修复：弹题/人脸验证时不要抢着播，等用户或 AI 处理完
          if (document.querySelector('.ans-videoquiz, .chapterVideoFaceMaskDiv')) return;
        } catch (e) {}
        videoEls().forEach(function (v) {
          try {
            if (!v.ended && v.paused) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
          } catch (e) {}
        });
      }
    });
  } catch (e) {}

  setInterval(function () { tick().catch(function (e) { post('error', { where: 'tick', msg: String(e) }); }); }, 3000);
  tick();
})();
