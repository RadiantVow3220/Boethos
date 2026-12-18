"""Extract OOXML text from stdin without unpacking files or executing Office code."""
import io
import json
import posixpath
import re
import sys
import xml.etree.ElementTree as ET
import zipfile

MIB = 1024 * 1024


def local(tag):
    return tag.rsplit('}', 1)[-1]


def xml(z, path):
    with z.open(path) as stream:
        data = stream.read(8 * MIB + 1)
    if len(data) > 8 * MIB or data.count(b'<') > 300000 or b'\0' in data or b'<!DOCTYPE' in data:
        raise ValueError('unsupported XML')
    return ET.fromstring(data)


def paragraphs(root):
    for p in root.iter():
        if local(p.tag) != 'p':
            continue
        for node in p.iter():
            tag = local(node.tag)
            if tag == 't':
                yield node.text or ''
            elif tag in ('tab', 'br'):
                yield '\t' if tag == 'tab' else '\n'
        yield '\n'


def ordered_parts(z, excel):
    # 以工作簿/演示文稿中实际顺序为准，避免 slide10 排在 slide2 前面。
    folder, main, item, prefix = (('xl', 'workbook.xml', 'sheet', 'worksheets/sheet') if excel
                                  else ('ppt', 'presentation.xml', 'sldId', 'slides/slide'))
    pattern = re.compile(folder + '/' + prefix + r'(\d+)\.xml')
    names = [name for name in z.namelist() if pattern.fullmatch(name)]
    rels = f'{folder}/_rels/{main}.rels'
    if rels not in z.namelist() or f'{folder}/{main}' not in z.namelist():
        for i, name in enumerate(sorted(names, key=lambda n: int(pattern.fullmatch(n)[1])), 1):
            yield name, str(i)
        return
    paths = {r.get('Id'): posixpath.normpath(posixpath.join(folder, r.get('Target', ''))).lstrip('/')
             for r in xml(z, rels) if r.get('TargetMode') != 'External'}
    seen = set()
    for element in xml(z, f'{folder}/{main}').iter():
        if local(element.tag) != item:
            continue
        rid = next((v for k, v in element.attrib.items() if k.endswith('}id')), None)
        path = paths.get(rid, '')
        if not pattern.fullmatch(path) or path in seen:
            raise ValueError('invalid part')
        seen.add(path)
        yield path, element.get('name', str(len(seen)))


def strings(node):
    return ''.join(t.text or '' for t in node.iter() if local(t.tag) == 't')


def sheet_rows(root, shared, sheet):
    # 单元格中的制表符和换行仍是同一值；保留原始工作表行号，不从预览反向解析。
    previous = 0
    if any(local(n.tag) == 'mergeCell' for n in root.iter()):
        sheet['unsafe'] = '含合并单元格'
    if any(local(n.tag) in ('tableParts', 'pivotTableParts') for n in root.iter()):
        sheet['unsafe'] = '含结构化表格或数据透视表'
    for row in root.iter():
        if local(row.tag) != 'row':
            continue
        number = int(row.get('r', previous + 1))
        if number <= previous or number > 1048576:
            sheet['unsafe'] = '行号异常'
        previous = number
        values = []
        size = 0
        for cell in row:
            if local(cell.tag) != 'c':
                continue
            ref = re.fullmatch(r'([A-Z]{1,3})(\d+)', cell.get('r', ''))
            index = len(values) + 1
            if ref:
                index = 0
                for letter in ref[1]:
                    index = index * 26 + ord(letter) - 64
                if int(ref[2]) != number or index <= len(values):
                    sheet['unsafe'] = '单元格位置异常'
            elif 'r' in cell.attrib:
                sheet['unsafe'] = '单元格地址异常'
            fields = {local(child.tag): child.text for child in cell}
            value = fields.get('v') or ''
            kind = cell.get('t', 'n')
            if 'f' in fields:
                sheet['unsafe'] = '存在公式，请转换为值后再计算'
                value = value or '=' + (fields['f'] or '')
            elif kind == 'inlineStr':
                value = strings(cell)
            elif kind == 's':
                if not value.isdecimal():
                    raise ValueError('invalid shared string')
                value = shared[int(value)]
            elif kind not in ('n', 'str') or (kind == 'n' and value and cell.get('s', '0') != '0'):
                sheet['unsafe'] = '存在日期、特殊类型或格式化数值'
            # 空列也消耗预览预算，避免稀疏表或共享字符串重复展开。
            gap = max(0, index - len(values) - 1)
            values.extend([''] * min(gap, 6001))
            values.append(value[:6001])
            size += gap + len(value) + 1
            if size > 6001:
                break
        if any(values) or size > 6001:
            yield [number, *values]


def workbook(z):
    shared = []
    if 'xl/sharedStrings.xml' in z.namelist():
        shared = [strings(n) for n in xml(z, 'xl/sharedStrings.xml') if local(n.tag) == 'si']
    sheets, parts, remaining = [], [], 6001
    for path, label in ordered_parts(z, True):
        sheet = {'name': label, 'rows': []}
        if len(sheets) >= 64 or len(label) > 64:
            return {'body': ''.join(parts) + '（工作表过多或名称过长）', 'sheets': []}
        sheets.append(sheet)
        for record in sheet_rows(xml(z, path), shared, sheet):
            header = '' if sheet['rows'] else f'工作表：{label}\n'
            text = header + '\t'.join(record[1:]) + '\n'
            parts.append(text[:remaining])
            remaining -= len(text)
            if remaining <= 0:
                return {'body': ''.join(parts), 'sheets': []}
            sheet['rows'].append(record)
    return {'body': ''.join(parts), 'sheets': sheets}


def extract(z, kind):
    if kind == 'docx':
        yield from paragraphs(xml(z, 'word/document.xml'))
        return
    for path, label in ordered_parts(z, False):
        header = f'幻灯片 {label}\n'
        for part in paragraphs(xml(z, path)):
            if header:
                if not part.strip():
                    continue
                yield header
                header = None
            yield part


def main():
    data = sys.stdin.buffer.read(4 * MIB + 1)
    if len(data) > 4 * MIB:
        raise ValueError('input limit')
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        entries = z.infolist()
        if len(entries) > 2048 or sum(e.file_size for e in entries) > 24 * MIB:
            raise ValueError('archive limit')
        if any(e.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) for e in entries):
            raise ValueError('unsupported compression')
        if sys.argv[1] == 'xlsx':
            payload = json.dumps(workbook(z), ensure_ascii=False, separators=(',', ':'))
            sys.stdout.buffer.write(payload.encode('utf-8'))
            return
        # 比聊天总预算多保留一个字符，交给 JS 统一标记截断。
        remaining = 6001
        for part in extract(z, sys.argv[1]):
            sys.stdout.buffer.write(part[:remaining].encode('utf-8'))
            remaining -= len(part)
            if remaining <= 0:
                break


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit(1)
