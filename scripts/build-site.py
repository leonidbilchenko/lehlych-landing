#!/usr/bin/env python3
# ─────────────────────────────────────────────────────────────
#  LEHLYCH WINERY — збірка сайту з даних
#  products.json (+ content/wines-content.json) →
#     • каталог у index.html (між маркерами CATALOG)
#     • сторінки товарів  <slug>/index.html
#     • products.js (дані для кошика)
#
#  Запуск:  python3 scripts/build-site.py
# ─────────────────────────────────────────────────────────────
import hashlib
import json
import pathlib, re, html as htmllib

ROOT = pathlib.Path(__file__).resolve().parent.parent
PRODUCTS = json.loads((ROOT / "products.json").read_text())
CONTENT = json.loads((ROOT / "content" / "wines-content.json").read_text())
INDEX = ROOT / "index.html"
TEMPLATE = (ROOT / "templates" / "product.html").read_text()

BADGE_CLASS = {
    "Новинка": "new",
    "Bestseller": "best",
    "Limited": "limited",
    "Вибір сомельє": "somm",
    "Вибір сомель'є": "somm",
    "Вибір сомельʼє": "somm",
    "Акція": "sale",
    "Закінчується": "ending",
}


def esc(s):
    return htmllib.escape(str(s or ""))


def sale_percent(p):
    """Скільки відсотків знижки, цілим числом. None — якщо акції немає."""
    old, now = p.get("price"), p.get("salePrice")
    if not (p.get("onSale") and now and old and old > now):
        return None
    return round((old - now) * 100 / old)


def bottles_word(n):
    """«пляшка / пляшки / пляшок» за українським правилом відмінювання."""
    tens = n % 100
    if 11 <= tens <= 14:
        return "пляшок"
    last = n % 10
    if last == 1:
        return "пляшка"
    if 2 <= last <= 4:
        return "пляшки"
    return "пляшок"


def bottles_left(p):
    """Скільки пляшок лишилось — лише поки вино в наявності."""
    n = p.get("bottlesLeft")
    return int(n) if (n and p.get("inStock")) else None


def badges_html(p):
    badges = p.get("badges")
    if not badges:
        return ""
    pct = sale_percent(p)
    left = bottles_left(p)
    chips = ""
    for b in badges:
        # Бейдж акції показує саму знижку, а не слово «Акція»: покупцю
        # відразу видно розмір, і не треба порівнювати дві ціни очима.
        label = b
        if b == "Акція" and pct:
            label = f"Акція -{pct}%"
        # Точна кількість тисне сильніше за слово «Закінчується», тож коли
        # залишок відомий — показуємо його замість слова.
        elif b == "Закінчується" and left:
            label = f"Залишилось {left} {bottles_word(left)}"
        chips += f'<span class="badge badge-{BADGE_CLASS.get(b, "def")}">{esc(label)}</span>'
    return f'<div class="badges">{chips}</div>'


def price_html(p, cls="wine-price"):
    if p.get("onSale") and p.get("salePrice"):
        return (f'<p class="{cls}"><span class="price-old">{p["price"]} грн</span>'
                f'<span class="price-now">{p["salePrice"]} грн</span></p>')
    return f'<p class="{cls}">{p["price"]} грн</p>'


def catalog_card(p, href_prefix=""):
    subtitle = " · ".join(x for x in [p.get("wineType"), p.get("volume")] if x)
    if p["inStock"]:
        buy = f'<button class="buy-btn" onclick="addToCart(\'{p["slug"]}\')">Купити</button>'
    else:
        buy = '<button class="buy-btn out" disabled>Немає в наявності</button>'
    return f'''      <article class="wine-card">
        <a href="{href_prefix}{p["slug"]}/" class="wine-card-link">
          <div class="bottle-wrap">
            {badges_html(p)}
            <img src="/{esc(p["photo"])}" alt="{esc(p["name"])}" class="bottle-img{" flat" if p.get("photoFlat") else ""}">
          </div>
          <div class="wine-info">
            <h3 class="wine-name">{esc(p["name"])}</h3>
            <p class="wine-vintage">{esc(subtitle)}</p>
            {price_html(p)}
          </div>
        </a>
        <div class="wine-card-actions">{buy}</div>
      </article>'''


def scarcity_html(p):
    if not (p["inStock"] and "Закінчується" in (p.get("badges") or [])):
        return ""
    left = bottles_left(p)
    text = (f"Залишилось {left} {bottles_word(left)} — встигніть замовити"
            if left else "Залишилось мало — встигніть замовити")
    return f'<p class="product-scarcity">🔥 {text}</p>'


def spec_row(label, value):
    if not value:
        return ""
    return f'<div class="spec"><span class="spec-k">{esc(label)}</span><span class="spec-v">{esc(value)}</span></div>'


def related_block(current_slug):
    others = [x for x in PRODUCTS if x["slug"] != current_slug]
    if not others:
        return ""
    cards = "\n".join(catalog_card(x, href_prefix="/") for x in others)
    return f'''  <section class="related">
    <h2 class="related-title">З цим часто купують</h2>
    <div class="related-row">
{cards}
    </div>
  </section>'''


def gallery_html(p):
    """Галерея: головне фото + фото в оточенні (AI Photo). Якщо одне фото — без каруселі."""
    imgs = []
    if p.get("photo"):
        imgs.append(p["photo"])
    for a in (p.get("aiPhotos") or []):
        if a and a not in imgs:
            imgs.append(a)
    # аромапрофіль — завжди останніми
    for a in (p.get("aromaPhotos") or []):
        if a and a not in imgs:
            imgs.append(a)
    if not imgs:
        imgs = [p.get("photoWhite") or ""]

    badges = badges_html(p)
    main_src = "/" + esc(imgs[0])

    if len(imgs) > 1:
        nav = ('<button class="gallery-nav prev" type="button" onclick="galleryNav(-1)" aria-label="Попереднє">‹</button>'
               '<button class="gallery-nav next" type="button" onclick="galleryNav(1)" aria-label="Наступне">›</button>')
        thumbs = "".join(
            f'<button class="gallery-thumb{" active" if i == 0 else ""}" type="button" onclick="gallerySet({i})">'
            f'<img src="/{esc(im)}" alt="" loading="lazy"></button>'
            for i, im in enumerate(imgs))
        thumbs = f'<div class="gallery-thumbs">{thumbs}</div>'
    else:
        nav, thumbs = "", ""

    return (f'<div class="product-gallery" id="productGallery" data-idx="0">\n'
            f'        <div class="gallery-main">\n'
            f'          {badges}\n'
            f'          <img src="{main_src}" alt="{esc(p["name"])}" class="product-photo" id="galleryMainImg">\n'
            f'          {nav}\n'
            f'        </div>\n'
            f'        {thumbs}\n'
            f'      </div>')


def build_product_page(p, footer):
    name = esc(p["name"])
    subtitle = esc(" · ".join(x for x in [p.get("wineType"), p.get("year")] if x))
    desc = esc(p.get("description") or "")
    meta = (p.get("description") or p["name"])[:160]

    # price
    price_block = price_html(p, cls="product-price")

    # stock
    in_stock = p["inStock"]
    stock_class = "in" if in_stock else "out"
    stock_label = esc(p.get("stockLabel") or ("Є в наявності" if in_stock else "Немає"))

    # buy
    if in_stock:
        buy_block = (f'<div class="product-buy">'
                     f'<div class="qty-ctrl"><button class="qty-btn" onclick="pqty(-1)">−</button>'
                     f'<input class="qty-input" id="pQty" type="number" value="1" min="1" max="99">'
                     f'<button class="qty-btn" onclick="pqty(1)">+</button></div>'
                     f'<button class="add-cart-btn" onclick="addToCart(\'{p["slug"]}\', document.getElementById(\'pQty\').value)">Додати в кошик</button>'
                     f'</div>')
    else:
        buy_block = '<button class="add-cart-btn out" disabled>Немає в наявності</button>'

    # specs (з Notion)
    specs = "".join([
        spec_row("Сорт винограду", p.get("grape")),
        spec_row("Колір", p.get("color")),
        spec_row("Вміст спирту", p.get("alcohol")),
        spec_row("Місткість", p.get("volume")),
        spec_row("Температура подачі", p.get("serving")),
        spec_row("Походження винограду", p.get("origin")),
    ])

    # ароматичний профіль (окремий акцентний блок)
    tasting = ""
    if p.get("aroma"):
        tasting = (f'<div class="product-aroma">'
                   f'<span class="product-aroma-label">Ароматичний профіль</span>'
                   f'<p class="product-aroma-text">{esc(p["aroma"])}</p>'
                   f'</div>')

    out = TEMPLATE
    repl = {
        "{{TITLE}}": f"{name} — Lehlych Winery",
        "{{META_DESC}}": esc(meta),
        "{{PHOTO}}": "/" + esc(p["photo"]),
        "{{PHOTO_ROOT}}": esc(p["photo"]),
        "{{NAME}}": name,
        "{{SUBTITLE}}": subtitle,
        "{{GALLERY}}": gallery_html(p),
        "{{BADGES}}": badges_html(p),
        "{{PRICE_BLOCK}}": price_block,
        "{{STOCK_CLASS}}": stock_class,
        "{{STOCK_LABEL}}": stock_label,
        "{{SCARCITY}}": scarcity_html(p),
        "{{BUY_BLOCK}}": buy_block,
        "{{SPECS}}": specs,
        "{{DESCRIPTION}}": desc,
        "{{TASTING}}": tasting,
        "{{RELATED}}": related_block(p["slug"]),
        "{{FOOTER}}": footer,
    }
    for k, v in repl.items():
        out = out.replace(k, v)
    return out


def main():
    index = INDEX.read_text()

    # ── каталог ──
    cards = "\n".join(catalog_card(p) for p in PRODUCTS)
    index = re.sub(
        r"<!-- CATALOG:START -->.*?<!-- CATALOG:END -->",
        f"<!-- CATALOG:START -->\n{cards}\n      <!-- CATALOG:END -->",
        index, flags=re.S,
    )
    INDEX.write_text(index)
    print(f"→ Каталог: {len(PRODUCTS)} карток вписано в index.html")

    # ── footer для сторінок товарів (виправляємо шляхи) ──
    m = re.search(r"<!-- FOOTER:START -->(.*?)<!-- FOOTER:END -->", index, flags=re.S)
    footer = m.group(1).strip() if m else ""
    footer = footer.replace('src="logo/', 'src="../logo/')

    # ── сторінки товарів ──
    for p in PRODUCTS:
        page = build_product_page(p, footer)
        outdir = ROOT / p["slug"]
        outdir.mkdir(exist_ok=True)
        (outdir / "index.html").write_text(page)
        print(f"   ✓ /{p['slug']}/")

    # ── сторінка екскурсій ──
    exc_tpl = ROOT / "templates" / "excursion.html"
    if exc_tpl.exists():
        photos = sorted((ROOT / "images" / "excursion").glob("excursion-*.jpg"))
        gallery = "\n".join(
            f'<img src="../images/excursion/{p.name}" alt="Екскурсія Lehlych Winery" loading="lazy">'
            for p in photos[1:]          # перше фото — головне, у галерею не йде
        )
        page = exc_tpl.read_text().replace("{{FOOTER}}", footer).replace("{{GALLERY}}", gallery)
        d = ROOT / "excursion"
        d.mkdir(exist_ok=True)
        (d / "index.html").write_text(page)
        print(f"   ✓ /excursion/  ({len(photos)} фото)")

        # excursions.js — слоти для фронтенду
        exc_json = ROOT / "excursions.json"
        slots = json.loads(exc_json.read_text()) if exc_json.exists() else []
        (ROOT / "excursions.js").write_text(
            "window.EXCURSIONS = " + json.dumps(slots, ensure_ascii=False, indent=2) + ";\n")

    # ── статичні сторінки (checkout, thank-you) з тим же футером ──
    for tpl_name, outdir in [("checkout.html", "checkout"), ("thankyou.html", "thank-you")]:
        tpl_path = ROOT / "templates" / tpl_name
        if not tpl_path.exists():
            continue
        page = tpl_path.read_text().replace("{{FOOTER}}", footer)
        d = ROOT / outdir
        d.mkdir(exist_ok=True)
        (d / "index.html").write_text(page)
        print(f"   ✓ /{outdir}/")

    # ── products.js (дані для кошика) ──
    data = [{
        "slug": p["slug"], "name": p["name"],
        "price": p["salePrice"] if (p.get("onSale") and p.get("salePrice")) else p["price"],
        "photo": "/" + p["photo"], "inStock": p["inStock"],
        "liqpayId": p.get("liqpayId"),
        "type": p.get("wineType"),
    } for p in PRODUCTS]
    (ROOT / "products.js").write_text("window.PRODUCTS = " + json.dumps(data, ensure_ascii=False, indent=2) + ";\n")
    print(f"→ products.js: {len(data)} товарів")

    stamp_assets()
    print("\n✅ Збірку завершено")


def stamp_assets():
    """Додає ?v=<хеш> до посилань на products.js, script.js і style.css.

    Без цього браузер може віддати свіжий HTML зі старим products.js —
    тоді нове вино є в каталозі, але кошик вважає його неіснуючим
    і мовчки викидає. Хеш міняється лише коли міняється сам файл.
    """
    assets = ["products.js", "script.js", "style.css", "checkout.js", "excursion.js", "excursions.js"]
    ver = {}
    for a in assets:
        f = ROOT / a
        if f.exists():
            ver[a] = hashlib.md5(f.read_bytes()).hexdigest()[:8]

    pattern = re.compile(r'((?:\.\./)*)(' + "|".join(re.escape(a) for a in ver) + r')(\?v=[0-9a-f]+)?')
    touched = 0
    for html in [ROOT / "index.html"] + list(ROOT.glob("*/index.html")):
        txt = html.read_text()
        new_txt = pattern.sub(lambda m: f"{m.group(1)}{m.group(2)}?v={ver[m.group(2)]}", txt)
        if new_txt != txt:
            html.write_text(new_txt)
            touched += 1
    print(f"→ Версії файлів проставлено на {touched} сторінках")


if __name__ == "__main__":
    main()
