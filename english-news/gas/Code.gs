/**
 * English News 配信用 Web App
 * - Drive の非公開フォルダにある sNN.json（スクリプト＋和訳＋語注）と sNN.mp3（音声）を返す
 * - 一覧は index.json（put のたびに作り直す）を返すだけにして、回数が増えても軽く保つ
 * - 学習データ（登録した単語・判定・学習時間・再生位置・設定）を user.json に保存し、端末間で同期する
 * - 素材づくり用：フォルダ内の録画（動画）を分割して返す／作った sNN.json・sNN.mp3 を書き込む
 *   （PC を使わずに、Claude の作業環境から録画の取り込みと素材の配置をするため）
 * - フォルダIDは Script Properties「FOLDER_ID」に保持（コードに書かない）
 * - デプロイ：実行ユーザー＝自分／アクセスできるユーザー＝全員。URL自体を合鍵として扱い、公開リポジトリに書かない
 */
var CHUNK_MAX = 10 * 1024 * 1024; // 1回に返す最大バイト数（10MB）
var SID = /^s\d{2,3}$/;
var SFILE = /^(s\d{2,3})\.(json|mp3)$/;

function doGet(e) {
  var p = (e && e.parameter) || {};
  var out;
  try {
    var folder = folder_();
    if (p.action === 'list') {
      out = { sessions: getIndex_(folder) };
    } else if (p.action === 'reindex') {
      out = { sessions: buildIndex_(folder) };
    } else if (p.action === 'data' || p.action === 'audio') {
      if (!SID.test(p.id || '')) throw new Error('bad id');
      var f = fileByName_(folder, p.id + (p.action === 'data' ? '.json' : '.mp3'));
      if (!f) throw new Error('not found');
      var blob = f.getBlob();
      out = p.action === 'data'
        ? JSON.parse(blob.getDataAsString('UTF-8'))
        : { mime: 'audio/mpeg', b64: Utilities.base64Encode(blob.getBytes()) };
    } else if (p.action === 'user') {
      // 学習データをまるごと返す（確認用）
      var uf = fileByName_(folder, 'user.json');
      out = uf ? JSON.parse(uf.getBlob().getDataAsString('UTF-8')) : { rev: 0, items: {} };
    } else if (p.action === 'files') {
      // フォルダ内の全ファイル（ゴミ箱を除く）。新しい録画を探すため
      out = { files: listFiles_(folder) };
    } else if (p.action === 'chunk') {
      // 録画などを start バイト目から len バイトだけ返す（大きいファイルを分割して取り込むため）
      out = chunk_(folder, p.fileId, Number(p.start || 0), Number(p.len || CHUNK_MAX));
    } else {
      out = { ok: true };
    }
  } catch (err) {
    out = { error: String(err && err.message || err) };
  }
  return json_(out);
}

// 本文（JSON）:
//   {"action":"put","name":"s03.json","mime":"…","b64":"…"}  … sNN.json / sNN.mp3 の書き込み（同名の旧ファイルはゴミ箱へ）
//   {"action":"sync","since":<rev>,"changes":[{k,u,v},…]}       … 学習データの同期
function doPost(e) {
  var out;
  try {
    var b = JSON.parse(e.postData.contents);
    var folder = folder_();
    if (b.action === 'put') {
      if (!SFILE.test(b.name || '')) throw new Error('bad name');
      var olds = [], it = folder.getFilesByName(b.name);
      while (it.hasNext()) { var o = it.next(); if (!o.isTrashed()) olds.push(o); }
      var blob = Utilities.newBlob(Utilities.base64Decode(b.b64), b.mime || 'application/octet-stream', b.name);
      var nf = folder.createFile(blob);
      olds.forEach(function (o) { o.setName('old_' + Date.now() + '_' + b.name); o.setTrashed(true); });
      buildIndex_(folder);
      out = { ok: true, id: nf.getId(), size: nf.getSize(), replaced: olds.length };
    } else if (b.action === 'sync') {
      out = sync_(folder, b);
    } else {
      throw new Error('bad action');
    }
  } catch (err) {
    out = { error: String(err && err.message || err) };
  }
  return json_(out);
}

/* ---------- 学習データの同期 ----------
 * user.json = { rev: 数値, items: { キー: {k, u, v, rev} } }
 *   キーの例 … w:<語>（登録した単語）／t:<端末>:<日付>（学習秒数）／p:<回>（再生位置）／s:settings（設定）
 * 受け取った項目は、保存済みより u（端末側の更新時刻）が新しい時だけ採用し、rev を振る
 * 返すのは since より後に変わった項目だけ（since=0 なら全部）
 */
function sync_(folder, b) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var f = fileByName_(folder, 'user.json');
    var db = f ? JSON.parse(f.getBlob().getDataAsString('UTF-8')) : { rev: 0, items: {} };
    var changed = false;
    (b.changes || []).forEach(function (c) {
      if (!c || typeof c.k !== 'string' || !c.k || c.k.length > 300) return;
      var old = db.items[c.k];
      if (!old || Number(c.u || 0) > Number(old.u || 0)) {
        db.rev++;
        db.items[c.k] = { k: c.k, u: Number(c.u || 0), v: c.v, rev: db.rev };
        changed = true;
      }
    });
    if (changed) writeText_(folder, 'user.json', JSON.stringify(db));
    var since = Number(b.since || 0);
    if (since > db.rev) since = 0;
    var items = [];
    Object.keys(db.items).forEach(function (k) { if (db.items[k].rev > since) items.push(db.items[k]); });
    return { rev: db.rev, items: items, full: since === 0 };
  } finally {
    lock.releaseLock();
  }
}

/* ---------- 一覧（index.json） ---------- */
function getIndex_(folder) {
  var f = fileByName_(folder, 'index.json');
  if (f) {
    try { return JSON.parse(f.getBlob().getDataAsString('UTF-8')).sessions; } catch (e) {}
  }
  return buildIndex_(folder);
}

function buildIndex_(folder) {
  var files = folder.getFiles(), json = {}, mp3 = {};
  while (files.hasNext()) {
    var f = files.next();
    if (f.isTrashed()) continue;
    var m = SFILE.exec(f.getName());
    if (m) (m[2] === 'json' ? json : mp3)[m[1]] = f;
  }
  var list = Object.keys(json).sort().filter(function (id) { return mp3[id]; }).map(function (id) {
    var d = JSON.parse(json[id].getBlob().getDataAsString('UTF-8'));
    return {
      id: id, title: d.title, date: d.date, duration: d.duration, fmt: d.fmt || 1,
      updated: Math.max(json[id].getLastUpdated().getTime(), mp3[id].getLastUpdated().getTime())
    };
  });
  writeText_(folder, 'index.json', JSON.stringify({ built: Date.now(), sessions: list }));
  return list;
}

/* ---------- 共通 ---------- */
function folder_() {
  return DriveApp.getFolderById(PropertiesService.getScriptProperties().getProperty('FOLDER_ID'));
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function fileByName_(folder, name) {
  var it = folder.getFilesByName(name);
  while (it.hasNext()) { var f = it.next(); if (!f.isTrashed()) return f; }
  return null;
}

// 同名ファイルがあれば中身だけ書き換える（ファイルを増やさない）
function writeText_(folder, name, text) {
  var f = fileByName_(folder, name);
  if (f) f.setContent(text);
  else folder.createFile(name, text, 'application/json');
}

function listFiles_(folder) {
  var files = folder.getFiles(), out = [];
  while (files.hasNext()) {
    var f = files.next();
    if (f.isTrashed()) continue;
    out.push({ id: f.getId(), name: f.getName(), mime: f.getMimeType(), size: f.getSize(), created: f.getDateCreated().getTime() });
  }
  return out.sort(function (a, b) { return b.created - a.created; });
}

function chunk_(folder, fileId, start, len) {
  if (!fileId) throw new Error('no fileId');
  var f = DriveApp.getFileById(fileId);
  // このフォルダ内のファイルだけ返す
  var inFolder = false, ps = f.getParents();
  while (ps.hasNext()) if (ps.next().getId() === folder.getId()) inFolder = true;
  if (!inFolder) throw new Error('not in folder');
  var size = f.getSize();
  len = Math.min(len, CHUNK_MAX, size - start);
  if (start < 0 || len <= 0) return { size: size, start: start, len: 0, b64: '' };
  var res = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + fileId + '?alt=media', {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), Range: 'bytes=' + start + '-' + (start + len - 1) },
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code !== 206 && code !== 200) throw new Error('drive ' + code + ': ' + res.getContentText().slice(0, 200));
  var bytes = res.getContent();
  return { size: size, start: start, len: bytes.length, b64: Utilities.base64Encode(bytes) };
}

// 初回だけエディタから実行する：外部への通信（UrlFetchApp）の権限を承認するための関数
function authorizeFetch() {
  UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
  });
}

// 書き込み権限の承認用（エディタから実行）
function authorizeWrite() {
  var f = folder_();
  f.getName();
}
