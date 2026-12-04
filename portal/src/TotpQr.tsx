import { useMemo } from "react";
import QRCode from "qrcode";

/** Encoded locally: the enrollment secret never goes to an image service. */
export function TotpQr({ uri }: { uri: string }): React.JSX.Element {
  const code = useMemo(() => QRCode.create(uri, { errorCorrectionLevel: "M" }), [uri]);
  const size = code.modules.size;
  // Include the four-module quiet zone and draw each module at a whole-pixel size.
  // WebKit can round neighboring SVG cells unevenly at fractional scales.
  const edge = size + 8;
  const pixels = edge * 4;
  const cells: string[] = [];
  for (const [index, filled] of code.modules.data.entries()) {
    if (!filled) continue;
    const x = index % size;
    const y = Math.floor(index / size);
    cells.push(`M${x + 4},${y + 4}h1v1h-1z`);
  }
  return <svg role="img" aria-label="Scan this QR code with your authenticator app" viewBox={`0 0 ${edge} ${edge}`} width={pixels} height={pixels} className="totp-qr" shapeRendering="crispEdges">
    <rect width={edge} height={edge} fill="#fff" />
    <path d={cells.join("")} fill="#000" />
  </svg>;
}
