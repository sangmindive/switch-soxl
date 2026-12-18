/**
 * Switch V3 계산 엔진.
 * 구글 시트 Switch / UpDown / 떨사오팔 서식을 그대로 옮긴다.
 * ROUND / ROUNDDOWN / ROUNDUP 은 Excel 규칙(0 방향 내림, 반올림은 0에서 멀어짐).
 */
(function (root) {
  "use strict";

  var SEC_RATE = 0.0000229; // 0.00229%
  var SEC_MIN = 0.01;
  var tradeIdN = 0;

  function newTradeId() {
    tradeIdN += 1;
    return Date.now().toString(36) + tradeIdN.toString(36);
  }

  function isFiniteNumber(n) {
    return typeof n === "number" && Number.isFinite(n);
  }

  function excelRound(value, digits) {
    if (!isFiniteNumber(value)) return value;
    var sign = value < 0 ? -1 : 1;
    var m = Math.pow(10, digits);
    var x = Math.abs(value) * m;
    var n = Math.floor(x + 1e-12);
    var rounded = x - n >= 0.5 - 1e-12 ? n + 1 : n;
    return (sign * rounded) / m;
  }

  function excelRoundDown(value, digits) {
    if (!isFiniteNumber(value)) return value;
    var sign = value < 0 ? -1 : 1;
    var m = Math.pow(10, digits);
    var x = Math.abs(value) * m;
    var n = Math.floor(x + 1e-10);
    return (sign * n) / m;
  }

  function excelRoundUp(value, digits) {
    if (!isFiniteNumber(value)) return value;
    var sign = value < 0 ? -1 : 1;
    var m = Math.pow(10, digits);
    var x = Math.abs(value) * m;
    var n = Math.ceil(x - 1e-10);
    return (sign * n) / m;
  }

  function quotient(a, b) {
    if (!b) return 0;
    return a >= 0 ? Math.floor(a / b + 1e-12) : Math.ceil(a / b - 1e-12);
  }

  function parseISO(iso) {
    var p = String(iso || "").split("-");
    return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
  }

  function toISO(d) {
    return d.toISOString().slice(0, 10);
  }

  function excelSerialToISO(serial) {
    var d = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
    return toISO(d);
  }

  function isoToExcelSerial(iso) {
    var d = parseISO(iso);
    return Math.round((d - Date.UTC(1899, 11, 30)) / 86400000);
  }

  function dayOfMonth(iso) {
    return parseISO(iso).getUTCDate();
  }

  function networkDays(startISO, endISO) {
    if (!startISO || !endISO) return 0;
    var start = parseISO(startISO);
    var end = parseISO(endISO);
    if (end < start) return 0;
    var n = 0;
    var d = new Date(start);
    while (d <= end) {
      var day = d.getUTCDay();
      if (day !== 0 && day !== 6) n += 1;
      d.setUTCDate(d.getUTCDate() + 1);
    }
    return n;
  }

  function sum(arr, pick) {
    var t = 0;
    for (var i = 0; i < arr.length; i++) t += pick ? pick(arr[i]) : arr[i];
    return t;
  }

  function lastOf(arr) {
    return arr.length ? arr[0] : null;
  }

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function defaultSettings() {
    return {
      symbol: "SOXL",
      capital: 500000,
      fee: 0.00044,
      seedSplit: 20,
      rankSplit: 10,
      splitIncrease: 0.05,
      rankHoldDays: 0,
      reinvest: 1,
      seedSplitFixed: false,
      udLadderCount: 20,
      tteolLadderCount: 15,
      buyBlocked: false,
      udStepQty: 3,
      tteolStepQty: 3,
      applySheetF8Limit: true,
      autoTransfer: false,
      showSellLoss: false,
      realizedScope: "cycle",
      extraFund: 0,
      extraInShot: false,
    };
  }

  // 매수 방식: "always" 계속 매수 · "cash" 있는 돈만 · "sell" 매도만.
  // 옛 설정(buyBlocked, j16Mode)만 있거나 옛 화면에서 나중에 바꿨으면 그 값을 따른다.
  function buyModeOf(s) {
    s = s || {};
    var rev = s.fieldRev || {};
    var oldRev = Math.max(Number(rev.buyBlocked) || 0, Number(rev.j16Mode) || 0);
    var known = s.buyMode === "always" || s.buyMode === "cash" || s.buyMode === "sell";
    if (known && oldRev <= (Number(rev.buyMode) || 0)) return s.buyMode;
    if (s.buyBlocked) return "sell";
    return s.j16Mode === "loan" ? "always" : "cash";
  }

  function setBuyMode(s, mode) {
    s.buyMode = mode === "always" || mode === "sell" ? mode : "cash";
    s.buyBlocked = s.buyMode === "sell";
    if (s.buyMode !== "sell") s.j16Mode = s.buyMode === "always" ? "loan" : "cap";
    else if (!s.j16Mode) s.j16Mode = "cap";
  }

  function extraFundOf(s) {
    var n = Number(s && s.extraFund);
    return isFiniteNumber(n) && n > 0 ? n : 0;
  }

  // 수수료까지 내고도 현금이 0 아래로 가지 않는 매수 한도
  function spendable(cash, feeRate) {
    return cash > 0 ? excelRoundDown(cash / (1 + (Number(feeRate) || 0)), 2) : 0;
  }

  function defaultMarket() {
    return {
      price: 121.82,
      changePct: 0.0523,
      rsi: null,
      lastClose: 121.82,
      prevClose: 115.76,
      closeDate: "2026-09-11",
      tradeDate: "2026-09-11",
    };
  }

  function sortNewestFirst(trades) {
    return trades.slice().sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      return (b.seq || 0) - (a.seq || 0);
    });
  }

  function rebuildTteolRanks(tteolTrades) {
    var byRank = {};
    var oldestFirst = tteolTrades.slice().sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      return (a.seq || 0) - (b.seq || 0);
    });
    for (var i = 0; i < oldestFirst.length; i++) {
      var t = oldestFirst[i];
      if (t.type === "매수") {
        byRank[t.rank] = {
          rank: t.rank,
          buyDate: t.date,
          price: t.price,
          qty: t.qty,
          amount: t.amount,
          fee: t.fee,
          cycle: t.cycle,
        };
      } else if (t.type === "매도") {
        delete byRank[t.rank];
      }
    }
    var open = [];
    Object.keys(byRank)
      .map(Number)
      .sort(function (a, b) {
        return a - b;
      })
      .forEach(function (k) {
        open.push(byRank[k]);
      });
    return open;
  }

  function firstEmptyRank(openRanks, maxRank) {
    var used = {};
    openRanks.forEach(function (r) {
      used[r.rank] = true;
    });
    var cap = maxRank > 0 ? maxRank : 40;
    for (var i = 1; i <= cap; i++) if (!used[i]) return i;
    return "";
  }

  function dayBuyCash(basePx, baseQty, rows) {
    var n = 0;
    if (basePx !== "" && basePx != null && Number(baseQty) > 0) n += Number(basePx) * Number(baseQty);
    (rows || []).forEach(function (r) {
      n += Number(r.price) * Number(r.qty);
    });
    return n;
  }

  function buildLadder(baseQty, oneShot, stepQty, steps, basePrice) {
    var rows = [];
    if (!steps || !stepQty || !(baseQty > 0) || !(oneShot > 0) || !basePrice) return rows;
    var running = baseQty;
    for (var i = 0; i < steps; i++) {
      running += stepQty;
      var price = excelRoundDown(oneShot / running, 2);
      rows.push({
        qty: stepQty,
        cumQty: running,
        price: price,
        drop: price / basePrice - 1,
      });
    }
    return rows;
  }

  function cycleEq(a, b) {
    var na = Number(a);
    var nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na === nb;
    return a === b;
  }

  function tradeAmount(t) {
    if (t && t.amount != null && t.amount !== "" && isFiniteNumber(Number(t.amount))) return Number(t.amount);
    return (Number(t && t.price) || 0) * (Number(t && t.qty) || 0);
  }

  function deployedCash(t) {
    var fee = Number(t && t.fee) || 0;
    var amount = tradeAmount(t);
    if (!t) return 0;
    if (t.type === "매수" || t.type === "떨") return amount + fee;
    if (t.type === "매도") return -amount + fee;
    return fee;
  }

  function seedUsedUpdown(trades, cycle) {
    return sum(trades, function (t) {
      if (!cycleEq(t.cycle, cycle)) return 0;
      return deployedCash(t);
    });
  }

  function seedUsedTteol(trades, cycle, openRanks) {
    var used = sum(trades, function (t) {
      if (!cycleEq(t.cycle, cycle)) return 0;
      return deployedCash(t);
    });
    (openRanks || []).forEach(function (r) {
      if (cycleEq(r.cycle, cycle)) return;
      used += deployedCash({
        type: "매수",
        amount: r.amount,
        price: r.price,
        qty: r.qty,
        fee: r.fee,
      });
    });
    return used;
  }

  function computeLp(state, derived) {
    var m = state.market;
    var last = derived.udLast;
    if (derived.B13 === 0) return m.lastClose;
    if (!last) return m.lastClose;
    // 일지에서 손으로 정한 LP. 실수 체결한 날처럼 체결가 대신 다음 거래 기준으로 쓸 값이다.
    if (Number(last.lpSet) > 0) return Number(last.lpSet);
    if (last.type === "떨") {
      var found = null;
      for (var i = 0; i < state.updownTrades.length; i++) {
        var t = state.updownTrades[i];
        if (t.cycle === last.cycle && t.type !== "떨") {
          found = t;
          break;
        }
      }
      if (found) return Number(found.lpSet) > 0 ? Number(found.lpSet) : found.price;
      if (Number(last.lp) > 0) return Number(last.lp);
      return last.date < m.closeDate ? m.prevClose : m.lastClose;
    }
    return last.price;
  }

  function buyFee(price, ordered, extra, stepQty, feeRate) {
    var base = excelRoundDown(price * ordered * feeRate, 2);
    if (!extra || !stepQty) return base;
    var perStep = excelRoundDown(price * stepQty * feeRate, 2);
    return base + (extra / stepQty) * perStep;
  }

  function sellFee(amount, feeRate) {
    return excelRoundDown(amount * feeRate, 2);
  }

  function secFee(amount) {
    return Math.max(excelRoundDown(amount * SEC_RATE, 2), SEC_MIN);
  }

  function pnlNumber(t) {
    var n = Number(t && t.pnl);
    return t && t.pnl != null && t.pnl !== "" && isFiniteNumber(n) ? n : 0;
  }

  function tteolBuyCost(buy) {
    if (!buy) return 0;
    if (buy.amount != null && buy.amount !== "" && isFiniteNumber(Number(buy.amount))) return Number(buy.amount);
    return (Number(buy.price) || 0) * (Number(buy.qty) || 0);
  }

  function repairTteolPnls(trades) {
    var repaired = false;
    var byRank = {};
    var oldestFirst = (trades || []).slice().sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      return (a.seq || 0) - (b.seq || 0);
    });
    for (var i = 0; i < oldestFirst.length; i++) {
      var t = oldestFirst[i];
      if (t.type === "매수") {
        byRank[t.rank] = t;
      } else if (t.type === "매도") {
        if (!(t.pnl != null && t.pnl !== "" && isFiniteNumber(Number(t.pnl)))) {
          var buy = byRank[t.rank];
          if (buy) {
            var amount = t.amount != null && t.amount !== "" ? Number(t.amount) : Number(t.price) * Number(t.qty);
            var fee = Number(t.fee) || 0;
            t.pnl = amount - tteolBuyCost(buy) - ((Number(buy.fee) || 0) + fee + secFee(amount));
            repaired = true;
          }
        }
        delete byRank[t.rank];
      }
    }
    return repaired;
  }

  function tradeNotional(t) {
    if (!t) return 0;
    if (t.amount != null && t.amount !== "" && isFiniteNumber(Number(t.amount))) return Number(t.amount);
    return (Number(t.price) || 0) * (Number(t.qty) || 0);
  }

  function applyCombinedFill(pool, t) {
    if (!pool) pool = { qty: 0, cost: 0 };
    if (!t) return pool;
    var qty = Number(t.qty) || 0;
    var amount = tradeNotional(t);
    if (t.type === "매수" || t.type === "떨") {
      pool.qty += qty;
      pool.cost += amount;
    } else if (t.type === "매도") {
      if (qty <= 0 || pool.qty <= 0) return pool;
      var avg = pool.cost / pool.qty;
      pool.qty -= qty;
      if (pool.qty <= 1e-9) {
        pool.qty = 0;
        pool.cost = 0;
      } else pool.cost = avg * pool.qty;
    }
    return pool;
  }

  function combinedBasis(ud, tt) {
    var rows = [];
    (ud || []).forEach(function (t) {
      if (t) rows.push(t);
    });
    (tt || []).forEach(function (t) {
      if (t) rows.push(t);
    });
    rows.sort(function (a, b) {
      if ((a.date || "") !== (b.date || "")) return a.date < b.date ? -1 : 1;
      return (Number(a.seq) || 0) - (Number(b.seq) || 0);
    });
    var pool = { qty: 0, cost: 0 };
    rows.forEach(function (t) {
      applyCombinedFill(pool, t);
    });
    pool.avg = pool.qty ? pool.cost / pool.qty : 0;
    return pool;
  }

  function compute(state, opts) {
    var s = state.settings;
    var m = state.market;
    var ud = sortNewestFirst(state.updownTrades || []);
    var tt = sortNewestFirst(state.tteolTrades || []);
    var repairedTt = repairTteolPnls(tt);
    state.updownTrades = ud;
    state.tteolTrades = tt;

    var openRanks = rebuildTteolRanks(tt);
    var udLast = lastOf(ud);
    var ttLast = lastOf(tt);

    var B13 =
      !udLast || udLast.pot == null || udLast.pot === ""
        ? 0
        : udLast.type === "매수" || udLast.type === "떨"
          ? udLast.pot
          : udLast.pot - 1;
    var C13 = !udLast || udLast.holdQty == null || udLast.holdQty === "" ? 0 : udLast.holdQty;
    var H13 = openRanks.length;
    var I13 = sum(openRanks, function (r) {
      return r.qty || 0;
    });
    var F8 = B13 + H13;

    var udCycle = udLast && udLast.cycle != null ? udLast.cycle : 0;
    var ttCycle = ttLast && ttLast.cycle != null ? ttLast.cycle : 0;
    var B8 = F8 === 0 ? Math.max(udCycle, ttCycle) + 1 : Math.max(udCycle, ttCycle);

    var D13 = sum(ud, function (t) {
      return t.cycle === B8 ? pnlNumber(t) : 0;
    });
    var J13 = sum(tt, function (t) {
      return t.cycle === B8 ? pnlNumber(t) : 0;
    });
    var K13 = 0 + J13;

    var K3 =
      sum(ud, function (t) {
        return pnlNumber(t);
      }) +
      sum(tt, function (t) {
        return pnlNumber(t);
      });
    var L3 = s.capital ? K3 / s.capital : 0;
    var I3 = (B13 === 0 ? K3 : K3 - D13 - J13) * s.reinvest;

    var J3;
    if (s.seedSplitFixed || !s.splitIncrease) {
      J3 = s.seedSplit;
    } else {
      var splitAdd = !s.capital ? 0 : excelRoundDown(I3 / s.capital / s.splitIncrease, 0) / 10;
      var split = s.seedSplit + splitAdd;
      J3 = split <= s.seedSplit + 5 ? split : s.seedSplit + 5;
    }

    var mode = buyModeOf(s);
    var extra = extraFundOf(s);
    var C8 = s.capital + I3 + extra;
    var E16 = seedUsedUpdown(ud, B8);
    var K16 = seedUsedTteol(tt, B8, openRanks);
    var D8 = C8 - E16 - K16;
    var E8 = C8 ? 1 - D8 / C8 : 0;
    var G8 = C13 + I13;
    var H8 = D13 + J13;
    var I8 = C8 ? H8 / C8 : 0;

    var avg = udLast && udLast.avg != null ? udLast.avg : 0;
    var livePx = Number(m.price);
    var closePx = Number(m.lastClose);
    var profitPx = isFiniteNumber(closePx) && closePx > 0 ? closePx : livePx;
    var E13 = (profitPx - avg) * C13 + D13;
    var F13 = C8 ? E13 / C8 : 0;
    var L13 = C8 ? K13 / C8 : 0;

    var I16;
    if (!s.splitIncrease) I16 = s.rankSplit;
    else if (s.rankSplit === true) I16 = 0;
    else {
      var rAdd = !s.capital ? 0 : excelRoundDown(I3 / s.capital / s.splitIncrease, 0) / 10;
      var rSplit = s.rankSplit + rAdd;
      I16 = rSplit <= s.rankSplit + 5 ? rSplit : s.rankSplit + 5;
    }

    var shotBase = s.extraInShot ? C8 : s.capital + I3;
    var D16 = excelRoundDown(J3 ? shotBase / J3 : 0, 2);
    // 꿈통 시트 J16 = MIN(IF(I16=0,D16,D16+IF(E13+K13<0,0,E13+K13)*N3/I16), D8-D16)
    // 계속 매수(대출 시트): IF(I16=0,D16,D16+(K13*N3)/I16)
    var loan = mode === "always" || (mode === "sell" && s.j16Mode === "loan");
    var pool = loan ? K13 : (E13 + K13 < 0 ? 0 : E13 + K13);
    var rawJ16 = !I16 ? D16 : D16 + (pool * s.reinvest) / I16;
    // 실제로 남은 현금. D8은 지난 사이클에 산 랭크를 이번 사이클에 팔면 산 돈을 빼먹고,
    // 업다운 0 + 떨 잔여일 때는 이번 사이클 손익을 두 번 세서 커진다.
    var openCost = sum(openRanks, function (r) {
      return deployedCash({ type: "매수", amount: r.amount, price: r.price, qty: r.qty, fee: r.fee });
    });
    // 재투자율이 낮아도 지난 손실은 이미 나간 돈이다
    var carried = K3 - D13 - J13;
    var cash = s.capital + extra + (carried > 0 ? carried * s.reinvest : carried) - E16 - openCost + J13;
    var canSpend = spendable(cash, s.fee);
    var udBudget = D16;
    if (mode === "sell") udBudget = 0;
    else if (mode === "cash" && !s.udNoCashLimit) udBudget = Math.min(D16, canSpend);
    var ttBudget = rawJ16;
    if (mode === "sell") ttBudget = 0;
    else if (mode === "cash") ttBudget = Math.max(0, Math.min(rawJ16, canSpend - Math.min(D16, canSpend)));
    var J16 = mode === "cash" ? ttBudget : rawJ16;
    var F16 = E16 + K16 ? E16 / (E16 + K16) : 0;
    var L16 = E16 + K16 ? K16 / (E16 + K16) : 0;

    var derived = { B13: B13, C13: C13, H13: H13, F8: F8, udLast: udLast, openRanks: openRanks };
    var D19 = computeLp(state, derived);

    var C19 = F8 === 0 ? excelRound(D19 * 1.1, 2) : excelRound(D19 * (1 - 0.002 * (20 / J3) * F8), 2);
    var B19 = C19 ? excelRoundDown(udBudget / C19, 0) : 0;
    var E19 = B13 ? excelRoundDown(C13 / B13, 0) : "";
    var F19 = C13 === 0 ? "" : D19;

    var sheetF8Blocks = F8 >= J3 - 1;
    var I19 = sheetF8Blocks ? "" : excelRound(m.lastClose - 0.01, 2);
    var H19 = I19 === "" ? "" : excelRoundDown(ttBudget / I19, 0);
    if (H19 !== "" && !(H19 > 0)) {
      I19 = "";
      H19 = "";
    }

    // 있는 돈만: 남은 돈이 1회 매수금에 못 미치면 계단 없이 그 돈을 전부 1회 매수에 쓴다
    var udShort = mode === "cash" && !s.udNoCashLimit && udBudget < D16 - 0.005;
    var ttShort = mode === "cash" && ttBudget < rawJ16 - 0.005;
    var udLadder = udShort ? [] : buildLadder(B19, udBudget, s.udStepQty, s.udLadderCount, C19);
    var ttLadder = I19 === "" || ttShort ? [] : buildLadder(H19, ttBudget, s.tteolStepQty, s.tteolLadderCount, I19);
    var udDayBuy = dayBuyCash(C19, B19, udLadder);
    var ttDayBuy = I19 === "" ? "" : dayBuyCash(I19, H19, ttLadder);

    var ttCost = 0;
    for (var ti = 0; ti < openRanks.length; ti++) {
      var tr = openRanks[ti];
      ttCost += tr.amount != null && tr.amount !== "" ? Number(tr.amount) : Number(tr.price) * Number(tr.qty);
    }
    var basis = combinedBasis(ud, tt);
    var holdQty = basis.qty;
    var combAvg = basis.avg;
    var mark = profitPx;
    var udEval = C13 ? (mark - avg) * C13 : 0;
    var udEvalPct = avg && C13 ? mark / avg - 1 : "";
    var ttAvg = I13 ? ttCost / I13 : 0;
    var ttEval = I13 ? (mark - ttAvg) * I13 : 0;
    var ttEvalPct = ttAvg ? mark / ttAvg - 1 : "";
    var combEval = holdQty ? (mark - combAvg) * holdQty : 0;
    var combEvalPct = combAvg && holdQty ? mark / combAvg - 1 : "";

    var sellTargets = openRanks
      .map(function (r) {
        var sellPrice = excelRound(r.price * (1 + (r.sellRate || 0)), 2);
        return {
          rank: r.rank,
          buyDate: r.buyDate,
          holdDays: networkDays(r.buyDate, m.tradeDate || m.closeDate),
          price: r.price,
          qty: r.qty,
          sellPrice: sellPrice,
        };
      })
      .filter(function (r) {
        return r.sellPrice != null;
      })
      .sort(function (a, b) {
        return a.sellPrice - b.sellPrice;
      });

    var remainRank = "";
    if (B13 === 0 && openRanks.length) remainRank = openRanks[0].rank;
    var overRank = "";
    if (s.rankHoldDays) {
      for (var ri = 0; ri < openRanks.length; ri++) {
        var hd = networkDays(openRanks[ri].buyDate, m.tradeDate || m.closeDate);
        if (hd > s.rankHoldDays) {
          overRank = openRanks[ri].rank;
          break;
        }
      }
    }
    var C54 = "";
    if (remainRank === "" && overRank === "") C54 = "";
    else if (overRank === "") C54 = remainRank;
    else if (remainRank === "") C54 = overRank;
    else C54 = Math.min(remainRank, overRank);

    var suggestedUd = { type: "" };
    var suggestedTt = { type: "" };
    if (!(opts && opts.skipSuggest)) {
      suggestedUd = suggestFromPending(state, "ud", opts);
      suggestedTt = suggestFromPending(state, "tteol", opts);
    }
    if (suggestedTt && suggestedTt.type === "매수" && suggestedTt.orderPrice && suggestedTt.date === m.closeDate) {
      I19 = suggestedTt.orderPrice;
      H19 = suggestedTt.orderQty;
      ttLadder = suggestedTt.orderLadder || [];
      ttDayBuy = dayBuyCash(I19, H19, ttLadder);
    }

    return {
      I3: I3,
      J3: J3,
      K3: K3,
      L3: L3,
      B8: B8,
      C8: C8,
      D8: D8,
      E8: E8,
      F8: F8,
      G8: G8,
      H8: H8,
      I8: I8,
      B13: B13,
      C13: C13,
      D13: D13,
      E13: E13,
      F13: F13,
      H13: H13,
      I13: I13,
      J13: J13,
      K13: K13,
      L13: L13,
      D16: D16,
      E16: E16,
      buyMode: mode,
      extraFund: extra,
      cash: cash,
      canSpend: canSpend,
      udBudget: udBudget,
      ttBudget: ttBudget,
      udShort: udShort,
      ttShort: ttShort,
      rawJ16: rawJ16,
      F16: F16,
      I16: I16,
      J16: J16,
      K16: K16,
      L16: L16,
      B19: B19,
      C19: C19,
      D19: D19,
      E19: E19,
      F19: F19,
      H19: H19,
      I19: I19,
      avg: avg,
      combAvg: combAvg,
      basisCost: basis.cost,
      holdQty: holdQty,
      udEval: udEval,
      udEvalPct: udEvalPct,
      ttAvg: ttAvg,
      ttEval: ttEval,
      ttEvalPct: ttEvalPct,
      combEval: combEval,
      combEvalPct: combEvalPct,
      udDayBuy: udDayBuy,
      ttDayBuy: ttDayBuy,
      udLadder: udLadder,
      ttLadder: ttLadder,
      openRanks: openRanks.map(function (r) {
        return {
          rank: r.rank,
          buyDate: r.buyDate,
          holdDays: networkDays(r.buyDate, m.tradeDate || m.closeDate),
          price: r.price,
          qty: r.qty,
          amount: r.amount,
          fee: r.fee,
          sellPrice: excelRound(r.price * (1 + (r.sellRate || 0)), 2),
          sellRate: r.sellRate || 0,
        };
      }),
      C54: C54,
      sellTargets: sellTargets,
      suggestedUd: suggestedUd,
      suggestedTt: suggestedTt,
      udLast: udLast,
      ttLast: ttLast,
      repairedTt: repairedTt,
    };
  }

  function hasTradeOn(trades, date) {
    return (trades || []).some(function (t) {
      return t.date === date;
    });
  }

  function previousTradingDate(iso) {
    if (!iso) return "";
    var d = parseISO(iso);
    d.setUTCDate(d.getUTCDate() - 1);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
      d.setUTCDate(d.getUTCDate() - 1);
    }
    return toISO(d);
  }

  function nextTradingDate(iso) {
    if (!iso) return "";
    var d = parseISO(iso);
    d.setUTCDate(d.getUTCDate() + 1);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
      d.setUTCDate(d.getUTCDate() + 1);
    }
    return toISO(d);
  }

  function closePriceMap(m) {
    var map = {};
    function put(date, px) {
      px = Number(px);
      if (date && isFiniteNumber(px) && px > 0) map[date] = px;
    }
    (m.closeHistory || []).forEach(function (h) {
      put(h.date, h.close);
    });
    put(m.closeDate, m.lastClose);
    var prevDate = m.prevCloseDate || (m.closeDate ? previousTradingDate(m.closeDate) : "");
    put(prevDate, m.prevClose);
    return map;
  }

  function pendingFillSession(state, which, afterDate) {
    var m = state.market || {};
    var trades = which === "tteol" ? state.tteolTrades : state.updownTrades;
    var last = lastOf(sortNewestFirst(trades || []));
    var closeDate = m.closeDate || "";
    if (!closeDate) return null;
    var prices = closePriceMap(m);
    var cursor = afterDate
      ? nextTradingDate(afterDate)
      : last && last.date
        ? nextTradingDate(last.date)
        : closeDate;
    if (!cursor || cursor > closeDate) return null;
    var guard = 0;
    while (cursor && cursor <= closeDate && guard++ < 40) {
      if (!hasTradeOn(trades, cursor) && prices[cursor]) {
        var prevD = previousTradingDate(cursor);
        var prevPx = prices[prevD];
        if (!(isFiniteNumber(prevPx) && prevPx > 0)) {
          if (cursor === closeDate) prevPx = Number(m.prevClose);
          else if (last && last.date === prevD && last.price) prevPx = Number(last.price);
          else prevPx = Number(m.prevPrevClose);
        }
        if (!(isFiniteNumber(prevPx) && prevPx > 0) && isFiniteNumber(Number(m.prevClose)) && Number(m.prevClose) > 0) {
          prevPx = Number(m.prevClose);
        }
        if (!(isFiniteNumber(prevPx) && prevPx > 0)) prevPx = prices[cursor];
        return {
          date: cursor,
          lastClose: prices[cursor],
          prevClose: prevPx,
          isPast: cursor !== closeDate,
        };
      }
      cursor = nextTradingDate(cursor);
    }
    return null;
  }

  function sessionForDate(state, date) {
    var m = state.market || {};
    var prices = closePriceMap(m);
    var px = prices[date];
    if (!(isFiniteNumber(px) && px > 0) && date === m.closeDate) px = Number(m.lastClose);
    var prevD = previousTradingDate(date);
    var prevPx = prices[prevD];
    if (!(isFiniteNumber(prevPx) && prevPx > 0) && date === m.closeDate) prevPx = Number(m.prevClose);
    if (!(isFiniteNumber(px) && px > 0)) return { date: date, missing: true };
    if (!(isFiniteNumber(prevPx) && prevPx > 0)) prevPx = px;
    return {
      date: date,
      lastClose: px,
      prevClose: prevPx,
      isPast: date !== m.closeDate,
    };
  }

  // 주문은 그날 체결 전 장부와 전일 종가로 나갔다. 장부도 그때 값(가격·한도)으로 적는다.
  function setDayBudget(virt, d, date) {
    if (d.buyMode !== "cash" && d.B13 !== 0) return;
    var pre = clone(virt);
    function before(t) {
      return t.date !== date;
    }
    pre.updownTrades = (pre.updownTrades || []).filter(before);
    pre.tteolTrades = (pre.tteolTrades || []).filter(before);
    pre.market.lastClose = virt.market.prevClose;
    var p = compute(pre, { skipSuggest: true });
    if (d.B13 === 0) d.C19 = p.C19;
    if (d.buyMode === "cash") {
      d.udBudget = p.udBudget;
      d.ttBudget = p.ttBudget;
      d.udShort = p.udShort;
      d.ttShort = p.ttShort;
    }
    d.B19 = d.C19 ? excelRoundDown(d.udBudget / d.C19, 0) : 0;
  }

  // 매수 설정을 바꾼 날까지는 새 설정으로 주문한 적이 없다. 사지 않은 매수를 적지 않는다.
  function beforeBuyChange(state, sug, date) {
    var from = state.settings.buyChangedClose;
    if (!sug || sug.type !== "매수" || !from || date > from) return sug;
    return { type: "", reason: "매수 설정을 바꾸기 전 날 · 매수 안 적음" };
  }

  // 떨 하루치 제안. 내린 날은 체결된 매도를 먼저 적고,
  // 매수는 그날 매도를 적기 전 장부로 판단한다(주문은 매도 체결 전에 나갔다).
  function suggestTteolDay(virt, d, date) {
    d.downDaySell = true;
    var sug = suggestTteol(virt, d);
    if (sug && sug.type === "매도") return sug;
    var m = virt.market;
    if (!(m.lastClose <= excelRound(m.prevClose - 0.01, 2))) return sug;
    function soldToday(t) {
      return t.date === date && t.type === "매도";
    }
    if (!(virt.tteolTrades || []).some(soldToday)) return sug;
    var vb = clone(virt);
    vb.tteolTrades = vb.tteolTrades.filter(function (t) {
      return !soldToday(t);
    });
    var db = compute(vb, { skipSuggest: true });
    setDayBudget(vb, db, date);
    return suggestTteol(vb, db);
  }

  function suggestForSession(state, which, session) {
    if (!session || !session.date) return { type: "", reason: "날짜 없음", date: "" };
    if (session.missing) return { type: "", reason: "해당 날짜 종가 없음", date: session.date };
    var virt = clone(state);
    virt.market = Object.assign({}, state.market, {
      closeDate: session.date,
      tradeDate: session.date,
      lastClose: session.lastClose,
      prevClose: session.prevClose,
      phase: "POST_MKT",
    });
    if (which === "tteol") {
      virt.updownTrades = (virt.updownTrades || []).filter(function (t) {
        return t.date !== session.date;
      });
    }
    var d = compute(virt, { skipSuggest: true });
    setDayBudget(virt, d, session.date);
    var sug = which === "tteol" ? suggestTteolDay(virt, d, session.date) : suggestUpdown(virt, d);
    sug = beforeBuyChange(state, sug, session.date);
    if (!sug) sug = { type: "", reason: "체결 없음" };
    sug.date = session.date;
    return sug;
  }

  function suggestFromPending(state, which, opts) {
    var asOf = opts && opts.fillAsOf;
    if (asOf) return suggestForSession(state, which, sessionForDate(state, asOf));
    var after = "";
    var lastEmpty = null;
    for (var n = 0; n < 40; n++) {
      var session = pendingFillSession(state, which, after);
      if (!session) break;
      var virt = clone(state);
      virt.market = Object.assign({}, state.market, {
        closeDate: session.date,
        tradeDate: session.date,
        lastClose: session.lastClose,
        prevClose: session.prevClose,
        phase: "POST_MKT",
      });
      if (which === "tteol") {
        virt.updownTrades = (virt.updownTrades || []).filter(function (t) {
          return t.date !== session.date;
        });
      }
      var d = compute(virt, { skipSuggest: true });
      setDayBudget(virt, d, session.date);
      var sug = which === "tteol" ? suggestTteolDay(virt, d, session.date) : suggestUpdown(virt, d);
      sug = beforeBuyChange(state, sug, session.date);
      if (sug && sug.type) {
        sug.date = session.date;
        return sug;
      }
      lastEmpty = sug;
      after = session.date;
    }
    if (lastEmpty) return lastEmpty;
    var trades = which === "tteol" ? state.tteolTrades : state.updownTrades;
    var last = lastOf(sortNewestFirst(trades || []));
    if (last && last.date === (state.market && state.market.closeDate)) {
      return { type: "", reason: which === "tteol" ? "당일 떨 체결 있음" : "당일 업다운 체결 있음" };
    }
    return { type: "", reason: "체결 없음" };
  }

  function suggestUpdown(state, d) {
    var m = state.market;
    var s = state.settings;
    if (d.udLast && d.udLast.date === m.closeDate) {
      return { type: "", reason: "당일 업다운 체결 있음" };
    }
    var type = "";
    if (d.B13 === 0) {
      if (m.lastClose <= d.C19) type = "매수";
    } else {
      if (m.lastClose <= d.C19) type = "매수";
      else if (d.F19 !== "" && m.lastClose >= d.F19) type = "매도";
    }
    if (!type) return { type: "", reason: "밴드 밖 (미체결)" };
    if (type === "매수" && d.buyMode === "sell") return { type: "", reason: "매도만 · 매수 안 함" };

    var pot;
    if (type === "매수") {
      if (!d.udLast) pot = 1;
      else if (d.udLast.type === "매수" || d.udLast.type === "떨") pot = d.udLast.pot + 1;
      else pot = d.udLast.pot;
    } else {
      if (d.udLast.type === "매수" || d.udLast.type === "떨") pot = d.udLast.pot;
      else pot = d.udLast.pot - 1;
    }

    var fill = m.lastClose;
    var qty;
    var ordered;
    if (type === "매도") {
      qty = d.E19 || 0;
      ordered = qty;
    } else {
      var available = excelRoundDown(d.udBudget / fill, 0);
      ordered = d.B19;
      if (!(ordered > 0)) return { type: "", reason: "남은 돈 부족 · 매수 안 함" };
      qty = d.udShort ? ordered : ordered + s.udStepQty * Math.min(quotient(available - ordered, s.udStepQty), s.udLadderCount);
    }

    var amount = fill * qty;
    var fee =
      type === "매도"
        ? sellFee(amount, s.fee)
        : buyFee(fill, ordered, qty - ordered, s.udStepQty, s.fee);
    var prevHold = d.C13;
    var prevCost = d.udLast ? d.udLast.cost || 0 : 0;
    var prevAvg = d.udLast ? d.udLast.avg || 0 : 0;
    var hold = type === "매수" ? prevHold + qty : prevHold - qty;
    var cost = type === "매수" ? prevCost + amount : prevAvg * hold;
    var avg = type === "매수" ? (hold ? cost / hold : 0) : prevAvg;
    var sec = type === "매도" ? secFee(amount) : 0;
    var buySideFee = type === "매도" ? excelRoundUp(prevAvg * qty * s.fee, 2) : 0;
    var pnl = type === "매수" ? "" : amount - qty * avg - (fee + buySideFee + sec);
    var cycle = prevHold === 0 && type === "매수" ? (d.udLast ? d.udLast.cycle + 1 : 1) : d.udLast ? d.udLast.cycle : 1;
    if (type === "매수" && prevHold === 0 && d.udLast && d.udLast.holdQty === 0) {
      cycle = d.udLast.cycle + 1;
    }

    return {
      type: type,
      pot: pot,
      price: fill,
      qty: qty,
      ordered: ordered,
      stepShares: type === "매수" ? Math.max(0, qty - ordered) : 0,
      amount: amount,
      fee: fee,
      holdQty: hold,
      cost: cost,
      avg: avg,
      pnl: pnl,
      cycle: cycle,
      sec: sec,
    };
  }

  function suggestTteol(state, d) {
    var m = state.market;
    var s = state.settings;
    if (d.ttLast && d.ttLast.date === m.closeDate && d.ttLast.type === "매수") {
      /* 당일 매수 있으면 같은 날 그 랭크 매도만 금지. 다른 랭크 매도는 가능 */
    }

    var type = "";
    var rank = "";
    var downHit = null;
    if (d.downDaySell && m.lastClose <= excelRound(m.prevClose - 0.01, 2)) {
      // 내린 날에도 LOC 매도는 종가가 매도가 이상이면 체결된다. 그날 산 랭크는 빼고 먼저 적는다.
      for (var di = 0; di < d.sellTargets.length; di++) {
        var dt = d.sellTargets[di];
        if (dt.sellPrice <= m.lastClose && dt.buyDate !== m.closeDate) {
          downHit = dt;
          break;
        }
      }
    }
    if (downHit) {
      type = "매도";
      rank = downHit.rank;
    } else if (m.lastClose <= excelRound(m.prevClose - 0.01, 2)) {
      if (d.buyMode === "sell") return { type: "", reason: "매도만 · 매수 안 함" };
      if (d.ttLast && d.ttLast.date === m.closeDate) {
        return { type: "", reason: "당일 떨 체결 있음" };
      }
      if (d.F8 >= d.J3 - 1) {
        if (!(d.udLast && d.udLast.date === m.closeDate)) {
          return { type: "", reason: "시트 F8≥J3−1 제한" };
        }
      }
      rank = firstEmptyRank(d.openRanks, Math.max(20, Math.ceil(d.J3)));
      if (!rank) return { type: "", reason: "랭크 분할 가득" };
      type = "매수";
    } else {
      var hit = null;
      for (var i = 0; i < d.sellTargets.length; i++) {
        if (d.sellTargets[i].sellPrice <= m.lastClose) {
          hit = d.sellTargets[i];
          break;
        }
      }
      if (!hit) return { type: "", reason: "하락 아님 · 매도 지정 미도달" };
      if (hit.buyDate === m.closeDate) {
        return { type: "", reason: "당일 매수 랭크는 당일 매도 없음" };
      }
      type = "매도";
      rank = hit.rank;
    }

    var fill = m.lastClose;
    var qty;
    var ordered;
    var amount;
    var fee;
    if (type === "매도") {
      var pos = d.openRanks.filter(function (r) {
        return r.rank === rank;
      })[0];
      qty = pos.qty;
      amount = fill * qty;
      fee = sellFee(amount, s.fee);
      var sec = secFee(amount);
      var buyCost =
        pos.amount != null && pos.amount !== "" && isFiniteNumber(Number(pos.amount))
          ? Number(pos.amount)
          : Number(pos.price) * Number(pos.qty);
      var posBuyFee = Number(pos.fee) || 0;
      var pnl = amount - buyCost - (posBuyFee + fee + sec);
      var cycle = pos && pos.cycle != null && pos.cycle !== "" ? pos.cycle : d.B8 || 1;
      return {
        type: type,
        rank: rank,
        price: fill,
        qty: qty,
        ordered: qty,
        stepShares: 0,
        amount: amount,
        fee: fee,
        pnl: pnl,
        cycle: cycle,
        sec: sec,
      };
    }

    var available = excelRoundDown(d.ttBudget / fill, 0);
    var orderPx = excelRound(m.prevClose - 0.01, 2);
    ordered = excelRoundDown(d.ttBudget / orderPx, 0);
    if (!(ordered > 0)) return { type: "", reason: "남은 돈 부족 · 매수 안 함" };
    qty = d.ttShort ? ordered : ordered + s.tteolStepQty * Math.min(quotient(available - ordered, s.tteolStepQty), s.tteolLadderCount);
    amount = fill * qty;
    fee = buyFee(fill, ordered, qty - ordered, s.tteolStepQty, s.fee);
    return {
      type: type,
      rank: rank,
      price: fill,
      qty: qty,
      ordered: ordered,
      stepShares: Math.max(0, qty - ordered),
      amount: amount,
      fee: fee,
      pnl: "",
      cycle: ttNewCycleOnBuy(d),
      sec: 0,
      orderPrice: orderPx,
      orderQty: ordered,
      orderLadder: d.ttShort ? [] : buildLadder(ordered, d.ttBudget, s.tteolStepQty, s.tteolLadderCount, orderPx),
    };
  }

  function ttNewCycleOnBuy(d) {
    return d.B8 || 1;
  }

  function nextSeq(trades, date) {
    var max = 0;
    trades.forEach(function (t) {
      if (t.date === date && (t.seq || 0) > max) max = t.seq;
    });
    return max + 1;
  }

  function oldestFirstTrades(trades) {
    return (trades || []).slice().sort(function (a, b) {
      if ((a.date || "") !== (b.date || "")) return a.date < b.date ? -1 : 1;
      return (a.seq || 0) - (b.seq || 0);
    });
  }

  // Automatic close fixes may only nudge fills by cents. A bigger jump is a bad quote, not an official revision:
  // leave the fill alone and let the log flag the gap for the user.
  var AUTO_RETARGET_MAX = 0.05;

  function retargetCloseFills(book, date, oldClose, nextClose, force) {
    if (!book || !date) return false;
    oldClose = Number(oldClose);
    nextClose = Number(nextClose);
    if (!isFiniteNumber(oldClose) || !isFiniteNumber(nextClose) || oldClose <= 0 || nextClose <= 0) return false;
    if (Math.abs(oldClose - nextClose) <= 1e-6) return false;
    if (!force && Math.abs(oldClose - nextClose) > AUTO_RETARGET_MAX + 1e-9) return false;
    var feeRate = book.settings && book.settings.fee;
    var changed = false;
    function patch(list, side) {
      if (!list || !list.length) return;
      var touched = [];
      for (var i = 0; i < list.length; i++) {
        var t = list[i];
        if (!t || t.date !== date) continue;
        if (Math.abs(Number(t.price) - oldClose) > 1e-4) continue;
        t.price = nextClose;
        t.editedAt = Date.now();
        var qty = Number(t.qty) || 0;
        t.amount = nextClose * qty;
        if (!(Number(t.fee) < 0)) t.fee = excelRoundDown(t.amount * (Number(feeRate) || 0), 2);
        touched.push(t);
      }
      if (!touched.length) return;
      changed = true;
      for (var k = 0; k < touched.length; k++) recomputeFromEdit(list, touched[k], side, feeRate, "price");
    }
    patch(book.updownTrades, "ud");
    patch(book.tteolTrades, "tt");
    return changed;
  }

  // A revision that equals another day's close is a copied quote (e.g. the next session's close arriving
  // under an older session date after midnight ET), never an official correction.
  function closeCopiedFrom(list, date, close) {
    var n = Number(close);
    if (!list || !isFiniteNumber(n)) return "";
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (!r || !r.date || r.date === date) continue;
      if (Math.abs(Number(r.close) - n) <= 1e-4) return r.date;
    }
    return "";
  }

  function acceptCloseRevision(oldClose, nextClose, date, latestDate, settle, list) {
    var oldN = Number(oldClose);
    var nextN = Number(nextClose);
    if (!isFiniteNumber(oldN) || !isFiniteNumber(nextN) || oldN <= 0 || nextN <= 0) return false;
    if (Math.abs(oldN - nextN) <= 1e-6) return false;
    if (list && closeCopiedFrom(list, date, nextN)) return false;
    if (date && latestDate && String(date) < String(latestDate)) return Math.abs(oldN - nextN) <= 0.05;
    if (settle) return true;
    return Math.abs(oldN - nextN) <= 0.05;
  }

  function retargetBooks(state, date, oldClose, nextClose, force) {
    if (!state) return false;
    var changed = false;
    var seen = [];
    function once(book) {
      if (!book || seen.indexOf(book) !== -1) return;
      seen.push(book);
      if (retargetCloseFills(book, date, oldClose, nextClose, force)) changed = true;
    }
    once(state);
    var accounts = state.accounts || {};
    Object.keys(accounts).forEach(function (id) {
      once(accounts[id]);
    });
    return changed;
  }

  function updownCycleOn(trades, date) {
    var found = null;
    (trades || []).forEach(function (t) {
      if (!t || !t.date || t.date > date) return;
      if (!found || t.date > found.date || (t.date === found.date && (Number(t.seq) || 0) >= (Number(found.seq) || 0))) found = t;
    });
    if (!found || found.cycle == null || found.cycle === "") return null;
    return found.cycle;
  }

  function repairTteolCycles(state) {
    if (!state || !state.accounts) return false;
    var changed = false;
    var seen = [];
    function patch(list, ud) {
      if (!list || seen.indexOf(list) !== -1) return;
      seen.push(list);
      var rows = [];
      for (var i = 0; i < list.length; i++) if (list[i]) rows.push(list[i]);
      rows.sort(function (a, b) {
        if ((a.date || "") !== (b.date || "")) return a.date < b.date ? -1 : 1;
        return (Number(a.seq) || 0) - (Number(b.seq) || 0);
      });
      var open = {};
      rows.forEach(function (t) {
        if (t.type === "매수") {
          var next = updownCycleOn(ud, t.date);
          if (next != null && !cycleEq(t.cycle, next)) {
            t.cycle = next;
            t.editedAt = Date.now();
            changed = true;
          }
          open[t.rank] = t.cycle;
        } else if (t.type === "매도") {
          var bought = open[t.rank];
          if (bought != null && !cycleEq(t.cycle, bought)) {
            t.cycle = bought;
            t.editedAt = Date.now();
            changed = true;
          }
          delete open[t.rank];
        }
      });
    }
    ["1", "2"].forEach(function (id) {
      var book = state.accounts[id];
      if (!book) return;
      patch(book.tteolTrades, book.updownTrades);
    });
    var active = state.accounts[state.accountId || "1"];
    if (active && state.tteolTrades && state.tteolTrades !== active.tteolTrades) {
      patch(state.tteolTrades, state.updownTrades || active.updownTrades);
    }
    return changed;
  }

  function fillSig(t) {
    var px = Number(t.price);
    return [
      t.date || "",
      t.type || "",
      t.pot == null || t.pot === "" ? "" : t.pot,
      t.rank == null || t.rank === "" ? "" : t.rank,
      isFiniteNumber(px) ? px.toFixed(4) : "",
      t.qty == null || t.qty === "" ? "" : t.qty,
    ].join("|");
  }

  function collapseFills(list) {
    var kept = {};
    var order = [];
    var dropped = [];
    (list || []).forEach(function (t) {
      if (!t) return;
      var sig = fillSig(t);
      var prev = kept[sig];
      if (!prev) {
        kept[sig] = t;
        order.push(sig);
        return;
      }
      var pe = Number(prev.editedAt) || 0;
      var te = Number(t.editedAt) || 0;
      var drop = t;
      if ((te && !pe) || (te && pe && te < pe)) {
        drop = prev;
        kept[sig] = t;
      }
      if (drop && drop.id) dropped.push("id:" + drop.id);
    });
    var rows = order.map(function (sig) {
      return kept[sig];
    });
    rows.sort(function (a, b) {
      if ((a.date || "") !== (b.date || "")) return a.date < b.date ? 1 : -1;
      return (Number(b.seq) || 0) - (Number(a.seq) || 0);
    });
    return { list: rows, dropped: dropped };
  }

  function pushDeletedIds(list, ids) {
    var cur = (list || []).slice();
    (ids || []).forEach(function (id) {
      if (id && cur.indexOf(id) < 0) cur.push(id);
    });
    if (cur.length > 4000) cur = cur.slice(cur.length - 4000);
    return cur;
  }

  function repairDuplicateFills(state) {
    if (!state || !state.accounts) return false;
    var changed = false;
    function apply(book, tradeKey, delKey) {
      var collapsed = collapseFills(book[tradeKey]);
      if (!collapsed.dropped.length) return;
      book[tradeKey] = collapsed.list;
      book[delKey] = pushDeletedIds(book[delKey], collapsed.dropped);
      changed = true;
    }
    ["1", "2"].forEach(function (id) {
      var book = state.accounts[id];
      if (!book) return;
      apply(book, "updownTrades", "deletedUd");
      apply(book, "tteolTrades", "deletedTt");
    });
    var active = state.accounts[state.accountId || "1"];
    if (state.updownTrades && (!active || state.updownTrades !== active.updownTrades)) {
      apply(state, "updownTrades", "deletedUd");
    }
    if (state.tteolTrades && (!active || state.tteolTrades !== active.tteolTrades)) {
      apply(state, "tteolTrades", "deletedTt");
    }
    if (changed && active) {
      state.deletedUd = pushDeletedIds(active.deletedUd, state.deletedUd);
      state.deletedTt = pushDeletedIds(active.deletedTt, state.deletedTt);
      active.deletedUd = state.deletedUd;
      active.deletedTt = state.deletedTt;
      state.updownTrades = active.updownTrades;
      state.tteolTrades = active.tteolTrades;
    }
    return changed;
  }

  function repairAccountSheets(state) {
    if (!state || !state.accounts) return false;
    var changed = repairDuplicateFills(state) || repairTteolCycles(state);
    var rev = Date.now();
    function patchSettings(id, fn) {
      var book = state.accounts[id];
      if (!book || !book.settings) return;
      var before = JSON.parse(JSON.stringify(book.settings));
      if (!fn(book.settings)) return;
      var now = Date.now();
      if (!book.settings.fieldRev || typeof book.settings.fieldRev !== "object") book.settings.fieldRev = {};
      Object.keys(book.settings).forEach(function (k) {
        if (k === "fieldRev") return;
        if (JSON.stringify(before[k]) !== JSON.stringify(book.settings[k])) book.settings.fieldRev[k] = now;
      });
      book.settingsRev = rev;
      if (state.accountId === id) state.settingsRev = rev;
      changed = true;
    }
    patchSettings("1", function (s) {
      if (s.ladderSheetSync) return false;
      if (Number(s.udLadderCount) !== 14 || Number(s.tteolLadderCount) !== 14) return false;
      if (Number(s.udStepQty) !== 5 || Number(s.tteolStepQty) !== 5) return false;
      s.udLadderCount = 20;
      s.tteolLadderCount = 20;
      s.ladderSheetSync = 1;
      return true;
    });
    patchSettings("2", function (s) {
      if (s.j16Mode) return false;
      s.j16Mode = "loan";
      return true;
    });
    var seen = [];
    function zeroFlatRoundTrip(list) {
      if (!list || seen.indexOf(list) !== -1) return;
      seen.push(list);
      list.forEach(function (t) {
        if (!t || t.type !== "매도" || t.date !== "2026-08-27") return;
        if (Number(t.rank) !== 1 || Number(t.qty) !== 192) return;
        if (Math.abs(Number(t.price) - 129.1) > 1e-6) return;
        var pnl = Number(t.pnl);
        if (!isFiniteNumber(pnl) || Math.abs(pnl + 0.56) > 0.02) return;
        t.pnl = 0;
        t.editedAt = Date.now();
        changed = true;
      });
    }
    var book1 = state.accounts["1"];
    if (book1) zeroFlatRoundTrip(book1.tteolTrades);
    if (state.accountId === "1") zeroFlatRoundTrip(state.tteolTrades);
    return changed;
  }

  function repairOffCentPrices(state) {
    if (!state) return false;
    var changed = false;
    var seen = [];
    function patchList(list) {
      (list || []).forEach(function (t) {
        if (!t) return;
        var px = Number(t.price);
        var qty = Number(t.qty) || 0;
        if (!isFiniteNumber(px) || px <= 0 || !qty) return;
        var rounded = excelRound(px, 2);
        if (Math.abs(px - rounded) <= 1e-8) return;
        var oldAmount = t.amount != null && t.amount !== "" && isFiniteNumber(Number(t.amount)) ? Number(t.amount) : px * qty;
        var newAmount = excelRound(rounded * qty, 2);
        t.price = rounded;
        t.amount = newAmount;
        if (t.pnl != null && t.pnl !== "" && isFiniteNumber(Number(t.pnl))) {
          t.pnl = Number(t.pnl) - (oldAmount - newAmount);
        }
        changed = true;
      });
    }
    function once(book) {
      if (!book || seen.indexOf(book) !== -1) return;
      seen.push(book);
      patchList(book.updownTrades);
      patchList(book.tteolTrades);
    }
    once(state);
    var accounts = state.accounts || {};
    Object.keys(accounts).forEach(function (id) {
      once(accounts[id]);
    });
    return changed;
  }

  function repairSpikedCloses(state) {
    if (!state) return false;
    var rows = []
      .concat(state.closeDb || [])
      .concat((state.market && state.market.closeHistory) || []);
    var seen = {};
    var changed = false;
    rows.forEach(function (row) {
      if (!row || !row.date || seen[row.date]) return;
      if (Math.abs(Number(row.close) - 103.24) > 1e-4) return;
      seen[row.date] = 1;
      if (retargetBooks(state, row.date, 103.4, 103.24, true)) changed = true;
    });
    return changed;
  }

  // keepAmount: 고친 기록의 금액·수수료를 손으로 적은 값 그대로 두고 손익·보유만 다시 계산한다
  function recomputeFromEdit(trades, edited, side, feeRate, key, keepAmount) {
    if (!edited) return;
    var rate = Number(feeRate) || 0;
    var keepAvg = key === "avg";
    if (side === "tt") {
      if (!keepAmount) {
        edited.amount = (Number(edited.price) || 0) * (Number(edited.qty) || 0);
        edited.fee = excelRoundDown(edited.amount * rate, 2);
      }
      if (edited.type === "매수") edited.pnl = "";
      var byRank = {};
      oldestFirstTrades(trades).forEach(function (t) {
        if (t.type === "매수") {
          byRank[t.rank] = t;
          return;
        }
        if (t.type !== "매도") return;
        var buy = byRank[t.rank];
        if (buy && (t === edited || buy === edited)) {
          var amount = t === edited ? edited.amount : t.amount != null && t.amount !== "" ? Number(t.amount) : (Number(t.price) || 0) * (Number(t.qty) || 0);
          var fee = Number(t.fee) || 0;
          t.pnl = amount - tteolBuyCost(buy) - ((Number(buy.fee) || 0) + fee + secFee(amount));
        }
        delete byRank[t.rank];
      });
      return;
    }
    var rows = oldestFirstTrades(trades);
    var start = 0;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i] === edited) {
        start = i;
        break;
      }
    }
    var hold = 0;
    var avg = 0;
    var cost = 0;
    if (start > 0) {
      var prev = rows[start - 1];
      hold = Number(prev.holdQty) || 0;
      avg = Number(prev.avg) || 0;
      cost = prev.cost != null && prev.cost !== "" ? Number(prev.cost) : avg * hold;
    }
    for (var j = start; j < rows.length; j++) {
      var t = rows[j];
      var qty = Number(t.qty) || 0;
      var price = Number(t.price) || 0;
      var isBuy = t.type === "매수" || t.type === "떨";
      if (t === edited && !keepAmount) {
        t.amount = price * qty;
        t.fee = excelRoundDown(t.amount * rate, 2);
      }
      var amount = t.amount != null && t.amount !== "" ? Number(t.amount) : price * qty;
      var fee = Number(t.fee) || 0;
      if (isBuy) {
        hold += qty;
        cost += amount;
        if (t === edited && keepAvg) {
          avg = Number(t.avg) || 0;
          cost = avg * hold;
        } else {
          avg = hold ? cost / hold : 0;
          t.avg = avg;
        }
        t.holdQty = hold;
        t.cost = cost;
        if (t === edited) t.pnl = "";
      } else if (t.type === "매도") {
        var useAvg = t === edited && keepAvg ? Number(t.avg) || 0 : avg;
        var sec = secFee(amount);
        var buySide = excelRoundUp(useAvg * qty * rate, 2);
        t.pnl = amount - qty * useAvg - (fee + buySide + sec);
        hold = hold - qty;
        if (hold < 0) hold = 0;
        avg = useAvg;
        cost = avg * hold;
        t.holdQty = hold;
        t.cost = cost;
        t.avg = avg;
      }
    }
  }

  // 계속 매수에서 남은 돈이 모자라면 그만큼 새로 입금한 돈이다. 추가 투입금에 더해 남은 돈을 0으로 맞춘다.
  function topUpExtra(state) {
    var s = state.settings;
    if (buyModeOf(s) !== "always" || s.udNoCashLimit) return 0;
    var cash = compute(state, { skipSuggest: true }).cash;
    if (!(cash < -0.005)) return 0;
    var add = excelRoundUp(-cash, 2);
    s.extraFund = excelRound(extraFundOf(s) + add, 2);
    if (!s.fieldRev || typeof s.fieldRev !== "object") s.fieldRev = {};
    s.fieldRev.extraFund = Date.now();
    return add;
  }

  function applySuggested(state, which, opts) {
    var out = compute(state, opts);
    var sug = which === "tteol" ? out.suggestedTt : out.suggestedUd;
    if (!sug || !sug.type) return { ok: false, reason: sug && sug.reason ? sug.reason : "체결 없음" };

    var fillDate = sug.date || state.market.closeDate;
    var list = which === "tteol" ? state.tteolTrades : state.updownTrades;
    var already = (list || []).some(function (t) {
      if (!t || t.date !== fillDate || t.type !== sug.type) return false;
      if (which === "tteol") return String(t.rank) === String(sug.rank);
      return String(t.pot) === String(sug.pot);
    });
    if (already) return { ok: false, reason: "이미 반영된 체결" };
    // 팔기 전에 모자라던 돈도 이미 입금한 돈이라 먼저 더한다
    var added = topUpExtra(state);

    if (which === "tteol") {
      state.tteolTrades.unshift({
        id: newTradeId(), editedAt: Date.now(),
        date: fillDate,
        seq: nextSeq(state.tteolTrades, fillDate),
        type: sug.type,
        rank: sug.rank,
        price: sug.price,
        qty: sug.qty,
        amount: sug.amount,
        fee: sug.fee,
        pnl: sug.pnl,
        cycle: sug.cycle,
      });
    } else {
      state.updownTrades.unshift({
        id: newTradeId(), editedAt: Date.now(),
        date: fillDate,
        seq: nextSeq(state.updownTrades, fillDate),
        type: sug.type,
        pot: sug.pot,
        price: sug.price,
        qty: sug.qty,
        amount: sug.amount,
        fee: sug.fee,
        holdQty: sug.holdQty,
        cost: sug.cost,
        avg: sug.avg,
        pnl: sug.pnl,
        cycle: sug.cycle,
      });
    }
    added = excelRound(added + topUpExtra(state), 2);
    return { ok: true, trade: sug, extraAdded: added };
  }

  function transferOneRank(state, onlyRank) {
    var out = compute(state);
    if (onlyRank == null && (out.C54 === "" || out.C54 == null)) return { ok: false, reason: "이관할 랭크 없음" };
    var rank = onlyRank == null ? out.C54 : onlyRank;
    var pos = out.openRanks.filter(function (r) {
      return r.rank === rank;
    })[0];
    if (!pos) return { ok: false, reason: "랭크 포지션 없음" };

    var date = state.market.closeDate;
    var udLast = out.udLast;
    var prevHold = out.C13;
    var newCycle = prevHold === 0 ? (udLast ? udLast.cycle + 1 : 1) : udLast.cycle;
    var moved = pos.price * pos.qty;
    var pot = prevHold === 0 ? 1 : out.B13 + 1;
    var hold = prevHold + pos.qty;
    var cost = (prevHold === 0 ? 0 : Number(udLast.cost) || 0) + moved;
    var avg = cost / hold;

    state.updownTrades.unshift({
      id: newTradeId(), editedAt: Date.now(),
      date: date,
      seq: nextSeq(state.updownTrades, date),
      type: "떨",
      pot: pot,
      price: pos.price,
      qty: pos.qty,
      amount: moved,
      fee: pos.fee || excelRoundDown(moved * state.settings.fee, 2),
      holdQty: hold,
      cost: cost,
      avg: avg,
      pnl: "",
      cycle: newCycle,
      lp: Number(state.market.lastClose) || 0,
    });

    state.tteolTrades.unshift({
      id: newTradeId(), editedAt: Date.now(),
      date: date,
      seq: nextSeq(state.tteolTrades, date),
      type: "매도",
      rank: rank,
      price: pos.price,
      qty: pos.qty,
      amount: moved,
      fee: -(pos.fee || excelRoundDown(moved * state.settings.fee, 2)),
      pnl: 0,
      cycle: pos.cycle || (out.ttLast && out.ttLast.cycle) || newCycle,
    });

    return { ok: true, rank: rank };
  }

  // 업다운 0 + 떨 잔여: 남은 랭크를 전부 업다운으로 옮긴다. 랭크 1개가 업다운 1칸이 된다.
  // 업다운이 남아 있는데 보유기간만 넘긴 랭크는 그 랭크만 옮긴다.
  function transferRanks(state) {
    var out = compute(state, { skipSuggest: true });
    if (out.C54 === "" || out.C54 == null) return { ok: false, reason: "이관할 랭크 없음", ranks: [] };
    var ranks =
      out.B13 === 0
        ? out.openRanks.map(function (r) {
            return r.rank;
          })
        : [out.C54];
    var done = [];
    for (var i = 0; i < ranks.length; i++) {
      var one = transferOneRank(state, ranks[i]);
      if (!one.ok) return { ok: done.length > 0, reason: one.reason, ranks: done };
      done.push(ranks[i]);
    }
    return { ok: true, ranks: done };
  }

  function liquidateAll(state, input) {
    var date = input && input.date ? input.date : state.market.closeDate;
    var price = input && input.price != null ? Number(input.price) : 0;
    if (!price || price <= 0) return { ok: false, reason: "청산 단가를 넣으세요" };

    var out = compute(state);
    var openRanks = out.openRanks || [];
    if (!out.C13 && !openRanks.length) return { ok: false, reason: "청산할 보유가 없습니다" };

    var s = state.settings;
    var cycle = out.udLast && out.udLast.cycle ? out.udLast.cycle : out.B8 || 1;
    var avg = out.udLast && out.udLast.avg ? out.udLast.avg : 0;
    var closedRanks = 0;
    var rankQty = 0;

    openRanks.forEach(function (pos) {
      var qty = pos.qty;
      rankQty += qty;
      var amount = price * qty;
      var fee = sellFee(amount, s.fee);
      var sec = secFee(amount);
      var pnl = amount - pos.price * qty - ((pos.fee || 0) + fee + sec);
      state.tteolTrades.unshift({
        id: newTradeId(), editedAt: Date.now(),
        date: date,
        seq: nextSeq(state.tteolTrades, date),
        type: "매도",
        rank: pos.rank,
        price: price,
        qty: qty,
        amount: amount,
        fee: fee,
        pnl: pnl,
        cycle: pos.cycle || (out.ttLast && out.ttLast.cycle) || cycle,
      });
      closedRanks += 1;
    });

    var udQty = out.C13;
    if (!udQty) udQty = input && input.qty ? input.qty : rankQty;
    var amount = price * udQty;
    var fee = sellFee(amount, s.fee);
    var pnl = "";
    if (out.C13) {
      var soldAmount = price * out.C13;
      var soldFee = sellFee(soldAmount, s.fee);
      var soldSec = secFee(soldAmount);
      var buySideFee = excelRoundUp(avg * out.C13 * s.fee, 2);
      pnl = soldAmount - out.C13 * avg - (soldFee + buySideFee + soldSec);
      udQty = out.C13;
      amount = soldAmount;
      fee = soldFee;
    }

    state.updownTrades.unshift({
      id: newTradeId(), editedAt: Date.now(),
      date: date,
      seq: nextSeq(state.updownTrades, date),
      type: "매도",
      pot: 1,
      price: price,
      qty: udQty,
      amount: amount,
      fee: fee,
      holdQty: 0,
      cost: 0,
      avg: avg,
      pnl: pnl,
      cycle: cycle,
    });

    return { ok: true, qty: udQty, ranks: closedRanks };
  }

  function applyPreset(settings, name) {
    var next = Object.assign({}, settings);
    if (name === "simple") {
      next.seedSplit = 15;
      next.rankSplit = 0;
      next.splitIncrease = 0;
      next.reinvest = 0;
      next.seedSplitFixed = true;
    } else if (name === "compoundNew") {
      next.seedSplit = 15;
      next.rankSplit = 8;
      next.splitIncrease = 0;
      next.reinvest = 1;
      next.seedSplitFixed = true;
    } else if (name === "compoundOld") {
      next.seedSplit = 15;
      next.rankSplit = 8;
      next.splitIncrease = 0.05;
      next.reinvest = 1;
      next.seedSplitFixed = false;
    } else if (name === "min") {
      next.seedSplit = 20;
      next.rankSplit = 10;
      next.splitIncrease = 0.05;
      next.reinvest = 1;
      next.seedSplitFixed = false;
    }
    return next;
  }

  var api = {
    SEC_RATE: SEC_RATE,
    excelRound: excelRound,
    excelRoundDown: excelRoundDown,
    excelRoundUp: excelRoundUp,
    excelSerialToISO: excelSerialToISO,
    isoToExcelSerial: isoToExcelSerial,
    networkDays: networkDays,
    defaultSettings: defaultSettings,
    defaultMarket: defaultMarket,
    newTradeId: newTradeId,
    compute: compute,
    applyCombinedFill: applyCombinedFill,
    combinedBasis: combinedBasis,
    previousTradingDate: previousTradingDate,
    nextTradingDate: nextTradingDate,
    applySuggested: applySuggested,
    topUpExtra: topUpExtra,
    recomputeFromEdit: recomputeFromEdit,
    acceptCloseRevision: acceptCloseRevision,
    closeCopiedFrom: closeCopiedFrom,
    retargetBooks: retargetBooks,
    repairSpikedCloses: repairSpikedCloses,
    repairOffCentPrices: repairOffCentPrices,
    repairAccountSheets: repairAccountSheets,
    repairDuplicateFills: repairDuplicateFills,
    collapseFills: collapseFills,
    transferOneRank: transferOneRank,
    transferRanks: transferRanks,
    liquidateAll: liquidateAll,
    applyPreset: applyPreset,
    buyModeOf: buyModeOf,
    setBuyMode: setBuyMode,
    rebuildTteolRanks: rebuildTteolRanks,
    clone: clone,
    seedUsedUpdown: seedUsedUpdown,
    seedUsedTteol: seedUsedTteol,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.SwitchEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
