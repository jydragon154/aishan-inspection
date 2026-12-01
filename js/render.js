// 繪製白板與日期戳記。預覽與最終輸出共用同一套程式，所以看到的就是存下來的。
// 所有尺寸都依照片大小等比例計算，預覽（小畫布）與輸出（2560px）版面一致。

export const FONT = '"PingFang TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei",sans-serif';

// 白板位置：x、y 為左上角佔照片寬高的比例；w 為白板寬佔照片短邊的比例
export const DEFAULT_BOARD = { x: 0.02, y: 1, w: 0.62 };

// 監造單位一列：左邊單位名稱，右邊簽名圖
const ROWS = [
  ['工程名稱', 'project'],
  ['查驗項目', 'item'],
  ['查驗位置', 'location'],
  ['查驗結果', 'resultText'],
  ['監造單位', 'unit'],
  ['查驗日期', 'dateText'],
];

export const RESULTS = ['抽查符合', '抽查不符合'];
export const DEFAULT_UNIT = '艾山工程顧問有限公司';

const pad2 = (n) => String(n).padStart(2, '0');
export const fmtDate = (d) => `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
export const fmtDateCompact = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
// 勾選＋自填 →「抽查不符合：鋼筋間距不足」；只有其中一項就只顯示那一項
export const resultText = (pick, text) => (pick && text ? `${pick}：${text}` : pick || text || '');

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
  const bw = Math.min(W, clamp(board.w, 0.3, 1) * short);
  const fs = bw * 0.045;
  const ft = fs * 0.55; // 鋁框寬度
  const m = fs * 0.45; // 框內白邊
  const padX = fs * 0.5;
  const padY = fs * 0.38;
  const lh = fs * 1.3;
  const labelW = fs * 4 + padX * 2;
  const tableW = bw - 2 * (ft + m);
  const valueW = tableW - labelW;
  ctx.font = `${fs}px ${FONT}`;
  const rows = ROWS.map(([label, key]) => {
    if (key === 'unit') {
      const lines = wrap(ctx, String(data.unit ?? ''), valueW * 0.5 - padX * 1.5, 2);
      const h = Math.max(lines.length * lh, fs * 2.4) + padY * 2;
      return { label, lines, h, sig: true };
    }
    const lines = wrap(ctx, String(data[key] ?? ''), valueW - padX * 2);
    return { label, lines, h: lines.length * lh + padY * 2 };
  });
  const tableH = rows.reduce((s, r) => s + r.h, 0);
  const bh = tableH + 2 * (ft + m);
  const x = clamp(board.x * W, 0, Math.max(0, W - bw));
  const y = clamp(board.y * H, 0, Math.max(0, H - bh));
  return { x, y, w: bw, h: bh, fs, ft, m, padX, padY, lh, labelW, tableW, valueW, tableH, rows, sig: data.sig || null };
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// 簽名圖等比例縮放、置中放進指定範圍
function drawSig(ctx, img, x, y, w, h) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  if (!iw || !ih) return;
  const s = Math.min(w / iw, h / ih);
  const dw = iw * s, dh = ih * s;
  ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

function drawBoard(ctx, L) {
  const { x, y, w, h, fs, ft, m, padX, padY, lh, labelW, tableW, valueW, tableH, rows, sig } = L;
  const off = (lh - fs) / 2;
  ctx.save();
  ctx.textBaseline = 'top';

  // 鋁框（上亮下暗的金屬感）
  const g = ctx.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, '#f3f4f5');
  g.addColorStop(0.5, '#bfc4c9');
  g.addColorStop(1, '#e6e8ea');
  roundRect(ctx, x, y, w, h, ft * 1.3);
  ctx.fillStyle = g;
  ctx.fill();
  ctx.lineWidth = Math.max(1, fs * 0.05);
  ctx.strokeStyle = '#8a9096';
  ctx.stroke();

  // 白板面
  roundRect(ctx, x + ft, y + ft, w - ft * 2, h - ft * 2, ft * 0.35);
  ctx.fillStyle = '#fdfdfd';
  ctx.fill();
  ctx.strokeStyle = '#9ca2a8';
  ctx.stroke();

  // 四角護角
  const cs = ft * 2.1;
  ctx.fillStyle = '#41464c';
  [[x, y], [x + w - cs, y], [x, y + h - cs], [x + w - cs, y + h - cs]].forEach(([cx, cy]) => {
    roundRect(ctx, cx, cy, cs, cs, cs * 0.35);
    ctx.fill();
  });

  // 表格
  const tx = x + ft + m;
  const ty = y + ft + m;
  ctx.strokeStyle = '#2e3a46';
  ctx.lineWidth = Math.max(1, fs * 0.06);
  let cy = ty;
  rows.forEach((r, i) => {
    if (i > 0) {
      ctx.beginPath(); ctx.moveTo(tx, cy); ctx.lineTo(tx + tableW, cy); ctx.stroke();
    }
    ctx.fillStyle = '#1d2730';
    ctx.font = `600 ${fs}px ${FONT}`;
    ctx.fillText(r.label, tx + padX, cy + (r.h - lh) / 2 + off);
    ctx.fillStyle = '#111';
    ctx.font = `${fs}px ${FONT}`;
    const textTop = cy + (r.h - r.lines.length * lh) / 2;
    r.lines.forEach((ln, j) => ctx.fillText(ln, tx + labelW + padX, textTop + j * lh + off));
    if (r.sig && sig) {
      const sx = tx + labelW + valueW * 0.5;
      drawSig(ctx, sig, sx, cy + padY * 0.6, valueW * 0.5 - padX * 0.6, r.h - padY * 1.2);
    }
    cy += r.h;
  });
  ctx.beginPath(); ctx.moveTo(tx + labelW, ty); ctx.lineTo(tx + labelW, ty + tableH); ctx.stroke();
  ctx.strokeRect(tx, ty, tableW, tableH);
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

export const canvasToBlob = (c, quality = 0.9, type = 'image/jpeg') =>
  new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('影像轉檔失敗'))), type, quality)
  );
