/* ==========================================================================
   amap.js · 高德地图 JS API 集成
   - 需在表单中配置「高德 JS API Key + 安全密钥」（存在本机 LocalStorage）
   - 能力：POI 详情（地址/图片/开放信息）、地理编码（带缓存）、
     路径规划（公交多方案 / 步行 / 骑行 / 驾车→打车估算）
   - 未配置或调用失败时：全部降级为「同城通用估算」，并明确标注
   ========================================================================== */
(function (global) {
  "use strict";

  var AMAP_JS_URL = "https://webapi.amap.com/maps";
  var AMAP_PLUGINS = [
    "AMap.PlaceSearch",
    "AMap.Transfer",
    "AMap.Walking",
    "AMap.Riding",
    "AMap.Driving",
  ].join(",");
  var CALL_TIMEOUT = 12000;
  var QUEUE_GAP = 140; // 个人开发者 QPS 较低，串行 + 间隔保护

  var state = {
    loading: null, // Promise | null
    ready: false,
    failed: false,
    services: null,
    queue: Promise.resolve(),
  };

  /* ------------------------------------------------------------------------
     配置
     ------------------------------------------------------------------------ */

  function isConfigured() {
    return !!(global.TMStorage && TMStorage.getAmapKey() && TMStorage.getAmapSecurity());
  }

  /** 配置变更后调用：强制下次重新加载 JS API */
  function reset() {
    state.loading = null;
    state.ready = false;
    state.failed = false;
    state.services = null;
  }

  /* ------------------------------------------------------------------------
     串行任务队列（节流）
     ------------------------------------------------------------------------ */

  function enqueue(task) {
    var run = state.queue.then(function () {
      return new Promise(function (resolve) {
        setTimeout(resolve, QUEUE_GAP);
      }).then(task);
    });
    state.queue = run.catch(function () {});
    return run;
  }

  /* ------------------------------------------------------------------------
     JS API 加载
     ------------------------------------------------------------------------ */

  function loadApi() {
    if (state.ready) return Promise.resolve(true);
    if (state.failed) return Promise.reject(new Error("高德 JS API 加载失败"));
    if (!isConfigured()) return Promise.reject(new Error("未配置高德 Key"));
    if (state.loading) return state.loading;

    global._AMapSecurityConfig = { securityJsCode: TMStorage.getAmapSecurity() };

    state.loading = new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      var timer = setTimeout(function () {
        cleanup();
        reject(new Error("高德地图脚本加载超时"));
      }, 15000);

      function cleanup() {
        clearTimeout(timer);
        script.onload = null;
        script.onerror = null;
      }

      script.onload = function () {
        cleanup();
        if (global.AMap) {
          state.ready = true;
          state.services = {};
          resolve(true);
        } else {
          reject(new Error("高德地图脚本已加载但 AMap 对象不存在"));
        }
      };
      script.onerror = function () {
        cleanup();
        reject(new Error("高德地图脚本加载失败（请检查 Key 类型是否为 JS API）"));
      };
      script.src =
        AMAP_JS_URL +
        "?v=2.0&key=" +
        encodeURIComponent(TMStorage.getAmapKey()) +
        "&plugin=" +
        AMAP_PLUGINS;
      document.head.appendChild(script);
    }).catch(function (err) {
      state.failed = true;
      state.loading = null;
      throw err;
    });

    return state.loading;
  }

  /** 将高德回调式 API 包装为带超时的 Promise */
  function callService(createFn, invokeFn) {
    return loadApi().then(function () {
      return enqueue(function () {
        return new Promise(function (resolve, reject) {
          var done = false;
          var timer = setTimeout(function () {
            if (done) return;
            done = true;
            reject(new Error("高德接口调用超时"));
          }, CALL_TIMEOUT);

          function finish(err, value) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (err) reject(err);
            else resolve(value);
          }

          var service;
          try {
            service = createFn();
          } catch (err) {
            finish(err);
            return;
          }
          try {
            invokeFn(service, finish);
          } catch (err) {
            finish(err);
          }
        });
      });
    });
  }

  /* ------------------------------------------------------------------------
     地理编码（以 POI 搜索代替，附带缓存）
     ------------------------------------------------------------------------ */

  function cacheKey(city, name) {
    return city + "|" + name;
  }

  /** 返回 {lng, lat} 或 null（找不到 / 未配置 / 失败） */
  function getSpotGeo(city, name) {
    if (!isConfigured()) return Promise.resolve(null);
    var cache = TMStorage.getGeoCache();
    var hit = cache[cacheKey(city, name)];
    if (hit && isFinite(hit.lng) && isFinite(hit.lat)) {
      return Promise.resolve({ lng: hit.lng, lat: hit.lat });
    }
    return callService(
      function () {
        if (!state.services.placeSearch) {
          state.services.placeSearch = new AMap.PlaceSearch({
            city: city,
            citylimit: true,
            pageSize: 1,
            pageIndex: 1,
            extensions: "all",
          });
        }
        return new AMap.PlaceSearch({
          city: city,
          citylimit: true,
          pageSize: 1,
          pageIndex: 1,
          extensions: "all",
        });
      },
      function (service, finish) {
        service.search(name, function (status, result) {
          if (status !== "complete" || !result || !result.poiList || !result.poiList.pois.length) {
            finish(null, null);
            return;
          }
          var poi = result.poiList.pois[0];
          var loc = poi.location;
          if (!loc || !isFinite(loc.lng) || !isFinite(loc.lat)) {
            finish(null, null);
            return;
          }
          var geo = { lng: loc.lng, lat: loc.lat };
          var latest = TMStorage.getGeoCache();
          latest[cacheKey(city, name)] = { lng: geo.lng, lat: geo.lat, t: Date.now() };
          TMStorage.setGeoCache(latest);
          finish(null, geo);
        });
      }
    ).catch(function () {
      return null;
    });
  }

  /* ------------------------------------------------------------------------
     POI 详情：地址 / 电话 / 图片 / 开放时间 / 类型（带缓存）
     ------------------------------------------------------------------------ */

  function pickPhotos(poi) {
    var photos = [];
    if (poi && poi.photos && poi.photos.length) {
      for (var i = 0; i < poi.photos.length && photos.length < 3; i += 1) {
        var url = poi.photos[i] && poi.photos[i].url;
        if (url && /^https?:\/\//.test(url)) photos.push(url);
      }
    }
    return photos;
  }

  function pickOpenTime(poi) {
    if (!poi) return "";
    var candidates = [
      poi.opentime,
      poi.openTime,
      poi.biz_ext && (poi.biz_ext.open_time || poi.biz_ext.opentime),
      poi.deep_info && (poi.deep_info.open_time || poi.deep_info.opentime),
    ];
    for (var i = 0; i < candidates.length; i += 1) {
      var v = candidates[i];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  }

  function pickBizCost(poi) {
    if (!poi || !poi.biz_ext) return null;
    var cost = parseFloat(poi.biz_ext.cost);
    return isFinite(cost) ? cost : null;
  }

  /**
   * 返回详情对象或 null：
   * { name, address, tel, type, photos[], openTime, bizCost, lng, lat }
   */
  function getSpotDetail(city, name) {
    if (!isConfigured()) return Promise.resolve(null);
    var cache = TMStorage.getPoiCache();
    var hit = cache[cacheKey(city, name)];
    if (hit && hit.address !== undefined) {
      return Promise.resolve(hit);
    }
    return callService(
      function () {
        return new AMap.PlaceSearch({
          city: city,
          citylimit: true,
          pageSize: 1,
          pageIndex: 1,
          extensions: "all",
        });
      },
      function (service, finish) {
        service.search(name, function (status, result) {
          if (status !== "complete" || !result || !result.poiList || !result.poiList.pois.length) {
            finish(null, null);
            return;
          }
          var poi = result.poiList.pois[0];
          var detail = {
            name: poi.name || name,
            address: typeof poi.address === "string" && poi.address ? poi.address : "",
            tel: typeof poi.tel === "string" && poi.tel ? poi.tel : "",
            type: typeof poi.type === "string" ? poi.type : "",
            photos: pickPhotos(poi),
            openTime: pickOpenTime(poi),
            bizCost: pickBizCost(poi),
            lng: poi.location ? poi.location.lng : null,
            lat: poi.location ? poi.location.lat : null,
            t: Date.now(),
          };
          var latest = TMStorage.getPoiCache();
          latest[cacheKey(city, name)] = detail;
          TMStorage.setPoiCache(latest);
          finish(null, detail);
        });
      }
    ).catch(function () {
      return null;
    });
  }

  /* ------------------------------------------------------------------------
     距离与费用估算工具
     ------------------------------------------------------------------------ */

  function haversineKm(a, b) {
    var rad = Math.PI / 180;
    var dLat = (b.lat - a.lat) * rad;
    var dLng = (b.lng - a.lng) * rad;
    var s =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 6371 * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
  }

  /** 打车费用估算：通用公式（起步 13 元 / 3km，之后 2.3 元/km），标注为估算 */
  function taxiFare(km) {
    if (!isFinite(km) || km <= 0) return 13;
    if (km <= 3) return 13;
    return Math.round(13 + (km - 3) * 2.3);
  }

  function fmtMin(seconds) {
    return Math.max(1, Math.round((Number(seconds) || 0) / 60));
  }

  function fmtKm(meters) {
    var km = (Number(meters) || 0) / 1000;
    return Math.round(km * 10) / 10;
  }

  /* ------------------------------------------------------------------------
     真实道路折线提取：高德 Driving / Walking / Riding 返回的 route.steps[i].polyline
     是一串 LngLat，合并后即可得到贴合路网的路径点。
     ------------------------------------------------------------------------ */

  /** 从高德 route 对象提取 [{lng, lat}]，兼容 LngLat 实例 / [lng,lat] / {lng,lat} */
  function extractRoutePath(route) {
    var out = [];
    var steps = (route && route.steps) || [];
    for (var i = 0; i < steps.length; i += 1) {
      var line = steps[i].polyline;
      if (!Array.isArray(line)) continue;
      for (var j = 0; j < line.length; j += 1) {
        var p = line[j];
        if (!p) continue;
        var lng, lat;
        if (typeof p.getLng === "function") { lng = p.getLng(); lat = p.getLat(); }
        else if (Array.isArray(p)) { lng = p[0]; lat = p[1]; }
        else { lng = p.lng; lat = p.lat; }
        if (isFinite(lng) && isFinite(lat)) out.push({ lng: Number(lng), lat: Number(lat) });
      }
    }
    return out;
  }

  function perpDistDeg(p, a, b) {
    var dx = b.lng - a.lng, dy = b.lat - a.lat;
    var len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.sqrt((p.lng - a.lng) * (p.lng - a.lng) + (p.lat - a.lat) * (p.lat - a.lat));
    var t = ((p.lng - a.lng) * dx + (p.lat - a.lat) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    var px = a.lng + t * dx, py = a.lat + t * dy;
    return Math.sqrt((p.lng - px) * (p.lng - px) + (p.lat - py) * (p.lat - py));
  }

  /** Douglas-Peucker 简化，再按上限抽稀，避免单段点数过多拖慢 SVG */
  function simplifyPath(points) {
    if (!points || points.length <= 2) return points ? points.slice() : [];
    var n = points.length;
    var keep = [];
    for (var k = 0; k < n; k += 1) keep[k] = false;
    keep[0] = true; keep[n - 1] = true;
    var tol = 0.00006; // 约 6 米（度空间）
    var stack = [[0, n - 1]];
    while (stack.length) {
      var rng = stack.pop();
      var a = rng[0], b = rng[1], maxD = 0, idx = -1;
      for (var i = a + 1; i < b; i += 1) {
        var d = perpDistDeg(points[i], points[a], points[b]);
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (idx > -1 && maxD > tol) {
        keep[idx] = true;
        stack.push([a, idx]); stack.push([idx, b]);
      }
    }
    var out = [];
    for (var m = 0; m < n; m += 1) if (keep[m]) out.push(points[m]);
    var MAX = 140;
    if (out.length > MAX) {
      var step = out.length / MAX;
      var coarse = [];
      for (var s = 0; s < out.length; s += step) coarse.push(out[Math.floor(s)]);
      if (coarse[coarse.length - 1] !== out[out.length - 1]) coarse.push(out[out.length - 1]);
      out = coarse;
    }
    return out;
  }

  /* ------------------------------------------------------------------------
     公交方案描述提取（对高德返回结构做防御式解析）
     ------------------------------------------------------------------------ */

  function transitDesc(plan) {
    var names = [];
    var transits = (plan && plan.transits) || [];
    transits.forEach(function (tr) {
      var segments = tr.segments || [];
      segments.forEach(function (seg) {
        var mode = seg.transit_mode || "";
        if (mode === "BUS" && seg.bus && seg.bus.buslines && seg.bus.buslines.length) {
          var busName = seg.bus.buslines[0].name;
          if (busName) names.push(String(busName).replace(/\(.*\)/, ""));
        } else if (mode === "SUBWAY" || mode === "RAILWAY") {
          var rail = seg.railway && (seg.railway.name || (seg.railway.trip && seg.railway.trip));
          if (rail) names.push(String(rail).replace(/\(.*\)/, ""));
        }
      });
    });
    if (names.length > 3) names = names.slice(0, 3);
    return names.join(" → ");
  }

  /* ------------------------------------------------------------------------
     单段路径规划：返回 options 数组
     option: { mode, label, timeMin, cost, distanceKm, desc }
     ------------------------------------------------------------------------ */

  function planTransit(city, from, to) {
    var policies = [
      { policy: 0, tag: "time" }, // LEAST_TIME 最快捷
      { policy: 1, tag: "fee" }, // LEAST_FEE 最经济
    ];
    var results = [];
    var chain = Promise.resolve();
    policies.forEach(function (p) {
      chain = chain.then(function () {
        return callService(
          function () {
            return new AMap.Transfer({ city: city, nightflag: false, policy: p.policy });
          },
          function (service, finish) {
            service.search([from.lng, from.lat], [to.lng, to.lat], function (status, result) {
              if (status !== "complete" || !result || !result.plans || !result.plans.length) {
                finish(null, null);
                return;
              }
              var plan = result.plans[0];
              finish(null, {
                mode: "transit",
                label: p.tag === "fee" ? "公交地铁 · 最省钱" : "公交地铁 · 最快捷",
                timeMin: fmtMin(plan.time),
                cost: Math.round(Number(plan.cost) || 0),
                distanceKm: fmtKm(plan.distance),
                desc: transitDesc(plan) || "公共交通换乘方案",
                tag: p.tag,
              });
            });
          }
        )
          .then(function (option) {
            if (option) results.push(option);
          })
          .catch(function () {});
      });
    });
    return chain.then(function () {
      return results;
    });
  }

  function planWalking(from, to) {
    return callService(
      function () {
        return new AMap.Walking();
      },
      function (service, finish) {
        service.search([from.lng, from.lat], [to.lng, to.lat], function (status, result) {
          var route = result && result.routes && result.routes[0];
          if (status !== "complete" || !route) {
            finish(null, null);
            return;
          }
          finish(null, {
            mode: "walk",
            label: "步行",
            timeMin: fmtMin(route.time),
            cost: 0,
            distanceKm: fmtKm(route.distance),
            desc: "全程步行约 " + fmtKm(route.distance) + " 公里",
            tag: "walk",
            path: simplifyPath(extractRoutePath(route)),
          });
        });
      }
    ).catch(function () {
      return null;
    });
  }

  function planRiding(from, to) {
    return callService(
      function () {
        return new AMap.Riding();
      },
      function (service, finish) {
        service.search([from.lng, from.lat], [to.lng, to.lat], function (status, result) {
          var route = result && result.routes && result.routes[0];
          if (status !== "complete" || !route) {
            finish(null, null);
            return;
          }
          finish(null, {
            mode: "ride",
            label: "骑行",
            timeMin: fmtMin(route.time),
            cost: 2, // 共享单车通用估算
            distanceKm: fmtKm(route.distance),
            desc: "骑行约 " + fmtKm(route.distance) + " 公里（共享单车费用估算）",
            tag: "ride",
            path: simplifyPath(extractRoutePath(route)),
          });
        });
      }
    ).catch(function () {
      return null;
    });
  }

  function planDriving(from, to) {
    return callService(
      function () {
        return new AMap.Driving();
      },
      function (service, finish) {
        service.search([from.lng, from.lat], [to.lng, to.lat], function (status, result) {
          var route = result && result.routes && result.routes[0];
          if (status !== "complete" || !route) {
            finish(null, null);
            return;
          }
          var km = fmtKm(route.distance);
          finish(null, {
            mode: "taxi",
            label: "打车",
            timeMin: fmtMin(route.time),
            cost: taxiFare(km),
            distanceKm: km,
            desc: "车程约 " + km + " 公里，费用为通用公式估算",
            tag: "taxi",
            path: simplifyPath(extractRoutePath(route)),
          });
        });
      }
    ).catch(function () {
      return null;
    });
  }

  /**
   * 规划一段路：from/to 为 {lng, lat}
   * 返回 { options: [...], real: true }；部分方式失败时自动缺失
   */
  function planLegRoutes(city, from, to) {
    var straight = haversineKm(from, to);
    var tasks = [planTransit(city, from, to)];

    // 步行只在直线距离 2.5km 内提供；骑行 8km 内提供（常识性限制）
    if (straight <= 2.5) tasks.push(planWalking(from, to));
    if (straight <= 8) tasks.push(planRiding(from, to));
    tasks.push(planDriving(from, to));

    return Promise.all(
      tasks.map(function (p) {
        return p.then(
          function (v) {
            return v;
          },
          function () {
            return null;
          }
        );
      })
    ).then(function (chunks) {
      var options = [];
      chunks.forEach(function (chunk) {
        if (Array.isArray(chunk)) options = options.concat(chunk);
        else if (chunk) options.push(chunk);
      });
      // 去重：同 mode 保留更快的一个（最省钱公交与最快捷公交是不同 tag，都保留）
      var seen = {};
      options = options.filter(function (op) {
        var key = op.mode + "|" + (op.tag || "");
        if (seen[key]) return false;
        seen[key] = true;
        return op.timeMin > 0;
      });
      if (!options.length) {
        return { options: estimateLegOptions(from, to), real: false };
      }
      return { options: options, real: true };
    });
  }

  /* ------------------------------------------------------------------------
     降级估算（未配置 Key / 查询失败时）
     ------------------------------------------------------------------------ */

  /* 本地估算参数：实际路程 ≈ 直线距离 × 道路系数；速度取城市常见值 */
  var ROAD_FACTOR = { walk: 1.2, ride: 1.3, transit: 1.3, taxi: 1.35 };
  var SPEED_KMH = { walk: 4.8, ride: 13, transit: 20, taxi: 25 };
  var WAIT_MIN = { walk: 0, ride: 2, transit: 8, taxi: 5 }; // 步行/骑行取车、公交等车、打车等车

  /** 单一方式的预计耗时（分钟） */
  function legMinutes(km, mode) {
    var d = Math.max(0, Number(km) || 0) * (ROAD_FACTOR[mode] || 1.3);
    var run = (d / (SPEED_KMH[mode] || 20)) * 60;
    return Math.max(1, Math.round(run + (WAIT_MIN[mode] || 0)));
  }

  function legCost(km, mode, minutes) {
    if (mode === "walk") return 0;
    if (mode === "ride") return minutes <= 30 ? 1.5 : 3;
    if (mode === "transit") return km <= 6 ? 2 : km <= 12 ? 4 : 6;
    return taxiFare(Math.max(km, 1));
  }

  /** 从 from/to（含 lat/lng）取直线距离；无坐标时给中性 2km */
  function legKm(from, to) {
    if (from && to && isFinite(from.lat) && isFinite(from.lng) && isFinite(to.lat) && isFinite(to.lng)) {
      var d = haversineKm(from, to);
      if (isFinite(d) && d > 0) return d;
    }
    return 2;
  }

  /**
   * 本地降级估算（未配置 Key / 查询失败）：按真实经纬度距离算各方式时间。
   * 返回 步行 / 骑行 / 公交地铁 / 打车 四类，附带 recommended 标记（不合理方式仍保留，标为不推荐）。
   */
  function estimateLegOptions(from, to) {
    var km = legKm(from, to);
    var dist = Math.round(km * 10) / 10;
    var walkMin = legMinutes(km, "walk");
    var rideMin = legMinutes(km, "ride");
    var transitMin = legMinutes(km, "transit");
    var taxiMin = legMinutes(km, "taxi");

    var walkOk = walkMin <= 20;
    var rideOk = rideMin <= 40;
    var transitOk = transitMin <= 55;
    var taxiOk = !transitOk;

    function tag(ok) {
      return ok ? "推荐" : "不推荐";
    }

    return [
      {
        mode: "walk",
        label: "步行",
        timeMin: walkMin,
        cost: 0,
        distanceKm: dist,
        desc: "约 " + dist + " 公里 · " + tag(walkOk),
        tag: "est",
        recommended: walkOk,
      },
      {
        mode: "ride",
        label: "骑行",
        timeMin: rideMin,
        cost: legCost(km, "ride", rideMin),
        distanceKm: dist,
        desc: "约 " + dist + " 公里 · " + tag(rideOk),
        tag: "est",
        recommended: rideOk,
      },
      {
        mode: "transit",
        label: "公交/地铁",
        timeMin: transitMin,
        cost: legCost(km, "transit", transitMin),
        distanceKm: dist,
        desc: "含等车约 " + (WAIT_MIN.transit || 8) + " 分钟 · " + tag(transitOk),
        tag: "est",
        recommended: transitOk,
      },
      {
        mode: "taxi",
        label: "打车",
        timeMin: taxiMin,
        cost: legCost(km, "taxi", taxiMin),
        distanceKm: dist,
        desc: "约 " + dist + " 公里 · " + tag(taxiOk),
        tag: "est",
        recommended: taxiOk,
      },
    ];
  }

  /**
   * 默认通勤方式（生成行程 / 时间轴用）：
   * 步行 ≤ 10 分钟 → 步行；否则公交地铁；公交地铁也不方便（>55 分钟）才打车。
   */
  function estimateLegTime(from, to) {
    var km = legKm(from, to);
    var walkMin = legMinutes(km, "walk");
    if (walkMin <= 10) {
      return { mode: "walk", label: "步行", timeMin: walkMin, cost: 0 };
    }
    var transitMin = legMinutes(km, "transit");
    if (transitMin <= 55) {
      return { mode: "transit", label: "公交/地铁", timeMin: transitMin, cost: legCost(km, "transit", transitMin) };
    }
    var taxiMin = legMinutes(km, "taxi");
    return { mode: "taxi", label: "打车", timeMin: taxiMin, cost: legCost(km, "taxi", taxiMin) };
  }

  /* ------------------------------------------------------------------------
     方案挑选
     ------------------------------------------------------------------------ */

  /**
   * 方案挑选 —— 支持 6 种偏好：
   *   fast         时间最短
   *   cheap        价格最低
   *   walk_first   优先步行
   *   bike_first   优先骑行
   *   transit_first 优先公共交通
   *   taxi_first   优先打车
   */
  function pickBest(options, mode) {
    if (!options || !options.length) return null;
    function byMode(m) {
      return options.filter(function (op) { return op.mode === m; })[0] || null;
    }
    function isOk(op) {
      // 真实高德路线没有 recommended 字段，视为可用
      return !!op && op.recommended !== false;
    }
    var walk = byMode("walk");
    var ride = byMode("ride");
    var transit = byMode("transit");
    var taxi = byMode("taxi");

    // 价格最低：步行 ≤ 20 分钟优先步行，否则公交地铁，永不主动选打车
    if (mode === "cheap") {
      if (isOk(walk) && walk.timeMin <= 20) return walk;
      if (transit) return transit;
      if (isOk(walk)) return walk;
      return taxi || options[0];
    }

    // 偏好指定方式：该方式合理才选，否则降级到公交，再退化为打车
    var prefMap = {
      walk_first: walk,
      bike_first: ride,
      transit_first: transit,
      taxi_first: taxi,
    };
    if (prefMap.hasOwnProperty(mode)) {
      var target = prefMap[mode];
      if (isOk(target)) return target;
      if (mode !== "taxi_first" && transit) return transit;
      if (mode !== "transit_first" && isOk(walk)) return walk;
      return taxi || options[0];
    }

    // fast / 未指定：优先合理方式（不推荐的方式仅在别无选择时用），再比时间、花费
    var sorted = options.slice();
    sorted.sort(function (a, b) {
      var ra = a.recommended === false ? 1 : 0;
      var rb = b.recommended === false ? 1 : 0;
      if (ra !== rb) return ra - rb;
      if (a.timeMin !== b.timeMin) return a.timeMin - b.timeMin;
      return a.cost - b.cost;
    });
    return sorted[0];
  }

  global.TMAmap = {
    isConfigured: isConfigured,
    reset: reset,
    loadApi: loadApi,
    getSpotGeo: getSpotGeo,
    getSpotDetail: getSpotDetail,
    planLegRoutes: planLegRoutes,
    estimateLegOptions: estimateLegOptions,
    estimateLegTime: estimateLegTime,
    pickBest: pickBest,
    haversineKm: haversineKm,
    taxiFare: taxiFare,
  };
})(window);
