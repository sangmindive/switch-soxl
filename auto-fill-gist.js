/**
 * GitHub Actions / Node: gist 장부에 07:00 자동 기입.
 * 브라우저가 닫혀 있어도 동작한다.
 */
"use strict";

var E = require("./engine.js");

var STATE_FILE = "switch-v3-state.json";
var ESCAPE_FILE = "switch-escape-v1.json";
var SENT_FILE = "switch-fill-sent.json";
var CNBC =
  "https://quote.cnbc.com/quote-html-webservice/quote.htm?partnerId=2&requestMethod=quick&exthrs=1&noform=1&output=json&symbols=";

function seoulDay(d) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(d || new Date());
}

function round2(x) {
  return E.excelRound(Number(x), 2);
}
function down0(x) {
  return Math.floor(Number(x) + 1e-12);
}
function down2(x) {
  var v = Number(x);
  var sign = v < 0 ? -1 : 1;
  return (sign * Math.floor(Math.abs(v) * 100 + 1e-10)) / 100;
}

function canonBar(k) {
  if (k === "acc1" || k === "acc2" || k === "escape") return k;
  if (k === "1") return "acc1";
  if (k === "2") return "acc2";
  return "";
}

function attach(root) {
  if (!root || typeof root !== "object") throw new Error("empty state");
  if (!root.market) root.market = E.defaultMarket();
  if (!root.accounts || !root.accounts["1"] || !root.accounts["1"].settings) {
    root.accounts = {
      "1": {
        settings: root.settings || E.defaultSettings(),
        updownTrades: root.updownTrades || [],
        tteolTrades: root.tteolTrades || [],
        deletedUd: root.deletedUd || [],
        deletedTt: root.deletedTt || [],
      },
      "2": root.accounts && root.accounts["2"] && root.accounts["2"].settings
        ? root.accounts["2"]
        : {
            settings: E.defaultSettings(),
            updownTrades: [],
            tteolTrades: [],
            deletedUd: [],
            deletedTt: [],
          },
    };
  }
  root.barLeft = canonBar(root.barLeft) || "acc1";
  root.barRight = canonBar(root.barRight) || "acc2";
  return root;
}

function bookView(state, id) {
  var book = state.accounts[id];
  return {
    settings: book.settings,
    updownTrades: book.updownTrades,
    tteolTrades: book.tteolTrades,
    market: state.market,
    closeDb: state.closeDb || [],
  };
}

function fmtLine(book, kind, t) {
  if (!t) return "";
  var px = t.price != null && t.price !== "" ? Number(t.price) : "";
  var qty = t.qty != null ? t.qty : "";
  var extra = t.pot != null && t.pot !== "" ? " 포트" + t.pot : t.rank != null && t.rank !== "" ? " 랭크" + t.rank : "";
  return (
    (t.date || "") +
    " · " +
    book +
    " · " +
    kind +
    " " +
    (t.type || "") +
    extra +
    " · $" +
    (px === "" ? "-" : round2(px)) +
    " × " +
    qty +
    "주"
  );
}

function autoTransfer(view, book, lines) {
  if (!view.settings || !view.settings.autoTransfer) return;
  var guard = 0;
  while (guard < 20) {
    var out = E.compute(view);
    if (out.C54 === "" || out.C54 == null) break;
    var r = E.transferOneRank(view);
    if (!r.ok) break;
    lines.push(fmtLine(book, "업다운", view.updownTrades[0]));
    guard += 1;
  }
}

function fillBook(book, view) {
  var parts = [];
  var lines = [];
  var fillOpts = view.market && view.market.closeDate ? { fillAsOf: view.market.closeDate } : undefined;
  var guard = 0;
  while (guard++ < 20) {
    var r = E.applySuggested(view, "ud", fillOpts);
    if (!r.ok) break;
    parts.push("업다운 " + r.trade.type);
    lines.push(fmtLine(book, "업다운", r.trade));
    autoTransfer(view, book, lines);
  }
  guard = 0;
  while (guard++ < 20) {
    var r2 = E.applySuggested(view, "tteol", fillOpts);
    if (!r2.ok) break;
    parts.push("떨 " + r2.trade.type);
    lines.push(fmtLine(book, "떨", r2.trade));
    autoTransfer(view, book, lines);
  }
  return { text: parts.length ? parts.join(" · ") : "제안 없음", lines: lines };
}

function replayEscape(d) {
  var live = { qty: 0, avg: 0, cost: 0, port: 0, last: 0, started: false, lastDate: "" };
  var trades = (d && d.trades) || [];
  for (var i = 0; i < trades.length; i++) {
    var t = trades[i];
    live.started = true;
    if (t.date) live.lastDate = t.date;
    if (t.type === "이관") {
      live.qty = Number(t.holdQty != null ? t.holdQty : t.qty) || 0;
      live.avg = Number(t.avg) || 0;
      live.cost = t.cost != null && t.cost !== "" ? Number(t.cost) : Number(d.cost);
      if (!live.cost && live.qty && live.avg) live.cost = round2(live.qty * live.avg);
      live.port = Number(t.pot) || 0;
      live.last = Number(t.lp) || Number(d.last) || 0;
    } else if (t.type === "매수") {
      var bq = Number(t.qty) || 0;
      var bp = Number(t.price) || 0;
      live.qty += bq;
      live.cost = round2((live.cost || 0) + bp * bq);
      live.avg = live.qty ? live.cost / live.qty : 0;
      live.port = t.pot != null ? Number(t.pot) : live.port + 1;
      live.last = bp;
    } else if (t.type === "매도") {
      var sq = Number(t.qty) || 0;
      var sp = Number(t.price) || 0;
      live.qty -= sq;
      if (live.qty < 0) live.qty = 0;
      live.cost = round2((live.avg || 0) * live.qty);
      live.port = live.port ? live.port - 1 : 0;
      live.last = sp;
    }
  }
  return live;
}

function escapeCalc(esc, market) {
  var live = replayEscape(esc || {});
  var split = (esc && Number(esc.split)) || 15;
  var cap = ((esc && Number(esc.old)) || 0) + ((esc && Number(esc.add)) || 0);
  var shot = split ? round2(cap / split) : 0;
  var closePx = Number(esc && esc.close);
  if (!closePx) closePx = Number((market || {}).lastClose) || Number((market || {}).price) || 0;
  if (market && Number(market.lastClose)) closePx = Number(market.lastClose);
  if (!live.started) {
    return { started: false, qty: 0, port: 0, closePx: closePx, buy: "", sell: "", buyQty: 0, sellQty: 0, lastDate: "", avg: 0, cost: 0, lp: 0 };
  }
  var lp = live.last;
  var buy = live.port ? round2(lp * (1 - 0.002 * (20 / split) * live.port)) : round2(lp * 1.1);
  var sell = live.qty ? lp : "";
  return {
    started: true,
    qty: live.qty,
    avg: live.avg,
    cost: live.cost,
    port: live.port,
    closePx: closePx,
    lp: lp,
    buy: buy,
    sell: sell,
    buyQty: buy ? down0(shot / buy) : 0,
    sellQty: live.port ? down0(live.qty / live.port) : 0,
    lastDate: live.lastDate || "",
  };
}

function escapeFillType(esc, c, closeDate) {
  if (!c || !c.started) return "";
  if (closeDate && c.lastDate && c.lastDate === closeDate) return "";
  var closePx = round2(c.closePx);
  if (c.buy !== "" && closePx <= round2(c.buy)) return "매수";
  if (c.sell !== "" && closePx > round2(c.sell)) return "매도";
  return "";
}

function fillEscape(esc, market) {
  if (!esc || !(esc.trades || []).length) return { text: "탈출 없음", lines: [] };
  var c = escapeCalc(esc, market);
  var date = (market && market.closeDate) || esc.date;
  var type = escapeFillType(esc, c, date);
  if (!type) return { text: "제안 없음", lines: [] };
  var closePx = c.closePx;
  var added = null;
  if (type === "매수") {
    if (!c.buyQty) return { text: "수량 0", lines: [] };
    var hold = c.qty + c.buyQty;
    var cost = c.cost + closePx * c.buyQty;
    var avg = hold ? cost / hold : 0;
    var pot = c.port ? c.port + 1 : 1;
    var buyAmt = closePx * c.buyQty;
    added = {
      date: date,
      type: "매수",
      pot: pot,
      price: closePx,
      qty: c.buyQty,
      holdQty: hold,
      avg: avg,
      cost: round2(cost),
      amount: buyAmt,
      fee: down2(buyAmt * (Number(esc.fee) || 0)),
    };
    esc.trades.push(added);
  } else {
    if (!c.sellQty) return { text: "수량 0", lines: [] };
    var hold2 = c.qty - c.sellQty;
    if (hold2 < 0) hold2 = 0;
    var sellAmt = closePx * c.sellQty;
    added = {
      date: date,
      type: "매도",
      pot: c.port,
      price: closePx,
      qty: c.sellQty,
      holdQty: hold2,
      avg: c.avg,
      amount: sellAmt,
      fee: down2(sellAmt * (Number(esc.fee) || 0)),
    };
    esc.trades.push(added);
  }
  esc.close = closePx;
  esc.rev = Date.now();
  return { text: "업다운 " + type, lines: [fmtLine("탈출 업다운", "업다운", added)] };
}

function cnbcSessionDate(q) {
  var raw = q.reg_last_time || q.last_time || "";
  var m = String(raw).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : "";
}

function parseCnbcQuote(data) {
  var q = data && data.QuickQuoteResult && data.QuickQuoteResult.QuickQuote;
  if (!q) return null;
  if (Object.prototype.toString.call(q) === "[object Array]") q = q[0];
  if (!q) return null;
  var prev = Number(q.previous_day_closing);
  var prevPrev = Number(q.prev_prev_closing);
  var regularLast = Number(q.last);
  var ext = q.ExtendedMktQuote;
  var curStatus = String(q.curmktstatus || "");
  var mainStatus = String(q.mainmktstatus || "");
  var phase = "REG_MKT";
  if (/PRE_MKT/.test(curStatus) || /PRE_MKT/.test(mainStatus)) phase = "PRE_MKT";
  else if (/POST_MKT/.test(curStatus) || /POST_MKT/.test(mainStatus)) phase = "POST_MKT";
  else if (/CLOSED|\bCLOSE\b/.test(curStatus) || /CLOSED|\bCLOSE\b/.test(mainStatus)) phase = "CLOSED";
  var price = regularLast;
  var changePct = isFinite(prev) && prev > 0 ? (regularLast - prev) / prev : Number(q.change_pct) / 100;
  if (phase !== "REG_MKT" && ext && ext.last != null) {
    var extLast = Number(ext.last);
    if (isFinite(extLast) && extLast > 0) {
      price = extLast;
      if (ext.change_pct != null && isFinite(Number(ext.change_pct))) changePct = Number(ext.change_pct) / 100;
      else if (isFinite(prev) && prev > 0) changePct = (price - prev) / prev;
    }
  }
  if (!isFinite(price) || price <= 0) return null;
  var lastClose = phase === "REG_MKT" || !isFinite(regularLast) || regularLast <= 0 ? NaN : regularLast;
  var prevClose = isFinite(prev) && prev > 0 ? prev : NaN;
  if (isFinite(lastClose) && isFinite(prevClose) && Math.abs(prevClose - lastClose) <= 1e-4 && isFinite(prevPrev) && prevPrev > 0) {
    prevClose = prevPrev;
  }
  if (!isFinite(changePct)) changePct = null;
  return {
    price: price,
    changePct: changePct,
    lastClose: lastClose,
    prevClose: prevClose,
    sessionDate: cnbcSessionDate(q),
    phase: phase,
  };
}

function upsertClose(list, date, close) {
  list = list || [];
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].date === date) {
      list[i].close = close;
      return list;
    }
  }
  list.push({ date: date, close: close });
  list.sort(function (a, b) {
    return a.date < b.date ? 1 : -1;
  });
  return list;
}

function applyQuote(state, q) {
  if (!q) return;
  if (!state.market) state.market = E.defaultMarket();
  if (q.price) state.market.price = q.price;
  if (q.changePct != null) state.market.changePct = q.changePct;
  if (q.phase) state.market.phase = q.phase;
  var officialClose = isFinite(q.lastClose) && q.lastClose > 0 ? q.lastClose : NaN;
  var sessionDate = q.sessionDate || "";
  var latest = state.market.closeDate || "";
  var echoedPrev = isFinite(q.prevClose) && q.prevClose > 0 && isFinite(officialClose) && Math.abs(q.prevClose - officialClose) <= 1e-4;
  if (officialClose && sessionDate && !echoedPrev && q.phase && q.phase !== "REG_MKT" && sessionDate >= latest) {
    var priorClose = null;
    (state.closeDb || []).forEach(function (row) {
      if (row && row.date === sessionDate) priorClose = Number(row.close);
    });
    var revising = priorClose != null && Math.abs(priorClose - officialClose) > 1e-4;
    if (!revising || E.acceptCloseRevision(priorClose, officialClose, sessionDate, latest, true, state.closeDb)) {
      if (revising) E.retargetBooks(state, sessionDate, priorClose, officialClose);
      state.closeDb = upsertClose(state.closeDb, sessionDate, officialClose);
      state.market.closeHistory = upsertClose(state.market.closeHistory, sessionDate, officialClose);
      E.repairSpikedCloses(state);
      state.market.lastClose = officialClose;
      state.market.closeDate = sessionDate;
      state.market.tradeDate = sessionDate;
    }
  }
  if (isFinite(q.prevClose) && q.prevClose > 0 && !echoedPrev && (!sessionDate || !latest || sessionDate >= latest)) {
    state.market.prevClose = q.prevClose;
  }
}

function gistHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: "Bearer " + token,
    "User-Agent": "switch-soxl-auto-fill",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

function readFile(gist, name) {
  var f = gist.files && gist.files[name];
  if (!f || !f.content) return null;
  try {
    return JSON.parse(f.content);
  } catch (e) {
    throw new Error("bad json " + name);
  }
}

async function fetchQuote(symbol) {
  var r = await fetch(CNBC + encodeURIComponent(symbol), {
    cache: "no-store",
    headers: {
      "User-Agent": "Mozilla/5.0",
      Accept: "application/json",
    },
  });
  if (!r.ok) throw new Error("quote http " + r.status);
  var quote = parseCnbcQuote(await r.json());
  if (!quote || !quote.sessionDate) throw new Error("quote empty");
  return quote;
}

async function sendTelegram(text) {
  var bot = process.env.TELEGRAM_BOT_TOKEN || "";
  var chat = process.env.TELEGRAM_CHAT_ID || "";
  if (!bot || !chat) {
    console.log("telegram skip · secrets missing");
    return;
  }
  var r = await fetch("https://api.telegram.org/bot" + bot + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text: text }),
  });
  if (!r.ok) throw new Error("telegram fail " + r.status + " " + (await r.text()));
  console.log("telegram sent");
}

async function main() {
  var day = seoulDay();
  if (process.env.TELEGRAM_TEST === "true" || process.env.TELEGRAM_TEST === "1") {
    if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
      throw new Error("TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID missing");
    }
    await sendTelegram("Switch 텔레그램 연결 테스트 · " + day);
    return;
  }

  var token = process.env.GIST_TOKEN || process.env.GH_TOKEN || "";
  var gistId = process.env.GIST_ID || "bd19f426b2bf612bda5de2bb35d97539";
  if (!token) throw new Error("GIST_TOKEN missing");
  if (!gistId) throw new Error("GIST_ID missing");
  var res = await fetch("https://api.github.com/gists/" + gistId, { headers: gistHeaders(token) });
  if (!res.ok) throw new Error("gist get " + res.status + " " + (await res.text()));
  var gist = await res.json();
  var state = attach(readFile(gist, STATE_FILE) || {});
  var esc = readFile(gist, ESCAPE_FILE);
  var sentClose = ((readFile(gist, SENT_FILE) || {}).close) || "";
  if (sentClose > (state.telegramSentClose || "")) state.telegramSentClose = sentClose;

  if (!state.autoFill) {
    console.log("autoFill off · skip");
    return;
  }

  function tradeKey(t) {
    if (t && t.id) return "id:" + t.id;
    return [
      t.date || "",
      t.seq || 0,
      t.type || "",
      t.pot == null ? "" : t.pot,
      t.rank == null ? "" : t.rank,
      t.price == null ? "" : t.price,
      t.qty == null ? "" : t.qty,
    ].join("|");
  }

  function unionTrades(a, b, deleted) {
    var drop = {};
    (deleted || []).forEach(function (k) {
      if (k) drop[k] = 1;
    });
    var map = {};
    function put(list) {
      (list || []).forEach(function (t) {
        if (!t) return;
        var k = tradeKey(t);
        if (drop[k]) return;
        map[k] = t;
      });
    }
    put(a);
    put(b);
    var rows = Object.keys(map).map(function (k) {
      return map[k];
    });
    var collapsed = E.collapseFills(rows);
    (collapsed.dropped || []).forEach(function (id) {
      if (!deleted || !id || deleted.indexOf(id) >= 0) return;
      deleted.push(id);
    });
    return collapsed.list.sort(function (x, y) {
        if ((x.date || "") !== (y.date || "")) return x.date < y.date ? 1 : -1;
        return (y.seq || 0) - (x.seq || 0);
      });
  }

  async function keepRemoteTrades() {
    var again = await fetch("https://api.github.com/gists/" + gistId, { headers: gistHeaders(token) });
    if (!again.ok) throw new Error("gist reread " + again.status);
    var remote = attach(readFile(await again.json(), STATE_FILE) || {});
    ["1", "2"].forEach(function (id) {
      var local = state.accounts[id];
      var far = remote.accounts && remote.accounts[id];
      if (!local || !far) return;
      local.deletedUd = (local.deletedUd || []).concat(far.deletedUd || []).filter(function (k, i, arr) {
        return k && arr.indexOf(k) === i;
      });
      local.deletedTt = (local.deletedTt || []).concat(far.deletedTt || []).filter(function (k, i, arr) {
        return k && arr.indexOf(k) === i;
      });
      local.updownTrades = unionTrades(local.updownTrades, far.updownTrades, local.deletedUd);
      local.tteolTrades = unionTrades(local.tteolTrades, far.tteolTrades, local.deletedTt);
    });
    var activeId = state.accountId || "1";
    var active = state.accounts[activeId];
    if (active) {
      state.updownTrades = active.updownTrades;
      state.tteolTrades = active.tteolTrades;
      state.deletedUd = active.deletedUd || [];
      state.deletedTt = active.deletedTt || [];
    }
    if ((remote.autoFillLast || "") > (state.autoFillLast || "")) state.autoFillLast = remote.autoFillLast;
    if ((remote.telegramSentClose || "") > (state.telegramSentClose || "")) state.telegramSentClose = remote.telegramSentClose;
  }

  async function patchState(nextEsc, escDirty) {
    await keepRemoteTrades();
    var files = {};
    files[STATE_FILE] = { content: JSON.stringify(state) };
    if (state.telegramSentClose) files[SENT_FILE] = { content: JSON.stringify({ close: state.telegramSentClose }) };
    if (escDirty && nextEsc) files[ESCAPE_FILE] = { content: JSON.stringify(nextEsc) };
    var patch = await fetch("https://api.github.com/gists/" + gistId, {
      method: "PATCH",
      headers: Object.assign({ "Content-Type": "application/json" }, gistHeaders(token)),
      body: JSON.stringify({ files: files }),
    });
    if (!patch.ok) throw new Error("gist patch " + patch.status + " " + (await patch.text()));
    return await patch.json();
  }

  async function lockSentFile() {
    var current = state.telegramSentClose || "";
    if (!current || current <= sentClose) return;
    sentClose = current;
    var patch = await fetch("https://api.github.com/gists/" + gistId, {
      method: "PATCH",
      headers: Object.assign({ "Content-Type": "application/json" }, gistHeaders(token)),
      body: JSON.stringify({ files: { [SENT_FILE]: { content: JSON.stringify({ close: current }) } } }),
    });
    if (!patch.ok) throw new Error("gist sent " + patch.status + " " + (await patch.text()));
  }

  function linesForClose(closeDate) {
    var lines = [];
    if (!closeDate) return lines;
    function take(book, kind, list) {
      var rows = (list || []).filter(function (t) {
        return t && t.date === closeDate;
      });
      rows.sort(function (a, b) {
        return (a.seq || 0) - (b.seq || 0);
      });
      rows.forEach(function (t) {
        lines.push(fmtLine(book, kind, t));
      });
    }
    ["1", "2"].forEach(function (id) {
      var book = state.accounts[id];
      if (!book) return;
      var label = id === "2" ? "2번 계좌" : "1번 계좌";
      take(label, "업다운", book.updownTrades);
      take(label, "떨", book.tteolTrades);
    });
    if (esc && esc.trades) {
      var escRows = esc.trades.filter(function (t) {
        return t && t.date === closeDate && t.type !== "이관";
      });
      escRows.forEach(function (t) {
        lines.push(fmtLine("탈출 업다운", "업다운", t));
      });
    }
    return lines;
  }

  function morningOff() {
    var file = gist.files && gist.files["switch-auto-heartbeat.json"];
    if (!file || !file.content) return false;
    var hb;
    try {
      hb = JSON.parse(file.content);
    } catch (e) {
      return false;
    }
    var keys = ["meritz", "eugene"];
    for (var i = 0; i < keys.length; i++) {
      var row = hb[keys[i]];
      if (row && row.morning === false) return true;
    }
    return false;
  }

  async function deliver(lines, closeDate) {
    var hadPending = Array.isArray(state.telegramPending) && state.telegramPending.length > 0;
    state.telegramPending = [];
    var note = [];
    function push(line) {
      if (!line || note.indexOf(line) >= 0) return;
      if (closeDate && String(line).indexOf(closeDate) !== 0) return;
      note.push(line);
    }
    (lines || []).forEach(push);
    if (!note.length && closeDate && state.telegramSentClose !== closeDate) linesForClose(closeDate).forEach(push);
    if (!note.length) {
      console.log("telegram skip · no new rows");
      return hadPending;
    }
    if (morningOff()) {
      console.log("telegram skip · morning off");
      return false;
    }
    if (closeDate && state.telegramSentClose === closeDate) {
      console.log("telegram skip · already sent");
      return false;
    }
    console.log("telegram lines " + note.length);
    var head = "Switch 자동 기입 " + day + "\n";
    var chunk = head;
    for (var i = 0; i < note.length; i++) {
      var row = note[i] + (i === note.length - 1 ? "" : "\n");
      if (chunk.length + row.length > 3500 && chunk !== head) {
        await sendTelegram(chunk.replace(/\n$/, ""));
        chunk = head;
      }
      chunk += row;
    }
    await sendTelegram(chunk.replace(/\n$/, ""));
    if (closeDate) state.telegramSentClose = closeDate;
    return true;
  }

  function bookHasClose(closeDate) {
    if (!closeDate) return false;
    var ids = ["1", "2"];
    for (var i = 0; i < ids.length; i++) {
      var book = state.accounts[ids[i]];
      if (!book) continue;
      var lists = [book.updownTrades, book.tteolTrades];
      for (var a = 0; a < lists.length; a++) {
        var rows = lists[a] || [];
        for (var j = 0; j < rows.length; j++) {
          if (rows[j] && rows[j].date === closeDate) return true;
        }
      }
    }
    return false;
  }

  function missingCloseRows() {
    var closeDate = state.market && state.market.closeDate;
    return !!(closeDate && !bookHasClose(closeDate) && state.autoFillEmptyClose !== closeDate);
  }

  function stateHasClose(root, closeDate) {
    if (!closeDate || !root) return false;
    var ids = ["1", "2"];
    for (var i = 0; i < ids.length; i++) {
      var book = root.accounts && root.accounts[ids[i]];
      if (!book) continue;
      var lists = [book.updownTrades, book.tteolTrades];
      for (var a = 0; a < lists.length; a++) {
        var rows = lists[a] || [];
        for (var j = 0; j < rows.length; j++) {
          if (rows[j] && rows[j].date === closeDate) return true;
        }
      }
    }
    return false;
  }

  function payloadHasClose(payload, closeDate) {
    var file = payload && payload.files && payload.files[STATE_FILE];
    if (!file || !file.content || file.truncated) return false;
    try {
      return stateHasClose(attach(JSON.parse(file.content)), closeDate);
    } catch (e) {
      return false;
    }
  }

  async function savedHasClose(closeDate) {
    if (!closeDate) return false;
    var again = await fetch("https://api.github.com/gists/" + gistId, {
      cache: "no-store",
      headers: gistHeaders(token),
    });
    if (!again.ok) throw new Error("gist reread " + again.status);
    var payload = await again.json();
    if (payload.files && payload.files[STATE_FILE] && payload.files[STATE_FILE].truncated) return false;
    return stateHasClose(attach(readFile(payload, STATE_FILE) || {}), closeDate);
  }

  async function confirmSaved(closeDate) {
    var gaps = [0, 2000, 5000, 10000, 20000, 30000];
    for (var i = 0; i < gaps.length; i++) {
      if (gaps[i]) await new Promise(function (resolve) { setTimeout(resolve, gaps[i]); });
      if (await savedHasClose(closeDate)) {
        console.log("saved book seen · " + closeDate + (i ? " · retry " + i : ""));
        return true;
      }
      console.log("saved book missing " + closeDate + " · check " + (i + 1) + "/" + gaps.length);
    }
    return false;
  }

  await lockSentFile();

  if (state.autoFillLast === day && !missingCloseRows()) {
    console.log("already filled " + day);
    var filledClose = state.market && state.market.closeDate;
    if (await deliver([], filledClose)) {
      state.rev = Date.now();
      await patchState(null, false);
    }
    return;
  }
  if (state.autoFillLast === day) {
    console.log("close rows missing · " + (state.market && state.market.closeDate));
  }

  var symbol = "SOXL";
  if (state.accounts["1"] && state.accounts["1"].settings && state.accounts["1"].settings.symbol) {
    symbol = String(state.accounts["1"].settings.symbol).toUpperCase();
  }
  var quote = null;
  try {
    quote = await fetchQuote(symbol);
    applyQuote(state, quote);
  } catch (err) {
    console.log("quote fail · " + err.message);
  }
  if (!quote || !quote.sessionDate) {
    console.log("quote empty · 기입하지 않고 다음 실행에서 다시");
    return;
  }
  console.log("quote " + quote.sessionDate + " close " + quote.lastClose + " " + quote.phase);

  await keepRemoteTrades();
  await lockSentFile();
  if (state.autoFillLast === day && !missingCloseRows()) {
    console.log("already filled " + day);
    var lateClose = state.market && state.market.closeDate;
    if (await deliver([], lateClose)) {
      state.rev = Date.now();
      await patchState(null, false);
    }
    return;
  }

  var keys = [];
  function addKey(k, off) {
    if (off) return;
    k = canonBar(k);
    if (k && keys.indexOf(k) < 0) keys.push(k);
  }
  addKey(state.barLeft, state.barLeftOff);
  addKey(state.barRight, state.barRightOff);

  var notes = [];
  var added = [];
  var escDirty = false;
  var expectAccount = false;
  if (!keys.length) notes.push("미사용");
  keys.forEach(function (key) {
    if (key === "escape") {
      if (!esc) {
        notes.push("탈출 업다운 탈출 없음");
        return;
      }
      var escFill = fillEscape(esc, state.market);
      notes.push("탈출 업다운 " + escFill.text);
      added = added.concat(escFill.lines);
      escDirty = true;
      return;
    }
    var id = key === "acc2" ? "2" : "1";
    var label = id === "2" ? "2번 계좌" : "1번 계좌";
    expectAccount = true;
    var view = bookView(state, id);
    var bookFill = fillBook(label, view);
    var book = state.accounts[id];
    book.updownTrades = view.updownTrades;
    book.tteolTrades = view.tteolTrades;
    notes.push(label + " " + bookFill.text);
    added = added.concat(bookFill.lines);
  });

  state.rev = Date.now();
  state.barRev = Date.now();
  if (state.accounts[state.accountId || "1"]) {
    var cur = state.accounts[state.accountId || "1"];
    state.settings = cur.settings;
    state.updownTrades = cur.updownTrades;
    state.tteolTrades = cur.tteolTrades;
  }

  var patched = await patchState(esc, escDirty);
  console.log("자동 기입 · " + notes.join(" / "));
  var runClose = state.market && state.market.closeDate;
  var saved = payloadHasClose(patched, runClose);
  if (saved) console.log("saved book seen · " + runClose);
  else if (runClose) saved = await confirmSaved(runClose);
  if (expectAccount && added.length && runClose && !saved) {
    throw new Error("saved book missing " + runClose);
  }
  state.autoFillLast = day;
  state.autoFillEmptyClose = saved ? "" : runClose || "";
  state.rev = Date.now();
  await patchState(esc, false);
  if (added.length && (await deliver(added, runClose))) await patchState(esc, escDirty);
}

main().catch(function (err) {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
