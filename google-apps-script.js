// ═══════════════════════════════════════════════════════════
//  LEHLYCH WINERY — Бекенд (Google Apps Script)
//  Нова Пошта (проксі) · Замовлення → Google Таблиця (первинно)
//  + Notion (CRM) · LiqPay · Листи
//
//  Конфіг — у Script Properties (Project Settings → Script properties).
//  НІЯКИХ ключів у коді!
//    ORDERS_SHEET_ID   — ID Google Таблиці (журнал замовлень)
//    NOTION_TOKEN      — токен інтеграції Notion (ntn_...)
//    NOTION_ORDERS_DB  — ID бази «Замовлення» в Notion
//    LIQPAY_PUBLIC     — публічний ключ LiqPay
//    LIQPAY_PRIVATE    — приватний ключ LiqPay
//    NP_KEY            — API-ключ Нової Пошти
//    SITE_URL          — https://lehlych.com
//    WINERY_EMAIL      — lehlychwinery@gmail.com
//    SANDBOX           — "1" для тесту LiqPay, інакше порожньо
// ═══════════════════════════════════════════════════════════

function P(key) { return PropertiesService.getScriptProperties().getProperty(key) || ''; }
function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ─────────────────────────────────────────────────────────
//  GET — проксі Нової Пошти (автопідказки міст/відділень)
// ─────────────────────────────────────────────────────────
function doGet(e) {
  try {
    const action = e.parameter.action || '';
    if (action === 'npCities')     return jsonOut({ items: npCities(e.parameter.q) });
    if (action === 'npWarehouses') return jsonOut({ items: npWarehouses(e.parameter.cityRef, e.parameter.q) });
    return jsonOut({ status: 'error', message: 'unknown action' });
  } catch (err) {
    return jsonOut({ status: 'error', message: String(err) });
  }
}

function npCall(model, method, props) {
  const res = UrlFetchApp.fetch('https://api.novaposhta.ua/v2.0/json/', {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ apiKey: P('NP_KEY'), modelName: model, calledMethod: method, methodProperties: props }),
    muteHttpExceptions: true,
  });
  return JSON.parse(res.getContentText()).data || [];
}
function npCities(q) {
  if (!q || q.length < 2) return [];
  return npCall('Address', 'getCities', { FindByString: q, Limit: '15' })
    .map(c => ({ ref: c.Ref, name: c.Description, area: c.AreaDescription || '' }));
}
function npWarehouses(cityRef, q) {
  if (!cityRef) return [];
  return npCall('Address', 'getWarehouses', { CityRef: cityRef, FindByString: q || '', Limit: '30' })
    .map(w => ({ ref: w.Ref, name: w.Description }));
}

// ─────────────────────────────────────────────────────────
//  POST — створення замовлення АБО колбек LiqPay
// ─────────────────────────────────────────────────────────
function doPost(e) {
  try {
    if (e.parameter && e.parameter.data && e.parameter.signature) {
      return liqpayCallback(e.parameter.data, e.parameter.signature); // колбек LiqPay (form-data)
    }
    const order = JSON.parse(e.postData.contents);
    if (order.action === 'createOrder') return createOrder(order);
    return jsonOut({ status: 'error', message: 'unknown action' });
  } catch (err) {
    return jsonOut({ status: 'error', message: String(err) });
  }
}

// ── Створення замовлення ──
function createOrder(o) {
  const orderNum = 'LW' + Utilities.formatDate(new Date(), 'Europe/Kiev', 'yyMMdd-HHmmss');
  const itemsStr = o.items.map(i => i.name + ' ×' + i.qty).join(', ');

  // 1) ПЕРВИННО — Google Таблиця
  sheetAppend(orderNum, o, itemsStr);

  // 2) Notion (best-effort: якщо впаде — замовлення вже в Таблиці)
  try { notionCreatePage(orderNum, o, itemsStr); } catch (err) { /* ігноруємо */ }

  // 3) LiqPay — дані + підпис
  const params = {
    public_key: P('LIQPAY_PUBLIC'),
    version: 3, action: 'pay',
    amount: o.total, currency: 'UAH',
    description: 'Lehlych Winery — замовлення №' + orderNum,
    order_id: orderNum, language: 'uk',
    result_url: P('SITE_URL') + '/thank-you/?order=' + orderNum,
    server_url: ScriptApp.getService().getUrl(),
  };
  if (P('SANDBOX') === '1') params.sandbox = '1';

  // Фіскалізація ПРРО — дані товарів для чека
  params.rro_info = {
    items: o.items.map(function (it) {
      return {
        amount: it.qty,
        price: it.price,
        cost: it.qty * it.price,
        id: it.liqpayId,
      };
    }),
    delivery_emails: [o.email, P('WINERY_EMAIL')].filter(Boolean),
  };

  const data = Utilities.base64Encode(JSON.stringify(params), Utilities.Charset.UTF_8);
  return jsonOut({ status: 'ok', order: orderNum, data: data, signature: liqpaySign(data) });
}

function liqpaySign(data) {
  const priv = P('LIQPAY_PRIVATE');
  return Utilities.base64Encode(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_1, priv + data + priv, Utilities.Charset.UTF_8)
  );
}

// ── Колбек LiqPay (підтвердження оплати) ──
function liqpayCallback(data, signature) {
  if (liqpaySign(data) !== signature) return jsonOut({ status: 'error', message: 'bad signature' });

  const payment = JSON.parse(Utilities.newBlob(Utilities.base64Decode(data)).getDataAsString());
  const orderNum = payment.order_id;
  const paid = (payment.status === 'success' || payment.status === 'sandbox');
  const failed = (payment.status === 'failure' || payment.status === 'error');

  if (paid) {
    const found = sheetFind(orderNum);
    // ідемпотентність: LiqPay може слати колбек кілька разів — не дублюємо
    const already = found && String(found.row[11]) === 'Оплачено';
    if (found && !already) {
      sheetSetPaid(found.index);
      // Листи — найменш важлива частина. Якщо впадуть, облік продажу й Notion
      // нижче все одно мають відпрацювати.
      try { sendEmails(found.row, orderNum); } catch (err) { /* ігноруємо */ }
      // аналітика продажів: дата ОПЛАТИ, а не створення замовлення. Якщо людина
      // оформила вчора, а заплатила сьогодні, продаж має лягти в сьогоднішній
      // день — інакше він потрапляє в день, звіт за який уже пішов, і не
      // показується в жодній денній розбивці.
      try { recordSale(new Date(), parseItems(found.row[8])); } catch (err) { /* ігноруємо */ }
      // лічильник «Залишилось пляшок» на сайті
      try {
        if (notionDecStock(parseItems(found.row[8]))) rebuildSite();
      } catch (err) { /* ігноруємо */ }
    }
    if (!already) {
      // Notion (best-effort)
      try {
        const page = notionFindOrder(orderNum);
        if (page) notionUpdate(page.id, {
          'Оплата': { select: { name: 'Оплачено' } },
          'Статус': { select: { name: 'Оплачено' } },
        });
      } catch (err) { /* ігноруємо */ }
    }
  } else if (failed) {
    // Оплата не пройшла → статус «Не пройшла» + лист (лише поки замовлення в «Очікує»)
    const found = sheetFind(orderNum);
    if (found && String(found.row[11]) === 'Очікує') {
      setPayStatus(found.index, 'Не пройшла');
      // не турбуємо тих, хто вже оплатив іншим замовленням (той самий клієнт, у межах години)
      if (!paidSamePersonWithinHour(found.row)) {
        try { sendFailedEmail(found.row, orderNum); } catch (err) { /* ігноруємо */ }
      }
      try {
        const page = notionFindOrder(orderNum);
        if (page) notionUpdate(page.id, { 'Оплата': { select: { name: 'Не пройшла' } } });
      } catch (err) { /* ігноруємо */ }
    }
  }
  return jsonOut({ status: 'ok' });
}

// ─────────────────────────────────────────────────────────
//  Google Таблиця (первинний журнал)
//  Колонки A..M:
//  № | Дата | Прізвище | Ім'я | Телефон | Email | Місто |
//  Відділення | Товари | Сума | Статус | Оплата | Коментар
// ─────────────────────────────────────────────────────────
function sheet() {
  return SpreadsheetApp.openById(P('ORDERS_SHEET_ID')).getSheets()[0];
}
function sheetAppend(orderNum, o, itemsStr) {
  sheet().appendRow([
    orderNum, new Date(), o.lastName || '', o.firstName || '', o.phone || '',
    o.email || '', o.cityName || '', o.warehouseName || '', itemsStr, o.total,
    'Нове', 'Очікує', o.comment || '',
  ]);
}
function sheetFind(orderNum) {
  const data = sheet().getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]) === orderNum) return { index: i + 1, row: data[i] };
  }
  return null;
}
function sheetSetPaid(rowIndex) {
  const sh = sheet();
  sh.getRange(rowIndex, 11).setValue('Оплачено'); // Статус
  sh.getRange(rowIndex, 12).setValue('Оплачено'); // Оплата
}
function setPayStatus(rowIndex, value) {
  sheet().getRange(rowIndex, 12).setValue(value); // Оплата (L)
}

// ─────────────────────────────────────────────────────────
//  Notion (CRM)
// ─────────────────────────────────────────────────────────
function notionFetch(path, method, payload) {
  const res = UrlFetchApp.fetch('https://api.notion.com/v1' + path, {
    method: method, contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + P('NOTION_TOKEN'), 'Notion-Version': '2022-06-28' },
    payload: payload ? JSON.stringify(payload) : null, muteHttpExceptions: true,
  });
  return JSON.parse(res.getContentText());
}
function rt(s) { return { rich_text: [{ text: { content: String(s || '') } }] }; }

function notionCreatePage(orderNum, o, itemsStr) {
  notionFetch('/pages', 'post', {
    parent: { database_id: P('NOTION_ORDERS_DB') },
    properties: {
      '№ замовлення': { title: [{ text: { content: orderNum } }] },
      'Дата': { date: { start: new Date().toISOString() } },
      'Прізвище': rt(o.lastName),
      'Ім\'я': rt(o.firstName),
      'Телефон': { phone_number: String(o.phone || '') },
      'Email': { email: o.email || null },
      'Місто': rt(o.cityName),
      'Відділення': rt(o.warehouseName),
      'Товари': rt(itemsStr),
      'Сума': { number: o.total },
      'Статус': { select: { name: 'Нове' } },
      'Оплата': { select: { name: 'Очікує' } },
      'Коментар': rt(o.comment),
    },
  });
}
function notionFindOrder(orderNum) {
  const res = notionFetch('/databases/' + P('NOTION_ORDERS_DB') + '/query', 'post', {
    filter: { property: '№ замовлення', title: { equals: orderNum } },
  });
  return (res.results && res.results[0]) || null;
}
function notionUpdate(pageId, properties) {
  notionFetch('/pages/' + pageId, 'patch', { properties: properties });
}

// База «Асортимент» — та сама, з якої збирається сайт. ID не секретний:
// він лежить відкритим у scripts/sync-notion.py.
var NOTION_ASSORTMENT_DB = '379dec54c7e68022a9eee2b687a05d99';

// Зменшує «Залишилось пляшок» після оплати. Чіпає лише ті вина, де поле
// заповнене — для решти лічильника немає і рахувати нічого. Коли залишок
// доходить до нуля, вино само стає «Немає в наявності»: інакше його
// купуватимуть далі, поки хтось не гляне в таблицю.
// Після зміни викликаємо rebuildSite() — сайт перезбирається за хвилину.
function notionDecStock(items) {
  let changed = false;
  (items || []).forEach(function (it) {
    try {
      const res = notionFetch('/databases/' + NOTION_ASSORTMENT_DB + '/query', 'post', {
        filter: { property: 'Name', title: { equals: it.name } },
      });
      const page = res.results && res.results[0];
      if (!page) return;
      const prop = page.properties['Залишилось пляшок'];
      const was = (prop && typeof prop.number === 'number') ? prop.number : null;
      if (was === null) return;
      const now = Math.max(0, was - it.qty);
      const props = { 'Залишилось пляшок': { number: now } };
      if (now === 0) props['Статус на сайті'] = { select: { name: 'Немає в наявності' } };
      notionUpdate(page.id, props);
      changed = true;
    } catch (err) { /* одна позиція не вдалась — решта має відпрацювати */ }
  });
  return changed;
}

// Просить GitHub перезібрати сайт зараз, не чекаючи щогодинної синхронізації.
// Статичні сторінки тримають цифру залишку всередині HTML, тож поки сайт не
// перезібрано, відвідувач бачить стару. Смикаємо лише коли залишок реально
// змінився: у більшості вин лічильника немає і перезбирати нічого.
function rebuildSite() {
  const token = P('GITHUB_TOKEN');
  if (!token) return;
  UrlFetchApp.fetch('https://api.github.com/repos/leonidbilchenko/lehlych-landing/dispatches', {
    method: 'post', contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
    payload: JSON.stringify({ event_type: 'sale' }),
    muteHttpExceptions: true,
  });
}

// Перевірка руками: запускає перезбірку сайту просто зараз.
// Через хвилину в GitHub → Actions має з'явитись новий запуск.
function testRebuild() {
  if (!P('GITHUB_TOKEN')) { Logger.log('❌ GITHUB_TOKEN не заданий у властивостях скрипта.'); return; }
  const res = UrlFetchApp.fetch('https://api.github.com/repos/leonidbilchenko/lehlych-landing/dispatches', {
    method: 'post', contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + P('GITHUB_TOKEN'), Accept: 'application/vnd.github+json' },
    payload: JSON.stringify({ event_type: 'sale' }),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  Logger.log(code === 204
    ? '✅ Перезбірку запущено. Подивись GitHub → Actions.'
    : '❌ GitHub відповів ' + code + ': ' + res.getContentText());
}

// Перевірка руками: читає залишок, нічого не змінює. Якщо тут помилка
// доступу — інтеграцію Notion не пустили в базу «Асортимент».
function testStockRead() {
  const res = notionFetch('/databases/' + NOTION_ASSORTMENT_DB + '/query', 'post', {
    filter: { property: 'Name', title: { equals: 'Chardonnay' } },
  });
  if (res.object === 'error') { Logger.log('❌ ' + res.message); return; }
  const page = res.results && res.results[0];
  if (!page) { Logger.log('❌ Chardonnay у базі не знайдено.'); return; }
  const prop = page.properties['Залишилось пляшок'];
  Logger.log('✅ Залишилось пляшок: ' + (prop && prop.number));
}

// ─────────────────────────────────────────────────────────
//  Листи (дані беремо з рядка Таблиці)
//  row: [0]№ [2]Прізвище [3]Ім'я [4]Телефон [5]Email
//       [6]Місто [7]Відділення [8]Товари [9]Сума [12]Коментар
// ─────────────────────────────────────────────────────────
function sendEmails(row, orderNum) {
  const winery = P('WINERY_EMAIL');
  const firstName = row[3], lastName = row[2], phone = row[4], email = row[5];
  const city = row[6], wh = row[7], items = row[8], total = row[9], comment = row[12];

  if (email) {
    const plain =
      'Вітаємо, ' + firstName + '!\n\n' +
      'Дякуємо за ваше замовлення — оплату успішно отримано.\n\n' +
      'Замовлення №' + orderNum + '\n' + items + '\nРазом: ' + total + ' грн\n\n' +
      'Доставка: ' + city + ', ' + wh + ' (Нова Пошта).\n\n' +
      'Ми відправляємо замовлення з понеділка по пʼятницю. ' +
      'Щойно передамо посилку — ви отримаєте сповіщення про відправку в застосунку Нової Пошти.\n\n' +
      'Якщо виникнуть питання — просто відповідайте на цей лист.\n\n' +
      'З теплом,\nКоманда Lehlych Winery 🍷';

    const html =
      '<div style="margin:0;padding:0;background:#f4f1ec;">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f1ec;padding:32px 16px;">' +
      '<tr><td align="center">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:14px;overflow:hidden;font-family:Georgia,\'Times New Roman\',serif;color:#2b2b2b;">' +

      // Шапка
      '<tr><td style="background:#1f0f0c;padding:16px 24px;text-align:center;">' +
      '<img src="https://lehlych.com/logo/Logo%20Lehlych%20White@4x.png" alt="Lehlych Winery" width="380" style="display:inline-block;width:100%;max-width:380px;height:auto;border:0;">' +
      '</td></tr>' +

      // Тіло
      '<tr><td style="padding:36px 32px 12px;">' +
      '<h1 style="margin:0 0 8px;font-size:24px;font-weight:400;color:#2b2b2b;">Дякуємо за замовлення!</h1>' +
      '<p style="margin:0 0 20px;font-size:16px;line-height:1.6;color:#555;">Вітаємо, ' + firstName + '! Оплату успішно отримано — ваше вино вже чекає на відправку.</p>' +

      // Деталі замовлення
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#faf8f4;border-radius:10px;padding:0;margin:0 0 24px;">' +
      '<tr><td style="padding:20px 22px;">' +
      '<p style="margin:0 0 10px;font-size:13px;letter-spacing:1px;color:#9a8f7a;text-transform:uppercase;">Замовлення №' + orderNum + '</p>' +
      '<p style="margin:0 0 14px;font-size:16px;line-height:1.6;color:#2b2b2b;">' + items + '</p>' +
      '<p style="margin:0;font-size:18px;color:#2b2b2b;"><strong>Разом: ' + total + ' грн</strong></p>' +
      '</td></tr></table>' +

      // Доставка
      '<p style="margin:0 0 6px;font-size:13px;letter-spacing:1px;color:#9a8f7a;text-transform:uppercase;">Доставка</p>' +
      '<p style="margin:0 0 24px;font-size:16px;line-height:1.6;color:#2b2b2b;">' + city + ', ' + wh + '<br><span style="color:#888;">Нова Пошта</span></p>' +

      // Інфо про відправку
      '<div style="border-left:3px solid #9a8f7a;padding:4px 0 4px 16px;margin:0 0 28px;">' +
      '<p style="margin:0;font-size:15px;line-height:1.65;color:#555;">Ми відправляємо замовлення <strong>з понеділка по пʼятницю</strong>. Щойно передамо посилку — ви отримаєте <strong>сповіщення про відправку в застосунку Нової Пошти</strong>.</p>' +
      '</div>' +

      '<p style="margin:0 0 4px;font-size:15px;line-height:1.6;color:#555;">Якщо виникнуть питання — просто відповідайте на цей лист.</p>' +
      '</td></tr>' +

      // Підпис
      '<tr><td style="padding:8px 32px 36px;">' +
      '<p style="margin:0;font-size:16px;color:#2b2b2b;">З теплом,<br>Команда Lehlych Winery 🍷</p>' +
      '</td></tr>' +

      // Футер
      '<tr><td style="background:#1f0f0c;padding:20px 32px;text-align:center;">' +
      '<p style="margin:0 0 6px;font-size:12px;color:#9a8f7a;">lehlych.com · lehlychwinery@gmail.com</p>' +
      '<p style="margin:0;font-size:11px;color:#6f6a5f;">18+ Надмірне споживання алкоголю шкідливе для вашого здоровʼя</p>' +
      '</td></tr>' +

      '</table>' +
      '</td></tr></table>' +
      '</div>';

    try {
      MailApp.sendEmail({
        to: email, replyTo: winery,
        subject: 'Lehlych Winery — замовлення №' + orderNum + ' оплачено',
        body: plain,
        htmlBody: html,
        name: 'Lehlych Winery',
      });
    } catch (err) {
      // Лист клієнту не пішов (найчастіше — вичерпана добова квота MailApp).
      // Мовчати не можна: людина заплатила і не отримала підтвердження.
      tgSend('⚠️ <b>Лист клієнту НЕ відправився</b>\n№' + orderNum + ' · ' +
        tgEsc(email) + '\n' + tgEsc(String(err)) + '\n\nНапиши людині вручну.');
    }
  }

  notifyOrder(row, orderNum);
}

// ═══════════════════════════════════════════════════════════
//  АНАЛІТИКА ПРОДАЖІВ  +  ЩОДЕННИЙ TELEGRAM-ЗВІТ
//  Script Properties: TELEGRAM_TOKEN, TELEGRAM_CHAT
// ═══════════════════════════════════════════════════════════

// Карта товарів { назва: {type, price} } — тягнеться з products.js сайту (кеш у межах виклику)
var _PMAP = null;
function productsMap() {
  if (_PMAP) return _PMAP;
  _PMAP = {};
  try {
    const res = UrlFetchApp.fetch(P('SITE_URL') + '/products.js', { muteHttpExceptions: true });
    const arr = JSON.parse(res.getContentText().match(/\[[\s\S]*\]/)[0]);
    arr.forEach(function (p) { _PMAP[p.name] = { slug: p.slug || '', type: p.type || '', price: p.price || 0 }; });
  } catch (e) { /* лишаємо порожню мапу */ }
  return _PMAP;
}

// Розбір «Назва ×2, Назва2 ×1» → [{name, qty}]
function parseItems(str) {
  if (!str) return [];
  return String(str).split(',').map(function (part) {
    const m = part.trim().match(/^(.*?)\s*[×x]\s*(\d+)$/);
    return m ? { name: m[1].trim(), qty: parseInt(m[2], 10) } : null;
  }).filter(Boolean);
}

// Дата → "yyyy-MM-dd" (комірка може бути і текстом, і об'єктом Date — нормалізуємо)
function dateKey(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Europe/Kiev', 'yyyy-MM-dd');
  return String(v || '').slice(0, 10);
}
function money(n) {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

// Торговий день: доба рахується з 9:00 до 9:00, а не з півночі. Оплата о 3:00
// ночі 2 листопада належить торговому дню 1 листопада — і потрапляє у звіт,
// який іде о 9:00 того ж ранку, а не чекає ще добу.
var DAY_START_HOUR = 9;
function tradeDay(dateObj) {
  const tz = 'Europe/Kiev';
  const h = Number(Utilities.formatDate(dateObj, tz, 'H'));
  const d = (h < DAY_START_HOUR) ? new Date(dateObj.getTime() - 24 * 3600 * 1000) : dateObj;
  return {
    date: Utilities.formatDate(d, tz, 'yyyy-MM-dd'),
    month: Utilities.formatDate(d, tz, 'yyyyMM'),
  };
}

// Торговий день, що завершився останнім. Беремо той, який триває зараз, і
// відступаємо на календарну добу назад — через полудень, щоб переведення
// годинників не зсунуло межу. Відступ рівно на 24 години цього не витримує:
// в останню неділю березня доба триває 23 години, і 9:00 мінус доба дає
// 8:00 суботи, тобто вже позавчорашній торговий день.
function prevTradeDay() {
  const cur = tradeDay(new Date()).date.split('-');
  const d = new Date(Number(cur[0]), Number(cur[1]) - 1, Number(cur[2]), 12, 0, 0);
  d.setDate(d.getDate() - 1);
  return Utilities.formatDate(d, 'Europe/Kiev', 'yyyy-MM-dd');
}

// Вкладка «Продажі»
function salesSheet() {
  const ss = SpreadsheetApp.openById(P('ORDERS_SHEET_ID'));
  let sh = ss.getSheetByName('Продажі');
  if (!sh) {
    sh = ss.insertSheet('Продажі');
    sh.appendRow(['МІСЯЦЬ', 'ДАТА', 'БРЕНД', 'ТИП', 'ВИНО', 'ПРОДАНО, пл.', 'СУМА, грн']);
    sh.getRange(1, 1, 1, 7).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

// Записати продаж: агрегує по (день + вино), додає або інкрементує рядок
function recordSale(dateObj, items) {
  if (!items || !items.length) return;
  const map = productsMap();
  const sh = salesSheet();
  const td = tradeDay(dateObj);
  const dateStr = td.date, monthStr = td.month;
  const data = sh.getDataRange().getValues();

  items.forEach(function (it) {
    const info = map[it.name] || { type: '', price: 0 };
    const sum = it.qty * info.price;
    let rowIdx = -1;
    for (let i = 1; i < data.length; i++) {
      if (dateKey(data[i][1]) === dateStr && String(data[i][4]) === it.name) { rowIdx = i + 1; break; }
    }
    if (rowIdx > 0) {
      sh.getRange(rowIdx, 6).setValue(Number(sh.getRange(rowIdx, 6).getValue()) + it.qty);
      sh.getRange(rowIdx, 7).setValue(Number(sh.getRange(rowIdx, 7).getValue()) + sum);
    } else {
      const row = [monthStr, dateStr, 'Lehlych Winery', info.type, it.name, it.qty, sum];
      sh.appendRow(row);
      data.push(row); // щоб наступні позиції цього ж виклику знайшли свіжий рядок
    }
  });
}

// Перебудувати «Продажі» з нуля за всіма оплаченими замовленнями (одноразово / за потреби)
function backfillSales() {
  const sh = salesSheet();
  if (sh.getLastRow() > 1) sh.deleteRows(2, sh.getLastRow() - 1); // чистимо дані, лишаємо заголовок
  const orders = sheet().getDataRange().getValues();
  let n = 0;
  for (let i = 1; i < orders.length; i++) {
    const row = orders[i];
    if (String(row[11]) !== 'Оплачено') continue; // L = Оплата
    const d = (row[1] instanceof Date) ? row[1] : new Date(row[1]);
    recordSale(d, parseItems(row[8])); // I = Товари
    n++;
  }
  Logger.log('Перебудовано «Продажі» за ' + n + ' оплаченими замовленнями.');
}

// ── Telegram ──
// Повідомлення йдуть з parse_mode=HTML, тож «<» чи «&» у імені або коментарі
// клієнта зламали б розмітку, і Telegram відхилив би весь запит.
function tgEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function tgSend(text) {
  const token = P('TELEGRAM_TOKEN'), chat = P('TELEGRAM_CHAT');
  if (!token || !chat) { Logger.log('Немає TELEGRAM_TOKEN / TELEGRAM_CHAT'); return; }
  UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ chat_id: chat, text: text, parse_mode: 'HTML', disable_web_page_preview: true }),
    muteHttpExceptions: true,
  });
}

// Тимчасова: дізнатись ID групи. Напиши щось у групу → Run → дивись Логи (Ctrl+Enter)
function getChatId() {
  const token = P('TELEGRAM_TOKEN');
  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/getUpdates', { muteHttpExceptions: true });
  const upd = JSON.parse(res.getContentText());
  (upd.result || []).forEach(function (u) {
    const c = ((u.message || u.my_chat_member || u.channel_post || {}).chat) || null;
    if (c) Logger.log('CHAT_ID = ' + c.id + '   (' + (c.title || c.type) + ')');
  });
  if (!(upd.result || []).length) Logger.log('Порожньо. Напиши повідомлення у групу і запусти ще раз.');
}

// Щоденний звіт за ВЧОРА + підсумок з початку. Ставиться на таймер о 9:00.
function sendDailyReport() {
  const sh = salesSheet();
  const data = sh.getDataRange().getValues();
  // Звіт іде о 9:00 і покриває торговий день, що тільки-но завершився:
  // вчора 9:00 → сьогодні 9:00.
  const yStr = prevTradeDay();
  const yHuman = yStr.split('-').reverse().join('.');

  let dayB = 0, dayM = 0, totB = 0, totM = 0;
  const byWine = {};
  for (let i = 1; i < data.length; i++) {
    const date = dateKey(data[i][1]), wine = data[i][4];
    const qty = Number(data[i][5]) || 0, sum = Number(data[i][6]) || 0;
    // Підсумок рахуємо лише по день звіту включно. Інакше продажі, які сталися
    // сьогодні вранці (звіт іде о 9:00), вже потрапляють у «з початку», але ще
    // не мають денної розбивки — і виходить «замовлень не було», а сума зросла.
    if (date > yStr) continue;
    totB += qty; totM += sum;
    if (date === yStr) {
      dayB += qty; dayM += sum;
      if (!byWine[wine]) byWine[wine] = { qty: 0, sum: 0 };
      byWine[wine].qty += qty; byWine[wine].sum += sum;
    }
  }

  let msg = '📊 <b>Продажі за ' + yHuman + '</b>\n<i>за попередню добу</i>\n\n';
  const wines = Object.keys(byWine);
  if (!wines.length) {
    msg += 'За цю добу оплачених замовлень не було.\n';
  } else {
    msg += '🍷 <b>По сортах:</b>\n';
    wines.sort(function (a, b) { return byWine[b].qty - byWine[a].qty; });
    wines.forEach(function (w) {
      msg += '• ' + w + ' — <b>' + byWine[w].qty + '</b> пл. · ' + money(byWine[w].sum) + ' грн\n';
    });
    msg += '\n✅ <b>Разом за день:</b> ' + dayB + ' пляшок · ' + money(dayM) + ' грн\n';
  }
  msg += '\n📈 <b>Усього з початку:</b> ' + totB + ' пляшок · ' + money(totM) + ' грн';
  tgSend(msg);
}

// Сповіщення про оплату — у Telegram, а не листом на власну адресу. Скрипт
// працює від імені lehlychwinery@gmail.com, і лист сам собі Gmail відбиває як
// підробку відправника: 550 5.7.27, SPF для gmail.com не проходить, бо лист
// іде через релей Apps Script. Полагодити це в DNS неможливо — домен чужий.
function notifyOrder(row, orderNum) {
  const firstName = row[3], lastName = row[2], phone = row[4], email = row[5];
  const city = row[6], wh = row[7], items = row[8], total = row[9], comment = row[12];
  // Кожна пляшка — окремим рядком: повідомлення читають під час пакування,
  // і перелік в один рядок доводиться вичитувати по комах.
  const parsed = parseItems(items);
  const bottles = parsed.length
    ? parsed.map(function (it) { return '• ' + tgEsc(it.name) + ' × ' + it.qty; }).join('\n')
    : tgEsc(String(items));
  tgSend(
    '🛒 <b>Оплачено №' + orderNum + '</b>\n\n' +
    '<b>ПІБ:</b> ' + tgEsc(lastName + ' ' + firstName) + '\n' +
    '<b>Тел:</b> ' + tgEsc(String(phone)) + '\n' +
    '<b>Нова Пошта:</b> ' + tgEsc(city + ', ' + wh) + '\n\n' +
    bottles + '\n\n' +
    '<b>Разом: ' + total + ' грн</b>' +
    (comment ? '\n\n<b>Коментар:</b> ' + tgEsc(String(comment)) : '')
  );
}

// Надіслати сповіщення про замовлення в Telegram ще раз — якщо воно колись
// загубилось. Обери зверху resendNotify і «Запустити».
//   ORDER порожній → останні COUNT оплачених, від давнішого до свіжішого
//   ORDER з номером → саме це замовлення, COUNT не враховується
// Листів нікому не шле, тільки повідомлення в групу.
function resendNotify() {
  const ORDER = '';
  const COUNT = 2;

  if (ORDER) {
    const found = sheetFind(ORDER);
    if (!found) { Logger.log('Замовлення ' + ORDER + ' не знайдено.'); return; }
    notifyOrder(found.row, ORDER);
    Logger.log('Сповіщення про ' + ORDER + ' надіслано в Telegram.');
    return;
  }

  const data = sheet().getDataRange().getValues();
  const rows = [];
  for (let i = data.length - 1; i > 0 && rows.length < COUNT; i--) {
    if (String(data[i][11]) === 'Оплачено') rows.push(data[i]);
  }
  if (!rows.length) { Logger.log('Оплачених замовлень у таблиці немає.'); return; }
  // знайшли з кінця — розвертаємо, щоб у чаті вони лягли в хронологічному порядку
  rows.reverse().forEach(function (row) {
    notifyOrder(row, String(row[0]));
    Logger.log('Сповіщення про ' + row[0] + ' надіслано в Telegram.');
  });
}

// ═══════════════════════════════════════════════════════════
//  ЛИСТИ ПРО НЕЗАВЕРШЕНУ ОПЛАТУ
//  1) failed   — LiqPay повідомив про помилку оплати
//  2) abandoned — замовлення «висить» в «Очікує» > 1 год
// ═══════════════════════════════════════════════════════════

// Фірмовий шаблон листа (лого + кнопка + футер)
function brandedEmail(heading, beforeHtml, btnText, btnUrl, afterHtml) {
  const btn = btnUrl ? (
    '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 8px;"><tr><td style="border-radius:8px;background:#1f0f0c;">' +
    '<a href="' + btnUrl + '" target="_blank" style="display:inline-block;padding:14px 30px;font-family:Georgia,serif;font-size:16px;color:#e8ddc7;text-decoration:none;">' + btnText + '</a>' +
    '</td></tr></table>') : '';
  return '<div style="margin:0;padding:0;background:#f4f1ec;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f1ec;padding:32px 16px;"><tr><td align="center">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:14px;overflow:hidden;font-family:Georgia,\'Times New Roman\',serif;color:#2b2b2b;">' +
    '<tr><td style="background:#1f0f0c;padding:16px 24px;text-align:center;">' +
    '<img src="https://lehlych.com/logo/Logo%20Lehlych%20White@4x.png" alt="Lehlych Winery" width="300" style="display:inline-block;width:100%;max-width:300px;height:auto;border:0;"></td></tr>' +
    '<tr><td style="padding:34px 32px 28px;">' +
    '<h1 style="margin:0 0 18px;font-size:23px;font-weight:400;color:#2b2b2b;">' + heading + '</h1>' +
    beforeHtml + btn + (afterHtml || '') +
    '<p style="margin:22px 0 0;font-size:16px;color:#2b2b2b;">З любовʼю,<br>команда Lehlych Winery 🍷</p>' +
    '</td></tr>' +
    '<tr><td style="background:#1f0f0c;padding:20px 32px;text-align:center;">' +
    '<p style="margin:0 0 6px;font-size:12px;color:#9a8f7a;">lehlych.com · lehlychwinery@gmail.com</p>' +
    '<p style="margin:0;font-size:11px;color:#6f6a5f;">18+ Надмірне споживання алкоголю шкідливе для вашого здоровʼя</p>' +
    '</td></tr></table></td></tr></table></div>';
}

// Посилання на checkout із передзаповненими даними (?recover=base64)
function recoverUrl(row) {
  const map = productsMap();
  const items = parseItems(row[8]).map(function (it) {
    const info = map[it.name] || {};
    return { slug: info.slug || '', qty: it.qty };
  }).filter(function (x) { return x.slug; });
  const payload = {
    items: items,
    lastName: row[2], firstName: row[3], phone: String(row[4] || ''),
    email: row[5], city: row[6], warehouse: row[7], comment: row[12] || '',
  };
  const b64 = Utilities.base64Encode(JSON.stringify(payload), Utilities.Charset.UTF_8);
  return P('SITE_URL') + '/checkout/?recover=' + encodeURIComponent(b64);
}

function par(text) {
  return '<p style="margin:0 0 14px;font-size:16px;line-height:1.6;color:#555;">' + text + '</p>';
}

// 1) Лист: оплата не пройшла
function sendFailedEmail(row, orderNum) {
  const email = row[5]; if (!email) return;
  const name = row[3] || '';
  const url = recoverUrl(row);
  const html = brandedEmail(
    'Здається, оплату не вдалося завершити',
    par('Добрий день, ' + name + '.') +
    par('Схоже, під час оплати сталася помилка, і замовлення не було завершене.') +
    par('Ви можете повернутися до нього й спробувати оплатити ще раз.'),
    'Повернутися до оплати', url,
    par('Якщо знову не вийде — напишіть нам, ми допоможемо.')
  );
  const plain = 'Добрий день, ' + name + '.\n\nСхоже, під час оплати сталася помилка, і замовлення не було завершене. ' +
    'Спробуйте оплатити ще раз: ' + url + '\n\nЯкщо знову не вийде — напишіть нам, ми допоможемо.\n\nЗ любовʼю, команда Lehlych Winery';
  MailApp.sendEmail({ to: email, replyTo: P('WINERY_EMAIL'), subject: 'Здається, оплату не вдалося завершити', body: plain, htmlBody: html, name: 'Lehlych Winery' });
}

// 2) Лист: незавершене замовлення (покинутий кошик)
function sendAbandonedEmail(row, orderNum) {
  const email = row[5]; if (!email) return;
  const name = row[3] || '';
  const url = recoverUrl(row);
  const html = brandedEmail(
    'Ваше вино ще чекає на вас',
    par('Добрий день, ' + name + '.') +
    par('Ви почали оформлювати замовлення на lehlych.com, але не завершили його.') +
    par('Ми зберегли обрані позиції, щоб ви могли спокійно повернутися до покупки, коли буде зручно.'),
    'Повернутися до замовлення', url, ''
  );
  const plain = 'Добрий день, ' + name + '.\n\nВи почали оформлювати замовлення на lehlych.com, але не завершили його. ' +
    'Ми зберегли обрані позиції — повернутися можна тут: ' + url + '\n\nЗ любовʼю, команда Lehlych Winery';
  MailApp.sendEmail({ to: email, replyTo: P('WINERY_EMAIL'), subject: 'Ваше вино ще чекає на вас', body: plain, htmlBody: html, name: 'Lehlych Winery' });
}

// Скан покинутих: замовлення в «Очікує» старші за 1 год → «Незавершене» + лист #2.
// Ставиться на погодинний тригер.
function scanAbandoned() {
  const sh = sheet();
  const data = sh.getDataRange().getValues();
  const now = Date.now();
  const HOUR = 3600 * 1000;
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (String(row[11]) !== 'Очікує') continue; // лише ті, що очікують
    const created = (row[1] instanceof Date) ? row[1].getTime() : new Date(row[1]).getTime();
    if (isNaN(created) || (now - created) < HOUR) continue; // ще рано
    sh.getRange(i + 1, 12).setValue('Незавершене');
    if (paidSamePersonWithinHour(row, data)) continue; // вже оплатив (той самий клієнт) — не турбуємо
    try { sendAbandonedEmail(row, row[0]); } catch (err) { /* ігноруємо */ }
    try {
      const page = notionFindOrder(row[0]);
      if (page) notionUpdate(page.id, { 'Оплата': { select: { name: 'Незавершене' } } });
    } catch (err) { /* ігноруємо */ }
  }
}

// останні 9 цифр телефону (щоб +380… і 0… вважались однаковими)
function normPhone(p) { return String(p || '').replace(/\D/g, '').slice(-9); }

// Чи є ОПЛАЧЕНЕ замовлення того ж клієнта (email / телефон / ПІБ):
// або з цього моменту й далі (людина повернулась і купила — байдуже, через скільки),
// або в межах години до нього (щоб зарахувати дубль, створений майже одночасно).
function paidSamePersonWithinHour(row, data) {
  data = data || sheet().getDataRange().getValues();
  const t = (row[1] instanceof Date) ? row[1].getTime() : new Date(row[1]).getTime();
  const HOUR = 3600 * 1000;
  const email = String(row[5] || '').toLowerCase().trim();
  const phone = normPhone(row[4]);
  const fio = (String(row[3] || '').trim() + '|' + String(row[2] || '').trim()).toLowerCase();
  const hasFio = fio.replace(/[|\s]/g, '') !== '';
  for (let j = 1; j < data.length; j++) {
    const r = data[j];
    if (String(r[11]) !== 'Оплачено') continue;
    const rt = (r[1] instanceof Date) ? r[1].getTime() : new Date(r[1]).getTime();
    if (isNaN(rt) || rt < t - HOUR) continue; // давніша покупка — не рахується
    const sameEmail = email && String(r[5] || '').toLowerCase().trim() === email;
    const samePhone = phone && normPhone(r[4]) === phone;
    const sameFio = hasFio && (String(r[3] || '').trim() + '|' + String(r[2] || '').trim()).toLowerCase() === fio;
    if (sameEmail || samePhone || sameFio) return true;
  }
  return false;
}

// Діагностика LiqPay: перевірити, що ключі в Script Properties робочі.
// Run → Логи (Ctrl+Enter). Очікувана відповідь — помилка про неіснуюче
// замовлення; якщо ж «invalid signature», значить ключі не ті.
function liqpayTest() {
  var params = { public_key: P('LIQPAY_PUBLIC'), version: 3, action: 'status', order_id: 'diagnostic_123' };
  var data = Utilities.base64Encode(JSON.stringify(params), Utilities.Charset.UTF_8);
  var sign = Utilities.base64Encode(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_1, P('LIQPAY_PRIVATE') + data + P('LIQPAY_PRIVATE'), Utilities.Charset.UTF_8)
  );
  var r = UrlFetchApp.fetch('https://www.liqpay.ua/api/request', {
    method: 'post', payload: { data: data, signature: sign }, muteHttpExceptions: true
  });
  Logger.log(r.getContentText());
}
