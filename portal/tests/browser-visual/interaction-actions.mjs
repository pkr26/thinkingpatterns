import assert from "node:assert/strict";
export async function runPortalInteraction(tab, name) {
  const page = (fn, ...args) =>
    tab.evaluate(
      "(" +
        fn.toString() +
        ")(" +
        args.map((s) => JSON.stringify(s)).join(",") +
        ")",
    );
  async function mouse(type, x, y, down = false) {
    await tab.send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: type === "mouseMoved" && !down ? "none" : "left",
      buttons: down ? 1 : 0,
      clickCount: type === "mouseMoved" ? 0 : 1,
    });
  }
  await tab.send("Page.bringToFront");
  const frame = () =>
    tab.evaluate(
      "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))",
    );
  async function target(sel, edge = false) {
    await page(
      (s) =>
        document
          .querySelector(s)
          .scrollIntoView({ block: "center", behavior: "instant" }),
      sel,
    );
    await frame();
    const p = await page(
      (s, e) => {
        const v = document.querySelector(s);
        v.scrollIntoView({ block: "center" });
        window.scrollTo(0, scrollY);
        const b = v.getBoundingClientRect();
        const x = e ? b.right - 3 : b.x + b.width / 2,
          y = e ? b.bottom - 3 : b.y + b.height / 2;
        const hit = document.elementFromPoint(x, y);
        return {
          x,
          y,
          w: b.width,
          h: b.height,
          hit: !!hit && (v === hit || v.contains(hit)),
          view: innerWidth,
        };
      },
      sel,
      edge,
    );
    return p;
  }
  const click = async (p) => {
    if (!p.hit) return false;
    await mouse("mouseMoved", p.x, p.y);
    await mouse("mousePressed", p.x, p.y, true);
    await mouse("mouseReleased", p.x, p.y);
    await frame();
    return true;
  };

  if (name.startsWith("login-password-")) {
    const input = ".field__row input",
      toggle = ".field__row button";
    const state = () =>
      page((selector) => {
        const e = document.querySelector(selector),
          s = getComputedStyle(e),
          b = e.getBoundingClientRect();
        const q = e.parentElement
            .querySelector("button")
            .getBoundingClientRect(),
          parent = e.parentElement.getBoundingClientRect();
        // The input's border box includes horizontal padding and borders.
        const lane =
          b.width -
          [
            s.paddingLeft,
            s.paddingRight,
            s.borderLeftWidth,
            s.borderRightWidth,
          ].reduce((n, v) => n + parseFloat(v), 0);
        const c = document.createElement("canvas").getContext("2d");
        c.font = s.font;
        return {
          lane,
          value: e.value,
          type: e.type,
          toggleFits:
            q.left >= parent.left - 0.5 && q.right <= parent.right + 0.5,
          characterWidth: c.measureText("M").width,
        };
      }, input);
    await click(await target(input));
    await tab.send("Input.insertText", { text: "local-example" });
    const hidden = await state();
    await click(await target(toggle));
    const revealed = await state();
    return {
      typed: hidden.value === "local-example" && hidden.type === "password",
      revealed: revealed.value === "local-example" && revealed.type === "text",
      hiddenLane: hidden.lane,
      revealedLane: revealed.lane,
      characterWidth: revealed.characterWidth,
      toggleFits: hidden.toggleFits && revealed.toggleFits,
    };
  }
  if (name === "chart-caption")
    return page(() => {
      const e = document.querySelector("svg.trend"),
        caption = e.nextElementSibling;
      return {
        caption: caption.textContent,
        gap:
          caption.getBoundingClientRect().top -
          e.getBoundingClientRect().bottom,
        graphMargin: parseFloat(getComputedStyle(e).marginBottom),
        captionMargin: parseFloat(getComputedStyle(caption).marginTop),
      };
    });
  if (name === "toolbar-centering")
    return page(() => {
      const bar = document.querySelector(".toolbar"),
        e = bar.querySelector("button"),
        select = bar.querySelector("select"),
        r = e.getBoundingClientRect(),
        other = select.getBoundingClientRect(),
        style = getComputedStyle(e),
        range = document.createRange();
      range.selectNodeContents(e);
      return {
        oneLine: range.getClientRects().length === 1,
        buttonHeight: r.height,
        naturalHeight: [
          style.lineHeight,
          style.paddingTop,
          style.paddingBottom,
          style.borderTopWidth,
          style.borderBottomWidth,
        ].reduce((n, v) => n + parseFloat(v), 0),
        centerDelta: r.y + r.height / 2 - other.y - other.height / 2,
      };
    });
  if (name === "resize") {
    const p = await target("textarea.textarea", true);
    assert(p.hit);
    await mouse("mouseMoved", p.x, p.y);
    await mouse("mousePressed", p.x, p.y, true);
    for (let i = 1; i <= 8; i++)
      await mouse("mouseMoved", p.x - 10 * i, p.y + 6 * i, true);
    await mouse("mouseReleased", p.x - 80, p.y + 48);
    await frame();
    const b = await page(() => {
      const x = document
        .querySelector("textarea.textarea")
        .getBoundingClientRect();
      return { w: x.width, h: x.height };
    });
    return {
      widthChanged: b.w - p.w,
      heightChanged: b.h - p.h,
      handleHit: p.hit,
    };
  }
  if (name === "select-cursor") {
    const p = await target("select.select");
    assert(p.hit);
    await mouse("mouseMoved", p.x, p.y);
    await frame();
    const before = await page(
      (x, y) => {
        const e = document.elementFromPoint(x, y);
        return {
          type: e.tagName,
          cursor: getComputedStyle(e).cursor,
          hover: e.matches(":hover"),
          value: e.value,
        };
      },
      p.x,
      p.y,
    );
    await tab.evaluate('document.querySelector("select.select").focus()');
    await tab.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "ArrowDown",
      code: "ArrowDown",
      windowsVirtualKeyCode: 40,
    });
    await tab.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "ArrowDown",
      code: "ArrowDown",
      windowsVirtualKeyCode: 40,
    });
    await tab.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
    });
    await tab.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
    });
    await frame();
    return {
      ...before,
      newValue: await tab.evaluate(
        'document.querySelector("select.select").value',
      ),
    };
  }
  if (name === "summary-select") {
    const p = await target(".disclose > summary");
    assert(p.hit);
    const a = await page(() => {
      const e = document.querySelector(".disclose > summary"),
        n = [...e.childNodes].find((n) => n.nodeType === 3),
        r = document.createRange();
      r.selectNodeContents(n);
      const b = r.getClientRects()[0];
      getSelection().removeAllRanges();
      return {
        a: b.left + 2,
        b: Math.min(b.right - 2, b.left + 100),
        y: b.top + b.height / 2,
        label: e.textContent,
      };
    });
    await mouse("mouseMoved", a.a, a.y);
    await mouse("mousePressed", a.a, a.y, true);
    for (let i = 1; i <= 6; i++)
      await mouse("mouseMoved", a.a + ((a.b - a.a) * i) / 6, a.y, true);
    await mouse("mouseReleased", a.b, a.y);
    await frame();
    return {
      selected: await tab.evaluate("getSelection().toString()"),
      label: a.label,
    };
  }
  if (name === "templates") {
    const count = await tab.evaluate(
      'document.querySelectorAll(".tpl-row .tpl-chip").length',
    );
    assert(count >= 3);
    const p = await target(".tpl-row .tpl-chip:last-child");
    const view = await page(() => {
      const e = document.querySelector(".tpl-row .tpl-chip:last-child");
      return {
        label: e.textContent,
        right: e.getBoundingClientRect().right,
        viewport: document.documentElement.clientWidth,
        scroll: scrollX,
        available: document.querySelector(".tpl-row").clientWidth,
        contents: document.querySelector(".tpl-row").scrollWidth,
      };
    });
    const hit = await click(p);
    const value = await tab.evaluate(
      'document.querySelector("textarea.textarea").value',
    );
    return {
      lastTemplateFullyVisible: view.right <= view.viewport + 0.5,
      centerHit: hit,
      filled: value.startsWith(view.label),
      ...view,
    };
  }
  if (name === "wrap-actions") {
    const r = await page(() => {
      const row = document.querySelector(".row--wrap");
      const children = [...row.children],
        boxes = children.map((e) => {
          const r = document.createRange();
          r.selectNodeContents(e);
          return {
            label: e.textContent,
            y: e.getBoundingClientRect().y,
            lines: Array.from(r.getClientRects()).filter(
              (x) => x.width && x.height,
            ).length,
          };
        });
      return {
        labels: boxes.map((e) => e.label),
        buttonsOnDifferentRows: Math.abs(boxes[0].y - boxes[1].y) > 15,
        buttonLabelLineCount: boxes.map((e) => e.lines),
        rowHeight: row.getBoundingClientRect().height,
      };
    });
    return r;
  }
  if (name === "translation-font" || name === "translation-ink") {
    const p = await target("button.link-button");
    assert(p.hit);
    const before = await page(() => {
      const e = document.querySelector("button.link-button"),
        r = document.createRange();
      r.selectNodeContents(e);
      return {
        height: e.getBoundingClientRect().height,
        width: e.getBoundingClientRect().width,
        inkWidth: r.getBoundingClientRect().width,
        text: e.textContent,
        color: getComputedStyle(e).color,
        contextColor: getComputedStyle(e.parentElement).color,
        contextFont: getComputedStyle(e.parentElement).fontSize,
        font: getComputedStyle(e).fontSize,
        displayed: document.querySelector(".entry-text").innerText,
      };
    });
    await click(p);
    const after = await page(() => ({
      text: document.querySelector("button.link-button").textContent,
      displayed: document.querySelector(".entry-text").innerText,
    }));
    return { before, after };
  }
}
