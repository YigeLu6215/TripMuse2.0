/* ==========================================================================
   map.js · 行程地图（每日片区缩略图 + 详情路线图）
   - 纯前端 SVG 示意底图：不依赖外部地图服务，离线 / 部署环境一定能显示
   - 缩略图：每日闭合虚线片区 + Day 标签 + 当日核心景点
   - 详情图：总览多色路线 / 单日序号路线 + 景点名 + 通勤方式与距离
   - 交互：滚轮缩放、拖拽平移、按钮缩放与重置、点位点击查看
   ========================================================================== */
(function (global) {
  "use strict";

  /* Day1 绿 / Day2 青蓝 / Day3 橙黄 / Day4 蓝，后续按需扩展 */
  var DAY_COLORS = [
    "#16a34a",
    "#06b6d4",
    "#f59e0b",
    "#3b82f6",
    "#8b5cf6",
    "#ec4899",
    "#0d9488",
  ];

  var W_THUMB = 1000;
  var H_THUMB = 620;
  var W_DETAIL = 1000;
  var H_DETAIL = 640;

  var uidSeq = 0;

  function dayColor(index) {
    return DAY_COLORS[((index % DAY_COLORS.length) + DAY_COLORS.length) % DAY_COLORS.length];
  }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      }[ch];
    });
  }

  function truncate(text, max) {
    var str = String(text == null ? "" : text);
    return str.length > max ? str.slice(0, max) + "…" : str;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  /* ------------------------------------------------------------------------
     基础几何
     ------------------------------------------------------------------------ */

  function hashStr(str) {
    var h = 2166136261;
    var text = String(str || "tripmuse");
    for (var i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hasCoords(points) {
    return (points || []).some(function (p) {
      return isFinite(Number(p.lng)) && isFinite(Number(p.lat));
    });
  }

  /** 两点球面距离（km） */
  function haversineKm(a, b) {
    if (!a || !b) return 0;
    var lng1 = Number(a.lng);
    var lat1 = Number(a.lat);
    var lng2 = Number(b.lng);
    var lat2 = Number(b.lat);
    if (!isFinite(lng1) || !isFinite(lat1) || !isFinite(lng2) || !isFinite(lat2)) return 0;
    var toRad = Math.PI / 180;
    var dLat = (lat2 - lat1) * toRad;
    var dLng = (lng2 - lng1) * toRad;
    var s =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 6371 * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
  }

  /* Web Mercator：与高德 / 标准瓦片地图使用同一投影，保证底图与点位严丝合缝 */
  function mercX(lng) {
    return (Number(lng) * Math.PI) / 180;
  }

  function mercY(lat) {
    var value = Math.max(-85.05112878, Math.min(85.05112878, Number(lat)));
    return Math.log(Math.tan(Math.PI / 4 + (value * Math.PI) / 360));
  }

  function invMercX(x) {
    return (x * 180) / Math.PI;
  }

  function invMercY(y) {
    return ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI;
  }

  /**
   * 经纬度 → 画布坐标（Web Mercator 等比投影并居中）
   * 至少保留约 1.5km 的视野，避免两个很近的景点被放到过大。
   */
  function makeProjector(points, w, h, pad) {
    var list = (points || []).filter(function (p) {
      return isFinite(Number(p.lng)) && isFinite(Number(p.lat));
    });
    if (!list.length) list = [{ lng: 0, lat: 0 }];

    var minX = Infinity;
    var maxX = -Infinity;
    var minY = Infinity;
    var maxY = -Infinity;
    var sumLat = 0;
    list.forEach(function (p) {
      var x = mercX(p.lng);
      var y = mercY(p.lat);
      sumLat += Number(p.lat);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    });

    var midLat = sumLat / list.length;
    var minSpanX = (0.016 * Math.PI) / 180;
    var minSpanY =
      (0.014 * Math.PI) / 180 / Math.max(0.25, Math.cos((midLat * Math.PI) / 180));

    var spanX = maxX - minX;
    var spanY = maxY - minY;
    var cx = (minX + maxX) / 2;
    var cy = (minY + maxY) / 2;

    if (spanX < minSpanX) {
      minX = cx - minSpanX / 2;
      maxX = cx + minSpanX / 2;
      spanX = minSpanX;
    }
    if (spanY < minSpanY) {
      minY = cy - minSpanY / 2;
      maxY = cy + minSpanY / 2;
      spanY = minSpanY;
    }

    var scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanY);
    cx = (minX + maxX) / 2;
    cy = (minY + maxY) / 2;

    return {
      scale: scale,
      toXY: function (lng, lat) {
        return {
          x: w / 2 + (mercX(lng) - cx) * scale,
          y: h / 2 - (mercY(lat) - cy) * scale,
        };
      },
      invert: function (x, y) {
        return {
          lng: invMercX(cx + (x - w / 2) / scale),
          lat: invMercY(cy - (y - h / 2) / scale),
        };
      },
    };
  }

  /* ------------------------------------------------------------------------
     真实标准地图底图：高德栅格瓦片（道路 + POI + 路网）
     ------------------------------------------------------------------------ */

  var TILE_SIZE = 256;
  var MAX_TILES = 90;
  // wprd + scl=2 返回 512px 高清瓦片；style=7&ltype=11 仅保留浅色路网、水系与绿地，不带 POI 文字
  var TILE_URL =
    "https://wprd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scl=2&style=7&ltype=11&x={x}&y={y}&z={z}";

  function tileUrl(x, y, z) {
    var sub = 1 + ((x + y) % 4);
    return TILE_URL.replace("{s}", sub)
      .replace("{x}", x)
      .replace("{y}", y)
      .replace("{z}", z)
      .replace(/&/g, "&amp;");
  }

  function sinh(value) {
    return (Math.exp(value) - Math.exp(-value)) / 2;
  }

  function tileLat(y, n) {
    return (Math.atan(sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  }

  function lngToTileX(lng, n) {
    return Math.floor(((lng + 180) / 360) * n);
  }

  function latToTileY(lat, n) {
    var rad = (Math.max(-85.05112878, Math.min(85.05112878, lat)) * Math.PI) / 180;
    return Math.floor(
      ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n
    );
  }

  /** 根据当前画布缩放选出接近 256px 的瓦片层级 */
  function pickTileZoom(proj, w, cssW, stageScale) {
    var pxPerUnit = (cssW > 0 ? cssW / w : 0.6) * (stageScale || 1);
    var ideal = Math.log((2 * Math.PI * proj.scale * pxPerUnit) / TILE_SIZE) / Math.LN2;
    return clamp(Math.round(ideal), 9, 18);
  }

  function tileRange(proj, w, h, cover, z) {
    var n = Math.pow(2, z);
    var halfW = (w / 2) * cover;
    var halfH = (h / 2) * cover;
    var nw = proj.invert(w / 2 - halfW, h / 2 - halfH);
    var se = proj.invert(w / 2 + halfW, h / 2 + halfH);
    return {
      n: n,
      x0: lngToTileX(nw.lng, n),
      x1: lngToTileX(se.lng, n),
      y0: Math.max(0, latToTileY(nw.lat, n)),
      y1: Math.min(n - 1, latToTileY(se.lat, n)),
    };
  }

  function tileLayer(proj, w, h, cssW, stageScale, cover) {
    var z = pickTileZoom(proj, w, cssW, stageScale);
    var range = tileRange(proj, w, h, cover || 1.7, z);

    while ((range.x1 - range.x0 + 1) * (range.y1 - range.y0 + 1) > MAX_TILES && z > 9) {
      z -= 1;
      range = tileRange(proj, w, h, cover || 1.7, z);
    }

    var out = ['<g class="tm-tiles" data-z="' + z + '" data-retina="2">'];
    for (var tx = range.x0; tx <= range.x1; tx += 1) {
      for (var ty = range.y0; ty <= range.y1; ty += 1) {
        var p1 = proj.toXY((tx / range.n) * 360 - 180, tileLat(ty, range.n));
        var p2 = proj.toXY(((tx + 1) / range.n) * 360 - 180, tileLat(ty + 1, range.n));
        var left = Math.min(p1.x, p2.x);
        var top = Math.min(p1.y, p2.y);
        var width = Math.abs(p2.x - p1.x);
        var height = Math.abs(p2.y - p1.y);
        out.push(
          '<image class="tm-tile" href="' + tileUrl(tx, ty, z) +
          '" x="' + (left - 0.5).toFixed(2) + '" y="' + (top - 0.5).toFixed(2) +
          '" width="' + (width + 1).toFixed(2) + '" height="' + (height + 1).toFixed(2) +
          '" preserveAspectRatio="none" style="opacity:0;transition:opacity .16s"' +
          ' onload="this.style.opacity=1;this.closest(\'svg\').classList.add(\'has-tiles\')"' +
          ' onerror="this.style.opacity=0"/>'
        );
      }
    }
    out.push("</g>");
    return out.join("");
  }

  function attribution(w, h) {
    var width = 78;
    return (
      '<g class="tm-attribution" pointer-events="none">' +
      '<rect x="10" y="' + (h - 28) + '" width="' + width +
      '" height="20" rx="10" fill="#ffffff" fill-opacity="0.86"/>' +
      '<text x="' + (10 + width / 2) + '" y="' + (h - 14) +
      '" text-anchor="middle" font-size="10.5" fill="#64748b">© 高德地图</text></g>'
    );
  }

  /** 单调链凸包 */
  function convexHull(points) {
    var pts = points.map(function (p) {
      return { x: p.x, y: p.y };
    });
    pts.sort(function (a, b) {
      return a.x === b.x ? a.y - b.y : a.x - b.x;
    });
    if (pts.length <= 2) return pts;

    function cross(o, a, b) {
      return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    }

    var lower = [];
    pts.forEach(function (p) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
        lower.pop();
      }
      lower.push(p);
    });

    var upper = [];
    for (var i = pts.length - 1; i >= 0; i -= 1) {
      var q = pts[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) {
        upper.pop();
      }
      upper.push(q);
    }

    lower.pop();
    upper.pop();
    return lower.concat(upper);
  }

  function midPoint(a, b) {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  /** 闭合平滑轮廓（用中点 + 二次贝塞尔，视觉更像片区色块） */
  function smoothClosedPath(hull) {
    if (!hull || hull.length < 3) return "";
    var first = midPoint(hull[hull.length - 1], hull[0]);
    var d = "M " + first.x.toFixed(1) + " " + first.y.toFixed(1);
    for (var i = 0; i < hull.length; i += 1) {
      var p = hull[i];
      var next = hull[(i + 1) % hull.length];
      var m = midPoint(p, next);
      d += " Q " + p.x.toFixed(1) + " " + p.y.toFixed(1) + " " + m.x.toFixed(1) + " " + m.y.toFixed(1);
    }
    return d + " Z";
  }

  /** 把每天的景点扩成一个柔和的范围圈 */
  function regionPath(points, radius) {
    if (!points.length) return "";
    if (points.length === 1) {
      var p = points[0];
      var r = radius;
      return (
        "M " + (p.x - r).toFixed(1) + " " + p.y.toFixed(1) +
        " a " + r + " " + r + " 0 1 0 " + r * 2 + " 0" +
        " a " + r + " " + r + " 0 1 0 " + (-r * 2) + " 0 Z"
      );
    }
    var cloud = [];
    points.forEach(function (pt) {
      for (var i = 0; i < 14; i += 1) {
        var angle = (Math.PI * 2 * i) / 14;
        cloud.push({
          x: pt.x + Math.cos(angle) * radius,
          y: pt.y + Math.sin(angle) * radius,
        });
      }
    });
    return smoothClosedPath(convexHull(cloud));
  }

  /* ------------------------------------------------------------------------
     示意底图：水系 / 绿地 / 街区 / 路网
     ------------------------------------------------------------------------ */

  function baseLayer(w, h, seed, uid) {
    var rnd = mulberry32(seed);
    var out = [];

    out.push(
      '<rect x="-600" y="-500" width="' + (w + 1200) + '" height="' + (h + 1000) + '" fill="#eef2f6"/>'
    );

    // 绿地
    for (var i = 0; i < 5; i += 1) {
      var gx = -120 + rnd() * (w + 240);
      var gy = -100 + rnd() * (h + 200);
      var rx = 60 + rnd() * 120;
      var ry = 40 + rnd() * 80;
      out.push(
        '<ellipse cx="' + gx.toFixed(1) + '" cy="' + gy.toFixed(1) + '" rx="' + rx.toFixed(1) +
        '" ry="' + ry.toFixed(1) + '" fill="#dcfce7" opacity="0.7"/>'
      );
    }

    // 水系主带
    var y0 = h * (0.24 + rnd() * 0.22);
    var water =
      "M -200 " + y0.toFixed(1) +
      " C " + (w * 0.2).toFixed(1) + " " + (y0 - 95).toFixed(1) +
      ", " + (w * 0.42).toFixed(1) + " " + (y0 + 125).toFixed(1) +
      ", " + (w * 0.63).toFixed(1) + " " + (y0 + 22).toFixed(1) +
      " S " + (w * 0.92).toFixed(1) + " " + (y0 - 62).toFixed(1) +
      ", " + (w + 200).toFixed(1) + " " + (y0 + 70).toFixed(1);
    out.push(
      '<path d="' + water + '" fill="none" stroke="#c7dffb" stroke-width="56" stroke-linecap="round" opacity="0.9"/>'
    );
    out.push(
      '<path d="' + water + '" fill="none" stroke="#93c5fd" stroke-width="2.5" stroke-linecap="round" opacity="0.45"/>'
    );

    // 街区色块
    out.push('<g opacity="0.55">');
    for (var bx = -240; bx < w + 240; bx += 96) {
      for (var by = -240; by < h + 240; by += 96) {
        if (rnd() > 0.68) {
          out.push(
            '<rect x="' + (bx + rnd() * 12).toFixed(1) + '" y="' + (by + rnd() * 12).toFixed(1) +
            '" width="' + (42 + rnd() * 26).toFixed(1) + '" height="' + (30 + rnd() * 22).toFixed(1) +
            '" rx="6" fill="#e2e8f0"/>'
          );
        }
      }
    }
    out.push("</g>");

    // 路网
    out.push('<g transform="rotate(-8 ' + w / 2 + " " + h / 2 + ')">');
    for (var vx = -300; vx < w + 300; vx += 74) {
      out.push(
        '<line x1="' + vx + '" y1="-400" x2="' + (vx + 26) + '" y2="' + (h + 400) +
        '" stroke="#ffffff" stroke-width="7"/>'
      );
    }
    for (var hy = -300; hy < h + 300; hy += 80) {
      out.push(
        '<line x1="-400" y1="' + hy + '" x2="' + (w + 400) + '" y2="' + (hy + 18) +
        '" stroke="#ffffff" stroke-width="7"/>'
      );
    }
    // 主干道
    out.push(
      '<line x1="-400" y1="' + (h * 0.64).toFixed(1) + '" x2="' + (w + 400) + '" y2="' +
      (h * 0.57).toFixed(1) + '" stroke="#ffffff" stroke-width="17"/>'
    );
    out.push(
      '<line x1="' + (w * 0.46).toFixed(1) + '" y1="-400" x2="' + (w * 0.52).toFixed(1) +
      '" y2="' + (h + 400) + '" stroke="#ffffff" stroke-width="17"/>'
    );
    out.push("</g>");

    // 四周淡出
    out.push(
      '<radialGradient id="' + uid + '-v" cx="50%" cy="46%" r="72%">' +
      '<stop offset="0" stop-color="#ffffff" stop-opacity="0"/>' +
      '<stop offset="1" stop-color="#7c93ad" stop-opacity="0.16"/>' +
      "</radialGradient>"
    );
    out.push(
      '<rect x="-600" y="-500" width="' + (w + 1200) + '" height="' + (h + 1000) +
      '" fill="url(#' + uid + '-v)"/>'
    );

    return out.join("");
  }

  /* ------------------------------------------------------------------------
     图元
     ------------------------------------------------------------------------ */

  function legBadge(mx, my, text, color, single, fs) {
    var f = fs || 1;
    var width = clamp(text.length * (single ? 12 : 10) * f + 20 * f, 58 * f, 210 * f);
    var height = 26 * f;
    return (
      '<g class="tm-leg" pointer-events="none" transform="translate(' + mx.toFixed(1) + " " + my.toFixed(1) + ')">' +
      '<rect x="' + (-width / 2).toFixed(1) + '" y="' + (-height / 2).toFixed(1) +
      '" width="' + width.toFixed(1) + '" height="' + height.toFixed(1) + '" rx="' + height / 2 +
      '" fill="#ffffff" fill-opacity="0.95" stroke="' + color + '" stroke-opacity="0.28"/>' +
      '<text x="0" y="' + (4.5 * f).toFixed(1) + '" text-anchor="middle" font-size="' + (12.5 * f).toFixed(1) +
      '" fill="#475569">' + esc(text) + "</text></g>"
    );
  }

  function labelBox(point, w, h, fs, placement, overview) {
    var f = fs || 1;
    var side = (placement && placement.side) || "right";
    var offset = (placement && placement.offset) || 0;
    var distance = (placement && placement.distance) || 0;
    var label = truncate(point.name, overview ? 8 : 10);
    var fontSize = (overview ? 13.5 : 15) * f;
    var width = label.length * fontSize + 20 * f;
    var height = (overview ? 24 : 26) * f;
    var gap = 24 * f + distance;
    var cx = point.x;
    var cy = point.y;

    if (side === "right") {
      cx = point.x + gap + width / 2;
      cy += offset;
    } else if (side === "left") {
      cx = point.x - gap - width / 2;
      cy += offset;
    } else if (side === "top") {
      cx += offset;
      cy = point.y - gap - height / 2;
    } else {
      cx += offset;
      cy = point.y + gap + height / 2;
    }

    cx = clamp(cx, width / 2 + 6, w - width / 2 - 6);
    cy = clamp(cy, height / 2 + 6, h - height / 2 - 6);
    return {
      label: label,
      width: width,
      height: height,
      x: cx - width / 2,
      y: cy - height / 2,
      cx: cx,
      cy: cy,
      textX: cx,
      textY: cy + fontSize * 0.35,
      fontSize: fontSize,
      side: side,
      distance: distance,
      offset: offset,
    };
  }

  function boxesHit(a, b, pad) {
    var p = pad || 0;
    return !(
      a.x + a.width + p <= b.x ||
      b.x + b.width + p <= a.x ||
      a.y + a.height + p <= b.y ||
      b.y + b.height + p <= a.y
    );
  }

  function overlapArea(a, b) {
    var width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
    var height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
    return width * height;
  }

  /**
   * 名称标签自动避让：总览按天轮换分配标签配额，拥挤处收起；
   * 单日保留全部名称，极端重叠时降低标签透明度。
   */
  function placeLabels(entries, w, h, fs, overview) {
    var f = fs || 1;
    var placed = [];
    var pinBoxes = entries.map(function (entry) {
      var r = 19 * f;
      return { x: entry.point.x - r, y: entry.point.y - r, width: r * 2, height: r * 2 };
    });
    var maxVisible = entries.length;
    if (overview && entries.length > 3) {
      maxVisible = Math.max(3, Math.ceil(entries.length * 0.68));
    }
    var visibleCount = 0;
    var ordered = entries.slice().sort(function (a, b) {
      if (overview) return a.index - b.index || a.day.no - b.day.no;
      return a.point.y - b.point.y || a.point.x - b.point.x;
    });

    ordered.forEach(function (entry) {
      if (visibleCount >= maxVisible) {
        entry.hidden = true;
        return;
      }
      var d = 34 * f;
      var candidates = [
        { side: "right", offset: 0, distance: 0 },
        { side: "left", offset: 0, distance: 0 },
        { side: "right", offset: -d, distance: 0 },
        { side: "left", offset: d, distance: 0 },
        { side: "right", offset: d, distance: 0 },
        { side: "left", offset: -d, distance: 0 },
        { side: "top", offset: 0, distance: 0 },
        { side: "bottom", offset: 0, distance: 0 },
        { side: "top", offset: -d, distance: d },
        { side: "top", offset: d, distance: d },
        { side: "bottom", offset: -d, distance: d },
        { side: "bottom", offset: d, distance: d },
        { side: "right", offset: -d * 2, distance: d },
        { side: "left", offset: d * 2, distance: d },
        { side: "right", offset: d * 2, distance: d },
        { side: "left", offset: -d * 2, distance: d },
      ];
      var best = null;
      var bestScore = Infinity;
      var fallback = null;
      var fallbackScore = Infinity;

      candidates.forEach(function (placement, candidateIndex) {
        var box = labelBox(entry.point, w, h, f, placement, overview);
        var labelOverlap = 0;
        var pinOverlap = 0;
        var hit = placed.some(function (other) {
          if (!boxesHit(box, other, 4 * f)) return false;
          labelOverlap += overlapArea(box, other) + 1;
          return true;
        });
        pinBoxes.forEach(function (pin) {
          if (boxesHit(box, pin, 2 * f)) {
            hit = true;
            pinOverlap += overlapArea(box, pin) + 1;
          }
        });
        var score = candidateIndex * 2 + placement.distance * 0.08 + Math.abs(placement.offset) * 0.04;
        if (!hit && score < bestScore) {
          best = box;
          bestScore = score;
        }
        var collisionScore = (labelOverlap + pinOverlap) * 20 + score;
        if (collisionScore < fallbackScore) {
          fallback = box;
          fallbackScore = collisionScore;
        }
      });

      if (best) {
        entry.label = best;
        entry.labelOpacity = 1;
        placed.push(best);
        visibleCount += 1;
      } else if (overview) {
        entry.hidden = true;
      } else {
        entry.label = fallback;
        entry.labelOpacity = fallbackScore > 30 ? 0.42 : 0.68;
        placed.push(fallback);
        visibleCount += 1;
      }
    });
    return entries;
  }

  function pinShapeSvg(entry, fs) {
    var f = fs || 1;
    var point = entry.point;
    return (
      '<g class="tm-pin" data-day="' + entry.day.no + '" data-idx="' + entry.index +
      '" tabindex="0" role="button" aria-label="' + esc(point.name) + '">' +
      '<circle class="tm-pin__circle" cx="' + point.x.toFixed(1) + '" cy="' + point.y.toFixed(1) +
      '" r="' + (16 * f).toFixed(1) + '" fill="' + entry.day.color +
      '" stroke="#ffffff" stroke-width="' + (2 * f).toFixed(1) + '"/>' +
      '<text x="' + point.x.toFixed(1) + '" y="' + (point.y + 4.5 * f).toFixed(1) +
      '" text-anchor="middle" font-size="' + (13 * f).toFixed(1) +
      '" font-weight="700" fill="#ffffff" pointer-events="none">' + (entry.index + 1) + "</text></g>"
    );
  }

  function labelSvg(entry, fs, overview) {
    if (entry.hidden || !entry.label) return "";
    var f = fs || 1;
    var box = entry.label;
    var point = entry.point;
    var color = entry.day.color;
    var dx = box.cx - point.x;
    var dy = box.cy - point.y;
    var length = Math.sqrt(dx * dx + dy * dy) || 1;
    var leader = "";
    if (length > 30 * f) {
      leader =
        '<line x1="' + (point.x + (dx / length) * 18 * f).toFixed(1) +
        '" y1="' + (point.y + (dy / length) * 18 * f).toFixed(1) +
        '" x2="' + clamp(point.x, box.x, box.x + box.width).toFixed(1) +
        '" y2="' + clamp(point.y, box.y, box.y + box.height).toFixed(1) +
        '" stroke="' + color + '" stroke-width="' + (1.1 * f).toFixed(1) +
        '" stroke-dasharray="3 3" opacity="0.42"/>';
    }
    return (
      '<g class="tm-label' + (overview ? " tm-label--overview" : "") +
      '" opacity="' + (entry.labelOpacity == null ? 1 : entry.labelOpacity) + '" pointer-events="none">' +
      leader +
      '<rect x="' + box.x.toFixed(1) + '" y="' + box.y.toFixed(1) +
      '" width="' + box.width.toFixed(1) + '" height="' + box.height.toFixed(1) +
      '" rx="' + (box.height / 2).toFixed(1) + '" fill="#ffffff" fill-opacity="0.94" stroke="' +
      color + '" stroke-opacity="0.3"/>' +
      '<text x="' + box.textX.toFixed(1) + '" y="' + box.textY.toFixed(1) +
      '" text-anchor="middle" font-size="' + box.fontSize.toFixed(1) +
      '" fill="#334155">' + esc(box.label) + "</text></g>"
    );
  }

  /* ------------------------------------------------------------------------
     缩略图
     ------------------------------------------------------------------------ */

  function renderThumbnail(host, opts) {
    if (!host) return;
    var days = (opts && opts.days) || [];
    var all = [];
    days.forEach(function (day) {
      all = all.concat(day.points || []);
    });

    if (!all.length || !hasCoords(all)) {
      host.classList.add("is-empty");
      host.innerHTML = '<div class="tmmap-empty">暂无景点坐标，无法生成片区示意图</div>';
      return;
    }
    host.classList.remove("is-empty");

    // 窄屏缩略图：缩小画布坐标系、放大字号，保证 Day 标签在手机上仍可读
    var small = host.clientWidth > 0 && host.clientWidth < 480;
    var W = small ? 560 : W_THUMB;
    var H = small ? 347 : H_THUMB;
    var pad = small ? 44 : 74;
    var radius = small ? 34 : 58;
    var chipW = small ? 168 : 216;
    var chipH = small ? 52 : 64;
    var chipGap = chipH + 8;

    var uid = "tm" + (++uidSeq);
    var seed = hashStr(((opts && opts.seed) || "tripmuse") + "|thumb");
    var proj = makeProjector(all, W, H, pad);
    var out = [
      '<svg class="tmmap tmmap--thumb" viewBox="0 0 ' + W + " " + H +
        '" preserveAspectRatio="xMidYMid slice" aria-hidden="true">',
    ];

    out.push(
      '<g class="tm-layer tm-layer--base">',
      '<rect x="-600" y="-500" width="' + (W + 1200) + '" height="' + (H + 1000) + '" fill="#f4f6f8"/>',
      '<g class="tm-fallback">',
      baseLayer(W, H, seed, uid),
      "</g>",
      tileLayer(proj, W, H, host.clientWidth || (small ? 330 : 520), 1, 1.06),
      "</g>"
    );

    var placed = [];
    function placeChip(cx, cy) {
      var candidates = [cy, cy - chipGap, cy + chipGap, cy - chipGap * 2, cy + chipGap * 2];
      for (var i = 0; i < candidates.length; i += 1) {
        var y = clamp(candidates[i], chipH / 2 + 4, H - chipH / 2 - 4);
        var box = { x: cx - chipW / 2, y: y - chipH / 2, w: chipW, h: chipH };
        var hit = placed.some(function (b) {
          return !(box.x + box.w < b.x || b.x + b.w < box.x || box.y + box.h < b.y || b.y + b.h < box.y);
        });
        if (!hit) {
          placed.push(box);
          return y;
        }
      }
      var fallback = clamp(cy, chipH / 2 + 4, H - chipH / 2 - 4);
      placed.push({ x: cx - chipW / 2, y: fallback - chipH / 2, w: chipW, h: chipH });
      return fallback;
    }

    days.forEach(function (day, dayIndex) {
      var points = (day.points || []).map(function (p) {
        return proj.toXY(p.lng, p.lat);
      });
      if (!points.length) return;
      var color = day.color || dayColor(dayIndex);

      out.push(
        '<path d="' + regionPath(points, radius) + '" fill="' + color +
        '" fill-opacity="0.13" stroke="' + color +
        '" stroke-width="' + (small ? 2.6 : 3) + '" stroke-dasharray="9 7" stroke-linejoin="round"/>'
      );

      var sum = { x: 0, y: 0 };
      points.forEach(function (p) {
        sum.x += p.x;
        sum.y += p.y;
      });
      var cx = clamp(sum.x / points.length, chipW / 2 + 4, W - chipW / 2 - 4);
      var cy = placeChip(cx, clamp(sum.y / points.length, chipH / 2 + 4, H - chipH / 2 - 4));
      var names = (day.points || [])
        .slice(0, 2)
        .map(function (p) {
          return truncate(p.name, small ? 6 : 7);
        })
        .join(" · ");

      out.push(
        '<g class="tm-chip">' +
        '<rect x="' + (cx - chipW / 2) + '" y="' + (cy - chipH / 2) + '" width="' + chipW +
        '" height="' + chipH + '" rx="' + (small ? 15 : 18) +
        '" fill="#ffffff" fill-opacity="0.94" stroke="' + color + '" stroke-width="1.6"/>' +
        '<text x="' + cx + '" y="' + (cy - (small ? 4 : 5)) + '" text-anchor="middle" font-size="' +
        (small ? 19 : 21) + '" font-weight="700" fill="' + color + '">Day ' + (day.no || dayIndex + 1) + "</text>" +
        '<text x="' + cx + '" y="' + (cy + (small ? 16 : 19)) + '" text-anchor="middle" font-size="' +
        (small ? 12.5 : 14.5) + '" fill="#475569">' +
        esc(truncate(names, 16)) + "</text></g>"
      );
    });

    out.push("</svg>");
    host.innerHTML = out.join("");
  }

  /* ------------------------------------------------------------------------
     详情图
     ------------------------------------------------------------------------ */

  function detailSvg(days, tab, w, h, pad, fs, cssW, stageScale) {
    var f = fs || 1;
    var overview = tab === 0;
    var visible = overview
      ? days
      : days.filter(function (d) {
          return d.no === tab;
        });

    var points = [];
    visible.forEach(function (day) {
      points = points.concat(day.points || []);
    });
    if (!points.length || !hasCoords(points)) {
      return { html: "", empty: true };
    }

    var uid = "tm" + (++uidSeq);
    var seed = hashStr(
      points
        .map(function (p) {
          return p.name + p.lng + p.lat;
        })
        .join("|") + "|detail"
    );
    var proj = makeProjector(points, w, h, pad || 86);
    var out = [
      '<svg class="tmmap' + (overview ? " tmmap--overview" : " tmmap--single") +
        '" data-view="' + (overview ? "overview" : "single") + '" viewBox="0 0 ' + w + " " + h +
        '" preserveAspectRatio="xMidYMid meet" role="application" aria-label="行程地图，可缩放与拖拽">',
      '<g class="tm-stage">',
      '<g class="tm-layer tm-layer--base">',
      '<rect x="-600" y="-500" width="' + (w + 1200) + '" height="' + (h + 1000) + '" fill="#f4f6f8"/>',
      '<g class="tm-fallback">',
      baseLayer(w, h, seed, uid),
      "</g>",
      tileLayer(proj, w, h, cssW || 800, stageScale || 1, 1.7),
      "</g>",
    ];

    // 图层 1：路线。每个日期独立分组；每段通勤优先用高德返回的真实道路折线，
    // 没有路径（未配置 Key / 查询失败）时回退为端点直线，保证绝不报错。
    out.push('<g class="tm-layer tm-layer--routes">');
    visible.forEach(function (day, dayIndex) {
      var color = day.color || dayColor(dayIndex);
      var xy = (day.points || []).map(function (p) {
        return proj.toXY(p.lng, p.lat);
      });
      day._xy = xy;
      if (xy.length > 1) {
        out.push('<g class="tm-day-layer" data-day-group="' + day.no + '" data-layer="route">');
        var legs = day.legs || [];
        for (var li = 0; li < xy.length - 1; li += 1) {
          var legPath = legs[li] && legs[li].path;
          var segPts = (legPath && legPath.length)
            ? legPath.map(function (p) { return proj.toXY(p.lng, p.lat); })
            : [xy[li], xy[li + 1]];
          var routePoints = segPts
            .map(function (p) { return p.x.toFixed(1) + "," + p.y.toFixed(1); })
            .join(" ");
          out.push(
            '<polyline class="tm-route tm-route--shadow" points="' + routePoints +
            '" fill="none" stroke="#0f172a" stroke-opacity="0.12" stroke-width="' + (10 * f).toFixed(1) +
            '" stroke-linecap="round" stroke-linejoin="round" transform="translate(0 ' + (1.5 * f).toFixed(1) + ')"/>',
            '<polyline class="tm-route" points="' + routePoints +
            '" fill="none" stroke="' + color + '" stroke-width="' + (5.8 * f).toFixed(1) +
            '" stroke-linecap="round" stroke-linejoin="round"' +
            (overview ? "" : ' stroke-dasharray="10 8"') + "/>"
          );
        }
        out.push("</g>");
      }
    });
    out.push("</g>");

    var entries = [];
    visible.forEach(function (day, dayIndex) {
      var color = day.color || dayColor(dayIndex);
      (day._xy || []).forEach(function (point, index) {
        entries.push({
          day: { no: day.no, color: color },
          point: {
            x: point.x,
            y: point.y,
            name: (day.points[index] && day.points[index].name) || "景点",
          },
          index: index,
        });
      });
    });

    // 图层 2：序号点位。白色描边保证复杂路网中的辨识度。
    out.push('<g class="tm-layer tm-layer--pins">');
    visible.forEach(function (day) {
      out.push('<g class="tm-day-layer" data-day-group="' + day.no + '" data-layer="pins">');
      entries.forEach(function (entry) {
        if (entry.day.no === day.no) out.push(pinShapeSvg(entry, f));
      });
      out.push("</g>");
    });
    out.push("</g>");

    // 图层 3：文字标签。总览不铺开通勤文字，单日保留全部通勤与景点标签。
    out.push('<g class="tm-layer tm-layer--labels">');
    if (!overview) {
      visible.forEach(function (day, dayIndex) {
        var xy = day._xy || [];
        var color = day.color || dayColor(dayIndex);
        var legs = day.legs || [];
        out.push('<g class="tm-day-layer" data-day-group="' + day.no + '" data-layer="commute">');
        for (var i = 0; i < xy.length - 1; i += 1) {
          var leg = legs[i];
          var text = leg ? leg.full : "";
          if (!text) continue;
          var dx = xy[i + 1].x - xy[i].x;
          var dy = xy[i + 1].y - xy[i].y;
          var len = Math.sqrt(dx * dx + dy * dy) || 1;
          var ox = -dy / len;
          var oy = dx / len;
          if (oy < 0.2) {
            ox = -ox;
            oy = -oy;
          }
          if (Math.abs(oy) < 0.2) {
            ox = 0;
            oy = 1;
          }
          var offset = 34 * f;
          var mx = clamp((xy[i].x + xy[i + 1].x) / 2 + ox * offset, 70 * f, w - 70 * f);
          var my = clamp((xy[i].y + xy[i + 1].y) / 2 + oy * offset, 28 * f, h - 28 * f);
          out.push(legBadge(mx, my, text, color, true, f));
        }
        out.push("</g>");
      });
    }

    placeLabels(entries, w, h, f, overview);
    visible.forEach(function (day) {
      out.push('<g class="tm-day-layer" data-day-group="' + day.no + '" data-layer="labels">');
      entries.forEach(function (entry) {
        if (entry.day.no === day.no) out.push(labelSvg(entry, f, overview));
      });
      out.push("</g>");
    });
    out.push("</g>");

    out.push("</g>");
    out.push(attribution(w, h));
    out.push("</svg>");
    return { html: out.join(""), empty: false, proj: proj };
  }

  function createDetail(host, opts) {
    if (!host) return null;
    var config = opts || {};
    var days = config.days || [];
    var tab = Number(config.tab) || 0;
    var routeOnly = false;

    // 画布比例跟随容器，保证真实底图与点位都不留空白边
    // 窄屏（手机）同时放大字号，保证点位名称可读
    var hostRect = host.getBoundingClientRect();
    var compact = hostRect.width > 0 && hostRect.width < 640;
    var W = compact ? 720 : W_DETAIL;
    var ratio = (hostRect.height || 560) / Math.max(1, hostRect.width || W);
    var H = Math.round(W * clamp(ratio, 0.45, 1.9));
    var pad = compact ? 64 : 86;
    var fs = compact ? 1.28 : 1;
    var cssW = hostRect.width || (compact ? 360 : 900);

    var scale = 1;
    var tx = 0;
    var ty = 0;
    var svgEl = null;
    var stageEl = null;
    var holder = null;
    var wrap = null;
    var hoverEl = null;
    var activeHover = null;

    var dragging = false;
    var moved = 0;
    var startX = 0;
    var startY = 0;
    var baseTx = 0;
    var baseTy = 0;

    host.innerHTML =
      '<div class="tmmap-wrap">' +
      '<div class="tmmap-holder"></div>' +
      '<div class="tmmap-hover" role="tooltip" hidden></div>' +
      '<div class="tmmap-zoom" role="group" aria-label="地图缩放">' +
      '<button type="button" data-zoom="in" title="放大" aria-label="放大">+</button>' +
      '<button type="button" data-zoom="out" title="缩小" aria-label="缩小">−</button>' +
      '<button type="button" data-zoom="reset" title="重置视角" aria-label="重置视角">⟲</button>' +
      "</div></div>";

    wrap = host.firstChild;
    holder = wrap.querySelector(".tmmap-holder");
    hoverEl = wrap.querySelector(".tmmap-hover");

    function apply() {
      hideHover();
      if (stageEl) {
        stageEl.setAttribute(
          "transform",
          "translate(" + tx.toFixed(2) + " " + ty.toFixed(2) + ") scale(" + scale.toFixed(3) + ")"
        );
      }
    }

    function clampView() {
      // 平移范围小于瓦片覆盖范围（1.7 倍），任何缩放级别都不会露出空白
      var limitX = W * 0.3;
      var limitY = H * 0.3;
      tx = clamp(tx, -limitX, limitX);
      ty = clamp(ty, -limitY, limitY);
    }

    function draw() {
      var result = detailSvg(days, tab, W, H, pad, fs, cssW, 1);
      if (result.empty) {
        holder.innerHTML = '<div class="tmmap-empty">当前行程缺少景点坐标，暂无法绘制地图</div>';
        svgEl = null;
        stageEl = null;
        return;
      }
      holder.innerHTML = result.html;
      svgEl = holder.querySelector("svg");
      stageEl = holder.querySelector(".tm-stage");
      apply();
    }

    function clientToSvg(clientX, clientY) {
      if (!svgEl) return { x: W / 2, y: H / 2 };
      var pt = svgEl.createSVGPoint();
      pt.x = clientX;
      pt.y = clientY;
      var ctm = svgEl.getScreenCTM();
      if (!ctm) return { x: W / 2, y: H / 2 };
      return pt.matrixTransform(ctm.inverse());
    }

    function projectPoint(dayNo, index) {
      var day = findDay(dayNo);
      if (!day || !day._xy || !day._xy[index] || !svgEl) return null;
      var point = day._xy[index];
      var pt = svgEl.createSVGPoint();
      pt.x = point.x;
      pt.y = point.y;
      var ctm = stageEl ? stageEl.getScreenCTM() : svgEl.getScreenCTM();
      return ctm ? pt.matrixTransform(ctm) : null;
    }

    function hideHover() {
      activeHover = null;
      if (hoverEl) hoverEl.hidden = true;
    }

    function positionHover(dayNo, index) {
      if (!hoverEl || !wrap) return;
      var anchor = projectPoint(dayNo, index);
      if (!anchor) return;
      var rect = wrap.getBoundingClientRect();
      var width = compact ? 214 : 244;
      hoverEl.style.width = width + "px";
      var height = Math.min(190, hoverEl.offsetHeight || 120);
      var ax = anchor.x - rect.left;
      var ay = anchor.y - rect.top;
      var gap = 16;
      var candidates = [
        { left: ax + gap, top: ay - height / 2 },
        { left: ax - width - gap, top: ay - height / 2 },
        { left: ax - width / 2, top: ay - height - gap },
        { left: ax - width / 2, top: ay + gap },
        { left: ax + gap, top: ay - height - gap },
        { left: ax - width - gap, top: ay - height - gap },
        { left: ax + gap, top: ay + gap },
        { left: ax - width - gap, top: ay + gap },
      ];
      var obstacles = [];
      days.forEach(function (day) {
        if (tab > 0 && Number(day.no) !== tab) return;
        (day._xy || []).forEach(function (point, pointIndex) {
          if (Number(day.no) === Number(dayNo) && pointIndex === index) return;
          var screen = projectPoint(day.no, pointIndex);
          if (screen) obstacles.push({ x: screen.x - rect.left, y: screen.y - rect.top });
        });
      });

      var best = null;
      var bestScore = Infinity;
      candidates.forEach(function (candidate, candidateIndex) {
        var left = clamp(candidate.left, 8, Math.max(8, rect.width - width - 8));
        var top = clamp(candidate.top, 8, Math.max(8, rect.height - height - 8));
        var score = candidateIndex;
        obstacles.forEach(function (point) {
          var nearestX = clamp(point.x, left, left + width);
          var nearestY = clamp(point.y, top, top + height);
          var dx = point.x - nearestX;
          var dy = point.y - nearestY;
          var distance = Math.sqrt(dx * dx + dy * dy);
          if (distance < 20) score += 1000 + (20 - distance) * 30;
        });
        if (score < bestScore) {
          bestScore = score;
          best = { left: left, top: top };
        }
      });
      if (best) {
        hoverEl.style.left = best.left.toFixed(1) + "px";
        hoverEl.style.top = best.top.toFixed(1) + "px";
      }
      hoverEl.style.visibility = "visible";
    }

    function showHover(pin) {
      if (!hoverEl || dragging) return;
      var dayNo = Number(pin.dataset.day);
      var index = Number(pin.dataset.idx);
      if (activeHover && activeHover.dayNo === dayNo && activeHover.index === index) return;
      var day = findDay(dayNo);
      var spot = day && day.points[index];
      if (!spot) return;
      var legs = day.legs || [];
      var incoming = legs[index - 1];
      var outgoing = legs[index];
      var commute = "";
      if (incoming && incoming.full) {
        commute += '<div class="tmmap-hover__leg"><span>到达本站</span><b>' + esc(incoming.full) + "</b></div>";
      }
      if (outgoing && outgoing.full) {
        commute += '<div class="tmmap-hover__leg"><span>前往下一站</span><b>' + esc(outgoing.full) + "</b></div>";
      }
      if (!commute) commute = '<p class="tmmap-hover__empty">暂无相邻点通勤信息</p>';
      hoverEl.innerHTML =
        '<div class="tmmap-hover__day" style="color:' + (day.color || dayColor(dayNo - 1)) + '">Day ' +
        dayNo + " · 第 " + (index + 1) + " 站</div>" +
        "<h3>" + esc(spot.name) + "</h3>" + commute;
      activeHover = { dayNo: dayNo, index: index };
      hoverEl.hidden = false;
      hoverEl.style.visibility = "hidden";
      positionHover(dayNo, index);
    }

    function zoomAt(factor, clientX, clientY) {
      if (!svgEl) return;
      var next = clamp(scale * factor, 1, 2.8);
      factor = next / scale;
      if (Math.abs(factor - 1) < 0.0001) return;
      var p = clientToSvg(clientX, clientY);
      tx = p.x - (p.x - tx) * factor;
      ty = p.y - (p.y - ty) * factor;
      scale = next;
      clampView();
      apply();
    }

    function resetView() {
      scale = 1;
      tx = 0;
      ty = 0;
      apply();
    }

    function findDay(dayNo) {
      for (var i = 0; i < days.length; i += 1) {
        if (Number(days[i].no) === Number(dayNo)) return days[i];
      }
      return null;
    }

    function focus(dayNo, index) {
      var day = findDay(dayNo);
      if (!day || !day._xy || !day._xy[index] || !svgEl) return;
      var point = day._xy[index];
      scale = Math.max(scale, 2.1);
      tx = W / 2 - point.x * scale;
      ty = H / 2 - point.y * scale;
      clampView();
      apply();
      if (typeof config.onSpot === "function") {
        var pt = svgEl.createSVGPoint();
        pt.x = point.x;
        pt.y = point.y;
        var ctm = stageEl ? stageEl.getScreenCTM() : svgEl.getScreenCTM();
        var screen = ctm ? pt.matrixTransform(ctm) : { x: 0, y: 0 };
        config.onSpot(day.points[index], day.no, screen.x, screen.y);
      }
    }

    function setRouteOnly(value) {
      routeOnly = !!value;
      wrap.classList.toggle("is-route-only", routeOnly);
    }

    function setTab(nextTab) {
      tab = Number(nextTab) || 0;
      resetView();
      draw();
    }

    // 事件：缩放按钮
    wrap.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-zoom]");
      if (btn) {
        var rect = holder.getBoundingClientRect();
        var cx = rect.left + rect.width / 2;
        var cy = rect.top + rect.height / 2;
        if (btn.dataset.zoom === "in") zoomAt(1.28, cx, cy);
        else if (btn.dataset.zoom === "out") zoomAt(1 / 1.28, cx, cy);
        else resetView();
        return;
      }
      var pin = event.target.closest(".tm-pin");
      if (pin) {
        if (moved > 8) return;
        hideHover();
        var dayNo = Number(pin.dataset.day);
        var idx = Number(pin.dataset.idx);
        var day = findDay(dayNo);
        if (day && day.points[idx] && typeof config.onSpot === "function") {
          config.onSpot(day.points[idx], dayNo, event.clientX, event.clientY);
        }
        return;
      }
      hideHover();
      if (moved <= 8 && typeof config.onBlank === "function") config.onBlank();
    });

    // 事件：点位 hover 气泡（触屏仍使用原点击详情，不改变原交互）
    holder.addEventListener("pointerover", function (event) {
      if (event.pointerType === "touch") return;
      var pin = event.target.closest(".tm-pin");
      if (!pin) return;
      if (event.relatedTarget && pin.contains(event.relatedTarget)) return;
      showHover(pin);
    });
    holder.addEventListener("pointerout", function (event) {
      var pin = event.target.closest(".tm-pin");
      if (!pin) return;
      if (event.relatedTarget && pin.contains(event.relatedTarget)) return;
      hideHover();
    });
    holder.addEventListener("focusin", function (event) {
      var pin = event.target.closest(".tm-pin");
      if (pin) showHover(pin);
    });
    holder.addEventListener("focusout", function (event) {
      if (event.target.closest(".tm-pin")) hideHover();
    });

    // 事件：拖拽平移
    holder.addEventListener("pointerdown", function (event) {
      if (event.button !== 0) return;
      if (event.target.closest(".tm-pin")) return;
      hideHover();
      dragging = true;
      moved = 0;
      startX = event.clientX;
      startY = event.clientY;
      baseTx = tx;
      baseTy = ty;
      wrap.classList.add("is-panning");
      if (holder.setPointerCapture) {
        try {
          holder.setPointerCapture(event.pointerId);
        } catch (err) {
          /* ignore */
        }
      }
    });

    holder.addEventListener("pointermove", function (event) {
      if (!dragging) return;
      var dx = event.clientX - startX;
      var dy = event.clientY - startY;
      moved = Math.max(moved, Math.abs(dx) + Math.abs(dy));
      var ctm = svgEl && svgEl.getScreenCTM();
      var ratio = ctm && ctm.a ? ctm.a : 1;
      tx = baseTx + dx / ratio;
      ty = baseTy + dy / ratio;
      clampView();
      apply();
    });

    function endDrag() {
      if (!dragging) return;
      dragging = false;
      wrap.classList.remove("is-panning");
    }

    holder.addEventListener("pointerup", endDrag);
    holder.addEventListener("pointercancel", endDrag);
    holder.addEventListener("pointerleave", function () {
      hideHover();
      if (dragging) endDrag();
    });

    // 事件：滚轮缩放
    holder.addEventListener(
      "wheel",
      function (event) {
        if (!svgEl) return;
        event.preventDefault();
        var factor = Math.exp(-event.deltaY * 0.0015);
        zoomAt(factor, event.clientX, event.clientY);
      },
      { passive: false }
    );

    draw();
    setRouteOnly(!!config.routeOnly);

    return {
      setTab: setTab,
      setRouteOnly: setRouteOnly,
      focus: focus,
      reset: resetView,
      destroy: function () {
        host.innerHTML = "";
        svgEl = null;
        stageEl = null;
      },
    };
  }

  global.TMMap = {
    DAY_COLORS: DAY_COLORS,
    dayColor: dayColor,
    haversineKm: haversineKm,
    renderThumbnail: renderThumbnail,
    createDetail: createDetail,
  };
})(window);
