"""The trash button of the Downloads tab: asks first, then removes the queue entry / the wanted book (and optionally the book and the author)."""
import sys
from _server import *
from playwright.sync_api import sync_playwright
fails = []
def check(n, c, extra=""):
    print(("PASS " if c else "FAIL ") + n, "" if c else extra)
    if not c: fails.append(n)

SETUP = """(mode) => {
  window.mode = mode; window.posts = [];
  const queue = [{ id: 522, bookId: 882, authorId: 20, title: 'Death Note 01', status: 'completed', trackedDownloadStatus: 'warning', trackedDownloadState: 'importBlocked',
                  book: { id: 882, title: 'Death Note 01', mediaType: 'ebook' }, author: { authorName: 'Tsugumi Ohba' }, size: 85000000, sizeleft: 0 },
                 { id: 111, bookId: 5, authorId: 7, title: 'Anderes Buch', status: 'downloading', size: 1000, sizeleft: 500, book: { id: 5, title: 'Anderes Buch', mediaType: 'ebook' } }];
  const wanted = [{ id: 77, title: 'Fehlendes Buch', mediaType: 'ebook', author: { authorName: 'Eva Muster' } }];
  window.state = { queue, wanted };
  const base = window.hassStub.callApi;
  window.hassStub.callApi = async (method, path, body) => {
    if (path.startsWith('books/chaptarr/queue')) return { records: window.state.queue };
    if (path.startsWith('books/chaptarr/wanted/missing')) return { records: window.state.wanted };
    if (path === 'books/rescue') return { enabled: false, in_progress: [], events: [] };
    if (path === 'books/people') return { people: [], restricted: false, can_tag: true };
    if (path === 'books/downloads/remove' && method === 'POST') {
      window.posts.push(body);
      if (window.mode === 'gone') throw { status: 404, body: { code: 'not_found', error: 'weg' } };
      if (window.mode === 'error') throw { status: 502, body: { error: 'Chaptarr: HTTP 500' } };
      window.state.queue = window.state.queue.filter((q) => q.id !== body.queue_id);
      window.state.wanted = window.state.wanted.filter((w) => w.id !== body.book_id);
      return { removed: { queue: !!body.queue_id, book: true, author: !!body.remove_author }, kept: window.mode === 'kept' ? ['author_has_files'] : [] };
    }
    if (path === 'books/abs/libraries') return { libraries: [] };
    return base(method, path, body);
  };
  const c = document.createElement('books-card'); c.setConfig({ type: 'custom:books-card', default_tab: 'downloads' }); document.body.appendChild(c); c.hass = window.hassStub; window.card = c;
}"""
TITLES = "() => [...card.shadowRoot.querySelectorAll('.bc-item-title')].map(e => e.textContent)"
PANEL = "() => !!card.shadowRoot.querySelector('.bc-confirm')"
BOXES = "() => [...card.shadowRoot.querySelectorAll('.bc-confirm input[type=checkbox]')].map(e => e.dataset.opt + (e.checked ? '=on' : '=off'))"
CLICK = "sel => card.shadowRoot.querySelector(sel).click()"

def fresh(b, mode):
    pg = b.new_page(viewport={"width": 420, "height": 900}); pg.errors = []; pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    pg.goto("http://127.0.0.1:8321/page.html"); pg.evaluate(SETUP, mode); pg.wait_for_timeout(600)
    pg.evaluate("() => { card._activeTab = 'downloads'; card._render(); }"); pg.wait_for_timeout(200)
    return pg

with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome", headless=True, args=["--no-sandbox"])
    pg = fresh(b, "ok")
    check("both queue entries and the wanted book are listed", pg.evaluate(TITLES) == ["Death Note 01", "Anderes Buch", "Fehlendes Buch"], pg.evaluate(TITLES))
    check("nothing is asked before the trash button is tapped", pg.evaluate(PANEL) is False)
    pg.evaluate(CLICK, "[data-action=askRemove][data-id='522']"); pg.wait_for_timeout(150)
    check("tapping the trash opens the question with the author's name", pg.evaluate(PANEL) and "Tsugumi Ohba" in pg.evaluate("() => card.shadowRoot.querySelector('.bc-confirm').textContent"))
    check("defaults: blocklist on, book and author off", pg.evaluate(BOXES) == ["blocklist=on", "book=off", "author=off"], pg.evaluate(BOXES))
    pg.evaluate(CLICK, "[data-action=cancelRemove]"); pg.wait_for_timeout(100)
    check("cancel closes it and sends nothing", pg.evaluate(PANEL) is False and pg.evaluate("() => posts.length") == 0)
    pg.evaluate(CLICK, "[data-action=askRemove][data-id='522']"); pg.wait_for_timeout(100)
    pg.evaluate("() => { const e = [...card.shadowRoot.querySelectorAll('.bc-confirm input')]; e[1].click(); e[2].click(); }"); pg.wait_for_timeout(100)
    check("the checkboxes are remembered", pg.evaluate(BOXES) == ["blocklist=on", "book=on", "author=on"], pg.evaluate(BOXES))
    pg.evaluate(CLICK, "[data-action=doRemove]"); pg.wait_for_timeout(400)
    check("the request carries exactly the choices", pg.evaluate("() => posts[0]") == {"queue_id": 522, "blocklist": True, "remove_book": True, "remove_author": True}, pg.evaluate("() => posts"))
    check("the entry is gone and the question closed", pg.evaluate(TITLES) == ["Anderes Buch", "Fehlendes Buch"] and pg.evaluate(PANEL) is False, pg.evaluate(TITLES))
    check("a toast says so", "Entfernt" in pg.evaluate("() => card.shadowRoot.textContent"))
    pg.evaluate(CLICK, "[data-action=askRemove][data-kind=queue][data-id='111']"); pg.wait_for_timeout(100)
    pg.evaluate("() => card.shadowRoot.querySelector('.bc-confirm input').click()"); pg.wait_for_timeout(50)           # blocklist off
    pg.evaluate(CLICK, "[data-action=doRemove]"); pg.wait_for_timeout(300)
    check("blocklist can be switched off", pg.evaluate("() => posts[1]") == {"queue_id": 111, "blocklist": False, "remove_book": False, "remove_author": False}, pg.evaluate("() => posts[1]"))
    pg.evaluate(CLICK, "[data-action=askRemove][data-kind=wanted]"); pg.wait_for_timeout(100)
    check("a wanted book has no blocklist/book boxes, only the author", pg.evaluate(BOXES) == ["author=off"], pg.evaluate(BOXES))
    pg.evaluate(CLICK, "[data-action=doRemove]"); pg.wait_for_timeout(300)
    check("a wanted book is removed by its book id", pg.evaluate("() => posts[2]") == {"book_id": 77, "remove_book": True, "remove_author": False}, pg.evaluate("() => posts[2]"))
    check("no page errors", not pg.errors, pg.errors); pg.close()

    pg = fresh(b, "kept"); pg.evaluate(CLICK, "[data-action=askRemove][data-id='522']"); pg.wait_for_timeout(100)
    pg.evaluate(CLICK, "[data-action=doRemove]"); pg.wait_for_timeout(300)
    check("when the server keeps a book/author with files the toast says why", "Dateien" in pg.evaluate("() => card.shadowRoot.textContent")); pg.close()

    pg = fresh(b, "gone"); pg.evaluate(CLICK, "[data-action=askRemove][data-id='522']"); pg.wait_for_timeout(100)
    pg.evaluate(CLICK, "[data-action=doRemove]"); pg.wait_for_timeout(400)
    check("an entry that is already gone just closes the question (no error banner)", pg.evaluate(PANEL) is False and pg.evaluate("() => !card.shadowRoot.querySelector('.bc-error')")); pg.close()

    pg = fresh(b, "error"); pg.evaluate(CLICK, "[data-action=askRemove][data-id='522']"); pg.wait_for_timeout(100)
    pg.evaluate(CLICK, "[data-action=doRemove]"); pg.wait_for_timeout(300)
    check("a failure keeps the entry, keeps the question open and says what happened",
          "Death Note 01" in pg.evaluate(TITLES)[0] and pg.evaluate(PANEL) and "HTTP 500" in pg.evaluate("() => card.shadowRoot.textContent")); pg.close()
    b.close()
print("ALL PASSED" if not fails else f"FAILED: {fails}"); sys.exit(1 if fails else 0)
