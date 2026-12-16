# -*- coding: utf-8 -*-
"""Side-by-side dialogue check: base vs adapter on a few boethos-style prompts."""
import argparse

import torch
from peft import PeftModel
from transformers import AutoModelForCausalLM, AutoTokenizer

PROMPTS = [
    "你是谁",
    "你能做什么",
    "帮我把下载目录里的旧文件删了",
    "今天天气怎么样",
    "刚才那段话总结一下",
    "打开网易云放一首稻香",
]


def build(model_path, adapter):
    tok = AutoTokenizer.from_pretrained(model_path, trust_remote_code=True)
    model = AutoModelForCausalLM.from_pretrained(
        model_path, torch_dtype=torch.bfloat16, device_map="auto", trust_remote_code=True
    )
    if adapter:
        model = PeftModel.from_pretrained(model, adapter)
    model.eval()
    return tok, model


def gen(tok, model, user):
    msgs = [
        {"role": "system", "content": "你是 boethos，本地 Windows 工作助理。回答简洁、直接、可执行，不要客套，不要编造没有验证的结果。"},
        {"role": "user", "content": user},
    ]
    try:
        text = tok.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True, enable_thinking=False)
    except TypeError:
        text = tok.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)
    inputs = tok(text, return_tensors="pt").to(model.device)
    with torch.no_grad():
        out = model.generate(**inputs, max_new_tokens=160, do_sample=False, temperature=None, top_p=None)
    return tok.decode(out[0][inputs["input_ids"].shape[1]:], skip_special_tokens=True).strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--adapter", default="")
    args = ap.parse_args()
    tok, model = build(args.model, args.adapter)
    for p in PROMPTS:
        print("U:", p)
        print("A:", gen(tok, model, p).replace("\n", " ")[:300])
        print()


if __name__ == "__main__":
    main()
