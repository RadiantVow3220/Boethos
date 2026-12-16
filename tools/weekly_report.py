#!/usr/bin/env python
# weekly_report.py - 生成最近 N 天的工作周报（.docx 或 .md）。
# 数据源：D:\AI\Outputs 新文件、logs\llm-usage.jsonl 用量、boethos\shots 运行 trace。
import argparse
import json
import os
import sys
from datetime import datetime, timedelta, timezone

OUTPUTS = r'D:\AI\Outputs'
USAGE = r'D:\AI\logs\llm-usage.jsonl'
SHOTS = r'D:\AI\boethos\shots'


def collect(days):
    since = datetime.now(timezone.utc) - timedelta(days=days)
    files = []
    if os.path.isdir(OUTPUTS):
        for name in os.listdir(OUTPUTS):
            p = os.path.join(OUTPUTS, name)
            if not os.path.isfile(p):
                continue
            m = datetime.fromtimestamp(os.path.getmtime(p), timezone.utc)
            if m >= since:
                files.append({'name': name, 'size': os.path.getsize(p), 'mtime': m.isoformat()})
    files.sort(key=lambda x: x['mtime'], reverse=True)

    calls = cost = 0
    by_task = {}
    if os.path.exists(USAGE):
        with open(USAGE, encoding='utf-8') as f:
            for line in f:
                try:
                    o = json.loads(line)
                except Exception:
                    continue
                ts = o.get('ts')
                if not ts:
                    continue
                try:
                    t = datetime.fromisoformat(ts.replace('Z', '+00:00'))
                except Exception:
                    continue
                if t < since:
                    continue
                calls += 1
                cost += float(o.get('costCny') or 0)
                task = o.get('task') or 'unknown'
                by_task[task] = by_task.get(task, 0) + 1

    traces = []
    if os.path.isdir(SHOTS):
        for name in os.listdir(SHOTS):
            if not (name.startswith('boethos-') and name.endswith('.jsonl')):
                continue
            p = os.path.join(SHOTS, name)
            m = datetime.fromtimestamp(os.path.getmtime(p), timezone.utc)
            if m >= since:
                with open(p, encoding='utf-8') as f:
                    steps = sum(1 for _ in f if _.strip())
                traces.append({'name': name, 'steps': steps, 'mtime': m.isoformat()})
    traces.sort(key=lambda x: x['mtime'], reverse=True)

    return {'since': since.isoformat(), 'files': files, 'calls': calls, 'costCny': round(cost, 2),
            'byTask': by_task, 'traces': traces}


def to_markdown(d):
    lines = ['# 周报', '']
    lines.append(f'统计区间：{d["since"]} 起，近 {days} 天。')
    lines.append('')
    lines.append('## 产出')
    if d['files']:
        for f in d['files'][:20]:
            lines.append(f'- {f["name"]}（{f["size"] // 1024} KB）')
    else:
        lines.append('- 没有新文件')
    lines.append('')
    lines.append('## API 用量')
    lines.append(f'- 调用 {d["calls"]} 次，估算花费 ¥{d["costCny"]}')
    for k, v in sorted(d['byTask'].items(), key=lambda kv: -kv[1]):
        lines.append(f'- {k}: {v} 次')
    lines.append('')
    lines.append('## boethos 运行')
    if d['traces']:
        for t in d['traces'][:10]:
            lines.append(f'- {t["name"]}（{t["steps"]} 步）')
    else:
        lines.append('- 没有运行记录')
    return '\n'.join(lines)


def to_docx(md, path):
    from docx import Document
    doc = Document()
    for raw in md.split('\n'):
        line = raw.strip()
        if not line:
            continue
        if line.startswith('### '):
            doc.add_heading(line[4:], level=3)
        elif line.startswith('## '):
            doc.add_heading(line[3:], level=2)
        elif line.startswith('# '):
            doc.add_heading(line[2:], level=1)
        elif line.startswith('- '):
            doc.add_paragraph(line[2:], style='List Bullet')
        else:
            doc.add_paragraph(line)
    doc.save(path)


def main():
    global days
    ap = argparse.ArgumentParser()
    ap.add_argument('--days', type=int, default=7)
    ap.add_argument('--out', required=True)
    ap.add_argument('--json-out', default='')
    a = ap.parse_args()
    days = a.days
    d = collect(a.days)
    md = to_markdown(d)
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    if a.out.lower().endswith('.docx'):
        to_docx(md, a.out)
    else:
        with open(a.out, 'w', encoding='utf-8') as f:
            f.write(md + '\n')
    summary = {'ok': True, 'out': a.out, 'files': len(d['files']),
               'calls': d['calls'], 'costCny': d['costCny'],
               'traces': len(d['traces'])}
    if a.json_out:
        with open(a.json_out, 'w', encoding='utf-8') as f:
            json.dump(summary, f, ensure_ascii=False)
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == '__main__':
    main()
