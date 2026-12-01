// 門牌辨識結果 → 地址
// 規則：縣市 + 區（鄉鎮市）+ 路街 + 段 + 巷 + 弄 + 號（「之」改「-」）+ 樓；去掉「里」「鄰」與英文。
// 縣市照門牌原字（臺／台）。門牌沒有區名時回傳 district 為空，由呼叫端用 GPS 補上。

const CITIES = [
  '臺北市', '台北市', '新北市', '桃園市', '臺中市', '台中市', '臺南市', '台南市', '高雄市',
  '基隆市', '新竹市', '嘉義市', '新竹縣', '苗栗縣', '彰化縣', '南投縣', '雲林縣', '嘉義縣',
  '屏東縣', '宜蘭縣', '花蓮縣', '臺東縣', '台東縣', '澎湖縣', '金門縣', '連江縣',
];
const CJK = '\\u4e00-\\u9fff';
const NOT_NAME = /[路街道段巷弄號樓里村鄰市縣\d]/; // 區名不會含這些字
// 例外：名稱含「里」「路」或為三個字的真實鄉鎮市區（一般規則會判斷錯誤），先比對這份清單
const SPECIAL_DISTRICTS = [
  '阿里山鄉', '太麻里鄉', '那瑪夏區', '三地門鄉',
  '大里區', '萬里區', '埔里鎮', '里港鄉', '路竹區',
];

const toHalf = (s) => s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  .replace(/[－—–]/g, '-');

// 每一行：英文字（含 2nd、Rd. 這類黏著數字的字）去掉，只留中文、數字、-
function cleanLines(text) {
  return toHalf(String(text || ''))
    .replace(/(\d+)\s*[Ff](?![A-Za-z])/g, '$1樓') // 3F → 3樓
    .split(/\n/)
    .map((l) => l.replace(/[A-Za-z0-9.,'&]*[A-Za-z][A-Za-z0-9.,'&]*/g, ' ')
      .replace(new RegExp(`[^${CJK}0-9\\-]+`, 'g'), ''))
    .filter(Boolean);
}

export function parseAddress(text) {
  const lines = cleanLines(text);
  const all = lines.join('');
  const out = { city: '', district: '', road: '', section: '', lane: '', alley: '', no: '', sub: '', floor: '' };

  out.city = CITIES.find((c) => all.includes(c)) || '';
  const isCounty = out.city.endsWith('縣');
  const stripCity = (s) => (out.city ? s.split(out.city).join('') : s);

  // 區名：「區／鄉／鎮」（縣的縣轄市也算）前面兩個字
  const rest = stripCity(all);
  out.district = SPECIAL_DISTRICTS.find((d) => rest.includes(d)) || '';
  const dRe = new RegExp(`([${CJK}]{2})(區|鄉|鎮${isCounty ? '|市' : ''})`, 'g');
  if (!out.district) {
    for (const mm of rest.matchAll(dRe)) {
      if (!NOT_NAME.test(mm[1])) { out.district = mm[1] + mm[2]; break; }
    }
  }
  const stripAll = (s) => {
    s = stripCity(s);
    if (out.district) s = s.split(out.district).join('');
    return s.replace(new RegExp(`[${CJK}]{1,3}[里村]`, 'g'), (v) => (/[路街]/.test(v) ? v : '')); // 去掉「水景里」
  };

  // 路街：某一行裡以「路／街／大道」結尾的部分（含「三段」）
  const roadRe = new RegExp(`([${CJK}0-9]{1,8}?(?:大道|路|街))([一二三四五六七八九十]+段)?`);
  for (const l of lines) {
    const mm = stripAll(l).match(roadRe);
    if (mm) { out.road = mm[1]; out.section = mm[2] || ''; break; }
  }
  // 段若在另一行
  // 各行之間保留分隔符號，避免相鄰兩行的數字被接在一起（例如 12345 與 59 變成 1234559）
  let tail = stripAll(lines.join('|'));
  if (out.road) tail = tail.replace(out.road + out.section, '|');
  if (!out.section) {
    const sm = tail.match(/([一二三四五六七八九十]+|\d+)段/);
    if (sm) { out.section = sm[0]; tail = tail.replace(sm[0], '|'); }
  }
  const take = (re) => {
    const mm = tail.match(re);
    if (!mm) return '';
    tail = tail.replace(mm[0], '|');
    return mm[1];
  };
  out.lane = take(/(\d+)巷/);
  out.alley = take(/(\d+)弄/);
  out.floor = take(/(\d+)樓/);
  take(/(\d+)鄰/); // 鄰不放進地址
  // 號：第一組數字，後面可接「之8」或「-8」
  const nm = tail.match(/(\d+)(?:號)?\|?(?:[之-]\|?(\d+))?/);
  if (nm) { out.no = nm[1]; out.sub = nm[2] || ''; }
  return out;
}

export function formatAddress(a) {
  if (!a.road && !a.no) return '';
  return a.city + a.district + a.road + a.section +
    (a.lane ? a.lane + '巷' : '') + (a.alley ? a.alley + '弄' : '') +
    (a.no ? a.no + (a.sub ? '-' + a.sub : '') + '號' : '') +
    (a.floor ? a.floor + '樓' : '');
}

// 臺／台 視為相同（比對 GPS 查到的縣市用）
export const sameCity = (a, b) => !!a && !!b && a.replace(/台/g, '臺') === b.replace(/台/g, '臺');
