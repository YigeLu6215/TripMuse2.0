/* ==========================================================================
   llm.js · 大模型调用封装
   - 两套 Prompt 模板：全局生成双方案 / 局部微调（严格遵循说明书）
   - 统一 OpenAI 兼容接口（/chat/completions），浏览器直连
   - JSON 解析容错 + 结构强校验（景点必须存在于内置景点库）
   - 未配置 API Key 时，使用本地演示模式（规则化生成，可离线演示）
   ========================================================================== */
(function (global) {
  "use strict";

  var DEFAULT_CONFIG = {
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  };

  var REQUEST_TIMEOUT = 90000;

  /* ------------------------------------------------------------------------
     预算口径（全站唯一来源）：
     总花费 = 门票（景点 cost） + 市内通勤 + 餐饮基准
     - 景点库 cost 仅为门票 / 项目费
     - 餐饮按「每天预算的比例」估算，并限制在 60–300 元区间
     - 通勤按人均每天 20 元（公交地铁为主）估算，结果页会换成真实路线数据
     - 预算为硬约束：门票合计 ≤ 每天预算 − 餐饮 − 通勤
     ------------------------------------------------------------------------ */

  var BUDGET = {
    MEAL_RATIO: 0.42,
    MEAL_MIN: 60,
    MEAL_MAX: 300,
    TRANSIT_PER_DAY: 20,
  };

  function mealPerDay(budgetPerDay) {
    var value = Math.round((Number(budgetPerDay) || 0) * BUDGET.MEAL_RATIO / 5) * 5;
    return Math.min(BUDGET.MEAL_MAX, Math.max(BUDGET.MEAL_MIN, value));
  }

  /** 每天可花在门票上的上限（预算被餐饮与通勤占去一部分） */
  function ticketCapPerDay(budgetPerDay) {
    var perDay = Number(budgetPerDay) || 0;
    return Math.max(0, Math.round(perDay - mealPerDay(perDay) - BUDGET.TRANSIT_PER_DAY));
  }

  /* ------------------------------------------------------------------------
     节奏默认起止时间 / 偏好标签规则
     ------------------------------------------------------------------------ */

  var PACE_DEFAULTS = {
    "特种兵": { start: 7 * 60, end: 23 * 60 },
    "均衡": { start: 8 * 60, end: 21 * 60 },
    "懒人": { start: 10 * 60, end: 20 * 60 },
  };

  /** 勾选夜景后，结束时间不再受节奏限制，以 23:59 作为可输入的时间上限 */
  var NIGHT_END_MIN = 23 * 60 + 59;

  function hasTag(tags, tag) {
    return (tags || []).indexOf(tag) > -1;
  }

  function fmtHm(minutes) {
    var m = Math.round(Number(minutes) || 0);
    var h = Math.floor(m / 60) % 24;
    var mm = m % 60;
    return (h < 10 ? "0" : "") + h + ":" + (mm < 10 ? "0" : "") + mm;
  }

  /**
   * 节奏对应的每日起止时间（分钟）。
   * 优先级：form.paceWindow（app.js 传的全局覆盖）> form.startMin/endMin > PACE_DEFAULTS；
   * 勾选夜景时，若结束时间未经用户手动覆盖，放宽到 24:00。
   */
  function paceWindow(form) {
    var f = form || {};
    var rule = PACE_DEFAULTS[f.pace] || PACE_DEFAULTS["均衡"];
    var pw = f.paceWindow;
    var manual = f.paceWindowManual || {};
    var start;
    var end;
    // 全局覆盖优先（app.js 首页传的 paceWindow）
    if (pw && isFinite(pw.start) && pw.start > 0) start = pw.start;
    else if (isFinite(Number(f.startMin)) && Number(f.startMin) > 0) start = Number(f.startMin);
    else start = rule.start;

    if (pw && isFinite(pw.end) && pw.end > 0) {
      end = pw.end;
      // 夜景放宽：仅对「未手动改过」的 end 生效
      if (!manual.end && hasTag(f.tags, "夜景")) end = NIGHT_END_MIN;
    } else if (isFinite(Number(f.endMin)) && Number(f.endMin) > 0) {
      end = Number(f.endMin);
      if (!manual.end && hasTag(f.tags, "夜景")) end = NIGHT_END_MIN;
    } else {
      end = hasTag(f.tags, "夜景") ? NIGHT_END_MIN : rule.end;
    }
    return { start: start, end: end };
  }

  /** 仅安静 / 仅热闹 的互斥偏好：对相反标签的景点强烈降权（不硬删，库内不足时仍可兜底） */
  function tagRulePenalty(spot, tags) {
    var quietOnly = hasTag(tags, "安静") && !hasTag(tags, "热闹");
    var noisyOnly = hasTag(tags, "热闹") && !hasTag(tags, "安静");
    if (quietOnly && hasTag(spot.tags, "热闹")) return -1000;
    if (noisyOnly && hasTag(spot.tags, "安静")) return -1000;
    return 0;
  }

  /** 勾选夜景时，带夜景标签的景点尽量排到晚间的时段偏好 */
  function nightTimeBias(spot, arrivalMin, tags) {
    if (!hasTag(tags, "夜景") || !hasTag(spot.tags, "夜景")) return 0;
    if (arrivalMin < 16 * 60) return -4;
    if (arrivalMin >= 17 * 60) return 2.5;
    return 0;
  }

  /* ------------------------------------------------------------------------
     地理与时间约束：最近邻贪心 + 闭馆避位 + 正餐时段
     所有景点 now 都带有 lat/lng/openTime/closeTime 字段。
     ------------------------------------------------------------------------ */

  /** Haversine 距离（km），两点均为 {lng, lat} */
  function haversineKm(a, b) {
    if (!a || !b || a.lat == null || b.lat == null) return Infinity;
    var R = 6371;
    var toRad = function (d) { return (d * Math.PI) / 180; };
    var dLat = toRad(b.lat - a.lat);
    var dLng = toRad(b.lng - a.lng);
    var lat1 = toRad(a.lat);
    var lat2 = toRad(b.lat);
    var h =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.sin(dLng / 2) * Math.sin(dLng / 2) * Math.cos(lat1) * Math.cos(lat2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  /** 两景点默认通勤时间（分钟）：优先复用 TMAmap 的距离估算，保证与结果页一致 */
  function legMinutes(from, to) {
    if (window.TMAmap && TMAmap.estimateLegTime) {
      var est = TMAmap.estimateLegTime(from, to);
      if (est && est.timeMin > 0) return est.timeMin;
    }
    var km = haversineKm(from, to);
    if (!isFinite(km)) return 15;
    var walkMin = Math.max(1, Math.round((km * 1.2 / 4.8) * 60));
    if (walkMin <= 10) return walkMin;
    return Math.round((km * 1.3 / 20) * 60 + 8);
  }

  /** "HH:MM" → 分钟数（从 00:00 起） */  function hmToMin(hm) {
    if (!hm || typeof hm !== "string") return null;
    var m = hm.match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  }

  /** 按时间窗过滤：景点 close 时间必须晚于 arrival；open 时间若晚于 arrival 则等待 */
  function isOpenDuring(spot, arrivalMin, departMin) {
    var open = hmToMin(spot.openTime);
    var close = hmToMin(spot.closeTime);
    if (open != null && close != null && close <= arrivalMin) return false;
    return true;
  }

  /** 正餐时段：11:30–14:00、17:30–19:30；用于在排程中强制留空 */
  var MEAL_WINDOWS = [
    { start: 11 * 60 + 30, end: 14 * 60 },
    { start: 17 * 60 + 30, end: 19 * 60 + 30 },
  ];

  function inMealWindow(min) {
    return MEAL_WINDOWS.some(function (w) { return min >= w.start && min < w.end; });
  }

  /**
   * 给定候选景点 + 出发时间 + 已选景点（避免重复），返回按「偏好匹配度 → 距离最近 → 闭馆不冲突」排序后的下一个景点。
   * @param {Array} candidates - 候选景点（库内完整对象，含 lat/lng）
   * @param {Array} chosenNames - 已选景点名（避免重复）
   * @param {Object} from - 当前位置 {lng, lat}；null 时按偏好取
   * @param {number} arrivalMin - 预计到达时刻（分钟，从 00:00 起）
   * @param {Function} scoreFn - (spot) => 偏好匹配度分数
   */
  function pickNextSpot(candidates, chosenNames, from, arrivalMin, scoreFn) {
    var pool = candidates.filter(function (spot) {
      if (chosenNames.indexOf(spot.name) > -1) return false;
      if (!isOpenDuring(spot, arrivalMin, arrivalMin + (Number(spot.duration) || 1) * 60)) return false;
      return true;
    });
    if (!pool.length) return null;

    // 评分：偏好匹配度（权重 4） − 距离衰减（1km = −0.5）
    pool.sort(function (a, b) {
      // 额外传入到达时刻，供「夜景景点尽量排晚间」等时间偏好使用；
      // 不改变原有「偏好匹配度 → 距离最近 → 闭馆最早」的排序骨架。
      var sa = scoreFn(a, arrivalMin);
      var sb = scoreFn(b, arrivalMin);
      if (sa !== sb) return sb - sa;
      if (from) {
        var da = haversineKm(from, a);
        var db = haversineKm(from, b);
        if (da !== db) return da - db;
      }
      // 闭馆时间越早，优先级越高（避免来不及）
      var ca = hmToMin(a.closeTime) || 24 * 60;
      var cb = hmToMin(b.closeTime) || 24 * 60;
      return ca - cb;
    });
    return pool[0];
  }

  /**
   * 最近邻贪心：给一天排景点。
   * @param {Array} candidates - 候选景点
   * @param {number} dayStartMin - 当天出发时间（分钟，如 8:00 = 480）
   * @param {number} dayEndMin - 当天最晚结束时间（如 21:30 = 1290）
   * @param {number} targetCount - 目标景点数
   * @param {Function} scoreFn - 偏好匹配度
   * @returns {Array} 当天排好的景点列表
   */
  function scheduleOneDay(candidates, dayStartMin, dayEndMin, targetCount, scoreFn) {
    var chosen = [];
    var chosenNames = [];
    var from = null;
    var cursor = dayStartMin;
    var safety = 0;
    var HARD_CAP = dayEndMin; // 当天硬性上限，绝对不能突破
    while (chosen.length < targetCount && safety < 50) {
      safety += 1;
      // 如果 cursor 本身已经超出当天上限，直接结束
      if (cursor >= HARD_CAP) break;
      // 跳过正餐时段
      while (inMealWindow(cursor)) cursor += 5;
      if (cursor >= HARD_CAP) break;

      var next = pickNextSpot(candidates, chosenNames, from, cursor, scoreFn);
      if (!next) break;
      // 加上通勤时间：按真实坐标估算（步行≤10分钟走步行，否则公交，二者都不便才打车）
      var transitMin = from ? legMinutes(from, next) : 0;
      var arriveMin = cursor + transitMin;
      // 还没出发就已经超过硬性上限，直接结束
      if (arriveMin >= HARD_CAP) break;
      cursor = arriveMin;
      // 如果景点 openTime 晚于当前时刻，等到开门
      var open = hmToMin(next.openTime);
      if (open != null && open > cursor) cursor = open;
      // 还没逛就超出上限，跳过
      if (cursor >= HARD_CAP) { chosenNames.push(next.name); continue; }
      // 检查闭馆
      var close = hmToMin(next.closeTime);
      var endMin = cursor + (Number(next.duration) || 1) * 60;
      if (close != null && endMin > close) {
        // 来不及逛完，跳过
        chosenNames.push(next.name);
        continue;
      }
      if (endMin > HARD_CAP) break;
      chosen.push(next);
      chosenNames.push(next.name);
      from = { lng: next.lng, lat: next.lat };
      cursor = endMin;
    }
    return chosen;
  }

  /**
   * 外层硬截断：对每天按顺序模拟时间线，从末尾删景点直到当天结束时间 ≤ hardCapMin。
   * 用于 repartitionPlan 之后（重聚类不管时间限制），保证日程绝对不跨天。
   * 不动贪心排序核心，只是过滤多余景点。
   */
  function enforceDailyTimeCap(plan, dayStartMin, dayEndMin) {
    var HARD_CAP = Math.max(1, Number(dayEndMin) || 23 * 60 + 59);
    var START = Math.max(0, Number(dayStartMin) || 7 * 60);
    (plan.days || []).forEach(function (day) {
      var spots = day.spots || [];
      // 从末尾依次尝试移除最后一个，直到剩余能装下
      while (spots.length > 1) {
        var cursor = START;
        var ok = true;
        for (var i = 0; i < spots.length; i += 1) {
          var spot = spots[i];
          if (i > 0) {
            // 按两景点真实坐标估算通勤时间（与结果页口径一致）
            cursor += legMinutes(spots[i - 1], spot);
          }
          cursor += (Number(spot.duration) || 1) * 60;
          if (cursor > HARD_CAP) { ok = false; break; }
        }
        if (ok) break;
        spots.pop();
      }
    });
    return plan;
  }

  /* ------------------------------------------------------------------------
     地理聚类分区：把所有景点按经纬度聚成 k 片，每片对应一天，
     再在片内用最近邻 + 2-opt 排序，目标是「同一天景点尽量聚集、
     相邻景点尽可能近、压缩通勤」，并让 4 天在地图上呈现 4 片清晰色块。
     ------------------------------------------------------------------------ */

  function kmeansCluster(items, k) {
    var n = items.length;
    k = Math.max(1, Math.min(k, n));
    var meanLat = 0;
    items.forEach(function (it) { meanLat += it.lat; });
    meanLat = meanLat / n;
    var lngScale = Math.cos((meanLat * Math.PI) / 180) || 1;
    function xy(it) { return { x: it.lng * lngScale, y: it.lat }; }
    var pts = items.map(xy);

    function dist2(a, b) { var dx = a.x - b.x, dy = a.y - b.y; return dx * dx + dy * dy; }

    function farthestFirstInit() {
      var centers = [pts[Math.floor(Math.random() * n)]];
      while (centers.length < k) {
        var bestIdx = 0, bestD = -1;
        for (var i = 0; i < n; i += 1) {
          var minD = Infinity;
          for (var c = 0; c < centers.length; c += 1) {
            var d = dist2(pts[i], centers[c]);
            if (d < minD) minD = d;
          }
          if (minD > bestD) { bestD = minD; bestIdx = i; }
        }
        centers.push(pts[bestIdx]);
      }
      return centers;
    }

    function lloyd(centers) {
      var assign = new Array(n);
      var changed = true, guard = 0;
      while (changed && guard < 100) {
        changed = false; guard += 1;
        for (var i = 0; i < n; i += 1) {
          var best = 0, bd = Infinity;
          for (var c = 0; c < k; c += 1) {
            var d = dist2(pts[i], centers[c]);
            if (d < bd) { bd = d; best = c; }
          }
          if (assign[i] !== best) { assign[i] = best; changed = true; }
        }
        var sums = [], cnts = [];
        for (var c2 = 0; c2 < k; c2 += 1) { sums.push({ x: 0, y: 0 }); cnts.push(0); }
        for (var j = 0; j < n; j += 1) {
          sums[assign[j]].x += pts[j].x; sums[assign[j]].y += pts[j].y; cnts[assign[j]] += 1;
        }
        for (var c3 = 0; c3 < k; c3 += 1) {
          if (cnts[c3] > 0) {
            centers[c3] = { x: sums[c3].x / cnts[c3], y: sums[c3].y / cnts[c3] };
          } else {
            // 空簇：取离自身中心最远的点重新播种
            var farIdx = 0, farD = -1;
            for (var f = 0; f < n; f += 1) {
              var dd = dist2(pts[f], centers[assign[f]]);
              if (dd > farD) { farD = dd; farIdx = f; }
            }
            centers[c3] = { x: pts[farIdx].x, y: pts[farIdx].y };
            assign[farIdx] = c3; changed = true;
          }
        }
      }
      var inertia = 0;
      for (var i2 = 0; i2 < n; i2 += 1) inertia += dist2(pts[i2], centers[assign[i2]]);
      return { assign: assign, inertia: inertia };
    }

    var best = null;
    for (var r = 0; r < 24; r += 1) {
      var res = lloyd(farthestFirstInit());
      if (!best || res.inertia < best.inertia) best = res;
    }
    var clusters = [];
    for (var c4 = 0; c4 < k; c4 += 1) clusters.push([]);
    best.assign.forEach(function (a, i) { clusters[a].push(items[i]); });
    return clusters.filter(function (cl) { return cl.length > 0; });
  }

  function clusterPathLen(seq) {
    var s = 0;
    for (var i = 0; i < seq.length - 1; i += 1) s += haversineKm(seq[i], seq[i + 1]);
    return s;
  }

  function twoOptOrder(seq) {
    var best = seq.slice();
    var improved = true, guard = 0;
    while (improved && guard < 60) {
      improved = false; guard += 1;
      for (var i = 0; i < best.length - 1; i += 1) {
        for (var j = i + 1; j < best.length; j += 1) {
          var cand = best.slice(0, i)
            .concat(best.slice(i, j + 1).reverse())
            .concat(best.slice(j + 1));
          if (clusterPathLen(cand) < clusterPathLen(best) - 1e-6) {
            best = cand; improved = true;
          }
        }
      }
    }
    return best;
  }

  function orderByNearestNeighbor(spots) {
    if (spots.length <= 1) return spots.slice();
    var remaining = spots.slice();
    var ordered = [remaining.shift()];
    while (remaining.length) {
      var last = ordered[ordered.length - 1];
      var bestIdx = 0, bestD = Infinity;
      for (var i = 0; i < remaining.length; i += 1) {
        var d = haversineKm(last, remaining[i]);
        if (d < bestD) { bestD = d; bestIdx = i; }
      }
      ordered.push(remaining.splice(bestIdx, 1)[0]);
    }
    return twoOptOrder(ordered);
  }

  /**
   * 把一套方案的全部景点按地理位置重新分到各天，并在每天内排序。
   * 不新增/删除景点，只改变分组与顺序。
   */
  function repartitionPlan(plan, days, library) {
    var libraryMap = buildLibraryMap(library);
    var all = [];
    (plan.days || []).forEach(function (day) {
      (day.spots || []).forEach(function (spot) {
        var lib = libraryMap[spot.name] || {};
        all.push({
          name: spot.name,
          lng: lib.lng != null ? Number(lib.lng) : NaN,
          lat: lib.lat != null ? Number(lib.lat) : NaN,
          spot: spot,
        });
      });
    });
    if (!all.length) return plan;

    // 缺坐标的点（理论上不会出现）回退到所有点均值，避免污染聚类
    var valid = all.filter(function (p) { return isFinite(p.lng) && isFinite(p.lat); });
    if (!valid.length) return plan;
    var meanLng = valid.reduce(function (s, p) { return s + p.lng; }, 0) / valid.length;
    var meanLat = valid.reduce(function (s, p) { return s + p.lat; }, 0) / valid.length;
    all.forEach(function (p) {
      if (!isFinite(p.lng) || !isFinite(p.lat)) { p.lng = meanLng; p.lat = meanLat; }
    });

    var target = Math.max(1, Math.min(Number(days) || all.length, all.length));
    var clusters = kmeansCluster(all, target);
    if (!clusters.length) return plan;

    // 投影到等距坐标（经度按平均纬度缩放），保证距离尺度均匀
    var meanLat = all.reduce(function (s, p) { return s + p.lat; }, 0) / all.length;
    var cosLat = Math.cos((meanLat * Math.PI) / 180);
    // 迁入距离上限：把点迁进某簇时，若距该簇质心超过 16km 则拒绝迁入。
    // 避免为了凑齐每天点数，把近郊景点硬塞进远郊簇（如把北大塞进八达岭的一天），
    // 让真正的远郊一日游景点（八达岭、诺邓、沙溪等）保留为独立一天。
    var MAX_JOIN_KM = 16;
    var MAX_JOIN_D2 = (MAX_JOIN_KM / 111) * (MAX_JOIN_KM / 111);
    function dist2(p, c) {
      var dx = (p.lng - c.lng) * cosLat;
      var dy = p.lat - c.lat;
      return dx * dx + dy * dy;
    }
    function recomputeCentroids() {
      return clusters.map(function (c) {
        var k = Math.max(1, c.length);
        return {
          lat: c.reduce(function (s, p) { return s + p.lat; }, 0) / k,
          lng: c.reduce(function (s, p) { return s + p.lng; }, 0) / k,
        };
      });
    }
    var centroids = recomputeCentroids();

    // 均衡化：目标每簇 floor(n/k) 或 ceil(n/k)。k-means 簇在地理上是纯净的，
    // 只把「超员簇里离某个缺员簇质心最近」的点迁过去，每次移动代价最小，
    // 最大限度保留地理聚集，避免出现把 6km 外的飞地硬塞进某天的情况。
    var n = all.length;
    var base = Math.floor(n / target);
    var extra = n % target;
    var targets = [];
    for (var ci = 0; ci < target; ci += 1) targets.push(base);
    // 多出来的 extra 个名额优先分给当前点数最多的簇，减少需要移动的点数
    var order = clusters.map(function (_, i) { return i; }).sort(function (a, b) {
      return clusters[b].length - clusters[a].length;
    });
    for (var e = 0; e < extra; e += 1) targets[order[e]] += 1;

    function moveOne() {
      var over = [], under = [];
      for (var i = 0; i < target; i += 1) {
        if (clusters[i].length > targets[i]) over.push(i);
        else if (clusters[i].length < targets[i]) under.push(i);
      }
      if (!over.length || !under.length) return false;
      var best = null;
      over.forEach(function (oc) {
        clusters[oc].forEach(function (p, pi) {
          under.forEach(function (uc) {
            var d = dist2(p, centroids[uc]);
            if (d > MAX_JOIN_D2) return; // 拒绝把远处的点硬塞进远郊簇
            if (best === null || d < best.d) best = { oc: oc, pi: pi, uc: uc, d: d };
          });
        });
      });
      if (best === null) return false;
      var p = clusters[best.oc].splice(best.pi, 1)[0];
      clusters[best.uc].push(p);
      centroids = recomputeCentroids();
      return true;
    }
    var guard = 0;
    while (moveOne() && guard < n * target) guard += 1;

    // 局部交换优化：保持各簇大小不变，尝试交换两簇各一个点，
    // 若能降低总簇内平方距离则接受，进一步压紧地理聚集。
    function totalCost() {
      var cs = recomputeCentroids();
      var s = 0;
      clusters.forEach(function (c, i) {
        c.forEach(function (p) { s += dist2(p, cs[i]); });
      });
      return s;
    }
    var improved = true, iters = 0;
    while (improved && iters < 20) {
      improved = false; iters += 1;
      for (var a = 0; a < target; a += 1) {
        for (var b = a + 1; b < target; b += 1) {
          if (!clusters[a].length || !clusters[b].length) continue;
          for (var ai = 0; ai < clusters[a].length; ai += 1) {
            for (var bi = 0; bi < clusters[b].length; bi += 1) {
              var pa = clusters[a][ai], pb = clusters[b][bi];
              var before = totalCost();
              clusters[a][ai] = pb; clusters[b][bi] = pa;
              if (totalCost() < before - 1e-12) { improved = true; }
              else { clusters[a][ai] = pa; clusters[b][bi] = pb; }
            }
          }
        }
      }
    }

    // 簇按中心纬度从北到南排序，让 Day1..DayN 有稳定的空间顺序
    clusters.sort(function (a, b) {
      var ca = a.reduce(function (s, p) { return s + p.lat; }, 0) / Math.max(1, a.length);
      var cb = b.reduce(function (s, p) { return s + p.lat; }, 0) / Math.max(1, b.length);
      return cb - ca;
    });

    var newDays = clusters.map(function (cluster, idx) {
      var ordered = orderByNearestNeighbor(cluster).map(function (p) {
        return JSON.parse(JSON.stringify(p.spot));
      });
      return { dayNo: idx + 1, spots: ordered };
    });

    var out = JSON.parse(JSON.stringify(plan));
    out.days = newDays;
    return out;
  }

  function ticketSum(plan) {
    var total = 0;
    (plan.days || []).forEach(function (day) {
      (day.spots || []).forEach(function (spot) {
        total += Number(spot.cost) || 0;
      });
    });
    return Math.round(total);
  }

  /**
   * 硬约束：先保证「单日门票 ≤ 单日上限」，再保证「总额 ≤ 总上限」。
   * 每次删除当前花费最高、且不破坏「每天至少 1 个景点」的景点。
   * options.tolerance：允许超出预算的比例（方案 A 为 0，方案 B 默认 0.3）。
   */
  function enforceBudget(plan, budgetPerDay, days, options) {
    var opts = options || {};
    var tolerance = Math.max(0, Number(opts.tolerance) || 0);
    var transitPerLeg = Math.max(0, Number(opts.transitPerLeg) || 0);
    var meal = mealPerDay(budgetPerDay);
    var totalDays = Math.max(1, Number(days) || 1);
    var dayCap = Math.round(ticketCapPerDay(budgetPerDay) * (1 + tolerance));
    var cap = dayCap * totalDays;
    var removed = 0;

    function dayCost(day) {
      return day.spots.reduce(function (sum, spot) {
        return sum + (Number(spot.cost) || 0);
      }, 0);
    }

    // 计入当日通勤后，当天还能花在门票上的上限（景点越多，通勤段越多）
    function dayTicketLimit(day) {
      var legs = Math.max(0, day.spots.length - 1);
      var room = budgetPerDay - meal - transitPerLeg * legs;
      return Math.round(Math.max(0, room) * (1 + tolerance));
    }

    function totalLegs() {
      var legs = 0;
      (plan.days || []).forEach(function (day) {
        legs += Math.max(0, day.spots.length - 1);
      });
      return legs;
    }

    function totalTicketLimit() {
      var room = budgetPerDay * totalDays - meal * totalDays - transitPerLeg * totalLegs();
      return Math.round(Math.max(0, room) * (1 + tolerance));
    }

    function dropMostExpensive(day, keepAtLeast) {
      if (day.spots.length <= keepAtLeast) return false;
      var idx = -1;
      day.spots.forEach(function (spot, i) {
        var cost = Number(spot.cost) || 0;
        if (cost <= 0) return;
        if (idx === -1 || cost > (Number(day.spots[idx].cost) || 0)) idx = i;
      });
      if (idx === -1) return false;
      day.spots.splice(idx, 1);
      removed += 1;
      return true;
    }

    // 第一轮：单日上限（含当日通勤）
    (plan.days || []).forEach(function (day) {
      while (dayCost(day) > dayTicketLimit(day) && day.spots.length > 1) {
        if (!dropMostExpensive(day, 1)) {
          // 全是免费景点但通勤段过多：删掉当天最后一个景点以减少一段通勤
          day.spots.pop();
          removed += 1;
        }
      }
    });

    // 第二轮：总额上限（含所有通勤段）
    while (ticketSum(plan) > totalTicketLimit()) {
      var target = null;
      (plan.days || []).forEach(function (day) {
        if (day.spots.length <= 1) return;
        day.spots.forEach(function (spot, index) {
          var cost = Number(spot.cost) || 0;
          if (cost <= 0) return;
          if (!target || cost > target.cost) {
            target = { day: day, index: index, cost: cost };
          }
        });
      });
      if (target) {
        target.day.spots.splice(target.index, 1);
        removed += 1;
        continue;
      }
      // 没有付费景点可删时，从景点最多的那天末尾删一个，减少通勤段
      var busiest = null;
      (plan.days || []).forEach(function (day) {
        if (day.spots.length <= 1) return;
        if (!busiest || day.spots.length > busiest.spots.length) busiest = day;
      });
      if (!busiest) break;
      busiest.spots.pop();
      removed += 1;
    }

    // 删空的天移除，dayNo 重排
    plan.days = (plan.days || []).filter(function (day) {
      return day.spots.length > 0;
    });
    plan.days.forEach(function (day, index) {
      day.dayNo = index + 1;
    });

    var totalAfter = ticketSum(plan);
    var dayOver = 0;
    plan.days.forEach(function (day) {
      dayOver = Math.max(dayOver, dayCost(day) - dayCap);
    });

    return {
      removed: removed,
      dayCap: dayCap,
      cap: cap,
      total: totalAfter,
      overBy: Math.max(0, totalAfter - cap, dayOver),
    };
  }

  /* ------------------------------------------------------------------------
     Prompt 模板
     ------------------------------------------------------------------------ */

  /**
   * 全局生成 Prompt（首页提交表单时调用）
   * 主体文字与说明书 8.1 保持一致，末尾追加唯一可用景点库，
   * 以满足“只能从 spotList 中挑选、严禁编造”的约束。
   */
  function buildGeneratePrompt(form, library) {
    var spotsJson = JSON.stringify(library);
    var totalBudget = form.budget * form.days;
    var meal = mealPerDay(form.budget);
    var transit = BUDGET.TRANSIT_PER_DAY;
    var ticketCapDay = ticketCapPerDay(form.budget);
    var ticketCapTotal = ticketCapDay * form.days;
    var capBDay = Math.round(ticketCapDay * 1.3);
    var capBTotal = capBDay * form.days;
    var win = paceWindow(form);
    return [
      "你是市内旅行规划助手，仅规划【" + form.city + "】市内行程，**只能从传入的景点库spotList里面挑选景点，严禁编造不存在景点**。",
      "用户输入：",
      "出行天数：" + form.days,
      "人均预算：每人每天 " + form.budget + " 元（共 " + form.days + " 天，人均总预算约 " + totalBudget + " 元）",
      "偏好标签：" + form.tags.join("、"),
      "出行节奏：" + form.pace + "（默认每日 " + fmtHm(win.start) + " 出发，最晚 " + fmtHm(win.end) + " 结束）",
      "用户备注：" + (form.note || "无"),
      "",
      "【预算口径（必须严格遵守）】",
      "1. 总花费 = 门票 + 市内通勤 + 餐饮。餐饮按 " + meal + " 元/人/天、市内通勤按 " + transit + " 元/人/天 由前端统一计入，你不要在 cost 里体现这两项。",
      "2. cost 字段只填写该景点的门票 / 项目费用，必须与景点库中的 cost 一致，不能自创价格。",
      "3. 方案A每天门票合计不得超过 " + ticketCapDay + " 元，" + form.days + " 天合计不得超过 " + ticketCapTotal + " 元，并优先选择免费/低价景点，尽最大努力不超用户预算。",
      "4. 方案B作为现实可行的参照方案，每天门票可放宽到 " + capBDay + " 元（合计 " + capBTotal + " 元），最多超出用户预算 30%，不得更高。",
      "5. 如果偏好景点太多导致超预算，宁可不排满，也必须优先保留与偏好最匹配的景点。",
      "",
      "【偏好与时间规则】",
      "1. 偏好标签固定为：打卡、美食、徒步、休闲、人文、夜景、热闹、安静；不得新增或改写标签。",
      "2. 用户仅勾选「安静」：尽量不安排带「热闹」标签的景点；用户仅勾选「热闹」：尽量不安排带「安静」标签的景点。",
      "3. 同时勾选「安静 + 热闹」，或两者都未勾选：两类景点都可以安排。",
      "4. 勾选「夜景」时，带「夜景」标签的景点尽量排到当日 17:00 之后的晚间时段。",
      "5. 每日行程必须在 " + fmtHm(win.start) + "–" + fmtHm(win.end) + " 之间完成；勾选「夜景」时结束时间可放宽到 24:00。",
      "6. 相邻景点尽量安排在同一片区以减少通勤；景点间通勤按真实距离决定方式：步行 10 分钟内直接步行，超过 10 分钟优先公交/地铁，公交地铁确实不便（单程超过约 1 小时）才打车。",
      "",
      "你需要输出两套独立行程，严格遵守下面规则，输出纯JSON，不要markdown、不要解释文字：",
      "方案A：原始忠实方案。忠实用户的偏好与出行节奏（特种兵就排得密，懒人就少而精），门票尽量控制在每天 " + ticketCapDay + " 元以内；预算紧张时优先删除付费景点、保留免费或低价景点，宁可少排也不主动超预算。只有门票硬性成本客观无法压到预算内时，才允许少量超出，并在 risk 字段写明「受门票硬性成本限制」。",
      "方案B：AI优化方案。保持同样偏好，优化路线，尽量减少折返，控制单日景点≤4，门票可在每天 " + capBDay + " 元以内（最多超出用户预算 30%），节奏更松弛合理，是现实可行的参照方案。",
      "",
      "JSON顶层结构：",
      "{",
      '  "planA": {',
      '    "name": "原始忠实方案",',
      '    "risk": "风险文字说明，无风险填空字符串",',
      '    "days": [',
      "      {",
      '        "dayNo": 1,',
      '        "spots": [',
      "          {",
      '            "name": "景点名称（必须来自景点库）",',
      '            "duration": 数字，预估游玩时长，单位小时,',
      '            "cost": 数字，预估花费元,',
      '            "tags": ["标签数组，打卡/美食/徒步/休闲/人文/夜景/热闹/安静"],',
      '            "tips": "简短避坑贴士，50字以内",',
      '            "foodNearby": "附近推荐美食"',
      "          }",
      "        ]",
      "      }",
      "    ]",
      "  },",
      '  "planB": {',
      '    "name": "AI优化方案",',
      '    "risk": "",',
      '    "days": [同上结构]',
      "  }",
      "}",
      "约束：",
      "1. 不跨城市；",
      "2. 景点名称严格匹配景点库，不能自创；",
      "3. 时长、花费合理；",
      "4. tips简洁实用，拒绝空话；",
      "5. 只返回JSON，额外文字一律禁止；",
      "6. 两套方案的 days 数组必须严格按出行天数输出，dayNo 从 1 开始递增；同一方案内不得重复景点。",
      "7. 方案A门票超预算属于严重错误：宁可每天少排，也不能主动超。",
      "8. 景点库含 openTime / closeTime 字段（如 09:00-17:00），严禁在闭馆时段安排景点：博物馆/图书馆通常 9:00-17:00 闭馆，夜景类只适合 17:00 之后。",
      "9. 每天景点之间尽量地理靠近（景点库含 lat / lng 经纬度），减少跨城奔波；避免同一天内先北后南再回北的折返。",
      "10. 正餐时段 11:30-14:00、17:30-19:30 尽量不安排景点，留作用餐时间。",
      "",
      "【景点库spotList（唯一可用数据源）】",
      spotsJson,
    ].join("\n");
  }

  /**
   * 局部微调 Prompt（用户拖拽后点击微调调用）
   * 主体文字与说明书 8.2 保持一致，追加景点库作为贴士/美食的事实参考。
   */
  function buildRefinePrompt(plan, library) {
    return [
      "你是行程微调助手，下面是用户已经手动排好的行程结构，【严禁修改每一天分配、景点列表、景点顺序，不新增、不删除任何景点】。",
      "你只能做：微调每个景点的duration时长、cost花费、优化tips避坑提示、更新foodNearby附近美食推荐。",
      "输入行程：" + JSON.stringify(plan),
      "输出和输入完全相同结构的JSON，仅修改每个spot内部的duration/cost/tips/foodNearby字段，顺序、景点、dayNo完全不动。",
      "禁止额外解释，只返回JSON。",
      "",
      "【景点库参考（tips / foodNearby / duration / cost 必须与库内真实信息一致，不得编造）】",
      JSON.stringify(library),
    ].join("\n");
  }

  /* ------------------------------------------------------------------------
     网络请求
     ------------------------------------------------------------------------ */

  function normalizeBaseUrl(url) {
    var value = (url || DEFAULT_CONFIG.baseUrl).trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(value)) value = "https://" + value;
    return value;
  }

  function makeError(message, status) {
    var err = new Error(message);
    err.status = status || 0;
    return err;
  }

  function describeError(err) {
    if (!err) return "未知错误";
    if (err.name === "AbortError") return "请求超时，请检查网络或稍后重试";
    if (err.status === 401 || err.status === 403) return "API Key 无效，或当前密钥没有该模型权限";
    if (err.status === 402) return "模型账户余额不足";
    if (err.status === 429) return "请求过于频繁，请稍后再试";
    if (err.status === 404) return "接口地址不存在，请检查 Base URL 是否以 /v1 结尾";
    if (err.status >= 500) return "模型服务暂时不可用，请稍后重试";
    if (err instanceof TypeError) return "网络请求失败：可能是接口不允许浏览器跨域访问，或当前网络不可用";
    return err.message || "调用失败";
  }

  function chat(config, messages, options) {
    var opts = options || {};
    var baseUrl = normalizeBaseUrl(config.baseUrl);
    var url = baseUrl + "/chat/completions";
    var controller = new AbortController();
    var timer = setTimeout(function () {
      controller.abort();
    }, REQUEST_TIMEOUT);

    var payload = {
      model: config.model || DEFAULT_CONFIG.model,
      messages: messages,
      temperature: opts.temperature == null ? 0.55 : opts.temperature,
      max_tokens: opts.maxTokens || 2400,
      stream: false,
    };
    if (opts.json) payload.response_format = { type: "json_object" };

    function request(body) {
      return fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + config.apiKey.trim(),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    }

    return request(payload)
      .then(function (res) {
        // 部分兼容实现不支持 response_format，遇到 4xx 时去掉后重试一次
        if (!res.ok && payload.response_format && (res.status === 400 || res.status === 422)) {
          delete payload.response_format;
          return request(payload);
        }
        return res;
      })
      .then(function (res) {
        if (!res.ok) {
          return res.text().then(function (text) {
            var detail = "";
            try {
              var data = JSON.parse(text);
              detail =
                (data.error && (data.error.message || data.error.code)) ||
                data.message ||
                "";
            } catch (e) {
              detail = text.slice(0, 120);
            }
            throw makeError(detail || "HTTP " + res.status, res.status);
          });
        }
        return res.json();
      })
      .then(function (data) {
        var content =
          data &&
          data.choices &&
          data.choices[0] &&
          data.choices[0].message &&
          data.choices[0].message.content;
        if (!content || !String(content).trim()) {
          throw makeError("模型返回内容为空", 0);
        }
        return content;
      })
      .then(
        function (content) {
          clearTimeout(timer);
          return content;
        },
        function (err) {
          clearTimeout(timer);
          throw err;
        }
      );
  }

  /* ------------------------------------------------------------------------
     JSON 解析容错
     ------------------------------------------------------------------------ */

  function parseJsonLoose(text) {
    if (typeof text !== "string") throw new Error("模型返回内容不是文本");
    var raw = text.replace(/^\uFEFF/, "").trim();
    if (!raw) throw new Error("模型返回内容为空");

    // 优先取 ``` 包裹的 JSON
    var fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) raw = fenced[1].trim();

    var start = raw.indexOf("{");
    var end = raw.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) {
      throw new Error("模型返回内容中没有找到 JSON 对象");
    }
    var candidate = raw.slice(start, end + 1);

    try {
      return JSON.parse(candidate);
    } catch (first) {
      // 去掉行内 // 注释与尾随逗号后再试一次
      var cleaned = candidate
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/,\s*([}\]])/g, "$1");
      try {
        return JSON.parse(cleaned);
      } catch (second) {
        throw new Error("模型返回的 JSON 结构不合法");
      }
    }
  }

  /* ------------------------------------------------------------------------
     结构校验与规整
     ------------------------------------------------------------------------ */

  function toNumber(value, fallback) {
    var num = typeof value === "number" ? value : parseFloat(value);
    return isFinite(num) ? num : fallback;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function cleanText(value, fallback, maxLength) {
    var text = typeof value === "string" ? value.trim() : "";
    if (!text) text = fallback || "";
    if (maxLength && text.length > maxLength) text = text.slice(0, maxLength);
    return text;
  }

  function buildLibraryMap(library) {
    var map = {};
    library.forEach(function (spot) {
      map[spot.name] = spot;
    });
    return map;
  }

  /**
   * 校验并规整单套方案：
   * - 景点必须存在于景点库（不在库内直接过滤）
   * - duration / cost 使用库内标准值兜底
   * - tags 以库内标签为准，杜绝编造
   * - 同一方案去重；天数不超过用户填写天数
   */
  function normalizePlan(raw, form, library, fallbackName) {
    if (!raw || !Array.isArray(raw.days)) {
      throw new Error("方案结构缺少 days 数组");
    }

    var libraryMap = buildLibraryMap(library);
    var seen = {};
    var days = [];

    raw.days.slice(0, form.days).forEach(function (day) {
      var spots = [];
      var rawSpots = day && Array.isArray(day.spots) ? day.spots : [];
      rawSpots.forEach(function (item) {
        if (!item || typeof item.name !== "string") return;
        var name = item.name.trim();
        var lib = libraryMap[name];
        if (!lib || seen[name]) return;
        seen[name] = true;
        spots.push({
          name: name,
          duration: clamp(toNumber(item.duration, lib.duration), 0.5, 12),
          // 门票以景点库为准，避免模型虚高/虚低导致预算失真
          cost: Math.round(clamp(toNumber(lib.cost, 0), 0, 9999)),
          tags: lib.tags.slice(),
          tips: cleanText(item.tips, lib.tips, 120),
          foodNearby: cleanText(item.foodNearby, lib.foodNearby, 60),
        });
      });
      if (spots.length) {
        days.push({ dayNo: days.length + 1, spots: spots });
      }
    });

    if (!days.length) {
      throw new Error("方案中没有可用景点（模型可能返回了景点库之外的名称）");
    }

    return {
      name: cleanText(raw.name, fallbackName, 20),
      risk: typeof raw.risk === "string" ? raw.risk.trim() : "",
      days: days,
    };
  }

  /** 局部微调结果合并：只允许覆盖 duration / cost / tips / foodNearby */
  function mergeRefinedPlan(original, refined) {
    var copy = JSON.parse(JSON.stringify(original));
    var refinedDays = Array.isArray(refined && refined.days) ? refined.days : [];

    copy.days.forEach(function (day, dayIndex) {
      var rDay = refinedDays[dayIndex];
      var rSpots = rDay && Array.isArray(rDay.spots) ? rDay.spots : [];
      day.spots.forEach(function (spot, spotIndex) {
        var rSpot = rSpots[spotIndex];
        if (!rSpot || (rSpot.name && rSpot.name !== spot.name)) return;
        spot.duration = clamp(toNumber(rSpot.duration, spot.duration), 0.5, 12);
        spot.cost = Math.round(clamp(toNumber(rSpot.cost, spot.cost), 0, 9999));
        spot.tips = cleanText(rSpot.tips, spot.tips, 120);
        spot.foodNearby = cleanText(rSpot.foodNearby, spot.foodNearby, 60);
      });
    });
    return copy;
  }

  /* ------------------------------------------------------------------------
     本地演示模式：规则化生成双方案
     说明：仅使用内置景点库，按“偏好匹配度 → 景点库顺序”排序，
     不消耗 API、不联网，用于离线演示全链路。
     ------------------------------------------------------------------------ */

  function preferenceScore(spot, tags) {
    return tags.reduce(function (sum, tag) {
      return sum + (spot.tags.indexOf(tag) > -1 ? 1 : 0);
    }, 0);
  }

  function pacePerDay(pace) {
    if (pace === "特种兵") return 6;
    if (pace === "懒人") return 3;
    return 4; // 均衡
  }

  function distribute(spots, days) {
    var out = [];
    var base = Math.floor(spots.length / days);
    var rest = spots.length % days;
    var cursor = 0;
    for (var i = 0; i < days; i += 1) {
      var count = base + (i < rest ? 1 : 0);
      var slice = spots.slice(cursor, cursor + count);
      cursor += count;
      out.push({ dayNo: i + 1, spots: slice });
    }
    return out;
  }

  function copySpot(spot) {
    return {
      name: spot.name,
      duration: spot.duration,
      cost: spot.cost,
      tags: spot.tags.slice(),
      tips: spot.tips,
      foodNearby: spot.foodNearby,
    };
  }

  function rankSpots(library, tags, costFirst) {
    return library
      .map(function (spot, index) {
        return { spot: spot, index: index, score: preferenceScore(spot, tags) };
      })
      .sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score;
        if (costFirst && a.spot.cost !== b.spot.cost) return a.spot.cost - b.spot.cost;
        return a.index - b.index;
      });
  }

  /** 勾选夜景时，把带夜景标签的景点稳定移到当天最后（不改变其余景点相对顺序） */
  function arrangeNightSpots(plan, tags) {
    if (!hasTag(tags, "夜景")) return plan;
    (plan.days || []).forEach(function (day) {
      var normal = [];
      var night = [];
      (day.spots || []).forEach(function (spot) {
        if (hasTag(spot.tags, "夜景")) night.push(spot);
        else normal.push(spot);
      });
      day.spots = normal.concat(night);
    });
    return plan;
  }

  /** A / B 若完全重复，从 B 景点最多的那天末尾删 1 个，保证两套方案有差异 */
  function ensurePlanVariation(planA, planB) {
    function names(plan) {
      var arr = [];
      (plan.days || []).forEach(function (day) {
        (day.spots || []).forEach(function (spot) { arr.push(spot.name); });
      });
      return arr.sort().join("|");
    }
    var totalB = (planB.days || []).reduce(function (sum, d) { return sum + d.spots.length; }, 0);
    if (totalB <= 2 || names(planA) !== names(planB)) return planB;
    var target = null;
    planB.days.forEach(function (day) {
      if (day.spots.length <= 1) return;
      if (!target || day.spots.length > target.spots.length) target = day;
    });
    if (target) target.spots.pop();
    return planB;
  }

  function demoPlans(form, library) {
    var days = Math.max(1, Number(form.days) || 1);
    var win = paceWindow(form);
    var dayStartMin = win.start;
    var dayEndMin = win.end;

    // 预算越紧，方案 A 的“低价优先”权重越高，尽最大努力压在预算内
    var capA = ticketCapPerDay(form.budget);
    var budgetPressure = capA <= 0 ? 1 : Math.max(0, Math.min(1, 1 - capA / 300));

    // 方案 A：偏好优先 + 最近邻贪心 + 闭馆避位，节奏决定密度
    var perDayA = pacePerDay(form.pace);
    var planA = buildPlanByNearest(planScorer(form.tags, false, budgetPressure), days, perDayA);
    planA = repartitionPlan(planA, days, library); // 按地理重分区 + 簇内排序
    planA = enforceDailyTimeCap(planA, dayStartMin, dayEndMin); // 时间硬截断，防止重聚类后跨天
    planA = arrangeNightSpots(planA, form.tags);
    var budgetA = enforceBudget(planA, form.budget, days, { tolerance: 0, transitPerLeg: 30 });
    planA = applyComputedRiskText(planA, form, { tolerance: 0 });

    // 方案 B：更松弛的参照方案，单日比 A 少 1 个景点（最多 4 个），保证 A/B 有差异
    var perDayB = Math.min(4, Math.max(2, pacePerDay(form.pace) - 1));
    var planB = buildPlanByNearest(planScorer(form.tags, true, 0), days, perDayB);
    // 预算极低时至少保证每天 1 个景点
    if (!planB.days.some(function (d) { return d.spots.length > 0; })) {
      planB = buildPlanByNearest(planScorer(form.tags, true, 0), days, 1);
    }
    planB = repartitionPlan(planB, days, library); // 按地理重分区 + 簇内排序
    planB = enforceDailyTimeCap(planB, dayStartMin, dayEndMin); // 时间硬截断
    planB = arrangeNightSpots(planB, form.tags);
    planB.name = "AI优化方案";
    planB = ensurePlanVariation(planA, planB);
    var budgetB = enforceBudget(planB, form.budget, days, { tolerance: 0.3, transitPerLeg: 30 });
    planB = applyComputedRiskText(planB, form, { tolerance: 0.3 });

    function planScorer(tags, costFirst, pressure) {
      var used = {};
      return {
        used: used,
        score: function (spot, arrivalMin) {
          var pref = preferenceScore(spot, tags);
          var rule = tagRulePenalty(spot, tags);
          var night = nightTimeBias(spot, arrivalMin || 0, tags);
          var cost = Number(spot.cost) || 0;
          var costPenalty = costFirst ? cost * -0.02 : cost * -0.02 * pressure;
          var usedPenalty = used[spot.name] ? -1000 : 0;
          return pref + rule + night + costPenalty + usedPenalty;
        },
      };
    }

    function buildPlanByNearest(scorer, totalDays, perDay) {
      var planDays = [];
      for (var d = 0; d < totalDays; d += 1) {
        var dayStart = dayStartMin; // 每天独立出发时间暂用同一默认值
        // 跨天去重：已用过的景点不再进入当天候选，避免低偏好城市出现重复景点
        var candidates = library.filter(function (s) { return !scorer.used[s.name]; });
        var schedule = scheduleOneDay(candidates, dayStart, dayEndMin, perDay, scorer.score);
        // 标记已用
        schedule.forEach(function (s) { scorer.used[s.name] = true; });
        planDays.push({
          dayNo: d + 1,
          spots: schedule.map(copySpot),
        });
      }
      return { name: "原始忠实方案", risk: "", days: planDays };
    }

    // 匹配度不足时的客观提示
    var matchCount = library.filter(function (spot) {
      return preferenceScore(spot, form.tags) > 0;
    }).length;
    var needed = Math.min(days * perDayA, library.length);
    var notice = "";
    if (matchCount < needed) {
      notice =
        "该城市与你所选偏好匹配的景点共 " +
        matchCount +
        " 个，已按偏好优先为你补充其他类型景点。";
    }

    return {
      planA: planA,
      planB: planB,
      notice: notice,
      budget: {
        dayCap: budgetA.dayCap,
        capTotal: budgetA.cap,
        dayCapB: budgetB.dayCap,
        capTotalB: budgetB.cap,
        mealPerDay: mealPerDay(form.budget),
        removedA: budgetA.removed,
        removedB: budgetB.removed,
      },
    };
  }

  /** 演示模式的“微调”：按景点库校准时长、花费、标签、贴士、美食 */
  function calibratePlan(plan, library) {
    var libraryMap = buildLibraryMap(library);
    var copy = JSON.parse(JSON.stringify(plan));
    copy.days.forEach(function (day) {
      day.spots.forEach(function (spot) {
        var lib = libraryMap[spot.name];
        if (!lib) return;
        spot.duration = lib.duration;
        spot.cost = lib.cost;
        spot.tags = lib.tags.slice();
        spot.tips = lib.tips;
        spot.foodNearby = lib.foodNearby;
      });
    });
    return copy;
  }

  /* ------------------------------------------------------------------------
     对外 API
     ------------------------------------------------------------------------ */

  function delay(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function generatePlans(form, library, config) {
    var cfg = Object.assign({}, DEFAULT_CONFIG, config || {});
    if (!cfg.apiKey) {
      return delay(420).then(function () {
        var result = demoPlans(form, library);
        result.usedDemo = true;
        return result;
      });
    }

    var prompt = buildGeneratePrompt(form, library);
    var messages = [
      {
        role: "system",
        content:
          "你是严谨的市内行程规划助手，只输出符合要求的纯 JSON，严禁编造景点。",
      },
      { role: "user", content: prompt },
    ];

    return chat(cfg, messages, { temperature: 0.5, maxTokens: 2400, json: true })
      .then(function (content) {
        var raw = parseJsonLoose(content);
        var planA = normalizePlan(raw.planA, form, library, "原始忠实方案");
        var planB = normalizePlan(raw.planB, form, library, "AI优化方案");
        // 按地理位置重分区 + 簇内排序（覆盖模型的天分配，保证 4 天形成清晰片区）
        planA = repartitionPlan(planA, form.days, library);
        planB = repartitionPlan(planB, form.days, library);
        planA = arrangeNightSpots(planA, form.tags);
        planB = arrangeNightSpots(planB, form.tags);
        planB = ensurePlanVariation(planA, planB);
        // 模型偶尔仍会超预算：A 严格压缩，B 允许最多超出 30%
        var budgetA = enforceBudget(planA, form.budget, form.days, { tolerance: 0, transitPerLeg: 30 });
        var budgetB = enforceBudget(planB, form.budget, form.days, { tolerance: 0.3, transitPerLeg: 30 });
        var result = {
          planA: planA,
          planB: planB,
          notice: "",
          usedDemo: false,
          budget: {
            dayCap: budgetA.dayCap,
            capTotal: budgetA.cap,
            dayCapB: budgetB.dayCap,
            capTotalB: budgetB.cap,
            mealPerDay: mealPerDay(form.budget),
            removedA: budgetA.removed,
            removedB: budgetB.removed,
          },
        };
        result.planA = applyComputedRiskText(result.planA, form, { tolerance: 0, hardLimitReason: true });
        result.planB = applyComputedRiskText(result.planB, form, { tolerance: 0.3 });
        return result;
      });
  }

  /** 将前端本地计算的风险文字写回方案（不依赖模型判断）；budget 口径：每人每天 */
  function applyComputedRiskText(plan, form, options) {
    var opts = options || {};
    var tolerance = Math.max(0, Number(opts.tolerance) || 0);
    var days = Math.max(1, Number(form.days) || 1);
    var meal = mealPerDay(form.budget);
    var transit = BUDGET.TRANSIT_PER_DAY;
    var totalBudget = form.budget * days;
    var dayLimit = form.budget * (1 + tolerance);
    var totalLimit = totalBudget * (1 + tolerance);
    var items = [];
    var ticket = 0;
    var crowded = [];
    var overDays = [];

    plan.days.forEach(function (day, index) {
      if (day.spots.length > 5) crowded.push("Day " + (index + 1));
      var dayTicket = 0;
      day.spots.forEach(function (spot) {
        dayTicket += Number(spot.cost) || 0;
      });
      ticket += dayTicket;
      var dayCost = dayTicket + meal + transit;
      if (dayLimit > 0 && dayCost > dayLimit) {
        overDays.push("Day " + (index + 1) + "（约 ¥" + Math.round(dayCost) + "）");
      }
    });

    if (crowded.length) {
      items.push(crowded.join("、") + " 单日景点超过 5 个，打卡密度高，赶路压力较大");
    }
    if (overDays.length) {
      items.push(overDays.join("、") + " 单日花费（含餐饮与通勤）超过每天预算 ¥" + Math.round(form.budget));
    }

    var totalCost = ticket + meal * days + transit * days;
    if (totalLimit > 0 && totalCost > totalLimit) {
      var over = Math.round(totalCost - totalLimit);
      var prefix = opts.hardLimitReason
        ? "受景点门票硬性成本限制，已优先选择免费/低价景点并删减景点，仍超出人均总预算 ¥" + over
        : "预估总花费 ¥" + Math.round(totalCost) + " 超出人均总预算 ¥" + Math.round(totalLimit);
      items.push(prefix + "（含门票、通勤与餐饮）");
    }
    plan.risk = items.join("；");
    return plan;
  }

  function refinePlan(plan, library, config) {
    var cfg = Object.assign({}, DEFAULT_CONFIG, config || {});
    if (!cfg.apiKey) {
      return delay(360).then(function () {
        return { plan: calibratePlan(plan, library), usedDemo: true };
      });
    }

    var messages = [
      {
        role: "system",
        content: "你是行程微调助手，只做内容优化，绝不改动用户已经排好的结构。",
      },
      { role: "user", content: buildRefinePrompt(plan, library) },
    ];

    return chat(cfg, messages, { temperature: 0.35, maxTokens: 1800, json: true })
      .then(function (content) {
        var raw = parseJsonLoose(content);
        return { plan: mergeRefinedPlan(plan, raw), usedDemo: false };
      });
  }

  global.TMLlm = {
    DEFAULT_CONFIG: DEFAULT_CONFIG,
    BUDGET: BUDGET,
    PACE_DEFAULTS: PACE_DEFAULTS,
    paceWindow: paceWindow,
    tagRulePenalty: tagRulePenalty,
    arrangeNightSpots: arrangeNightSpots,
    mealPerDay: mealPerDay,
    ticketCapPerDay: ticketCapPerDay,
    enforceBudget: enforceBudget,
    haversineKm: haversineKm,
    hmToMin: hmToMin,
    scheduleOneDay: scheduleOneDay,
    buildGeneratePrompt: buildGeneratePrompt,
    buildRefinePrompt: buildRefinePrompt,
    parseJsonLoose: parseJsonLoose,
    normalizePlan: normalizePlan,
    mergeRefinedPlan: mergeRefinedPlan,
    repartitionPlan: repartitionPlan,
    kmeansCluster: kmeansCluster,
    orderByNearestNeighbor: orderByNearestNeighbor,
    generatePlans: generatePlans,
    refinePlan: refinePlan,
    demoPlans: demoPlans,
    calibratePlan: calibratePlan,
    describeError: describeError,
  };
})(window);
