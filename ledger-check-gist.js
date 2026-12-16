/**
 * 장부 점검. 07:00 자동 기입과 평일 19:25 미실행 알림이 끝난 뒤 GitHub에서 이어서 돈다(예비로 08:30, 17:30).
 * 1) 지난 기록이 바뀌거나 지워지면 알림 (직접 고친 것도 알림: 맞으면 무시)
 * 2) 체결가가 그날 종가(Yahoo, 앱과 별개 출처)와 다르면 알림 (LOC는 종가 체결)
 * 3) 업다운 보유 수량이 매수·매도 합과 안 맞거나, 떨 랭크 수량이 음수면 알림
 * 사이트 설정의 "장부점검"(state.ledgerCheck)이 켜져 있을 때만 알린다. 꺼져 있으면 기준만 조용히 갱신한다.
 * 같은 문제는 한 번만 알린다. 기준은 gist의 switch-ledger-check.json에 둔다.
 */
"use strict";

var STATE_FILE = "switch-v3-state.json";
var CHECK_FILE = "switch-ledger-check.json";
var PRICE_DAYS = 45;
var ACCOUNTS = { "1": "1번 계좌", "2": "2번 계좌" };

function sortTrades(list) {
  return (list || []).slice().sort(function (a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return (Number(a.seq) || 0) - (Number(b.seq) || 0);
  });
}

function recKey(t, side) {
  if (t && t.id) return side + ":" + t.id;
  return side + ":" + [t.date, t.type, t.rank != null ? t.rank : t.pot, t.seq].join("|");
}

function recView(t) {
  return { date: t.date, type: t.type, price: Number(t.price), qty: Number(t.qty), rank: t.rank != null ? t.rank : null };
}

function snapshotOf(state) {
  var out = {};
  Object.keys(ACCOUNTS).forEach(function (id) {
    var book = state.accounts && state.accounts[id];
    if (!book) return;
    var recs = {};
    (book.updownTrades || []).forEach(function (t) {
      if (t && t.date) recs[recKey(t, "ud")] = recView(t);
    });
    (book.tteolTrades || []).forEach(function (t) {
      if (t && t.date) recs[recKey(t, "tt")] = recView(t);
    });
    out[id] = recs;
  });
  return out;
}

function latestCloseDate(state) {
  var d = (state.market && state.market.closeDate) || "";
  (state.closeDb || []).forEach(function (r) {
    if (r && r.date > d) d = r.date;
  });
  return d;
}

function usd(n) {
  return "$" + Number(n).toFixed(2);
}

function sideName(key) {
  return key.indexOf("ud:") === 0 ? "업다운" : "떨";
}

function describe(v, key) {
  var s = v.date + " " + sideName(key);
  if (key.indexOf("tt:") === 0 && v.rank != null) s += " 랭크" + v.rank;
  return s + " " + v.type + " " + usd(v.price) + " × " + v.qty + "주";
}

/**
 * state: gist 장부, prev: 지난 점검 기준(없으면 null), closes: {date: close}
 * 반환: { issues: [{key, text}], snapshot }
 * 지난 기록 = 직전 점검 때 이미 마감된 세션(prev.closeDate 이하)의 기록.
 */
function checkLedger(state, prev, closes, today) {
  var issues = [];
  var snap = snapshotOf(state);
  var cutoff = (prev && prev.closeDate) || "";

  if (prev && prev.records) {
    Object.keys(ACCOUNTS).forEach(function (id) {
      var before = prev.records[id] || {};
      var now = snap[id] || {};
      var label = ACCOUNTS[id];
      Object.keys(before).forEach(function (k) {
        var a = before[k];
        if (!a || !a.date || a.date > cutoff) return;
        var b = now[k];
        if (!b) {
          issues.push({ key: "del|" + id + "|" + k, text: label + " 기록 삭제: " + describe(a, k) });
          return;
        }
        var diffs = [];
        if (a.date !== b.date) diffs.push("날짜 " + a.date + " → " + b.date);
        if (a.type !== b.type) diffs.push("구분 " + a.type + " → " + b.type);
        if (Math.abs(a.price - b.price) > 1e-6) diffs.push("가격 " + usd(a.price) + " → " + usd(b.price));
        if (a.qty !== b.qty) diffs.push("수량 " + a.qty + " → " + b.qty + "주");
        if (a.rank !== b.rank) diffs.push("랭크 " + a.rank + " → " + b.rank);
        if (diffs.length) {
          issues.push({
            key: "chg|" + id + "|" + k + "|" + JSON.stringify(b),
            text: label + " 지난 기록 변경: " + describe(a, k) + "\n   " + diffs.join(", "),
          });
        }
      });
      Object.keys(now).forEach(function (k) {
        var b = now[k];
        // 가장 최근 마감일의 체결은 점검 뒤에 직접 반영할 수 있으니 정상이다
        if (before[k] || !b.date || !cutoff || b.date >= cutoff) return;
        issues.push({ key: "add|" + id + "|" + k, text: label + " 지난 날짜에 기록 추가: " + describe(b, k) });
      });
    });
  }

  var from = "";
  if (today) {
    var d = new Date(today + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() - PRICE_DAYS);
    from = d.toISOString().slice(0, 10);
  }
  Object.keys(ACCOUNTS).forEach(function (id) {
    var book = state.accounts && state.accounts[id];
    if (!book) return;
    var label = ACCOUNTS[id];
    [["ud", book.updownTrades], ["tt", book.tteolTrades]].forEach(function (pair) {
      (pair[1] || []).forEach(function (t) {
        if (!t || (t.type !== "매수" && t.type !== "매도")) return;
        if (from && t.date < from) return;
        var c = closes[t.date];
        if (!(c > 0)) return;
        if (Math.abs(Number(t.price) - c) <= 0.005) return;
        var k = recKey(t, pair[0]);
        issues.push({
          key: "px|" + id + "|" + k + "|" + Number(t.price) + "|" + c,
          text: label + " 체결가 ≠ 종가: " + describe(recView(t), k) + " (그날 종가 " + usd(c) + ")",
        });
      });
    });

    var hold = 0;
    var bad = null;
    sortTrades(book.updownTrades).forEach(function (t) {
      var q = Number(t.qty) || 0;
      if (t.type === "매도") hold -= q;
      else hold += q;
      if (!bad && t.holdQty != null && t.holdQty !== "" && Number(t.holdQty) !== hold) bad = { t: t, sum: hold };
    });
    if (bad) {
      issues.push({
        key: "hold|" + id + "|" + bad.t.date + "|" + bad.t.holdQty + "|" + bad.sum,
        text: label + " 업다운 보유 불일치: " + bad.t.date + " 기록 보유 " + bad.t.holdQty + "주, 매수·매도 합 " + bad.sum + "주",
      });
    }
    var ranks = {};
    sortTrades(book.tteolTrades).forEach(function (t) {
      var q = Number(t.qty) || 0;
      if (t.type === "매수") ranks[t.rank] = (ranks[t.rank] || 0) + q;
      else if (t.type === "매도") {
        ranks[t.rank] = (ranks[t.rank] || 0) - q;
        if (ranks[t.rank] < 0) {
          issues.push({
            key: "rank|" + id + "|" + t.date + "|" + t.rank + "|" + ranks[t.rank],
            text: label + " 떨 랭크" + t.rank + " 수량 음수: " + t.date + " 매도 후 " + ranks[t.rank] + "주",
          });
        }
        if (ranks[t.rank] <= 0) delete ranks[t.rank];
      }
    });
  });

  return { issues: issues, snapshot: snap, closeDate: latestCloseDate(state) };
}

function gistHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: "Bearer " + token,
    "User-Agent": "switch-soxl-ledger-check",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

async function readFile(gist, name, token) {
  var f = gist.files && gist.files[name];
  if (!f) return null;
  if (!f.truncated) return f.content;
  var r = await fetch(f.raw_url, { headers: gistHeaders(token) });
  if (!r.ok) throw new Error("gist raw " + r.status);
  return r.text();
}

async function yahooCloses(symbol) {
  var url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(symbol) + "?range=6mo&interval=1d";
  var r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!r.ok) throw new Error("yahoo " + r.status);
  var j = await r.json();
  var res = j.chart.result[0];
  var ts = res.timestamp || [];
  var cl = res.indicators.quote[0].close || [];
  var out = {};
  for (var i = 0; i < ts.length; i++) {
    if (cl[i] == null) continue;
    var d = new Date((ts[i] + res.meta.gmtoffset) * 1000).toISOString().slice(0, 10);
    out[d] = Math.round(cl[i] * 100) / 100;
  }
  return out;
}

function etToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

async function sendTelegram(text) {
  var bot = process.env.TELEGRAM_BOT_TOKEN || "";
  var chat = process.env.TELEGRAM_CHAT_ID || "";
  if (!bot || !chat) throw new Error("telegram secrets missing");
  var r = await fetch("https://api.telegram.org/bot" + bot + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text: text }),
  });
  if (!r.ok) throw new Error("telegram fail " + r.status);
}

async function main() {
  var token = process.env.GIST_TOKEN || process.env.GH_TOKEN || "";
  var gistId = process.env.GIST_ID || "";
  if (!token) throw new Error("GIST_TOKEN missing");
  if (!gistId) throw new Error("GIST_ID missing");
  var res = await fetch("https://api.github.com/gists/" + gistId, { headers: gistHeaders(token) });
  if (!res.ok) throw new Error("gist get " + res.status);
  var gist = await res.json();
  var state = JSON.parse(await readFile(gist, STATE_FILE, token));
  var prevText = await readFile(gist, CHECK_FILE, token);
  var prev = prevText ? JSON.parse(prevText) : null;

  var closes = {};
  var source = "Yahoo";
  try {
    closes = await yahooCloses(String((state.settings && state.settings.symbol) || "SOXL"));
  } catch (e) {
    console.log("yahoo failed, using ledger closes: " + e.message);
    source = "장부";
    (state.closeDb || []).forEach(function (r) {
      if (r && r.date) closes[r.date] = Number(r.close);
    });
  }
  var latest = latestCloseDate(state);
  Object.keys(closes).forEach(function (d) {
    if (d > latest) delete closes[d];
  });

  var out = checkLedger(state, prev, closes, etToday());
  var sent = (prev && prev.alerted) || {};
  var fresh = out.issues.filter(function (x) {
    return !sent[x.key];
  });
  console.log("issues " + out.issues.length + ", new " + fresh.length);
  // 저장소가 공개라 실행 로그도 공개다. 거래 내용은 로그에 남기지 않는다.

  var on = state.ledgerCheck === true;
  if (!on) console.log("ledgerCheck off · no alert");

  if (on && fresh.length && process.env.LEDGER_CHECK_DRY !== "1") {
    var head = prev ? "⚠ 장부 점검: 확인이 필요한 기록 " + fresh.length + "건" : "장부 점검 시작: 지금 남아 있는 문제 " + fresh.length + "건";
    var body = fresh.slice(0, 25).map(function (x) {
      return "• " + x.text;
    });
    if (fresh.length > 25) body.push("… 외 " + (fresh.length - 25) + "건");
    body.push("", "직접 고친 기록이면 무시하세요. 종가 출처: " + source);
    await sendTelegram(head + "\n\n" + body.join("\n"));
  }

  var keep = {};
  out.issues.forEach(function (x) {
    // 꺼진 동안 발견한 문제는 보낸 것으로 치지 않는다. 켰을 때 아직 남아 있으면 그때 알린다.
    if (on || sent[x.key]) keep[x.key] = sent[x.key] || Date.now();
  });
  var next = { checkedAt: new Date().toISOString(), closeDate: out.closeDate, records: out.snapshot, alerted: keep };
  if (process.env.LEDGER_CHECK_DRY === "1") return;
  var patch = await fetch("https://api.github.com/gists/" + gistId, {
    method: "PATCH",
    headers: Object.assign({ "Content-Type": "application/json" }, gistHeaders(token)),
    body: JSON.stringify({ files: { [CHECK_FILE]: { content: JSON.stringify(next) } } }),
  });
  if (!patch.ok) throw new Error("gist patch " + patch.status);
}

if (require.main === module) {
  main().catch(function (err) {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

module.exports = { checkLedger: checkLedger, snapshotOf: snapshotOf, latestCloseDate: latestCloseDate };
