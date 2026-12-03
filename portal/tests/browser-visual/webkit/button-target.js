async function measureControlInk(png, masked, restored) {
  const b = window.subjectControl;
  const rect = b.getBoundingClientRect(),
    r = document.createRange();
  r.selectNodeContents(b.firstChild);
  const lines = [...r.getClientRects()].map((a) => ({
    x: a.x,
    y: a.y,
    w: a.width,
    h: a.height,
  }));
  const im = await createImageBitmap(
    await (await fetch("data:image/png;base64," + png)).blob(),
  );
  const c = document.createElement("canvas");
  c.width = im.width;
  c.height = im.height;
  const ctx = c.getContext("2d");
  ctx.drawImage(im, 0, 0);
  const pixels = ctx.getImageData(0, 0, c.width, c.height).data;
  async function decode(png) {
    const img = await createImageBitmap(
      await (await fetch("data:image/png;base64," + png)).blob(),
    );
    if (img.width !== c.width || img.height !== c.height)
      throw new Error("Native image dimensions changed");
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, c.width, c.height).data;
  }
  const withoutGlyphs = await decode(masked),
    repainted = await decode(restored);
  const rgb = (v) =>
      v
        .match(/[\d.]+/g)
        .map(Number)
        .slice(0, 3),
    ink = rgb(getComputedStyle(b).color),
    background = rgb(getComputedStyle(b).backgroundColor),
    factor = c.width / innerWidth;
  const exterior = [],
    inside = [];
  const luminance = (rgb) => {
    const linear = rgb.map((byte) => {
      const unit = byte / 255;
      return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
    });
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  };
  const textLuminance = luminance(ink);
  let outsideLowContrast = 0;
  let belowLargeTextContrast = 0,
    sampledInkPixels = 0,
    minimumContrast = Infinity;
  let outsideInk = 0;
  for (const line of lines) {
    for (
      let y = Math.max(0, Math.floor(line.y));
      y < Math.min(innerHeight, Math.ceil(line.y + line.h));
      y++
    )
      for (
        let x = Math.max(0, Math.floor(line.x));
        x < Math.min(innerWidth, Math.ceil(line.x + line.w));
        x++
      ) {
        const ix =
          (Math.floor((y + 0.5) * factor) * c.width +
            Math.floor((x + 0.5) * factor)) *
          4;
        const fromInk = Math.max(
          ...ink.map((v, j) => Math.abs(v - pixels[ix + j])),
        );
        if (fromInk > 15) continue;
        // Accept only a changed pixel that repaints identically after restoring the label's ink.
        const channels = [0, 1, 2];
        if (
          !channels.every((j) => pixels[ix + j] === repainted[ix + j]) ||
          !channels.some(
            (j) => Math.abs(pixels[ix + j] - withoutGlyphs[ix + j]) >= 3,
          )
        )
          continue;
        const surface = luminance([...withoutGlyphs.slice(ix, ix + 3)]);
        const contrast =
          (Math.max(textLuminance, surface) + 0.05) /
          (Math.min(textLuminance, surface) + 0.05);
        sampledInkPixels++;
        minimumContrast = Math.min(minimumContrast, contrast);
        if (contrast < 3) belowLargeTextContrast++;
        const outer = x + 0.5 < rect.left - 1 || x + 0.5 > rect.right + 1;
        if (!outer) {
          if (inside.length < 20 && x > rect.left + 20 && x < rect.right - 20)
            inside.push([x + 0.5, y + 0.5]);
          continue;
        }
        outsideInk++;
        if (contrast < 3) outsideLowContrast++;
        const hit = document.elementFromPoint(x + 0.5, y + 0.5);
        exterior.push({
          x: x + 0.5,
          y: y + 0.5,
          hit: b.contains(hit),
          target: hit?.tagName,
          distance: Math.max(rect.left - x - 0.5, x + 0.5 - rect.right),
          pixel: [...pixels.slice(ix, ix + 3)],
          underlying: [...withoutGlyphs.slice(ix, ix + 3)],
          restored: [...repainted.slice(ix, ix + 3)],
        });
      }
  }
  // Prefer an actually painted letter that hit testing reports outside the button.
  const chosen =
    exterior.filter((e) => !e.hit).sort((a, b) => b.distance - a.distance)[0] ||
    exterior.sort((a, b) => b.distance - a.distance)[0];
  const point = chosen || {
    x: inside[0]?.[0] ?? rect.left + rect.width / 2,
    y: inside[0]?.[1] ?? rect.top + rect.height / 2,
    hit: true,
  };
  return {
    label: b.textContent,
    button: [rect.left, rect.top, rect.width, rect.height],
    sampledInkPixels,
    belowLargeTextContrast,
    outsideLowContrast,
    minimumContrast,
    ink,
    background,
    insidePixels: inside.length,
    lines,
    outsideInk,
    point,
    foreignHitGlyphs: exterior.filter((a) => !a.hit).length,
    scale: factor,
    page: [innerWidth, innerHeight],
    sourceSha256: [
      ...new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(
            document.querySelector("#subject").textContent,
          ),
        ),
      ),
    ]
      .map((a) => a.toString(16).padStart(2, "0"))
      .join(""),
  };
}
