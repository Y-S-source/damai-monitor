/**
 * 大麦监控代理服务器
 * - 零外部依赖，纯 Node.js 内置模块
 * - 处理 mtop API 的 token 获取 + MD5 签名
 * - 返回解析后的 JSON 给前端
 * - 同时托管前端静态文件
 *
 * 启动: node proxy.js
 * 部署: 上传到 Render / Vercel / 任何 Node.js 平台即可
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const APP_KEY = '12574478';
const API_PATH = '/h5/mtop.alibaba.damai.detail.getdetail/1.2/';
const API_NAME = 'mtop.alibaba.damai.detail.getdetail';

// ============ MIME types for static serving ============
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

// ============ HTTP fetch helper ============
function fetchUrl(fullUrl, headers = {}, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const u = new URL(fullUrl);
    const mod = u.protocol === 'https:' ? https : http;
    const opts = {
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        ...headers,
      },
      timeout,
    };

    const req = mod.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf-8');
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body,
          cookies: parseSetCookies(res.headers['set-cookie'] || []),
        });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.end();
  });
}

function parseSetCookies(setCookieHeaders) {
  const map = {};
  for (const h of setCookieHeaders) {
    const parts = h.split(';')[0].trim().split('=');
    if (parts.length >= 2) map[parts[0].trim()] = parts.slice(1).join('=');
  }
  return map;
}

// ============ mtop API 签名 ============
async function fetchDamaiApi(itemId) {
  // Step 1: 首次请求获取 _m_h5_tk
  const ts1 = String(Date.now());
  const extraParams = '&H5Request=true&type=originaljson&dataType=json&forceAntiCreep=true&AntiCreep=true&useH5=true';
  const dataObj = { itemId, platform: '8', comboChannel: '2', dmChannel: 'damai@damaih5_h5' };
  const dataStr = JSON.stringify(dataObj);
  const firstUrl = `https://mtop.damai.cn${API_PATH}?jsv=2.7.4&appKey=${APP_KEY}&t=${ts1}&sign=${'0'.repeat(32)}&api=${API_NAME}&v=1.2${extraParams}&data=${encodeURIComponent(dataStr)}`;

  const res1 = await fetchUrl(firstUrl, {
    Referer: 'https://m.damai.cn/',
    Origin: 'https://m.damai.cn',
  });

  // 提取 token
  let token = null;
  const cookieStr = res1.cookies['_m_h5_tk'] || '';
  const tokenMatch = cookieStr.match(/^([^_]+)_/);
  if (tokenMatch) token = tokenMatch[1];

  if (!token) {
    throw new Error('无法获取 API Token（大麦可能限制了请求）');
  }

  // 构建完整 Cookie 字符串（必须传回所有 step1 下发的 cookie）
  const allCookies = Object.entries(res1.cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

  // Step 2: 用正确的签名再次请求
  const ts2 = String(Date.now());
  const sign = crypto.createHash('md5')
    .update(`${token}&${ts2}&${APP_KEY}&${dataStr}`)
    .digest('hex');

  const secondUrl = `https://mtop.damai.cn${API_PATH}?jsv=2.7.4&appKey=${APP_KEY}&t=${ts2}&sign=${sign}&api=${API_NAME}&v=1.2${extraParams}&data=${encodeURIComponent(dataStr)}`;

  const res2 = await fetchUrl(secondUrl, {
    Referer: 'https://m.damai.cn/',
    Origin: 'https://m.damai.cn',
    Cookie: allCookies,
  });

  let data;
  try {
    data = JSON.parse(res2.body);
  } catch {
    throw new Error('API 返回格式异常');
  }

  // 解析结果
  const retStr = JSON.stringify(data.ret || []);
  if (!retStr.includes('SUCCESS')) {
    const msg = data.ret ? data.ret.join(', ') : '未知错误';
    throw new Error(`API 返回失败: ${msg}`);
  }

  const apiData = data.data || {};

  // 新版接口：result 是嵌套 JSON 字符串
  let parsed = apiData;
  if (apiData.result && typeof apiData.result === 'string') {
    try { parsed = JSON.parse(apiData.result); } catch {}
  }

  if (apiData.errorMsg && !parsed.detailViewComponentMap) {
    throw new Error(`大麦: ${apiData.errorMsg}`);
  }

  // 从新/旧两种结构中提取数据
  let found = {};
  const keys = [
    'buyBtnStatus', 'buyBtnText', 'itemStatus',
    'sellStartTime', 'sellTimestamp',
    'itemName', 'priceRange', 'itemPrcRange',
  ];

  // 新版结构: detailViewComponentMap.item.item.*
  try {
    const item = parsed.detailViewComponentMap?.item?.item || {};
    const itemBase = parsed.detailViewComponentMap?.item?.staticData?.itemBase || {};
    const skuMap = parsed.detailViewComponentMap?.item?.skuMap || {};
    const performBases = parsed.detailViewComponentMap?.item?.performBases || {};

    if (item.buyBtnStatus !== undefined) {
      // 提取 sku 信息（用于生成 BP 链接）
      let performId = null;
      let skuList = [];
      try {
        // performBases.aggregations 包含场次信息
        const aggs = performBases.aggregations || performBases.performList || [];
        if (aggs.length > 0) {
          performId = aggs[0].performId || aggs[0].id || null;
        }
        // skuMap 包含票档信息
        const skuKeys = Object.keys(skuMap);
        for (const key of skuKeys.slice(0, 10)) {
          const sku = skuMap[key];
          if (sku && sku.skuId) {
            skuList.push({
              skuId: sku.skuId,
              price: sku.price || sku.priceName || '',
              name: sku.priceName || sku.ticketName || '',
            });
          }
        }
      } catch {}

      found = {
        buyBtnStatus: parseInt(item.buyBtnStatus),
        buyBtnText: item.buyBtnText || '',
        itemName: itemBase.itemName || '',
        priceRange: item.priceRange || '',
        sellStartTime: item.sellStartTime ? parseInt(item.sellStartTime) : 0,
        itemStatus: item.buyBtnText || '',
        performId: performId,
        skuList: skuList,
      };
    }
  } catch {}

  // 回退：旧版 deepSearch
  if (found.buyBtnStatus === undefined) {
    found = deepSearch(apiData, keys);
  }

  return {
    buyBtnStatus: found.buyBtnStatus ?? null,
    buyBtnText: found.buyBtnText || '',
    itemName: found.itemName || '',
    priceRange: found.priceRange || found.itemPrcRange || '',
    sellStartTime: found.sellStartTime || found.sellTimestamp || 0,
    itemStatus: found.itemStatus || '',
    performId: found.performId || null,
    skuList: found.skuList || [],
  };
}

function deepSearch(obj, targetKeys) {
  const result = {};
  function walk(o) {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) {
      for (const item of o) walk(item);
      return;
    }
    for (const [k, v] of Object.entries(o)) {
      if (targetKeys.includes(k) && result[k] === undefined) {
        result[k] = v;
      }
      if (typeof v === 'object' && v !== null) walk(v);
    }
  }
  walk(obj);
  return result;
}

// ============ 静态文件服务 ============
function serveStatic(res, filePath) {
  const fullPath = path.join(__dirname, 'public', filePath);
  const ext = path.extname(fullPath);
  const mime = MIME[ext] || 'application/octet-stream';

  try {
    const content = fs.readFileSync(fullPath);
    res.writeHead(200, { 'Content-Type': mime });
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end('Not Found');
  }
}

// ============ HTML 页面解析回退 ============
async function fetchDamaiHtml(itemId) {
  // 同时尝试 PC 和移动端页面
  const urls = [
    `https://detail.damai.cn/item.htm?id=${itemId}`,
    `https://m.damai.cn/damai/detail/item.html?itemId=${itemId}`,
  ];

  for (const url of urls) {
    try {
      const res = await fetchUrl(url, {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
      }, 10000);
      const html = res.body;

      // 尝试多种数据提取方式
      // 方式1: 内嵌 JSON 对象 (旧版页面)
      const btnMatch = html.match(/"buyBtnStatus"\s*:\s*(\d+)/);
      const nameMatch = html.match(/"itemName"\s*:\s*"([^"]*)"/);
      const priceMatch = html.match(/"priceRange"\s*:\s*"([^"]*)"|"itemPrcRange"\s*:\s*"([^"]*)"/);
      const timeMatch = html.match(/"sellStartTime"\s*:\s*(\d+)/);
      const textMatch = html.match(/"buyBtnText"\s*:\s*"([^"]*)"/);

      if (btnMatch) {
        return {
          buyBtnStatus: parseInt(btnMatch[1]),
          buyBtnText: textMatch ? textMatch[1] : '',
          itemName: nameMatch ? nameMatch[1] : '',
          priceRange: priceMatch ? (priceMatch[1] || priceMatch[2] || '') : '',
          sellStartTime: timeMatch ? parseInt(timeMatch[1]) : 0,
          itemStatus: '',
          performId: null,
          skuList: [],
        };
      }

      // 方式2: window.__INITIAL_STATE__ 或 __DATA__
      const stateMatch = html.match(/window\.__(?:INITIAL_STATE|DATA|PRELOADED_STATE)__\s*=\s*({[\s\S]*?});/);
      if (stateMatch) {
        try {
          const stateData = JSON.parse(stateMatch[1]);
          const keys = ['buyBtnStatus', 'buyBtnText', 'itemStatus', 'sellStartTime', 'sellTimestamp', 'itemName', 'priceRange', 'itemPrcRange'];
          const found = deepSearch(stateData, keys);
          if (found.buyBtnStatus !== undefined) {
            return {
              buyBtnStatus: found.buyBtnStatus ?? null,
              buyBtnText: found.buyBtnText || '',
              itemName: found.itemName || '',
              priceRange: found.priceRange || found.itemPrcRange || '',
              sellStartTime: found.sellStartTime || found.sellTimestamp || 0,
              itemStatus: found.itemStatus || '',
              performId: null,
              skuList: [],
            };
          }
        } catch {}
      }

      // 方式3: JSON-LD
      const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      if (ldMatch) {
        try {
          const ld = JSON.parse(ldMatch[1]);
          if (ld.name) {
            return {
              buyBtnStatus: null,
              buyBtnText: '',
              itemName: ld.name || '',
              priceRange: ld.offers?.price || '',
              sellStartTime: 0,
              itemStatus: '',
              performId: null,
              skuList: [],
            };
          }
        } catch {}
      }
    } catch {}
  }

  return null; // HTML 解析也失败了
}

// ============ HTTP 服务器 ============
const server = http.createServer(async (req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const parsed = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsed.pathname;

  // API: 检查余票
  if (pathname === '/api/check') {
    const itemId = parsed.searchParams.get('itemId');
    if (!itemId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: '缺少 itemId 参数', errorType: 'param' }));
    }

    const ts = Date.now();

    // 策略1: mtop API
    try {
      const result = await fetchDamaiApi(itemId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...result, source: 'api', ts }));
      return;
    } catch (apiErr) {
      // API 失败 -> 尝试策略2: HTML 页面解析
      try {
        const htmlResult = await fetchDamaiHtml(itemId);
        if (htmlResult) {
          // HTML 解析成功，合并部分信息
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            ...htmlResult,
            source: 'html',
            ts,
            _apiError: apiErr.message, // 保留 API 错误供调试
          }));
          return;
        }
      } catch {}

      // 两种策略都失败 -> 返回详细错误
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        error: apiErr.message || '检测失败',
        errorType: apiErr.message.includes('Token') ? 'token' :
                   apiErr.message.includes('timeout') ? 'network' :
                   apiErr.message.includes('小二很忙') ? 'expired' : 'api',
        itemId,
        ts,
      }));
    }
    return;
  }

  // API: 健康检查
  if (pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', time: new Date().toISOString() }));
  }

  // 静态文件
  if (pathname === '/' || pathname === '/index.html') {
    return serveStatic(res, 'index.html');
  }
  if (pathname === '/manifest.json') {
    return serveStatic(res, 'manifest.json');
  }
  if (pathname === '/sw.js') {
    return serveStatic(res, 'sw.js');
  }

  // 404
  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('========================================');
  console.log('  大麦演唱会余票监控代理 v1.0');
  console.log('========================================');
  console.log(`  本机访问:  http://localhost:${PORT}`);
  // 自动获取局域网 IP
  const os = require('os');
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        console.log(`  手机访问:  http://${addr.address}:${PORT}`);
      }
    }
  }
  console.log('========================================');
  console.log('  确保手机和电脑连接同一 WiFi');
  console.log('  在手机浏览器输入上面的"手机访问"地址');
  console.log('========================================');
});
