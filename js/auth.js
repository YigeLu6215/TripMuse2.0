/* ==========================================================================
   auth.js · 手机号账号（Supabase Auth 短信验证码 OTP）
   - 纯前端调用 Supabase Auth REST 接口，不引入 SDK
   - Project URL / anon key 由用户在页面内填写，保存在本机
   - 未配置、未联网或服务端未开通 Phone 登录时，返回可读错误，行程功能不受影响
   ========================================================================== */
(function (global) {
  "use strict";

  var listeners = [];

  function emit() {
    listeners.forEach(function (fn) {
      try {
        fn(getSession());
      } catch (err) {
        /* 单个订阅者异常不影响其他订阅者 */
      }
    });
  }

  function config() {
    return global.TMStorage.getAuthConfig();
  }

  function isConfigured() {
    var cfg = config();
    return /^https:\/\/.+/.test(cfg.url) && cfg.key.length > 0;
  }

  function normalizePhone(input) {
    var digits = String(input || "").replace(/\D/g, "");
    if (digits.length === 11 && digits.charAt(0) === "1") return "+86" + digits;
    if (digits.length === 13 && digits.slice(0, 2) === "86") return "+" + digits;
    return "";
  }

  function maskPhone(phone) {
    var digits = String(phone || "").replace(/^\+86/, "");
    if (digits.length !== 11) return phone || "";
    return digits.slice(0, 3) + "****" + digits.slice(7);
  }

  /* ------------------------------------------------------------------------
     本机账号：手机号 + 密码（与验证码登录共用同一个手机号身份）
     ------------------------------------------------------------------------ */

  function bytesToHex(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length; i += 1) {
      out += ("0" + bytes[i].toString(16)).slice(-2);
    }
    return out;
  }

  /** 非安全上下文（如 file://）无法使用 SubtleCrypto 时的兜底摘要 */
  function fallbackHash(text) {
    var h1 = 0x811c9dc5;
    var h2 = 0x1000193;
    var str = String(text);
    for (var i = 0; i < str.length; i += 1) {
      var code = str.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 16777619);
      h2 = Math.imul(h2 ^ code, 2246822519);
    }
    return (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16);
  }

  function hashPassword(password, salt, phone) {
    var text = salt + "|" + phone + "|" + password;
    if (global.crypto && global.crypto.subtle && global.TextEncoder) {
      try {
        return global.crypto.subtle
          .digest("SHA-256", new global.TextEncoder().encode(text))
          .then(function (buffer) {
            return bytesToHex(new Uint8Array(buffer));
          })
          .catch(function () {
            return fallbackHash(text);
          });
      } catch (err) {
        /* 回退到普通摘要 */
      }
    }
    return Promise.resolve(fallbackHash(text));
  }

  function randomSalt() {
    if (global.crypto && global.crypto.getRandomValues) {
      try {
        var bytes = new Uint8Array(16);
        global.crypto.getRandomValues(bytes);
        return bytesToHex(bytes);
      } catch (err) {
        /* 回退 */
      }
    }
    return String(Date.now()) + Math.random().toString(36).slice(2, 12);
  }

  function saveLocalSession(phone) {
    var session = {
      accessToken: "local_" + randomSalt(),
      refreshToken: "",
      expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
      phone: phone,
      userId: "local:" + phone,
      provider: "local",
    };
    global.TMStorage.setAuthSession(session);
    emit();
    return session;
  }

  /** 验证码登录成功后也建立手机号账号记录，保证两种方式指向同一个手机号身份 */
  function ensurePhoneAccount(phone) {
    var accounts = global.TMStorage.getAccounts();
    if (!accounts[phone]) {
      accounts[phone] = { phone: phone, createdAt: Date.now(), source: "otp" };
      global.TMStorage.setAccounts(accounts);
    }
    return accounts[phone];
  }

  function hasAccount(input) {
    var phone = normalizePhone(input);
    if (!phone) return false;
    return !!global.TMStorage.getAccounts()[phone];
  }

  function hasPassword(input) {
    var phone = normalizePhone(input);
    if (!phone) return false;
    var account = global.TMStorage.getAccounts()[phone];
    return !!(account && account.passwordHash);
  }

  /** 手机号 + 密码登录；首次登录自动创建账号并绑定密码 */
  function loginWithPassword(input, password) {
    var phone = normalizePhone(input);
    if (!phone) return Promise.reject(new Error("请输入 11 位中国大陆手机号"));
    var pwd = String(password || "");
    if (pwd.length < 6) return Promise.reject(new Error("密码至少 6 位"));

    var accounts = global.TMStorage.getAccounts();
    var account = accounts[phone];

    if (!account || !account.passwordHash) {
      var salt = randomSalt();
      return hashPassword(pwd, salt, phone).then(function (hash) {
        var record = account || { phone: phone, createdAt: Date.now(), source: "password" };
        record.salt = salt;
        record.passwordHash = hash;
        record.updatedAt = Date.now();
        accounts[phone] = record;
        if (!global.TMStorage.setAccounts(accounts)) {
          throw new Error("浏览器无法保存账号，请检查隐私设置后重试");
        }
        return saveLocalSession(phone);
      });
    }

    return hashPassword(pwd, account.salt, phone).then(function (hash) {
      if (hash !== account.passwordHash) {
        throw new Error("密码不正确，请重新输入");
      }
      return saveLocalSession(phone);
    });
  }

  function persistPassword(accounts, phone, account, newPassword) {
    var salt = randomSalt();
    return hashPassword(newPassword, salt, phone).then(function (hash) {
      account.salt = salt;
      account.passwordHash = hash;
      account.updatedAt = Date.now();
      accounts[phone] = account;
      if (!global.TMStorage.setAccounts(accounts)) {
        throw new Error("浏览器无法保存账号，请检查隐私设置后重试");
      }
      return true;
    });
  }

  /** 修改 / 首次设置登录密码 */
  function changePassword(input, oldPassword, newPassword) {
    var phone = normalizePhone(input);
    if (!phone) return Promise.reject(new Error("请输入 11 位中国大陆手机号"));
    var next = String(newPassword || "");
    if (next.length < 6) return Promise.reject(new Error("新密码至少 6 位"));

    var accounts = global.TMStorage.getAccounts();
    var account = accounts[phone];
    if (!account) {
      return Promise.reject(new Error("该手机号还没有账号，请先用密码登录或注册"));
    }
    if (!account.passwordHash) {
      return persistPassword(accounts, phone, account, next);
    }

    var current = String(oldPassword || "");
    if (!current) return Promise.reject(new Error("请输入当前密码"));
    return hashPassword(current, account.salt, phone).then(function (hash) {
      if (hash !== account.passwordHash) {
        throw new Error("当前密码不正确");
      }
      return persistPassword(accounts, phone, account, next);
    });
  }

  function api(path, options) {
    var cfg = config();
    if (!isConfigured()) {
      return Promise.reject(new Error("未配置账号服务（Supabase Project URL 与 anon key）"));
    }
    var opts = options || {};
    var headers = { apikey: cfg.key, "Content-Type": "application/json" };
    if (opts.token) headers.Authorization = "Bearer " + opts.token;

    return fetch(cfg.url + path, {
      method: opts.method || "POST",
      headers: headers,
      body: opts.body === undefined ? "{}" : JSON.stringify(opts.body),
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch (err) {
          data = null;
        }
        if (!res.ok) {
          var message =
            (data &&
              (data.msg ||
                data.message ||
                data.error_description ||
                (data.error && (data.error.message || data.error)))) ||
            "请求失败（HTTP " + res.status + "）";
          var error = new Error(message);
          error.status = res.status;
          throw error;
        }
        return data;
      });
    });
  }

  function saveSession(data, phone) {
    var expiresIn = Number(data && data.expires_in) || 3600;
    var session = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || "",
      expiresAt: Date.now() + expiresIn * 1000,
      phone: phone || (data.user && data.user.phone) || "",
      userId: (data.user && data.user.id) || "",
    };
    global.TMStorage.setAuthSession(session);
    emit();
    return session;
  }

  function getSession() {
    var session = global.TMStorage.getAuthSession();
    if (!session) return null;
    if (session.provider === "local" && session.expiresAt && Date.now() > session.expiresAt) {
      global.TMStorage.clearAuthSession();
      return null;
    }
    if (session.expiresAt && Date.now() > session.expiresAt) {
      // 已过期：先返回本地会话，由 ensureSession 负责静默刷新
      return session;
    }
    return session;
  }

  function ensureSession() {
    var session = global.TMStorage.getAuthSession();
    if (!session) return Promise.resolve(null);
    if (session.provider === "local") {
      if (session.expiresAt && Date.now() > session.expiresAt) {
        global.TMStorage.clearAuthSession();
        emit();
        return Promise.resolve(null);
      }
      return Promise.resolve(session);
    }
    if (session.expiresAt && Date.now() < session.expiresAt - 60000) {
      return Promise.resolve(session);
    }
    if (!session.refreshToken) {
      global.TMStorage.clearAuthSession();
      emit();
      return Promise.resolve(null);
    }
    return api("/auth/v1/token?grant_type=refresh_token", {
      body: { refresh_token: session.refreshToken },
    })
      .then(function (data) {
        return saveSession(data, session.phone);
      })
      .catch(function () {
        global.TMStorage.clearAuthSession();
        emit();
        return null;
      });
  }

  function sendOtp(phone) {
    var normalized = normalizePhone(phone);
    if (!normalized) return Promise.reject(new Error("请输入 11 位中国大陆手机号"));
    return api("/auth/v1/otp", {
      body: { phone: normalized, create_user: true },
    }).catch(function (err) {
      // 不同版本的 GoTrue 对参数命名不一致，兼容重试一次
      if (err && (err.status === 400 || err.status === 422)) {
        return api("/auth/v1/otp", {
          body: { phone: normalized, options: { shouldCreateUser: true } },
        });
      }
      throw err;
    });
  }

  function verifyOtp(phone, token) {
    var normalized = normalizePhone(phone);
    if (!normalized) return Promise.reject(new Error("请输入 11 位中国大陆手机号"));
    var code = String(token || "").replace(/\D/g, "");
    if (code.length !== 6) return Promise.reject(new Error("请输入 6 位验证码"));
    return api("/auth/v1/verify", {
      body: { phone: normalized, token: code, type: "sms" },
    }).then(function (data) {
      ensurePhoneAccount(normalized);
      return saveSession(data, normalized);
    });
  }

  function logout() {
    var session = global.TMStorage.getAuthSession();
    var done = function () {
      global.TMStorage.clearAuthSession();
      emit();
    };
    if (!session || session.provider === "local" || !isConfigured()) {
      done();
      return Promise.resolve();
    }
    return api("/auth/v1/logout", { token: session.accessToken })
      .catch(function () {
        /* 本地登出优先，远端失败忽略 */
      })
      .then(done);
  }

  function describeError(err) {
    if (!err) return "登录失败，请稍后重试";
    if (err instanceof TypeError) return "网络请求失败：请检查网络、Supabase URL 是否正确，或是否允许浏览器跨域访问";
    if (err.status === 401) return "验证码错误或已失效，请重新获取";
    if (err.status === 403 || err.status === 422) return "账号服务拒绝了请求，请确认已开启 Phone 登录并配置短信服务商";
    if (err.status === 429) return "发送过于频繁，请稍后再试";
    if (err.status >= 500) return "账号服务暂时不可用，请稍后重试";
    return err.message || "登录失败，请稍后重试";
  }

  global.TMAuth = {
    isConfigured: isConfigured,
    maskPhone: maskPhone,
    normalizePhone: normalizePhone,
    getSession: getSession,
    ensureSession: ensureSession,
    sendOtp: sendOtp,
    verifyOtp: verifyOtp,
    loginWithPassword: loginWithPassword,
    changePassword: changePassword,
    hasAccount: hasAccount,
    hasPassword: hasPassword,
    logout: logout,
    describeError: describeError,
    onChange: function (fn) {
      if (typeof fn === "function") listeners.push(fn);
    },
  };
})(window);
