#!/usr/bin/env python
# boethos_tools.py - boethos 的办公/联网工具集（Python 3.12，无 GUI 依赖）。
# 子命令：
#   office_read  --path <docx|xlsx|pptx>
#   office_stats --path <docx|xlsx|pptx>
#   office_write --path <out.docx|out.xlsx|out.pptx> --payload <json-file>
#   search       --query "..." [--n 8]
#   fetch        --url "https://..."
#   remember     --text "..."
#   recall       --query "..."
# 所有子命令都可用 --out <file> 写 JSON。
import argparse
import html
import json
import os
import re
import sys
from datetime import datetime, timezone

try:
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
except Exception:
    pass

ROOT = os.path.dirname(os.path.abspath(__file__))
MEMORY = os.path.join(ROOT, 'boethos_memory.json')


def out(data, path=None):
    text = json.dumps(data, ensure_ascii=False, indent=2)
    if path:
        with open(path, 'w', encoding='utf-8') as f:
            f.write(text)
    print(text)


def fail(msg, path=None):
    out({'ok': False, 'error': str(msg)}, path)
    sys.exit(3)


# ---------------- Office ----------------
def office_read(path):
    ext = os.path.splitext(path)[1].lower()
    if not os.path.exists(path):
        raise FileNotFoundError(path)
    if ext == '.docx':
        from docx import Document
        doc = Document(path)
        paras = [{'style': p.style.name, 'text': p.text} for p in doc.paragraphs if p.text.strip()]
        tables = []
        for t in doc.tables:
            tables.append([[c.text for c in row.cells] for row in t.rows])
        return {'ok': True, 'kind': 'docx', 'path': path, 'paragraphs': paras, 'tables': tables}
    if ext == '.xlsx':
        import openpyxl
        wb = openpyxl.load_workbook(path, data_only=True)
        sheets = {}
        for ws in wb.worksheets:
            rows = []
            for i, row in enumerate(ws.iter_rows(values_only=True)):
                if i >= 200:
                    break
                rows.append([('' if v is None else v) for v in row])
            sheets[ws.title] = {'dims': f'{ws.max_row}x{ws.max_column}', 'rows': rows}
        return {'ok': True, 'kind': 'xlsx', 'path': path, 'sheets': sheets}
    if ext == '.pptx':
        from pptx import Presentation
        prs = Presentation(path)
        slides = []
        for i, slide in enumerate(prs.slides, 1):
            texts = []
            for shape in slide.shapes:
                if shape.has_text_frame:
                    txt = '\n'.join(p.text for p in shape.text_frame.paragraphs if p.text.strip())
                    if txt.strip():
                        texts.append(txt)
            slides.append({'index': i, 'texts': texts})
        return {'ok': True, 'kind': 'pptx', 'path': path, 'slides': slides}
    raise ValueError('unsupported extension: ' + ext)


def office_stats(path):
    ext = os.path.splitext(path)[1].lower()
    if ext == '.xlsx':
        import openpyxl
        wb = openpyxl.load_workbook(path, data_only=True)
        sheets = []
        for ws in wb.worksheets:
            empty = 0
            numeric = []
            for row in ws.iter_rows(values_only=True):
                for v in row:
                    if v is None or v == '':
                        empty += 1
                    elif isinstance(v, (int, float)):
                        numeric.append(float(v))
            sheets.append({
                'name': ws.title, 'rows': ws.max_row, 'cols': ws.max_column,
                'emptyCells': empty, 'numericCells': len(numeric),
                'numericMin': min(numeric) if numeric else None,
                'numericMax': max(numeric) if numeric else None,
            })
        return {'ok': True, 'kind': 'xlsx', 'path': path, 'sheets': sheets}
    data = office_read(path)
    if data['kind'] == 'docx':
        text = ' '.join(p['text'] for p in data['paragraphs'])
        return {'ok': True, 'kind': 'docx', 'path': path, 'paragraphs': len(data['paragraphs']),
                'tables': len(data['tables']), 'chars': len(text)}
    if data['kind'] == 'pptx':
        return {'ok': True, 'kind': 'pptx', 'path': path, 'slides': len(data['slides']),
                'chars': sum(len(' '.join(s['texts'])) for s in data['slides'])}
    raise ValueError('unsupported extension: ' + ext)


def office_write(path, payload):
    ext = os.path.splitext(path)[1].lower()
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    if ext == '.docx':
        from docx import Document
        doc = Document()
        if payload.get('title'):
            doc.add_heading(str(payload['title']), level=0)
        for block in payload.get('blocks', []):
            t = str(block.get('type', 'p')).lower()
            text = str(block.get('text', ''))
            if t == 'h1': doc.add_heading(text, level=1)
            elif t == 'h2': doc.add_heading(text, level=2)
            elif t == 'h3': doc.add_heading(text, level=3)
            elif t == 'bullet': doc.add_paragraph(text, style='List Bullet')
            else: doc.add_paragraph(text)
        doc.save(path)
        return {'ok': True, 'kind': 'docx', 'path': path, 'blocks': len(payload.get('blocks', []))}
    if ext == '.xlsx':
        import openpyxl
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = payload.get('sheet') or 'Sheet1'
        rows = payload.get('rows') or []
        if payload.get('header'):
            rows = [payload['header']] + rows
        for row in rows:
            ws.append(row)
        wb.save(path)
        return {'ok': True, 'kind': 'xlsx', 'path': path, 'rows': len(rows)}
    if ext == '.pptx':
        from pptx import Presentation
        from pptx.util import Inches
        prs = Presentation()
        slides = payload.get('slides') or []
        if payload.get('title'):
            s = prs.slides.add_slide(prs.slide_layouts[0])
            s.shapes.title.text = str(payload['title'])
            if payload.get('subtitle') and len(s.placeholders) > 1:
                s.placeholders[1].text = str(payload['subtitle'])
        for item in slides:
            s = prs.slides.add_slide(prs.slide_layouts[1])
            s.shapes.title.text = str(item.get('title', ''))
            body = s.placeholders[1].text_frame
            bullets = item.get('bullets') or []
            for i, b in enumerate(bullets):
                p = body.paragraphs[0] if i == 0 else body.add_paragraph()
                p.text = str(b)
        prs.save(path)
        return {'ok': True, 'kind': 'pptx', 'path': path, 'slides': len(slides) + (1 if payload.get('title') else 0)}
    raise ValueError('unsupported extension: ' + ext)


# ---------------- Web ----------------
def _clean(text):
    return re.sub(r'\s+', ' ', text or '').strip()


def _decode_bing(href):
    from urllib.parse import urlparse, parse_qs
    import base64
    try:
        q = parse_qs(urlparse(href).query)
        u = (q.get('u') or [''])[0]
        if u.startswith('a1'):
            b = u[2:]
            pad = '=' * (-len(b) % 4)
            return base64.urlsafe_b64decode(b + pad).decode('utf-8', 'ignore')
    except Exception:
        pass
    return href


def _parse_bing(soup, n):
    results = []
    for li in soup.select('li.b_algo'):
        a = li.select_one('h2 a')
        if not a:
            continue
        snippet = li.select_one('.b_caption p') or li.select_one('p')
        results.append({'title': _clean(a.get_text()), 'url': _decode_bing(a.get('href')),
                        'snippet': _clean(snippet.get_text() if snippet else '')})
        if len(results) >= n:
            return results
    if not results:
        for a in soup.select('#b_results h2 a')[:n]:
            results.append({'title': _clean(a.get_text()), 'url': _decode_bing(a.get('href')), 'snippet': ''})
    return results


def _decode_ddg(href):
    from urllib.parse import urlparse, parse_qs, unquote
    try:
        if href and href.startswith('//duckduckgo.com/l/'):
            q = parse_qs(urlparse('https:' + href).query)
            u = (q.get('uddg') or [''])[0]
            if u:
                return unquote(u)
    except Exception:
        pass
    return href


def _parse_ddg_lite(html, n):
    from bs4 import BeautifulSoup
    soup = BeautifulSoup(html, 'lxml')
    results = []
    for a in soup.select('a.result-link'):
        parent = a.find_parent('tr')
        snippet_td = parent.select_one('td.result-snippet') if parent else None
        results.append({'title': _clean(a.get_text()), 'url': _decode_ddg(a.get('href')),
                        'snippet': _clean(snippet_td.get_text()) if snippet_td else ''})
        if len(results) >= n:
            break
    return results


def _parse_360(soup, n):
    results = []
    seen = set()
    for li in soup.select('li.res-list'):
        a = li.select_one('h3 a') or li.select_one('a[data-mdurl]')
        if not a:
            continue
        h3 = li.select_one('h3')
        title = _clean(h3.get_text(' ')) if h3 else _clean(a.get_text(' '))
        if not title or title.startswith('AI正在分析'):
            continue
        url = a.get('data-mdurl') or a.get('href') or ''
        if not url or url in seen:
            continue
        seen.add(url)
        snippet = ''
        for sel in ('.res-list-summary', 'p.res-desc', '.res-rich', '.so-rich-blog', '.res-comm-con'):
            el = li.select_one(sel)
            if not el:
                continue
            txt = _clean(el.get_text(' '))
            if len(txt) > len(snippet):
                snippet = txt
        if not snippet:
            p = li.select_one('p')
            snippet = _clean(p.get_text(' ')) if p else ''
        results.append({'title': title, 'url': url, 'snippet': snippet[:260]})
        if len(results) >= n:
            break
    return results


def _serper_key():
    key = (os.environ.get('SERPER_API_KEY') or '').strip()
    if key:
        return key
    p = r'D:\AI\.secrets\serper_api_key.txt'
    try:
        with open(p, 'r', encoding='utf-8-sig') as f:
            return f.read().strip()
    except Exception:
        return ''


def _serper_search(query, n=4, mode='relevant'):
    key = _serper_key()
    if not key:
        return None
    import requests
    payload = {'q': query, 'num': max(4, int(n)), 'gl': 'cn', 'hl': 'zh-cn'}
    if mode == 'recent':
        payload['tbs'] = 'qdr:w'
    resp = requests.post(
        'https://google.serper.dev/search',
        json=payload,
        headers={'X-API-KEY': key, 'Content-Type': 'application/json'},
        timeout=15,
    )
    resp.raise_for_status()
    data = resp.json()
    items = (data.get('organic') or [])[:n]
    if not items:
        return None
    results = [{
        'title': _clean(it.get('title', '')),
        'url': it.get('link', ''),
        'snippet': _clean(it.get('snippet', '')),
        'date': it.get('date', ''),
    } for it in items]
    return {'ok': True, 'engine': 'serper' + ('-recent' if mode == 'recent' else ''),
            'query': query, 'mode': mode, 'count': len(results), 'results': results}


def _rss_items(text, n):
    from bs4 import BeautifulSoup
    try:
        soup = BeautifulSoup(text, 'xml')
        items = soup.find_all('item')[:n]
        out = []
        for it in items:
            title = html.unescape(_clean(it.title.get_text())) if it.title else ''
            link = it.link.get_text().strip() if it.link else ''
            date = it.pubDate.get_text().strip() if it.pubDate else ''
            desc = _clean(it.description.get_text()) if it.description else ''
            desc = re.sub(r'<[^>]+>', ' ', desc)
            desc = html.unescape(re.sub(r'\s+', ' ', desc).strip())
            if link:
                out.append({'title': title, 'url': link, 'snippet': desc[:200], 'date': date})
        return out
    except Exception:
        return []


def _news_rss(query, n, source='google'):
    import requests
    headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'}
    if source == 'google':
        url = 'https://news.google.com/rss/search'
        params = {'q': query, 'hl': 'zh-CN', 'gl': 'CN', 'ceid': 'CN:zh-Hans'}
        engine = 'google-news-rss'
    else:
        url = 'https://www.bing.com/news/search'
        params = {'q': query, 'format': 'rss'}
        engine = 'bing-news-rss'
    resp = requests.get(url, params=params, timeout=15, headers=headers)
    resp.raise_for_status()
    items = _rss_items(resp.text, n)
    if not items:
        return None
    return {'ok': True, 'engine': engine, 'query': query, 'mode': 'recent',
            'count': len(items), 'results': items}


def _ddg_search(query, n):
    import requests
    headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'}
    resp = requests.get('https://lite.duckduckgo.com/lite/', params={'q': query}, timeout=15, headers=headers)
    resp.raise_for_status()
    results = _parse_ddg_lite(resp.text, n)
    if not results:
        raise RuntimeError('empty')
    return {'ok': True, 'engine': 'duckduckgo-lite', 'query': query, 'count': len(results), 'results': results}


def _360_search(query, n):
    import requests
    from bs4 import BeautifulSoup
    headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
               'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'}
    resp = requests.get('https://www.so.com/s', params={'q': query}, timeout=15, headers=headers)
    resp.raise_for_status()
    results = _parse_360(BeautifulSoup(resp.text, 'lxml'), n)
    if not results:
        raise RuntimeError('empty')
    return {'ok': True, 'engine': '360', 'query': query, 'count': len(results), 'results': results}


def _bing_search(query, n):
    import requests
    from bs4 import BeautifulSoup
    headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'}
    last = None
    for params in ({'q': query}, {'q': query, 'mkt': 'zh-CN'}):
        try:
            resp = requests.get('https://www.bing.com/search', params=params, timeout=15, headers=headers)
            resp.raise_for_status()
            results = _parse_bing(BeautifulSoup(resp.text, 'lxml'), n)
            if results:
                return {'ok': True, 'engine': 'bing', 'query': query, 'count': len(results), 'results': results}
        except Exception as e:
            last = e
    raise RuntimeError(str(last or 'empty'))


def web_search(query, n=8, mode='relevant', engine='auto'):
    attempts = []
    # 新闻/时效查询：Serper（如有 key）或免费新闻 RSS 优先。
    if mode == 'recent':
        if engine in ('auto', 'serper'):
            try:
                serp = _serper_search(query, n, mode)
                if serp:
                    return serp
            except Exception as e:
                attempts.append('serper: ' + str(e)[:60])
        if engine == 'auto':
            for src in ('google', 'bing'):
                try:
                    news = _news_rss(query, n, src)
                    if news:
                        return news
                except Exception as e:
                    attempts.append(f'{src}-news: ' + str(e)[:60])
    order = ['serper', '360', 'ddg', 'bing'] if engine == 'auto' else [engine]
    for name in order:
        try:
            if name == 'serper':
                if mode == 'recent':
                    continue  # 上面已试过
                serp = _serper_search(query, n, mode)
                if serp:
                    return serp
            elif name == '360':
                res = _360_search(query, n)
                res['mode'] = mode
                return res
            elif name == 'ddg':
                res = _ddg_search(query, n)
                res['mode'] = mode
                return res
            elif name == 'bing':
                res = _bing_search(query, n)
                res['mode'] = mode
                return res
        except Exception as e:
            attempts.append(f'{name}: ' + str(e)[:60])
    return {'ok': False, 'error': '没有搜到结果', 'query': query, 'attempts': attempts[:4], 'results': []}


def _web_search_legacy(query, n=8, mode='relevant'):
    import requests
    from bs4 import BeautifulSoup
    headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'}
    attempts = []
    # 0) Serper（有 key 时优先）
    try:
        serp = _serper_search(query, n, mode)
        if serp:
            return serp
    except Exception as e:
        attempts.append('serper: ' + str(e)[:60])
    # 0.5) 免费新闻 RSS（recent 模式、没有 key 也能用）
    if mode == 'recent':
        for src in ('google', 'bing'):
            try:
                news = _news_rss(query, n, src)
                if news:
                    return news
            except Exception as e:
                attempts.append(f'{src}-news: ' + str(e)[:60])
    # 1) DuckDuckGo lite（实测结果最相关）
    try:
        resp = requests.get('https://lite.duckduckgo.com/lite/', params={'q': query}, timeout=15, headers=headers)
        resp.raise_for_status()
        results = _parse_ddg_lite(resp.text, n)
        if results:
            return {'ok': True, 'engine': 'duckduckgo-lite', 'query': query, 'count': len(results), 'results': results}
    except Exception as e:
        attempts.append('ddg-lite: ' + str(e)[:60])
    # 2) Bing HTML
    for params in ({'q': query}, {'q': query, 'mkt': 'zh-CN'}):
        try:
            resp = requests.get('https://www.bing.com/search', params=params, timeout=15, headers=headers)
            resp.raise_for_status()
            results = _parse_bing(BeautifulSoup(resp.text, 'lxml'), n)
            if results:
                return {'ok': True, 'engine': 'bing', 'query': query, 'count': len(results), 'results': results}
        except Exception as e:
            attempts.append('bing: ' + str(e)[:60])
    return {'ok': False, 'error': '没有搜到结果', 'query': query, 'attempts': attempts[:3], 'results': []}


def web_fetch(url):
    import requests
    from bs4 import BeautifulSoup
    if not re.match(r'^https?://', url):
        raise ValueError('only http(s) URLs allowed')
    resp = requests.get(url, timeout=20, headers={'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'})
    resp.raise_for_status()
    soup = BeautifulSoup(resp.text, 'lxml')
    for tag in soup(['script', 'style', 'noscript']):
        tag.decompose()
    title = _clean(soup.title.get_text()) if soup.title else ''
    text = _clean(soup.get_text(' '))
    return {'ok': True, 'url': url, 'title': title, 'chars': len(text), 'text': text[:4000]}


# ---------------- Memory ----------------
def load_memory():
    if not os.path.exists(MEMORY):
        return []
    with open(MEMORY, encoding='utf-8') as f:
        try:
            return json.load(f)
        except Exception:
            return []


def save_memory(items):
    with open(MEMORY, 'w', encoding='utf-8') as f:
        json.dump(items[-500:], f, ensure_ascii=False, indent=2)


def remember(text):
    items = load_memory()
    items.append({'ts': datetime.now(timezone.utc).isoformat(), 'text': text})
    save_memory(items)
    return {'ok': True, 'remembered': text, 'total': len(items)}


def recall(query, n=8):
    items = load_memory()
    q = query.lower()
    hits = [i for i in items if q in i['text'].lower()]
    hits = hits[-n:][::-1]
    return {'ok': True, 'query': query, 'count': len(hits), 'items': hits}


# ---------------- CLI ----------------
def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest='cmd', required=True)
    for name in ('office_read', 'office_stats'):
        p = sub.add_parser(name); p.add_argument('--path', required=True); p.add_argument('--out')
    p = sub.add_parser('office_write'); p.add_argument('--path', required=True); p.add_argument('--payload', required=True); p.add_argument('--out')
    p = sub.add_parser('search'); p.add_argument('--query', required=True); p.add_argument('--n', type=int, default=8); p.add_argument('--mode', choices=['relevant', 'recent'], default='relevant'); p.add_argument('--engine', choices=['auto', 'serper', '360', 'ddg', 'bing'], default='auto'); p.add_argument('--out')
    p = sub.add_parser('fetch'); p.add_argument('--url', required=True); p.add_argument('--out')
    p = sub.add_parser('remember'); p.add_argument('--text', required=True); p.add_argument('--out')
    p = sub.add_parser('recall'); p.add_argument('--query', required=True); p.add_argument('--out')
    a = ap.parse_args()
    try:
        if a.cmd == 'office_read': out(office_read(a.path), a.out)
        elif a.cmd == 'office_stats': out(office_stats(a.path), a.out)
        elif a.cmd == 'office_write':
            with open(a.payload, encoding='utf-8') as f:
                payload = json.load(f)
            out(office_write(a.path, payload), a.out)
        elif a.cmd == 'search': out(web_search(a.query, a.n, a.mode, a.engine), a.out)
        elif a.cmd == 'fetch': out(web_fetch(a.url), a.out)
        elif a.cmd == 'remember': out(remember(a.text), a.out)
        elif a.cmd == 'recall': out(recall(a.query), a.out)
    except Exception as e:
        fail(e, getattr(a, 'out', None))


if __name__ == '__main__':
    main()
