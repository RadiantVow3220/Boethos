import fs from 'node:fs';
const rows=fs.readFileSync('D:/AI/boethos/train/data/tool_choice_seed.jsonl','utf8').split('\n').filter(Boolean);
const val=rows.filter((_,i)=>i%10===0);
const train=rows.filter((_,i)=>i%10!==0);
fs.writeFileSync('D:/AI/boethos/train/data/tool_choice_val.jsonl',val.join('\n')+'\n');
fs.writeFileSync('D:/AI/boethos/train/data/tool_choice_train.jsonl',train.join('\n')+'\n');
console.log('train',train.length,'val',val.length);
