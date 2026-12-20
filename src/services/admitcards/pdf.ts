import { PDFDocument, rgb, StandardFonts, type PDFPage } from 'pdf-lib';
import QRCode from 'qrcode';
import { config } from '../../shared/config.ts';
import { getObject } from '../../shared/storage.ts';
import type { CardContent } from './domain.ts';

const ink = rgb(0.1, 0.12, 0.16);
const grey = rgb(0.42, 0.45, 0.5);

export async function renderCard(card: CardContent): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const [regular, bold, photo] = await Promise.all([
    pdf.embedFont(StandardFonts.Helvetica), pdf.embedFont(StandardFonts.HelveticaBold), card.photoKey ? loadPhoto(card.photoKey) : null,
  ]);
  const page = pdf.addPage([420, 300]);
  const text = (value: string, x: number, y: number, size = 10, font = regular, color = ink) => page.drawText(printable(value), { x, y, size, font, color });

  text('Saptagiri State Recruitment Board', 24, 266, 14, bold);
  text('Admit card', 24, 248, 11, regular, grey);
  const rows: [string, string][] = [
    ['Application number', card.applicationNo], ['Name', card.name], ['Centre', `${card.centreName} (${card.centre})`],
    ['District', card.district], ['Shift', String(card.shift)],
  ];
  rows.forEach(([label, value], i) => { text(label, 24, 218 - i * 32, 8, regular, grey); text(value, 24, 205 - i * 32, 11, bold); });

  if (photo) {
    const image = photo[0] === 0x89 ? await pdf.embedPng(photo) : await pdf.embedJpg(photo);
    page.drawImage(image, { x: 300, y: 150, width: 88, height: 110 });
  } else {
    page.drawRectangle({ x: 300, y: 150, width: 88, height: 110, borderColor: grey, borderWidth: 1 });
    text('Photo not provided', 307, 202, 8, regular, grey);
  }
  drawQr(page, `${config.publicUrl}/verify/${card.token}`, 296, 138, 96);
  text('Scan to check this card is valid', 286, 30, 7, regular, grey);
  return pdf.save();
}

/** Drawn as one vector path, which is much faster than an image. */
function drawQr(page: PDFPage, url: string, x: number, top: number, size: number) {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  let path = '';
  for (let r = 0; r < modules.size; r++) for (let c = 0; c < modules.size; c++) if (modules.get(r, c)) path += `M${c} ${r}h1v1h-1z`;
  page.drawSvgPath(path, { x, y: top, scale: size / modules.size, color: ink });
}

/** The built-in PDF fonts cover Latin letters only; anything else would fail the whole card. */
const printable = (value: string) => value.replace(/[^\x20-\x7e\xa0-\xff]/g, '?');

const cache = new Map<string, Promise<Uint8Array>>();
/** Photo keys are never reused, so a cached photo cannot be out of date. */
function loadPhoto(key: string) {
  let photo = cache.get(key);
  if (!photo) {
    photo = getObject('photos', key);
    photo.catch(() => cache.delete(key));
    cache.set(key, photo);
    if (cache.size > 200) cache.delete(cache.keys().next().value!);
  }
  return photo;
}
