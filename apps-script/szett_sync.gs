/**
 * Szett szinkron – Google Apps Script változat (az ütemezett ár/készlet/státusz szinkron kiváltására).
 *
 * A C:\shoprenter-auto\szettek\szett_sync.py "--live --no-desc --check-orders" futásának megfelelője:
 *   - szett ára = alkotók árának összege, készlete = min(alkotó készlet / darab), súly = összeg
 *   - akciós ár követése (általános, ma érvényes productSpecials), a szett saját akciójának kezelése
 *   - rejtett alkotó-blokk karbantartása a leírás elején
 *   - státusz (aktív / letiltva) az Aktív oszlop, a kész leírás, az alkotók és a kosár-script alapján
 *   - rendelés-őrszem (SZETT- cikkszám rendelésben) -> "szett_riasztas" munkalap + e-mail
 *   - állapot visszaírása: "szettek" I–K oszlop és a "szett_allapot" munkalap
 *
 * Amit NEM csinál (ez marad a Python scriptben, kézzel indítva):
 *   - új szett létrehozása, képek, leírás generálása/másolása  (python szett_sync.py --live)
 *   - a "kat: ..." kategória-hozzárendelés karbantartása
 *
 * Telepítés: a Sheetben Bővítmények -> Apps Script, ezt a fájlt bemásolni, menteni, a Sheetet újratölteni.
 * Ezután a Sheet "Szett szinkron" menüjéből megy minden: Beállítás (jelszavak, webshop-címek),
 * Ellenőrzés, Próbafutás, Éles futás, Ütemezés be/ki.
 * A beállítások a szkripttulajdonságokba kerülnek (SR_PASS_<shop>, SR_USER_<shop>, SITE_<shop>).
 */

var SHOPS = {
  babylon:     { base: 'https://babylongrowshop.api.myshoprenter.hu',  lang: 'hu' },
  gomoa:       { base: 'https://gomoashop.api.myshoprenter.hu',        lang: 'hu' },
  urbangarden: { base: 'https://urbangardenshop.api.myshoprenter.hu',  lang: 'en' }
};
var SHOP_ORDER = ['babylon', 'gomoa', 'urbangarden'];
var LANG_ID = { hu: 'bGFuZ3VhZ2UtbGFuZ3VhZ2VfaWQ9MQ==', en: 'bGFuZ3VhZ2UtbGFuZ3VhZ2VfaWQ9Mg==' };

var WS_SETS = 'szettek';
var WS_STATE = 'szett_allapot';
var WS_ALERT = 'szett_riasztas';
var SET_PREFIX = 'SZETT-';
var STOCK_STATUS_NAME = 'Szett: egyik alkotóelem átmenetileg nem elérhető';

var SETS_HEADER = ['Szett cikkszám', 'Szett neve (javaslat)', 'Alkotók', 'Kategória-forrás SKU',
  'Megjegyzés a leíráshoz', 'Shopok', 'Aktív', 'Leírás típusa', 'Állapot', 'Utolsó szinkron', 'Figyelmeztetés'];
var S_SKU = 0, S_NAME = 1, S_COMPS = 2, S_SHOPS = 5, S_ACTIVE = 6, S_STATUS = 8;

var STATE_HEADER = ['Szett cikkszám', 'Shop', 'Termék id', 'Név a shopban', 'Ár (nettó)', 'Készlet',
  'Alkotó készletek', 'Státusz', 'Leírás kész', 'Alkotó-blokk', 'Utolsó szinkron', 'Figyelmeztetés'];
var ST_SKU = 0, ST_SHOP = 1, ST_INNER = 2, ST_NAME = 3, ST_PRICE = 4, ST_STOCK = 5, ST_CSTOCK = 6,
  ST_STATUS = 7, ST_DESC = 8, ST_BLOCK = 9, ST_SYNC = 10, ST_WARN = 11;

var TIME_BUDGET_MS = 4.5 * 60 * 1000;   // az Apps Script 6 percnél megszakítja a futást
var BATCH = 3;                          // párhuzamos lekérések száma (ShopRenter rate limit)
var BATCH_MS = 1100;
var THROTTLE_MS = 350;

var LIVE_ = false;
var T0_ = 0;
var lastCall_ = 0;

// ───────────────────────── menü ─────────────────────────

var LOG_ = [];

function log_(s) { LOG_.push(String(s)); console.log(s); }

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Szett szinkron')
    .addItem('1. Beállítás (jelszavak, webshop-címek)', 'menuBeallitas')
    .addItem('2. Ellenőrzés', 'menuEllenorzes')
    .addItem('3. Próbafutás (semmit nem ír)', 'menuProba')
    .addItem('4. Éles futás most', 'menuEles')
    .addSeparator()
    .addItem('Ütemezés BE (15 percenként)', 'menuUtemezesBe')
    .addItem('Ütemezés KI', 'menuUtemezesKi')
    .addToUi();
}

function showLog_(title, fn) {
  LOG_ = [];
  try { fn(); } catch (e) { log_('HIBA: ' + (e.message || e)); }
  var esc = LOG_.join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput('<pre style="font:12px monospace;white-space:pre-wrap">' + esc + '</pre>').setWidth(900).setHeight(550), title);
}

function menuEllenorzes() { showLog_('Ellenőrzés', ellenorzes); }
function menuProba() { showLog_('Próbafutás', szinkronProba); }
function menuEles() { showLog_('Éles futás', szinkronEles); }
function menuUtemezesBe() { showLog_('Ütemezés', utemezesBe); }
function menuUtemezesKi() { showLog_('Ütemezés', utemezesKi); }

/** Jelszavak és webshop-címek bekérése; üresen hagyott mező nem változik. */
function menuBeallitas() {
  var ui = SpreadsheetApp.getUi(), pr = props_();
  for (var i = 0; i < SHOP_ORDER.length; i++) {
    var shop = SHOP_ORDER[i];
    var has = !!pr.getProperty('SR_PASS_' + shop);
    var a = ui.prompt(shop + ' – ShopRenter API jelszó',
      (has ? 'Már van beállítva; üresen hagyva marad.' : 'Nincs beállítva; üresen hagyva ez a shop kimarad a szinkronból.'), ui.ButtonSet.OK_CANCEL);
    if (a.getSelectedButton() !== ui.Button.OK) return;
    if (a.getResponseText().trim()) pr.setProperty('SR_PASS_' + shop, a.getResponseText().trim());
    if (!pr.getProperty('SR_PASS_' + shop)) continue;
    var site = pr.getProperty('SITE_' + shop) || '';
    var b = ui.prompt(shop + ' – a webshop címe',
      'Pl. https://www.pelda.hu' + (site ? '\nJelenleg: ' + site + ' (üresen hagyva marad)' : ''), ui.ButtonSet.OK_CANCEL);
    if (b.getSelectedButton() !== ui.Button.OK) return;
    var v = b.getResponseText().trim();
    if (v) {
      if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
      pr.setProperty('SITE_' + shop, v);
      pr.deleteProperty('JS_TS_' + shop);
    }
  }
  ui.alert('Beállítások elmentve. Következő lépés: Szett szinkron -> 2. Ellenőrzés');
}

// ───────────────────────── belépési pontok ─────────────────────────

function szinkronEles() { run_(true); }

function szinkronProba() { run_(false); }

function utemezesBe() {
  utemezesKi();
  ScriptApp.newTrigger('szinkronEles').timeBased().everyMinutes(15).create();
  log_('Ütemezés bekapcsolva: szinkronEles 15 percenként.');
}

function utemezesKi() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'szinkronEles') ScriptApp.deleteTrigger(t);
  });
  log_('Ütemezés kikapcsolva.');
}

/** Környezet-ellenőrzés: munkalapok, jelszavak, API elérés, kosár-script. A shopba nem ír. */
function ellenorzes() {
  var ok = true;
  function line(label, good, detail) {
    ok = ok && good;
    log_('  [' + (good ? 'OK ' : 'HIBA') + '] ' + label + (detail ? ' – ' + detail : ''));
  }
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  [[WS_SETS, SETS_HEADER], [WS_STATE, STATE_HEADER]].forEach(function (p) {
    var sh = ss.getSheetByName(p[0]);
    var good = !!sh && headerOk_(sh, p[1]);
    line('munkalap: ' + p[0], good, sh ? (good ? (sh.getLastRow() - 1) + ' sor' : 'a fejléc nem a várt') : 'nincs ilyen munkalap');
  });
  SHOP_ORDER.forEach(function (shop) {
    if (!auth_(shop)) { log_('  [ -- ] shop: ' + shop + ' – nincs SR_PASS_' + shop + ', ez a shop kimarad'); return; }
    try {
      var r = UrlFetchApp.fetch(url_(shop, 'products', { limit: 1 }), opts_(shop, 'GET'));
      line('shop API: ' + shop, r.getResponseCode() === 200, 'HTTP ' + r.getResponseCode());
    } catch (e) {
      line('shop API: ' + shop, false, String(e).slice(0, 120));
    }
    var js = detectJs_(shop, true);
    line('kosár-script: ' + shop, js === true, js === null ? 'nem ellenőrizhető – állítsd be: SITE_' + shop : (js ? '' : 'a szett_kosar.js nincs a kezdőoldalon'));
  });
  log_('Eredmény: ' + (ok ? 'minden rendben' : 'van hiba – lásd fent'));
  return ok;
}

// ───────────────────────── API ─────────────────────────

function props_() { return PropertiesService.getScriptProperties(); }

function auth_(shop) {
  var pass = props_().getProperty('SR_PASS_' + shop);
  if (!pass) return null;
  var user = props_().getProperty('SR_USER_' + shop) || 'admin';
  return 'Basic ' + Utilities.base64Encode(user + ':' + pass, Utilities.Charset.UTF_8);
}

function url_(shop, path, params) {
  var url = /^https?:/.test(path) ? path : SHOPS[shop].base + '/' + path.replace(/^\/+/, '');
  var qs = [];
  for (var k in (params || {})) qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(params[k]));
  return qs.length ? url + (url.indexOf('?') >= 0 ? '&' : '?') + qs.join('&') : url;
}

function opts_(shop, method, payload) {
  var o = {
    method: method.toLowerCase(),
    headers: { Authorization: auth_(shop), Accept: 'application/json' },
    muteHttpExceptions: true
  };
  if (payload) { o.contentType = 'application/json'; o.payload = JSON.stringify(payload); }
  return o;
}

function throttle_() {
  var wait = THROTTLE_MS - (Date.now() - lastCall_);
  if (wait > 0) Utilities.sleep(wait);
  lastCall_ = Date.now();
}

/** Olvasás mindig; írás csak éles módban (próbában csak naplóz, null-t ad). 429-re rövid várakozás. */
function api_(shop, method, path, payload, params) {
  var url = url_(shop, path, params);
  if (method !== 'GET' && !LIVE_) {
    log_('      [PRÓBA] ' + method + ' ' + url.replace(SHOPS[shop].base, '') + ' ' + (payload ? JSON.stringify(payload).slice(0, 150) : ''));
    return null;
  }
  var waits = [5, 10, 20, 40, null];
  for (var i = 0; i < waits.length; i++) {
    throttle_();
    var r = UrlFetchApp.fetch(url, opts_(shop, method, payload));
    if (r.getResponseCode() !== 429) return r;
    if (waits[i] === null) break;
    log_('      429 rate limit – várakozás ' + waits[i] + ' mp');
    Utilities.sleep(waits[i] * 1000);
  }
  throw new Error('API 429 tartósan: ' + method + ' ' + url);
}

function ok_(r) { return r.getResponseCode() === 200 || r.getResponseCode() === 201; }

function getJson_(shop, path, params) {
  var r = api_(shop, 'GET', path, null, params);
  if (r.getResponseCode() !== 200) throw new Error('GET ' + path + ' -> HTTP ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 150));
  return JSON.parse(r.getContentText());
}

/** Több GET kis párhuzamos kötegekben; a 429-et kapott kéréseket egyenként ismétli. */
function getJsonMany_(shop, urls) {
  var out = [];
  for (var i = 0; i < urls.length; i += BATCH) {
    var t = Date.now();
    var part = urls.slice(i, i + BATCH);
    var resps = UrlFetchApp.fetchAll(part.map(function (u) {
      var o = opts_(shop, 'GET'); o.url = u; return o;
    }));
    for (var j = 0; j < resps.length; j++) {
      var code = resps[j].getResponseCode();
      if (code === 200) out.push(JSON.parse(resps[j].getContentText()));
      else if (code === 429) out.push(getJson_(shop, part[j]));
      else throw new Error('GET ' + part[j].replace(SHOPS[shop].base, '') + ' -> HTTP ' + code);
    }
    lastCall_ = Date.now();
    var wait = BATCH_MS - (Date.now() - t);
    if (wait > 0 && i + BATCH < urls.length) Utilities.sleep(wait);
  }
  return out;
}

function listAll_(shop, path) {
  var out = [], page = 0;
  while (true) {
    var items = getJson_(shop, path, { limit: 200, full: 1, page: page }).items || [];
    out = out.concat(items);
    if (items.length < 200) return out;
    page++;
  }
}

function hrefId_(obj) {
  var h = (obj && obj.href) || '';
  return h.substring(h.lastIndexOf('/') + 1);
}

// ───────────────────────── shop-kontextus ─────────────────────────

function loadShop_(shop, skus) {
  var t = Date.now();
  var ctx = { shop: shop, cfg: SHOPS[shop], langId: LANG_ID[SHOPS[shop].lang], products: {}, specials: {} };
  var urls = skus.map(function (s) { return url_(shop, 'products', { sku: s, full: 1, limit: 25 }); });
  var res = getJsonMany_(shop, urls);
  for (var i = 0; i < skus.length; i++) {
    var found = null, items = res[i].items || [];
    for (var j = 0; j < items.length && !found; j++) {
      var p = items[j];
      if (p.sku === undefined && p.href) p = getJson_(shop, p.href);
      if (String(p.sku || '').trim().toUpperCase() === skus[i]) found = p;
    }
    ctx.products[skus[i]] = found;
  }
  var nSp = 0;
  listAll_(shop, 'productSpecials').forEach(function (sp) {
    if (sp.customerGroup && sp.customerGroup.href) return;   // vevőcsoportos akciót nem követünk
    var pid = hrefId_(sp.product);
    (ctx.specials[pid] = ctx.specials[pid] || []).push(sp);
    nSp++;
  });
  ctx.stockStatusId = stockStatusId_(shop);
  ctx.js = detectJs_(shop, false);
  log_('[' + shop + '] ' + skus.length + ' termék lekérve, ' + nSp + ' általános akciós ár, '
    + Math.round((Date.now() - t) / 1000) + ' mp'
    + (ctx.stockStatusId ? '' : '  (nincs egyedi készletstátusz)')
    + (ctx.js === true ? '' : ctx.js === false ? '  !! a kosár-script NINCS a shopban – a szettek letiltva maradnak'
      : '  !! a kosár-script nem ellenőrizhető – a státuszhoz nem nyúlok'));
  return ctx;
}

/** A szett_kosar.js megléte a kezdőoldalon. true / false / null (nem ellenőrizhető). 1 óráig gyorsítótárazva. */
function detectJs_(shop, force) {
  var pr = props_(), now = Date.now();
  var last = pr.getProperty('JS_' + shop);            // "1" | "0"
  var ts = Number(pr.getProperty('JS_TS_' + shop) || 0);
  if (!force && last !== null && now - ts < 3600 * 1000) return last === '1';
  var site = pr.getProperty('SITE_' + shop);
  if (site) {
    try {
      var r = UrlFetchApp.fetch(site.replace(/\/+$/, '') + '/', { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0 szett-sync' } });
      if (r.getResponseCode() === 200) {
        var has = r.getContentText().indexOf('szettKosarVersion') >= 0;
        pr.setProperty('JS_' + shop, has ? '1' : '0');
        pr.setProperty('JS_TS_' + shop, String(now));
        return has;
      }
      log_('[' + shop + '] kezdőoldal HTTP ' + r.getResponseCode());
    } catch (e) {
      log_('[' + shop + '] kezdőoldal ellenőrzés hiba: ' + e);
    }
  }
  // átmeneti hiba vagy hiányzó SITE_: az utolsó ismert érték marad, hogy egy kimaradás ne tiltsa le a szetteket
  return last === null ? null : last === '1';
}

/** Az egyedi készletstátusz azonosítója (naponta egyszer keresi ki). */
function stockStatusId_(shop) {
  var pr = props_(), now = Date.now();
  var cached = pr.getProperty('STOCKSTATUS_' + shop);
  if (cached !== null && now - Number(pr.getProperty('STOCKSTATUS_TS_' + shop) || 0) < 24 * 3600 * 1000) return cached || null;
  var id = '';
  try {
    var sts = getJson_(shop, 'stockStatuses', { limit: 50, full: 1 }).items || [];
    for (var i = 0; i < sts.length && !id; i++) {
      var ds = getJson_(shop, sts[i].stockStatusDescriptions.href, { full: 1 }).items || [];
      for (var j = 0; j < ds.length; j++) {
        if (String(ds[j].name || '').trim() === STOCK_STATUS_NAME) { id = sts[i].id; break; }
      }
    }
  } catch (e) {
    log_('[' + shop + '] készletstátusz lekérés hiba: ' + e);
    return cached || null;
  }
  pr.setProperty('STOCKSTATUS_' + shop, id);
  pr.setProperty('STOCKSTATUS_TS_' + shop, String(now));
  return id || null;
}

function description_(ctx, product) {
  var items = getJson_(ctx.shop, 'productDescriptions', { productId: product.id, full: 1 }).items || [];
  for (var i = 0; i < items.length; i++) {
    var h = (items[i].language && items[i].language.href) || '';
    if (h.slice(-ctx.langId.length) === ctx.langId) return items[i];
  }
  return null;
}

// ───────────────────────── számítás ─────────────────────────

function parseComponents_(text) {
  var out = [];
  String(text || '').split(/[;\n]+/).forEach(function (part) {
    part = part.trim();
    if (!part) return;
    var m = part.match(/^([^*xX ]+)\s*(?:[*xX]\s*(\d+))?$/);
    if (!m) throw new Error('értelmezhetetlen alkotó: ' + part);
    out.push([m[1].trim().toUpperCase(), parseInt(m[2] || '1', 10)]);
  });
  if (!out.length) throw new Error('nincs alkotó megadva');
  return out;
}

function num_(v) { var n = parseFloat(v); return isNaN(n) ? 0 : n; }

function round_(x, d) { var f = Math.pow(10, d); return Math.round((x + Number.EPSILON) * f) / f; }

function today_() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd'); }

function now_() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm'); }

function specialValid_(sp, today) {
  var f = String(sp.dateFrom || '').slice(0, 10), to = String(sp.dateTo || '').slice(0, 10);
  var okFrom = f.indexOf('0000') === 0 || !f || f <= today;
  var okTo = to.indexOf('0000') === 0 || !to || to >= today;
  return okFrom && okTo && (sp.type || 'interval') === 'interval' && Math.trunc(num_(sp.minQuantity)) <= 1;
}

/** [hatásos nettó ár, az alkalmazott akció vagy null]. Több érvényes akció: kisebb priority, majd kisebb ár. */
function effectivePrice_(listPrice, specials, today) {
  var valid = (specials || []).filter(function (sp) { return specialValid_(sp, today); });
  if (!valid.length) return [listPrice, null];
  valid.sort(function (a, b) {
    return (Math.trunc(num_(a.priority)) - Math.trunc(num_(b.priority))) || (num_(a.price) - num_(b.price));
  });
  return [num_(valid[0].price), valid[0]];
}

/** Mit kell tenni a szett saját akcióival: [törlendők, új payload vagy null]. */
function planSetSpecial_(existing, specialSum, dateTo, today) {
  if (specialSum === null) return [existing.slice(), null];
  if (existing.length === 1) {
    var sp = existing[0];
    if (Math.abs(num_(sp.price) - specialSum) < 0.001 && String(sp.dateTo || '').slice(0, 10) === dateTo.slice(0, 10)
      && specialValid_(sp, today)) return [[], null];
  }
  return [existing.slice(), {
    price: specialSum.toFixed(4), dateFrom: today + ' 00:00:00', dateTo: dateTo,
    priority: '0', type: 'interval', minQuantity: '0', maxQuantity: '0'
  }];
}

function blockData_(comps) {
  return comps.map(function (c) { return c.innerId + ':' + c.qty; }).join(',');
}

function hiddenBlock_(comps) {
  return '<div class="szett-alkotok" data-szett="' + blockData_(comps) + '" style="display:none"></div>';
}

var BLOCK_RE_ = /<div\s[^>]*class=.szett-alkotok.[^>]*>[\s\S]*?<\/div>\s*/gi;

/** Pontosan EGY rejtett alkotó-blokk a leírás elején, az aktuális adatokkal. [html, változott-e] */
function ensureHiddenBlock_(html, comps) {
  html = html || '';
  var found = html.match(BLOCK_RE_) || [];
  if (found.length === 1) {
    var m = found[0].match(/data-szett=.([0-9:,]*)/);
    if (m && m[1] === blockData_(comps)) return [html, false];
  }
  return [hiddenBlock_(comps) + html.replace(BLOCK_RE_, ''), true];
}

function unescapeHtml_(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCodePoint(Number(n)); })
    .replace(/&#x([0-9a-f]+);/gi, function (_, n) { return String.fromCodePoint(parseInt(n, 16)); })
    .replace(/&amp;/g, '&');
}

function unesc_(desc) {
  desc = desc || '';
  return desc.slice(0, 4) === '&lt;' ? unescapeHtml_(desc) : desc;
}

// ───────────────────────── egy szett egy shopban ─────────────────────────

/** st: a (szett, shop) állapot-sor (helyben módosítva). Visszaad: figyelmeztetés-lista. */
function processInShop_(ctx, row, compsSpec, st) {
  var shop = ctx.shop, setSku = row[S_SKU], today = today_(), warnings = [];
  var active = ['igen', 'yes', '1', 'aktív', 'aktiv'].indexOf(row[S_ACTIVE].toLowerCase()) >= 0;

  var comps = compsSpec.map(function (cs) {
    var p = ctx.products[cs[0]];
    if (!p) throw new Error(cs[0] + ' nincs a(z) ' + shop + ' shopban');
    return { sku: cs[0], qty: cs[1], id: p.id, innerId: p.innerId, price: num_(p.price), stock: num_(p.stock1),
      status: p.status, orderable: p.orderable, weight: num_(p.weight) };
  });
  comps.forEach(function (c) {
    if (c.status !== '1') warnings.push(c.sku + ' letiltva a shopban – a szett nem vásárolható');
    else if (c.orderable !== '1') warnings.push(c.sku + ' nem rendelhető (orderable=' + c.orderable + ')');
  });

  var price = round_(comps.reduce(function (s, c) { return s + c.price * c.qty; }, 0), 4);
  var stock = Math.min.apply(null, comps.map(function (c) { return Math.floor(c.stock / c.qty); }));
  var weight = round_(comps.reduce(function (s, c) { return s + c.weight * c.qty; }, 0), 2);

  comps.forEach(function (c) {
    var ep = effectivePrice_(c.price, ctx.specials[c.id], today);
    c.eff = ep[0]; c.special = ep[1];
  });
  var specialSum = null, dateTo = '0000-00-00 00:00:00';
  if (comps.some(function (c) { return c.special; })) {
    specialSum = round_(comps.reduce(function (s, c) { return s + c.eff * c.qty; }, 0), 4);
    var ends = comps.filter(function (c) { return c.special; })
      .map(function (c) { return String(c.special.dateTo || ''); })
      .filter(function (e) { return e && e.indexOf('0000') !== 0; }).sort();
    if (ends.length) dateTo = ends[0].slice(0, 10) + ' 23:59:59';
    if (specialSum >= price - 0.001) specialSum = null;   // nincs valódi kedvezmény
  }
  st[ST_PRICE] = price.toFixed(2) + (specialSum !== null
    ? ' | akció ' + specialSum.toFixed(2) + ' (' + (dateTo.indexOf('0000') === 0 ? 'nyílt' : dateTo.slice(0, 10) + '-ig') + ')' : '');
  st[ST_STOCK] = String(stock);
  st[ST_CSTOCK] = comps.map(function (c) { return c.sku + '=' + c.stock.toFixed(0); }).join('; ');
  log_('  [' + shop + '] ár ' + price.toFixed(2) + (specialSum !== null ? ' (akció ' + specialSum.toFixed(2) + ')' : '')
    + ' | készlet ' + stock + ' | ' + comps.map(function (c) { return c.sku + 'x' + c.qty; }).join(', '));

  var product = ctx.products[setSku];
  if (!product) {
    st[ST_STATUS] = 'nincs létrehozva';
    warnings.push('a szett még nincs létrehozva ebben a shopban – futtasd: python szett_sync.py --live');
    return warnings;
  }
  st[ST_INNER] = String(product.innerId || '');

  // ár / készlet / súly / készletstátusz
  var put = {}, changed = false;
  if (Math.abs(num_(product.price) - price) > 0.001) { put.price = price.toFixed(4); changed = true; }
  if (Math.trunc(num_(product.stock1)) !== stock) { put.stock1 = String(stock); changed = true; }
  if (Math.abs(num_(product.weight) - weight) > 0.005) { put.weight = weight.toFixed(2); changed = true; }
  if (product.subtractStock !== '0') { put.subtractStock = '0'; changed = true; }
  if (ctx.stockStatusId && hrefId_(product.noStockStatus) !== ctx.stockStatusId) { put.noStockStatus = { id: ctx.stockStatusId }; changed = true; }
  if (changed) {
    log_('  [' + shop + '] frissítés: ' + JSON.stringify(put));
    var r = api_(shop, 'PUT', 'products/' + product.id, put);
    if (r !== null && !ok_(r)) throw new Error('products PUT ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 200));
  }

  // a szett saját akciós ára
  var plan = planSetSpecial_(ctx.specials[product.id] || [], specialSum, dateTo, today);
  plan[0].forEach(function (sp) {
    log_('  [' + shop + '] szett akció törlése (' + num_(sp.price).toFixed(2) + ')');
    api_(shop, 'DELETE', sp.href);
  });
  if (plan[1]) {
    log_('  [' + shop + '] szett akció felvitele: ' + plan[1].price + ' -> ' + plan[1].dateTo);
    var payload = JSON.parse(JSON.stringify(plan[1]));
    payload.product = { id: product.id };
    var rs = api_(shop, 'POST', 'productSpecials', payload);
    if (rs !== null && !ok_(rs)) warnings.push('akciós ár felvitele sikertelen (' + rs.getResponseCode() + ')');
  }

  // leírás állapota + rejtett alkotó-blokk
  var descDone = st[ST_DESC].toLowerCase().indexOf('igen') === 0;
  var forceDesc = ['újra', 'ujra', 'uj', 'új'].indexOf(st[ST_DESC].trim().toLowerCase()) >= 0;
  var bd = blockData_(comps), d = null, dLoaded = false;
  if (!descDone && !forceDesc) {
    d = description_(ctx, product); dLoaded = true;
    var text = unesc_(d && d.description);
    var mb = text.match(/data-szett="([^"]*)"/);
    if (d && mb && mb[1] === bd && text.replace(/<[^>]+>/g, '').trim().length > 400) {
      st[ST_DESC] = 'igen (meglévő)';
      if (!st[ST_NAME]) st[ST_NAME] = d.name || '';
      descDone = true;
      log_('  [' + shop + '] kész leírás van a shopban – állapot helyreállítva');
    }
  }
  if (st[ST_BLOCK] !== bd) {
    if (!dLoaded) d = description_(ctx, product);
    if (d) {
      var eb = ensureHiddenBlock_(unesc_(d.description), comps);
      if (eb[1]) {
        log_('  [' + shop + '] rejtett alkotó-blokk frissítése');
        api_(shop, 'PUT', d.href, { description: eb[0] });
      }
      if (LIVE_ || !eb[1]) st[ST_BLOCK] = bd;
      if (!st[ST_NAME]) st[ST_NAME] = d.name || '';
    }
  }

  // státusz
  var compsOk = comps.every(function (c) { return c.status === '1' && c.orderable === '1'; });
  if (active && !descDone) warnings.push('Aktív=igen, de a leírás nincs kész – letiltva marad');
  if (active && descDone && ctx.js === false) warnings.push('a kosár-script (szett_kosar.js) nincs beillesztve ebben a shopban – letiltva marad');
  if (ctx.js === null) {
    warnings.push('a kosár-script nem ellenőrizhető (SITE_' + shop + ' hiányzik vagy a webshop nem válaszol) – a státusz változatlan');
  } else {
    var want = (active && descDone && compsOk && ctx.js) ? '1' : '0';
    if (product.status !== want) {
      log_('  [' + shop + '] státusz -> ' + want);
      var rp = api_(shop, 'PUT', 'products/' + product.id, { status: want });
      if (rp !== null && ok_(rp)) product.status = want;
    }
  }
  if (stock === 0) warnings.push('készlet 0 (egy alkotó elfogyott)');
  st[ST_STATUS] = product.status === '1' ? 'aktív' : (descDone ? 'kész (letiltva)' : 'létrehozva (leírás nélkül)');
  return warnings;
}

// ───────────────────────── rendelés-őrszem ─────────────────────────

/** SZETT- cikkszám rendelésben? Vízjel a szkripttulajdonságokban (ORDER_LAST_<shop>). */
function checkOrders_(shop) {
  var pr = props_();
  var lastSeen = Number(pr.getProperty('ORDER_LAST_' + shop) || 0);
  var hint = Number(pr.getProperty('ORDER_PAGE_' + shop) || 0);
  var cache = {};
  cache[hint] = getJson_(shop, 'orders', { limit: 200, page: hint, full: 1 });
  var pc = Number(cache[hint].pageCount || 0);
  if (!pc) pc = Number(getJson_(shop, 'orders', { limit: 200 }).pageCount || 1);
  var page = Math.max(0, pc - 1), hits = [], newest = lastSeen;
  pr.setProperty('ORDER_PAGE_' + shop, String(page));
  while (page >= 0) {
    var items = (cache[page] || getJson_(shop, 'orders', { limit: 200, page: page, full: 1 })).items || [];
    var stop = false;
    for (var i = 0; i < items.length; i++) {
      var o = items[i], oid = parseInt(o.innerId, 10);
      newest = Math.max(newest, oid);
      if (oid <= lastSeen) { stop = true; continue; }
      if (lastSeen === 0) continue;
      var ops = getJson_(shop, o.orderProducts.href, { full: 1 }).items || [];
      ops.forEach(function (op) {
        if (String(op.sku || '').toUpperCase().indexOf(SET_PREFIX) === 0) hits.push([now_(), shop, oid, op.sku, op.name || '']);
      });
    }
    if (stop || lastSeen === 0 || !items.length) break;
    page--;
  }
  pr.setProperty('ORDER_LAST_' + shop, String(newest));
  if (hits.length) log_('!!! [' + shop + '] SZETT SKU RENDELÉSBEN (' + hits.length + ' db) – KÉZI BEAVATKOZÁS KELL');
  else log_('[' + shop + '] rendelés-őrszem: rendben (utolsó rendelés ' + newest + ')');
  return hits;
}

function reportHits_(ss, hits) {
  var sh = ss.getSheetByName(WS_ALERT);
  if (!sh) {
    sh = ss.insertSheet(WS_ALERT);
    sh.getRange(1, 1, 1, 5).setValues([['Időpont', 'Shop', 'Rendelés', 'Cikkszám', 'Terméknév']]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  sh.getRange(sh.getLastRow() + 1, 1, hits.length, 5).setNumberFormat('@').setValues(hits.map(function (h) { return h.map(String); }));
  try {
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'Szett cikkszám került rendelésbe – kézi beavatkozás kell',
      hits.map(function (h) { return h[1] + ' | rendelés ' + h[2] + ' | ' + h[3] + ' | ' + h[4]; }).join('\n')
      + '\n\nRészletek a Sheet "' + WS_ALERT + '" munkalapján.');
  } catch (e) {
    log_('riasztó e-mail hiba: ' + e);
  }
}

// ───────────────────────── Sheet ─────────────────────────

function headerOk_(sh, header) {
  var got = sh.getRange(1, 1, 1, header.length).getDisplayValues()[0];
  return header.every(function (h, i) { return String(got[i]).trim() === h; });
}

function pad_(r, n) {
  r = r.slice(0, n);
  while (r.length < n) r.push('');
  return r;
}

function listedShops_(row) {
  return row[S_SHOPS].split(/[,; ]+/).map(function (s) { return s.trim().toLowerCase(); }).filter(String);
}

// ───────────────────────── fő folyamat ─────────────────────────

function run_(live) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) { log_('Másik szinkron fut még – ez a futás kimarad.'); return; }
  try {
    runLocked_(live);
  } finally {
    lock.releaseLock();
  }
}

function runLocked_(live) {
  LIVE_ = live; T0_ = Date.now();
  log_('Mód: ' + (LIVE_ ? 'ÉLES' : 'PRÓBA (a shopba és a Sheetbe semmi nem íródik)') + '  |  ' + now_());
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var ws = ss.getSheetByName(WS_SETS), wst = ss.getSheetByName(WS_STATE);
  if (!ws || !wst) throw new Error('hiányzik a "' + WS_SETS + '" vagy a "' + WS_STATE + '" munkalap');
  if (!headerOk_(ws, SETS_HEADER) || !headerOk_(wst, STATE_HEADER)) throw new Error('a munkalapok fejléce nem a várt – a szinkron nem fut le');

  var rows = ws.getDataRange().getDisplayValues();
  var state = {};
  wst.getDataRange().getDisplayValues().slice(1).forEach(function (r) {
    r = pad_(r, STATE_HEADER.length);
    if (r[ST_SKU].trim()) state[r[ST_SKU].trim().toUpperCase() + '|' + r[ST_SHOP].trim().toLowerCase()] = r;
  });

  var sets = [];
  for (var i = 1; i < rows.length; i++) {
    var r = pad_(rows[i], SETS_HEADER.length).map(function (x) { return String(x).trim(); });
    if (!r[S_SKU]) continue;
    r[S_SKU] = r[S_SKU].toUpperCase();
    var item = { idx: i + 1, row: r, comps: null, error: null };
    try {
      if (r[S_SKU].indexOf(SET_PREFIX) !== 0) throw new Error('a cikkszám ' + SET_PREFIX + ' előtaggal kezdődjön');
      item.comps = parseComponents_(r[S_COMPS]);
    } catch (e) { item.error = e.message; }
    sets.push(item);
  }
  if (!sets.length) { log_('Nincs feldolgozandó szett.'); return; }

  // shoponként a szükséges cikkszámok (alkotók + a szett maga)
  var need = {};
  sets.forEach(function (s) {
    if (!s.comps) return;
    var ls = listedShops_(s.row);
    (ls.length ? ls : SHOP_ORDER).forEach(function (shop) {
      if (!SHOPS[shop]) return;
      need[shop] = need[shop] || {};
      need[shop][s.row[S_SKU]] = true;
      s.comps.forEach(function (c) { need[shop][c[0]] = true; });
    });
  });
  var ctxs = {}, shopErrors = {};
  SHOP_ORDER.forEach(function (shop) {
    if (!need[shop]) return;
    if (!auth_(shop)) { shopErrors[shop] = 'nincs API jelszó beállítva (SR_PASS_' + shop + ')'; return; }
    try {
      ctxs[shop] = loadShop_(shop, Object.keys(need[shop]));
    } catch (e) {
      shopErrors[shop] = 'a shop adatai nem tölthetők be: ' + String(e.message || e).slice(0, 120);
      log_('[' + shop + '] HIBA: ' + e);
    }
  });

  var mainUpdates = [], hadError = false, skipped = 0;
  sets.forEach(function (s) {
    var r = s.row, setSku = r[S_SKU], statuses = [], warns = [];
    if (Date.now() - T0_ > TIME_BUDGET_MS) { skipped++; return; }
    log_('\n' + setSku + '  |  ' + r[S_NAME] + '  |  sor ' + s.idx);
    try {
      if (s.error) throw new Error(s.error);
      var ls = listedShops_(r);
      var unknown = ls.filter(function (x) { return !SHOPS[x]; });
      if (unknown.length) warns.push('ismeretlen shop a Shopok oszlopban: ' + unknown.join(', '));
      var targets = SHOP_ORDER.filter(function (shop) {
        if (ls.length && ls.indexOf(shop) < 0) return false;
        if (!ctxs[shop]) {
          if (ls.length && shopErrors[shop]) warns.push(shop + ': ' + shopErrors[shop]);
          return false;
        }
        return ls.length ? true : s.comps.every(function (c) { return ctxs[shop].products[c[0]]; });
      });
      if (!targets.length) throw new Error(warns.length ? warns.join(' | ') : 'egyik (kért) shopban sincs meg minden alkotó');
      targets.forEach(function (shop) {
        var key = setSku + '|' + shop;
        var st = state[key] = state[key] || pad_([setSku, shop], STATE_HEADER.length);
        var w;
        try {
          w = processInShop_(ctxs[shop], r, s.comps, st);
        } catch (e) {
          hadError = true;
          w = ['HIBA: ' + String(e.message || e).slice(0, 160)];
          st[ST_STATUS] = 'HIBA';
          log_('  [' + shop + '] HIBA: ' + e);
        }
        st[ST_SYNC] = now_(); st[ST_WARN] = w.join(' | ');
        statuses.push(shop + ': ' + st[ST_STATUS]);
        w.forEach(function (x) { warns.push(shop + ': ' + x); });
      });
    } catch (e) {
      hadError = true;
      statuses = ['HIBA']; warns = [String(e.message || e).slice(0, 200)];
      log_('  HIBA: ' + e);
    }
    if (warns.length) log_('  FIGYELMEZTETÉS: ' + warns.join(' | '));
    var all = SHOP_ORDER.filter(function (shop) { return state[setSku + '|' + shop] && state[setSku + '|' + shop][ST_STATUS]; })
      .map(function (shop) { return shop + ': ' + state[setSku + '|' + shop][ST_STATUS]; });
    mainUpdates.push({ idx: s.idx, values: [(all.length ? all : statuses).join('; '), now_(), warns.join(' | ').slice(0, 1500)] });
  });
  if (skipped) log_('\nIDŐKORLÁT: ' + skipped + ' szett kimaradt ebből a futásból.');

  if (LIVE_) {
    mainUpdates.forEach(function (u) {
      ws.getRange(u.idx, S_STATUS + 1, 1, 3).setNumberFormat('@').setValues([u.values]);
    });
    var keys = Object.keys(state).sort();
    var last = Math.max(wst.getLastRow(), keys.length + 1);
    if (last > 1) wst.getRange(2, 1, last - 1, STATE_HEADER.length).clearContent();
    if (keys.length) {
      wst.getRange(2, 1, keys.length, STATE_HEADER.length).setNumberFormat('@')
        .setValues(keys.map(function (k) { return state[k].map(String); }));
    }
    log_('\nSheet frissítve (szettek + szett_allapot).');
  } else {
    log_('\n[PRÓBA] A Sheet nem lett frissítve.');
  }

  // rendelés-őrszem (csak éles módban: a vízjelet lépteti)
  if (LIVE_) {
    var hits = [];
    SHOP_ORDER.forEach(function (shop) {
      if (!ctxs[shop] || Date.now() - T0_ > TIME_BUDGET_MS) return;
      try { hits = hits.concat(checkOrders_(shop)); }
      catch (e) { log_('[' + shop + '] rendelés-őrszem hiba: ' + e); }
    });
    if (hits.length) reportHits_(ss, hits);
  }
  log_('\nKész ' + Math.round((Date.now() - T0_) / 1000) + ' mp alatt.' + (hadError ? '  (volt hiba)' : ''));
}
