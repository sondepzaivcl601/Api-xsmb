const express = require('express');
const cors = require('cors');
const axios = require('axios');

const PORT = Number.parseInt(process.env.XOSO_PORT, 10) || 1233;
const HOST = process.env.XOSO_HOST || '0.0.0.0';
const SOURCE = 'https://xosodaiphat.com';
const CACHE_MS = Math.max(5000, Number.parseInt(process.env.XOSO_CACHE_MS, 10) || 30000);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const app = express();
app.disable('x-powered-by');
app.use(cors());
app.use(express.json({ limit: '100kb' }));

const cache = new Map();
let lastSuccessAt = 0;
let lastError = null;

const REGION = {
    mb: { ma: 'mb', ten: 'Miền Bắc', slug: 'xsmb' },
    mn: { ma: 'mn', ten: 'Miền Nam', slug: 'xsmn' },
    mt: { ma: 'mt', ten: 'Miền Trung', slug: 'xsmt' },
};

const STATION_NAMES = {
    MB: 'Miền Bắc',
    AG: 'An Giang', BL: 'Bạc Liêu', BTR: 'Bến Tre', BD: 'Bình Dương',
    BP: 'Bình Phước', BTH: 'Bình Thuận', CM: 'Cà Mau', CT: 'Cần Thơ',
    DL: 'Đà Lạt', DN: 'Đồng Nai', DT: 'Đồng Tháp', HG: 'Hậu Giang',
    KG: 'Kiên Giang', LA: 'Long An', ST: 'Sóc Trăng', TN: 'Tây Ninh',
    TG: 'Tiền Giang', HCM: 'TP.HCM', TV: 'Trà Vinh', VL: 'Vĩnh Long',
    VT: 'Vũng Tàu',
    BDI: 'Bình Định', DNA: 'Đà Nẵng', DLK: 'Đắk Lắk', DNO: 'Đắk Nông',
    GL: 'Gia Lai', TTH: 'Huế', HUE: 'Huế', KH: 'Khánh Hòa', KT: 'Kon Tum',
    NT: 'Ninh Thuận', PY: 'Phú Yên', QB: 'Quảng Bình', QNA: 'Quảng Nam',
    QNG: 'Quảng Ngãi', QT: 'Quảng Trị',
};

const PRIZE_NAMES = {
    DB: 'Giải đặc biệt',
    1: 'Giải nhất', 2: 'Giải nhì', 3: 'Giải ba', 4: 'Giải tư',
    5: 'Giải năm', 6: 'Giải sáu', 7: 'Giải bảy', 8: 'Giải tám',
};
const PRIZE_ORDER = ['DB', '1', '2', '3', '4', '5', '6', '7', '8'];

function decodeHtml(value) {
    return String(value || '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;|&#160;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/\s+/g, ' ')
        .trim();
}

function vnToday() {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric',
    }).formatToParts(new Date());
    const get = type => parts.find(x => x.type === type)?.value;
    return `${get('day')}-${get('month')}-${get('year')}`;
}

function normalizeDate(value) {
    if (!value) return vnToday();
    const text = String(value).trim();
    let day, month, year;
    let match = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (match) [, day, month, year] = match;
    else {
        match = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
        if (match) [, year, month, day] = match;
    }
    if (!match) throw new Error('Ngày không hợp lệ. Dùng DD-MM-YYYY hoặc YYYY-MM-DD');
    const d = Number(day), m = Number(month), y = Number(year);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
        throw new Error('Ngày không tồn tại');
    }
    return `${String(d).padStart(2, '0')}-${String(m).padStart(2, '0')}-${y}`;
}

function shiftDate(date, deltaDays) {
    const [d, m, y] = normalizeDate(date).split('-').map(Number);
    const next = new Date(Date.UTC(y, m - 1, d + deltaDays));
    return `${String(next.getUTCDate()).padStart(2, '0')}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${next.getUTCFullYear()}`;
}

function normalizeRegion(value) {
    const raw = String(value || 'all').trim().toLowerCase();
    const aliases = {
        bac: 'mb', mienbac: 'mb', xsmb: 'mb',
        nam: 'mn', miennam: 'mn', xsmn: 'mn',
        trung: 'mt', mientrung: 'mt', xsmt: 'mt',
    };
    const region = aliases[raw] || raw;
    if (region !== 'all' && !REGION[region]) throw new Error('Miền phải là mb, mn, mt hoặc all');
    return region;
}

function resultUrl(region, date) {
    return `${SOURCE}/${REGION[region].slug}-${date}.html`;
}

function extractSpanId(attributes) {
    const match = attributes.match(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    return match ? (match[1] || match[2] || match[3]) : '';
}

function extractAttribute(attributes, name) {
    const pattern = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]+)"|'([^']+)'|([^\\s>]+))`, 'i');
    const match = String(attributes || '').match(pattern);
    return match ? (match[1] || match[2] || match[3]) : '';
}

function addPrize(stations, stationCode, prizeCode, values) {
    if (!stations.has(stationCode)) stations.set(stationCode, new Map());
    const prizes = stations.get(stationCode);
    if (!prizes.has(prizeCode)) prizes.set(prizeCode, []);
    const list = prizes.get(prizeCode);
    for (const value of values) list.push({ index: list.length, value });
}

function parseStaticTable(html, region, stations, stationLabels) {
    const tables = String(html).match(/<table\b[\s\S]*?<\/table>/gi) || [];
    const table = tables.find(item => {
        if (!/G\.(?:ĐB|&#272;B)/i.test(item)) return false;
        return region === 'mb' ? /table-xsmb/i.test(item) : /table-xsmn/i.test(item);
    });
    if (!table) return;

    const columns = [];
    if (region === 'mb') {
        columns.push({ code: 'MB', name: STATION_NAMES.MB });
    } else {
        const thead = table.match(/<thead\b[\s\S]*?(?:<\/thead>|<tbody\b)/i)?.[0] || '';
        const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
        let anchor;
        while ((anchor = anchorRegex.exec(thead)) !== null) {
            const href = extractAttribute(anchor[1], 'href');
            const code = href.match(/\/xs([a-z0-9]+)-/i)?.[1]?.toUpperCase();
            const name = decodeHtml(anchor[2]);
            if (code && name) columns.push({ code, name });
        }
    }
    if (!columns.length) return;
    for (const column of columns) stationLabels.set(column.code, column.name);

    const rows = table.split(/<tr\b[^>]*>/i).slice(1);
    for (const row of rows) {
        const cells = row.split(/<td\b[^>]*>/i).slice(1);
        if (cells.length < 2) continue;
        const label = decodeHtml(cells[0]).toUpperCase().replace(/\s+/g, '');
        const prizeMatch = label.match(/^G\.(?:ĐB|DB|([1-8]))$/i);
        if (!prizeMatch) continue;
        const prizeCode = /ĐB|DB/i.test(label) ? 'DB' : prizeMatch[1];
        if (!PRIZE_NAMES[prizeCode]) continue;

        columns.forEach((column, index) => {
            const cell = cells[index + 1] || '';
            const values = [];
            const numberRegex = /<span\b[^>]*>([\s\S]*?)<\/span>/gi;
            let number;
            while ((number = numberRegex.exec(cell)) !== null) {
                const value = decodeHtml(number[1]).replace(/\s+/g, '');
                if (/^\d+$/.test(value)) values.push(value);
            }
            if (values.length) addPrize(stations, column.code, prizeCode, values);
        });
    }
}

function parseLotteryHtml(html, region, date, sourceUrl) {
    const stations = new Map();
    const stationLabels = new Map();
    const spanRegex = /<span\b([^>]*)>([\s\S]*?)<\/span>/gi;
    let match;
    while ((match = spanRegex.exec(html)) !== null) {
        const id = extractSpanId(match[1]);
        const idMatch = id.match(/^([A-Za-z0-9]+)_prize_([A-Za-z0-9]+)_item_(\d+)$/i);
        if (!idMatch) continue;

        const stationCode = idMatch[1].toUpperCase();
        const rawPrize = idMatch[2].toUpperCase();
        const prizeCode = rawPrize === 'DB' ? 'DB' : String(Number(rawPrize));
        if (!PRIZE_NAMES[prizeCode]) continue;

        const value = decodeHtml(match[2]).replace(/\s+/g, '');
        if (!/^\d+$/.test(value)) continue;
        const index = Number(idMatch[3]);

        if (!stations.has(stationCode)) stations.set(stationCode, new Map());
        const prizes = stations.get(stationCode);
        if (!prizes.has(prizeCode)) prizes.set(prizeCode, []);
        prizes.get(prizeCode).push({ index, value });
    }

    // Trang kết quả đã quay xong dùng bảng HTML tĩnh và không còn gắn id cho từng số.
    if (!stations.size) parseStaticTable(html, region, stations, stationLabels);

    const dai = [...stations.entries()].map(([stationCode, prizes]) => {
        const danhSachGiai = PRIZE_ORDER
            .filter(code => prizes.has(code))
            .map(code => ({
                ma_giai: code,
                ten_giai: PRIZE_NAMES[code],
                so: prizes.get(code).sort((a, b) => a.index - b.index).map(x => x.value),
            }));
        const giai = Object.fromEntries(danhSachGiai.map(item => [
            item.ma_giai === 'DB' ? 'giai_dac_biet' : `giai_${item.ma_giai}`,
            item.so,
        ]));
        return {
            ma_dai: stationCode,
            ten_dai: stationLabels.get(stationCode) || STATION_NAMES[stationCode] || stationCode,
            giai,
            danh_sach_giai: danhSachGiai,
        };
    });

    if (!dai.length) throw new Error(`Không tìm thấy kết quả ${REGION[region].ten} ngày ${date}`);
    return {
        ngay: date,
        mien: region,
        ten_mien: REGION[region].ten,
        so_dai: dai.length,
        dai,
        nguon: sourceUrl,
        lay_luc: new Date().toISOString(),
    };
}

async function fetchRegion(region, date, force = false) {
    const normalizedRegion = normalizeRegion(region);
    if (normalizedRegion === 'all') throw new Error('fetchRegion không nhận all');
    const normalizedDate = normalizeDate(date);
    const key = `${normalizedRegion}:${normalizedDate}`;
    const cached = cache.get(key);
    if (!force && cached && Date.now() - cached.time < CACHE_MS) return cached.data;

    const url = resultUrl(normalizedRegion, normalizedDate);
    try {
        const response = await axios.get(url, {
            timeout: 20000,
            responseType: 'text',
            validateStatus: status => status >= 200 && status < 400,
            headers: {
                'User-Agent': UA,
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'vi-VN,vi;q=0.9',
                Referer: SOURCE + '/',
            },
        });
        const data = parseLotteryHtml(String(response.data), normalizedRegion, normalizedDate, url);
        cache.set(key, { time: Date.now(), data });
        lastSuccessAt = Date.now();
        lastError = null;
        return data;
    } catch (error) {
        lastError = error.message;
        if (cached) return { ...cached.data, cache_cu: true, loi_cap_nhat: error.message };
        throw error;
    }
}

async function fetchResult(region, date, force = false) {
    const normalizedRegion = normalizeRegion(region);
    const normalizedDate = normalizeDate(date);
    if (normalizedRegion !== 'all') return fetchRegion(normalizedRegion, normalizedDate, force);
    const settled = await Promise.allSettled(
        Object.keys(REGION).map(code => fetchRegion(code, normalizedDate, force)),
    );
    const ketQua = settled.filter(x => x.status === 'fulfilled').map(x => x.value);
    const loi = settled.filter(x => x.status === 'rejected').map(x => x.reason?.message || String(x.reason));
    if (!ketQua.length) throw new Error(loi.join('; ') || 'Không lấy được kết quả');
    return {
        ngay: normalizedDate,
        mien: 'all',
        ten_mien: 'Ba miền',
        ket_qua: ketQua,
        loi,
        nguon: SOURCE,
        lay_luc: new Date().toISOString(),
    };
}

function sendError(res, error) {
    const message = String(error?.message || error || 'Lỗi không xác định');
    const badRequest = /Ngày|Miền|không hợp lệ|không tồn tại/.test(message);
    res.status(badRequest ? 400 : 502).json({ ok: false, error: message, nguon: SOURCE });
}

const HOME = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>API Xổ Số Đại Phát</title><style>body{font-family:Arial;background:#07111f;color:#e5eefc;margin:0;padding:24px}.box{max-width:900px;margin:auto;background:#101d31;border:1px solid #29415f;border-radius:14px;padding:24px}h1{color:#55d7ff}a{color:#60e5a8}code{color:#ffd166}li{margin:10px 0}</style></head><body><div class="box"><h1>🎟️ API Xổ Số Đại Phát</h1><p>Lấy trực tiếp kết quả theo ngày, miền, đài và tên giải.</p><ul><li><a href="/api/xoso">/api/xoso</a> — ba miền hôm nay</li><li><a href="/api/xoso?mien=mb">/api/xoso?mien=mb</a></li><li><a href="/api/xoso?mien=mn&ngay=01-12-2026">/api/xoso?mien=mn&amp;ngay=01-12-2026</a></li><li><a href="/api/xoso/mt/01-12-2026">/api/xoso/mt/01-12-2026</a></li><li><a href="/api/xoso/history?mien=mb&days=7">/api/xoso/history?mien=mb&amp;days=7</a></li><li><a href="/api/health">/api/health</a></li></ul></div></body></html>`;

app.get('/', (_req, res) => res.type('html').send(HOME));

app.get('/api/xoso', async (req, res) => {
    try {
        res.json(await fetchResult(req.query.mien || req.query.region || 'all', req.query.ngay || req.query.date, req.query.force === '1'));
    } catch (error) { sendError(res, error); }
});

app.get('/api/xoso/history', async (req, res) => {
    try {
        const region = normalizeRegion(req.query.mien || req.query.region || 'mb');
        if (region === 'all') throw new Error('Lịch sử yêu cầu một miền: mb, mn hoặc mt');
        const days = Math.min(30, Math.max(1, Number.parseInt(req.query.days, 10) || 7));
        const start = normalizeDate(req.query.ngay || req.query.date);
        const results = await Promise.allSettled(
            Array.from({ length: days }, (_, index) => fetchRegion(region, shiftDate(start, -index))),
        );
        res.json({
            mien: region,
            ten_mien: REGION[region].ten,
            tu_ngay: start,
            so_ngay: days,
            ket_qua: results.filter(x => x.status === 'fulfilled').map(x => x.value),
            loi: results.filter(x => x.status === 'rejected').map(x => x.reason?.message || String(x.reason)),
        });
    } catch (error) { sendError(res, error); }
});

app.get('/api/xoso/:mien/:ngay', async (req, res) => {
    try { res.json(await fetchResult(req.params.mien, req.params.ngay, req.query.force === '1')); }
    catch (error) { sendError(res, error); }
});

app.get('/api/xoso/:mien', async (req, res) => {
    try { res.json(await fetchResult(req.params.mien, req.query.ngay || req.query.date, req.query.force === '1')); }
    catch (error) { sendError(res, error); }
});

app.get('/api/health', (_req, res) => res.json({
    ok: true,
    source: SOURCE,
    cache_entries: cache.size,
    last_success_at: lastSuccessAt ? new Date(lastSuccessAt).toISOString() : null,
    last_error: lastError,
    port: PORT,
}));

const server = app.listen(PORT, HOST, () => {
    console.log('='.repeat(60));
    console.log(`🎟️ XỔ SỐ ĐẠI PHÁT API - PORT ${PORT}`);
    console.log(`Nguồn: ${SOURCE}`);
    console.log(`✅ http://127.0.0.1:${PORT}/`);
    console.log('   /api/xoso | /api/xoso/:mien/:ngay | /api/xoso/history');
    console.log('='.repeat(60));
});

server.on('error', error => {
    if (error.code === 'EADDRINUSE') console.error(`[Xổ Số] Port ${PORT} đang bị chiếm`);
    else console.error('[Xổ Số]', error.message);
});

process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));

module.exports = app;
