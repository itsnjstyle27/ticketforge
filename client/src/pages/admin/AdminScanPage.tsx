import type { ScanResult } from "@ticketforge/shared";
import { Camera, CameraOff, CheckCircle2, ShieldAlert, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui";
import { api, errorMessage } from "../../lib/api";

declare global {
  interface Window {
    BarcodeDetector?: new (options: { formats: string[] }) => { detect: (source: CanvasImageSource) => Promise<Array<{ rawValue: string }>> };
  }
}

/**
 * Gate scanning. The QR payload is HMAC-signed (forgeries are refused without a lookup) and admitted
 * with a conditional UPDATE (two gates scanning the same screenshot admit exactly one person).
 */
export function AdminScanPage() {
  const [payload, setPayload] = useState("");
  const [result, setResult] = useState<ScanResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [camera, setCamera] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const lastScanned = useRef("");

  const scan = async (value: string) => {
    if (!value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await api<ScanResult>("/admin/tickets/scan", { method: "POST", body: { payload: value.trim() } }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!camera || !window.BarcodeDetector) return;
    const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    void navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" } })
      .then((s) => {
        stream = s;
        if (stopped) return s.getTracks().forEach((t) => t.stop()); // closed while the permission prompt was open
        if (videoRef.current) {
          videoRef.current.srcObject = s;
          void videoRef.current.play();
        }
        timer = setInterval(async () => {
          if (!videoRef.current || videoRef.current.readyState < 2) return;
          const [code] = await detector.detect(videoRef.current).catch(() => []);
          if (code && code.rawValue !== lastScanned.current) {
            lastScanned.current = code.rawValue;
            setPayload(code.rawValue);
            void scan(code.rawValue);
          }
        }, 400);
      })
      .catch((err: Error) => {
        setError(`Camera unavailable: ${err.message}`);
        setCamera(false);
      });
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [camera]);

  const tone = result ? (result.valid ? "border-emerald-500/50 bg-emerald-500/10" : result.severity === "alert" ? "border-red-500/60 bg-red-500/15" : "border-amber-500/50 bg-amber-500/10") : "";

  return (
    <div className="mx-auto max-w-xl space-y-5">
      <h2 className="font-display text-2xl font-semibold tracking-tight">Gate scan</h2>
      {window.BarcodeDetector && (
        <Button variant="secondary" onClick={() => setCamera((c) => !c)}>
          {camera ? <CameraOff className="size-4" /> : <Camera className="size-4" />} {camera ? "Stop camera" : "Scan with camera"}
        </Button>
      )}
      {camera && <video ref={videoRef} className="aspect-square w-full rounded-2xl bg-black object-cover" muted playsInline />}
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void scan(payload);
        }}
      >
        <label className="block">
          <span className="label">Ticket payload</span>
          <textarea className="input min-h-24 font-mono text-xs" value={payload} onChange={(e) => setPayload(e.target.value)} placeholder="v1.xxxxx.yyyy (paste from a ticket)" />
        </label>
        <Button type="submit" busy={busy} disabled={!payload.trim()}>
          Check ticket
        </Button>
      </form>
      {error && <p className="text-sm text-red-300">{error}</p>}
      {result && (
        <div className={`rounded-2xl border p-6 text-center ${tone}`} role="status">
          {result.valid ? (
            <>
              <CheckCircle2 className="mx-auto size-14 text-emerald-300" />
              <p className="mt-3 text-3xl font-bold">{result.seatLabel}</p>
              <p className="mt-1 text-sm">{result.holderName}</p>
              <p className="text-xs text-ink-300">
                {result.eventTitle} · {result.reference}
              </p>
            </>
          ) : (
            <>
              {result.severity === "alert" ? <ShieldAlert className="mx-auto size-14 text-red-300" /> : <XCircle className="mx-auto size-14 text-amber-300" />}
              <p className="mt-3 text-xl font-bold">{result.severity === "alert" ? "Possible forgery" : "Do not admit"}</p>
              <p className="mt-1 text-sm">{result.reason}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
