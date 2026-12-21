// Converts uploaded images to lightweight WebP using sharp (already a dependency).
// WebP keeps quality while cutting size drastically -> faster page loads on Render.
const sharp = require('sharp');
const fs = require('fs');
const path = require('path');

const MAX_SIZE = 1600;   // enough for product photos, much lighter than originals
const QUALITY = 82;      // visually lossless for photos

async function toWebp(filePath) {
  try {
    const webpPath = path.join(path.dirname(filePath), path.basename(filePath, path.extname(filePath)) + '.webp');
    await sharp(filePath)
      .rotate()                       // respect EXIF orientation
      .resize({ width: MAX_SIZE, withoutEnlargement: true, fit: 'inside' })
      .webp({ quality: QUALITY, effort: 4 })
      .toFile(webpPath);
    if (webpPath !== filePath) { try { fs.unlinkSync(filePath); } catch {} }
    return webpPath;
  } catch (e) {
    console.error('WebP conversion skipped:', e.message);
    return filePath; // keep original if conversion fails
  }
}

async function bufferToWebp(buffer) {
  try {
    return await sharp(buffer)
      .rotate()
      .resize({ width: MAX_SIZE, withoutEnlargement: true, fit: 'inside' })
      .webp({ quality: QUALITY, effort: 4 })
      .toBuffer();
  } catch (e) {
    console.error('WebP buffer conversion skipped:', e.message);
    return buffer;
  }
}

module.exports = { toWebp, bufferToWebp };
