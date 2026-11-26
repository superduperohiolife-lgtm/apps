/**
 * English Field Action 配信用 Web App
 * - 非公開 Drive フォルダ（FOLDER_ID）にある読み原稿（.txt／Googleドキュメント）を返す
 * - 原稿を Cloud Text-to-Speech（米英語・男性）で読み上げ音声にし、語ごとの時刻と一緒に返す
 * - 生成した音声と時刻はフォルダ内の「_tts_cache」に保存し、原稿が変わるまで再利用する
 * - ログイン：ID とパスワードの SHA-256 を Script Properties で照合し、端末には署名つきトークンを渡す
 *
 * Script Properties（コード・リポジトリには書かない）
 *   FOLDER_ID        読み原稿を置くフォルダの ID
 *   LOGIN_ID         ログイン ID
 *   LOGIN_PW_SHA256  パスワードの SHA-256（16進・小文字）
 *   TTS_API_KEY      任意。Cloud Text-to-Speech の API キー。無ければ、このスクリプトに紐付けた
 *                    GCP プロジェクトの権限（OAuth、cloud-platform スコープ）で呼ぶ（キー不要・推奨）
 *   TTS_VOICE        任意。既定は en-US-Wavenet-D（米英語・男性）
 *   TOKEN_SECRET     自動で作られる（トークンの署名用）。消すと全端末が再ログインになる
 *
 * デプロイ：ウェブアプリ（次のユーザーとして実行：自分／アクセスできるユーザー：全員）
 * データは POST でしか返さない。ログイン以外の要求はすべてトークンを確認する
 */
var CODE_VER = 1;                       // 音声の作り方を変えたら上げる（キャッシュを作り直す）
var DEFAULT_VOICE = 'en-US-Wavenet-D';
var SSML_MAX = 4500;                    // 1リクエストの上限 5000 バイトに余裕を持たせる
var LOCK_MAX_FAIL = 10;                 // この回数失敗したらログインを止める
var LOCK_SEC = 900;                     // 止める時間（秒）。失敗のたびに延びる
var CACHE_FOLDER = '_tts_cache';
var ABBR = /^(mr|mrs|ms|dr|st|no|vs|etc|inc|ltd|co|jr|sr|u\.s|e\.g|i\.e|approx|fig)\.$/i;

function doGet() {
  return json_({ ok: true }); // 疎通確認のみ
}

function doPost(e) {
  var out;
  try {
    var b = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (b.action === 'login') {
      out = login_(b);
    } else {
      verifyToken_(b.token);
      if (b.action === 'list') out = { items: listScripts_() };
      else if (b.action === 'data') out = getData_(b.id);
      else if (b.action === 'audio') out = getAudio_(b.id, b.ver);
      else if (b.action === 'ping') out = { ok: true };
      else throw new Error('bad action');
    }
  } catch (err) {
    out = { error: String((err && err.message) || err) };
  }
  return json_(out);
}

/* ---------- ログイン ---------- */
function login_(b) {
  var cache = CacheService.getScriptCache();
  var fails = Number(cache.get('loginFails') || 0);
  if (fails >= LOCK_MAX_FAIL) throw new Error('locked');
  Utilities.sleep(800); // 総当たりを遅らせる
  var p = props_();
  var wantId = p.getProperty('LOGIN_ID') || '';
  var wantPw = (p.getProperty('LOGIN_PW_SHA256') || '').toLowerCase();
  if (!wantId || !wantPw) throw new Error('login not configured');
  var ok = safeEq_(String(b.id || ''), wantId) & safeEq_(sha256Hex_(String(b.pw || '')), wantPw);
  if (!ok) {
    cache.put('loginFails', String(fails + 1), LOCK_SEC);
    throw new Error('login failed');
  }
  cache.remove('loginFails');
  var payload = b64url_(JSON.stringify({ d: String(b.device || '').slice(0, 64), t: Date.now() }));
  return { token: payload + '.' + sign_(payload) };
}

function verifyToken_(tok) {
  var m = /^([\w-]+)\.([\w-]+)$/.exec(String(tok || ''));
  if (!m || !safeEq_(sign_(m[1]), m[2])) throw new Error('auth');
}

// 全端末のログインを取り消す（エディタから実行）。次に使う時、各端末で再ログインが要る
function revokeAllDevices() {
  props_().deleteProperty('TOKEN_SECRET');
}

function secret_() {
  var p = props_(), s = p.getProperty('TOKEN_SECRET');
  if (s) return s;
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    s = p.getProperty('TOKEN_SECRET');
    if (!s) {
      s = Utilities.getUuid() + Utilities.getUuid();
      p.setProperty('TOKEN_SECRET', s);
    }
  } finally {
    lock.releaseLock();
  }
  return s;
}

function sign_(v) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(v, secret_())).replace(/=+$/, '');
}

/* ---------- 原稿一覧 ---------- */
function listScripts_() {
  var it = folder_().getFiles(), out = [];
  while (it.hasNext()) {
    var f = it.next();
    if (f.isTrashed() || !isScript_(f)) continue;
    out.push({ id: f.getId(), title: f.getName().replace(/\.(txt|md)$/i, ''), updated: f.getLastUpdated().getTime() });
  }
  out.sort(function (a, b) { return b.updated - a.updated; });
  return out;
}

function isScript_(f) {
  var mt = f.getMimeType();
  return mt === MimeType.GOOGLE_DOCS || mt === MimeType.PLAIN_TEXT || /\.(txt|md)$/i.test(f.getName());
}

// 指定フォルダ直下の原稿だけを読む（他の Drive ファイルは ID が分かっても読ませない）
function scriptFile_(id) {
  if (!/^[\w-]{10,}$/.test(String(id || ''))) throw new Error('bad id');
  var f = DriveApp.getFileById(id), fid = folder_().getId(), ps = f.getParents(), inside = false;
  while (ps.hasNext()) if (ps.next().getId() === fid) inside = true;
  if (!inside || f.isTrashed() || !isScript_(f)) throw new Error('not found');
  return f;
}

function readText_(f) {
  if (f.getMimeType() === MimeType.GOOGLE_DOCS) return DocumentApp.openById(f.getId()).getBody().getText();
  return f.getBlob().getDataAsString('UTF-8');
}

/* ---------- スクリプト＋語の時刻 ---------- */
function getData_(id) {
  var f = scriptFile_(id);
  var text = readText_(f), voice = voice_();
  var ver = sha256Hex_(CODE_VER + '|' + voice + '|' + text).slice(0, 16);
  var cf = cacheFolder_(), cached = fileByName_(cf, id + '_' + ver + '.json');
  if (cached) return JSON.parse(cached.getBlob().getDataAsString('UTF-8'));
  var built = build_(text, voice);
  var data = { id: id, ver: ver, title: built.title || f.getName().replace(/\.(txt|md)$/i, ''),
               voice: voice, duration: built.duration, sections: built.sections };
  // 古いキャッシュ（同じ原稿の旧版）はゴミ箱へ
  var it = cf.getFiles();
  while (it.hasNext()) {
    var o = it.next();
    if (o.getName().indexOf(id + '_') === 0) o.setTrashed(true);
  }
  cf.createFile(Utilities.newBlob(built.mp3, 'audio/mpeg', id + '_' + ver + '.mp3'));
  cf.createFile(Utilities.newBlob(JSON.stringify(data), 'application/json', id + '_' + ver + '.json'));
  return data;
}

function getAudio_(id, ver) {
  if (!/^[0-9a-f]{16}$/.test(String(ver || ''))) throw new Error('bad ver');
  var name = String(id) + '_' + ver + '.mp3', f = fileByName_(cacheFolder_(), name);
  if (!f) {
    getData_(id); // 作り直し（原稿が変わっていれば ver が変わるので、古い ver は not found）
    f = fileByName_(cacheFolder_(), name);
    if (!f) throw new Error('stale');
  }
  return { mime: 'audio/mpeg', b64: Utilities.base64Encode(f.getBlob().getBytes()) };
}

/**
 * 原稿 → 表示用の構造と音声
 * - 「[ … ]」だけの行は見出し（読まない）。1行目が見出しの前にあり空行で区切られていれば文書タイトル（読まない）
 * - 空行で段落、段落を文に分けて表示の1行にする
 * - 各語の前に <mark> を入れて合成し、マークの時刻を語の開始時刻にする
 */
function build_(text, voice) {
  var doc = parse_(text);
  var words = [];   // {txt, s, l}
  var sections = doc.sections.map(function (sec) {
    return { title: sec.title, lines: [] };
  });
  // 段落ごとの SSML を作り、上限内でまとめて1リクエストにする
  var units = [];   // {ssml, first, last}
  doc.sections.forEach(function (sec, si) {
    sec.paras.forEach(function (para, pi) {
      var pieces = [];
      para.forEach(function (sent) {
        var li = sections[si].lines.length;
        sections[si].lines.push({ w: [] });
        var s = sent.map(function (w) {
          var k = words.length;
          words.push({ txt: w, s: si, l: li });
          return '<mark name="' + k + '"/>' + esc_(w);
        }).join(' ');
        pieces.push({ ssml: s, first: words.length - sent.length, last: words.length - 1 });
      });
      var lead = pi === 0 && si > 0 ? '<break time="900ms"/>' : '<break time="350ms"/>';
      // 段落が長すぎる時は文ごとに分ける
      var whole = { ssml: lead + pieces.map(function (x) { return x.ssml; }).join(' '),
                    first: pieces[0].first, last: pieces[pieces.length - 1].last };
      if (bytes_(whole.ssml) <= SSML_MAX) units.push(whole);
      else pieces.forEach(function (x) { splitLong_(x, words).forEach(function (u) { units.push(u); }); });
    });
  });
  var chunks = [], cur = null;
  units.forEach(function (u) {
    if (cur && bytes_(cur.ssml + u.ssml) + 40 <= SSML_MAX) {
      cur.ssml += u.ssml; cur.last = u.last;
    } else {
      cur = { ssml: u.ssml, first: u.first, last: u.last };
      chunks.push(cur);
    }
  });
  // 合成（10件ずつ並列）
  var results = [];
  for (var i = 0; i < chunks.length; i += 10) {
    results = results.concat(synthAll_(chunks.slice(i, i + 10), voice));
  }
  // MP3 をつなぎ、フレーム数から各チャンクの開始位置を求めて、語の時刻を全体の時刻にする
  var mp3 = [], offset = 0;
  results.forEach(function (r, ci) {
    var c = chunks[ci], m = mp3Scan_(r.bytes);
    for (var j = m.start; j < m.end; j++) mp3.push(r.bytes[j]);
    var times = {};
    (r.timepoints || []).forEach(function (tp) { times[tp.markName] = Number(tp.timeSeconds); });
    fillTimes_(words, c.first, c.last, times, offset, offset + m.sec);
    offset += m.sec;
  });
  words.forEach(function (w) {
    sections[w.s].lines[w.l].w.push([w.txt, Math.round(w.t * 1000) / 1000]);
  });
  var secs = sections.filter(function (s) { return s.lines.length; });
  return { title: doc.title, duration: Math.round(offset * 1000) / 1000, sections: secs, mp3: mp3 };
}

function splitLong_(piece, words) {
  // 1文が上限を超える時だけ、語の単位で分ける
  if (bytes_(piece.ssml) <= SSML_MAX) return [piece];
  var out = [], cur = null;
  for (var k = piece.first; k <= piece.last; k++) {
    var s = '<mark name="' + k + '"/>' + esc_(words[k].txt) + ' ';
    if (cur && bytes_(cur.ssml + s) <= SSML_MAX) { cur.ssml += s; cur.last = k; }
    else { cur = { ssml: s, first: k, last: k }; out.push(cur); }
  }
  return out;
}

// マークの時刻が欠けた語は、前後の分かっている時刻から語数で按分する
function fillTimes_(words, first, last, times, t0, t1) {
  var known = [];
  for (var k = first; k <= last; k++) {
    if (times.hasOwnProperty(String(k)) && isFinite(times[k])) known.push([k, t0 + times[k]]);
  }
  var pts = [[first - 1, t0]].concat(known).concat([[last + 1, t1]]);
  for (var a = 0; a < pts.length - 1; a++) {
    var k0 = pts[a][0], v0 = pts[a][1], k1 = pts[a + 1][0], v1 = Math.max(pts[a + 1][1], v0);
    if (k0 >= first) words[k0].t = v0;
    for (var x = k0 + 1; x < k1; x++) words[x].t = v0 + (v1 - v0) * (x - k0) / (k1 - k0);
  }
  for (var y = first + 1; y <= last; y++) if (words[y].t < words[y - 1].t) words[y].t = words[y - 1].t;
}

function parse_(text) {
  var lines = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  var head = /^\s*\[(.+?)\]\s*$/;
  var title = '', start = 0;
  var nz = [];
  for (var i = 0; i < lines.length && nz.length < 2; i++) if (lines[i].trim()) nz.push(i);
  if (nz.length === 2 && !head.test(lines[nz[0]]) && head.test(lines[nz[1]]) && nz[1] > nz[0] + 1) {
    title = lines[nz[0]].trim();
    start = nz[0] + 1;
  }
  var sections = [], sec = { title: '', paras: [] }, buf = [];
  sections.push(sec);
  var flush = function () {
    if (buf.length) { sec.paras.push(sentences_(buf.join(' '))); buf = []; }
  };
  for (var j = start; j < lines.length; j++) {
    var ln = lines[j], m = head.exec(ln);
    if (m) { flush(); sec = { title: m[1].trim(), paras: [] }; sections.push(sec); }
    else if (!ln.trim()) flush();
    else buf.push(ln.trim());
  }
  flush();
  return { title: title, sections: sections.filter(function (s) { return s.paras.length; }) };
}

// 語に分け、文末（. ! ? の後に大文字・数字・引用符が続く）で文を区切る。略語の後では区切らない
function sentences_(t) {
  var ws = t.split(/\s+/).filter(Boolean), out = [], cur = [];
  ws.forEach(function (w, i) {
    cur.push(w);
    var next = ws[i + 1];
    if (/[.!?]["'”’)\]]*$/.test(w) && !ABBR.test(w) && (!next || /^["'“‘(\[]?[A-Z0-9]/.test(next))) {
      out.push(cur); cur = [];
    }
  });
  if (cur.length) out.push(cur);
  return out;
}

// 認証：TTS_API_KEY があればそれを使い、なければ紐付けた GCP プロジェクトの権限（OAuth）で呼ぶ
function synthAll_(chunks, voice) {
  var key = props_().getProperty('TTS_API_KEY');
  var auth = key ? { 'X-Goog-Api-Key': key } : { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() };
  var reqs = chunks.map(function (c) {
    return {
      url: 'https://texttospeech.googleapis.com/v1beta1/text:synthesize',
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: auth,
      payload: JSON.stringify({
        input: { ssml: '<speak>' + c.ssml + '</speak>' },
        voice: { languageCode: 'en-US', name: voice },
        audioConfig: { audioEncoding: 'MP3' },
        enableTimePointing: ['SSML_MARK']
      })
    };
  });
  return UrlFetchApp.fetchAll(reqs).map(function (res) {
    var code = res.getResponseCode(), body = res.getContentText();
    if (code !== 200) throw new Error('TTS ' + code + ': ' + body.slice(0, 200));
    var j = JSON.parse(body);
    return { bytes: Utilities.base64Decode(j.audioContent), timepoints: j.timepoints || [] };
  });
}

/* ---------- MP3：ID3・Xing/Info フレームを除いた範囲と、再生時間（フレーム数から計算） ---------- */
var BR_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
var BR_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
var SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function mp3Scan_(b) {
  var n = b.length, i = 0, u = function (k) { return b[k] & 0xff; };
  if (n > 10 && u(0) === 0x49 && u(1) === 0x44 && u(2) === 0x33) {
    var sz = ((u(6) & 0x7f) << 21) | ((u(7) & 0x7f) << 14) | ((u(8) & 0x7f) << 7) | (u(9) & 0x7f);
    i = 10 + sz + ((u(5) & 0x10) ? 10 : 0);
  }
  var start = -1, end = i, samples = 0, rate = 0, first = true;
  while (i + 4 <= n) {
    if (u(i) !== 0xff || (u(i + 1) & 0xe0) !== 0xe0) { if (start >= 0) break; i++; continue; }
    var ver = (u(i + 1) >> 3) & 3, layer = (u(i + 1) >> 1) & 3;
    var bri = u(i + 2) >> 4, sri = (u(i + 2) >> 2) & 3, pad = (u(i + 2) >> 1) & 1;
    if (ver === 1 || layer !== 1 || bri === 0 || bri === 15 || sri === 3) { if (start >= 0) break; i++; continue; }
    var sr = SR[ver][sri], br = (ver === 3 ? BR_V1 : BR_V2)[bri] * 1000;
    var len = Math.floor((ver === 3 ? 144 : 72) * br / sr) + pad;
    if (i + len > n) break;
    if (first && isInfoFrame_(b, i, len)) { first = false; i += len; continue; }
    first = false;
    if (start < 0) start = i;
    samples += ver === 3 ? 1152 : 576; rate = sr; i += len; end = i;
  }
  if (start < 0) throw new Error('mp3 parse');
  return { start: start, end: end, sec: samples / rate };
}

function isInfoFrame_(b, i, len) {
  for (var k = i + 4; k < Math.min(i + 48, i + len - 4); k++) {
    var a = b[k] & 0xff, c = b[k + 1] & 0xff, d = b[k + 2] & 0xff, e = b[k + 3] & 0xff;
    if ((a === 0x58 && c === 0x69 && d === 0x6e && e === 0x67) || (a === 0x49 && c === 0x6e && d === 0x66 && e === 0x6f)) return true;
  }
  return false;
}

/* ---------- 共通 ---------- */
function props_() { return PropertiesService.getScriptProperties(); }
function voice_() { return props_().getProperty('TTS_VOICE') || DEFAULT_VOICE; }

function folder_() {
  var id = props_().getProperty('FOLDER_ID');
  if (!id) throw new Error('FOLDER_ID not set');
  return DriveApp.getFolderById(id);
}

function cacheFolder_() {
  var f = folder_(), it = f.getFoldersByName(CACHE_FOLDER);
  return it.hasNext() ? it.next() : f.createFolder(CACHE_FOLDER);
}

function fileByName_(folder, name) {
  var it = folder.getFilesByName(name);
  while (it.hasNext()) { var f = it.next(); if (!f.isTrashed()) return f; }
  return null;
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function esc_(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c];
  });
}

function bytes_(s) { return Utilities.newBlob(s).getBytes().length; }

function sha256Hex_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (x) { return ('0' + (x & 0xff).toString(16)).slice(-2); }).join('');
}

function b64url_(s) {
  return Utilities.base64EncodeWebSafe(s, Utilities.Charset.UTF_8).replace(/=+$/, '');
}

// 長さに関係なく同じ時間で比べる（一致位置から推測されないように）
function safeEq_(a, b) {
  a = String(a); b = String(b);
  var r = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) r |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return r === 0 ? 1 : 0;
}
