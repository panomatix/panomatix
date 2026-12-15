"""Vectors of the meaning texts, computed once on a computer, kept in vectors/meaning-vectors.json.

    npm run meaning-vectors          (from website/; needs: pip install tokenizers onnxruntime numpy)

The site only reads that file (no model, no dependency on the server): the analysis of a sign compares the
meaning of two signs by the angle between their vectors, so "Tunnel" and "Hinweissignal Tunnel 500 m" are close.
Light on purpose: a small multilingual model (paraphrase-multilingual-MiniLM-L12-v2, Apache 2.0, UKP Lab,
Germany), its 8-bit version (~120 MB, downloaded once into ~/.cache/panomatix-embed), 4 CPU threads, only the
texts that have no vector yet, vectors in 8 bits (384 bytes a text).
"""
import base64
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

BASE = "https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2/resolve/main"
CACHE = Path.home() / ".cache" / "panomatix-embed"
OUT = Path(__file__).resolve().parent.parent / "vectors" / "meaning-vectors.json"
MODEL = "paraphrase-multilingual-MiniLM-L12-v2"


def key(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:12]


def fetch(name: str, dest: str) -> Path:
    path = CACHE / dest
    if not path.exists():
        CACHE.mkdir(parents=True, exist_ok=True)
        print(f"downloading {name} …", file=sys.stderr)
        # a generic client name: nothing about the user or the project is sent
        req = urllib.request.Request(f"{BASE}/{name}", headers={"User-Agent": "embed-script"})
        with urllib.request.urlopen(req) as r, open(path.with_suffix(".part"), "wb") as f:
            while chunk := r.read(1 << 20):
                f.write(chunk)
        path.with_suffix(".part").rename(path)
    return path


def main() -> None:
    texts = json.load(sys.stdin)
    have = json.loads(OUT.read_text("utf-8"))["vectors"] if OUT.exists() else {}
    todo = sorted({t for t in texts if key(t) not in have}, key=len)
    print(f"{len(texts)} texts, {len(todo)} without a vector", file=sys.stderr)
    if todo:
        tok = Tokenizer.from_file(str(fetch("tokenizer.json", "tokenizer.json")))
        tok.enable_truncation(max_length=64)
        tok.enable_padding()
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 4
        session = ort.InferenceSession(str(fetch("onnx/model_quantized.onnx", "model_quantized.onnx")), opts, providers=["CPUExecutionProvider"])
        wanted = {i.name for i in session.get_inputs()}
        for start in range(0, len(todo), 64):
            batch = todo[start:start + 64]
            enc = tok.encode_batch(batch)
            feed = {"input_ids": np.array([e.ids for e in enc], dtype=np.int64), "attention_mask": np.array([e.attention_mask for e in enc], dtype=np.int64)}
            if "token_type_ids" in wanted:
                feed["token_type_ids"] = np.zeros_like(feed["input_ids"])
            hidden = session.run(None, feed)[0]
            mask = feed["attention_mask"][..., None].astype(np.float32)
            vec = (hidden * mask).sum(1) / np.maximum(mask.sum(1), 1e-9)
            vec /= np.maximum(np.linalg.norm(vec, axis=1, keepdims=True), 1e-9)
            for text, v in zip(batch, vec):
                have[key(text)] = base64.b64encode(np.round(v * 127).astype(np.int8).tobytes()).decode("ascii")
            if (start // 64) % 20 == 0:
                print(f"  {min(start + 64, len(todo))}/{len(todo)}", file=sys.stderr)
    OUT.parent.mkdir(exist_ok=True)
    tmp = OUT.with_suffix(".tmp")
    tmp.write_text(json.dumps({"model": MODEL, "dim": 384, "vectors": have}, separators=(",", ":")), "utf-8")
    tmp.replace(OUT)
    print(f"{len(have)} vectors in {OUT} ({OUT.stat().st_size // 1024} KB)", file=sys.stderr)


main()
