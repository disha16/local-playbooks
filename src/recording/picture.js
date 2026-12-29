// Makes the copy of a screenshot that goes into a report: private details covered with
// solid boxes, and a ring where the person clicked. The covered pixels are not kept.
import fs from "node:fs/promises";

export async function coverPicture({ source, target, boxes, click }) {
  const { default: sharp } = await import("sharp");
  const image = sharp(source);
  const { width, height } = await image.metadata();
  const rects = boxes.map(([x, y, w, h]) => {
    const pad = Math.max(3, h * height * 0.18);
    return `x="${x * width - pad}" y="${y * height - pad}" width="${w * width + pad * 2}" height="${h * height + pad * 2}" rx="3"`;
  });
  // Outlines first and solid boxes on top, so a box shows on dark windows and neighbours join cleanly.
  const shapes = [...rects.map((r) => `<rect ${r} fill="none" stroke="#8fa69b" stroke-width="3"/>`), ...rects.map((r) => `<rect ${r} fill="#20312c"/>`)];
  if (click) shapes.push(`<circle cx="${click[0] * width}" cy="${click[1] * height}" r="${Math.max(16, width * 0.016)}" fill="none" stroke="#e8590c" stroke-width="4"/>`);
  const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${shapes.join("")}</svg>`);
  const data = await image.composite([{ input: overlay, top: 0, left: 0 }]).jpeg({ quality: 78 }).toBuffer();
  await fs.writeFile(target, data, { mode: 0o600 });
}
