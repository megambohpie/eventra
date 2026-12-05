import { useEffect, useRef, useState, type ReactNode } from 'react';
import { mdiClose, mdiQrcodeScan, mdiRefresh, mdiSend } from '@mdi/js';
import jsQR from 'jsqr';
import { errorMessage } from '@/lib/errors';
import { parseAssetCode, parseQrToken } from '@/lib/qr';
import { Button } from './Button';
import { Muted } from './ui';

export type ScanValue =
  { qrToken: string; assetCode?: undefined } | { assetCode: string; qrToken?: undefined };

interface ScannerProps {
  open: boolean;
  title: string;
  /**
   * Dipanggil untuk setiap QR/kode yang terbaca. Kembalikan teks sukses; lempar error bila ditolak.
   * Pemindai tetap terbuka agar banyak aset dapat dipindai berurutan.
   */
  onScan: (value: ScanValue) => Promise<string | void>;
  onClose: () => void;
  /** Kode aset yang diketik hanya untuk aksi yang mengizinkannya (API tetap menegakkan hak akses). */
  allowManual?: boolean;
  /** Pembaca isi QR → token; bawaan untuk token aset. Ganti bila QR berisi tautan. */
  parseToken?: (raw: string) => string | null;
  /** Ringkasan di bawah kamera (mis. jumlah per produk) agar kemajuan terlihat saat scan. */
  summary?: ReactNode;
  /** Tutup otomatis setelah satu scan berhasil. */
  closeOnSuccess?: boolean;
}

interface BarcodeDetectorLike {
  detect: (source: HTMLVideoElement) => Promise<{ rawValue: string }[]>;
}
type BarcodeDetectorCtor = new (options: { formats: string[] }) => BarcodeDetectorLike;

const detectorCtor = (): BarcodeDetectorCtor | null =>
  (globalThis as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector ?? null;

let audio: AudioContext | null = null;

/** Nada hasil scan: satu bip tinggi = berhasil; dua bip rendah = gagal (tidak ambigu tanpa melihat layar). */
function beep(ok: boolean): void {
  try {
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    audio ??= new Ctx();
    void audio.resume();
    const tones = ok
      ? [{ at: 0, freq: 1200, len: 0.18 }]
      : [
          { at: 0, freq: 280, len: 0.16 },
          { at: 0.24, freq: 280, len: 0.16 },
        ];
    const now = audio.currentTime;
    for (const t of tones) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = ok ? 'sine' : 'square';
      osc.frequency.value = t.freq;
      gain.gain.setValueAtTime(0.25, now + t.at);
      gain.gain.exponentialRampToValueAtTime(0.001, now + t.at + t.len);
      osc.connect(gain).connect(audio.destination);
      osc.start(now + t.at);
      osc.stop(now + t.at + t.len);
    }
  } catch {
    /* audio tidak tersedia: abaikan, tetap ada tampilan dan getar */
  }
  navigator.vibrate?.(ok ? 80 : [120, 80, 120]);
}

/** Pemindai QR di browser ponsel (kamera belakang, BarcodeDetector; kirim hanya saat tombol Scan ditekan) dengan input ketik sebagai cadangan. */
export function Scanner({
  open,
  title,
  onScan,
  onClose,
  allowManual,
  closeOnSuccess,
  summary,
  parseToken = parseQrToken,
}: ScannerProps) {
  const video = useRef<HTMLVideoElement>(null);
  const busy = useRef(false);
  // Setelah ada hasil (berhasil/gagal) kamera berhenti memproses sampai tombol scan ditekan.
  const hold = useRef(false);
  // QR yang sedang terlihat di kamera. Tidak dikirim otomatis: operator menekan tombol Scan.
  const [candidate, setCandidate] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [manual, setManual] = useState('');
  const [denied, setDenied] = useState(false);
  // Kamera butuh konteks aman (HTTPS/localhost); tanpa BarcodeDetector dipakai jsQR sebagai cadangan.
  const supported = Boolean(navigator.mediaDevices?.getUserMedia);
  const cameraNote = !supported
    ? 'Kamera tidak tersedia (butuh HTTPS/localhost dan browser yang mendukung). Ketik kode di bawah.'
    : denied
      ? 'Izin kamera ditolak atau kamera tidak tersedia. Ketik kode di bawah.'
      : null;
  const parseTokenRef = useRef(parseToken);
  const handler = useRef(onScan);
  const closer = useRef(onClose);
  useEffect(() => {
    handler.current = onScan;
    parseTokenRef.current = parseToken;
    closer.current = onClose;
  });

  const submit = async (value: ScanValue) => {
    if (busy.current) return;
    busy.current = true;
    try {
      const text = await handler.current(value);
      beep(true);
      if (closeOnSuccess) {
        setFeedback(null);
        closer.current();
      } else {
        setFeedback({ ok: true, text: `✓ ${text || 'Berhasil'}` });
        hold.current = true;
      }
    } catch (e) {
      beep(false);
      setFeedback({ ok: false, text: errorMessage(e) });
      hold.current = true;
    } finally {
      busy.current = false;
    }
  };
  const submitRef = useRef(submit);
  useEffect(() => {
    submitRef.current = submit;
  });

  useEffect(() => {
    if (!open) return;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    let cancelled = false;
    hold.current = false;
    let reading = false;
    const Detector = detectorCtor();
    if (!navigator.mediaDevices?.getUserMedia) return;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    /** Baca satu frame: BarcodeDetector bila ada, jika tidak jsQR pada kanvas. */
    const readFrame = async (v: HTMLVideoElement, detector: BarcodeDetectorLike | null) => {
      if (detector) return (await detector.detect(v)).map((c) => c.rawValue);
      if (!ctx || !v.videoWidth) return [];
      const scale = Math.min(1, 640 / v.videoWidth);
      canvas.width = Math.round(v.videoWidth * scale);
      canvas.height = Math.round(v.videoHeight * scale);
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(image.data, image.width, image.height)?.data;
      return code ? [code] : [];
    };
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: 'environment' } })
      .then((s) => {
        if (cancelled) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        const el = video.current;
        if (el) {
          el.srcObject = s;
          void el.play();
        }
        const detector = Detector ? new Detector({ formats: ['qr_code'] }) : null;
        timer = setInterval(() => {
          const v = video.current;
          if (!v || v.readyState < 2 || busy.current || reading || hold.current) return;
          reading = true;
          readFrame(v, detector)
            .then(async (raws) => {
              const tokens = raws.flatMap((raw) => {
                const token = parseTokenRef.current(raw);
                return token ? [token] : [];
              });
              if (busy.current || hold.current) return;
              // Hanya menandai QR yang terlihat; pengiriman menunggu tombol Scan ditekan.
              setCandidate(tokens[0] ?? null);
            })
            .catch(() => undefined)
            .finally(() => {
              reading = false;
            });
        }, 350);
      })
      .catch(() => setDenied(true));
    return () => {
      cancelled = true;
      setCandidate(null);
      if (timer) clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [open]);

  if (!open) return null;

  const rescan = () => {
    setFeedback(null);
    setCandidate(null);
    hold.current = false;
  };

  const scanNow = () => {
    if (!candidate) return;
    hold.current = true;
    void submit({ qrToken: candidate });
    setCandidate(null);
  };

  const sendManual = async () => {
    const token = parseToken(manual);
    const code = parseAssetCode(manual);
    if (allowManual && code?.startsWith('AST-')) await submit({ assetCode: code });
    else if (token) await submit({ qrToken: token });
    else if (allowManual && code) await submit({ assetCode: code });
    else setFeedback({ ok: false, text: 'Kode tidak valid.' });
    setManual('');
  };

  return (
    <dialog className="modal modal-open ev-modal" open>
      <div className="modal-box ev-modal__box ev-scanner">
        <div className="ev-scanner__head">
          <h3 className="ev-modal__title">{title}</h3>
          <Button variant="ghost" size="sm" icon={mdiClose} aria-label="Tutup" onClick={onClose} />
        </div>
        {cameraNote ? (
          <Muted>{cameraNote}</Muted>
        ) : (
          <video ref={video} className="ev-scanner__video" muted playsInline />
        )}
        {summary}
        {feedback && (
          <p className="ev-scanner__feedback" data-ok={feedback.ok} role="status">
            {feedback.text}
          </p>
        )}
        {!feedback && !cameraNote && (
          <>
            <p className="ev-scanner__feedback" role="status">
              {candidate
                ? 'QR terdeteksi. Tekan Scan untuk memproses.'
                : 'Arahkan kamera ke QR, lalu tekan Scan.'}
            </p>
            <Button
              className="ev-btn--block"
              icon={mdiQrcodeScan}
              disabled={!candidate}
              onClick={scanNow}
            >
              Scan
            </Button>
          </>
        )}
        {feedback && (
          <Button
            variant={feedback.ok ? 'primary' : 'outline'}
            className="ev-btn--block"
            icon={feedback.ok ? mdiQrcodeScan : mdiRefresh}
            onClick={rescan}
          >
            {feedback.ok ? 'Scan lagi' : 'Scan ulang'}
          </Button>
        )}
        <div className="ev-scanner__manual">
          <input
            className="input ev-control"
            autoComplete="off"
            autoCapitalize="characters"
            placeholder={allowManual ? 'Ketik kode aset (AST-…) atau token QR' : 'Tempel token QR'}
            value={manual}
            onChange={(e) => setManual(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void sendManual();
            }}
          />
          <Button
            icon={mdiSend}
            aria-label="Kirim"
            disabled={!manual.trim()}
            onClick={sendManual}
          />
        </div>
      </div>
    </dialog>
  );
}
