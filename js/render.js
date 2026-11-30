// 繪製白板與日期戳記。預覽與最終輸出共用同一套程式，所以看到的就是存下來的。
// 所有尺寸都依照片大小等比例計算，預覽（小畫布）與輸出（2560px）版面一致。

export const FONT = '"PingFang TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei",sans-serif';

// 白板位置：x、y 為左上角佔照片寬高的比例；w 為白板寬佔照片短邊的比例
export const DEFAULT_BOARD = { x: 0.02, y: 1, w: 0.55 };

const ROWS = [
  ['工程名稱', 'project'],
  ['地點位置', 'location'],
  ['施作項目', 'itemText'],
  ['備註', 'note'],
  ['日期', 'dateText'],
];

const pad2 = (n) => String(n).padStart(2, '0');
export const fmtDate = (d) => `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
export const fmtDateCompact = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
export const itemText = (item, phase) =>
  item ? (phase ? `${item}（${phase}）` : item) : phase ? `（${phase}）` : '';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// 逐字換行（適合中文），超過行數以「…」結尾
function wrap(ctx, text, maxW, maxLines = 3) {
  const lines = [];
  let line = '';
  for (const ch of [...text]) {
    if (ch === '\n') { lines.push(line); line = ''; continue; }
    const next = line + ch;
    if (line && ctx.measureText(next).width > maxW) { lines.push(line); line = ch; }
    else line = next;
  }
  lines.push(line);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1];
    while (last && ctx.measureText(last + '…').width > maxW) last = last.slice(0, -1);
    kept[maxLines - 1] = last + '…';
    return kept;
  }
  return lines;
}

export function layoutBoard(ctx, W, H, board, data) {
  const short = Math.min(W, H);
  const bw = Math.min(W, clamp(board.w, 0.25, 1) * short);
  const fs = bw * 0.05;
  const padX = fs * 0.5;
  const padY = fs * 0.38;
  const lh = fs * 1.3;
  const labelW = fs * 4 + padX * 2;
  ctx.font = `${fs}px ${FONT}`;
  const rows = ROWS.map(([label, key]) => {
    const lines = wrap(ctx, String(data[key] ?? ''), bw - labelW - padX * 2);
    return { label, lines, h: lines.length * lh + padY * 2 };
  });
  const bh = rows.reduce((s, r) => s + r.h, 0);
  const x = clamp(board.x * W, 0, Math.max(0, W - bw));
  const y = clamp(board.y * H, 0, Math.max(0, H - bh));
  return { x, y, w: bw, h: bh, fs, padX, padY, lh, labelW, rows };
}

function drawBoard(ctx, L) {
  const { x, y, w, h, fs, padX, padY, lh, labelW, rows } = L;
  const off = (lh - fs) / 2;
  ctx.save();
  ctx.textBaseline = 'top';
  ctx.fillStyle = 'rgba(255,255,255,0.96)';
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = '#e4ece6';
  ctx.fillRect(x, y, labelW, h);
  ctx.strokeStyle = '#1f3a33';
  ctx.lineWidth = Math.max(1, fs * 0.07);
  let cy = y;
  rows.forEach((r, i) => {
    if (i > 0) {
      ctx.beginPath(); ctx.moveTo(x, cy); ctx.lineTo(x + w, cy); ctx.stroke();
    }
    ctx.fillStyle = '#1f3a33';
    ctx.font = `600 ${fs}px ${FONT}`;
    ctx.fillText(r.label, x + padX, cy + padY + off);
    ctx.fillStyle = '#111';
    ctx.font = `${fs}px ${FONT}`;
    r.lines.forEach((ln, j) => ctx.fillText(ln, x + labelW + padX, cy + padY + j * lh + off));
    cy += r.h;
  });
  ctx.beginPath(); ctx.moveTo(x + labelW, y); ctx.lineTo(x + labelW, y + h); ctx.stroke();
  ctx.strokeRect(x, y, w, h);
  ctx.restore();
}

// 傳統數位相機風格：右下角橘色數字加陰影
function drawDateStamp(ctx, W, H, text) {
  const long = Math.max(W, H);
  const fs = long * 0.032;
  ctx.save();
  ctx.font = `bold ${fs}px "Courier New",Consolas,monospace`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'bottom';
  ctx.shadowColor = 'rgba(0,0,0,0.8)';
  ctx.shadowBlur = fs * 0.18;
  ctx.shadowOffsetX = fs * 0.06;
  ctx.shadowOffsetY = fs * 0.06;
  ctx.fillStyle = '#ffa21a';
  ctx.fillText(text, W - long * 0.03, H - long * 0.025);
  ctx.restore();
}

// mode: 'board' 白板｜'time' 僅時間｜'none' 不加註。回傳白板範圍（供拖曳判斷）
export function drawOverlay(ctx, W, H, mode, board, data) {
  if (mode === 'board') {
    const L = layoutBoard(ctx, W, H, board, data);
    drawBoard(ctx, L);
    return L;
  }
  if (mode === 'time') drawDateStamp(ctx, W, H, data.dateText);
  return null;
}

export function renderComposite(img, mode, board, data, maxLong) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  const s = Math.min(1, maxLong / Math.max(iw, ih));
  const c = document.createElement('canvas');
  c.width = Math.round(iw * s);
  c.height = Math.round(ih * s);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, c.width, c.height);
  drawOverlay(ctx, c.width, c.height, mode, board, data);
  return c;
}

export const canvasToBlob = (c, quality = 0.9) =>
  new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('影像轉檔失敗'))), 'image/jpeg', quality)
  );
