/** Public interaction, layout and accessibility checks for shipped browser components. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./browser-cdp.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const presentationModes = {
  web: [
    { name: "font-loading", width: 900, fontLoad: true },
    { name: "desktop", width: 1100 },
    { name: "large-phone", width: 750 },
    { name: "narrow", width: 360, dark: true },
    { name: "reduced", width: 390, reduced: true },
  ],
  portal: [
    { name: "caseload", width: 940, dark: true },
    { name: "narrow", width: 360, dark: true },
    { name: "paper", width: 850, print: true },
    { name: "reduced", width: 390, reduced: true, dark: true },
  ],
};

async function inspect(packageName, mode) {
  const results = [];
  const test = (name, observed, passed) => results.push({ name, observed, passed: !!passed });
  const q = (selector) => {
    const e = document.querySelector(selector);
    if (!e) throw new Error("Required presentation fixture is absent: " + selector);
    return e;
  };
  const visible = (selector) =>
    Array.from(document.querySelectorAll(selector)).filter((el) => el.getClientRects().length > 0);
  const style = (el, pseudo) => getComputedStyle(el, pseudo);
  const rect = (el) => el.getBoundingClientRect();
  const frames = () =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const rgb = (el) => style(el).backgroundColor;
  const duration = (view, property) =>
    view.transitionProperty.split(",").some((p, i) => {
      const times = view.transitionDuration.split(",");
      return (
        (p.trim() === property || p.trim() === "all") && parseFloat(times[i % times.length]) > 0
      );
    });
  const lines = (el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const text = walker.nextNode();
    if (!text || !text.textContent.includes("\n"))
      throw new Error("Expected a real multiline text node");
    const newline = text.textContent.indexOf("\n"),
      range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 1);
    const first = range.getBoundingClientRect().top;
    range.setStart(text, newline + 1);
    range.setEnd(text, newline + 2);
    return Math.round((range.getBoundingClientRect().top - first) * 100) / 100;
  };
  if (mode.print) {
    const prior = q("#prior-version p"),
      height = lines(prior);
    test(
      "printed prior versions preserve the clinician’s deliberate line break",
      height,
      height > 0,
    );
    return results;
  }
  const fieldScheme = style(q("input")).colorScheme,
    desiredScheme = mode.dark ? "dark" : "light";
  test(
    "native input controls follow the selected " + desiredScheme + " application appearance",
    fieldScheme,
    fieldScheme.includes(desiredScheme),
  );
  const pointers =
    packageName === "web"
      ? [
          ["navigation", ".nav-tabs__item,.bottom-nav__item"],
          ["entry scale choices", ".mood-item,.dot-item"],
          ["segmented choices", ".segmented__opt"],
          ["calendar movement", ".cal-arrow"],
          ["consent and reminder controls", ".checkbox,.toggle:not(:disabled)"],
          ["disclosure summaries", ".disclosure > summary"],
        ]
      : [["disclosure summaries", ".disclose > summary"]];
  for (const [kind, sel] of pointers) {
    const elements = visible(sel);
    if (!elements.length) continue;
    const cursors = [...new Set(elements.map((n) => style(n).cursor))];
    test(
      "enabled " + kind + " show a pointer affordance",
      cursors,
      cursors.length === 1 && cursors[0] === "pointer",
    );
  }
  const disabled = visible(packageName === "web" ? ".toggle:disabled" : ".btn:disabled");
  if (disabled.length)
    test(
      "disabled controls do not advertise clickability",
      disabled.map((el) => style(el).cursor),
      disabled.every((el) => style(el).cursor === "default"),
    );
  const inputs = visible(".textarea");
  if (inputs.length && packageName === "web")
    test(
      "editing a long journal permits vertical-only field resizing",
      style(inputs[0]).resize,
      style(inputs[0]).resize === "vertical",
    );
  const motions =
    packageName === "web"
      ? [
          ["buttons", ".btn", "background-color"],
          ["activity choices", ".chip", "background-color"],
          ["journal inputs", ".input", "border-color"],
          ["reminder switch", ".toggle", "background-color"],
          ["reminder knob", ".toggle", "transform", "::after"],
          ["consent box", ".checkbox__box", "background-color"],
          ["consent mark", ".checkbox__check", "opacity"],
          ["segmented views", ".segmented__opt", "background-color"],
          ["main tabs", ".nav-tabs__item", "background-color"],
          ["bottom navigation", ".bottom-nav__item", "background-color"],
          ["mood illustrations", ".mood-face", "transform"],
          ["energy cells", ".bar-bars__cell", "background-color"],
          ["sleep dots", ".dot", "transform"],
          ["calendar navigation", ".cal-arrow", "background-color"],
          ["days with a saved entry", ".cal-day--entry", "transform"],
          ["assessment completion", ".progress-fill", "width"],
          ["strength indicator", ".strength__bar", "background-color"],
          ["chart bars", ".chart__bar", "opacity"],
          ["disclosure links", ".disclosure > summary", "color"],
        ]
      : [
          ["buttons", ".btn", "background-color"],
          ["patient inputs", ".input", "border-color"],
          ["note templates", ".tpl-chip", "color"],
          ["password strength", ".pw-meter__bar", "background-color"],
        ];
  for (const [kind, sel, prop, pseudo] of motions) {
    const el = visible(sel)[0];
    if (!el) continue;
    const v = style(el, pseudo);
    const animated = duration(v, prop);
    test(
      (mode.reduced ? "reduced motion avoids" : "normal motion interpolates") +
        " " +
        kind +
        " " +
        prop,
      { properties: v.transitionProperty, durations: v.transitionDuration },
      mode.reduced ? !animated : animated,
    );
  }
  if (packageName === "web") {
    for (const [label, selector] of [
      ["time range options", "#translated-actions .segmented"],
      ["main navigation", "#translated-actions .nav-tabs"],
      ["entry date and mood", "#long-entry"],
    ]) {
      const holder = q(selector);
      if (!holder.getClientRects().length) continue;
      const items = Array.from(holder.children).filter((el) => el.getClientRects().length);
      test(
        "long " + label + " wrap onto additional lines at narrow widths",
        items.map((el) => rect(el).top),
        items.length > 1 && rect(items.at(-1)).top >= rect(items[0]).bottom - 1,
      );
    }
    const consent = q("#translated-actions .checkbox"),
      box = consent.querySelector(".checkbox__box");
    test(
      "the consent icon stays beside the first line of a wrapped caption",
      { icon: rect(box).top, label: rect(consent).top, height: rect(consent).height },
      rect(consent).height > rect(box).height * 1.5 &&
        rect(box).top < rect(consent).top + rect(box).height / 2,
    );
    if (mode.width === 750) {
      const main = q("main.app-main"),
        bound = rect(main);
      test(
        "the large-phone reading column remains centered with breathing room on both edges",
        { left: bound.left, right: bound.right, viewport: document.documentElement.clientWidth },
        bound.left > 2 && document.documentElement.clientWidth - bound.right > 2,
      );
    }
    const tap = visible(".cal-day--entry")[0],
      restDay = visible(".cal-day:disabled")[0],
      energy = visible(".bar-item")[0];
    test(
      "saved days advertise their action while unavailable dates remain inactive",
      [style(tap).cursor, style(restDay).cursor],
      style(tap).cursor === "pointer" && style(restDay).cursor === "default",
    );
    test(
      "energy choices advertise their action",
      style(energy).cursor,
      style(energy).cursor === "pointer",
    );
    const tones = [...q("#card-tones").children],
      surfaces = tones.map(rgb),
      edges = tones.map((n) => style(n).borderTopColor);
    test(
      "sensitive, destructive and ordinary cards have distinguishable surfaces",
      surfaces,
      new Set(surfaces).size === 3,
    );
    test(
      "sensitive, destructive and ordinary cards have distinguishable boundaries",
      edges,
      new Set(edges).size === 3,
    );
    test(
      "the sensitive card uses a subtle boundary distinct from its text ink",
      { edge: edges[1], ink: style(tones[1]).color },
      edges[1] !== style(tones[1]).color,
    );
    const mon = q("#session-time .mono"),
      parent = mon.parentElement;
    test(
      "session timestamps use compact spaced monospace type",
      {
        timestamp: style(mon).fontSize,
        body: style(parent).fontSize,
        tracking: style(mon).letterSpacing,
      },
      parseFloat(style(mon).fontSize) < parseFloat(style(parent).fontSize) &&
        parseFloat(style(mon).letterSpacing) > 0,
    );
    const clock = q("#recording-display .note");
    test(
      "the recording timer is more prominent than ordinary text",
      { timer: style(clock).fontSize, body: style(document.body).fontSize },
      parseFloat(style(clock).fontSize) > parseFloat(style(document.body).fontSize),
    );
    const note = q("#journal-lines .note");
    test("journal notes preserve explicit newlines", lines(note), lines(note) > 0);
    const block = q("#block-action");
    test(
      "the full-width journal action fills its available row",
      { row: rect(block).width, button: rect(block.firstElementChild).width },
      Math.abs(rect(block).width - rect(block.firstElementChild).width) < 1,
    );
    const timeline = q("#session-timeline"),
      [r1, r2] = timeline.children;
    test(
      "timeline entries stay ordered vertically",
      [rect(r1).bottom, rect(r2).top],
      rect(r2).top >= rect(r1).bottom - 1,
    );
    test(
      "a timeline timestamp is separated from its entry text",
      [rect(r1.children[0]).right, rect(r1.children[1]).left],
      rect(r1.children[1]).left > rect(r1.children[0]).right + 1,
    );
    const live = q("#live-notices .toast-host"),
      [t1, t2] = live.children;
    test(
      "simultaneous live notices remain visually separated",
      Math.abs(rect(t2).top - rect(t1).bottom),
      rect(t2).top > rect(t1).bottom + 1,
    );
    test(
      "a live status overlay lets pointer events pass through to the app",
      style(live).pointerEvents,
      style(live).pointerEvents === "none",
    );
    const mark = q(".checkbox__input:not(:checked)").parentElement.querySelector(
      ".checkbox__check",
    );
    if (mark) {
      const transform = style(mark).transform,
        factor = new DOMMatrixReadOnly(transform).a;
      test("the unselected checkmark is contracted before confirmation", factor, factor < 1);
    }
    const sel = getSelection(),
      rng = document.createRange();
    rng.selectNodeContents(note);
    sel.removeAllRanges();
    sel.addRange(rng);
    const highlight = style(note, "::selection").backgroundColor;
    test(
      "selected journal text has a theme-provided highlight",
      { selected: sel.toString().length, background: highlight },
      sel.toString().length > 0 && highlight !== "rgba(0, 0, 0, 0)" && highlight !== "transparent",
    );
    sel.removeAllRanges();
    const menu = visible(".more > button")[0];
    if (menu) {
      menu.click();
      await frames();
      const items = visible(".more__item");
      test(
        "expanded menu commands expose their action affordance",
        items.map((e) => style(e).cursor),
        items.length > 0 && items.every((el) => style(el).cursor === "pointer"),
      );
      const current = items.find((e) => e.getAttribute("aria-current") === "page"),
        danger = items.find((e) => e.classList.contains("more__item--danger"));
      if (current && danger) {
        test(
          "the current destination carries a distinct highlighted surface",
          { current: rgb(current), other: rgb(danger) },
          rgb(current) !== rgb(danger) && rgb(current) !== "rgba(0, 0, 0, 0)",
        );
        test(
          "sign out and the selected destination have different text treatments",
          { current: style(current).color, danger: style(danger).color },
          style(current).color !== style(danger).color,
        );
        test(
          "menu commands span the menu’s available content width",
          { command: rect(current).width, menu: rect(current.parentElement).width },
          rect(current).width >= rect(current.parentElement).width - 16,
        );
      }
      menu.click();
      await frames();
    }

    const disclosure = q("#evidence-disclosure summary");
    const chevron = disclosure.querySelector("svg");
    const label = disclosure.querySelector("span");
    const txt = document.createRange();
    txt.selectNodeContents(label);
    const labelBounds = txt.getBoundingClientRect();
    test(
      "the disclosure chevron and explanation are separated and vertically aligned",
      {
        iconRight: rect(chevron).right,
        textLeft: labelBounds.left,
        iconMiddle: rect(chevron).y + rect(chevron).height / 2,
        summaryMiddle: rect(disclosure).y + rect(disclosure).height / 2,
      },
      labelBounds.left > rect(chevron).right + 1 &&
        Math.abs(
          rect(chevron).y +
            rect(chevron).height / 2 -
            rect(disclosure).y -
            rect(disclosure).height / 2,
        ) <= 1,
    );
    const login = q("#actual-login");
    const loginHero = login.querySelector(".login-hero");
    const loginLogo = loginHero.querySelector("svg");
    const centerX = (el) => rect(el).left + rect(el).width / 2;
    const centerY = (el) => rect(el).top + rect(el).height / 2;
    const textMidline = (el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      const b = r.getBoundingClientRect();
      return b.left + b.width / 2;
    };
    test(
      "the sign-in logo is centered above the form",
      { logo: centerX(loginLogo), form: centerX(login.querySelector("form")) },
      Math.abs(centerX(loginLogo) - centerX(login.querySelector("form"))) <= 1,
    );
    const tagline = login.querySelector(".login-hero__tagline");
    test(
      "the sign-in title and tagline share the logo’s centerline",
      {
        tagline: textMidline(tagline),
        title: textMidline(login.querySelector(".login-hero__title")),
        logo: centerX(loginLogo),
      },
      Math.abs(textMidline(tagline) - centerX(loginLogo)) <= 1 &&
        Math.abs(textMidline(login.querySelector(".login-hero__title")) - centerX(loginLogo)) <= 1,
    );
    const signIn = login.querySelector("form .btn--block:not(.btn--ghost)");
    signIn.disabled = true;
    await Promise.all(signIn.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
    const disabledOpacity = Number(style(signIn).opacity);
    signIn.disabled = false;
    const enabledOpacity = Number(style(signIn).opacity);
    test(
      "an action regains full text contrast as soon as it is enabled",
      { disabledOpacity, enabledOpacity },
      disabledOpacity < 1 && enabledOpacity === 1,
    );
    const register = login.querySelector("form .btn--ghost");
    register.click();
    await frames();
    const pwEntry = login.querySelector("input[autocomplete=new-password]");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
      pwEntry,
      "Public-fixture-123!",
    );
    pwEntry.dispatchEvent(new Event("input", { bubbles: true }));
    await frames();
    const meter = login.querySelector(".strength");
    if (!meter) throw new Error("The registration field did not publish its strength meter");
    const bars = Array.from(meter.querySelectorAll(".strength__bar"));
    const caption = meter.querySelector(".note");
    test(
      "registration strength bars are centered alongside their audible status label",
      { bars: bars.map(centerY), label: centerY(caption) },
      bars.length === 4 && bars.every((bar) => Math.abs(centerY(bar) - centerY(caption)) < 1),
    );
    const art = q("#actual-onboarding .panel-art svg");
    const stem = q("#brand-color-reference svg path[stroke]");
    test(
      "the onboarding icon and brand stem share the application’s accent",
      { artwork: style(art).stroke, brand: style(stem).stroke },
      style(art).stroke === style(stem).stroke,
    );
    const surface = q("#card-tones .card--sensitive");
    const html = document.documentElement;
    const theme = html.getAttribute("data-theme");
    html.setAttribute("data-theme", "light");
    const lightBorder = style(surface).borderTopColor;
    html.setAttribute("data-theme", "dark");
    const darkBorder = style(surface).borderTopColor;
    if (theme === null) html.removeAttribute("data-theme");
    else html.setAttribute("data-theme", theme);
    test(
      "a sensitive card changes its border treatment with the user’s light or dark theme",
      { light: lightBorder, dark: darkBorder },
      lightBorder !== darkBorder,
    );
    const entryButtons = q("#armed-history-entry").querySelectorAll(".row > button");
    test(
      "the confirmed-delete and cancel buttons wrap into reachable rows in a narrow history card",
      Array.from(entryButtons, (el) => ({
        top: rect(el).top,
        left: rect(el).left,
        right: rect(el).right,
      })),
      rect(entryButtons[2]).top >= rect(entryButtons[0]).bottom &&
        Array.from(entryButtons).every(
          (el) => rect(el).right <= rect(q("#armed-history-entry")).right,
        ),
    );
    const swatches = q("#full-month-legend").querySelectorAll(".cal-legend__swatch");
    test(
      "both month legend swatches stay visible while the longer labels wrap",
      Array.from(swatches, (el) => ({ width: rect(el).width, top: rect(el).top })),
      rect(swatches[1]).top >= rect(swatches[0]).bottom &&
        rect(swatches[1]).width >= rect(swatches[0]).width - 1,
    );
    const firstSwitch = q("#reminder-width .toggle");
    const referenceSwitch = document.querySelector("main .toggle");
    test(
      "a reminder switch keeps the same track width beside a long label",
      { labelled: rect(firstSwitch).width, ordinary: rect(referenceSwitch).width },
      Math.abs(rect(firstSwitch).width - rect(referenceSwitch).width) <= 1,
    );
    const avatar = q("#patient-avatar-width .avatar");
    test(
      "the journal reader’s initials stay in a circular avatar beside a long label",
      { width: rect(avatar).width, height: rect(avatar).height },
      Math.abs(rect(avatar).width - rect(avatar).height) <= 1,
    );
    q("#save-notice").click();
    await frames();
    const added = q("#live-notices .toast:last-child");
    if (added.textContent !== "Saved for this session")
      throw new Error("Saving must publish the real new notice");
    const entrance = added.getAnimations().find((a) => a instanceof CSSAnimation);
    if (mode.reduced)
      test(
        "reduced motion publishes a new notice without an entrance animation",
        !!entrance,
        !entrance,
      );
    else {
      let initial = null,
        ending = null,
        offset = null;
      if (entrance) {
        entrance.pause();
        entrance.currentTime = 0;
        initial = Number(style(added).opacity);
        offset = new DOMMatrixReadOnly(style(added).transform).m42;
        entrance.currentTime = Number(entrance.effect.getTiming().duration);
        ending = Number(style(added).opacity);
      }
      test(
        "a newly published status notice stays legible throughout its entrance",
        { initial, ending },
        initial === 1 && ending === 1,
      );
      test(
        "a newly published status notice rises into place",
        offset,
        offset !== null && offset > 0,
      );
    }
    q("#open-long-dialog").click();
    await frames();
    const dialog = q("[role=dialog]"),
      backdrop = dialog.closest(".dialog-backdrop");
    if (mode.width < 400) {
      const [accept, back] = dialog.querySelectorAll(".dialog__actions button");
      test(
        "long privacy choices have separate scan lines on a phone",
        { firstBottom: rect(accept).bottom, secondTop: rect(back).top },
        rect(back).top >= rect(accept).bottom,
      );
    }
    test(
      "a long privacy dialog fits the viewport and scrolls to its final action",
      {
        height: rect(dialog).height,
        scroll: dialog.scrollHeight,
        overflow: style(dialog).overflowY,
      },
      rect(dialog).height < innerHeight &&
        dialog.scrollHeight > dialog.clientHeight &&
        ["auto", "scroll"].includes(style(dialog).overflowY),
    );
    if (!mode.reduced) {
      const dialogAnimation = dialog.getAnimations().find((animation) => animation instanceof CSSAnimation);
      const scrimAnimation = backdrop.getAnimations().find((animation) => animation instanceof CSSAnimation);
      if (!dialogAnimation || !scrimAnimation) throw new Error("The dialog and scrim must animate with normal motion");
      dialogAnimation.pause();
      scrimAnimation.pause();
      dialogAnimation.currentTime = 0;
      scrimAnimation.currentTime = 0;
      const start = { dialog: Number(style(dialog).opacity), backdrop: Number(style(backdrop).opacity), scrim: style(backdrop).backgroundColor };
      const transform = new DOMMatrixReadOnly(style(dialog).transform);
      dialogAnimation.currentTime = Number(dialogAnimation.effect.getTiming().duration);
      scrimAnimation.currentTime = Number(scrimAnimation.effect.getTiming().duration);
      const end = { dialog: Number(style(dialog).opacity), backdrop: Number(style(backdrop).opacity), scrim: style(backdrop).backgroundColor };
      test(
        "the dialog stays legible while the scrim darkens",
        { start, end },
        start.dialog === 1 && end.dialog === 1 && start.backdrop === 1 && end.backdrop === 1 &&
          start.scrim === "rgba(0, 0, 0, 0)" && end.scrim !== start.scrim,
      );
      test(
        "the newly opened dialog settles into position",
        { rise: transform.m42, scale: transform.a },
        transform.m42 > 0 && transform.a < 1,
      );
    }
  } else {
    const shell = q("#new-caseload"),
      header = shell.querySelector("header"),
      heading = header.querySelector("h1"),
      action = header.querySelector("button"),
      status = shell.querySelector("p"),
      login = q("#compact-login"),
      qr = q("#compact-qr");
    test(
      "a short caseload shell still fills the available screen height",
      { shell: rect(shell).height, screen: innerHeight },
      rect(shell).height >= innerHeight - 1,
    );
    test(
      "the short caseload status is visibly separated from its toolbar",
      [rect(header).bottom, rect(status).top],
      rect(status).top > rect(header).bottom + 1,
    );
    test(
      "long caseload heading and account action can use separate lines",
      [rect(heading).bottom, rect(action).top],
      rect(action).top >= rect(heading).bottom - 1,
    );
    test(
      "the clinician login form fits its enclosing narrow column",
      [rect(login).width, rect(login.parentElement).width],
      rect(login).width <= rect(login.parentElement).width + 1,
    );
    test(
      "the authenticator QR remains square and fits the narrow setup column",
      [rect(qr).width, rect(qr).height, rect(qr.parentElement).width],
      Math.abs(rect(qr).width - rect(qr).height) < 2 &&
        rect(qr).width <= rect(qr.parentElement).width + 1,
    );
    const select = visible(".select-wrap select")[0];
    if (select) {
      const pad = parseFloat(style(select).paddingRight),
        marker = style(select.parentElement, "::after"),
        arrow =
          parseFloat(marker.borderLeftWidth) +
          parseFloat(marker.borderRightWidth) +
          parseFloat(marker.right);
      test(
        "long patient labels leave room for the select indicator",
        { textPadding: pad, indicator: arrow },
        pad >= arrow,
      );
    }
    const password = q("#narrow-password"),
      pw = q("#narrow-password input"),
      reveal = q("#narrow-password button");
    test(
      "a password and its reveal action fit together in a narrow form",
      { right: rect(reveal).right, form: rect(password).right, input: rect(pw).width },
      rect(reveal).right <= rect(password).right + 1 && rect(pw).width > 0,
    );
    const summary = visible(".disclose > summary")[0];
    if (summary) {
      summary.focus();
      const f = style(summary);
      test(
        "keyboard-focused disclosures have an explicit visible focus ring",
        {
          active: document.activeElement === summary,
          focusVisible: summary.matches(":focus-visible"),
          style: f.outlineStyle,
          width: f.outlineWidth,
        },
        document.activeElement === summary &&
          summary.matches(":focus-visible") &&
          f.outlineStyle === "solid" &&
          parseFloat(f.outlineWidth) >= 2,
      );
    }
    const field = q("#pending-consent"),
      input = field.querySelector("input");
    test(
      "the checkbox aligns with the start of a wrapped patient-consent label",
      { box: rect(input).y, row: rect(field).y, height: rect(field).height },
      rect(field).height > rect(input).height * 1.5 &&
        rect(input).y < rect(field).y + rect(input).height / 2,
    );
    for (const name of [".mono-secret", ".mono-uri"]) {
      const el = q("#auth-secret " + name);
      test(
        "narrow authenticator " + name.slice(1) + " wraps inside the card",
        { scroll: el.scrollWidth, client: el.clientWidth },
        el.scrollWidth <= el.clientWidth + 1,
      );
    }
    for (const [name, selector] of [
      ["chart actions", "#patient-actions"],
      ["recovery codes and acknowledgment", "#recover-actions"],
    ]) {
      const box = q(selector),
        [a, b] = box.children;
      test(
        name + " occupy separate spaced rows",
        [rect(a).bottom, rect(b).top],
        rect(b).top > rect(a).bottom + 1,
      );
    }
    const recovery = q("#recover-actions");
    const recoveryGap =
      rect(recovery.lastElementChild).top - rect(recovery.firstElementChild).bottom;
    test(
      "the recovery acknowledgment is separated from the selectable codes by at least half a text em",
      { clearance: recoveryGap, textHeight: parseFloat(style(recovery).fontSize) },
      recoveryGap >= parseFloat(style(recovery).fontSize) / 2,
    );
    const chartPanel = q("#clinical-charts");
    for (const chart of chartPanel.querySelectorAll("svg")) {
      test(
        chart.getAttribute("aria-label") + " uses the available chart column",
        { plot: rect(chart).width, available: rect(chartPanel).width },
        Math.abs(rect(chart).width - rect(chartPanel).width) <= 1,
      );
    }
    const arrow = visible(".select-wrap")[0];
    if (arrow)
      test(
        "the select indicator lets clicks reach the real field",
        style(arrow, "::after").pointerEvents,
        style(arrow, "::after").pointerEvents === "none",
      );
  }
  return results;
}

async function exercisePointer(tab, mode) {
  const results = [];
  const result = (name, observed, passed) => results.push({ name, observed, passed: !!passed });
  const computed = (selector) =>
    tab.evaluate(
      "(()=>{const e=document.querySelector(" +
        JSON.stringify(selector) +
        "),s=getComputedStyle(e);return {color:s.color,surface:s.backgroundColor,opacity:s.opacity,transform:s.transform,cursor:s.cursor,transition:s.transitionDuration}})()",
    );
  const move = async (selector) => {
    const point = await tab.evaluate(
      "(async()=>{const e=document.querySelector(" +
        JSON.stringify(selector) +
        ");e.scrollIntoView({block:'center'});await new Promise(r=>requestAnimationFrame(r));const b=e.getBoundingClientRect();return{x:b.left+b.width/2,y:b.top+b.height/2}})()",
    );
    await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    await tab.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
    await tab.evaluate(
      "document.getAnimations().filter(a=>a instanceof CSSTransition).forEach(a=>a.finish());true",
    );
  };
  await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
  await tab.evaluate("document.querySelector('#command-menu .more > button').click();true");
  await tab.waitFor("!!document.querySelector('#command-menu [role=menuitem]')");
  const item = "#command-menu [role=menuitem]",
    normal = item + ":nth-child(2)";
  const neutral = await computed(normal),
    current = await computed(item + "[aria-current=page]"),
    danger = await computed(item + ".more__item--danger"),
    panel = await computed("#command-menu [role=menu]");
  result(
    "a resting unselected action blends into its menu surface",
    { action: neutral.surface, menu: panel.surface },
    neutral.surface === "rgba(0, 0, 0, 0)" || neutral.surface === panel.surface,
  );
  result(
    "the selected menu destination is distinguished from neutral actions by its text treatment",
    { active: current.color, other: neutral.color },
    current.color !== neutral.color,
  );
  result(
    "the sign-out action has a distinct danger text treatment",
    { danger: danger.color, other: neutral.color },
    danger.color !== neutral.color,
  );
  const positiveDuration = neutral.transition.split(",").some((v) => parseFloat(v) > 0);
  result(
    (mode.reduced ? "reduced motion suppresses" : "normal motion permits") +
      " menu state transitions",
    neutral.transition,
    mode.reduced ? !positiveDuration : positiveDuration,
  );
  await move(normal);
  const hover = await computed(normal);
  result(
    "pointing at an unselected menu command changes its surface",
    { before: neutral.surface, pointed: hover.surface },
    hover.surface !== neutral.surface,
  );
  result(
    "pointing at an unselected menu command changes its text emphasis",
    { before: neutral.color, pointed: hover.color },
    hover.color !== neutral.color,
  );
  await tab.evaluate("document.querySelector('#command-menu .more > button').click();true");
  const mood = ".mood-item:not([aria-pressed=true])";
  await move(mood);
  const moved = await tab.evaluate(
    "new DOMMatrixReadOnly(getComputedStyle(document.querySelector(" +
      JSON.stringify(mood + " .mood-face") +
      ")).transform).m42",
  );
  result("pointing at a mood raises that choice above its resting position", moved, moved < 0);
  const previous = ".chart__bar:not(.chart__bar--last)";
  const normalBar = await computed(previous);
  const latest = await computed(".chart__bar--last");
  await move(previous);
  const pointedBar = await computed(previous);
  result(
    "pointing at an earlier chart bar gives it the same visual emphasis as the latest entry",
    { resting: normalBar.opacity, pointed: pointedBar.opacity, latest: latest.opacity },
    Number(normalBar.opacity) < Number(latest.opacity) && pointedBar.opacity === latest.opacity,
  );
  const summary = ".disclosure > summary";
  await tab.evaluate(
    "(()=>{const e=document.querySelector('.disclosure');if(e.open)e.querySelector('summary').click();return !e.open})()",
  );
  await tab.evaluate(
    "document.getAnimations().filter(a=>a instanceof CSSTransition).forEach(a=>a.finish());true",
  );
  const closed = await computed(summary);
  await move(summary);
  const pointedSummary = await computed(summary);
  result(
    "pointing at a closed disclosure emphasizes its action text",
    { resting: closed.color, pointed: pointedSummary.color },
    closed.color !== pointedSummary.color,
  );
  await tab.evaluate("document.querySelector('.disclosure > summary').click();true");
  await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
  return results;
}
export async function startPresentationSession(packageRoot) {
  packageRoot = resolve(packageRoot);
  const pkg = basename(packageRoot);
  assert(Object.hasOwn(presentationModes, pkg));
  const req = createRequire(join(packageRoot, "package.json")),
    build = req("esbuild").build;
  const bundle = await build({
    entryPoints: [join(packageRoot, "tests/browser-visual/presentation.tsx")],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    define: {
      "import.meta.env": JSON.stringify({ MODE: "test", DEV: false, PROD: false }),
      "process.env.NODE_ENV": '"production"',
    },
  });
  const bytes = bundle.outputFiles[0].contents,
    names = pkg === "web" ? ["app.css"] : ["portal.css", "print.css"];
  const styles = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [name, await readFile(join(packageRoot, "public", name), "utf8")]),
    ),
  );
  let html = "",
    fontGate = null;
  const web = createServer(async (req, res) => {
    try {
      const route = new URL(req.url, "http://localhost").pathname;
      if (route === "/") {
        res.setHeader("Content-Type", "text/html;charset=utf-8");
        res.end(html);
        return;
      }
      if (route === "/fixture.js") {
        res.setHeader("Content-Type", "text/javascript");
        res.end(bytes);
        return;
      }
      const publicRoot = resolve(packageRoot, "public"),
        file = resolve(publicRoot, decodeURIComponent(route.slice(1)));
      assert(file.startsWith(publicRoot + sep));
      if (fontGate && file.endsWith(".woff2")) await fontGate.wait;
      res.end(await readFile(file));
    } catch {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((resolve, reject) => {
    web.once("error", reject);
    web.listen(0, "127.0.0.1", resolve);
  });
  let browser;
  const close = async () => {
    try {
      fontGate?.release();
      await browser?.close();
    } finally {
      web.closeAllConnections();
      await new Promise((r) => web.close(r));
    }
  };
  try {
    browser = await launchBrowser();
    const tab = await browser.page();
    let run = 0;
    const observe = async (mode, override = {}) => {
      const css = { ...styles, ...override };
      html =
        '<!doctype html><html data-theme="' +
        (mode.dark ? "dark" : "light") +
        '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
        names
          .map(
            (n) =>
              '<style id="' +
              n +
              '"' +
              (n === "print.css" ? ' media="print"' : "") +
              ">" +
              css[n] +
              "</style>",
          )
          .join("") +
        '</head><body><div id="root"></div><div id="contract-root"></div><script src="/fixture.js"></script></body></html>';
      if (fontGate) {
        fontGate.release();
        fontGate = null;
      }
      if (mode.fontLoad) {
        let release;
        const wait = new Promise((r) => (release = r));
        fontGate = { wait, release };
      }
      await tab.send("Network.setCacheDisabled", { cacheDisabled: true });
      await tab.viewport(mode.width);
      await tab.send("Emulation.setEmulatedMedia", {
        media: mode.print ? "print" : "screen",
        features: [
          { name: "prefers-reduced-motion", value: mode.reduced ? "reduce" : "no-preference" },
        ],
      });
      const address = "http://127.0.0.1:" + web.address().port + "/?case=" + ++run;
      if (mode.fontLoad) await tab.send("Page.navigate", { url: address });
      else await tab.navigate(address);
      await tab.waitFor(
        "!!document.querySelector('#presentation-contracts') && !!document.querySelector('main button')",
      );
      if (!mode.fontLoad) await tab.evaluate("document.fonts.ready.then(()=>true)");
      for (const name of names) {
        assert.equal(
          await tab.evaluate("document.getElementById(" + JSON.stringify(name) + ").textContent"),
          css[name],
        );
      }
      if (mode.fontLoad) {
        try {
          await tab.waitFor(
            "document.fonts.status==='loading' && !!document.querySelector('#font-availability [data-weight]')",
          );
          await tab.evaluate(
            "document.querySelector('#font-availability').scrollIntoView({block:'center'});new Promise(r=>setTimeout(r,240))",
          );
          const samples = await tab.evaluate(
            "Array.from(document.querySelectorAll('#font-availability [data-weight]'),e=>{const b=e.getBoundingClientRect();return {weight:Number(e.dataset.weight),x:b.x+scrollX,y:b.y+scrollY,width:b.width,height:b.height}})",
          );
          const cases = [];
          for (const { weight, ...clip } of samples) {
            assert.equal(
              await tab.evaluate(
                "document.fonts.check(" + JSON.stringify(weight + " 24px Nunito") + ")",
              ),
              false,
              "The requested font must still be in flight",
            );
            const { data } = await tab.send("Page.captureScreenshot", {
              format: "png",
              clip: { ...clip, scale: 1 },
              captureBeyondViewport: true,
            });
            const ink = await tab.evaluate(
              "(async()=>{const image=await createImageBitmap(await(await fetch(" +
                JSON.stringify("data:image/png;base64," + data) +
                ")).blob());const canvas=new OffscreenCanvas(image.width,image.height),ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);const pixels=ctx.getImageData(0,0,image.width,image.height).data;let dark=0;for(let i=0;i<pixels.length;i+=4)if(pixels[i+3]>220&&Math.max(pixels[i],pixels[i+1],pixels[i+2])<140)dark++;return dark;})()",
            );
            cases.push({
              name:
                "journal text at weight " +
                weight +
                " remains visibly readable before the font download completes",
              observed: { visibleInkPixels: ink, pendingFont: true },
              passed: ink > 20,
            });
          }
          return {
            mode: mode.name,
            cases,
            sourceHashes: Object.fromEntries(names.map((n) => [n, hash(css[n])])),
          };
        } finally {
          fontGate.release();
          fontGate = null;
        }
      }
      const pointerCases = pkg === "web" ? await exercisePointer(tab, mode) : [];
      const cases = await tab.evaluate(
        "(" + inspect.toString() + ")(" + JSON.stringify(pkg) + "," + JSON.stringify(mode) + ")",
      );
      return {
        mode: mode.name,
        cases: [...pointerCases, ...cases],
        sourceHashes: Object.fromEntries(names.map((n) => [n, hash(css[n])])),
      };
    };
    return { observe, close, styles, version: browser.version.product, bundleSha256: hash(bytes) };
  } catch (e) {
    await close();
    throw e;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] || "web"),
    s = await startPresentationSession(root);
  try {
    for (const mode of presentationModes[basename(root)]) {
      const result = await s.observe(mode);
      for (const v of result.cases) if (!v.passed) console.error(mode.name, v.name, v.observed);
      assert(
        result.cases.length && result.cases.every((v) => v.passed),
        mode.name + " presentation constraints",
      );
      console.log(mode.name + " " + result.cases.length + " presentation checks passed");
    }
  } finally {
    await s.close();
  }
}
