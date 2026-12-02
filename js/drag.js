/* ==========================================================================
   drag.js · 拖拽排序封装（基于 SortableJS）
   - 支持同一天内调换顺序
   - 支持景点卡片跨天拖拽
   - 拖拽结束后由 app.js 读取 DOM 重建数据
   ========================================================================== */
(function (global) {
  "use strict";

  var instances = [];

  function destroy() {
    instances.forEach(function (item) {
      try {
        item.destroy();
      } catch (err) {
        /* 忽略已销毁实例 */
      }
    });
    instances = [];
  }

  /**
   * @param {HTMLElement} root 方案容器
   * @param {{group:string,onChange:Function,onStart?:Function}} options
   */
  function init(root, options) {
    if (!root || typeof global.Sortable === "undefined") return;
    var bodies = root.querySelectorAll("[data-day-body]");
    // 其他景点池本身没有 [data-day-body]，用 data-drag-list 标记它自己就是一个可拖列表
    if (!bodies.length && root.hasAttribute("data-drag-list")) {
      bodies = [root];
    }
    var lastDay = null;

    function clearOver() {
      root.querySelectorAll(".day.is-over").forEach(function (day) {
        day.classList.remove("is-over");
      });
      lastDay = null;
    }

    bodies.forEach(function (body) {
      var instance = global.Sortable.create(body, {
        group: {
          name: options.group,
          pull: true,
          put: true,
        },
        animation: 200,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        ghostClass: "sortable-ghost",
        chosenClass: "sortable-chosen",
        dragClass: "sortable-drag",
        forceFallback: false,
        fallbackOnBody: true,
        swapThreshold: 0.65,
        emptyInsertThreshold: 12,
        onStart: function (evt) {
          var day = evt.from.closest(".day");
          if (day) day.classList.add("is-over");
          lastDay = day;
          if (options.onStart) options.onStart();
        },
        onMove: function (evt) {
          var day = evt.to ? evt.to.closest(".day") : null;
          if (day && day !== lastDay) {
            if (lastDay) lastDay.classList.remove("is-over");
            day.classList.add("is-over");
            lastDay = day;
          }
          return true;
        },
        onEnd: function (evt) {
          clearOver();
          if (options.onChange) options.onChange(evt);
        },
      });
      instances.push(instance);
    });
  }

  global.TMDrag = {
    init: init,
    destroy: destroy,
  };
})(window);
