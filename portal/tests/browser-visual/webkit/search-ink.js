async function measureControlInk(a, b, c) {
  const input = document.querySelector(".toolbar__search input"),
    box = input.getBoundingClientRect();
  const decode = async (png) =>
    await createImageBitmap(
      await (await fetch("data:image/png;base64," + png)).blob(),
    );
  const images = await Promise.all([a, b, c].map(decode));
  const canv = document.createElement("canvas");
  canv.width = images[0].width;
  canv.height = images[0].height;
  const ctx = canv.getContext("2d");
  const [real, hidden, restored] = images.map((im) => {
    ctx.drawImage(im, 0, 0);
    return ctx.getImageData(0, 0, canv.width, canv.height).data;
  });
  const factor = canv.width / innerWidth;
  let changed = 0;
  for (
    let y = Math.max(0, Math.ceil(box.y + 2));
    y < Math.min(innerHeight, box.bottom - 2);
    y++
  )
    for (
      let x = Math.max(0, Math.ceil(box.x + 2));
      x < Math.min(innerWidth, box.right - 2);
      x++
    ) {
      const i =
        4 *
        (Math.floor((y + 0.5) * factor) * canv.width +
          Math.floor((x + 0.5) * factor));
      if (
        [0, 1, 2].every((j) => real[i + j] === restored[i + j]) &&
        [0, 1, 2].some((j) => Math.abs(real[i + j] - hidden[i + j]) >= 5)
      )
        changed++;
    }
  return {
    changedInputGlyphPixels: changed,
    visibleValue: input.value,
    box: [box.x, box.y, box.width, box.height],
    originalNames: window.rosterBefore,
    visibleNames: [...document.querySelectorAll(".patient-name")].map(
      (e) => e.textContent,
    ),
    lane:
      input.clientWidth -
      parseFloat(getComputedStyle(input).paddingLeft) -
      parseFloat(getComputedStyle(input).paddingRight),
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
      .map((x) => x.toString(16).padStart(2, "0"))
      .join(""),
  };
}
