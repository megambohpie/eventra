const MAX_DIMENSION = 1600;
const MIN_DIMENSION = 800;
const QUALITY_STEPS = [0.85, 0.75, 0.65, 0.55, 0.45];

function loadBitmap(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Gambar tidak dapat dibaca'));
    };
    img.src = url;
  });
}

function toBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}

/**
 * Kompres gambar di sisi klien (JPEG, sisi terpanjang ≤ 1600 px) agar muat dalam batas unggah.
 * Berkas yang sudah kecil dikembalikan apa adanya. Bila gagal dikompres, berkas asli dikembalikan.
 */
export async function compressImage(file: File, maxBytes: number): Promise<File> {
  if (file.size <= maxBytes / 2) return file;
  try {
    const img = await loadBitmap(file);
    let dimension = MAX_DIMENSION;
    let best: Blob | null = null;
    while (dimension >= MIN_DIMENSION) {
      const scale = Math.min(1, dimension / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return file;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      for (const q of QUALITY_STEPS) {
        const blob = await toBlob(canvas, q);
        if (!blob) return file;
        best = blob;
        if (blob.size <= maxBytes) break;
      }
      if (best && best.size <= maxBytes) break;
      dimension -= 400;
    }
    if (!best || (best.size >= file.size && file.size <= maxBytes)) return file;
    const name = file.name.replace(/\.[^.]+$/, '') || 'foto';
    return new File([best], `${name}.jpg`, { type: 'image/jpeg', lastModified: Date.now() });
  } catch {
    return file;
  }
}
