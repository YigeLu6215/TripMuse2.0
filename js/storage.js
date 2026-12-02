/* ==========================================================================
   storage.js · LocalStorage 读写封装
   存储 Key 严格遵循项目说明书：
   tripmuse_history / tripmuse_api_key / tripmuse_last_form
   （扩展：tripmuse_llm_config，用于保存 OpenAI 兼容接口的 Base URL 与模型名）
   ========================================================================== */
(function (global) {
  "use strict";

  var KEYS = {
    HISTORY: "tripmuse_history",
    API_KEY: "tripmuse_api_key",
    LAST_FORM: "tripmuse_last_form",
    LLM_CONFIG: "tripmuse_llm_config",
    AMAP_KEY: "tripmuse_amap_key",
    AMAP_SECURITY: "tripmuse_amap_security",
    GEO_CACHE: "tripmuse_geo_cache",
    POI_CACHE: "tripmuse_poi_cache",
    ROUTE_PREFS: "tripmuse_route_prefs",
    AUTH_CONFIG: "tripmuse_auth_config",
    AUTH_SESSION: "tripmuse_auth_session",
    ACCOUNTS: "tripmuse_accounts",
  };

  var MAX_HISTORY = 20;

  var DEFAULT_CONFIG = {
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  };

  function readJSON(key, fallback) {
    try {
      var raw = global.localStorage.getItem(key);
      if (!raw) return fallback;
      var value = JSON.parse(raw);
      return value == null ? fallback : value;
    } catch (err) {
      return fallback;
    }
  }

  function writeJSON(key, value) {
    try {
      global.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (err) {
      // 隐私模式或配额写满时不崩溃，交由调用方提示
      return false;
    }
  }

  function pad(n) {
    return n < 10 ? "0" + n : String(n);
  }

  /** 生成与说明书示例一致的 createTime：2026-11-02 14:30 */
  function formatTime(date) {
    var d = date || new Date();
    return (
      d.getFullYear() +
      "-" +
      pad(d.getMonth() + 1) +
      "-" +
      pad(d.getDate()) +
      " " +
      pad(d.getHours()) +
      ":" +
      pad(d.getMinutes())
    );
  }

  function createId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  var TMStorage = {
    KEYS: KEYS,
    MAX_HISTORY: MAX_HISTORY,
    DEFAULT_CONFIG: DEFAULT_CONFIG,
    formatTime: formatTime,
    createId: createId,

    getHistory: function () {
      var list = readJSON(KEYS.HISTORY, []);
      if (!Array.isArray(list)) return [];
      return list.filter(function (item) {
        return item && typeof item === "object" && item.id && item.planA && item.planB;
      });
    },

    getTrip: function (id) {
      return (
        TMStorage.getHistory().filter(function (item) {
          return item.id === id;
        })[0] || null
      );
    },

    /** 新行程插入最前，最多保留 20 条 */
    saveTrip: function (trip) {
      var list = TMStorage.getHistory();
      list = list.filter(function (item) {
        return item.id !== trip.id;
      });
      list.unshift(trip);
      list = list.slice(0, MAX_HISTORY);
      return writeJSON(KEYS.HISTORY, list) ? list : null;
    },

    updateTrip: function (id, patch) {
      var list = TMStorage.getHistory();
      var hit = false;
      list = list.map(function (item) {
        if (item.id !== id) return item;
        hit = true;
        return Object.assign({}, item, patch);
      });
      if (!hit) return null;
      writeJSON(KEYS.HISTORY, list);
      return list.filter(function (item) {
        return item.id === id;
      })[0];
    },

    /** 重命名历史行程；传空字符串则恢复默认「城市 + 天数」标题 */
    renameTrip: function (id, name) {
      var list = TMStorage.getHistory();
      var hit = false;
      var customName = String(name == null ? "" : name).trim();
      list = list.map(function (item) {
        if (item.id !== id) return item;
        hit = true;
        var next = Object.assign({}, item);
        if (customName) next.customName = customName;
        else delete next.customName;
        return next;
      });
      if (!hit) return null;
      writeJSON(KEYS.HISTORY, list);
      return list.filter(function (item) {
        return item.id === id;
      })[0];
    },

    /** 完整复制一条历史行程（含 planA / planB），作为新记录插入最前面 */
    duplicateTrip: function (id) {
      var source = TMStorage.getTrip(id);
      if (!source) return null;
      var copy = JSON.parse(JSON.stringify(source));
      copy.id = createId();
      copy.createTime = formatTime(new Date());
      if (copy.customName) copy.customName = copy.customName + "（副本）";
      return TMStorage.saveTrip(copy) ? copy : null;
    },

    deleteTrip: function (id) {
      var list = TMStorage.getHistory().filter(function (item) {
        return item.id !== id;
      });
      writeJSON(KEYS.HISTORY, list);
      return list;
    },

    getLastForm: function () {
      var form = readJSON(KEYS.LAST_FORM, null);
      return form && typeof form === "object" ? form : null;
    },

    saveLastForm: function (form) {
      writeJSON(KEYS.LAST_FORM, form);
    },

    getApiKey: function () {
      var key = global.localStorage.getItem(KEYS.API_KEY) || "";
      return key.trim();
    },

    setApiKey: function (key) {
      if (key) {
        try {
          global.localStorage.setItem(KEYS.API_KEY, key);
        } catch (err) {
          return false;
        }
      } else {
        global.localStorage.removeItem(KEYS.API_KEY);
      }
      return true;
    },

    getLlmConfig: function () {
      var config = readJSON(KEYS.LLM_CONFIG, {});
      return {
        baseUrl: (config.baseUrl || DEFAULT_CONFIG.baseUrl).replace(/\/+$/, ""),
        model: config.model || DEFAULT_CONFIG.model,
      };
    },

    setLlmConfig: function (config) {
      writeJSON(KEYS.LLM_CONFIG, {
        baseUrl: (config.baseUrl || "").replace(/\/+$/, ""),
        model: config.model || "",
      });
    },

    /* ---------- 高德地图配置 ---------- */

    getAmapKey: function () {
      return (global.localStorage.getItem(KEYS.AMAP_KEY) || "").trim();
    },

    getAmapSecurity: function () {
      return (global.localStorage.getItem(KEYS.AMAP_SECURITY) || "").trim();
    },

    setAmapConfig: function (key, securityCode) {
      try {
        if (key) global.localStorage.setItem(KEYS.AMAP_KEY, key);
        else global.localStorage.removeItem(KEYS.AMAP_KEY);
        if (securityCode) global.localStorage.setItem(KEYS.AMAP_SECURITY, securityCode);
        else global.localStorage.removeItem(KEYS.AMAP_SECURITY);
        return true;
      } catch (err) {
        return false;
      }
    },

    /* ---------- 地理编码缓存：{ "城市|景点名": {lng, lat, t} } ---------- */

    getGeoCache: function () {
      var cache = readJSON(KEYS.GEO_CACHE, {});
      return cache && typeof cache === "object" ? cache : {};
    },

    setGeoCache: function (cache) {
      // 防止无限膨胀：超过 600 条时按时间淘汰最旧的 200 条
      var keys = Object.keys(cache);
      if (keys.length > 600) {
        var sorted = keys
          .map(function (k) {
            return { k: k, t: (cache[k] && cache[k].t) || 0 };
          })
          .sort(function (a, b) {
            return a.t - b.t;
          });
        for (var i = 0; i < 200 && i < sorted.length; i += 1) {
          delete cache[sorted[i].k];
        }
      }
      writeJSON(KEYS.GEO_CACHE, cache);
    },

    /* ---------- POI 详情缓存：{ "城市|景点名": {…detail, t} } ---------- */

    getPoiCache: function () {
      var cache = readJSON(KEYS.POI_CACHE, {});
      return cache && typeof cache === "object" ? cache : {};
    },

    setPoiCache: function (cache) {
      var keys = Object.keys(cache);
      if (keys.length > 400) {
        var sorted = keys
          .map(function (k) {
            return { k: k, t: (cache[k] && cache[k].t) || 0 };
          })
          .sort(function (a, b) {
            return a.t - b.t;
          });
        for (var i = 0; i < 150 && i < sorted.length; i += 1) {
          delete cache[sorted[i].k];
        }
      }
      writeJSON(KEYS.POI_CACHE, cache);
    },

    /* ---------- 交通偏好：mode ∈ fast|cheap|walk_first|bike_first|transit_first|taxi_first；全局默认出发小时 ---------- */

    getRoutePrefs: function () {
      var VALID_MODES = ["fast", "cheap", "walk_first", "bike_first", "transit_first", "taxi_first"];
      var prefs = readJSON(KEYS.ROUTE_PREFS, {});
      var mode = VALID_MODES.indexOf(prefs.mode) > -1 ? prefs.mode : "fast";
      var startHour = isFinite(Number(prefs.startHour)) ? Number(prefs.startHour) : 9;
      return { mode: mode, startHour: Math.min(23, Math.max(0, startHour)) };
    },

    setRoutePrefs: function (prefs) {
      var VALID_MODES = ["fast", "cheap", "walk_first", "bike_first", "transit_first", "taxi_first"];
      var mode = VALID_MODES.indexOf(prefs.mode) > -1 ? prefs.mode : "fast";
      return writeJSON(KEYS.ROUTE_PREFS, {
        mode: mode,
        startHour: Math.min(23, Math.max(0, Number(prefs.startHour) || 9)),
      });
    },

    /* ---------- 账号：Supabase Project URL / anon key + 登录会话 ---------- */

    getAuthConfig: function () {
      var cfg = readJSON(KEYS.AUTH_CONFIG, {});
      return {
        url: typeof cfg.url === "string" ? cfg.url : "",
        key: typeof cfg.key === "string" ? cfg.key : "",
      };
    },

    setAuthConfig: function (config) {
      return writeJSON(KEYS.AUTH_CONFIG, {
        url: (config.url || "").trim().replace(/\/+$/, ""),
        key: (config.key || "").trim(),
      });
    },

    getAuthSession: function () {
      var session = readJSON(KEYS.AUTH_SESSION, null);
      if (!session || !session.accessToken) return null;
      return session;
    },

    setAuthSession: function (session) {
      return writeJSON(KEYS.AUTH_SESSION, session);
    },

    clearAuthSession: function () {
      try {
        global.localStorage.removeItem(KEYS.AUTH_SESSION);
      } catch (err) {
        /* 忽略隐私模式限制 */
      }
    },

    /** 本机账号表：以 +86 手机号为 key，保存密码摘要与创建时间 */
    getAccounts: function () {
      var map = readJSON(KEYS.ACCOUNTS, {});
      return map && typeof map === "object" && !Array.isArray(map) ? map : {};
    },

    setAccounts: function (accounts) {
      return writeJSON(KEYS.ACCOUNTS, accounts || {});
    },
  };

  global.TMStorage = TMStorage;
})(window);
