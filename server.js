// خزنة البيت — خادم الملفات المنزلي (بلا أي اعتماديات خارجية)
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const APP_DIR = __dirname;
const PUB = path.join(APP_DIR, 'public');
const CONF_FILE = path.join(APP_DIR, 'config.json');

// ---------- الإعدادات ----------
let conf = { storage: path.join(APP_DIR, 'storage'), devices: {}, log: [] };
try { conf = Object.assign(conf, JSON.parse(fs.readFileSync(CONF_FILE, 'utf8'))); } catch {}
let saveTimer;
function saveConf() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(CONF_FILE, JSON.stringify(conf, null, 1), () => {}), 300);
}
function addLog(who, what) {
  conf.log.unshift({ t: Date.now(), who, what });
  conf.log.length = Math.min(conf.log.length, 200);
  saveConf();
}
function ensureStorage() {
  fs.mkdirSync(path.join(conf.storage, 'المشترك'), { recursive: true });
  fs.mkdirSync(path.join(conf.storage, '.uploads'), { recursive: true });
  fs.mkdirSync(path.join(conf.storage, '.trash'), { recursive: true });
}
ensureStorage();

// ---------- الشبكة ----------
function lanAddrs() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces()))
    for (const i of list) if (i.family === 'IPv4' && !i.internal) out.push({ name, ip: i.address });
  // نفضّل عناوين 192.168 / 10 على عناوين المحاكيات
  out.sort((a, b) => score(b.ip) - score(a.ip));
  return out;
}
const score = ip => ip.startsWith('192.168.') ? 3 : ip.startsWith('10.') ? 2 : ip.startsWith('172.') ? 1 : 0;
function cleanIp(ip = '') { return ip.replace('::ffff:', ''); }
function isLocal(req) {
  const ip = cleanIp(req.socket.remoteAddress);
  if (ip === '127.0.0.1' || ip === '::1') return true;
  return lanAddrs().some(a => a.ip === ip); // الحاسبة نفسها عبر عنوانها
}

// ---------- الأجهزة ----------
const live = {}; // id -> {lastSeen, ip}
function touch(req, id, name) {
  if (!/^[\w-]{6,64}$/.test(id || '')) return null;
  let d = conf.devices[id];
  if (!d) {
    d = conf.devices[id] = { name: (name || 'جهاز').slice(0, 40), first: Date.now(), blocked: false, bytes: 0, files: 0 };
    addLog(d.name, 'انضم إلى الشبكة');
    saveConf();
  } else if (name && name !== d.name && !d.renamedByAdmin) { d.name = name.slice(0, 40); saveConf(); }
  live[id] = { lastSeen: Date.now(), ip: cleanIp(req.socket.remoteAddress) };
  return d;
}
const online = id => live[id] && Date.now() - live[id].lastSeen < 25000;

// ---------- المسارات الآمنة ----------
function safe(rel) {
  rel = String(rel || '').replace(/\\/g, '/');
  const abs = path.resolve(conf.storage, '.' + path.posix.sep + rel);
  const root = path.resolve(conf.storage);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw httpErr(400, 'مسار غير صالح');
  const first = path.relative(root, abs).split(path.sep)[0];
  if (first && first.startsWith('.')) throw httpErr(403, 'مسار محجوب');
  return abs;
}
function httpErr(code, msg) { const e = new Error(msg); e.code = code; return e; }
function cleanName(n) {
  n = String(n || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').trim().slice(0, 180);
  if (!n) throw httpErr(400, 'اسم غير صالح');
  return n;
}
async function uniqueName(dir, name) {
  const ext = path.extname(name), base = path.basename(name, ext);
  let n = name, i = 1;
  while (fs.existsSync(path.join(dir, n))) n = `${base} (${i++})${ext}`;
  return n;
}

// ---------- أدوات HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska', '.3gp': 'video/3gpp', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.heic': 'image/heic', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
const send = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(b); };
function readJson(req, limit = 1e6) {
  return new Promise((ok, no) => {
    let b = ''; req.on('data', c => { b += c; if (b.length > limit) req.destroy(); });
    req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch { no(httpErr(400, 'JSON غير صالح')); } });
    req.on('error', no);
  });
}
function serveFile(req, res, abs, download) {
  fs.stat(abs, (e, st) => {
    if (e || !st.isFile()) { res.writeHead(404); return res.end('غير موجود'); }
    const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
    const h = { 'Content-Type': type, 'Accept-Ranges': 'bytes' };
    if (download) h['Content-Disposition'] = "attachment; filename*=UTF-8''" + encodeURIComponent(path.basename(abs));
    let s = 0, en = st.size - 1, code = 200;
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) { if (m[1]) s = +m[1]; if (m[2]) en = +m[2]; if (!m[1] && m[2]) { s = st.size - +m[2]; en = st.size - 1; } code = 206; h['Content-Range'] = `bytes ${s}-${en}/${st.size}`; }
    if (s > en || s >= st.size) { res.writeHead(416); return res.end(); }
    h['Content-Length'] = en - s + 1;
    res.writeHead(code, h);
    fs.createReadStream(abs, { start: s, end: en }).pipe(res);
  });
}

// ---------- الخادم ----------
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname, q = u.searchParams;
    const devId = req.headers['x-device'] || q.get('dev') || '';

    if (p.startsWith('/api/')) {
      // --- واجهة التحكم: من الحاسبة فقط ---
      if (p.startsWith('/api/admin/')) {
        if (!isLocal(req)) return send(res, 403, { error: 'واجهة التحكم متاحة من الحاسبة فقط' });
        return await adminApi(req, res, p, q);
      }
      // --- المستخدمون ---
      const d = touch(req, devId, req.headers['x-name'] ? decodeURIComponent(req.headers['x-name']) : null);
      if (!d) return send(res, 400, { error: 'معرّف الجهاز مفقود' });
      if (d.blocked) return send(res, 403, { error: 'هذا الجهاز محظور من قبل مدير الشبكة' });
      return await userApi(req, res, p, q, devId, d);
    }

    // ملفات الواجهة
    let f = p === '/' ? '/user.html' : p === '/admin' ? '/admin.html' : p;
    if (f === '/admin.html' && !isLocal(req)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('واجهة التحكم متاحة من الحاسبة فقط'); }
    const abs = path.join(PUB, path.normalize(f).replace(/^(\.\.[\\/])+/, ''));
    if (!abs.startsWith(PUB)) { res.writeHead(403); return res.end(); }
    serveFile(req, res, abs, false);
  } catch (e) {
    send(res, e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message || 'خطأ' });
  }
});

async function userApi(req, res, p, q, id, dev) {
  if (p === '/api/hello') {
    // مجلد خاص بالجهاز
    const folder = deviceFolder(dev, id);
    fs.mkdirSync(path.join(conf.storage, folder), { recursive: true });
    return send(res, 200, { name: dev.name, folder, ...(await space()) });
  }
  if (p === '/api/list') {
    const abs = safe(q.get('path'));
    const ents = await fsp.readdir(abs, { withFileTypes: true });
    const items = [];
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      try {
        const st = await fsp.stat(path.join(abs, e.name));
        items.push({ name: e.name, dir: e.isDirectory(), size: e.isDirectory() ? 0 : st.size, mtime: st.mtimeMs });
      } catch {}
    }
    items.sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name, 'ar'));
    return send(res, 200, { items });
  }
  if (p === '/api/file') return serveFile(req, res, safe(q.get('path')), q.get('dl') === '1');

  if (p === '/api/upload-status') { // لاستئناف الرفع
    const part = partPath(q.get('uid'));
    let size = 0; try { size = (await fsp.stat(part)).size; } catch {}
    return send(res, 200, { size });
  }
  if (p === '/api/upload' && req.method === 'POST') {
    const uid = q.get('uid'), offset = Number(q.get('offset')), total = Number(q.get('total'));
    const part = partPath(uid);
    let cur = 0; try { cur = (await fsp.stat(part)).size; } catch {}
    if (offset !== cur) return send(res, 409, { error: 'offset', size: cur });
    await new Promise((ok, no) => {
      const w = fs.createWriteStream(part, { flags: 'a' });
      req.pipe(w); w.on('finish', ok); w.on('error', no); req.on('error', no); req.on('aborted', () => { w.destroy(); no(httpErr(499, 'أُلغي')); });
    });
    const size = (await fsp.stat(part)).size;
    if (size < total) return send(res, 200, { size, done: false });
    // اكتمل
    const dir = safe(q.get('path'));
    await fsp.mkdir(dir, { recursive: true });
    const name = await uniqueName(dir, cleanName(q.get('name')));
    await fsp.rename(part, path.join(dir, name));
    dev.bytes += total; dev.files++; saveConf();
    addLog(dev.name, `رفع «${name}»`);
    return send(res, 200, { size, done: true, name });
  }
  if (req.method === 'POST') {
    const b = await readJson(req);
    if (p === '/api/mkdir') {
      const dir = safe(path.posix.join(b.path || '', cleanName(b.name)));
      await fsp.mkdir(dir, { recursive: true }); addLog(dev.name, `أنشأ مجلد «${b.name}»`);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/move') {
      const to = safe(b.to);
      for (const rel of b.items || []) {
        const from = safe(rel); const name = path.basename(from);
        if (to === from || to.startsWith(from + path.sep)) continue;
        const target = path.join(to, await uniqueName(to, name));
        await fsp.rename(from, target);
      }
      addLog(dev.name, `نقل ${(b.items || []).length} عنصر`);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/delete') {
      for (const rel of b.items || []) {
        const from = safe(rel);
        if (from === path.resolve(conf.storage)) continue;
        const t = path.join(conf.storage, '.trash', Date.now() + '_' + path.basename(from));
        await fsp.rename(from, t).catch(async () => { await fsp.cp(from, t, { recursive: true }); await fsp.rm(from, { recursive: true }); });
      }
      addLog(dev.name, `حذف ${(b.items || []).length} عنصر (إلى السلة)`);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/rename') {
      const from = safe(b.path); const to = path.join(path.dirname(from), cleanName(b.name));
      if (fs.existsSync(to)) throw httpErr(409, 'الاسم موجود مسبقاً');
      await fsp.rename(from, to); return send(res, 200, { ok: true });
    }
  }
  send(res, 404, { error: 'غير موجود' });
}
const partPath = uid => { if (!/^[\w-]{8,80}$/.test(uid || '')) throw httpErr(400, 'uid'); return path.join(conf.storage, '.uploads', uid + '.part'); };
function deviceFolder(dev, id) {
  dev.folder = dev.folder || cleanName('📱 ' + dev.name);
  return dev.folder;
}
async function space() {
  try { const s = await fsp.statfs(conf.storage); return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { return { free: 0, total: 0 }; }
}
async function dirSize(d) {
  let t = 0;
  try { for (const e of await fsp.readdir(d, { withFileTypes: true })) { const f = path.join(d, e.name); t += e.isDirectory() ? await dirSize(f) : (await fsp.stat(f)).size; } } catch {}
  return t;
}

async function adminApi(req, res, p, q) {
  if (p === '/api/admin/state') {
    const addrs = lanAddrs();
    const gw = addrs[0] ? addrs[0].ip.replace(/\.\d+$/, '.1') : '';
    const devices = Object.entries(conf.devices).map(([id, d]) => ({ id, ...d, online: !!online(id), ip: live[id]?.ip || '' }));
    const drives = [];
    if (process.platform === 'win32') for (let c = 67; c <= 90; c++) { const l = String.fromCharCode(c) + ':\\'; if (fs.existsSync(l)) drives.push(l); }
    return send(res, 200, { port: PORT, addrs, gateway: gw, host: os.hostname(), storage: conf.storage, used: await dirSize(conf.storage), ...(await space()), devices, drives, log: conf.log.slice(0, 40) });
  }
  if (req.method === 'POST') {
    const b = await readJson(req);
    if (p === '/api/admin/storage') {
      let dir = path.resolve(String(b.path || ''));
      if (!path.isAbsolute(dir)) throw httpErr(400, 'مسار غير صالح');
      try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); } catch { throw httpErr(400, 'لا يمكن الكتابة في هذا المسار'); }
      conf.storage = dir; ensureStorage(); addLog('المدير', 'غيّر مكان الخزن إلى ' + dir); saveConf();
      return send(res, 200, { ok: true });
    }
    const d = conf.devices[b.id];
    if (p === '/api/admin/device' && d) {
      if (typeof b.name === 'string' && b.name.trim()) { d.name = b.name.trim().slice(0, 40); d.renamedByAdmin = true; }
      if (typeof b.blocked === 'boolean') { d.blocked = b.blocked; addLog('المدير', (b.blocked ? 'حظر ' : 'فكّ حظر ') + d.name); }
      if (b.remove) { delete conf.devices[b.id]; delete live[b.id]; }
      saveConf(); return send(res, 200, { ok: true });
    }
  }
  send(res, 404, { error: 'غير موجود' });
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  خزنة البيت تعمل ✔\n');
  console.log('  واجهة التحكم (من هذه الحاسبة):  http://localhost:' + PORT + '/admin');
  for (const a of lanAddrs()) console.log('  رابط الموبايلات:               http://' + a.ip + ':' + PORT);
  console.log('  مكان الخزن:                    ' + conf.storage + '\n');
});
server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? 'المنفذ ' + PORT + ' مشغول. جرّب: set PORT=8090' : e); process.exit(1); });
