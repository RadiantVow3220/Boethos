// 单工作簿、单张明细表、等值条件交集。只处理能完整解释的问题，不从预览或模型回复中提取数字。
const operation = /合计|总计|总和|之和|求和|加总|计数|行数|记录数|笔数|多少(?:行|条|笔)|几(?:行|条|笔)/;
const sumEnd = /(?:的)?(?:合计|总计|总和|之和|求和|加总)$/;
const formatEnd = /[，,。？?；;\s]*(?:只|仅)(?:输出|返回|给出)(?:合计的?|结果的?)?(整数|数字|数值|结果)$/;
const countEnd = /(?:的)?(?:有|共|共有)?(?:行数|记录数|笔数|计数|(?:多少|几)(?:行|条|笔)(?:记录|数据)?|记录有多少条)$/;
const quote = s => s.trim().replace(/^(?:“([^”]*)”|「([^」]*)」|"([^"]*)"|'([^']*)')$/, (_,a,b,c,d) => a ?? b ?? c ?? d);

function fail(reason) {
  return {failed:true, answer:'无法精确计算：' + reason, summary:reason};
}

function selectSheet(question, sheets) {
  const m = question.match(/^(?:只用|只看|使用|在|从|按|根据)?\s*工作表\s*(“[^”]+”|「[^」]+」|"[^"]+"|'[^']+')(?:中|里面|里)?的?[，,\s]*/)
    || question.match(/^(?:只用|只看|使用|在|从|按|根据)?\s*(“[^”]+”|「[^」]+」|"[^"]+"|'[^']+'|[^，,。？?\s]+?)\s*(?:工作表|表)(?:中|里面|里)?的?[，,\s]*/);
  if (!m) return sheets.length === 1 ? {sheet:sheets[0], rest:question} : null;
  const found = sheets.filter(s => s.name === quote(m[1]));
  return found.length === 1 ? {sheet:found[0], rest:question.slice(m[0].length)} : null;
}

function parseQuery(text, headers, data) {
  // 先取出操作及其目标列，剩下的条件必须逐个完整匹配，不能忽略未识别的片段。
  let target = -1;
  let prefix;
  if (countEnd.test(text)) {
    // “所有记录数”不能把“所有”里的“有”误当成 countEnd 的可选前缀。
    const all = /^(?:全部|所有)(?:的)?/.exec(text);
    prefix = all && countEnd.test(text.slice(all[0].length)) ? text.slice(all[0].length).replace(countEnd,'') : text.replace(countEnd,'');
  } else {
    const columns = [];
    const body = text.replace(sumEnd,'').trim();
    for (const [i,name] of headers.entries()) {
      const labels = [name, `“${name}”`, `"${name}"`, `「${name}」`];
      for (const label of [...labels, ...labels.map(label => label+'列')]) {
        if (!body.endsWith(label)) continue;
        const before = body.slice(0,-label.length).trim();
        if (body === text && !/(?:求和|加总|合计|总计)$/.test(before)) continue;
        if (before && !/(?:的|[，,]|求和|加总|合计|总计|求)$/.test(before)) continue;
        columns.push({i, before});
      }
    }
    if (columns.length !== 1) return null;
    target = columns[0].i;
    prefix = columns[0].before.replace(/(?:求和|加总|合计|总计|求)$/,'');
  }
  prefix = prefix.trim().replace(/(?:的|[，,])$/, '').trim();
  const filters = new Map();
  if (/^(?:全部|所有)(?:行|记录|数据)?$/.test(prefix)) prefix = '';
  for (const clause of prefix ? prefix.split(/并且|且|并|以及|和|[，,]/) : []) {
    const term = clause.trim();
    const named = term.match(/^(.+?)\s*(?:等于|为|是|=|：|:)\s*(.+)$/);
    const value = quote(named ? named[2] : term);
    if (!value || /[<>=≠≥≤！!？?。；;]|或者|或|不等于|大于|小于|不含|排除|不为|不是|包含/.test(term.replace(/=/,''))) return null;
    const candidates = [];
    for (const [i,name] of headers.entries()) {
      if (named && name !== quote(named[1])) continue;
      if (data.some(row => row[i+1] === value)) candidates.push(i);
    }
    if (candidates.length !== 1 || filters.has(candidates[0])) return null;
    filters.set(candidates[0], value);
  }
  return {target, filters};
}

function decimalSum(values) {
  const scale = Math.max(0, ...values.map(s => s.split('.')[1]?.length || 0));
  const total = values.reduce((acc, value) => {
    const [whole, fraction = ''] = value.split('.');
    return acc + BigInt(whole + fraction.padEnd(scale,'0'));
  }, 0n);
  if (!scale) return String(total);
  const digits = (total < 0n ? -total : total).toString().padStart(scale+1,'0');
  const fraction = digits.slice(-scale).replace(/0+$/,'');
  return (total < 0n ? '-' : '') + digits.slice(0,-scale) + (fraction ? '.'+fraction : '');
}

export function exactSheetAnswer(goal, parsed) {
  if (!parsed?.items?.some(f => /\.xlsx$/i.test(f.name))) return null;
  const raw = String(goal || '').trim();
  if (!operation.test(raw)) return null;
  if (raw.length > 512 || parsed.items.length !== 1) return fail('请仅上传一个工作簿并简述一个计算问题。');
  if (parsed.items[0].truncated || !parsed.sheets?.length) return fail('工作簿已截断或无法取得完整表格，请缩小数据范围。');
  const prompt = raw.replace(/[。.!！?？]+$/,'').replace(/^(?:请)?(?:帮我)?(?:统计|计算)?\s*/,'');
  const q = prompt.replace(formatEnd,'').replace(/[。？?]+$/,'').replace(/(?:是|为)?多少$/,'').trim();
  const selected = selectSheet(q,parsed.sheets);
  if (!selected) return fail('请明确指定一个工作表，例如“实收”表。');
  const {sheet,rest} = selected;
  if (sheet.unsafe) return fail(`工作表“${sheet.name}”${sheet.unsafe}。`);
  if (sheet.rows.length < 2) return fail('工作表缺少表头或数据行。');
  const [head,...data] = sheet.rows;
  const headers = head.slice(1).map(s=>s.trim());
  if (headers.some(s=>!s || s.length>80) || headers.length>128 || new Set(headers).size !== headers.length || data.some(row=>row.length > head.length)) {
    return fail('请使用单行、完整且不重复的表头。');
  }
  if (data.some(row => row.slice(1).some(s => /^(?:合计|总计|小计|总和|累计)$/.test(s.trim())))) return fail('请移除已有的合计行，仅保留明细。');
  const query = parseQuery(rest.trim(),headers,data);
  if (!query) return fail('无法唯一确定计算条件，请按“表名表，列名=值且列名=值的数值列合计”或“列名=值的记录数”提问。');
  const {target,filters} = query;
  const rows = data.filter(row => [...filters].every(([col,val])=>row[col+1] === val));
  const lines = rows.slice(0,8).map(row=>row[0]).join('、') + (rows.length>8?'…':'');
  const source = `${sheet.name} · 匹配 ${rows.length} 行` + (lines ? `（第 ${lines} 行）` : '');
  if (target < 0) return {answer:String(rows.length), summary:source};
  const values = rows.map(row => (row[target+1] || '').trim());
  const bad = values.findIndex(v=>!/^[-+]?\d{1,32}(?:\.\d{1,12})?$/.test(v));
  if (bad !== -1) return fail(`${sheet.name} 第 ${rows[bad][0]} 行的“${headers[target]}”不是有效的十进制数。`);
  const answer = decimalSum(values);
  if (prompt.match(formatEnd)?.[1] === '整数' && answer.includes('.')) return fail('合计不是整数，请明确是否以及如何取整。');
  const expr = values.join(' + ');
  return {answer, summary:`${source} · ${headers[target]}：${expr && expr.length<=80 ? expr+' = ' : '合计 '}${answer}`};
}
