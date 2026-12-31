#!/usr/bin/env python3
"""Builds ../sigil-site-worker.js (sigilapp.net) from page.html and the pictures here.
Run: python3 cloudflare/site/build.py   then paste the worker into Cloudflare (Worker "sigil-site")."""
import base64, json, os
here = os.path.dirname(os.path.abspath(__file__))
root = os.path.dirname(os.path.dirname(here))
b64 = lambda p: base64.b64encode(open(p, 'rb').read()).decode()
files = {
    '/icon.webp': ('image/webp', os.path.join(here, 'icon.webp')),
    '/favicon.png': ('image/png', os.path.join(here, 'favicon.png')),
    '/cinzel.woff2': ('font/woff2', os.path.join(root, 'sigil-rs/ui/fonts/cinzel-latin-700-normal.woff2')),
}
for f in sorted(os.listdir(os.path.join(here, 'shots'))):
    if f.endswith('.webp'):
        files['/shots/' + f] = ('image/webp', os.path.join(here, 'shots', f))
html = open(os.path.join(here, 'page.html'), encoding='utf-8').read()

# The other pages (/pricing, /terms, /refunds, /privacy): pages/<name>.html inside doc.html.
# The first line of each is <!-- title: ... | desc: ... | class: ... -->. site.json fills in
# {{OWNER}} (who runs Sigil) and {{CONTACT}} (an email for questions, left out while empty).
import html as _html, re
site = json.load(open(os.path.join(here, 'site.json'), encoding='utf-8'))
mail = site.get('contactEmail', '').strip()
contact = f' For anything else, email <a href="mailto:{_html.escape(mail)}">{_html.escape(mail)}</a>.' if mail else ''
doc = open(os.path.join(here, 'doc.html'), encoding='utf-8').read()
footer = open(os.path.join(here, 'footer.html'), encoding='utf-8').read()
pages = {}
for f in sorted(os.listdir(os.path.join(here, 'pages'))):
    if not f.endswith('.html'):
        continue
    src = open(os.path.join(here, 'pages', f), encoding='utf-8').read()
    head, body = src.split('\n', 1)
    meta = dict((k.strip(), v.strip()) for k, v in (part.split(':', 1) for part in re.sub(r'^<!--|-->$', '', head.strip()).split('|')))
    body = body.replace('{{OWNER}}', _html.escape(site['owner'])).replace('{{CONTACT}}', contact)
    name = f[:-5]
    out = (doc.replace('{{TITLE}}', meta['title']).replace('{{DESC}}', _html.escape(meta['desc']))
              .replace('{{CLASS}}', meta.get('class', '')).replace('{{BODY}}', body).replace('{{FOOTER}}', footer)
              .replace(f'data-p="{name}"', 'class="on"'))
    assert '{{' not in out, f
    pages['/' + name] = out
entries = ',\n'.join(f"  {json.dumps(k)}: [{json.dumps(t)}, '{b64(p)}']" for k, (t, p) in files.items())
w = f'''// sigilapp.net: Sigil's website (one page), as a Cloudflare Worker. Built by cloudflare/site/build.py.
//   /              the page
//   /pricing, /terms, /refunds, /privacy   the other pages (pages/*.html in doc.html)
//   /download      the newest Windows zip (from the update server's sigil-rust.json)
//   /icon.webp, /favicon.png, /cinzel.woff2, /shots/*.webp (example pictures, made-up demo accounts)
const UPDATES = 'https://api.sigilapp.net/updates/';
const PAGE = {json.dumps(html)};
const PAGES = {json.dumps(pages)};
const FILES = {{
{entries},
}};
const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function latest() {{
  try {{
    const r = await fetch(UPDATES + 'sigil-rust.json', {{ cf: {{ cacheTtl: 300 }} }});
    const j = await r.json();
    if (typeof j.file === 'string' && /^[A-Za-z0-9._-]+\\.zip$/.test(j.file)) return j;
  }} catch {{}}
  return null;
}}

export default {{
  async fetch(req) {{
    const url = new URL(req.url);
    if (url.hostname === 'www.sigilapp.net') return Response.redirect('https://sigilapp.net' + url.pathname, 301);
    if (url.pathname === '/download') {{
      const j = await latest();
      if (!j) return new Response('The download is unavailable right now. Try again in a minute.', {{ status: 503 }});
      return Response.redirect(UPDATES + j.file, 302);
    }}
    const f = FILES[url.pathname];
    if (f) return new Response(bytes(f[1]), {{ headers: {{ 'Content-Type': f[0], 'Cache-Control': 'public, max-age=86400' }} }});
    if (url.pathname === '/' || url.pathname === '/index.html') {{
      const j = await latest();
      const page = PAGE.replace('__VERSION__', j ? 'Version ' + j.version : 'Latest version');
      return new Response(page, {{ headers: {{ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' }} }});
    }}
    const p = PAGES[url.pathname.replace(/\\/+$/, '')];
    if (p) return new Response(p, {{ headers: {{ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' }} }});
    return Response.redirect('https://sigilapp.net/', 302);
  }},
}};
'''
open(os.path.join(root, 'cloudflare', 'sigil-site-worker.js'), 'w', encoding='utf-8').write(w)
print('wrote sigil-site-worker.js', len(w), 'bytes')
