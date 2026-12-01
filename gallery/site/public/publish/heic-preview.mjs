// Decode HEIC/HEIF originals into a small JPEG preview in the browser.
// The original Blob is never modified: publishing still uploads the untouched HEIC.
const HEIC = /\.hei[cf]$/i;
export const isHeic = name => HEIC.test(name);

const PREVIEWS = new WeakMap();
let modulePromise;

function libheif() {
  modulePromise ??= import('./photo-heic.js').then(async ({ default: factory }) => {
    const module = await factory();
    await module.ready;
    return module;
  }).catch(error => { modulePromise = undefined; throw error; });
  return modulePromise;
}

async function decode(blob) {
  const module = await libheif();
  const decoder = new module.HeifDecoder();
  const images = decoder.decode(new Uint8Array(await blob.arrayBuffer()));
  try {
    if (!images.length) throw Error('HEIC 中没有可显示的照片');
    const image = images[0];
    const width = image.get_width(), height = image.get_height();
    const raw = await new Promise((resolve, reject) => {
      image.display({ data: new Uint8ClampedArray(width * height * 4), width, height },
        result => result ? resolve(result) : reject(Error('HEIC 解析失败')));
    });
    const scale = Math.min(1, 1280 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    const pixels = new ImageData(raw.data, width, height);
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(pixels);
      try { context.drawImage(bitmap, 0, 0, canvas.width, canvas.height); } finally { bitmap.close(); }
    } else {
      const full = document.createElement('canvas');
      full.width = width; full.height = height;
      full.getContext('2d').putImageData(pixels, 0, 0);
      context.drawImage(full, 0, 0, canvas.width, canvas.height);
    }
    return await new Promise((resolve, reject) =>
      canvas.toBlob(result => result ? resolve(result) : reject(Error('HEIC 预览生成失败')), 'image/jpeg', 0.9));
  } finally {
    for (const image of images) image.free();
    decoder.decoder.delete();
  }
}

export function heicPreview(blob) {
  if (!PREVIEWS.has(blob)) {
    PREVIEWS.set(blob, decode(blob).catch(error => { PREVIEWS.delete(blob); throw error; }));
  }
  return PREVIEWS.get(blob);
}