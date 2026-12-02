/* ==========================================================================
   app.js · 页面渲染与交互
   SPA 路由：#/home、#/result/<id>、#/history
   ========================================================================== */
(function () {
  "use strict";

  var state = {
    data: null,
    libraryMap: {},
    currentTrip: null,
    generating: false,
    refining: null,
    loadingTimer: null,
    confirmResolve: null,
    routePrefs: { mode: "fast", startHour: 9 },
    legs: {}, // { planKey: { "dayIdx-legIdx": {from,to,options,real} } }
    routeOverrides: {}, // { "from>to": optionKey(mode|tag) }
    schedToken: { planA: 0, planB: 0 },
    sharePlan: "planB",
    spotReqToken: 0,
    readonly: false,
    locked: false,   // 用户手动锁定：只可查看，禁止一切编辑（不持久化）
    undoStack: [],   // 最多 5 条 { trip, legs, overrides } 快照
    otherSpotsSeed: 0, // 换一批的随机种子
    modalSpot: null,   // 详情弹层里正在查看的「方案内景点」定位信息
    modalLib: null,    // 详情弹层里正在查看的景点库数据
    modalFromPool: false, // 是否从其他景点池打开
    mapTrip: null,        // 地图页当前行程
    mapPlanKey: "planB",  // 地图页当前方案
    mapTab: 0,            // 0 = 总览，1..7 = 第 N 天
    mapCtrl: null,        // TMMap 详情图控制器
    mapListOpen: false,
    mapRouteOnly: false,
    refinePending: null, // AI 微调待确认的变更 { planKey, plan, changes }
    renameTripId: null,  // 正在重命名的历史行程 id
  };

  var MAX_UNDO = 5;

  /** 只读分享 或 用户主动锁定 → 一律禁止编辑 */
  function isViewOnly() {
    return !!(state.readonly || state.locked);
  }

  function pushUndo() {
    var trip = state.currentTrip;
    if (!trip) return;
    state.undoStack.push({
      trip: JSON.parse(JSON.stringify(trip)),
      legs: JSON.parse(JSON.stringify(state.legs)),
      overrides: JSON.parse(JSON.stringify(state.routeOverrides)),
    });
    while (state.undoStack.length > MAX_UNDO) state.undoStack.shift();
  }

  function undo() {
    if (isViewOnly()) { toast("已锁定，解锁后才能撤回", "info"); return; }
    if (!state.undoStack.length) { toast("没有可撤回的操作", "info"); return; }
    var snap = state.undoStack.pop();
    state.currentTrip = snap.trip;
    state.legs = snap.legs;
    state.routeOverrides = snap.overrides;
    // 如果 trip 已在历史中，同步写回
    TMStorage.updateTrip(snap.trip.id, {
      planA: snap.trip.planA, planB: snap.trip.planB,
      userEdited: snap.trip.userEdited, departHours: snap.trip.departHours,
      endHours: snap.trip.endHours,
      budget: snap.trip.budget, budgetMode: snap.trip.budgetMode,
      tags: snap.trip.tags, pace: snap.trip.pace,
      paceWindow: snap.trip.paceWindow, paceWindowManual: snap.trip.paceWindowManual,
    });
    renderTripMeta(snap.trip);
    flashSaved();
    renderPlan("planA", state.currentTrip);
    renderPlan("planB", state.currentTrip);
    if (!isViewOnly()) initDrag(state.currentTrip);
    schedulePlan("planA");
    schedulePlan("planB");
    renderRisk(state.currentTrip);
    toast("已撤回上一步", "success", 1800);
  }

  var $ = function (selector, scope) {
    return (scope || document).querySelector(selector);
  };
  var $$ = function (selector, scope) {
    return Array.prototype.slice.call((scope || document).querySelectorAll(selector));
  };

  var els = {};

  /* ------------------------------------------------------------------------
     工具函数
     ------------------------------------------------------------------------ */

  function escapeHtml(value) {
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

  function pad2(num) {
    return num < 10 ? "0" + num : String(num);
  }

  /** 手机版窄屏：卡片太小，时长/金额改为进详情页修改 */
  function isMobileLayout() {
    return !!(window.matchMedia && window.matchMedia("(max-width: 767px)").matches);
  }

  /** 小时数 → 「2小时35分」；不足 1 小时只显示分钟 */
  function formatDuration(value) {
    var minutes = Math.round((Number(value) || 0) * 60);
    if (minutes <= 0) return "0分";
    var h = Math.floor(minutes / 60);
    var m = minutes % 60;
    if (!h) return m + "分";
    if (!m) return h + "小时";
    return h + "小时" + m + "分";
  }

  /** 兼容旧调用 */
  function formatHours(value) {
    return formatDuration(value);
  }

  /**
   * 出发时间统一用「分钟数」存储（trip.departHours[planKey][dayNo]）。
   * 旧数据可能是 7/8/9/10 这类小时数，小于 24 时按小时处理。
   */
  function toDepartMinutes(value, fallback) {
    var num = Number(value);
    if (!isFinite(num) || num <= 0) return fallback;
    return num < 24 ? Math.round(num * 60) : Math.round(num);
  }

  function departMinutes(trip, planKey, dayNo) {
    var fallback = state.routePrefs.startHour * 60;
    var map = (trip && trip.departHours && trip.departHours[planKey]) || {};
    return toDepartMinutes(map[dayNo], fallback);
  }

  function hasPreference(trip, tag) {
    return ((trip && trip.tags) || []).indexOf(tag) > -1;
  }

  /** 节奏对应的默认起止时间（分钟）
   *  - trip.paceWindow 存用户在首页选定节奏下手动调的「全局默认」
   *  - trip.paceWindowManual 标记 start/end 是否被用户手动改过
   *  - 夜景放宽只对「未手动改的 end」生效，尊重用户手动覆盖
   */
  function paceDefaults(trip) {
    var table = (window.TMLlm && TMLlm.PACE_DEFAULTS) || {
      "特种兵": { start: 7 * 60, end: 23 * 60 },
      "均衡": { start: 8 * 60, end: 21 * 60 },
      "懒人": { start: 10 * 60, end: 20 * 60 },
    };
    var rule = table[(trip && trip.pace) || "均衡"] || table["均衡"];
    var pw = trip && trip.paceWindow;
    var manual = trip && trip.paceWindowManual;
    var start = pw && isFinite(pw.start) && pw.start > 0 ? pw.start : rule.start;
    var end;
    if (pw && isFinite(pw.end) && pw.end > 0) {
      // 有全局覆盖值：只对「未手动改」的 end 做夜景放宽
      if (manual && manual.end) end = pw.end;          // 用户手动改过 → 尊重
      else end = hasPreference(trip, "夜景") ? 23 * 60 + 59 : pw.end;
    } else {
      end = hasPreference(trip, "夜景") ? 23 * 60 + 59 : rule.end;
    }
    return { start: start, end: end };
  }

  function defaultDepartMinutes(trip) {
    return paceDefaults(trip).start;
  }

  /** 当天最晚结束时间：优先用用户逐日覆盖值，否则回退节奏默认值 */
  function endMinutes(trip, planKey, dayNo) {
    var fallback = paceDefaults(trip).end;
    var map = (trip && trip.endHours && trip.endHours[planKey]) || {};
    return toDepartMinutes(map[dayNo], fallback);
  }

  function minutesToTimeText(min) {
    return fmtTime(toDepartMinutes(min, 9 * 60));
  }

  function formatMoney(value) {
    return "¥" + (Math.round(Number(value) || 0));
  }

  function fmtTime(minutes) {
    var m = Math.round(minutes);
    var h = Math.floor(m / 60);
    var mm = m % 60;
    if (h >= 24) h -= 24;
    return pad2(h) + ":" + pad2(mm);
  }

  /* ------------------------------------------------------------------------
     预算口径：每人每天预算；人均总预算 = 每天预算 × 天数
     新行程带 budgetMode = "perDay"；旧历史行程的 budget 视为全程总预算
     ------------------------------------------------------------------------ */

  function budgetInfo(trip) {
    var days = Math.max(1, Number(trip && trip.days) || 1);
    if (trip && trip.budgetMode === "perDay") {
      var perDay = Number(trip.budget) || 0;
      return { perDay: perDay, total: perDay * days };
    }
    var total = Number(trip && trip.budget) || 0;
    return { perDay: Math.round(total / days), total: total };
  }

  /**
   * 总花费口径（全站统一）：门票 + 市内通勤 + 餐饮基准。
   * 餐饮基准与通勤粗算由 llm.js 的 TMLlm 提供，保证生成与展示一致。
   */
  function budgetRules() {
    return (window.TMLlm && TMLlm.BUDGET) || {
      TRANSIT_PER_DAY: 20,
      MEAL_MIN: 60,
      MEAL_MAX: 300,
      MEAL_RATIO: 0.42,
    };
  }

  function mealPerDay(perDay) {
    return window.TMLlm ? TMLlm.mealPerDay(perDay) : 0;
  }

  function mealTotal(trip) {
    var days = Math.max(1, Number(trip && trip.days) || 1);
    return mealPerDay(budgetInfo(trip).perDay) * days;
  }

  function toast(message, type, duration) {
    var node = document.createElement("span");
    node.className = "toast toast--" + (type || "info");
    node.innerHTML = '<span class="toast__dot"></span><span>' + escapeHtml(message) + "</span>";
    els.toasts.appendChild(node);
    var wait = duration || (type === "error" ? 4600 : 3000);
    setTimeout(function () {
      node.classList.add("is-out");
      setTimeout(function () {
        if (node.parentNode) node.parentNode.removeChild(node);
      }, 320);
    }, wait);
  }

  function showLoading(title, text, steps) {
    els.loadingTitle.textContent = title;
    els.loadingText.textContent = text;
    els.loading.hidden = false;
    document.body.style.overflow = "hidden";
    if (state.loadingTimer) clearInterval(state.loadingTimer);
    if (steps && steps.length) {
      var index = 0;
      state.loadingTimer = setInterval(function () {
        index = (index + 1) % steps.length;
        els.loadingText.textContent = steps[index];
      }, 1600);
    }
  }

  function hideLoading() {
    els.loading.hidden = true;
    document.body.style.overflow = "";
    if (state.loadingTimer) {
      clearInterval(state.loadingTimer);
      state.loadingTimer = null;
    }
  }

  function setSaveState(text, saving) {
    els.saveState.textContent = text || "已自动保存到本地";
    els.saveState.classList.toggle("is-saving", !!saving);
  }

  function flashSaved() {
    setSaveState("保存中…", true);
    setTimeout(function () {
      setSaveState("已自动保存到本地", false);
    }, 600);
  }

  function askConfirm(title, text, okLabel) {
    els.confirmTitle.textContent = title;
    els.confirmText.textContent = text;
    els.confirmOk.textContent = okLabel || "确认";
    els.confirmModal.hidden = false;
    return new Promise(function (resolve) {
      state.confirmResolve = resolve;
    });
  }

  function closeConfirm(result) {
    els.confirmModal.hidden = true;
    if (state.confirmResolve) {
      state.confirmResolve(result);
      state.confirmResolve = null;
    }
  }

  /* ------------------------------------------------------------------------
     数据加载
     ------------------------------------------------------------------------ */

  function loadCityData() {
    return fetch("data/city-spots.json")
      .then(function (res) {
        if (!res.ok) throw new Error("景点库读取失败");
        return res.json();
      })
      .catch(function () {
        // file:// 直接打开时浏览器会拦截 fetch，回退到同源数据脚本
        if (window.TRIPMUSE_SPOTS && window.TRIPMUSE_SPOTS.length) {
          return window.TRIPMUSE_SPOTS;
        }
        throw new Error("景点库读取失败");
      });
  }

  function findCitySpots(city) {
    if (!state.data) return [];
    var hit = state.data.filter(function (item) {
      return item.city === city;
    })[0];
    return hit ? hit.spotList : [];
  }

  function indexLibrary(library) {
    var map = {};
    library.forEach(function (spot) {
      map[spot.name] = spot;
    });
    return map;
  }

  /* ------------------------------------------------------------------------
     首页：表单
     ------------------------------------------------------------------------ */

  function populateCities() {
    var options = state.data
      .map(function (item) {
        return '<option value="' + escapeHtml(item.city) + '">' + escapeHtml(item.city) + "</option>";
      })
      .join("");
    els.city.insertAdjacentHTML("beforeend", options);
  }

  function setDays(days) {
    var value = Math.min(7, Math.max(1, Number(days) || 3));
    els.daysInput.value = String(value);
    $$(".seg__item", els.daysGroup).forEach(function (btn) {
      var active = Number(btn.dataset.days) === value;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    updateSummary();
  }

  function getForm() {
    var pace = ($('input[name="pace"]:checked') || {}).value || "均衡";
    var t = paceState.times[pace];
    var m = paceState.manual[pace];
    return {
      city: els.city.value,
      days: Number(els.daysInput.value),
      budget: Number(els.budget.value),
      tags: $$('input[name="tags"]:checked').map(function (input) {
        return input.value;
      }),
      pace: pace,
      note: els.note.value.trim(),
      paceWindow: { start: hhmmToMin(t.start), end: hhmmToMin(t.end) },
      paceWindowManual: { start: !!m.start, end: !!m.end },
    };
  }

  function validateForm(form) {
    if (!form.city) return "请选择目的地城市";
    if (!(form.days >= 1 && form.days <= 7)) return "出行天数需在 1–7 天之间";
    if (!(form.budget > 0) || !isFinite(form.budget)) return "每人每天预算需大于 0";
    if (!form.tags.length) return "请至少选择一项出行偏好";
    return "";
  }

  function showFormError(message) {
    els.formError.textContent = message;
    els.formError.hidden = false;
  }

  function hideFormError() {
    els.formError.hidden = true;
    els.formError.textContent = "";
  }

  function updateSummary() {
    var form = getForm();
    var parts = [];
    parts.push(form.city || "未选择城市");
    parts.push(form.days + " 天");
    parts.push(
      form.budget > 0
        ? "¥" + form.budget + "/人/天（全程 ¥" + form.budget * form.days + "）"
        : "预算待填"
    );
    parts.push(form.pace || "均衡");
    els.formSummary.textContent = parts.join(" · ");
    $$("#budgetChips button").forEach(function (btn) {
      btn.classList.toggle("is-active", Number(btn.dataset.budget) === form.budget);
    });
  }

  function restoreForm() {
    var last = TMStorage.getLastForm();
    if (last) {
      if (last.city && findCitySpots(last.city).length) els.city.value = last.city;
      setDays(last.days || 3);
      if (last.budget) els.budget.value = last.budget;
      if (Array.isArray(last.tags)) {
        $$('input[name="tags"]').forEach(function (input) {
          input.checked = last.tags.indexOf(input.value) > -1;
        });
      }
      if (last.pace) {
        var paceInput = $('input[name="pace"][value="' + last.pace + '"]');
        if (paceInput) paceInput.checked = true;
      }
      els.note.value = last.note || "";
      els.noteCount.textContent = String(els.note.value.length);
    } else {
      setDays(3);
    }
    updateSummary();
  }

  function restoreApiConfig() {
    var config = TMStorage.getLlmConfig();
    els.baseUrl.value = config.baseUrl;
    els.model.value = config.model;
    els.apiKey.value = TMStorage.getApiKey();
    updateApiStatus();
  }

  function updateApiStatus() {
    var key = TMStorage.getApiKey();
    var config = TMStorage.getLlmConfig();
    if (key) {
      els.apiStatus.textContent = "已配置 · " + config.model + " · 浏览器直连";
      els.apiStatus.classList.add("is-ready");
    } else {
      els.apiStatus.textContent = "未配置 · 提交后将使用本地演示模式";
      els.apiStatus.classList.remove("is-ready");
    }
  }

  function saveApiConfig() {
    var baseUrl = els.baseUrl.value.trim() || TMStorage.DEFAULT_CONFIG.baseUrl;
    var model = els.model.value.trim() || TMStorage.DEFAULT_CONFIG.model;
    var key = els.apiKey.value.trim();
    TMStorage.setLlmConfig({ baseUrl: baseUrl, model: model });
    TMStorage.setApiKey(key);
    els.baseUrl.value = baseUrl.replace(/\/+$/, "");
    els.model.value = model;
    updateApiStatus();
    toast(
      key ? "API 配置已保存到本机" : "已清除密钥，后续生成将使用本地演示模式",
      key ? "success" : "info"
    );
  }

  function getLlmConfig() {
    var stored = TMStorage.getLlmConfig();
    return {
      apiKey: TMStorage.getApiKey(),
      baseUrl: stored.baseUrl,
      model: stored.model,
    };
  }

  /* ------------------------------------------------------------------------
     生成行程
     ------------------------------------------------------------------------ */

  function planTicketAndTime(plan) {
    var ticket = 0;
    var minutes = 0;
    var spots = 0;
    (plan.days || []).forEach(function (day) {
      (day.spots || []).forEach(function (spot) {
        ticket += Number(spot.cost) || 0;
        minutes += (Number(spot.duration) || 0) * 60;
        spots += 1;
      });
    });
    return { ticket: Math.round(ticket), playMinutes: minutes, spots: spots };
  }

  /** 没有路线数据时的估算口径（历史列表、分享预览等） */
  function estimateTotals(plan, trip) {
    var days = Math.max(1, Number(trip && trip.days) || 1);
    var base = planTicketAndTime(plan);
    var meal = mealTotal(trip);
    var transit = budgetRules().TRANSIT_PER_DAY * days;
    return {
      ticket: base.ticket,
      transit: transit,
      meal: meal,
      totalCost: base.ticket + transit + meal,
      playMinutes: base.playMinutes,
      transitMinutes: 0,
      totalMinutes: base.playMinutes,
      spots: base.spots,
      estimated: true,
    };
  }

  /** 方案 B 允许最多超出预算 30%，方案 A 严格按用户预算校验 */
  function planBudgetTolerance(planKey) {
    return planKey === "planB" ? 0.3 : 0;
  }

  function computeRisk(plan, trip, totals, planKey) {
    var info = budgetInfo(trip);
    var t = totals || estimateTotals(plan, trip);
    var mealDay = mealPerDay(info.perDay);
    var transitDay = budgetRules().TRANSIT_PER_DAY;
    var tolerance = planBudgetTolerance(planKey);
    var dayLimit = info.perDay * (1 + tolerance);
    var totalLimit = info.total * (1 + tolerance);
    var items = [];
    var crowdedDays = [];
    var overBudgetDays = [];

    plan.days.forEach(function (day, index) {
      if (day.spots.length > 5) crowdedDays.push("Day " + (index + 1));
      var dayTicket = day.spots.reduce(function (sum, spot) {
        return sum + (Number(spot.cost) || 0);
      }, 0);
      var dayCost = dayTicket + mealDay + transitDay;
      if (dayLimit > 0 && dayCost > dayLimit) {
        overBudgetDays.push("Day " + (index + 1) + "（约 ¥" + Math.round(dayCost) + "）");
      }
    });

    if (crowdedDays.length) {
      items.push(
        crowdedDays.join("、") +
          " 单日景点超过 5 个，打卡密度高，赶路压力较大"
      );
    }

    if (overBudgetDays.length) {
      items.push(
        overBudgetDays.join("、") +
          " 单日花费（含门票、通勤、餐饮）超过每天预算 ¥" + Math.round(dayLimit)
      );
    }

    if (totalLimit > 0 && t.totalCost > totalLimit) {
      var prefix = planKey === "planB"
        ? "预估总花费 ¥" + Math.round(t.totalCost) + " 超出人均总预算 ¥" + Math.round(totalLimit)
        : "已优先选择免费/低价景点并删减景点，仍受门票与市内通勤硬性成本限制，超出人均总预算 ¥" +
          Math.round(t.totalCost - totalLimit);
      items.push(prefix + "（含门票、通勤与餐饮）");
    }

    return {
      items: items,
      totalCost: t.totalCost,
      totalDuration: t.totalMinutes / 60,
      totalSpots: t.spots,
    };
  }

  function applyPlanRisk(plan, trip, planKey) {
    var risk = computeRisk(plan, trip, null, planKey);
    plan.risk = risk.items.join("；");
    return risk;
  }

  function handleSubmit(event) {
    event.preventDefault();
    if (state.generating) return;

    var form = getForm();
    var message = validateForm(form);
    if (message) {
      showFormError(message);
      toast(message, "error");
      if (!form.city) els.city.focus();
      else if (!(form.budget > 0)) els.budget.focus();
      return;
    }
    hideFormError();
    TMStorage.saveLastForm(form);

    // 软校验节奏时间范围（只提示，不阻止）
    softValidatePaceTime(paceState.times[form.pace].start, paceState.times[form.pace].end);

    var library = findCitySpots(form.city);
    if (!library.length) {
      toast("没有找到该城市的景点数据，请刷新页面重试", "error");
      return;
    }

    state.generating = true;
    els.generateBtn.disabled = true;
    showLoading("正在生成两套行程", "读取景点库 → 约束大模型输出 → 前端校验结构", [
      "正在读取「" + form.city + "」精选景点库",
      "正在生成原始忠实方案与 AI 优化方案",
      "正在校验景点名称与 JSON 结构",
    ]);

    var config = getLlmConfig();
    var fallbackReason = "";

    TMLlm.generatePlans(form, library, config)
      .catch(function (err) {
        fallbackReason = TMLlm.describeError(err);
        return new Promise(function (resolve) {
          setTimeout(resolve, 420);
        }).then(function () {
          var demo = TMLlm.demoPlans(form, library);
          demo.usedDemo = true;
          return demo;
        });
      })
      .then(function (result) {
        hideLoading();
        if (!result || !result.planA || !result.planB) {
          throw new Error("生成结果不完整");
        }

        var budgetDraft = { budget: form.budget, days: form.days, budgetMode: "perDay" };
        applyPlanRisk(result.planA, budgetDraft, "planA");
        applyPlanRisk(result.planB, budgetDraft, "planB");

        var trip = {
          id: TMStorage.createId(),
          createTime: TMStorage.formatTime(new Date()),
          city: form.city,
          days: form.days,
          budget: form.budget,
          budgetMode: "perDay",
          tags: form.tags.slice(),
          pace: form.pace,
          note: form.note,
          planA: result.planA,
          planB: result.planB,
          userEdited: false,
          paceWindow: form.paceWindow,
          paceWindowManual: form.paceWindowManual,
        };

        var saved = TMStorage.saveTrip(trip);
        if (!saved) toast("本地存储写入失败，请检查浏览器隐私设置", "error");

        state.currentTrip = trip;
        location.hash = "#/result/" + trip.id;

        if (fallbackReason) {
          toast("接口调用失败（" + fallbackReason + "），已使用本地演示模式生成方案。", "warn", 5200);
        } else if (result.usedDemo) {
          toast("当前为本地演示模式：用内置景点库 + 规则化排序生成，未调用大模型。", "info", 4600);
        }
        if (result.notice) toast(result.notice, "info", 4600);
        if (result.budget && (result.budget.removedA || result.budget.removedB)) {
          toast(
            "已按预算硬约束精简 " +
              (result.budget.removedA + result.budget.removedB) +
              " 个超出预算的景点（门票上限 " +
              result.budget.dayCap +
              " 元/天，餐饮与通勤已计入）",
            "info",
            5200
          );
        }
        if (result.usedDemo && form.pace === "特种兵") {
          toast("演示模式已按特种兵节奏排满，实际赶路体验请以现场为准。", "info", 4200);
        }
      })
      .catch(function (err) {
        hideLoading();
        toast("生成失败：" + (err && err.message ? err.message : "未知错误"), "error");
      })
      .then(function () {
        state.generating = false;
        els.generateBtn.disabled = false;
      });
  }

  /* ------------------------------------------------------------------------
     结果页渲染
     ------------------------------------------------------------------------ */

  var ICONS = {
    grip:
      '<svg viewBox="0 0 12 18" aria-hidden="true"><circle cx="3" cy="3" r="1.4" fill="currentColor"/><circle cx="9" cy="3" r="1.4" fill="currentColor"/><circle cx="3" cy="9" r="1.4" fill="currentColor"/><circle cx="9" cy="9" r="1.4" fill="currentColor"/><circle cx="3" cy="15" r="1.4" fill="currentColor"/><circle cx="9" cy="15" r="1.4" fill="currentColor"/></svg>',
    clock:
      '<svg viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="5.6" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M7 4.2V7l2 1.4" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
    bulb:
      '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M7 1.6a3.6 3.6 0 0 1 2 6.5V10H5v-1.9A3.6 3.6 0 0 1 7 1.6Z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5.4 11.7h3.2" stroke="currentColor" stroke-width="1.2"/></svg>',
    food:
      '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3 6.6h8M4 6.6c0 3 1.2 5 3 5s3-2 3-5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M2.4 4.2c.8-1 1.6-1 2.4 0 .8-1 1.6-1 2.4 0" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>',
  };

  function spotCardHtml(spot, index, opt) {
    var o = opt || {};
    var tags = (spot.tags || [])
      .map(function (tag) {
        return '<span class="tag tag--' + escapeHtml(tag) + '">' + escapeHtml(tag) + "</span>";
      })
      .join("");
    var actions = "";
    if (!o.readonly) {
      actions = '<span class="spot__actions">' +
        '<button type="button" class="spot__act spot__act--copy" title="复制到下一位" data-copy-spot>' +
        '<svg viewBox="0 0 14 14"><rect x="4" y="4" width="7" height="7" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M3 10V3.5A1 1 0 0 1 4 2.5h6.5" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>' +
        "</button>" +
        '<button type="button" class="spot__act spot__act--del" title="删除该景点" data-del-spot>' +
        '<svg viewBox="0 0 14 14"><path d="M3 4h8M5 4V2.5h4V4M4 4l1 8h4l1-8M6 6v5M8 6v5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>' +
        "</button>" +
        "</span>";
    }
    var durHtml = o.readonly
      ? '<span class="pill">' + ICONS.clock + formatDuration(spot.duration) + "</span>"
      : '<button type="button" class="pill pill--dur" data-dur-edit title="点击修改游玩时长">' +
        ICONS.clock + formatDuration(spot.duration) + "</button>";
    var costHtml = o.readonly
      ? '<span class="pill pill--cost">' + formatMoney(spot.cost) + "</span>"
      : '<button type="button" class="pill pill--cost pill--edit" data-cost-edit title="点击修改门票金额（精确到元）">' +
        formatMoney(spot.cost) + "</button>";
    return (
      '<div class="spot" data-spot="' +
      escapeHtml(spot.name) +
      '" data-duration="' +
      (Number(spot.duration) || 0) +
      '" data-cost="' +
      (Number(spot.cost) || 0) +
      '">' +
      '<span class="spot__handle" title="拖拽调整顺序" aria-hidden="true">' +
      ICONS.grip +
      "</span>" +
      '<div class="spot__body">' +
      '<div class="spot__top">' +
      '<h4 class="spot__name"><span class="spot__index">' +
      pad2(index + 1) +
      "</span>" +
      escapeHtml(spot.name) +
      "</h4>" +
      '<div class="spot__meta">' +
      '<span class="pill pill--time" data-timechip hidden></span>' +
      durHtml +
      costHtml +
      "</div>" +
      "</div>" +
      '<div class="spot__tags">' +
      tags +
      "</div>" +
      '<div class="spot__line">' +
      ICONS.bulb +
      "<span>" +
      escapeHtml(spot.tips || "暂无避坑贴士") +
      "</span></div>" +
      (spot.foodNearby
        ? '<div class="spot__line spot__line--food">' +
          ICONS.food +
          "<span><b>附近美食：</b>" +
          escapeHtml(spot.foodNearby) +
          "</span></div>"
        : "") +
      actions +
      "</div></div>"
    );
  }

  /** 定位景点卡片对应的数据对象（详情弹层 / 时长金额编辑共用） */
  function locateSpot(card) {
    if (!card || !state.currentTrip) return null;
    var panel = card.closest(".plan");
    if (!panel) return null;
    var planKey = panel.id === "plan-a-panel" ? "planA" : "planB";
    var dayEl = card.closest(".day");
    if (!dayEl) return null;
    var dayIndex = Number(dayEl.dataset.day) - 1;
    var cards = $$(".spot", dayEl);
    var spotIndex = cards.indexOf(card);
    var day = state.currentTrip[planKey] && state.currentTrip[planKey].days[dayIndex];
    if (!day || spotIndex < 0 || !day.spots[spotIndex]) return null;
    return {
      planKey: planKey,
      dayIndex: dayIndex,
      spotIndex: spotIndex,
      day: day,
      spot: day.spots[spotIndex],
    };
  }

  /**
   * 其他景点池：景点库里所有「没有同时出现在 A、B 两方案」的景点。
   * 只出现在其中一个方案里的景点也会列出（标注「已在 A / B」），方便把它补到另一套方案。
   */
  function getOtherSpots() {
    var trip = state.currentTrip;
    if (!trip) return [];
    var usedIn = {};
    function mark(plan, tag) {
      ((plan && plan.days) || []).forEach(function (day) {
        (day.spots || []).forEach(function (spot) {
          usedIn[spot.name] = (usedIn[spot.name] || "") + tag;
        });
      });
    }
    mark(trip.planA, "A");
    mark(trip.planB, "B");

    var all = findCitySpots(trip.city);
    var seed = state.otherSpotsSeed;
    return all
      .filter(function (s) {
        var tags = usedIn[s.name] || "";
        return !(tags.indexOf("A") > -1 && tags.indexOf("B") > -1);
      })
      .map(function (s) {
        var tags = usedIn[s.name] || "";
        return { spot: s, inA: tags.indexOf("A") > -1, inB: tags.indexOf("B") > -1 };
      })
      .sort(function (a, b) {
        // 用名称 + 种子做稳定伪随机，「换一批」时整体重排
        function hash(item) {
          var str = item.spot.name + "|" + seed;
          var h = 0;
          for (var i = 0; i < str.length; i += 1) {
            h = (h * 31 + str.charCodeAt(i)) % 100000;
          }
          return h;
        }
        return hash(a) - hash(b);
      })
      .slice(0, 30); // 最多 30 个
  }

  function renderOtherSpots() {
    var pool = $("#otherSpotsPool");
    if (!pool) return;
    var trip = state.currentTrip;
    if (!trip || isViewOnly()) { pool.innerHTML = ""; return; }

    var items = getOtherSpots();
    if (!items.length) {
      pool.innerHTML = '<div class="other-spots__empty">所有景点都已加入方案</div>';
      return;
    }
    pool.innerHTML = items.map(function (item) {
      var s = item.spot;
      var badges = "";
      if (item.inA) badges += '<span class="pill pill--inplan">已在 A</span>';
      if (item.inB) badges += '<span class="pill pill--inplan">已在 B</span>';
      return '<div class="spot spot--other" data-spot="' + escapeHtml(s.name) + '"' +
        ' data-duration="' + (Number(s.duration) || 1) + '"' +
        ' data-cost="' + (Number(s.cost) || 0) + '"' +
        ' title="点击查看详情并加入方案">' +
        '<div class="spot__body"><div class="spot__top"><h4 class="spot__name">' +
        escapeHtml(s.name) +
        '</h4><div class="spot__meta">' +
        '<span class="pill">' + ICONS.clock + formatDuration(s.duration) + '</span>' +
        '<span class="pill pill--cost">' + formatMoney(s.cost) + '</span>' +
        badges +
        '</div></div></div></div>';
    }).join("");
  }

  function transitPlaceholderHtml(planKey, dayIndex, legIndex, fromName, toName) {
    return (
      '<div class="transit" data-leg="' +
      planKey + "|" + dayIndex + "|" + legIndex +
      '" data-from="' + escapeHtml(fromName) +
      '" data-to="' + escapeHtml(toName) +
      '">' +
      '<div class="transit__main">' +
      '<span class="transit__icon transit__icon--loading" aria-hidden="true"></span>' +
      '<span class="transit__summary">路线规划中…</span>' +
      "</div></div>"
    );
  }

  function dayHtml(day, dayIndex, planKey, opt) {
    var o = opt || {};
    var spots = day.spots || [];
    var hours = spots.reduce(function (sum, spot) {
      return sum + (Number(spot.duration) || 0);
    }, 0);
    var cards = spots
      .map(function (spot, index) {
        var card = spotCardHtml(spot, index, o);
        if (index < spots.length - 1) {
          card += transitPlaceholderHtml(planKey, dayIndex, index, spot.name, spots[index + 1].name);
        }
        return card;
      })
      .join("");
    // 每天独立出发 / 结束时间：分钟精度，存 trip.departHours / trip.endHours
    var trip = state.currentTrip;
    var depMin = departMinutes(trip, planKey, dayIndex + 1);
    var endMin = endMinutes(trip, planKey, dayIndex + 1);
    var departInput = o.readonly
      ? '<span class="day__depart">' + fmtTime(depMin) + " 出发 · " + fmtTime(endMin) + " 结束</span>"
      : '<span class="day__depart">' +
        '<input type="time" step="60" value="' + fmtTime(depMin) + '" ' +
        'data-day-depart="' + planKey + "|" + (dayIndex + 1) + '" title="当天出发时间（可精确到分钟）"' +
        "> 出发 · " +
        '<input type="time" step="60" value="' + fmtTime(endMin) + '" ' +
        'data-day-end="' + planKey + "|" + (dayIndex + 1) + '" title="当天最晚结束时间（可精确到分钟）"' +
        "> 结束</span>";
    return (
      '<div class="day" data-day="' +
      (dayIndex + 1) +
      '">' +
      '<div class="day__head">' +
      '<span class="day__label"><i>' +
      (dayIndex + 1) +
      "</i>Day " +
      (dayIndex + 1) +
      "</span>" +
      departInput +
      '<span class="day__count">' +
      spots.length +
      " 个景点" +
      (spots.length ? " · " + formatHours(hours) : "") +
      "</span>" +
      '<span class="day__schedule" data-schedule hidden></span>' +
      '<span class="day__line"></span>' +
      "</div>" +
      '<div class="day__body" data-day-body>' +
      cards +
      "</div></div>"
    );
  }

  /** 门票 / 通勤 / 餐饮三项合计，结果页统计与风险提示共用这一口径 */
  function planTotals(planKey) {
    var trip = state.currentTrip;
    var plan = trip && trip[planKey];
    if (!plan) return null;
    var legsStore = state.legs[planKey] || {};
    var ticket = 0;
    var transitCost = 0;
    var playMinutes = 0;
    var transitMinutes = 0;
    var spots = 0;
    var estimated = 0;

    plan.days.forEach(function (day, dayIndex) {
      day.spots.forEach(function (spot, index) {
        ticket += Number(spot.cost) || 0;
        playMinutes += (Number(spot.duration) || 0) * 60;
        spots += 1;
        if (index >= day.spots.length - 1) return;
        var leg = legsStore[dayIndex + "-" + index];
        if (!leg) {
          // 路线还没返回时，按两景点真实坐标估算，避免总花费忽高忽低
          leg = {
            from: spot.name,
            to: day.spots[index + 1].name,
            options: window.TMAmap
              ? TMAmap.estimateLegOptions(spotGeo(spot), spotGeo(day.spots[index + 1]))
              : [{ mode: "transit", label: "公交/地铁", timeMin: 30, cost: 2 }],
            real: false,
          };
          estimated += 1;
        }
        var option = chosenOption(leg);
        if (option) {
          transitCost += Number(option.cost) || 0;
          transitMinutes += Number(option.timeMin) || 0;
        }
      });
    });

    var meal = mealTotal(trip);
    return {
      ticket: Math.round(ticket),
      transit: Math.round(transitCost),
      meal: Math.round(meal),
      totalCost: Math.round(ticket + transitCost + meal),
      playMinutes: playMinutes,
      transitMinutes: transitMinutes,
      totalMinutes: playMinutes + transitMinutes,
      spots: spots,
      estimated: estimated > 0,
    };
  }

  function statsHtml(totals, trip, planKey) {
    if (!totals) return "";
    var info = budgetInfo(trip);
    var days = Math.max(1, Number(trip.days) || 1);
    var overBudget = info.total > 0 && totals.totalCost > info.total;
    var average = Math.round(totals.totalCost / days);
    var pk = planKey || "planA";

    var breakdown =
      "门票 ¥" + totals.ticket +
      " · 通勤 ¥" + totals.transit +
      " · 餐饮基准 ¥" + totals.meal +
      "（" + mealPerDay(info.perDay) + "/天 × " + days + " 天）";
    var timeTitle =
      "游玩 " + formatHours(totals.playMinutes / 60) +
      " + 通勤 " + formatHours(totals.transitMinutes / 60) +
      "；点击查看逐项时间";
    var budgetTitle =
      "人均总预算 " + formatMoney(info.total) +
      "（每天 " + formatMoney(info.perDay) + " × " + days + " 天）";
    if (!overBudget && info.total > 0) {
      budgetTitle += "；结余 " + formatMoney(info.total - totals.totalCost) + "，可用于购物或升级餐饮";
    }

    return (
      '<button type="button" class="stat stat--click' +
      (overBudget ? " is-warn" : "") +
      '" data-stat="cost" data-plan="' + pk + '" title="' +
      escapeHtml(breakdown + "；点击查看逐项花费") +
      '"><span>总花费</span><b>' +
      formatMoney(totals.totalCost) +
      "</b>" +
      (totals.estimated ? '<em class="stat__note">通勤估算</em>' : "") +
      "</button>" +
      '<button type="button" class="stat stat--click" data-stat="time" data-plan="' + pk + '" title="' +
      escapeHtml(timeTitle) +
      '"><span>总时长</span><b>' +
      formatHours(totals.totalMinutes / 60) +
      "</b></button>" +
      '<span class="stat' +
      (overBudget ? " is-warn" : "") +
      '" title="' +
      escapeHtml(budgetTitle) +
      '"><span>人均日均</span><b>' +
      formatMoney(average) +
      '</b><span class="stat__of">/ ' +
      formatMoney(info.perDay) +
      "</span></span>" +
      '<button type="button" class="stat stat--click" data-stat="spots" data-plan="' + pk + '" title="点击查看具体景点清单"><span>景点</span><b>' +
      totals.spots +
      "</b></button>"
    );
  }

  function updatePlanStats(planKey) {
    var trip = state.currentTrip;
    if (!trip) return;
    var statsEl = planKey === "planA" ? els.planAStats : els.planBStats;
    var totals = planTotals(planKey);
    if (!statsEl || !totals) return;
    statsEl.innerHTML = statsHtml(totals, trip, planKey);
  }

  function renderPlan(planKey, trip) {
    var isA = planKey === "planA";
    var host = isA ? els.planADays : els.planBDays;
    var stats = isA ? els.planAStats : els.planBStats;
    var panel = isA ? els.planAPanel : els.planBPanel;
    var plan = trip[planKey];
    var opt = { readonly: isViewOnly() };

    host.innerHTML = plan.days
      .map(function (day, index) {
        return dayHtml(day, index, planKey, opt);
      })
      .join("");
    stats.innerHTML = statsHtml(planTotals(planKey), trip, planKey);
    renderPlanMap(planKey, trip);

    var flag = $("[data-edited]", panel);
    if (flag) flag.hidden = !trip.userEdited;
  }

  function renderRisk(trip) {
    var riskA = computeRisk(trip.planA, trip, planTotals("planA"), "planA");
    var riskB = computeRisk(trip.planB, trip, planTotals("planB"), "planB");
    var hasRisk = riskA.items.length > 0 || riskB.items.length > 0;

    els.riskBanner.classList.remove("is-closing");
    els.riskBanner.hidden = !hasRisk;
    if (!hasRisk) return;

    if (riskA.items.length) {
      els.riskText.textContent =
        "方案 A：" +
        riskA.items.join("；") +
        "。你依然可以继续使用，也可以参考右侧优化方案。";
    } else {
      els.riskText.textContent =
        "方案 B：" + riskB.items.join("；") + "。你可以根据提醒继续调整。";
    }
  }

  function initDrag(trip) {
    if (!window.TMDrag) return;
    TMDrag.destroy();
    // 统一 group 名，A / B 两处互通
    var crossGroup = "tripmuse-" + trip.id;
    TMDrag.init(els.planAPanel, {
      group: crossGroup,
      onChange: function () { handleDragEnd("planA"); },
    });
    TMDrag.init(els.planBPanel, {
      group: crossGroup,
      onChange: function () { handleDragEnd("planB"); },
    });
  }

  /** 跨方案拖拽：两边都扫一遍，同步 trip.planA / trip.planB */
  function handleDragEnd(primaryKey) {
    var trip = state.currentTrip;
    if (!trip || isViewOnly()) return;
    pushUndo();

    trip.planA = readPlanFromDom("planA");
    trip.planB = readPlanFromDom("planB");

    // 顺序变了 → 旧的通勤分段全部作废，重新规划
    state.legs = { planA: {}, planB: {} };
    trip.userEdited = true;
    applyPlanRisk(trip.planA, trip, "planA");
    applyPlanRisk(trip.planB, trip, "planB");

    TMStorage.updateTrip(trip.id, {
      planA: trip.planA, planB: trip.planB, userEdited: true,
    });
    flashSaved();
    $$("[data-edited]").forEach(function (flag) { flag.hidden = false; });

    // 更新其他景点池
    renderOtherSpots();

    window.setTimeout(function () {
      if (state.currentTrip !== trip) return;
      renderPlan("planA", trip);
      renderPlan("planB", trip);
      initDrag(trip);
      refreshSchedulesLocal();
      renderRisk(trip);
      schedulePlan("planA");
      schedulePlan("planB");
    }, 0);
    toast("已调整顺序，可继续拖拽微调", "success", 1800);
  }

  /** 结果页标题下方的一行需求摘要（撤回 / 重新生成后都要同步） */
  function renderTripMeta(trip) {
    var info = budgetInfo(trip);
    var meta = [
      "<span class='meta-chip'>人均预算 <b>" + formatMoney(info.perDay) + "/天</b> · 全程 <b>" + formatMoney(info.total) + "</b></span>",
      "<span class='meta-chip'>节奏 <b>" + escapeHtml(trip.pace) + "</b></span>",
      "<span class='meta-chip'>偏好 <b>" + escapeHtml((trip.tags || []).join(" / ")) + "</b></span>",
      "<span class='meta-chip'>创建于 <b>" + escapeHtml(trip.createTime) + "</b></span>",
    ];
    if (trip.note) {
      meta.push("<span class='meta-chip'>备注 <b>" + escapeHtml(trip.note) + "</b></span>");
    }
    els.resultTitle.textContent = trip.city + " · " + trip.days + " 天行程";
    els.resultMeta.innerHTML = meta.join("");
  }

  function renderResult(trip, options) {
    var opts = options || {};
    var readonly = !!opts.readonly;
    var sameTrip = !!(state.currentTrip && state.currentTrip.id === trip.id);
    state.currentTrip = trip;
    state.readonly = readonly;
    // 同一条行程从地图页返回时保留锁定状态；换一条行程或只读分享则默认解锁
    state.locked = readonly ? false : (sameTrip ? state.locked : false);
    state.libraryMap = indexLibrary(findCitySpots(trip.city));
    state.legs = { planA: {}, planB: {} };
    state.routeOverrides = {};
    state.schedToken.planA += 1;
    state.schedToken.planB += 1;

    els.resultTitle.textContent = trip.city + " · " + trip.days + " 天行程";
    renderTripMeta(trip);

    var view = $("#view-result");
    if (view) view.classList.toggle("is-readonly", readonly);
    els.shareBanner.hidden = !readonly;
    if (els.lockBtn) els.lockBtn.hidden = readonly; // 分享只读视图不需要锁按钮
    syncLockUI();
    if (readonly) {
      els.shareBannerTitle.textContent =
        opts.mode === "read" ? "只读分享 · 仅可查看" : "可编辑分享 · 可复制到自己这里改";
      els.shareBannerDesc.textContent =
        opts.mode === "read"
          ? "这是对方设置为「仅查看」的行程，无法直接修改。想调整的话，请让对方重新发一个可编辑链接。"
          : "这是对方分享的行程，你可以复制一份到自己这里继续拖拽、微调，不会影响对方。";
      els.shareImportBtn.hidden = opts.mode === "read";
      setSaveState("只读分享视图", false);
    } else {
      setSaveState("已自动保存到本地", false);
    }

    syncRoutePrefsUI();
    renderPlan("planA", trip);
    renderPlan("planB", trip);
    renderRisk(trip);
    if (!readonly) {
      initDrag(trip);
      if (els.otherSpotsSection) els.otherSpotsSection.hidden = false;
      renderOtherSpots();
    } else {
      if (window.TMDrag) TMDrag.destroy();
      if (els.otherSpotsSection) els.otherSpotsSection.hidden = true;
    }
    schedulePlan("planA");
    schedulePlan("planB");
  }

  /** 锁定 / 解锁：锁定时复用只读渲染，所有编辑入口全部隐藏或拦截 */
  function setLocked(locked) {
    if (state.readonly) return; // 分享只读视图本身不可编辑，不需要锁定
    var next = !!locked;
    if (state.locked === next) return;
    state.locked = next;
    if (window.TMDrag) TMDrag.destroy();
    renderPlan("planA", state.currentTrip);
    renderPlan("planB", state.currentTrip);
    if (!isViewOnly()) initDrag(state.currentTrip);
    if (els.otherSpotsSection) els.otherSpotsSection.hidden = isViewOnly();
    if (isViewOnly()) {
      if (els.otherSpotsPool) els.otherSpotsPool.innerHTML = "";
    } else {
      renderOtherSpots();
    }
    refreshSchedulesLocal();
    renderRisk(state.currentTrip);
    syncLockUI();
    setSaveState(next ? "已锁定 · 仅可查看" : "已自动保存到本地", false);
    toast(
      next ? "已锁定，只能查看，编辑操作已禁用" : "已解锁，可以继续编辑",
      "success",
      2200
    );
  }

  function syncLockUI() {
    var view = $("#view-result");
    var locked = !!state.locked;
    if (view) {
      view.classList.toggle("is-readonly", isViewOnly());
      view.classList.toggle("is-locked", locked);
    }
    if (els.lockBtn) {
      els.lockBtn.classList.toggle("is-on", locked);
      els.lockBtn.setAttribute("aria-pressed", locked ? "true" : "false");
      els.lockBtn.title = locked ? "点击解锁，恢复编辑" : "锁定后只能查看，防止误触修改";
      if (els.lockBtnText) els.lockBtnText.textContent = locked ? "已锁定" : "锁定";
    }
    if (els.lockBanner) els.lockBanner.hidden = !locked || state.readonly;
  }

  /* ------------------------------------------------------------------------
     行程地图：缩略卡片 + 详情地图页
     ------------------------------------------------------------------------ */

  /** 城市景点库的坐标中心，用于极少数缺少经纬度时的兜底 */
  function cityCenterPoint() {
    var sum = { lng: 0, lat: 0, count: 0 };
    Object.keys(state.libraryMap || {}).forEach(function (name) {
      var spot = state.libraryMap[name];
      var lng = Number(spot && spot.lng);
      var lat = Number(spot && spot.lat);
      if (isFinite(lng) && isFinite(lat)) {
        sum.lng += lng;
        sum.lat += lat;
        sum.count += 1;
      }
    });
    if (!sum.count) return { lng: 104.07, lat: 30.66 };
    return { lng: sum.lng / sum.count, lat: sum.lat / sum.count };
  }

  /** 无高德 Key / 路线还没返回时的本地通勤估算 */
  function localLegEstimate(km) {
    if (!(km > 0)) return { label: "步行", timeMin: 8 };
    if (km <= 2.5) return { label: "步行", timeMin: Math.max(3, Math.round((km / 4.8) * 60)) };
    if (km <= 8) return { label: "骑行", timeMin: Math.max(4, Math.round((km / 13) * 60)) };
    return { label: "公交/地铁", timeMin: Math.round((km / 20) * 60 + 8) };
  }

  /** 补齐景点坐标：生成结果里的景点可能只保留精简字段，按名称回查城市景点库 */
  function spotGeo(spot) {
    if (!spot) return null;
    if (isFinite(spot.lat) && isFinite(spot.lng)) return spot;
    var lib = state.libraryMap && state.libraryMap[spot.name];
    if (lib && isFinite(lib.lat) && isFinite(lib.lng)) return lib;
    return null;
  }

  /** 两个景点之间的通勤摘要：优先用已规划的路线，其次按直线距离本地估算 */
  function mapLegInfo(planKey, dayIndex, legIndex, from, to) {
    var distance = window.TMMap ? TMMap.haversineKm(from, to) : 0;
    var label = "";
    var timeMin = 0;
    var leg = (state.legs[planKey] || {})[dayIndex + "-" + legIndex];
    var path = null;

    if (leg && leg.options && leg.options.length && window.TMAmap) {
      var option = chosenOption(leg);
      if (option) {
        label = option.label || "";
        timeMin = Number(option.timeMin) || 0;
        if (Number(option.distanceKm) > 0) distance = Number(option.distanceKm);
        if (Array.isArray(option.path) && option.path.length) path = option.path;
      }
      // 当前方案没有路径时，回退到本段任一方位的真实道路折线
      if (!path) {
        for (var oi = 0; oi < leg.options.length; oi += 1) {
          var op = leg.options[oi];
          if (op && Array.isArray(op.path) && op.path.length) { path = op.path; break; }
        }
      }
    }
    if (!label) {
      var est = localLegEstimate(distance);
      label = est.label;
      timeMin = est.timeMin;
    }

    var distText = distance > 0
      ? (distance < 10 ? distance.toFixed(1) : String(Math.round(distance))) + "km"
      : "距离未知";
    var full = [label, timeMin ? timeMin + "分" : "", distText].filter(Boolean).join(" · ");
    return { short: distText, full: full, path: path };
  }

  /** 组装地图需要的每日数据（含坐标与通勤信息） */
  function planMapDays(planKey, trip) {
    var plan = trip && trip[planKey];
    if (!plan || !plan.days || !window.TMMap) return [];
    var library = state.libraryMap || {};
    var center = null;

    return plan.days.map(function (day, dayIndex) {
      var points = (day.spots || []).map(function (spot, spotIndex) {
        var lib = library[spot.name] || {};
        var lng = Number(lib.lng);
        var lat = Number(lib.lat);
        // 优先使用高德运行时地理编码缓存（更精准），其次用库内校准坐标
        if (window.TMStorage) {
          var cached = (TMStorage.getGeoCache() || {})[trip.city + "|" + spot.name];
          if (cached && isFinite(cached.lng) && isFinite(cached.lat)) {
            lng = Number(cached.lng);
            lat = Number(cached.lat);
          }
        }
        if (!isFinite(lng) || !isFinite(lat)) {
          if (!center) center = cityCenterPoint();
          lng = center.lng + (spotIndex - 1.5) * 0.006;
          lat = center.lat + ((spotIndex % 3) - 1) * 0.005;
        }
        return {
          name: spot.name,
          lng: lng,
          lat: lat,
          duration: spot.duration,
          cost: spot.cost,
          tags: spot.tags || [],
          tips: spot.tips || "",
          foodNearby: spot.foodNearby || "",
          seq: spotIndex + 1,
        };
      });

      var legs = [];
      for (var i = 0; i < points.length - 1; i += 1) {
        legs.push(mapLegInfo(planKey, dayIndex, i, points[i], points[i + 1]));
      }

      return {
        no: dayIndex + 1,
        color: TMMap.dayColor(dayIndex),
        points: points,
        legs: legs,
      };
    });
  }

  /** 结果页每个方案下方的缩略地图 */
  function renderPlanMap(planKey, trip) {
    var card = planKey === "planA" ? els.planAMapCard : els.planBMapCard;
    if (!card || !window.TMMap) return;
    var host = $("[data-map-canvas]", card);
    if (!host) return;

    var days = planMapDays(planKey, trip);
    var total = days.reduce(function (sum, day) {
      return sum + day.points.length;
    }, 0);

    TMMap.renderThumbnail(host, { days: days, seed: (trip.city || "") + planKey });
    var tag = $("[data-map-days]", card);
    if (tag) {
      tag.textContent = days.length ? days.length + " 天 · " + total + " 个景点" : "暂无地图数据";
    }
  }

  function openTripMap(planKey) {
    var trip = state.currentTrip;
    if (!trip) return;
    location.hash = "#/map/" + trip.id + "/" + planKey + "/0";
  }

  function renderMapTabs(days, activeTab, planKey) {
    if (!els.mapTabs) return;
    var html = '<button type="button" class="map-tab' + (activeTab === 0 ? " is-active" : "") +
      '" data-map-tab="0" role="tab" aria-selected="' + (activeTab === 0 ? "true" : "false") + '">总览</button>';
    days.forEach(function (day) {
      var active = activeTab === day.no;
      html +=
        '<button type="button" class="map-tab' + (active ? " is-active" : "") +
        '" data-map-tab="' + day.no + '" role="tab" aria-selected="' + (active ? "true" : "false") +
        '" style="--day-color:' + day.color + '">' +
        '<i aria-hidden="true"></i>第 ' + day.no + " 天</button>";
    });
    els.mapTabs.innerHTML = html;
    els.mapTabs.dataset.plan = planKey;
  }

  function renderMapLegend(days) {
    if (!els.mapLegend) return;
    els.mapLegend.innerHTML = days
      .map(function (day) {
        return (
          '<span class="map-legend__item"><i class="map-legend__dot" style="background:' + day.color +
          '"></i>Day ' + day.no + "</span>"
        );
      })
      .join("");
  }

  function renderMapList(days, tab) {
    if (!els.mapList) return;
    var visible = days.filter(function (day) {
      return !tab || day.no === tab;
    });
    if (!visible.length) {
      els.mapList.innerHTML = '<p class="map-list__empty">当前范围没有景点</p>';
      return;
    }
    els.mapList.innerHTML = visible
      .map(function (day) {
        var rows = day.points
          .map(function (point, index) {
            return (
              '<button type="button" class="map-list__row" data-map-day="' + day.no + '" data-map-idx="' + index + '">' +
              '<span class="map-list__no" style="background:' + day.color + '">' + (index + 1) + "</span>" +
              '<span class="map-list__body"><b>' + escapeHtml(point.name) + "</b><small>" +
              formatDuration(point.duration) + " · " + formatMoney(point.cost) + "</small></span></button>"
            );
          })
          .join("");
        return (
          '<section class="map-list__group"><h3><i style="background:' + day.color + '"></i>Day ' + day.no +
          '<span>' + day.points.length + " 个景点</span></h3>" + rows + "</section>"
        );
      })
      .join("");
  }

  function hideMapSpotCard() {
    if (!els.mapPopup) return;
    els.mapPopup.hidden = true;
    els.mapPopup.innerHTML = "";
  }

  function showMapSpotCard(spot, dayNo, clientX, clientY) {
    if (!els.mapPopup || !els.mapCanvas || !spot) return;
    var rect = els.mapCanvas.getBoundingClientRect();
    var tags = (spot.tags || [])
      .slice(0, 3)
      .map(function (tag) {
        return '<span class="map-popup__tag">' + escapeHtml(tag) + "</span>";
      })
      .join("");

    els.mapPopup.innerHTML =
      '<button type="button" class="map-popup__close" data-map-popup-close aria-label="关闭景点卡片">' +
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4 4 12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button>' +
      '<span class="map-popup__day">Day ' + dayNo + " · 第 " + (spot.seq || 1) + " 站</span>" +
      "<h3>" + escapeHtml(spot.name) + "</h3>" +
      (tags ? '<div class="map-popup__tags">' + tags + "</div>" : "") +
      '<div class="map-popup__meta"><span>建议游玩 <b>' + formatDuration(spot.duration) +
      "</b></span><span>门票 <b>" + formatMoney(spot.cost) + "</b></span></div>" +
      '<p class="map-popup__tips">' + escapeHtml(spot.tips || "暂无避坑贴士") + "</p>";

    els.mapPopup.hidden = false;
    var width = 244;
    var height = Math.min(240, els.mapPopup.offsetHeight || 200);
    var left = clampNumber(clientX - rect.left + 16, 10, Math.max(10, rect.width - width - 10));
    var top = clampNumber(clientY - rect.top + 14, 10, Math.max(10, rect.height - height - 10));
    els.mapPopup.style.width = width + "px";
    els.mapPopup.style.left = left + "px";
    els.mapPopup.style.top = top + "px";
  }

  function clampNumber(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function renderMapView(trip, planKey, tab) {
    if (!trip || !window.TMMap) return;
    planKey = planKey === "planA" ? "planA" : "planB";
    tab = Number(tab) || 0;

    if (state.currentTrip !== trip) {
      state.currentTrip = trip;
      state.libraryMap = indexLibrary(findCitySpots(trip.city));
      state.legs = { planA: {}, planB: {} };
      state.routeOverrides = {};
    }
    state.mapTrip = trip;
    state.mapPlanKey = planKey;

    var days = planMapDays(planKey, trip);
    if (tab < 0 || tab > days.length) tab = 0;
    state.mapTab = tab;

    var totalSpots = days.reduce(function (sum, day) {
      return sum + day.points.length;
    }, 0);

    if (els.mapBackLink) els.mapBackLink.href = "#/result/" + trip.id;
    if (els.mapTitle) els.mapTitle.textContent = trip.city + " · 行程地图";
    if (els.mapMeta) {
      els.mapMeta.innerHTML =
        '<span class="meta-chip">' +
        (planKey === "planA" ? "方案 A · 原始忠实方案" : "方案 B · AI 优化方案") +
        '</span><span class="meta-chip">' + days.length +
        ' 天</span><span class="meta-chip">' + totalSpots + " 个景点</span>";
    }

    renderMapTabs(days, tab, planKey);
    renderMapLegend(days);
    hideMapSpotCard();

    if (state.mapCtrl && state.mapCtrl.destroy) state.mapCtrl.destroy();
    state.mapCtrl = TMMap.createDetail(els.mapHost, {
      days: days,
      tab: tab,
      routeOnly: state.mapRouteOnly,
      onSpot: showMapSpotCard,
      onBlank: hideMapSpotCard,
    });

    renderMapList(days, tab);

    var hasList = !!state.mapListOpen;
    if (els.mapShell) els.mapShell.classList.toggle("has-list", hasList);
    if (els.mapList) els.mapList.hidden = !hasList;
    if (els.mapListBtn) {
      els.mapListBtn.classList.toggle("is-active", hasList);
      els.mapListBtn.setAttribute("aria-pressed", hasList ? "true" : "false");
    }
    if (els.mapRouteBtn) {
      els.mapRouteBtn.classList.toggle("is-active", !!state.mapRouteOnly);
      els.mapRouteBtn.setAttribute("aria-pressed", state.mapRouteOnly ? "true" : "false");
    }
  }

  function readPlanFromDom(planKey) {
    var trip = state.currentTrip;
    var isA = planKey === "planA";
    var host = isA ? els.planADays : els.planBDays;
    var original = trip[planKey];

    var byName = {};
    // 优先用本方案原有对象，其次借另一套方案的同名景点（深拷贝，避免两套方案共用同一个引用）
    [original, isA ? trip.planB : trip.planA].forEach(function (plan, planIdx) {
      ((plan && plan.days) || []).forEach(function (day) {
        (day.spots || []).forEach(function (spot) {
          if (byName[spot.name]) return;
          byName[spot.name] = planIdx === 0 ? spot : JSON.parse(JSON.stringify(spot));
        });
      });
    });

    /** 从其他景点池拖进方案的景点：原方案里没有，用景点库补全 */
    function spotFromCard(card) {
      var name = card.dataset.spot;
      if (byName[name]) return byName[name];
      var lib = state.libraryMap[name];
      if (lib) {
        byName[name] = {
          name: lib.name,
          duration: Number(lib.duration) || 1,
          cost: Number(lib.cost) || 0,
          tags: Array.isArray(lib.tags) ? lib.tags.slice() : ["打卡"],
          tips: lib.tips || "",
          foodNearby: lib.foodNearby || "",
        };
        return byName[name];
      }
      var duration = Number(card.dataset.duration) || 1;
      var cost = Number(card.dataset.cost) || 0;
      byName[name] = {
        name: name,
        duration: duration,
        cost: cost,
        tags: ["打卡"],
        tips: "",
        foodNearby: "",
      };
      return byName[name];
    }

    var days = $$(".day", host).map(function (dayEl, index) {
      var spots = $$(".spot", dayEl)
        .map(spotFromCard)
        .filter(Boolean);
      return { dayNo: index + 1, spots: spots };
    });

    return {
      name: original.name,
      risk: original.risk,
      days: days,
    };
  }

  /* ------------------------------------------------------------------------
     交通路线与时间轴
     - 每个景点之间给出多方案（公交/地铁/步行/骑行/打车）
     - 全局偏好：时间最短 / 价格最低；单段可手动换方案
     - 每天给出「最早出发时间 · 预计最晚结束时间」，含通勤与游玩时长
     ------------------------------------------------------------------------ */

  var MUSEUM_RE = /博物馆|博物院|美术馆|纪念馆|科技馆|展览馆|图书馆|文化馆/;

  var MODE_ICONS = {
    transit:
      '<svg viewBox="0 0 14 14" aria-hidden="true"><rect x="2" y="1.6" width="10" height="8" rx="2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M2 6h10M5 9.6 3.8 12M9 9.6 10.2 12" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
    walk:
      '<svg viewBox="0 0 14 14" aria-hidden="true"><circle cx="7.5" cy="2.4" r="1.4" fill="currentColor"/><path d="M7 4.6 5.4 6.4l1 2.4-1 3.4M7 4.6l2 1.6 1.6.6M6.4 8.8l2 .6.8 2.8M5.4 6.4 3.6 7.4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    ride:
      '<svg viewBox="0 0 14 14" aria-hidden="true"><circle cx="3.6" cy="10" r="2.2" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="10.4" cy="10" r="2.2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M3.6 10 6 5h2.6M6 5 5 3.2h1.6M8.6 5l1.8 5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    taxi:
      '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3 6.5 4.2 3.4A1.4 1.4 0 0 1 5.5 2.5h3a1.4 1.4 0 0 1 1.3.9L11 6.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><rect x="1.8" y="6.5" width="10.4" height="4.4" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="4.4" cy="8.7" r=".8" fill="currentColor"/><circle cx="9.6" cy="8.7" r=".8" fill="currentColor"/></svg>',
  };

  function syncRoutePrefsUI() {
    els.startHourSelect.value = fmtTime(Math.round(state.routePrefs.startHour * 60));
    $$(".seg__item", els.routeModeGroup).forEach(function (btn) {
      var active = btn.dataset.mode === state.routePrefs.mode;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    els.routeSourceHint.textContent = window.TMAmap && TMAmap.isConfigured()
      ? "路线数据：高德地图实时规划（已缓存本机）"
      : "路线数据：本地通用估算 · 在首页配置高德 Key 后显示实时多方案";
    // 同步节奏默认起止时间到每日独立输入（旧行程缺字段时补齐）
    var trip = state.currentTrip;
    if (trip) {
      var win = paceDefaults(trip);
      var created = false;
      if (!trip.departHours) {
        trip.departHours = { planA: {}, planB: {} };
        ["planA", "planB"].forEach(function (pk) {
          (trip[pk].days || []).forEach(function (d, i) {
            trip.departHours[pk][i + 1] = win.start;
          });
        });
        created = true;
      }
      if (!trip.endHours) {
        trip.endHours = { planA: {}, planB: {} };
        ["planA", "planB"].forEach(function (pk) {
          (trip[pk].days || []).forEach(function (d, i) {
            trip.endHours[pk][i + 1] = win.end;
          });
        });
        created = true;
      }
      if (created) {
        TMStorage.updateTrip(trip.id, {
          departHours: trip.departHours,
          endHours: trip.endHours,
        });
      }
    }
  }

  /** 把某个出发时间（分钟）写到两套方案的每一天 */
  function applyDepartToAll(minutes) {
    var trip = state.currentTrip;
    if (!trip || isViewOnly()) return;
    var min = toDepartMinutes(minutes, Math.round(state.routePrefs.startHour * 60));
    trip.departHours = trip.departHours || { planA: {}, planB: {} };
    ["planA", "planB"].forEach(function (pk) {
      trip.departHours[pk] = trip.departHours[pk] || {};
      (trip[pk].days || []).forEach(function (d, i) {
        trip.departHours[pk][i + 1] = min;
      });
    });
    TMStorage.updateTrip(trip.id, { departHours: trip.departHours });
    // 重新渲染两套方案的每一天（让每天输入框跟着变）
    ["planA", "planB"].forEach(function (pk) {
      var host = pk === "planA" ? els.planADays : els.planBDays;
      $$("input[data-day-depart]", host).forEach(function (input) {
        input.value = fmtTime(min);
      });
    });
    refreshSchedulesLocal();
    flashSaved();
  }

  function optionKey(option) {
    return option.mode + "|" + (option.tag || "");
  }

  function chosenOption(leg) {
    var key = state.routeOverrides[leg.from + ">" + leg.to];
    if (key) {
      var hit = leg.options.filter(function (op) {
        return optionKey(op) === key;
      })[0];
      if (hit) return hit;
    }
    return TMAmap.pickBest(leg.options, state.routePrefs.mode);
  }

  function costText(option) {
    return option.cost > 0 ? "¥" + option.cost : "免费";
  }

  function legSummaryHtml(leg, chosen) {
    return (
      '<span class="transit__icon transit__icon--' + escapeHtml(chosen.mode) + '">' +
      (MODE_ICONS[chosen.mode] || MODE_ICONS.transit) +
      "</span>" +
      '<span class="transit__summary"><b>' + escapeHtml(chosen.label) + "</b> · " +
      chosen.timeMin + " 分钟" +
      (chosen.distanceKm ? " · " + chosen.distanceKm + " 公里" : "") +
      " · " + costText(chosen) +
      (chosen.desc ? '<em class="transit__desc">' + escapeHtml(chosen.desc) + "</em>" : "") +
      "</span>" +
      (leg.real ? "" : '<span class="transit__est" title="未配置高德 Key 或查询失败，展示同城通用估算">估算</span>') +
      (leg.options.length > 1
        ? '<button type="button" class="transit__more" data-leg-toggle>换方案</button>'
        : "")
    );
  }

  function legOptionsHtml(leg, legId, chosen) {
    if (leg.options.length < 2) return "";
    var name = "leg-" + legId.replace(/\|/g, "-");
    var items = leg.options
      .map(function (op) {
        return (
          '<label class="transit__option">' +
          '<input type="radio" name="' + name + '" data-opt-key="' + escapeHtml(optionKey(op)) + '"' +
          (optionKey(op) === optionKey(chosen) ? " checked" : "") +
          " />" +
          "<span><b>" + escapeHtml(op.label) + "</b> · " + op.timeMin + " 分钟 · " + costText(op) +
          (op.desc ? "<em>" + escapeHtml(op.desc) + "</em>" : "") +
          "</span></label>"
        );
      })
      .join("");
    return '<div class="transit__options" hidden>' + items + "</div>";
  }

  function renderLegElement(legEl, leg, legId, forceFull) {
    var chosen = chosenOption(leg);
    if (!chosen) return;
    var main = $(".transit__main", legEl);
    if (legEl.dataset.rendered === "1" && !forceFull) {
      if (main) main.innerHTML = legSummaryHtml(leg, chosen);
      // 同步选中态
      $$("input[data-opt-key]", legEl).forEach(function (input) {
        input.checked = input.dataset.optKey === optionKey(chosen);
      });
      return;
    }
    legEl.innerHTML =
      '<div class="transit__main">' + legSummaryHtml(leg, chosen) + "</div>" +
      legOptionsHtml(leg, legId, chosen);
    legEl.dataset.rendered = "1";
  }

  /** 将已就绪的路线数据渲染到某一天的 DOM，并计算时间轴 */
  function applyDaySchedule(planKey, dayIndex) {
    var trip = state.currentTrip;
    if (!trip) return;
    var plan = trip[planKey];
    var day = plan && plan.days[dayIndex];
    if (!day || !day.spots.length) return;

    var host = planKey === "planA" ? els.planADays : els.planBDays;
    var dayEl = $$(".day", host)[dayIndex];
    if (!dayEl) return;

    var legsStore = state.legs[planKey] || {};
    // 当天独立出发时间（分钟），没有则回退全局偏好
    var depMin = departMinutes(trip, planKey, dayIndex + 1);
    var cursor = depMin;
    var chips = $$("[data-timechip]", dayEl);
    var museumLate = [];
    var allReady = true;

    day.spots.forEach(function (spot, index) {
      var start = cursor;
      var end = cursor + (Number(spot.duration) || 0) * 60;
      var chip = chips[index];
      if (chip) {
        var late = MUSEUM_RE.test(spot.name) && end > 17 * 60;
        chip.textContent = fmtTime(start) + "–" + fmtTime(end);
        chip.hidden = false;
        chip.classList.toggle("is-warn", late);
        if (late) {
          chip.title = "该类场馆通常 17:00 前后停止入场，当前排期偏晚";
          museumLate.push(spot.name);
        }
      }
      cursor = end;
      if (index < day.spots.length - 1) {
        var leg = legsStore[dayIndex + "-" + index];
        if (!leg) {
          // 路线还没返回/刚拖入新景点：按两景点真实坐标估算，保证时间轴立刻更新
          allReady = false;
          leg = {
            from: spot.name,
            to: day.spots[index + 1].name,
            options: window.TMAmap
              ? TMAmap.estimateLegOptions(spotGeo(spot), spotGeo(day.spots[index + 1]))
              : [{ mode: "transit", label: "公交/地铁", timeMin: 30, cost: 2 }],
            real: false,
          };
        }
        var legEl = $('[data-leg="' + planKey + "|" + dayIndex + "|" + index + '"]', dayEl);
        if (legEl) {
          renderLegElement(legEl, leg, planKey + "|" + dayIndex + "|" + index, false);
        }
        var chosen = chosenOption(leg);
        if (chosen) cursor += chosen.timeMin;
      }
    });

    var scheduleEl = $("[data-schedule]", dayEl);
    if (scheduleEl) {
      var dayEnd = cursor;
      var limit = endMinutes(trip, planKey, dayIndex + 1);
      var text = fmtTime(depMin) + " 出发 · 预计 " + fmtTime(dayEnd) + " 结束（含通勤" + (allReady ? "" : "估算") + "）";
      var warn = false;
      if (museumLate.length) {
        text += " · 「" + museumLate[0] + "」或已闭馆";
        warn = true;
      }
      if (dayEnd > limit) {
        text += " · 超出当日结束时间 " + fmtTime(limit) + "，可删减景点或调整起止时间";
        warn = true;
      }
      scheduleEl.textContent = text;
      scheduleEl.classList.toggle("is-warn", warn);
      scheduleEl.hidden = false;
    }

    // 通勤数据到位后，总花费 / 总时长随交通方式实时更新
    updatePlanStats(planKey);
  }

  function scheduleDayLegs(trip, planKey, day, dayIndex, configured, myToken) {
    var legsStore = state.legs[planKey];
    var spots = day.spots;
    if (!spots || spots.length < 2) return Promise.resolve();

    var chain = Promise.resolve();
    var _loop = function (legIndex) {
      chain = chain.then(function () {
        if (state.schedToken[planKey] !== myToken) return Promise.reject({ stale: true });
        var from = spots[legIndex].name;
        var to = spots[legIndex + 1].name;
        var key = dayIndex + "-" + legIndex;
        if (legsStore[key]) return;

        function useEstimate() {
          legsStore[key] = {
            from: from,
            to: to,
            options: TMAmap.estimateLegOptions(spotGeo(spots[legIndex]), spotGeo(spots[legIndex + 1])),
            real: false,
          };
        }

        if (!configured) {
          useEstimate();
          return;
        }
        return Promise.all([
          TMAmap.getSpotGeo(trip.city, from),
          TMAmap.getSpotGeo(trip.city, to),
        ])
          .then(function (geos) {
            if (!geos[0] || !geos[1]) {
              useEstimate();
              return;
            }
            return TMAmap.planLegRoutes(trip.city, geos[0], geos[1]).then(function (res) {
              legsStore[key] = { from: from, to: to, options: res.options, real: res.real };
            });
          })
          .catch(function () {
            useEstimate();
          });
      });
    };
    for (var i = 0; i < spots.length - 1; i += 1) _loop(i);
    return chain;
  }

  /** 通勤/道路折线到位后，刷新缩略图与（若正在查看）详情地图 */
  function refreshMapsAfterLegs(planKey) {
    var trip = state.currentTrip;
    if (!trip) return;
    renderPlanMap(planKey, trip);
    if (state.mapTrip === trip && state.mapPlanKey === planKey) {
      renderMapView(trip, planKey, state.mapTab || 0);
    }
  }

  function schedulePlan(planKey) {
    var trip = state.currentTrip;
    if (!trip || !window.TMAmap) return;
    var myToken = ++state.schedToken[planKey];
    var configured = TMAmap.isConfigured();
    var plan = trip[planKey];

    var chain = Promise.resolve();
    plan.days.forEach(function (day, dayIndex) {
      chain = chain.then(function () {
        return scheduleDayLegs(trip, planKey, day, dayIndex, configured, myToken).then(function () {
          if (state.schedToken[planKey] !== myToken) return Promise.reject({ stale: true });
          applyDaySchedule(planKey, dayIndex);
        });
      });
    });
    chain
      .then(function () {
        if (state.schedToken[planKey] !== myToken) return;
        refreshMapsAfterLegs(planKey);
      })
      .catch(function (err) {
        if (err && err.stale) return; // 已被更新的渲染取代
        // 单个接口异常已在内部降级，这里兜底保持静默
      });
  }

  /** 出发时间 / 路线偏好变化：仅本地重算，不重新请求 */
  function refreshSchedulesLocal() {
    var trip = state.currentTrip;
    if (!trip) return;
    ["planA", "planB"].forEach(function (planKey) {
      var host = planKey === "planA" ? els.planADays : els.planBDays;
      $$(".transit", host).forEach(function (el) {
        el.dataset.rendered = "";
      });
      trip[planKey].days.forEach(function (day, dayIndex) {
        applyDaySchedule(planKey, dayIndex);
      });
    });
    syncRoutePrefsUI();
  }

  /* ------------------------------------------------------------------------
     高德配置
     ------------------------------------------------------------------------ */

  function updateAmapStatus() {
    if (window.TMAmap && TMAmap.isConfigured()) {
      els.amapStatus.textContent = "已配置 · 实景图 / 地址 / 实时多方案路线可用";
      els.amapStatus.classList.add("is-ready");
    } else {
      els.amapStatus.textContent = "未配置 · 交通路线与景点详情将使用本地估算";
      els.amapStatus.classList.remove("is-ready");
    }
  }

  function restoreAmapConfig() {
    els.amapKey.value = TMStorage.getAmapKey();
    els.amapSecurity.value = TMStorage.getAmapSecurity();
    updateAmapStatus();
  }

  function saveAmapConfig() {
    var key = els.amapKey.value.trim();
    var sec = els.amapSecurity.value.trim();
    if ((key && !sec) || (!key && sec)) {
      toast("高德 Key 与安全密钥需要同时填写", "error");
      return;
    }
    var ok = TMStorage.setAmapConfig(key, sec);
    TMAmap.reset();
    updateAmapStatus();
    toast(
      ok
        ? key
          ? "地图配置已保存，重新打开行程即可使用实时路线与实景图"
          : "已清除地图配置，将使用本地估算"
        : "保存失败，请检查浏览器隐私设置",
      ok ? "success" : "error"
    );
  }

  /* ------------------------------------------------------------------------
     景点详情弹层
     ------------------------------------------------------------------------ */

  function setSpotModalImg(photoUrl) {
    var img = els.spotModalImg;
    if (!photoUrl) return;
    img.onload = function () {
      img.hidden = false;
      els.spotModalPlaceholder.hidden = true;
    };
    img.onerror = function () {
      img.hidden = true;
      els.spotModalPlaceholder.hidden = false;
      els.spotModalImgNote.textContent = "实景图加载失败 · 当前为示意图";
    };
    img.src = photoUrl;
    img.alt = els.spotModalName.textContent + " 实景图";
  }

  function museumOpenNote() {
    return "暂无官方开放数据。一般规律：此类场馆多为周一闭馆、16:30–17:00 停止入场，出行前请核实";
  }

  function openSpotModal(spotName, opts) {
    var trip = state.currentTrip;
    if (!trip) return;
    var located = opts && opts.card ? locateSpot(opts.card) : null;
    var lib = state.libraryMap[spotName];
    if (!lib && located) {
      // 方案里可能出现景点库以外的名称：用卡片自身数据兜底，保证仍可改时长/金额
      var own = located.spot;
      lib = {
        name: own.name,
        tags: own.tags || [],
        duration: own.duration,
        cost: own.cost,
        tips: own.tips || "",
        foodNearby: own.foodNearby || "",
      };
    }
    if (!lib) return;
    var token = ++state.spotReqToken;
    var isMuseum = MUSEUM_RE.test(lib.name);
    var configured = window.TMAmap && TMAmap.isConfigured();

    state.modalSpot = located;
    state.modalLib = lib;
    state.modalFromPool = !located;
    setupSpotModalEdit(located, lib);

    els.spotModalName.textContent = lib.name;
    els.spotModalTags.innerHTML = (lib.tags || [])
      .map(function (tag) {
        return '<span class="tag tag--' + escapeHtml(tag) + '">' + escapeHtml(tag) + "</span>";
      })
      .join("");
    els.spotModalIntro.textContent =
      lib.name + "位于" + trip.city + "，是以「" + (lib.tags || []).join("、") +
      "」为特色的景点，建议游玩约 " + formatDuration(lib.duration) + "。" + (lib.tips || "");
    els.spotModalCost.textContent =
      Number(lib.cost) > 0 ? "约 ¥" + lib.cost + " / 人（本地景点库预估）" : "免费（以现场公示为准）";
    els.spotModalDuration.textContent = "约 " + formatDuration(lib.duration);
    els.spotModalTips.textContent = lib.tips || "暂无避坑贴士";
    els.spotModalFood.textContent = lib.foodNearby || "暂无推荐";
    els.spotModalTelRow.hidden = true;

    els.spotModalImg.hidden = true;
    els.spotModalImg.removeAttribute("src");
    els.spotModalPlaceholder.hidden = false;
    els.spotModalImgNote.textContent = "示意图 · 非实景照片";

    if (configured) {
      els.spotModalAddress.textContent = "正在向高德地图查询…";
      els.spotModalOpen.textContent = "正在向高德地图查询…";
      els.spotModalSrc.textContent = "数据来源：本地景点库；地址 / 开放信息 / 实景图来自高德地图 POI";
    } else {
      els.spotModalAddress.textContent = "未配置高德 Key，暂无法获取详细地址（可在首页「地图服务配置」中填写）";
      els.spotModalOpen.textContent = isMuseum
        ? museumOpenNote()
        : "暂无官方开放数据，建议出行前通过地图 App 核实当日开放状态";
      els.spotModalSrc.textContent = "数据来源：本地景点库（配置高德 Key 后可补充实景图 / 地址 / 开放信息）";
    }

    els.spotModal.hidden = false;
    document.body.style.overflow = "hidden";

    if (!configured) return;
    TMAmap.getSpotDetail(trip.city, lib.name).then(function (detail) {
      if (token !== state.spotReqToken || els.spotModal.hidden) return;
      if (!detail) {
        els.spotModalAddress.textContent = "高德地图未找到该景点，请核对名称或出行前自行查询";
        els.spotModalOpen.textContent = isMuseum
          ? museumOpenNote()
          : "暂无官方开放数据，建议出行前核实";
        els.spotModalSrc.textContent = "数据来源：本地景点库（高德未返回该景点详情）";
        return;
      }
      els.spotModalAddress.textContent = detail.address || "高德地图暂无该景点地址数据";
      els.spotModalOpen.textContent =
        detail.openTime || (isMuseum ? museumOpenNote() : "暂无官方开放数据，建议出行前核实当日开放状态");
      if (detail.tel) {
        els.spotModalTel.textContent = detail.tel;
        els.spotModalTelRow.hidden = false;
      }
      if (detail.bizCost != null) {
        els.spotModalCost.textContent +=
          "；高德参考消费 ¥" + Math.round(detail.bizCost) + " / 人";
      }
      if (detail.photos && detail.photos.length) {
        setSpotModalImg(detail.photos[0]);
      }
      els.spotModalSrc.textContent = "数据来源：本地景点库 + 高德地图 POI（已缓存本机）";
    });
  }

  function closeSpotModal() {
    state.spotReqToken += 1;
    state.modalSpot = null;
    state.modalLib = null;
    state.modalFromPool = false;
    els.spotModal.hidden = true;
    document.body.style.overflow = "";
  }

  /* ------------------------------------------------------------------------
     景点详情里的编辑区：改游玩时长 / 门票金额；其他景点则加入方案
     ------------------------------------------------------------------------ */

  /** 计算某天第 N 个景点的开始时刻（分钟），用于实时预览时间段 */
  function spotStartMinutes(trip, planKey, dayIndex, spotIndex) {
    var day = trip[planKey] && trip[planKey].days[dayIndex];
    if (!day) return departMinutes(trip, planKey, dayIndex + 1);
    var cursor = departMinutes(trip, planKey, dayIndex + 1);
    var legsStore = state.legs[planKey] || {};
    for (var i = 0; i < spotIndex; i += 1) {
      cursor += Math.round((Number(day.spots[i] && day.spots[i].duration) || 0) * 60);
      var leg = legsStore[dayIndex + "-" + i];
      var opt = leg
        ? chosenOption(leg)
        : (window.TMAmap ? TMAmap.estimateLegTime(spotGeo(day.spots[i]), spotGeo(day.spots[i + 1])) : { timeMin: 30 });
      cursor += Number(opt && opt.timeMin) || 30;
    }
    return cursor;
  }

  function setupSpotModalEdit(located, lib) {
    var editable = !isViewOnly();
    if (els.spotModalEdit) els.spotModalEdit.hidden = !(editable && located);
    // 方案内 / 其他景点池的详情都支持「加入指定方案 / 天数 / 位置」
    if (els.spotModalAdd) els.spotModalAdd.hidden = !editable;
    if (editable && located) {
      var totalMin = Math.round((Number(located.spot.duration) || 0) * 60);
      els.spotEditHours.value = String(Math.floor(totalMin / 60));
      els.spotEditMinutes.value = String(totalMin % 60);
      els.spotEditCost.value = String(Math.round(Number(located.spot.cost) || 0));
      updateSpotEditRange();
    }
    if (editable) {
      fillAddPlanSelect(located ? { planKey: located.planKey, dayIndex: located.dayIndex } : null);
    }
  }

  function updateSpotEditRange() {
    var located = state.modalSpot;
    if (!located || !state.currentTrip || !els.spotEditRange) return;
    var h = Math.max(0, Math.floor(Number(els.spotEditHours.value) || 0));
    var m = Math.min(59, Math.max(0, Math.round(Number(els.spotEditMinutes.value) || 0)));
    var totalMin = h * 60 + m;
    if (totalMin <= 0) {
      els.spotEditRange.textContent = "游玩时长需大于 0 分钟";
      return;
    }
    var start = spotStartMinutes(state.currentTrip, located.planKey, located.dayIndex, located.spotIndex);
    els.spotEditRange.textContent =
      "保存后时间段：" + fmtTime(start) + "–" + fmtTime(start + totalMin) +
      "（" + formatDuration(totalMin / 60) + "）";
  }

  function saveSpotEdit() {
    var located = state.modalSpot;
    if (!located || isViewOnly()) return;
    var h = Math.max(0, Math.floor(Number(els.spotEditHours.value) || 0));
    var m = Math.min(59, Math.max(0, Math.round(Number(els.spotEditMinutes.value) || 0)));
    var totalMin = h * 60 + m;
    if (totalMin <= 0) {
      toast("游玩时长需大于 0 分钟", "error", 2200);
      return;
    }
    var cost = Math.max(0, Math.round(Number(els.spotEditCost.value) || 0));
    var trip = state.currentTrip;
    pushUndo();
    located.spot.duration = totalMin / 60;
    located.spot.cost = cost;
    trip.userEdited = true;
    TMStorage.updateTrip(trip.id, { planA: trip.planA, planB: trip.planB, userEdited: true });
    flashSaved();
    var pk = located.planKey;
    closeSpotModal();
    renderPlan(pk, trip);
    if (!state.readonly) initDrag(trip);
    refreshSchedulesLocal();
    renderRisk(trip);
    toast(
      "已更新「" + located.spot.name + "」：游玩 " + formatDuration(located.spot.duration) + "，门票 ¥" + cost,
      "success",
      2600
    );
  }

  function fillAddPlanSelect(prefill) {
    var trip = state.currentTrip;
    if (!trip) return;
    var defaults = prefill && prefill.planKey ? prefill : null;
    if (defaults) els.spotAddPlan.value = defaults.planKey;
    var planKey = els.spotAddPlan.value === "planB" ? "planB" : "planA";
    var days = (trip[planKey] && trip[planKey].days) || [];
    var keep = defaults ? String(defaults.dayIndex || 0) : els.spotAddDay.value;
    els.spotAddDay.innerHTML = days.length
      ? days.map(function (d, i) {
          return '<option value="' + i + '">第 ' + (i + 1) + ' 天</option>';
        }).join("")
      : '<option value="0">第 1 天</option>';
    if (keep !== "" && days[Number(keep)]) els.spotAddDay.value = keep;
    fillAddPosSelect();
  }

  function fillAddPosSelect() {
    var trip = state.currentTrip;
    if (!trip) return;
    var planKey = els.spotAddPlan.value === "planB" ? "planB" : "planA";
    var dayIndex = Number(els.spotAddDay.value) || 0;
    var day = trip[planKey] && trip[planKey].days[dayIndex];
    var spots = (day && day.spots) || [];
    var html = '<option value="end">放到当天最后</option>';
    spots.forEach(function (s, i) {
      html += '<option value="before:' + i + '">放在「' + escapeHtml(s.name) + '」前面</option>';
      html += '<option value="after:' + i + '">放在「' + escapeHtml(s.name) + '」后面</option>';
    });
    els.spotAddPos.innerHTML = html;
  }

  function addSpotToPlan() {
    var trip = state.currentTrip;
    var lib = state.modalLib;
    if (!trip || !lib || isViewOnly()) return;
    var planKey = els.spotAddPlan.value === "planB" ? "planB" : "planA";
    var dayIndex = Number(els.spotAddDay.value) || 0;
    var day = trip[planKey].days[dayIndex];
    if (!day) return;
    var exists = (day.spots || []).some(function (s) { return s.name === lib.name; });
    if (exists) {
      toast(
        "「" + lib.name + "」已在" + (planKey === "planA" ? "方案 A" : "方案 B") +
          "第 " + (dayIndex + 1) + " 天中，无需重复加入",
        "info",
        3000
      );
      return;
    }
    var pos = els.spotAddPos.value || "end";
    var idx = day.spots.length;
    if (pos.indexOf("before:") === 0) idx = Number(pos.split(":")[1]);
    else if (pos.indexOf("after:") === 0) idx = Number(pos.split(":")[1]) + 1;

    pushUndo();
    day.spots.splice(idx, 0, {
      name: lib.name,
      duration: Number(lib.duration) || 1,
      cost: Number(lib.cost) || 0,
      tags: Array.isArray(lib.tags) ? lib.tags.slice() : ["打卡"],
      tips: lib.tips || "",
      foodNearby: lib.foodNearby || "",
    });
    trip.userEdited = true;
    TMStorage.updateTrip(trip.id, { planA: trip.planA, planB: trip.planB, userEdited: true });
    flashSaved();
    state.legs[planKey] = {};
    closeSpotModal();
    renderPlan(planKey, trip);
    initDrag(trip);
    renderOtherSpots();
    refreshSchedulesLocal();
    renderRisk(trip);
    schedulePlan(planKey);
    toast(
      "已把「" + lib.name + "」加入方案 " + (planKey === "planA" ? "A" : "B") + " 第 " + (dayIndex + 1) + " 天",
      "success",
      2600
    );
  }

  /* ------------------------------------------------------------------------
     统计明细弹层：总花费 / 总时长 / 景点数量
     ------------------------------------------------------------------------ */

  function openStatModal(planKey, type) {
    var trip = state.currentTrip;
    if (!trip || !els.statModal) return;
    var plan = trip[planKey];
    if (!plan) return;
    var info = budgetInfo(trip);
    var meal = mealPerDay(info.perDay);
    var legsStore = state.legs[planKey] || {};

    var days = [];
    var sum = { cost: 0, ticket: 0, transit: 0, meal: 0, play: 0, transitMin: 0, spots: 0 };

    (plan.days || []).forEach(function (day, di) {
      var cursor = departMinutes(trip, planKey, di + 1);
      var entries = [];
      var dayCost = 0;
      var dayPlay = 0;
      var dayTransitMin = 0;
      var dayTransitCost = 0;
      var spots = day.spots || [];

      spots.forEach(function (spot, si) {
        var dur = Math.round((Number(spot.duration) || 0) * 60);
        var cost = Number(spot.cost) || 0;
        entries.push({
          kind: "spot",
          label: spot.name,
          start: cursor,
          end: cursor + dur,
          minutes: dur,
          cost: cost,
        });
        cursor += dur;
        dayCost += cost;
        dayPlay += dur;
        sum.spots += 1;

        if (si < spots.length - 1) {
          var leg = legsStore[di + "-" + si];
          var opt = leg
            ? chosenOption(leg)
            : (window.TMAmap ? TMAmap.estimateLegTime(spotGeo(spot), spotGeo(spots[si + 1])) : { label: "公交/地铁", timeMin: 30, cost: 2 });
          var tMin = Number(opt && opt.timeMin) || 30;
          var tCost = Number(opt && opt.cost) || 0;
          entries.push({
            kind: "leg",
            label: "通勤 " + spot.name + " → " + spots[si + 1].name +
              "（" + ((opt && opt.label) || "公交/地铁") + "）",
            start: cursor,
            end: cursor + tMin,
            minutes: tMin,
            cost: tCost,
            estimated: !leg,
          });
          cursor += tMin;
          dayCost += tCost;
          dayTransitMin += tMin;
          dayTransitCost += tCost;
        }
      });

      if (meal > 0) {
        entries.push({
          kind: "meal",
          label: "餐饮基准（按每天预算 " + Math.round(info.perDay) + " 元的 42% 估算）",
          minutes: 0,
          cost: meal,
        });
        dayCost += meal;
      }

      sum.ticket += dayCost - dayTransitCost - meal;
      sum.transit += dayTransitCost;
      sum.play += dayPlay;
      sum.transitMin += dayTransitMin;
      sum.cost += dayCost;

      days.push({
        dayNo: di + 1,
        depart: departMinutes(trip, planKey, di + 1),
        end: cursor,
        entries: entries,
        cost: dayCost,
        play: dayPlay,
        transitMin: dayTransitMin,
      });
    });
    sum.meal = meal * ((plan.days || []).length);

    var titles = { cost: "费用明细", time: "时间明细", spots: "景点清单" };
    els.statModalTitle.textContent = "方案 " + (planKey === "planA" ? "A" : "B") + " · " + (titles[type] || "明细");

    if (type === "cost") {
      els.statModalSummary.textContent =
        "合计 " + formatMoney(sum.cost) +
        "（门票 " + formatMoney(sum.ticket) +
        " + 通勤 " + formatMoney(sum.transit) +
        " + 餐饮基准 " + formatMoney(sum.meal) + "）";
    } else if (type === "time") {
      els.statModalSummary.textContent =
        "游玩 " + formatDuration(sum.play / 60) +
        " + 通勤 " + formatDuration(sum.transitMin / 60) +
        " = 共 " + formatDuration((sum.play + sum.transitMin) / 60);
    } else {
      els.statModalSummary.textContent =
        "共 " + sum.spots + " 个景点，按天与到访先后排列";
    }

    els.statModalBody.innerHTML = days.map(function (day) {
      var rows = day.entries.filter(function (e) {
        return type !== "spots" || e.kind === "spot";
      }).map(function (e) {
        var timeText = e.start != null
          ? fmtTime(e.start) + "–" + fmtTime(e.end)
          : "";
        var right;
        if (type === "cost") right = formatMoney(e.cost);
        else if (type === "time") right = e.kind === "meal" ? "" : formatDuration(e.minutes / 60);
        else right = formatMoney(e.cost);
        return (
          '<li class="stat-row stat-row--' + e.kind + '">' +
          '<span class="stat-row__time">' + (timeText || "—") + "</span>" +
          '<span class="stat-row__label">' + escapeHtml(e.label) +
          (e.estimated ? '<em class="stat-row__tag">估算</em>' : "") + "</span>" +
          (right ? '<b class="stat-row__value">' + right + "</b>" : "") +
          "</li>"
        );
      }).join("");

      var headRight;
      if (type === "cost") headRight = "当天合计 " + formatMoney(day.cost);
      else if (type === "time") {
        headRight = "游玩 " + formatDuration(day.play / 60) +
          " + 通勤 " + formatDuration(day.transitMin / 60) +
          " = " + formatDuration((day.play + day.transitMin) / 60);
      } else {
        headRight = day.entries.filter(function (e) { return e.kind === "spot"; }).length + " 个景点";
      }

      return (
        '<div class="stat-day">' +
        '<div class="stat-day__head"><span>第 ' + day.dayNo + " 天 · " + fmtTime(day.depart) + " 出发</span><b>" + headRight + "</b></div>" +
        "<ul class=\"stat-list\">" + rows + "</ul></div>"
      );
    }).join("");

    els.statModal.hidden = false;
    document.body.style.overflow = "hidden";
  }

  function closeStatModal() {
    if (!els.statModal) return;
    els.statModal.hidden = true;
    document.body.style.overflow = "";
  }

  /* ------------------------------------------------------------------------
     调整需求：行程创建后修改预算 / 偏好 / 节奏，并重新生成两套方案
     ------------------------------------------------------------------------ */

  function openEditReqModal() {
    var trip = state.currentTrip;
    if (!trip) return;
    if (state.readonly) {
      toast("只读分享视图不能修改需求", "info");
      return;
    }
    if (state.locked) {
      toast("已锁定，请先解锁再调整需求", "info");
      return;
    }
    els.editBudgetInput.value = String(budgetInfo(trip).perDay || "");
    $$('input[type="checkbox"]', els.editTagGroup).forEach(function (input) {
      input.checked = (trip.tags || []).indexOf(input.value) > -1;
    });
    $$('input[name="editPace"]', els.editPaceGroup).forEach(function (input) {
      input.checked = input.value === trip.pace;
    });
    els.editReqHint.textContent = "";
    els.editReqModal.hidden = false;
    document.body.style.overflow = "hidden";
  }

  function closeEditReqModal() {
    els.editReqModal.hidden = true;
    document.body.style.overflow = "";
  }

  function submitEditReq() {
    var trip = state.currentTrip;
    if (!trip || isViewOnly()) return;

    var budget = Number(els.editBudgetInput.value);
    var tags = $$('input[type="checkbox"]:checked', els.editTagGroup).map(function (input) {
      return input.value;
    });
    var paceInput = $('input[name="editPace"]:checked', els.editPaceGroup);
    var pace = paceInput ? paceInput.value : trip.pace;

    var message = "";
    if (!(budget > 0) || !isFinite(budget)) message = "人均每天预算需大于 0";
    else if (!tags.length) message = "请至少选择一项出行偏好";
    else if (!pace) message = "请选择出行节奏";
    if (message) {
      els.editReqHint.textContent = message;
      return;
    }

    var form = {
      city: trip.city,
      days: Number(trip.days) || 1,
      budget: budget,
      tags: tags,
      pace: pace,
      note: trip.note || "",
    };
    var library = findCitySpots(form.city);
    if (!library.length) {
      els.editReqHint.textContent = "没有找到该城市的景点数据，请刷新页面重试";
      return;
    }

    closeEditReqModal();
    pushUndo();
    els.editReqSubmit.disabled = true;
    showLoading("正在按新需求重新生成", "读取景点库 → 约束大模型输出 → 前端校验结构", [
      "已更新预算 / 偏好 / 节奏",
      "正在重新生成原始忠实方案与 AI 优化方案",
      "正在校验景点名称与 JSON 结构",
    ]);

    var fallbackReason = "";
    TMLlm.generatePlans(form, library, getLlmConfig())
      .catch(function (err) {
        fallbackReason = TMLlm.describeError(err);
        return new Promise(function (resolve) {
          setTimeout(resolve, 380);
        }).then(function () {
          var demo = TMLlm.demoPlans(form, library);
          demo.usedDemo = true;
          return demo;
        });
      })
      .then(function (result) {
        hideLoading();
        if (!result || !result.planA || !result.planB) throw new Error("生成结果不完整");

        trip.budget = budget;
        trip.budgetMode = "perDay";
        trip.tags = tags.slice();
        var paceChanged = pace !== trip.pace;
        trip.pace = pace;
        // 节奏变了 → 全局时间重置为节奏默认；节奏没变 → 保留旧 paceWindow
        if (paceChanged || !trip.paceWindow) {
          var rule = (window.TMLlm && TMLlm.PACE_DEFAULTS && TMLlm.PACE_DEFAULTS[pace]) || { start: 7*60, end: 23*60 };
          trip.paceWindow = { start: rule.start, end: hasPreference(trip,"夜景") ? 23*60+59 : rule.end };
          trip.paceWindowManual = { start: false, end: false };
        }
        // 重新生成后按新节奏重置每日默认起止时间（用户仍可逐日再改）
        var win = paceDefaults(trip);
        trip.departHours = { planA: {}, planB: {} };
        trip.endHours = { planA: {}, planB: {} };
        [result.planA, result.planB].forEach(function (plan, pi) {
          var pk = pi === 0 ? "planA" : "planB";
          (plan.days || []).forEach(function (d, i) {
            trip.departHours[pk][i + 1] = win.start;
            trip.endHours[pk][i + 1] = win.end;
          });
        });
        trip.planA = result.planA;
        trip.planB = result.planB;
        trip.userEdited = false;
        applyPlanRisk(trip.planA, trip, "planA");
        applyPlanRisk(trip.planB, trip, "planB");

        TMStorage.updateTrip(trip.id, {
          budget: trip.budget,
          budgetMode: "perDay",
          tags: trip.tags,
          pace: trip.pace,
          paceWindow: trip.paceWindow,
          paceWindowManual: trip.paceWindowManual,
          planA: trip.planA,
          planB: trip.planB,
          departHours: trip.departHours,
          endHours: trip.endHours,
          userEdited: false,
        });

        renderResult(trip);
        flashSaved();

        if (fallbackReason) {
          toast("接口调用失败（" + fallbackReason + "），已使用本地演示模式重新生成。", "warn", 5200);
        } else if (result.usedDemo) {
          toast("已按新需求重新生成（本地演示模式）", "success", 3200);
        } else {
          toast("已按新需求重新生成两套方案", "success", 3200);
        }
        if (result.notice) toast(result.notice, "info", 4600);
      })
      .catch(function (err) {
        hideLoading();
        toast("重新生成失败：" + (err && err.message ? err.message : "未知错误"), "error");
      })
      .then(function () {
        els.editReqSubmit.disabled = false;
      });
  }

  /* ------------------------------------------------------------------------
     分享
     ------------------------------------------------------------------------ */

  function buildShareText(trip, planKey) {
    var info = budgetInfo(trip);
    var plan = trip[planKey];
    var lines = [
      "【TripMuse 行程】" + trip.city + " · " + trip.days + " 日游（" + (plan.name || "") + "）",
      "人均预算 ¥" + info.perDay + "/天，全程约 ¥" + info.total + " · 节奏：" + trip.pace,
    ];
    plan.days.forEach(function (day) {
      lines.push(
        "Day" + day.dayNo + "：" +
          day.spots
            .map(function (s) {
              return s.name;
            })
            .join(" → ")
      );
    });
    lines.push("—— 由 TripMuse · AI 市内行程搭子生成");
    return lines.join("\n");
  }

  function wrapCanvasText(ctx, text, x, y, maxWidth, lineHeight, maxLines) {
    var line = "";
    var lines = 0;
    for (var i = 0; i < text.length; i += 1) {
      var test = line + text[i];
      if (ctx.measureText(test).width > maxWidth && line) {
        lines += 1;
        if (lines >= maxLines) {
          ctx.fillText(line.slice(0, -1) + "…", x, y);
          return lines;
        }
        ctx.fillText(line, x, y);
        line = text[i];
        y += lineHeight;
      } else {
        line = test;
      }
    }
    if (line) {
      ctx.fillText(line, x, y);
      lines += 1;
    }
    return lines;
  }

  function drawShareCard(trip, planKey) {
    var canvas = els.shareCanvas;
    var ctx = canvas.getContext("2d");
    var W = canvas.width;
    var H = canvas.height;
    var info = budgetInfo(trip);
    var plan = trip[planKey];

    // 背景
    ctx.clearRect(0, 0, W, H);
    var headerGrad = ctx.createLinearGradient(0, 0, W, 200);
    headerGrad.addColorStop(0, "#3B82F6");
    headerGrad.addColorStop(1, "#2563EB");
    ctx.fillStyle = "#F8FAFC";
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = headerGrad;
    ctx.fillRect(0, 0, W, 190);
    ctx.fillStyle = "rgba(249,115,22,.9)";
    ctx.beginPath();
    ctx.arc(W - 60, 42, 60, 0, Math.PI * 2);
    ctx.fill();

    // 头部文案
    ctx.fillStyle = "rgba(255,255,255,.85)";
    ctx.font = "600 17px " + '"PingFang SC","Microsoft YaHei",sans-serif';
    ctx.fillText("TripMuse · AI 市内行程搭子", 36, 46);
    ctx.fillStyle = "#FFFFFF";
    ctx.font = "700 40px " + '"PingFang SC","Microsoft YaHei",sans-serif';
    ctx.fillText(trip.city + " · " + trip.days + " 日游", 36, 100);
    ctx.font = "400 17px " + '"PingFang SC","Microsoft YaHei",sans-serif';
    ctx.fillStyle = "rgba(255,255,255,.92)";
    ctx.fillText(
      (plan.name || "") + " ｜ 人均 ¥" + info.perDay + "/天 · 全程 ¥" + info.total + " ｜ " + trip.pace + "节奏",
      36,
      140
    );
    ctx.font = "400 14px " + '"PingFang SC","Microsoft YaHei",sans-serif';
    ctx.fillStyle = "rgba(255,255,255,.7)";
    ctx.fillText("生成于 " + trip.createTime, 36, 168);

    // 每天行程
    var y = 232;
    plan.days.slice(0, 7).forEach(function (day) {
      ctx.fillStyle = "#3B82F6";
      ctx.font = "700 18px " + '"PingFang SC","Microsoft YaHei",sans-serif';
      ctx.fillText("Day " + day.dayNo, 36, y);
      ctx.fillStyle = "#1E293B";
      ctx.font = "400 17px " + '"PingFang SC","Microsoft YaHei",sans-serif';
      var text = day.spots
        .map(function (s) {
          return s.name;
        })
        .join(" → ");
      var used = wrapCanvasText(ctx, text, 108, y, W - 108 - 36, 26, 2);
      y += Math.max(used, 1) * 26 + 22;
      ctx.strokeStyle = "#E2E8F0";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(36, y - 12);
      ctx.lineTo(W - 36, y - 12);
      ctx.stroke();
    });

    // 底部
    ctx.fillStyle = "#64748B";
    ctx.font = "400 14px " + '"PingFang SC","Microsoft YaHei",sans-serif';
    ctx.fillText("双方案对比 · 风险标注 · 可拖拽调整 ｜ 用 TripMuse 规划你的市内行程", 36, H - 34);
  }

  /* 分享链接：行程数据编码进 URL hash，打开即只读 / 可复制视图，不依赖任何二维码 */

  function encodeSharePayload(payload) {
    var json = JSON.stringify(payload);
    return btoa(unescape(encodeURIComponent(json)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  }

  function decodeSharePayload(str) {
    try {
      var b64 = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4) b64 += "=";
      return JSON.parse(decodeURIComponent(escape(atob(b64))));
    } catch (err) {
      return null;
    }
  }

  /**
   * 分享载荷：两套方案只存「景点名 + 时长 + 门票」，
   * 其余字段（贴士、附近美食、标签）从本机景点库按名称补齐。
   */
  function buildSharePayload(trip, mode) {
    function planKeys(plan) {
      return (plan.days || []).map(function (day) {
        return (day.spots || []).map(function (spot) {
          return [spot.name, Number(spot.duration) || 1, Number(spot.cost) || 0];
        });
      });
    }
    return {
      v: 1,
      m: mode === "edit" ? "edit" : "read",
      c: trip.city,
      d: Number(trip.days) || 1,
      bud: Number(trip.budget) || 0,
      bm: trip.budgetMode || "perDay",
      p: trip.pace || "均衡",
      t: trip.tags || [],
      n: trip.note || "",
      ct: trip.createTime || "",
      pa: planKeys(trip.planA),
      pb: planKeys(trip.planB),
    };
  }

  function buildTripFromPayload(payload) {
    if (!payload || !payload.c || !payload.pa) return null;
    var libMap = indexLibrary(findCitySpots(payload.c));

    function spotFrom(entry) {
      var name = entry[0];
      var lib = libMap[name] || {};
      return {
        name: name,
        duration: Number(entry[1]) || 1,
        cost: Number(entry[2]) || 0,
        tags: Array.isArray(lib.tags) ? lib.tags.slice() : ["打卡"],
        tips: lib.tips || "",
        foodNearby: lib.foodNearby || "",
      };
    }

    function planFrom(rows, name) {
      var days = (rows || [])
        .map(function (names, index) {
          return {
            dayNo: index + 1,
            spots: (names || []).map(spotFrom),
          };
        })
        .filter(function (day) {
          return day.spots.length > 0;
        });
      days.forEach(function (day, index) {
        day.dayNo = index + 1;
      });
      return { name: name, risk: "", days: days };
    }

    return {
      id: "shared-" + Date.now().toString(36),
      city: payload.c,
      days: Number(payload.d) || 1,
      budget: Number(payload.bud) || 0,
      budgetMode: payload.bm === "total" ? "total" : "perDay",
      pace: payload.p || "均衡",
      tags: Array.isArray(payload.t) ? payload.t : [],
      note: payload.n || "",
      createTime: payload.ct || "",
      planA: planFrom(payload.pa, "原始忠实方案"),
      planB: planFrom(payload.pb, "AI优化方案"),
      shared: true,
      sharedMode: payload.m,
      userEdited: false,
    };
  }

  function buildShareLink(trip, mode) {
    if (!/^https?:/i.test(location.href)) return "";
    var base = location.href.split("#")[0];
    return base + "#/shared/" + encodeSharePayload(buildSharePayload(trip, mode));
  }

  function showShareLink(mode) {
    var trip = state.currentTrip;
    if (!trip) return;
    var url = buildShareLink(trip, mode);
    if (!url) {
      toast("当前是本地文件页面，链接无法在他人设备打开；请使用「复制行程文本」或「保存分享图」", "warn", 5200);
      return;
    }
    els.shareLinkInput.value = url;
    els.shareLinkBox.hidden = false;
    els.shareLinkMode.textContent = mode === "read" ? "只读链接（对方只能查看）" : "可编辑链接（对方可复制到自己这里改）";
    copyText(url, mode === "read" ? "只读链接已复制" : "可编辑链接已复制");
  }

  function copyText(text, successMessage) {
    function legacyCopy() {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        toast(successMessage, "success");
      } catch (err) {
        toast("复制失败，请手动选择文本复制", "error");
      }
      document.body.removeChild(ta);
    }

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        toast(successMessage, "success");
      }, legacyCopy);
    } else {
      legacyCopy();
    }
  }

  function openSharePreview() {
    var url = els.shareLinkInput.value;
    if (!url) return;
    window.open(url, "_blank", "noopener");
  }

  function importSharedTrip() {
    var trip = state.currentTrip;
    if (!trip || !state.readonly) return;
    var copy = JSON.parse(JSON.stringify(trip));
    copy.id = "trip_" + Date.now().toString(36) + Math.floor(Math.random() * 1000);
    copy.createTime = TMStorage.formatTime(new Date());
    copy.shared = false;
    delete copy.sharedMode;
    copy.userEdited = false;
    var saved = TMStorage.saveTrip(copy);
    if (!saved) {
      toast("复制失败，请检查浏览器本地存储权限", "error");
      return;
    }
    toast("已复制到你的本地行程，可继续拖拽与微调", "success");
    location.hash = "#/result/" + copy.id;
  }

  function openShareModal() {
    var trip = state.currentTrip;
    if (!trip) return;
    $$(".seg__item", els.sharePlanGroup).forEach(function (btn) {
      var active = btn.dataset.sharePlan === state.sharePlan;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    drawShareCard(trip, state.sharePlan);
    els.shareLinkBox.hidden = true;
    els.shareLinkInput.value = "";
    els.shareModal.hidden = false;
    document.body.style.overflow = "hidden";
  }

  function closeShareModal() {
    els.shareModal.hidden = true;
    document.body.style.overflow = "";
  }

  function shareToQQ() {
    var trip = state.currentTrip;
    if (!trip) return;
    var url = buildShareLink(trip, "read");
    if (!url) {
      toast("本地文件页无法生成 QQ 可打开的链接，请使用「复制行程文本」或「保存分享图」", "warn", 4600);
      return;
    }
    var shareUrl =
      "https://connect.qq.com/widget/shareqq/index.html?url=" +
      encodeURIComponent(url) +
      "&title=" + encodeURIComponent("TripMuse 行程｜" + trip.city + trip.days + " 日游") +
      "&summary=" + encodeURIComponent(buildShareText(trip, state.sharePlan).slice(0, 200)) +
      "&site=TripMuse";
    window.open(shareUrl, "_blank", "noopener");
  }

  function copyShareText() {
    var trip = state.currentTrip;
    if (!trip) return;
    copyText(buildShareText(trip, state.sharePlan), "行程文本已复制，可直接粘贴到微信 / QQ");
  }

  function saveShareImage() {
    var trip = state.currentTrip;
    if (!trip) return;
    try {
      var a = document.createElement("a");
      a.href = els.shareCanvas.toDataURL("image/png");
      a.download =
        "TripMuse-" + trip.city + "-" + trip.days + "日-" +
        (state.sharePlan === "planA" ? "方案A" : "方案B") + ".png";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      toast("分享图已保存，可发送到微信好友 / 朋友圈", "success");
    } catch (err) {
      toast("保存失败，可尝试截图分享", "error");
    }
  }

  /* ------------------------------------------------------------------------
     账号：三种登录方式（手机号验证码 / 手机号密码 / 微信）
     ------------------------------------------------------------------------ */

  var AUTH_PANES = {
    choose: {
      title: "登录 / 注册",
      sub: "选择一种登录方式。同一手机号通过验证码或密码登录，使用的是同一个账号。",
    },
    otp: {
      title: "手机号验证码登录",
      sub: "获取 6 位短信验证码完成登录；未配置账号服务时，可先使用手机号 + 密码。",
    },
    password: {
      title: "手机号密码登录",
      sub: "首次使用该手机号登录会自动创建账号；与验证码登录共用同一个手机号身份。",
    },
    change: {
      title: "修改登录密码",
      sub: "修改后请使用新密码登录；通过验证码登录的用户可以在这里首次设置密码。",
    },
    wechat: {
      title: "微信登录",
      sub: "扫码登录入口已预留，后续接入微信开放平台后启用。",
    },
  };

  function showAuthPane(name) {
    var key = AUTH_PANES[name] ? name : "choose";
    var panes = {
      choose: els.authChoosePane,
      otp: els.authOtpPane,
      password: els.authPasswordPane,
      change: els.authChangePane,
      wechat: els.authWechatPane,
    };
    Object.keys(panes).forEach(function (paneKey) {
      if (panes[paneKey]) panes[paneKey].hidden = paneKey !== key;
    });
    els.authTitle.textContent = AUTH_PANES[key].title;
    els.authSub.textContent = AUTH_PANES[key].sub;
  }

  function updateAuthUI() {
    var session = window.TMAuth ? TMAuth.getSession() : null;
    var loggedIn = !!(session && (session.phone || session.accessToken));
    els.authLoggedIn.hidden = !loggedIn;
    els.authLoggedOut.hidden = loggedIn;
    if (loggedIn) {
      var phoneText = TMAuth.maskPhone(session.phone || "");
      els.authPhone.textContent = phoneText || "已登录";
      els.accountText.textContent = phoneText || "已登录";
      els.accountBtn.classList.add("is-on");
    } else {
      els.accountText.textContent = "登录 / 注册";
      els.accountBtn.classList.remove("is-on");
    }
    if (!loggedIn && window.TMAuth && !TMAuth.isConfigured() && els.authHint) {
      els.authHint.textContent =
        "验证码登录需要先配置 Supabase 账号服务；当前可直接使用手机号 + 密码登录。";
    }
  }

  function openAuthModal() {
    var cfg = TMStorage.getAuthConfig();
    els.authUrl.value = cfg.url;
    els.authKey.value = cfg.key;
    els.authHint.textContent = "";
    els.authPwdHint.textContent = "";
    els.authChangeHint.textContent = "";
    showAuthPane("choose");
    updateAuthUI();
    els.authModal.hidden = false;
    document.body.style.overflow = "hidden";
  }

  function openChangePassword(prefillPhone) {
    var session = window.TMAuth ? TMAuth.getSession() : null;
    var sessionPhone = session && session.phone ? session.phone.replace(/^\+86/, "") : "";
    var target = String(prefillPhone || sessionPhone || "").replace(/\D/g, "").slice(0, 11);
    var hasAccount = !!(window.TMAuth && target && TMAuth.hasAccount(target));
    var hasPassword = !!(window.TMAuth && target && TMAuth.hasPassword(target));

    els.authChangePhone.value = target;
    els.authChangePhone.readOnly = !!sessionPhone;
    els.authChangeOldWrap.hidden = !hasPassword;
    els.authChangeOld.value = "";
    els.authChangeNew.value = "";
    els.authChangeConfirm.value = "";
    if (!hasAccount) {
      els.authChangeHint.textContent = "该手机号还没有账号，请先返回用手机号 + 密码登录 / 注册。";
    } else if (!hasPassword) {
      els.authChangeHint.textContent = "该账号还没有设置密码，提交后即可用手机号 + 密码登录。";
    } else {
      els.authChangeHint.textContent = "";
    }
    showAuthPane("change");
  }

  function handlePasswordLogin() {
    var phone = els.authPwdPhone.value.trim();
    var password = els.authPwdInput.value;
    if (!window.TMAuth || !TMAuth.normalizePhone(phone)) {
      els.authPwdHint.textContent = "请输入 11 位中国大陆手机号";
      return;
    }
    if (password.length < 6) {
      els.authPwdHint.textContent = "请输入至少 6 位密码";
      return;
    }
    if (els.authPwdLoginBtn.disabled) return;
    els.authPwdLoginBtn.disabled = true;
    els.authPwdHint.textContent = "正在登录…";
    TMAuth.loginWithPassword(phone, password)
      .then(function (session) {
        els.authPwdLoginBtn.disabled = false;
        els.authPwdHint.textContent = "";
        els.authPwdInput.value = "";
        updateAuthUI();
        toast("已登录：" + TMAuth.maskPhone(session.phone || phone), "success");
      })
      .catch(function (err) {
        els.authPwdLoginBtn.disabled = false;
        els.authPwdHint.textContent = TMAuth.describeError(err);
      });
  }

  function handleChangePassword() {
    var session = window.TMAuth ? TMAuth.getSession() : null;
    var phone = els.authChangePhone.value.trim();
    var next = els.authChangeNew.value;
    var confirm = els.authChangeConfirm.value;
    var current = els.authChangeOldWrap.hidden ? "" : els.authChangeOld.value;

    if (!window.TMAuth || !TMAuth.normalizePhone(phone)) {
      els.authChangeHint.textContent = "请输入 11 位中国大陆手机号";
      return;
    }
    if (next.length < 6) {
      els.authChangeHint.textContent = "新密码至少 6 位";
      return;
    }
    if (next !== confirm) {
      els.authChangeHint.textContent = "两次输入的新密码不一致";
      return;
    }
    if (els.authChangeSubmit.disabled) return;
    els.authChangeSubmit.disabled = true;
    els.authChangeHint.textContent = "正在保存…";
    TMAuth.changePassword(phone, current, next)
      .then(function () {
        els.authChangeSubmit.disabled = false;
        els.authChangeOld.value = "";
        els.authChangeNew.value = "";
        els.authChangeConfirm.value = "";
        toast("登录密码已更新", "success");
        if (session) {
          els.authChangeHint.textContent = "";
          updateAuthUI();
          showAuthPane("choose");
        } else {
          showAuthPane("password");
          els.authPwdPhone.value = phone.replace(/\D/g, "").slice(0, 11);
          els.authPwdInput.value = "";
          els.authPwdHint.textContent = "密码已更新，请使用新密码登录。";
        }
      })
      .catch(function (err) {
        els.authChangeSubmit.disabled = false;
        els.authChangeHint.textContent = TMAuth.describeError(err);
      });
  }

  function closeAuthModal() {
    els.authModal.hidden = true;
    document.body.style.overflow = "";
  }

  var sendCodeTimer = null;

  function handleSendCode() {
    var phone = els.authPhoneInput.value.trim();
    if (!window.TMAuth || !TMAuth.normalizePhone(phone)) {
      els.authHint.textContent = "请输入 11 位中国大陆手机号";
      return;
    }
    if (!TMAuth.isConfigured()) {
      els.authHint.textContent = "请先在下方填写 Supabase Project URL 与 anon key";
      return;
    }
    var btn = els.authSendBtn;
    if (btn.disabled) return;
    btn.disabled = true;
    els.authHint.textContent = "正在发送验证码…";
    TMAuth.sendOtp(phone)
      .then(function () {
        els.authHint.textContent = "验证码已发送，请查看短信";
        var left = 60;
        btn.textContent = left + "s 后重发";
        if (sendCodeTimer) clearInterval(sendCodeTimer);
        sendCodeTimer = setInterval(function () {
          left -= 1;
          if (left <= 0) {
            clearInterval(sendCodeTimer);
            sendCodeTimer = null;
            btn.disabled = false;
            btn.textContent = "重新获取";
            return;
          }
          btn.textContent = left + "s 后重发";
        }, 1000);
      })
      .catch(function (err) {
        btn.disabled = false;
        els.authHint.textContent = TMAuth.describeError(err);
      });
  }

  function handleAuthLogin() {
    var phone = els.authPhoneInput.value.trim();
    var code = els.authCodeInput.value.trim();
    if (!window.TMAuth || !TMAuth.normalizePhone(phone)) {
      els.authHint.textContent = "请输入 11 位中国大陆手机号";
      return;
    }
    if (!TMAuth.isConfigured()) {
      els.authHint.textContent = "请先配置账号服务后才能登录";
      return;
    }
    els.authLoginBtn.disabled = true;
    els.authHint.textContent = "正在验证…";
    TMAuth.verifyOtp(phone, code)
      .then(function (session) {
        els.authLoginBtn.disabled = false;
        els.authHint.textContent = "";
        els.authCodeInput.value = "";
        updateAuthUI();
        toast("已登录：" + TMAuth.maskPhone(session.phone || phone), "success");
      })
      .catch(function (err) {
        els.authLoginBtn.disabled = false;
        els.authHint.textContent = TMAuth.describeError(err);
      });
  }

  function saveAuthConfig() {
    var url = els.authUrl.value.trim();
    var key = els.authKey.value.trim();
    if (!url || !key) {
      toast("请同时填写 Supabase Project URL 与 anon key", "error");
      return;
    }
    var ok = TMStorage.setAuthConfig({ url: url, key: key });
    var cfg = TMStorage.getAuthConfig();
    els.authUrl.value = cfg.url;
    updateAuthUI();
    toast(ok ? "账号服务配置已保存，可尝试获取验证码" : "保存失败，请检查浏览器隐私设置", ok ? "success" : "error");
  }

  /* ------------------------------------------------------------------------
     局部微调
     ------------------------------------------------------------------------ */

  var PACE_MAX_SPOTS = { "特种兵": 6, "均衡": 5, "懒人": 4 };

  function planMaxSpots(trip) {
    return PACE_MAX_SPOTS[trip && trip.pace] || 5;
  }

  /** 估算一天从出发到结束的总分钟数（含游玩与通勤） */
  function estimateDayMinutes(day, startMin, legsStore, dayIndex) {
    var cursor = startMin;
    (day.spots || []).forEach(function (spot, index) {
      cursor += (Number(spot.duration) || 0) * 60;
      if (index < day.spots.length - 1) {
        var leg = legsStore && legsStore[dayIndex + "-" + index];
        var chosen = leg
          ? chosenOption(leg)
          : (window.TMAmap ? TMAmap.estimateLegTime(spotGeo(spot), spotGeo(day.spots[index + 1])) : { timeMin: 30 });
        cursor += Number(chosen && chosen.timeMin) || 30;
      }
    });
    return cursor;
  }

  function planTicketTotal(plan) {
    var sum = 0;
    (plan.days || []).forEach(function (day) {
      (day.spots || []).forEach(function (spot) {
        sum += Number(spot.cost) || 0;
      });
    });
    return sum;
  }

  /**
   * 检测当前方案的缺陷并生成修复后的副本（不改动原 plan）。
   * 只做「删除 / 恢复标准值」，绝不新增景点、不移动景点所属日期与相对顺序。
   */
  function diagnosePlan(trip, planKey) {
    var plan = JSON.parse(JSON.stringify(trip[planKey]));
    var changes = [];
    var seen = {};

    // 1) 重复景点：仅保留首次出现
    plan.days.forEach(function (day, di) {
      var kept = [];
      (day.spots || []).forEach(function (spot) {
        if (seen[spot.name]) {
          changes.push({ type: "remove", text: "Day " + (di + 1) + " 删除重复景点「" + spot.name + "」（保留首次出现）" });
          return;
        }
        seen[spot.name] = true;
        kept.push(spot);
      });
      day.spots = kept;
    });

    // 2) 手动修改过的时长 / 门票：恢复为景点库标准值
    plan.days.forEach(function (day, di) {
      (day.spots || []).forEach(function (spot) {
        var lib = state.libraryMap[spot.name];
        if (!lib) return;
        var dur = Number(spot.duration) || 0;
        var cost = Math.round(Number(spot.cost) || 0);
        var stdDur = Number(lib.duration) || 0;
        var stdCost = Math.round(Number(lib.cost) || 0);
        if (Math.abs(dur - stdDur) > 1e-6 || cost !== stdCost) {
          changes.push({
            type: "restore",
            text: "Day " + (di + 1) + "「" + spot.name + "」时长 / 门票恢复为标准值（" +
              formatDuration(stdDur) + " · ¥" + stdCost + "）",
          });
          spot.duration = stdDur;
          spot.cost = stdCost;
        }
        if (lib.tags && JSON.stringify(spot.tags || []) !== JSON.stringify(lib.tags)) {
          spot.tags = lib.tags.slice();
        }
      });
    });

    // 3) 单日景点密度：按节奏上限删减当天末尾景点（保留前面的拖拽顺序）
    var maxPerDay = planMaxSpots(trip);
    plan.days.forEach(function (day, di) {
      while (day.spots.length > maxPerDay) {
        var removed = day.spots.pop();
        changes.push({ type: "remove", text: "Day " + (di + 1) + " 景点密度偏高，删除「" + removed.name + "」" });
      }
    });

    // 4) 时间冲突：按当前起止时间估算，删减排不下的当天末尾景点
    var legsStore = state.legs[planKey] || {};
    plan.days.forEach(function (day, di) {
      var start = departMinutes(trip, planKey, di + 1);
      var limit = endMinutes(trip, planKey, di + 1);
      while (
        day.spots.length > 1 &&
        estimateDayMinutes(day, start, legsStore, di) > limit
      ) {
        var removed = day.spots.pop();
        changes.push({
          type: "remove",
          text: "Day " + (di + 1) + " 超出结束时间 " + fmtTime(limit) + "，删除「" + removed.name + "」",
        });
      }
    });

    // 5) 预算冲突：先按天删最贵付费景点，再兜总预算
    var info = budgetInfo(trip);
    var meal = mealPerDay(info.perDay);
    var transitPerLeg = 30;
    var tolerance = planBudgetTolerance(planKey);
    var dayLimit = info.perDay * (1 + tolerance);
    var totalDays = Math.max(1, Number(trip.days) || 1);

    function dayCost(day) {
      var legs = Math.max(0, day.spots.length - 1);
      return day.spots.reduce(function (sum, spot) {
        return sum + (Number(spot.cost) || 0);
      }, 0) + meal + transitPerLeg * legs;
    }

    function planLegs() {
      var legs = 0;
      plan.days.forEach(function (day) {
        legs += Math.max(0, day.spots.length - 1);
      });
      return legs;
    }

    function allowedTicketTotal() {
      return Math.max(
        0,
        (info.total - meal * totalDays - transitPerLeg * planLegs()) * (1 + tolerance)
      );
    }

    plan.days.forEach(function (day, di) {
      while (day.spots.length > 1 && info.perDay > 0 && dayCost(day) > dayLimit) {
        var idx = -1;
        day.spots.forEach(function (spot, i) {
          if ((Number(spot.cost) || 0) <= 0) return;
          if (idx === -1 || Number(spot.cost) > Number(day.spots[idx].cost)) idx = i;
        });
        if (idx === -1) break;
        var removed = day.spots.splice(idx, 1)[0];
        changes.push({
          type: "remove",
          text: "Day " + (di + 1) + " 超预算，删除付费景点「" + removed.name + "」（¥" + removed.cost + "）",
        });
      }
    });

    while (planTicketTotal(plan) > allowedTicketTotal()) {
      var target = null;
      plan.days.forEach(function (day, di) {
        if (day.spots.length <= 1) return;
        day.spots.forEach(function (spot, si) {
          var cost = Number(spot.cost) || 0;
          if (cost <= 0) return;
          if (!target || cost > target.cost) target = { di: di, si: si, cost: cost, name: spot.name };
        });
      });
      if (!target) {
        // 没有付费景点可删：从景点最多的那天末尾删一个，减少通勤段
        var busiest = null;
        plan.days.forEach(function (day) {
          if (day.spots.length <= 1) return;
          if (!busiest || day.spots.length > busiest.spots.length) busiest = day;
        });
        if (!busiest) break;
        var dropped = busiest.spots.pop();
        changes.push({
          type: "remove",
          text: "Day " + (plan.days.indexOf(busiest) + 1) + " 总预算超限，删除「" + dropped.name + "」以减少通勤",
        });
        continue;
      }
      plan.days[target.di].spots.splice(target.si, 1);
      changes.push({
        type: "remove",
        text: "Day " + (target.di + 1) + " 总预算超限，删除付费景点「" + target.name + "」（¥" + target.cost + "）",
      });
    }

    return { plan: plan, changes: changes };
  }

  /** AI 润色后仍以景点库标准时长 / 门票为准，并收集贴士、美食变更 */
  function normalizeRefinedPlan(plan, library) {
    var map = {};
    library.forEach(function (spot) { map[spot.name] = spot; });
    plan.days.forEach(function (day) {
      day.spots.forEach(function (spot) {
        var lib = map[spot.name];
        if (!lib) return;
        spot.duration = Number(lib.duration) || spot.duration;
        spot.cost = Math.round(Number(lib.cost) || 0);
        spot.tags = (lib.tags || spot.tags || []).slice();
      });
    });
    return plan;
  }

  function collectContentChanges(before, after) {
    var items = [];
    var byDay = {};
    (before.days || []).forEach(function (day) {
      (day.spots || []).forEach(function (spot) {
        byDay[spot.name] = spot;
      });
    });
    (after.days || []).forEach(function (day, di) {
      (day.spots || []).forEach(function (spot) {
        var old = byDay[spot.name];
        if (!old) return;
        if ((old.tips || "") !== (spot.tips || "") || (old.foodNearby || "") !== (spot.foodNearby || "")) {
          items.push({ type: "content", text: "Day " + (di + 1) + "「" + spot.name + "」更新贴士 / 附近美食" });
        }
      });
    });
    return items;
  }

  function showRefinePreview(planKey, changes) {
    state.refinePending = state.refinePending || {};
    els.refineTitle.textContent =
      "AI 微调变更预览 · 方案 " + (planKey === "planB" ? "B" : "A");
    var removes = changes.filter(function (c) { return c.type === "remove"; }).length;
    var restores = changes.filter(function (c) { return c.type === "restore"; }).length;
    var contents = changes.filter(function (c) { return c.type === "content"; }).length;
    var parts = [];
    if (removes) parts.push("删除 " + removes + " 个景点");
    if (restores) parts.push("恢复 " + restores + " 个标准时长 / 门票");
    if (contents) parts.push("润色 " + contents + " 处贴士 / 美食");
    els.refineSummary.textContent = parts.join(" · ") + "。A / B 两套方案独立处理。";
    els.refineList.innerHTML = changes
      .map(function (c) {
        return '<li class="refine-list__item refine-list__item--' + c.type + '">' + escapeHtml(c.text) + "</li>";
      })
      .join("");
    els.refineModal.hidden = false;
    document.body.style.overflow = "hidden";
  }

  function closeRefinePreview(applyChanges) {
    if (els.refineModal) els.refineModal.hidden = true;
    document.body.style.overflow = "";
    if (!applyChanges) {
      state.refinePending = null;
      return;
    }
    var pending = state.refinePending;
    state.refinePending = null;
    if (!pending || !pending.planKey || !pending.plan) return;

    var trip = state.currentTrip;
    if (!trip || isViewOnly()) return;
    pushUndo();
    trip[pending.planKey] = pending.plan;
    trip.userEdited = true;
    applyPlanRisk(trip[pending.planKey], trip, pending.planKey);
    var saved = TMStorage.updateTrip(trip.id, {
      planA: trip.planA,
      planB: trip.planB,
      userEdited: true,
    });
    // 顺序可能因删减而变化，旧的通勤分段作废
    state.legs[pending.planKey] = {};
    state.routeOverrides = {};
    renderResult(trip);
    refreshSchedulesLocal();
    flashSaved();
    if (!saved) toast("本地保存失败，修改仅保留在当前页面", "warn");
    toast("已应用 AI 微调，风险提示已重新计算", "success", 3200);
  }

  function handleRefine(planKey, button) {
    if (state.refining) return;
    var trip = state.currentTrip;
    if (!trip) return;
    if (isViewOnly()) {
      toast("已锁定，解锁后才能使用 AI 微调", "info");
      return;
    }

    var diagnosis = diagnosePlan(trip, planKey);
    if (!diagnosis.changes.length) {
      askConfirm(
        "无需微调",
        "当前行程方案整体合理，无需微调优化",
        "知道了"
      );
      return;
    }

    state.refining = planKey;
    button.classList.add("is-loading");
    showLoading(
      "正在微调当前方案",
      "检测预算 / 时间 / 重复景点 → 润色贴士与美食 → 生成变更预览"
    );

    var library = findCitySpots(trip.city);
    var config = getLlmConfig();

    var run = function (basePlan) {
      return TMLlm.refinePlan(basePlan, library, config).catch(function () {
        return { plan: TMLlm.calibratePlan(basePlan, library), usedDemo: true };
      });
    };

    run(diagnosis.plan)
      .then(function (result) {
        var polished = normalizeRefinedPlan(JSON.parse(JSON.stringify(result.plan)), library);
        var contentChanges = collectContentChanges(diagnosis.plan, polished);
        var changes = diagnosis.changes.concat(contentChanges);
        state.refinePending = { planKey: planKey, plan: polished, changes: changes };
        hideLoading();
        showRefinePreview(planKey, changes);
      })
      .catch(function (err) {
        hideLoading();
        toast("微调失败：" + (err && err.message ? err.message : "未知错误"), "error");
      })
      .then(function () {
        state.refining = null;
        var btn = $('[data-refine="' + planKey + '"]');
        if (btn) btn.classList.remove("is-loading");
      });
  }

  /* ------------------------------------------------------------------------
     历史行程
     ------------------------------------------------------------------------ */

  function updateHistoryBadge() {
    var count = TMStorage.getHistory().length;
    els.navHistoryCount.textContent = String(count);
    els.navHistoryCount.hidden = count === 0;
  }

  function tripCardHtml(trip, index) {
    var planA = computeRisk(trip.planA, trip, null, "planA");
    var planB = computeRisk(trip.planB, trip, null, "planB");
    var info = budgetInfo(trip);
    var cityChar = trip.city ? trip.city.slice(0, 1) : "旅";
    var title = trip.customName || (trip.city + " · " + trip.days + " 天");
    return (
      '<article class="trip-card" style="animation-delay:' +
      index * 40 +
      'ms">' +
      '<div class="trip-card__thumb"><span>' +
      escapeHtml(cityChar) +
      "</span><em>" +
      trip.days +
      " DAYS</em></div>" +
      '<div class="trip-card__body">' +
      '<div class="trip-card__top">' +
      '<span class="trip-card__city" title="' +
      escapeHtml(title) +
      '">' +
      escapeHtml(title) +
      "</span>" +
      '<span class="trip-card__days">' +
      trip.days +
      " 天</span>" +
      (trip.userEdited ? '<span class="trip-card__edited">已自定义调整</span>' : "") +
      "</div>" +
      '<div class="trip-card__meta">' +
      "<span>人均 <b>" +
      formatMoney(info.perDay) +
      "/天</b> · 全程 <b>" +
      formatMoney(info.total) +
      "</b></span>" +
      "<span>节奏 <b>" +
      escapeHtml(trip.pace) +
      "</b></span>" +
      "<span>偏好 <b>" +
      escapeHtml((trip.tags || []).join(" / ")) +
      "</b></span>" +
      "</div>" +
      '<div class="trip-card__meta">' +
      "<span>方案 A <b>" +
      planA.totalSpots +
      " 站 · " +
      formatMoney(planA.totalCost) +
      "</b></span>" +
      "<span>方案 B <b>" +
      planB.totalSpots +
      " 站 · " +
      formatMoney(planB.totalCost) +
      "</b></span>" +
      "</div>" +
      '<div class="trip-card__foot">' +
      '<span class="trip-card__time">' +
      escapeHtml(trip.createTime) +
      "</span>" +
      '<div class="trip-card__actions">' +
      '<button type="button" class="btn btn--ghost" data-rename="' +
      escapeHtml(trip.id) +
      '">重命名</button>' +
      '<button type="button" class="btn btn--secondary" data-copy="' +
      escapeHtml(trip.id) +
      '">复制备份</button>' +
      '<button type="button" class="btn btn--ghost" data-open="' +
      escapeHtml(trip.id) +
      '">打开</button>' +
      '<button type="button" class="btn btn--danger" data-delete="' +
      escapeHtml(trip.id) +
      '">删除</button>' +
      "</div></div></div></article>"
    );
  }

  function renderHistory() {
    var list = TMStorage.getHistory();
    updateHistoryBadge();
    els.historyEmpty.hidden = list.length > 0;
    els.historyList.innerHTML = list
      .map(function (trip, index) {
        return tripCardHtml(trip, index);
      })
      .join("");
  }

  function openTrip(id) {
    var trip = TMStorage.getTrip(id);
    if (!trip) {
      toast("该行程已不存在，可能已被删除", "warn");
      location.hash = "#/history";
      return;
    }
    location.hash = "#/result/" + id;
  }

  function deleteTrip(id) {
    var trip = TMStorage.getTrip(id);
    if (!trip) return;
    askConfirm(
      "删除这条行程？",
      "将删除「" + trip.city + " · " + trip.days + " 天」的本地记录，删除后无法恢复。",
      "删除"
    ).then(function (ok) {
      if (!ok) return;
      TMStorage.deleteTrip(id);
      renderHistory();
      toast("已删除该条历史行程", "info");
    });
  }

  function openRenameModal(id) {
    var trip = TMStorage.getTrip(id);
    if (!trip) {
      toast("该行程已不存在", "warn");
      return;
    }
    state.renameTripId = id;
    els.renameInput.value = trip.customName || "";
    els.renameModal.hidden = false;
    document.body.style.overflow = "hidden";
    setTimeout(function () {
      els.renameInput.focus();
      els.renameInput.select();
    }, 30);
  }

  function closeRenameModal() {
    state.renameTripId = null;
    if (els.renameModal) els.renameModal.hidden = true;
    document.body.style.overflow = "";
  }

  function submitRename() {
    var id = state.renameTripId;
    if (!id) return;
    var name = (els.renameInput.value || "").trim();
    if (name.length > 30) name = name.slice(0, 30);
    var updated = TMStorage.renameTrip(id, name);
    closeRenameModal();
    if (!updated) {
      toast("重命名失败，该行程可能已被删除", "error");
      return;
    }
    renderHistory();
    toast(name ? "已重命名为「" + name + "」" : "已恢复默认标题", "success", 2400);
  }

  function copyTrip(id) {
    var copy = TMStorage.duplicateTrip(id);
    if (!copy) {
      toast("复制失败，请检查浏览器本地存储", "error");
      return;
    }
    renderHistory();
    toast("已复制为一条新的历史行程（含方案 A / B）", "success", 2800);
  }

  /* ------------------------------------------------------------------------
     路由
     ------------------------------------------------------------------------ */

  function showView(name) {
    $$(".view").forEach(function (view) {
      view.classList.remove("is-active");
    });
    var target = $("#view-" + name);
    if (target) target.classList.add("is-active");

    $$(".nav__link").forEach(function (link) {
      link.classList.toggle("is-active", link.dataset.route === name);
    });
    window.scrollTo(0, 0);
  }

  function route() {
    var hash = location.hash.replace(/^#/, "");
    var parts = hash.split("/").filter(Boolean);
    var name = parts[0] || "home";

    if (name !== "map" && state.mapCtrl) {
      state.mapCtrl.destroy();
      state.mapCtrl = null;
      hideMapSpotCard();
    }

    if (name === "map") {
      var mapId = parts[1];
      var mapPlan = parts[2] === "planA" ? "planA" : "planB";
      var mapTab = Number(parts[3]) || 0;
      var mapTrip = state.currentTrip && state.currentTrip.id === mapId
        ? state.currentTrip
        : (mapId ? TMStorage.getTrip(mapId) : null);
      if (!mapTrip) {
        toast("没有找到这条行程", "warn");
        location.hash = "#/history";
        return;
      }
      showView("map");
      renderMapView(mapTrip, mapPlan, mapTab);
      return;
    }

    if (name === "shared") {
      var payload = decodeSharePayload(parts[1]);
      var sharedTrip = payload ? buildTripFromPayload(payload) : null;
      if (!sharedTrip) {
        toast("分享链接不完整或已损坏，已返回首页", "warn", 4600);
        location.hash = "#/home";
        return;
      }
      showView("result");
      renderResult(sharedTrip, { readonly: true, mode: sharedTrip.sharedMode });
      updateHistoryBadge();
      return;
    }

    if (name === "result") {
      var id = parts[1];
      var trip = id ? TMStorage.getTrip(id) : null;
      if (!trip) {
        toast("没有找到这条行程", "warn");
        location.hash = "#/history";
        return;
      }
      showView("result");
      renderResult(trip);
      updateHistoryBadge();
      return;
    }

    if (name === "history") {
      showView("history");
      renderHistory();
      return;
    }

    showView("home");
    updateSummary();
    updateHistoryBadge();
  }

  /* ------------------------------------------------------------------------
     首页节奏时间输入框状态（trip 级全局默认，与逐日 departHours/endHours 两层）
     ------------------------------------------------------------------------ */

  var paceState = {
    times: {
      "特种兵": { start: "07:00", end: "23:00" },
      "均衡":   { start: "08:00", end: "21:00" },
      "懒人":   { start: "10:00", end: "20:00" },
    },
    manual: {
      "特种兵": { start: false, end: false },
      "均衡":   { start: false, end: false },
      "懒人":   { start: false, end: false },
    },
  };

  /** HH:mm → 分钟数，非法值返回 0 */
  function hhmmToMin(str) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(String(str || "").trim());
    if (!m) return 0;
    var h = Number(m[1]);
    var mm = Number(m[2]);
    if (!(h >= 0 && h <= 24 && mm >= 0 && mm < 60)) return 0;
    return h * 60 + mm;
  }

  function minToHhmm(min) {
    var n = Math.round(Number(min) || 0);
    if (n <= 0) return "00:00";
    if (n >= 24 * 60) return "23:59";
    var h = Math.floor(n / 60);
    var mm = n % 60;
    return pad2(h) + ":" + pad2(mm);
  }

  /** 从 DOM 三个节奏卡片读当前 time input 值 → paceState；三个卡片的 time input 全都可改（不随节奏选中启/禁） */
  function initPaceTimeState() {
    $$("[data-pace-start]").forEach(function (inp) {
      paceState.times[inp.dataset.paceStart].start = inp.value || paceState.times[inp.dataset.paceStart].start;
      inp.disabled = false;
    });
    $$("[data-pace-end]").forEach(function (inp) {
      paceState.times[inp.dataset.paceEnd].end = inp.value || paceState.times[inp.dataset.paceEnd].end;
      inp.disabled = false;
    });
  }

  /** 夜景偏好联动：只对「未手动改过」的 end 字段做放宽/恢复 */
  function applyNightPaceAdjust() {
    var hasNight = $$('input[name="tags"]:checked').some(function (i) { return i.value === "夜景"; });
    var defaults = (window.TMLlm && TMLlm.PACE_DEFAULTS) || {
      "特种兵": { start: 7 * 60, end: 23 * 60 },
      "均衡":   { start: 8 * 60, end: 21 * 60 },
      "懒人":   { start: 10 * 60, end: 20 * 60 },
    };
    ["特种兵", "均衡", "懒人"].forEach(function (p) {
      if (paceState.manual[p].end) return; // 用户手动改过 → 尊重
      var target = hasNight ? "23:59" : minToHhmm(defaults[p].end);
      paceState.times[p].end = target;
      var inp = $('[data-pace-end="' + p + '"]');
      if (inp) inp.value = target;
    });
  }

  /** 软校验：时间范围不合法时 toast 提示但不阻止提交 */
  function softValidatePaceTime(startStr, endStr) {
    var start = hhmmToMin(startStr);
    var end = hhmmToMin(endStr);
    if (start > 0 && start < 5 * 60) {
      toast("出发时间不宜早于 05:00", "info", 2500);
    }
    if (end > 0 && end > 23 * 60 + 59) {
      toast("最晚结束时间不超过 24:00", "info", 2500);
    }
    if (start > 0 && end > 0 && end <= start) {
      toast("最晚结束时间需晚于出发时间", "info", 2500);
    }
  }

  /* ------------------------------------------------------------------------
     事件绑定
     ------------------------------------------------------------------------ */

  function bindEvents() {
    els.city.addEventListener("change", updateSummary);
    els.budget.addEventListener("input", updateSummary);
    els.note.addEventListener("input", function () {
      els.noteCount.textContent = String(els.note.value.length);
    });

    els.daysGroup.addEventListener("click", function (event) {
      var btn = event.target.closest(".seg__item");
      if (!btn) return;
      setDays(btn.dataset.days);
    });

    els.budgetChips.addEventListener("click", function (event) {
      var btn = event.target.closest("button[data-budget]");
      if (!btn) return;
      els.budget.value = btn.dataset.budget;
      updateSummary();
    });

    $("#tagGroup").addEventListener("change", function () {
      applyNightPaceAdjust();
      updateSummary();
    });
    $("#paceGroup").addEventListener("change", function (event) {
      if (event.target && event.target.name === "pace") {
        applyNightPaceAdjust();
      }
      updateSummary();
    });

    // 所有 time input：用户手动改 → 标记 manual + 同步 paceState
    $$(".pace__time-input").forEach(function (inp) {
      inp.addEventListener("change", function () {
        var pace = inp.dataset.paceStart || inp.dataset.paceEnd;
        var field = inp.dataset.paceStart ? "start" : "end";
        paceState.times[pace][field] = inp.value;
        paceState.manual[pace][field] = true;
      });
    });
    els.planForm.addEventListener("submit", handleSubmit);
    els.saveApiBtn.addEventListener("click", saveApiConfig);

    els.resultHomeBtn.addEventListener("click", function () {
      location.hash = "#/home";
    });

    // 锁定 / 解锁：锁定时只能查看，所有编辑入口禁用，防止误触
    if (els.lockBtn) {
      els.lockBtn.addEventListener("click", function () {
        setLocked(!state.locked);
      });
    }
    if (els.lockBannerUnlock) {
      els.lockBannerUnlock.addEventListener("click", function () {
        setLocked(false);
      });
    }

    els.riskClose.addEventListener("click", function () {
      els.riskBanner.classList.add("is-closing");
      setTimeout(function () {
        els.riskBanner.hidden = true;
      }, 280);
    });

    els.riskLink.addEventListener("click", function (event) {
      event.preventDefault();
      var target = $("#plan-b-panel");
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    });

    $("#plansGrid").addEventListener("click", function (event) {
      // 缩略地图：点击卡片或「查看地图」
      var mapOpen = event.target.closest("[data-map-open]");
      if (mapOpen) {
        var mapPanel = mapOpen.closest(".plan");
        openTripMap(mapPanel && mapPanel.id === "plan-b-panel" ? "planB" : "planA");
        return;
      }
      // 缩略地图旁的分享按钮：直接打开对应方案的分享弹层
      var mapShare = event.target.closest("[data-map-share]");
      if (mapShare) {
        var sharePanel = mapShare.closest(".plan");
        state.sharePlan = sharePanel && sharePanel.id === "plan-b-panel" ? "planB" : "planA";
        openShareModal();
        return;
      }
      var btn = event.target.closest("[data-refine]");
      if (btn) {
        handleRefine(btn.dataset.refine, btn);
        return;
      }
      // 统计指标：点击查看逐项明细（只读视图同样可看）
      var statEl = event.target.closest("[data-stat]");
      if (statEl) {
        openStatModal(statEl.dataset.plan, statEl.dataset.stat);
        return;
      }
      if (isViewOnly()) {
        // 锁定 / 只读：编辑类操作全部忽略，但景点卡片仍可点开查看详情
        var viewCard = event.target.closest(".spot");
        if (
          viewCard &&
          viewCard.dataset.spot &&
          !event.target.closest(".spot__handle, .spot__act, .spot__actions")
        ) {
          openSpotModal(viewCard.dataset.spot, { card: viewCard });
        }
        return;
      }
      // 游玩时长：点击 pill 就地编辑（手机版改为进详情页修改）
      var durBtn = event.target.closest("[data-dur-edit]");
      if (durBtn) {
        var durCard = durBtn.closest(".spot");
        if (isMobileLayout() && durCard) {
          openSpotModal(durCard.dataset.spot, { card: durCard });
        } else {
          startDurEdit(durBtn);
        }
        return;
      }
      var durSave = event.target.closest("[data-dur-save]");
      if (durSave) {
        commitDurEdit(durSave.closest(".dur-edit"));
        return;
      }
      // 金额：点击 pill 就地编辑（精确到元；手机版改为进详情页修改）
      var costBtn = event.target.closest("[data-cost-edit]");
      if (costBtn) {
        var costCard = costBtn.closest(".spot");
        if (isMobileLayout() && costCard) {
          openSpotModal(costCard.dataset.spot, { card: costCard });
        } else {
          startCostEdit(costBtn);
        }
        return;
      }
      var costSave = event.target.closest("[data-cost-save]");
      if (costSave) {
        commitCostEdit(costSave.closest(".cost-edit"));
        return;
      }
      // 删除景点
      var delBtn = event.target.closest("[data-del-spot]");
      if (delBtn) {
        var delCard = delBtn.closest(".spot");
        if (delCard) handleSpotAction("del", delCard);
        return;
      }
      // 复制景点
      var copyBtn = event.target.closest("[data-copy-spot]");
      if (copyBtn) {
        var copyCard = copyBtn.closest(".spot");
        if (copyCard) handleSpotAction("copy", copyCard);
        return;
      }
      // 交通段：展开 / 收起备选方案
      var toggle = event.target.closest("[data-leg-toggle]");
      if (toggle) {
        var transitEl = toggle.closest(".transit");
        var panel = transitEl && $(".transit__options", transitEl);
        if (panel) {
          panel.hidden = !panel.hidden;
          toggle.textContent = panel.hidden ? "换方案" : "收起";
        }
        return;
      }
      // 景点卡片：名称/正文区域才打开详情；时长/金额 pill 与操作按钮不打开
      var blocked = event.target.closest(
        ".spot__handle, .spot__act, .spot__actions, .spot__meta, .dur-edit, .cost-edit"
      );
      var card = event.target.closest(".spot");
      if (card && !blocked && card.dataset.spot) {
        openSpotModal(card.dataset.spot, { card: card });
      }
    });

    /** 时长 pill → 小时/分钟输入 */
    function startDurEdit(btn) {
      var card = btn.closest(".spot");
      if (!card || $(".dur-edit", card)) return;
      var totalMin = Math.round((Number(card.dataset.duration) || 0) * 60);
      btn.hidden = true;
      var editor = document.createElement("span");
      editor.className = "dur-edit";
      editor.innerHTML =
        '<input type="number" min="0" max="23" step="1" data-dur-h value="' +
        Math.floor(totalMin / 60) + '" aria-label="小时" />' +
        "<i>时</i>" +
        '<input type="number" min="0" max="59" step="5" data-dur-m value="' +
        (totalMin % 60) + '" aria-label="分钟" />' +
        "<i>分</i>" +
        '<button type="button" class="dur-edit__ok" data-dur-save>确定</button>';
      btn.parentNode.insertBefore(editor, btn.nextSibling);
      var hInput = $("[data-dur-h]", editor);
      if (hInput) {
        hInput.focus();
        hInput.select();
      }
    }

    function commitDurEdit(editor) {
      if (!editor) return;
      var card = editor.closest(".spot");
      var target = card && locateSpot(card);
      if (!target) return;
      var h = Math.max(0, Math.floor(Number($("[data-dur-h]", editor).value) || 0));
      var m = Math.min(59, Math.max(0, Math.round(Number($("[data-dur-m]", editor).value) || 0)));
      var totalMin = h * 60 + m;
      if (totalMin <= 0) {
        toast("游玩时长需大于 0 分钟", "error", 2200);
        return;
      }
      pushUndo();
      var trip = state.currentTrip;
      target.spot.duration = totalMin / 60;
      card.dataset.duration = String(target.spot.duration);
      trip.userEdited = true;
      TMStorage.updateTrip(trip.id, {
        planA: trip.planA, planB: trip.planB, userEdited: true,
      });
      flashSaved();
      renderPlan(target.planKey, trip);
      if (!isViewOnly()) initDrag(trip);
      refreshSchedulesLocal();
      renderRisk(trip);
      toast("已把「" + target.spot.name + "」改为 " + formatDuration(target.spot.duration), "success", 2200);
    }

    /** 金额 pill → 元输入 */
    function startCostEdit(btn) {
      var card = btn.closest(".spot");
      if (!card || $(".cost-edit", card)) return;
      var cost = Math.round(Number(card.dataset.cost) || 0);
      btn.hidden = true;
      var editor = document.createElement("span");
      editor.className = "cost-edit";
      editor.innerHTML =
        '<input type="number" min="0" step="1" data-cost-input value="' + cost + '" aria-label="门票金额（元）" />' +
        "<i>元</i>" +
        '<button type="button" class="dur-edit__ok" data-cost-save>确定</button>';
      btn.parentNode.insertBefore(editor, btn.nextSibling);
      var input = $("[data-cost-input]", editor);
      if (input) {
        input.focus();
        input.select();
      }
    }

    function commitCostEdit(editor) {
      if (!editor) return;
      var card = editor.closest(".spot");
      var target = card && locateSpot(card);
      if (!target) return;
      var input = $("[data-cost-input]", editor);
      var cost = Math.max(0, Math.round(Number(input && input.value) || 0));
      pushUndo();
      var trip = state.currentTrip;
      target.spot.cost = cost;
      card.dataset.cost = String(cost);
      trip.userEdited = true;
      TMStorage.updateTrip(trip.id, {
        planA: trip.planA, planB: trip.planB, userEdited: true,
      });
      flashSaved();
      renderPlan(target.planKey, trip);
      if (!isViewOnly()) initDrag(trip);
      refreshSchedulesLocal();
      renderRisk(trip);
      toast("已把「" + target.spot.name + "」门票改为 ¥" + cost, "success", 2200);
    }

    /** 复制 / 删除景点：pushUndo → 改 trip → 重渲染 */
    function handleSpotAction(action, domCard) {
      var trip = state.currentTrip;
      if (!trip || isViewOnly()) return;
      pushUndo();
      var spotName = domCard.dataset.spot;
      // 定位在哪天哪个方案
      var host = domCard.closest(".day") && domCard.closest(".plan")
        ? (domCard.closest("#plan-a-panel") ? "planA" : "planB")
        : null;
      // 更稳妥：按 DOM 顺序定位
      var panel = domCard.closest(".plan");
      var planKey = panel && panel.id === "plan-a-panel" ? "planA" : "planB";
      var dayEl = domCard.closest(".day");
      var dayIndex = dayEl ? Number(dayEl.dataset.day) - 1 : -1;
      if (dayIndex < 0 || !planKey) return;
      var spots = trip[planKey].days[dayIndex].spots;
      var cardIdx = spots.findIndex(function (s) { return s.name === spotName; });
      if (cardIdx < 0) return;

      if (action === "del") {
        spots.splice(cardIdx, 1);
        if (!spots.length) trip[planKey].days.splice(dayIndex, 1);
        toast("已删除「" + spotName + "」", "info");
      } else if (action === "copy") {
        var clone = JSON.parse(JSON.stringify(spots[cardIdx]));
        spots.splice(cardIdx + 1, 0, clone);
        toast("已复制「" + spotName + "」", "info");
      }
      trip.userEdited = true;
      TMStorage.updateTrip(trip.id, {
        planA: trip.planA, planB: trip.planB, userEdited: true,
      });
      flashSaved();
      renderPlan(planKey, trip);
      if (!isViewOnly()) initDrag(trip);
      // 增删景点后通勤分段全部作废，重新规划
      state.legs[planKey] = {};
      refreshSchedulesLocal();
      schedulePlan(planKey);
      renderRisk(trip);
      renderOtherSpots();
    }

    // 点击空白处收起时长 / 金额编辑器
    document.addEventListener("click", function (event) {
      var durEditor = $(".dur-edit");
      if (durEditor) {
        if (!event.target.closest(".dur-edit") && !event.target.closest("[data-dur-edit]")) {
          var pill = durEditor.previousElementSibling;
          if (pill) pill.hidden = false;
          durEditor.parentNode.removeChild(durEditor);
        }
      }
      var costEditor = $(".cost-edit");
      if (costEditor) {
        if (!event.target.closest(".cost-edit") && !event.target.closest("[data-cost-edit]")) {
          var costPill = costEditor.previousElementSibling;
          if (costPill) costPill.hidden = false;
          costEditor.parentNode.removeChild(costEditor);
        }
      }
    });

    // 其他景点池：点击卡片查看景点详情（详情里可加入某套方案的某一天）
    $("#otherSpotsPool").addEventListener("click", function (event) {
      var card = event.target.closest(".spot");
      if (!card || !card.dataset.spot) return;
      openSpotModal(card.dataset.spot, { pool: true });
    });

    $("#plansGrid").addEventListener("dblclick", function (event) {
      if (event.target.closest(".spot__handle, .spot__meta, .spot__act, .spot__actions, .dur-edit, .cost-edit")) return;
      var card = event.target.closest(".spot");
      if (card && card.dataset.spot) {
        openSpotModal(card.dataset.spot, { card: card });
      }
    });

    $("#plansGrid").addEventListener("change", function (event) {
      var input = event.target.closest("input[data-opt-key]");
      if (!input) return;
      var transitEl = input.closest(".transit");
      if (!transitEl) return;
      var parts = (transitEl.dataset.leg || "").split("|");
      if (parts.length !== 3) return;
      var planKey = parts[0];
      var dayIndex = Number(parts[1]);
      var leg = (state.legs[planKey] || {})[dayIndex + "-" + parts[2]];
      if (!leg) return;
      state.routeOverrides[leg.from + ">" + leg.to] = input.dataset.optKey;
      applyDaySchedule(planKey, dayIndex);
      var toggle = $("[data-leg-toggle]", transitEl);
      var panel = $(".transit__options", transitEl);
      if (panel) panel.hidden = true;
      if (toggle) toggle.textContent = "换方案";
    });

    els.editReqBtn.addEventListener("click", openEditReqModal);
    els.editReqModal.addEventListener("click", function (event) {
      if (event.target.closest("[data-close-editreq]")) closeEditReqModal();
    });
    els.editReqSubmit.addEventListener("click", submitEditReq);

    els.shareBtn.addEventListener("click", openShareModal);
    els.shareQqBtn.addEventListener("click", shareToQQ);
    els.shareCopyBtn.addEventListener("click", copyShareText);
    els.shareImgBtn.addEventListener("click", saveShareImage);
    els.shareReadLinkBtn.addEventListener("click", function () {
      showShareLink("read");
    });
    els.shareEditLinkBtn.addEventListener("click", function () {
      showShareLink("edit");
    });
    els.shareLinkOpen.addEventListener("click", openSharePreview);
    els.shareImportBtn.addEventListener("click", importSharedTrip);

    els.accountBtn.addEventListener("click", openAuthModal);
    els.authModal.addEventListener("click", function (event) {
      if (event.target.closest("[data-close-auth]")) {
        closeAuthModal();
        return;
      }
      var method = event.target.closest("[data-auth-method]");
      if (method) {
        var mode = method.dataset.authMethod;
        if (mode === "password") {
          var typedPhone = els.authPhoneInput.value.trim();
          if (typedPhone) els.authPwdPhone.value = typedPhone;
        }
        showAuthPane(mode);
        return;
      }
      if (event.target.closest("[data-auth-back]")) {
        showAuthPane("choose");
      }
    });
    els.authSendBtn.addEventListener("click", handleSendCode);
    els.authLoginBtn.addEventListener("click", handleAuthLogin);
    els.authSaveConfigBtn.addEventListener("click", saveAuthConfig);
    if (els.authPwdLoginBtn) els.authPwdLoginBtn.addEventListener("click", handlePasswordLogin);
    if (els.authPwdInput) {
      els.authPwdInput.addEventListener("keydown", function (event) {
        if (event.key === "Enter") handlePasswordLogin();
      });
    }
    if (els.authPwdChangeLink) {
      els.authPwdChangeLink.addEventListener("click", function () {
        openChangePassword(els.authPwdPhone.value);
      });
    }
    if (els.authChangeBtn) {
      els.authChangeBtn.addEventListener("click", function () {
        openChangePassword();
      });
    }
    if (els.authChangeSubmit) {
      els.authChangeSubmit.addEventListener("click", handleChangePassword);
    }
    if (els.authChangeConfirm) {
      els.authChangeConfirm.addEventListener("keydown", function (event) {
        if (event.key === "Enter") handleChangePassword();
      });
    }
    els.authLogoutBtn.addEventListener("click", function () {
      TMAuth.logout().then(function () {
        updateAuthUI();
        toast("已退出登录，行程仍保存在本机", "info");
      });
    });
    els.sharePlanGroup.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-share-plan]");
      if (!btn || !state.currentTrip) return;
      state.sharePlan = btn.dataset.sharePlan;
      openShareModal();
    });
    els.shareModal.addEventListener("click", function (event) {
      if (event.target.closest("[data-close-share]")) closeShareModal();
    });

    els.spotModal.addEventListener("click", function (event) {
      if (event.target.closest("[data-close-spot]")) closeSpotModal();
    });

    if (els.spotEditHours) els.spotEditHours.addEventListener("input", updateSpotEditRange);
    if (els.spotEditMinutes) els.spotEditMinutes.addEventListener("input", updateSpotEditRange);
    if (els.spotEditSave) els.spotEditSave.addEventListener("click", saveSpotEdit);
    if (els.spotAddPlan) els.spotAddPlan.addEventListener("change", fillAddPlanSelect);
    if (els.spotAddDay) els.spotAddDay.addEventListener("change", fillAddPosSelect);
    if (els.spotAddBtn) els.spotAddBtn.addEventListener("click", addSpotToPlan);
    if (els.statModal) {
      els.statModal.addEventListener("click", function (event) {
        if (event.target.closest("[data-close-stat]")) closeStatModal();
      });
    }

    function parseTimeInput(value, fallbackMin) {
      var match = /^(\d{1,2}):(\d{2})$/.exec(String(value || "").trim());
      if (!match) return fallbackMin;
      var h = Number(match[1]);
      var m = Number(match[2]);
      if (!isFinite(h) || !isFinite(m) || h > 23 || m > 59) return fallbackMin;
      return h * 60 + m;
    }

    function blockWhenLocked() {
      if (!state.locked) return false;
      toast("已锁定，解锁后才能修改行程", "info", 2000);
      return true;
    }

    els.startHourSelect.addEventListener("change", function () {
      if (blockWhenLocked()) {
        els.startHourSelect.value = fmtTime(Math.round(state.routePrefs.startHour * 60));
        return;
      }
      var min = parseTimeInput(els.startHourSelect.value, Math.round(state.routePrefs.startHour * 60));
      state.routePrefs.startHour = min / 60;
      TMStorage.setRoutePrefs(state.routePrefs);
      // 统一出发时间：直接同步到两套方案的每一天，立即重算时间轴
      applyDepartToAll(min);
    });

    if (els.applyDepartAllBtn) {
      els.applyDepartAllBtn.addEventListener("click", function () {
        if (blockWhenLocked()) return;
        var input = els.startHourSelect;
        var cur = input && input.value;
        if (!cur) cur = fmtTime(Math.round(state.routePrefs.startHour * 60));
        var min = parseTimeInput(cur, Math.round(state.routePrefs.startHour * 60));
        state.routePrefs.startHour = min / 60;
        TMStorage.setRoutePrefs(state.routePrefs);
        applyDepartToAll(min);
        toast("已把 " + fmtTime(min) + " 应用到两套方案的每一天", "success", 2000);
      });
    }

    els.routeModeGroup.addEventListener("click", function (event) {
      var btn = event.target.closest(".seg__item[data-mode]");
      if (!btn) return;
      if (blockWhenLocked()) return;
      var m = btn.dataset.mode;
      var ALLOWED = ["fast", "cheap", "walk_first", "bike_first", "transit_first", "taxi_first"];
      state.routePrefs.mode = ALLOWED.indexOf(m) > -1 ? m : "fast";
      TMStorage.setRoutePrefs(state.routePrefs);
      state.routeOverrides = {}; // 清掉所有手动覆盖，两方案同时按新偏好重算
      refreshSchedulesLocal();
      toast("两方案已按「" + btn.textContent.trim() + "」同步更新", "success", 2400);
    });

    // 其他景点池 + 撤回
    if (els.undoBtn) els.undoBtn.addEventListener("click", undo);
    if (els.refreshOtherSpotsBtn) els.refreshOtherSpotsBtn.addEventListener("click", function () {
      state.otherSpotsSeed += 1;
      renderOtherSpots();
    });

    // 每天独立出发 / 结束时间变化（分钟精度）
    $("#plansGrid").addEventListener("change", function (event) {
      var depInput = event.target.closest("input[data-day-depart]");
      var endInput = event.target.closest("input[data-day-end]");
      if ((!depInput && !endInput) || isViewOnly()) return;
      var input = depInput || endInput;
      var parts = (depInput ? input.dataset.dayDepart : input.dataset.dayEnd || "").split("|");
      if (parts.length !== 2) return;
      var pk = parts[0];
      var dayNo = Number(parts[1]);
      var min = parseTimeInput(input.value, null);
      if (min == null) {
        input.value = fmtTime(
          depInput
            ? departMinutes(state.currentTrip, pk, dayNo)
            : endMinutes(state.currentTrip, pk, dayNo)
        );
        return;
      }
      pushUndo();
      var trip = state.currentTrip;
      if (depInput) {
        trip.departHours = trip.departHours || { planA: {}, planB: {} };
        trip.departHours[pk] = trip.departHours[pk] || {};
        trip.departHours[pk][dayNo] = min;
        TMStorage.updateTrip(trip.id, { departHours: trip.departHours });
      } else {
        trip.endHours = trip.endHours || { planA: {}, planB: {} };
        trip.endHours[pk] = trip.endHours[pk] || {};
        trip.endHours[pk][dayNo] = min;
        TMStorage.updateTrip(trip.id, { endHours: trip.endHours });
      }
      // 只重算时间轴，不重新请求路线 → 立刻生效
      refreshSchedulesLocal();
      flashSaved();
    });

    els.saveAmapBtn.addEventListener("click", saveAmapConfig);

    els.historyList.addEventListener("click", function (event) {
      var openBtn = event.target.closest("[data-open]");
      var delBtn = event.target.closest("[data-delete]");
      var renameBtn = event.target.closest("[data-rename]");
      var copyBtn = event.target.closest("[data-copy]");
      if (renameBtn) {
        openRenameModal(renameBtn.dataset.rename);
        return;
      }
      if (copyBtn) {
        copyTrip(copyBtn.dataset.copy);
        return;
      }
      if (openBtn) {
        openTrip(openBtn.dataset.open);
        return;
      }
      if (delBtn) deleteTrip(delBtn.dataset.delete);
    });

    if (els.renameModal) {
      els.renameModal.addEventListener("click", function (event) {
        if (event.target.closest("[data-close-rename]")) closeRenameModal();
      });
    }
    if (els.renameSubmit) els.renameSubmit.addEventListener("click", submitRename);
    if (els.renameInput) {
      els.renameInput.addEventListener("keydown", function (event) {
        if (event.key === "Enter") {
          event.preventDefault();
          submitRename();
        }
      });
    }

    if (els.refineModal) {
      els.refineModal.addEventListener("click", function (event) {
        if (event.target.closest("[data-close-refine]")) closeRefinePreview(false);
      });
    }
    if (els.refineConfirm) {
      els.refineConfirm.addEventListener("click", function () {
        closeRefinePreview(true);
      });
    }

    els.confirmModal.addEventListener("click", function (event) {
      if (event.target.closest("[data-close]")) closeConfirm(false);
    });
    els.confirmOk.addEventListener("click", function () {
      closeConfirm(true);
    });

    document.addEventListener("keydown", function (event) {
      var durEditor = $(".dur-edit");
      if (durEditor) {
        if (event.key === "Enter") {
          event.preventDefault();
          commitDurEdit(durEditor);
          return;
        }
        if (event.key === "Escape") {
          var pill = durEditor.previousElementSibling;
          if (pill) pill.hidden = false;
          durEditor.parentNode.removeChild(durEditor);
          return;
        }
      }
      var costEditor = $(".cost-edit");
      if (costEditor) {
        if (event.key === "Enter") {
          event.preventDefault();
          commitCostEdit(costEditor);
          return;
        }
        if (event.key === "Escape") {
          var costPill = costEditor.previousElementSibling;
          if (costPill) costPill.hidden = false;
          costEditor.parentNode.removeChild(costEditor);
          return;
        }
      }
      if (event.key !== "Escape") return;
      if (els.refineModal && !els.refineModal.hidden) closeRefinePreview(false);
      else if (els.renameModal && !els.renameModal.hidden) closeRenameModal();
      else if (!els.confirmModal.hidden) closeConfirm(false);
      else if (!els.spotModal.hidden) closeSpotModal();
      else if (els.statModal && !els.statModal.hidden) closeStatModal();
      else if (!els.shareModal.hidden) closeShareModal();
      else if (!els.editReqModal || els.editReqModal.hidden) {
        if (!els.authModal.hidden) closeAuthModal();
      } else {
        closeEditReqModal();
      }
    });

    // 地图页：顶部标签切换
    if (els.mapTabs) {
      els.mapTabs.addEventListener("click", function (event) {
        var tabBtn = event.target.closest("[data-map-tab]");
        if (!tabBtn || !state.mapTrip) return;
        location.hash =
          "#/map/" + state.mapTrip.id + "/" + state.mapPlanKey + "/" + tabBtn.dataset.mapTab;
      });
    }

    // 地图页：查看列表
    if (els.mapListBtn) {
      els.mapListBtn.addEventListener("click", function () {
        state.mapListOpen = !state.mapListOpen;
        if (els.mapShell) els.mapShell.classList.toggle("has-list", state.mapListOpen);
        if (els.mapList) els.mapList.hidden = !state.mapListOpen;
        els.mapListBtn.classList.toggle("is-active", state.mapListOpen);
        els.mapListBtn.setAttribute("aria-pressed", state.mapListOpen ? "true" : "false");
      });
    }

    // 地图页：仅看路线
    if (els.mapRouteBtn) {
      els.mapRouteBtn.addEventListener("click", function () {
        state.mapRouteOnly = !state.mapRouteOnly;
        if (state.mapCtrl) state.mapCtrl.setRouteOnly(state.mapRouteOnly);
        els.mapRouteBtn.classList.toggle("is-active", state.mapRouteOnly);
        els.mapRouteBtn.setAttribute("aria-pressed", state.mapRouteOnly ? "true" : "false");
      });
    }

    // 地图页：列表点击定位景点
    if (els.mapList) {
      els.mapList.addEventListener("click", function (event) {
        var row = event.target.closest("[data-map-day]");
        if (!row || !state.mapCtrl) return;
        state.mapCtrl.focus(Number(row.dataset.mapDay), Number(row.dataset.mapIdx));
      });
    }

    if (els.mapPopup) {
      els.mapPopup.addEventListener("click", function (event) {
        if (event.target.closest("[data-map-popup-close]")) hideMapSpotCard();
      });
    }

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && els.mapPopup && !els.mapPopup.hidden) hideMapSpotCard();
    });

    window.addEventListener("hashchange", route);
  }

  /* ------------------------------------------------------------------------
     启动
     ------------------------------------------------------------------------ */

  function cacheElements() {
    els.navHistoryCount = $("#navHistoryCount");
    els.city = $("#city");
    els.daysGroup = $("#daysGroup");
    els.daysInput = $("#daysInput");
    els.budget = $("#budget");
    els.budgetChips = $("#budgetChips");
    els.note = $("#note");
    els.noteCount = $("#noteCount");
    els.formSummary = $("#formSummary");
    els.formError = $("#formError");
    els.planForm = $("#planForm");
    els.generateBtn = $("#generateBtn");

    els.baseUrl = $("#baseUrl");
    els.model = $("#model");
    els.apiKey = $("#apiKey");
    els.apiStatus = $("#apiStatus");
    els.saveApiBtn = $("#saveApiBtn");
    els.amapKey = $("#amapKey");
    els.amapSecurity = $("#amapSecurity");
    els.amapStatus = $("#amapStatus");
    els.saveAmapBtn = $("#saveAmapBtn");

    els.resultTitle = $("#resultTitle");
    els.resultMeta = $("#resultMeta");
    els.saveState = $("#saveState");
    els.resultHomeBtn = $("#resultHomeBtn");
    els.shareBtn = $("#shareBtn");
    els.editReqBtn = $("#editReqBtn");
    els.lockBtn = $("#lockBtn");
    els.lockBtnText = $("#lockBtnText");
    els.lockBanner = $("#lockBanner");
    els.lockBannerUnlock = $("#lockBannerUnlock");
    els.editReqModal = $("#editReqModal");
    els.editBudgetInput = $("#editBudgetInput");
    els.editTagGroup = $("#editTagGroup");
    els.editPaceGroup = $("#editPaceGroup");
    els.editReqSubmit = $("#editReqSubmit");
    els.editReqHint = $("#editReqHint");
    els.applyDepartAllBtn = $("#applyDepartAllBtn");
    els.startHourSelect = $("#startHourSelect");
    els.routeModeGroup = $("#routeModeGroup");
    els.routeSourceHint = $("#routeSourceHint");
    els.riskBanner = $("#riskBanner");
    els.riskText = $("#riskText");
    els.riskLink = $("#riskLink");
    els.riskClose = $("#riskClose");
    els.planAPanel = $("#plan-a-panel");
    els.planBPanel = $("#plan-b-panel");
    els.planADays = $("#planADays");
    els.planBDays = $("#planBDays");
    els.planAStats = $("#planAStats");
    els.planBStats = $("#planBStats");
    els.plansGrid = $("#plansGrid");
    els.planAMapCard = $("#planAMapCard");
    els.planBMapCard = $("#planBMapCard");

    els.mapShell = $("#mapShell");
    els.mapCanvas = $("#mapCanvas");
    els.mapHost = $("#mapHost");
    els.mapLegend = $("#mapLegend");
    els.mapPopup = $("#mapPopup");
    els.mapTabs = $("#mapTabs");
    els.mapList = $("#mapList");
    els.mapListBtn = $("#mapListBtn");
    els.mapRouteBtn = $("#mapRouteBtn");
    els.mapBackLink = $("#mapBackLink");
    els.mapTitle = $("#mapTitle");
    els.mapMeta = $("#mapMeta");

    els.historyList = $("#historyList");
    els.historyEmpty = $("#historyEmpty");

    els.loading = $("#loading");
    els.loadingTitle = $("#loadingTitle");
    els.loadingText = $("#loadingText");
    els.toasts = $("#toasts");

    els.confirmModal = $("#confirmModal");
    els.confirmTitle = $("#confirmTitle");
    els.confirmText = $("#confirmText");
    els.confirmOk = $("#confirmOk");

    els.renameModal = $("#renameModal");
    els.renameInput = $("#renameInput");
    els.renameSubmit = $("#renameSubmit");

    els.refineModal = $("#refineModal");
    els.refineTitle = $("#refineTitle");
    els.refineSummary = $("#refineSummary");
    els.refineList = $("#refineList");
    els.refineConfirm = $("#refineConfirm");

    els.spotModal = $("#spotModal");
    els.spotModalName = $("#spotModalName");
    els.spotModalTags = $("#spotModalTags");
    els.spotModalIntro = $("#spotModalIntro");
    els.spotModalAddress = $("#spotModalAddress");
    els.spotModalOpen = $("#spotModalOpen");
    els.spotModalCost = $("#spotModalCost");
    els.spotModalDuration = $("#spotModalDuration");
    els.spotModalTelRow = $("#spotModalTelRow");
    els.spotModalTel = $("#spotModalTel");
    els.spotModalTips = $("#spotModalTips");
    els.spotModalFood = $("#spotModalFood");
    els.spotModalSrc = $("#spotModalSrc");
    els.spotModalImg = $("#spotModalImg");
    els.spotModalPlaceholder = $("#spotModalPlaceholder");
    els.spotModalImgNote = $("#spotModalImgNote");

    els.spotModalEdit = $("#spotModalEdit");
    els.spotEditHours = $("#spotEditHours");
    els.spotEditMinutes = $("#spotEditMinutes");
    els.spotEditCost = $("#spotEditCost");
    els.spotEditRange = $("#spotEditRange");
    els.spotEditSave = $("#spotEditSave");
    els.spotModalAdd = $("#spotModalAdd");
    els.spotAddPlan = $("#spotAddPlan");
    els.spotAddDay = $("#spotAddDay");
    els.spotAddPos = $("#spotAddPos");
    els.spotAddBtn = $("#spotAddBtn");

    els.statModal = $("#statModal");
    els.statModalTitle = $("#statModalTitle");
    els.statModalSummary = $("#statModalSummary");
    els.statModalBody = $("#statModalBody");

    els.shareModal = $("#shareModal");
    els.sharePlanGroup = $("#sharePlanGroup");
    els.shareCanvas = $("#shareCanvas");
    els.shareReadLinkBtn = $("#shareReadLinkBtn");
    els.shareEditLinkBtn = $("#shareEditLinkBtn");
    els.shareLinkBox = $("#shareLinkBox");
    els.shareLinkMode = $("#shareLinkMode");
    els.shareLinkInput = $("#shareLinkInput");
    els.shareLinkOpen = $("#shareLinkOpen");
    els.shareQqBtn = $("#shareQqBtn");
    els.shareCopyBtn = $("#shareCopyBtn");
    els.shareImgBtn = $("#shareImgBtn");

    els.shareBanner = $("#shareBanner");
    els.shareBannerTitle = $("#shareBannerTitle");
    els.shareBannerDesc = $("#shareBannerDesc");
    els.shareImportBtn = $("#shareImportBtn");
    els.accountBtn = $("#accountBtn");
    els.accountText = $("#accountText");
    els.authModal = $("#authModal");
    els.authPhone = $("#authPhone");
    els.authLoggedIn = $("#authLoggedIn");
    els.authLoggedOut = $("#authLoggedOut");
    els.authPhoneInput = $("#authPhoneInput");
    els.authCodeInput = $("#authCodeInput");
    els.authSendBtn = $("#authSendBtn");
    els.authLoginBtn = $("#authLoginBtn");
    els.authLogoutBtn = $("#authLogoutBtn");
    els.authHint = $("#authHint");
    els.authUrl = $("#authUrl");
    els.authKey = $("#authKey");
    els.authSaveConfigBtn = $("#authSaveConfigBtn");
    els.authTitle = $("#authTitle");
    els.authSub = $("#authSub");
    els.authChoosePane = $("#authChoosePane");
    els.authOtpPane = $("#authOtpPane");
    els.authPasswordPane = $("#authPasswordPane");
    els.authChangePane = $("#authChangePane");
    els.authWechatPane = $("#authWechatPane");
    els.authPwdPhone = $("#authPwdPhone");
    els.authPwdInput = $("#authPwdInput");
    els.authPwdLoginBtn = $("#authPwdLoginBtn");
    els.authPwdHint = $("#authPwdHint");
    els.authPwdChangeLink = $("#authPwdChangeLink");
    els.authChangeBtn = $("#authChangeBtn");
    els.authChangePhone = $("#authChangePhone");
    els.authChangeOldWrap = $("#authChangeOldWrap");
    els.authChangeOld = $("#authChangeOld");
    els.authChangeNew = $("#authChangeNew");
    els.authChangeConfirm = $("#authChangeConfirm");
    els.authChangeSubmit = $("#authChangeSubmit");
    els.authChangeHint = $("#authChangeHint");
    els.otherSpotsSection = $("#otherSpotsSection");
    els.otherSpotsPool = $("#otherSpotsPool");
    els.undoBtn = $("#undoBtn");
    els.refreshOtherSpotsBtn = $("#refreshOtherSpotsBtn");
  }

  function boot() {
    cacheElements();
    state.routePrefs = TMStorage.getRoutePrefs();

    loadCityData()
      .then(function (data) {
        if (!Array.isArray(data) || !data.length) throw new Error("景点库为空");
        state.data = data;
        populateCities();
        restoreForm();
        restoreApiConfig();
        restoreAmapConfig();
        initPaceTimeState();   // 首页节奏 time input 启/禁 + 读 DOM 值到 paceState
        applyNightPaceAdjust(); // 夜景标签可能在 restoreForm 里被回显
        bindEvents();
        updateHistoryBadge();
        updateAuthUI();
        if (window.TMAuth) {
          TMAuth.onChange(updateAuthUI);
          TMAuth.ensureSession().then(function () {
            updateAuthUI();
          });
        }
        if (!location.hash) {
          history.replaceState(null, "", "#/home");
        }
        route();
      })
      .catch(function (err) {
        hideLoading();
        toast(
          "景点库加载失败：" + (err && err.message ? err.message : "未知错误") +
            "。请通过本地服务器打开，或确认 js/city-spots-data.js 是否存在。",
          "error",
          6000
        );
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
