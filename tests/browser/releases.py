"""The list of new and announced books in the search tab (needs integration 0.23.0; without it nothing shows)."""
import datetime
from _server import *
fails = []
def check(n, c, extra=""):
    print(("PASS " if c else "FAIL ") + n, "" if c else f"\n      {extra}")
    if not c: fails.append(n)

day = lambda n: (datetime.date.today() + datetime.timedelta(n)).isoformat()
def rel(key, title, days, **kw):
    return {"key": key, "title": title, "author": "Michelle Madow", "series": "", "date": day(days), "released": days <= 0,
            "media_types": ["ebook"], "have": False, "wanted": False, "cover": "", **kw}
LIST = [rel("old", "Ewigsturm (Die Klinge der Hexe 4)", -40), rel("yes", "Gestern <b>neu</b>", -1, have=True),
        rel("now", "Heute neu", 0, wanted=True, media_types=["audiobook"]),
        *[rel(f"c{i}", f"Kommt {i}", i, series="Reihe #2") for i in range(1, 8)]]

def open_search(b, scn, width=420):
    pg = b.new_page(viewport={"width": width, "height": 900}); errs = []; pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(PAGE)
    pg.evaluate("s => Object.assign(window.scenario, s)", scn)
    pg.evaluate("() => { const c = document.createElement('books-card'); c.setConfig({type:'custom:books-card'}); document.body.appendChild(c); c.hass = window.hassStub; window.card = c; }")
    pg.wait_for_timeout(300)
    pg.locator("books-card [data-tab=search]").click(); pg.wait_for_timeout(200)
    return pg, errs
text = lambda pg: pg.evaluate("() => card.shadowRoot.getElementById('bc-shell').innerText")
rows = lambda pg: pg.evaluate("() => [...card.shadowRoot.querySelectorAll('[data-action=openRelease] .bc-item-title')].map(e => e.textContent)")

with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome", headless=True, args=["--no-sandbox"])
    pg, errs = open_search(b, {"releases": LIST, "lookup": [{"title": "Ewigsturm", "author": {"authorName": "Michelle Madow"}}]})
    r = rows(pg)
    check("newest first, then the soonest", r[:3] == ["Heute neu", "Gestern <b>neu</b>", "Ewigsturm (Die Klinge der Hexe 4)"] and r[3] == "Kommt 1", r)
    check("announced ones start with five", len(r) == 8, r)
    t = text(pg)
    check("days in words", all(w in t for w in ("heute", "gestern", "morgen", "in 5 Tagen")), t)
    check("status and kind shown", "vorhanden" in t and "gesucht" in t and "Hörbuch" in t, t)
    pg.locator("books-card [data-action=allReleases]").click()
    check("all of them on request", len(rows(pg)) == 10 and pg.locator("books-card [data-action=allReleases]").count() == 0, rows(pg))
    if os.environ.get("SHOT"): pg.screenshot(path=os.environ["SHOT"])
    pg.locator("books-card [data-key=old]").click(); pg.wait_for_timeout(300)
    asked = pg.evaluate("() => decodeURIComponent(calls.filter(c => c.path.includes('book/lookup')).pop().path)")
    check("a tap searches title without the series, plus author", asked.endswith("term=Ewigsturm Michelle Madow"), asked)
    check("the result can be requested as usual", pg.locator("books-card [data-action=openAdd]").count() == 1)
    pg.locator("books-card [data-action=clearSearch]").click()
    check("and back to the list", len(rows(pg)) == 10 and pg.locator("books-card input[type=search]").input_value() == "", rows(pg))
    check("asked the integration once", pg.evaluate("() => calls.filter(c => c.path === 'books/releases').length") == 1)
    check("no page errors", not errs, errs); pg.close()

    pg, errs = open_search(b, {})
    check("older integration: no list, no error banner", rows(pg) == [] and "Such nach einem Buch" in text(pg) and pg.evaluate("() => !card._error") and not errs, text(pg)); pg.close()
    pg, errs = open_search(b, {"releases": []})
    check("nothing new: no empty headings", "Neu erschienen" not in text(pg) and "Bald" not in text(pg), text(pg)); pg.close()
    days = b.new_page(); days.goto(PAGE)
    got = days.evaluate("""() => { const n = new Date(2026, 11, 26, 23, 50); return ["2026-12-26","2026-12-27","2027-01-09","2027-01-10","2026-12-11","2026-10-26","x"].map(d => relativeDay(d, n)); }""")
    check("relative days, just before midnight", got == ["heute", "morgen", "in 14 Tagen", "ab 10. Januar 2027", "11. Dezember", "26. Oktober", ""], got)
    b.close()
print("\nALL PASSED" if not fails else f"\nFAILED: {fails}")
sys.exit(1 if fails else 0)
