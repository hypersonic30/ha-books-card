"""An audiobook on a Toniebox figure: choosing, warning, progress, errors, taking it off again."""
import os, sys
from _server import *
from playwright.sync_api import sync_playwright
fails = []
def check(n, c, extra=""):
    print(("PASS " if c else "FAIL ") + n, "" if c else extra)
    if not c: fails.append(n)
BOOK = {"media": {"duration": 6480, "chapters": [{"id": i} for i in range(12)], "tracks": [{}], "metadata": {"title": "Der <b>Leuchtturm", "authors": []}}}
ORIG = {"id": "s:1", "kind": "original", "name": "Hasenlieder", "short": "AAAA", "picture": None, "last": False, "content": None, "own": False, "original_safe": True, "busy": False}
BLANK = {"id": "s:2", "kind": "blank", "name": "", "short": "2211", "picture": None, "last": True, "content": None, "own": False, "original_safe": None, "busy": False}
BUSY = {**ORIG, "id": "s:3", "name": "Pinguin", "busy": True}
OWN = {**BLANK, "id": "s:4", "kind": "custom", "name": "Eule", "last": False, "content": "<i>Mond", "own": True}
ALL = [BLANK, OWN, ORIG, BUSY]
RUN = {"id": "j1", "state": "running", "figure": "s:2", "figure_name": "„Eule“", "step": "convert", "chapter": 3, "chapters": 12, "percent": 40, "left_s": 600}
def fresh(b, tonie, item=BOOK, confirm=True):
    pg = b.new_page(viewport={"width": 390, "height": 900}); errs = []; pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(PAGE)
    pg.evaluate("s => Object.assign(window.scenario, s)", {"tonie": tonie, "item": item})
    pg.evaluate("c => { window.confirm = (t) => { window.confirmText = t; return c; }; }", confirm)
    pg.evaluate("""() => { const c = document.createElement('books-card'); c.setConfig({type:'custom:books-card'}); document.body.appendChild(c); c.hass = window.hassStub; window.card = c; }""")
    pg.wait_for_timeout(200); pg.evaluate("async () => { await card._onAction_openDetail({dataset:{id:'abc123'}}); }"); pg.wait_for_timeout(200)
    pg.errs = errs
    return pg
T = lambda pg: pg.evaluate("() => (card._overlayRoot.querySelector('.tb') || {}).innerText || ''")
def tap(pg, sel):
    pg.evaluate("s => card._overlayRoot.querySelector(s).click()", sel); pg.wait_for_timeout(200)
posts = lambda pg: pg.evaluate("() => calls.filter(c => c.method==='POST' && c.path==='books/toniebox').map(c => c.body)")
has = lambda pg, sel: pg.evaluate("s => !!card._overlayRoot.querySelector(s)", sel)
def snap(pg, name):
    if os.environ.get("SNAP"): pg.screenshot(path=os.path.join(os.environ["SNAP"], name + ".png"))

with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome", headless=True, args=["--no-sandbox"])
    # hidden where it does not belong
    for name, tonie, item in (("old integration", None, BOOK), ("no teddyCloud / locked person", {"enabled": False}, BOOK),
                              ("e-book", {}, {"media": {"metadata": {"title": "x", "authors": []}, "ebookFile": {"ebookFormat": "epub"}}})):
        pg = fresh(b, tonie, item); check(f"hidden: {name}", not has(pg, ".tb") and not pg.errs, T(pg) + str(pg.errs)); pg.close()

    # choose → confirm → start
    pg = fresh(b, {"all": ALL, "on": {"start": {"jobs": [RUN]}}})
    check("idle: button and chapters", "Auf die Toniebox" in T(pg) and "12 Kapitel bleiben" in T(pg), T(pg)); snap(pg, "1-idle")
    tap(pg, "[data-action=tbPick]"); t = T(pg)
    check("pick: names and what is on them", all(x in t for x in ("Figur …2211", "zuletzt aufgestellt, frei", "Hasenlieder", "Original", "Eule", "<i>Mond", "ist gerade dran", "Neue Figur")), t)
    check("pick: busy figure cannot be chosen", pg.evaluate("() => card._overlayRoot.querySelector('[data-fig=\"s:3\"]').disabled")); snap(pg, "2-pick")
    tap(pg, "[data-action=tbLearn]"); check("new figure: says what to do", "Stell die neue Figur einmal auf die Box" in T(pg), T(pg))
    pg.evaluate("f => window.scenario.tonie.all.unshift(f)", {**BLANK, "id": "s:9", "short": "9999"}); pg.wait_for_timeout(3300)
    check("new figure appears by itself", "Figur …9999" in T(pg) and "Stell die neue" in T(pg), T(pg))
    tap(pg, "[data-fig='s:2']"); t = T(pg)
    check("confirm: title, state, no HTML from the book", "„Der <b>Leuchtturm“ auf diese Figur?" in t and "Ist noch frei" in t and not has(pg, ".tb b b"), t)
    pg.evaluate("() => { const i = card._overlayRoot.querySelector('.tb-input'); i.focus(); }"); pg.keyboard.type("Eule 2"); pg.wait_for_timeout(3300); pg.evaluate("() => card._render()")
    check("typing a name is not disturbed", pg.evaluate("() => { const i = card._overlayRoot.querySelector('.tb-input'); return i.value === 'Eule 2' && card._overlayRoot.activeElement === i; }")); snap(pg, "3-confirm")
    tap(pg, "[data-action=tbGo]"); t = T(pg)
    check("start: name first, then the job", posts(pg) == [{"action": "name", "figure": "s:2", "name": "Eule 2"}, {"action": "start", "item_id": "abc123", "figure": "s:2"}], posts(pg))
    check("running: chapter, time left", "Kapitel 3 von 12" in t and "Noch etwa 10 Minuten" in t and pg.evaluate("() => card._overlayRoot.querySelector('.tb-bar i').style.width") == "40%", t); snap(pg, "4-run")
    pg.evaluate("() => Object.assign(window.scenario.tonie, {jobs: [], figures: [{id:'s:2', name:'„Eule 2“'}]})"); pg.wait_for_timeout(3300)
    check("done by itself", "Liegt auf: „Eule 2“" in T(pg) and "ein Ohr etwa drei Sekunden" in T(pg), T(pg)); snap(pg, "5-done")
    n = pg.evaluate("() => calls.length"); pg.wait_for_timeout(3400)
    check("nothing to wait for: no more questions", pg.evaluate("() => calls.filter(c => c.path.startsWith('books/toniebox')).length") and pg.evaluate("n => calls.slice(n).filter(c => c.path.startsWith('books/toniebox')).length", n) == 0)
    pg.evaluate("() => { window.scenario.tonie.on = {release: {figures: []}}; }"); tap(pg, "[data-action=tbOff]")
    check("release: asked, sent, back to the button", "wieder, was sie vorher" in pg.evaluate("() => confirmText") and posts(pg)[-1] == {"action": "release", "figure": "s:2"} and "Auf die Toniebox" in T(pg), T(pg))
    check("no page errors", not pg.errs, pg.errs); pg.close()

    # an original
    pg = fresh(b, {"all": ALL}); tap(pg, "[data-action=tbPick]"); tap(pg, "[data-fig='s:1']")
    check("original: comes back, has its own name", "kommt der Originalinhalt zurück" in T(pg) and not has(pg, ".tb-input"), T(pg))
    tap(pg, "[data-action=tbGo]"); check("original with a copy: plain start", posts(pg) == [{"action": "start", "item_id": "abc123", "figure": "s:1"}], posts(pg)); pg.close()
    pg = fresh(b, {"all": [{**ORIG, "original_safe": False}]}); tap(pg, "[data-action=tbPick]"); tap(pg, "[data-fig='s:1']")
    check("original without a copy: warning", "Vorsicht" in T(pg) and "Trotzdem" in T(pg) and posts(pg) == [], T(pg)); snap(pg, "6-warn")
    tap(pg, "[data-action=tbGo]"); check("... and the yes is passed on", posts(pg)[0].get("accept_loss") is True, posts(pg)); pg.close()

    # trouble
    pg = fresh(b, {"all": ALL, "refuse": "busy"}); tap(pg, "[data-action=tbPick]"); tap(pg, "[data-fig='s:2']"); pg.evaluate("() => card._overlayRoot.querySelector('.tb-input').focus()"); pg.keyboard.type("Uhu")
    tap(pg, "[data-action=tbGo]"); check("refused: the typed name is still there", pg.evaluate("() => card._overlayRoot.querySelector('.tb-input').value") == "Uhu"); pg.close()
    pg = fresh(b, {"all": ALL, "refuse": "busy"}); tap(pg, "[data-action=tbPick]"); tap(pg, "[data-fig='s:1']"); tap(pg, "[data-action=tbGo]")
    check("refused: reason, still at the question", "schon ein Hörbuch unterwegs" in T(pg) and has(pg, "[data-action=tbGo]:not([disabled])"), T(pg)); pg.close()
    pg = fresh(b, {"down": True}); tap(pg, "[data-action=tbPick]")
    check("teddyCloud down: says so", "teddyCloud antwortet gerade nicht" in T(pg), T(pg))
    pg.evaluate("a => Object.assign(window.scenario.tonie, {down: false, all: a})", ALL); pg.wait_for_timeout(3300)
    check("... and recovers", "Hasenlieder" in T(pg) and "antwortet" not in T(pg), T(pg)); pg.close()
    pg = fresh(b, {"jobs": [{"id": "j9", "state": "failed", "code": "encode_failed", "figure_name": "„Eule“"}], "on": {"dismiss": {"jobs": []}}})
    check("failed job: reason", "Hat nicht geklappt" in T(pg) and "nicht umwandeln" in T(pg), T(pg)); snap(pg, "7-failed")
    tap(pg, "[data-action=tbDismiss]"); check("failed job: dismissed", posts(pg) == [{"action": "dismiss", "job": "j9"}] and "Auf die Toniebox" in T(pg), T(pg)); pg.close()
    pg = fresh(b, {"jobs": [{"id": "j2", "state": "waiting", "ahead": 2, "figure_name": "„Eule“"}]})
    check("waiting job", "sind noch 2 Hörbücher dran" in T(pg) and has(pg, "[data-action=tbDismiss]"), T(pg)); pg.close()

    # closing the sheet stops the questions; 440 chapters
    pg = fresh(b, {"jobs": [RUN]}); pg.evaluate("() => card._detailDialog.close()"); pg.wait_for_timeout(300)
    n = pg.evaluate("() => calls.length"); pg.wait_for_timeout(3400)
    check("closed: no more questions", pg.evaluate("n => calls.slice(n).filter(c => c.path.startsWith('books/toniebox')).length", n) == 0); pg.close()
    pg = fresh(b, {}, {"media": {**BOOK["media"], "chapters": [{"id": i} for i in range(440)]}})
    check("440 chapters: honest", "Aus den 440 Kapiteln werden 99" in T(pg), T(pg)); pg.close()
    b.close()
print("ALL PASSED" if not fails else f"FAILED: {fails}"); sys.exit(1 if fails else 0)
