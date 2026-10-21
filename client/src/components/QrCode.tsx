import QRCode from "qrcode";
import { useEffect, useState } from "react";

/**
 * Tickets are rendered on the device from the signed payload: the server never rasterises QR codes,
 * so CPU-bound work stays out of the request path. Error correction M survives a cracked screen or a
 * crumpled printout without making the code too dense to scan.
 */
export function QrCode({ value, size = 168, label }: { value: string; size?: number; label: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(value, { errorCorrectionLevel: "M", margin: 1, width: size * 2, color: { dark: "#0b0d12", light: "#ffffff" } })
      .then((url) => !cancelled && setSrc(url))
      .catch(() => !cancelled && setSrc(null));
    return () => {
      cancelled = true;
    };
  }, [value, size]);
  return src ? (
    <img src={src} width={size} height={size} alt={label} className="rounded-lg bg-white p-1" />
  ) : (
    <div style={{ width: size, height: size }} className="animate-pulse rounded-lg bg-ink-700" />
  );
}
