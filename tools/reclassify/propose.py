"""Step 3 — proposals (CPU; uses the GPU through torch when present for the similarity search).

From the live database, the visual fingerprints (embed.py), the Florence-2 analysis (signs_by_country/)
and the official texts (texts.py), write work/changeset.json:

  merge     an OTHER sign that shows the same sign as another OTHER: its national signs move to the OTHER
            with the lowest number (the reference for classification), into the design with the same labels;
  attach    an OTHER sign that is in fact a Convention sign (often an additional panel, category H): its
            national signs move to that Convention sign, into the design with the same labels;
  describe  empty description fields filled with the official national texts (original language + English).

Every merge/attach carries a confidence and "auto": true only when the pictures are almost identical AND
Florence-2 agrees (shape, colours, text read on the sign, category). The rest waits for review (review.py).

    python propose.py [--auto 0.975] [--review 0.92] [--text-model BAAI/bge-small-en-v1.5]
"""
from __future__ import annotations

import argparse
import difflib
import json
import re
from collections import Counter, defaultdict
from datetime import datetime, timezone

import numpy as np

from common import (SITE, WORK, Unit, all_units, florence_for, load_export, load_florence, load_versions, sort_key,
                    write_json)

LETTERS_OK = {"SD"}  # an unclassified sign may join any category


# --- what Florence-2 and the data say about a national sign ---------------------------------------------

def _has_prohibition_bar(u: Unit, fl: dict | None, tags: set[str], summary_l: str) -> bool | None:
    if u.labels.get("prohibition_bar") == "with-bar":
        return True
    if "pictogram:prohibition_bar" in tags or any("bar_diagonal" in t for t in tags) or "prohibition bar" in summary_l:
        return True
    if u.labels.get("prohibition_bar") == "without-bar":
        return False
    if fl is not None:
        return False
    return None


def florence_description(fl: dict | None, *, strip_style: bool = False) -> str:
    """Clean Florence-2 natural-language caption + pictograms for semantic comparison."""
    if not fl:
        return ""
    d = fl.get("description") or {}
    cap = (d.get("ai_caption") or "").strip()
    cap = re.sub(r"^(?:the image shows|this image shows|a picture of)\s+", "", cap, flags=re.I)
    cap = re.sub(r",?\s*(?:set )?against a white background\.?", "", cap, flags=re.I).strip(" .")
    if strip_style and cap:
        cap = re.sub(
            r"\b(?:red|yellow|blue|white|black|green|orange|brown|grey|gray|amber|pink|purple|"
            r"circular|circle|triangular|triangle|diamond|square|rectangular|rectangle|octagonal|octagon|"
            r"road|traffic|street|sign|signs|background|border|frame|and|with|a|an|the|on|it|in)\b",
            " ", cap, flags=re.I,
        )
        cap = re.sub(r"\s+", " ", cap).strip(" ,.;:")
    labels = fl.get("labels") or {}
    pics = ", ".join(p.replace("_", " ") for p in (labels.get("pictograms") or []) if p != "prohibition_bar")
    parts = [p for p in (cap, f"pictograms: {pics}" if pics else "") if p]
    return "; ".join(parts)


def signature(u: Unit, fl: dict | None) -> dict:
    labels = (fl or {}).get("labels") or {}
    colors = labels.get("colors") or {}
    measured = colors.get("measured") or {}
    desc = (fl or {}).get("description") or {}
    summary = desc.get("summary") or ""
    shape = u.labels.get("shape") or labels.get("shape")
    bg = u.labels.get("background_color") or colors.get("background") or measured.get("background")
    border = u.labels.get("border_color") or colors.get("border") or measured.get("border")
    ocr = desc.get("ai_ocr") or ""
    text = re.sub(r"[^0-9A-Z]", "", ocr.upper())
    tags = set((fl or {}).get("tags") or [])
    has_text = "has_text" in tags or "element:text" in tags
    non_latin = any(t.startswith("script:") and t != "script:latin" for t in tags)
    return {
        "shape": (shape or "").replace("-", "_") or None,
        "bg": bg or None,
        "border": border if border not in (None, "none") else None,
        "bar": _has_prohibition_bar(u, fl, tags, summary.lower()),
        "arrows": tuple(sorted(t for t in tags if t.startswith(("element:arrow_", "pictogram:arrow_")))),
        "numbers": tuple(sorted(t.split(":", 1)[1] for t in tags if t.startswith("number:"))),
        "text": text,
        "pictograms": tuple(sorted(labels.get("pictograms") or [])),
        "function": ((labels.get("function") or {}).get("vienna_category")),
        "fl_desc": florence_description(fl),
        "fl_subject": florence_description(fl, strip_style=True),
        # text on the sign that Florence-2 could not read (another script, or nothing read): it cannot vouch for it
        "text_unreadable": bool(fl) and has_text and (non_latin or not text),
    }


def same_text(a: str, b: str) -> float:
    if not a and not b:
        return 1.0
    if not a or not b:
        return 0.0
    return difflib.SequenceMatcher(None, a, b).ratio()


def compatible(sa: dict, sb: dict, *, strict: bool) -> tuple[bool, list[str]]:
    """Do two national signs agree on what Florence-2 / the data say? Returns (ok, reasons against)."""
    against = []
    for k in ("shape", "bg", "border"):
        if sa[k] and sb[k] and sa[k] != sb[k]:
            against.append(f"{k}: {sa[k]} ≠ {sb[k]}")
        elif strict and (not sa[k] or not sb[k]):
            against.append(f"{k} unknown")
    if sa["bar"] is not None and sb["bar"] is not None and sa["bar"] != sb["bar"]:
        against.append("prohibition bar differs")
    if sa["numbers"] and sb["numbers"] and sa["numbers"] != sb["numbers"]:
        against.append(f"numbers: {','.join(sa['numbers'])} ≠ {','.join(sb['numbers'])}")
    if strict and sa["arrows"] and sb["arrows"] and sa["arrows"] != sb["arrows"]:
        against.append("arrow directions differ")
    if strict and (sa["text_unreadable"] or sb["text_unreadable"]):
        against.append("text on the sign not readable by Florence-2")
    elif same_text(sa["text"], sb["text"]) < (0.8 if strict else 0.5):
        against.append(f"text: {sa['text'] or '∅'} ≠ {sb['text'] or '∅'}")
    if strict and sa["pictograms"] and sb["pictograms"] and sa["pictograms"] != sb["pictograms"]:
        against.append("pictograms differ")
    return not against, against


def norm_code(code: str) -> str:
    cc, _, c = code.partition(":")
    return f"{cc}:{re.sub(r'[^a-z0-9]', '', c.lower())}"


# --- official & Florence-2 descriptions: semantic comparison + polarity guard -----------------------

DESC_SAME = 0.82   # strong lexical/semantic match without conflicting modifiers or numbers
DESC_DIFF = 0.40   # descriptions point to different signs

CRITICAL_MODIFIERS = {
    "no", "not", "non", "end", "without", "except", "only", "ahead",
    "left", "right", "up", "down", "begin", "start", "minimum", "maximum",
    "two", "double", "triple",
}

FILLER = set("""
a an the of in on at for to from and or with by number add addon auxiliary supplementary additional panel plate plaque
tab tabs sign signs road traffic street marker board type version old new used official present since national mandatory warning
regulatory information informative prohibitory prohibition priority danger direction guide symbol shown
german french italian spanish japanese korean chinese british american canadian australian russian polish czech
slovak finnish swedish norwegian danish dutch belgian austrian swiss irish indonesian malaysian mexican brazilian
""".split())


def words(text: str | None) -> set[str]:
    """The words that carry the meaning: lower case, no filler, plural 's' dropped; values kept (500 m, 1.5)."""
    text = (text or "").lower()
    # sign numbers such as "1013-52" or "386.1-51" (a dash or a slash: "1.5 m" stays a value), and years
    text = re.sub(r"\b(?:no\.?\s*)?\d+(?:\.\d+)*(?:[-/]\d+(?:\.\d+)*[a-z]?)+\b", " ", text)
    text = re.sub(r"\b(?:19|20)\d\d\b", " ", text)
    out = set()
    for w in re.findall(r"[a-z]+|\d+(?:[.,]\d+)?", text):
        w = w.replace(",", ".")
        if w in FILLER or (len(w) < 2 and not w.isdigit()):
            continue
        out.add(w[:-1] if len(w) > 3 and w.endswith("s") and not w.endswith("ss") else w)
    return out


def has_conflict(a: str | None, b: str | None) -> bool:
    """True when numbers or critical qualifiers ('no', 'end', 'left'/'right'…) contradict each other."""
    wa, wb = words(a), words(b)
    if not wa or not wb:
        return False
    na, nb = {w for w in wa if w[0].isdigit()}, {w for w in wb if w[0].isdigit()}
    if (na or nb) and na != nb:
        return True
    return (wa & CRITICAL_MODIFIERS) != (wb & CRITICAL_MODIFIERS)


def desc_sim(a: str | None, b: str | None) -> float | None:
    """How much two English descriptions say the same thing (0–1), None when one is unknown."""
    wa, wb = words(a), words(b)
    if not wa or not wb:
        return None
    if has_conflict(a, b):
        return 0.0
    na, nb = {w for w in wa if w[0].isdigit()}, {w for w in wb if w[0].isdigit()}
    wa, wb = wa - na, wb - nb
    if not wa or not wb:
        return 1.0 if na and na == nb else None
    inter = len(wa & wb)
    return 0.65 * (inter / min(len(wa), len(wb))) + 0.35 * (inter / max(len(wa), len(wb)))


class TextEncoder:
    """Semantic encoder for official and Florence-2 English descriptions (via transformers, offline-safe)."""

    def __init__(self, model_name: str):
        self.model_name = model_name
        self.vecs: dict[str, np.ndarray] = {}
        self._model = None
        self._tok = None
        self._device = "cpu"
        if not model_name:
            return
        try:
            import torch
            from transformers import AutoModel, AutoTokenizer
            self._device = "cuda" if torch.cuda.is_available() else "cpu"
            print(f"Text encoder {model_name} on {self._device}")
            self._tok = AutoTokenizer.from_pretrained(model_name)
            self._model = AutoModel.from_pretrained(model_name).to(self._device).eval()
        except Exception as err:  # noqa: BLE001 — fallback to lexical similarity if offline or missing deps
            print(f"  (text encoder {model_name} unavailable: {err} — falling back to lexical similarity)")
            self._model = None

    @property
    def active(self) -> bool:
        return self._model is not None

    def encode(self, texts: list[str], batch: int = 256) -> dict[str, np.ndarray]:
        todo = sorted({t.strip() for t in texts if t and t.strip() and t.strip() not in self.vecs})
        if not todo or not self.active:
            return self.vecs
        import torch
        with torch.no_grad():
            for s in range(0, len(todo), batch):
                chunk = todo[s:s + batch]
                inp = self._tok(chunk, padding=True, truncation=True, max_length=128, return_tensors="pt").to(self._device)
                out = self._model(**inp)
                mask = inp["attention_mask"].unsqueeze(-1).float()
                emb = (out.last_hidden_state * mask).sum(dim=1) / mask.sum(dim=1).clamp(min=1e-9)
                emb = torch.nn.functional.normalize(emb.float(), dim=1).cpu().numpy().astype(np.float32)
                for txt, vec in zip(chunk, emb):
                    self.vecs[txt] = vec
        return self.vecs

    def sim(self, a: str | None, b: str | None) -> float | None:
        va = self.vecs.get((a or "").strip())
        vb = self.vecs.get((b or "").strip())
        if va is None or vb is None:
            return None
        return float(va @ vb)


def combined_desc_sim(a: str | None, b: str | None, enc: TextEncoder) -> float | None:
    """Combine polarity-checked lexical overlap with neural semantic similarity."""
    lex = desc_sim(a, b)
    if lex == 0.0 and has_conflict(a, b):
        return 0.0
    sem = enc.sim(a, b)
    if lex is None and sem is None:
        return None
    if sem is None:
        return lex
    if lex is None:
        return max(0.0, (sem - 0.45) / 0.55)
    if lex == 0.0 and sem < 0.72:
        return 0.0
    if sem >= 0.84:
        return max(lex, sem)
    return max(lex, (sem - 0.50) / 0.50)


def florence_desc_sim(sa: dict, sb: dict, enc: TextEncoder, *, cross_style: bool = False) -> float | None:
    """Similarity between two signs' Florence-2 descriptions (ai_caption + pictograms)."""
    key = "fl_subject" if cross_style else "fl_desc"
    a, b = sa.get(key), sb.get(key)
    if not a or not b:
        return None
    if has_conflict(sa.get("fl_desc"), sb.get("fl_desc")):
        return 0.0
    sem = enc.sim(a, b)
    lex = desc_sim(a, b)
    if sem is not None:
        if lex == 0.0 and sem < 0.70:
            return 0.0
        return sem if lex is None else max(sem, lex)
    return lex


def letters_ok(a: str, b: str) -> bool:
    return a == b or a in LETTERS_OK or b in LETTERS_OK


# --- similarity search ------------------------------------------------------------------------------

def load_vectors():
    data = np.load(WORK / "embeddings.npz")
    keys = [str(k) for k in data["keys"]]
    return keys, data["vectors"].astype(np.float32)


def top_k(queries: np.ndarray, base: np.ndarray, k: int, chunk: int = 2048):
    """For each query row: the k most similar base rows (indexes, similarities). Torch on GPU when present."""
    if not len(queries) or not len(base):
        return np.zeros((len(queries), 0), dtype=int), np.zeros((len(queries), 0), dtype=np.float32)
    try:
        import torch
        dev = "cuda" if torch.cuda.is_available() else "cpu"
        b = torch.from_numpy(base).to(dev)
        idx, sim = [], []
        for s in range(0, len(queries), chunk):
            q = torch.from_numpy(queries[s:s + chunk]).to(dev)
            v, i = torch.topk(q @ b.T, min(k, len(base)), dim=1)
            idx.append(i.cpu().numpy())
            sim.append(v.cpu().numpy())
        return np.concatenate(idx), np.concatenate(sim)
    except ImportError:
        idx, sim = [], []
        for s in range(0, len(queries), chunk):
            m = queries[s:s + chunk] @ base.T
            i = np.argsort(-m, axis=1)[:, :k]
            idx.append(i)
            sim.append(np.take_along_axis(m, i, axis=1))
        return np.concatenate(idx), np.concatenate(sim)


# --- pixel check: same drawing, not mirrored ------------------------------------------------------------

class Pixels:
    """Small renderings of the national sign pictures, to confirm that two pictures really are the same
    drawing (an arrow to the left and one to the right have close fingerprints)."""

    def __init__(self, units):
        from embed import picture_path, rasterize  # noqa: PLC0415
        from common import ImageIndex  # noqa: PLC0415
        self.rasterize, self.picture_path = rasterize, picture_path
        self.index = ImageIndex({u.country for u in units})
        self.cache: dict[str, np.ndarray | None] = {}

    def get(self, u: Unit):
        if u.key not in self.cache:
            path = self.picture_path(u, self.index)
            img = self.rasterize(path) if path else None
            self.cache[u.key] = None if img is None else np.asarray(img.resize((64, 64)), dtype=np.float32) / 255
        return self.cache[u.key]

    def same_drawing(self, a: Unit, b: Unit, tol: float = 0.05) -> tuple[bool, str]:
        pa, pb = self.get(a), self.get(b)
        if pa is None or pb is None:
            return False, "picture missing"
        diff = float(np.abs(pa - pb).mean())
        flipped = float(np.abs(pa - pb[:, ::-1]).mean())
        if flipped + 0.01 < diff:
            return False, "mirrored drawing"
        return diff <= tol, f"pixel difference {diff:.3f}"


class UnionFind:
    def __init__(self):
        self.parent = {}

    def find(self, x):
        self.parent.setdefault(x, x)
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[max(ra, rb, key=sort_key)] = min(ra, rb, key=sort_key)


def unit_ref(u: Unit) -> dict:
    return {"reference": u.reference, "loc": u.loc, "jur": u.jur, "country": u.country, "code": u.code, "codes": u.codes}


def design_for(entry: dict, labels: dict) -> int | None:
    """Index of the design of `entry` carrying the same shape and colours, if any."""
    keys = ("shape", "background_color", "border_color")
    for i, d in enumerate(entry["officialSign"]["designs"]):
        if all((d.get(k) or None) == (labels.get(k) or None) for k in keys):
            return i
    return None


# --- proposals ----------------------------------------------------------------------------------------

def _entry_en(entry: dict) -> str | None:
    name = ((entry.get("name") or {}).get("en") or "").strip()
    desc = ((entry.get("description") or {}).get("en") or "").strip()
    if name and desc and desc.lower() != name.lower():
        return f"{name}. {desc}"
    return name or desc or None


def _unit_en(units: list[Unit], entries: dict[str, dict], texts: dict, florence: dict[str, dict]) -> dict[str, str]:
    """Best English description for each unit: texts.json -> Florence-2 official_name/source -> entry name/desc."""
    out: dict[str, str] = {}
    for u in units:
        t = texts.get(u.key) or {}
        txt = (t.get("en") or (t.get("native") or {}).get("en") or "").strip()
        if not txt:
            fl = florence_for(u, florence) or {}
            d = fl.get("description") or {}
            txt = ((d.get("official_name") or {}).get("en") or d.get("source_description") or "").strip()
        if not txt:
            txt = _entry_en(entries.get(u.reference) or {}) or ""
        if txt:
            out[u.key] = txt
    return out


def _best_florence_sim(u_sig: dict, target_sigs: list[dict], target_text: str | None, enc: TextEncoder, *, cross_style: bool) -> float | None:
    """Compare u's Florence-2 description against target units' Florence-2 descriptions (or target text)."""
    sims = [s for s in (florence_desc_sim(u_sig, ts, enc, cross_style=cross_style) for ts in target_sigs) if s is not None]
    if sims:
        return max(sims)
    src = u_sig.get("fl_subject" if cross_style else "fl_desc")
    if src and target_text:
        return combined_desc_sim(src, target_text, enc)
    return None


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--auto", type=float, default=0.975, help="similarity above which a merge with full agreement is automatic")
    ap.add_argument("--review", type=float, default=0.92, help="similarity above which a pair is proposed for review")
    ap.add_argument("--attach-auto", type=float, default=0.95)
    ap.add_argument("--text-model", default="BAAI/bge-small-en-v1.5", help="HuggingFace text encoder for description comparison (empty to disable)")
    args = ap.parse_args()

    export = load_export()
    entries = {e["reference"]: e for e in export}
    versions = load_versions()
    units = all_units(export)
    florence = load_florence()
    sig = {u.key: signature(u, florence_for(u, florence)) for u in units}
    keys, vectors = load_vectors()
    pos = {k: i for i, k in enumerate(keys)}
    by_key = {u.key: u for u in units}
    ops: list[dict] = []
    texts_path = WORK / "texts.json"
    texts = {} if not texts_path.exists() else json.loads(texts_path.read_text("utf-8"))
    if not texts:
        print("  (no work/texts.json: Wikipedia/Commons captions missing — using database & Florence-2 descriptions)")
    en = _unit_en(units, entries, texts, florence)
    vienna_texts = {r: txt for r, e in entries.items() if not r.startswith("OTHER:") and (txt := _entry_en(e))}

    enc = TextEncoder(args.text_model)
    if enc.active:
        enc.encode(
            list(en.values())
            + list(vienna_texts.values())
            + [s["fl_desc"] for s in sig.values() if s["fl_desc"]]
            + [s["fl_subject"] for s in sig.values() if s["fl_subject"]]
        )

    # 1. duplicates among OTHER signs ------------------------------------------------------------------
    pixels = Pixels(units)
    others = [u for u in units if u.is_other and u.key in pos]
    o_pos = {u.key: i for i, u in enumerate(others)}
    o_vec = vectors[[pos[u.key] for u in others]]
    idx, sim = top_k(o_vec, o_vec, 16)
    auto_uf, review_pairs, seen_uv = UnionFind(), [], set()

    def eval_merge_candidate(u: Unit, v: Unit, s: float, *, allow_auto: bool, extra_reason: str = "") -> None:
        pair_key = (min(u.key, v.key), max(u.key, v.key))
        if pair_key in seen_uv:
            return
        seen_uv.add(pair_key)
        if not letters_ok(u.letter, v.letter):
            return
        ta, tb = sig[u.key], sig[v.key]
        ok, against = compatible(ta, tb, strict=True)
        if extra_reason:
            against.append(extra_reason)
        ds = combined_desc_sim(en.get(u.key), en.get(v.key), enc)
        fs = florence_desc_sim(ta, tb, enc)
        if ds is not None and ds < DESC_DIFF:
            # pictures alike, descriptions not: never automatic, and the reviewer sees both names
            ok = False
            against.append(f"descriptions differ ({ds:.2f}): «{en[u.key]}» / «{en[v.key]}»")
        if fs is not None and fs < 0.65:
            ok = False
            against.append(f"Florence-2 descriptions differ ({fs:.2f})")
        elif not ok and ds is not None and ds >= DESC_SAME and against == ["text on the sign not readable by Florence-2"] and (fs is None or fs >= 0.72):
            ok = True  # Florence-2 cannot read the text (another script), descriptions vouch for it
        # one country never uses two codes for the same sign: two codes of a country are two signs
        same_country_other_code = u.country == v.country and not ({norm_code(c) for c in u.codes} & {norm_code(c) for c in v.codes})
        if allow_auto and s >= args.auto and ok and not same_country_other_code:
            same, why = pixels.same_drawing(u, v)
            if same:
                auto_uf.union(u.reference, v.reference)
                return
            against.append(why)
        # clearly different readable texts ("100 m" / "200 m"): different signs, not even worth a look
        if not ta["text_unreadable"] and not tb["text_unreadable"] and (ta["text"] or tb["text"]) and same_text(ta["text"], tb["text"]) < 0.5:
            return
        if same_country_other_code:
            same, why = pixels.same_drawing(u, v, tol=0.02)  # only a copy of the very same picture is worth a look
            if not same:
                return
            against.append(f"same country, codes {u.code} / {v.code}")
        loose_ok, _ = compatible(ta, tb, strict=False)
        if loose_ok or (allow_auto and s >= args.auto):
            review_pairs.append((u, v, float(s), against, ds, fs))

    for i, u in enumerate(others):
        for j, s in zip(idx[i], sim[i]):
            v = others[j]
            if v.reference == u.reference or s < args.review or u.key >= v.key:
                continue
            eval_merge_candidate(u, v, float(s), allow_auto=True)

    # 1b. additional review-only candidates surfaced by description / Florence-2 similarity
    if enc.active and others:
        en_others = [u for u in others if (en.get(u.key) or "").strip() in enc.vecs]
        if en_others:
            e_vec = np.stack([enc.vecs[en[u.key].strip()] for u in en_others])
            e_idx, e_sim = top_k(e_vec, e_vec, 10)
            for i, u in enumerate(en_others):
                for j, es in zip(e_idx[i], e_sim[i]):
                    v = en_others[j]
                    if v.reference == u.reference or es < 0.84 or u.key >= v.key:
                        continue
                    vis = float(o_vec[o_pos[u.key]] @ o_vec[o_pos[v.key]])
                    if vis >= 0.78 and not has_conflict(en.get(u.key), en.get(v.key)):
                        eval_merge_candidate(u, v, vis, allow_auto=False, extra_reason=f"description match ({es:.2f})")

        fl_others = [u for u in others if sig[u.key]["fl_desc"] in enc.vecs]
        if fl_others:
            f_vec = np.stack([enc.vecs[sig[u.key]["fl_desc"]] for u in fl_others])
            f_idx, f_sim = top_k(f_vec, f_vec, 8)
            for i, u in enumerate(fl_others):
                for j, fs in zip(f_idx[i], f_sim[i]):
                    v = fl_others[j]
                    if v.reference == u.reference or fs < 0.88 or u.key >= v.key:
                        continue
                    vis = float(o_vec[o_pos[u.key]] @ o_vec[o_pos[v.key]])
                    if vis >= 0.84 and not has_conflict(sig[u.key]["fl_desc"], sig[v.key]["fl_desc"]):
                        eval_merge_candidate(u, v, vis, allow_auto=False, extra_reason=f"Florence-2 match ({fs:.2f})")

    groups = defaultdict(set)
    for ref in list(auto_uf.parent):
        groups[auto_uf.find(ref)].add(ref)
    for target, refs in groups.items():
        for ref in sorted(refs - {target}, key=sort_key):
            moved = [u for u in units if u.reference == ref]
            first_en = lambda r: next((en.get(w.key) for w in units if w.reference == r and en.get(w.key)), None)  # noqa: E731
            ops.append({
                "type": "merge", "auto": True, "confidence": 1.0, "from": ref, "into": target,
                "from_en": first_en(ref), "into_en": first_en(target),
                "reason": "same picture (near-identical fingerprint, pixel check) and Florence-2 agrees on shape, colours and description;"
                          " text read on the sign, or the descriptions, match",
                "units": [{**unit_ref(u), "design": design_for(entries[target], u.labels), "labels": u.labels} for u in moved],
            })
    auto_refs = {r for refs in groups.values() for r in refs}
    seen = set()
    for u, v, s, against, ds, fs in sorted(review_pairs, key=lambda p: (max(p[4] or 0, p[5] or 0) < DESC_SAME, -p[2])):
        a, b = sorted((u.reference, v.reference), key=sort_key)
        if (a, b) in seen or (a in auto_refs and b in auto_refs and auto_uf.find(a) == auto_uf.find(b)):
            continue
        seen.add((a, b))
        moved = [w for w in units if w.reference == b]
        ea, eb = (en.get(u.key), en.get(v.key)) if u.reference == a else (en.get(v.key), en.get(u.key))
        ops.append({
            "type": "merge", "auto": False, "confidence": round(s, 4), "from": b, "into": a,
            "text_match": None if ds is None else round(ds, 2),
            "florence_match": None if fs is None else round(fs, 2),
            "from_en": eb, "into_en": ea,
            "reason": "similar pictures"
                      + ("; descriptions match" if ds is not None and ds >= DESC_SAME else "")
                      + ("; Florence-2 descriptions match" if fs is not None and fs >= 0.85 else "")
                      + (f"; to check: {', '.join(against)}" if against else ""),
            "units": [{**unit_ref(w), "design": design_for(entries[a], w.labels), "labels": w.labels} for w in moved],
        })

    # 2. OTHER signs that are Convention signs ----------------------------------------------------------
    vienna_units = [u for u in units if not u.is_other and u.key in pos and u.loc.startswith("d")]
    official = [(k, k.split("|", 1)[1]) for k in keys if k.startswith("VIENNA|")]
    base_keys = [u.key for u in vienna_units] + [k for k, _ in official]
    base_ref = [u.reference for u in vienna_units] + [f"VIENNA:{re.match(r'.*/([A-H]-\d{2}\.\d+)', '/' + f).group(1)}" for _, f in official]
    base = vectors[[pos[k] for k in base_keys]]
    vienna_sig_by_ref = defaultdict(list)
    for w in vienna_units:
        vienna_sig_by_ref[w.reference].append(sig[w.key])
    merged_away = {op["from"] for op in ops if op["type"] == "merge" and op["auto"]}
    candidates = [u for u in others if u.reference not in merged_away]
    attached_refs: set[str] = set()
    if candidates and len(base):
        q = vectors[[pos[u.key] for u in candidates]]
        nidx, nsim = top_k(q, base, 10)
        per_sign = defaultdict(list)
        for i, u in enumerate(candidates):
            votes = Counter(base_ref[j] for j in nidx[i])
            if not votes:
                continue
            best, n = votes.most_common(1)[0]
            sims = [float(s) for j, s in zip(nidx[i], nsim[i]) if base_ref[j] == best]
            per_sign[u.reference].append((u, best, n / len(nidx[i]), float(np.mean(sims))))
        for ref, rows in per_sign.items():
            bests = Counter(b for _, b, _, _ in rows)
            target, _ = bests.most_common(1)[0]
            rows = [r for r in rows if r[1] == target]
            share = float(np.mean([r[2] for r in rows]))
            score = float(np.mean([r[3] for r in rows]))
            if score < args.review or share < 0.5:
                continue
            t_entry = entries.get(target)
            if not t_entry:
                continue
            src_letter = entries[ref]["category"].split("-")[-1]
            dst_letter = t_entry["category"].split("-")[-1]
            dests = [design_for(t_entry, u.labels) for u, *_ in rows]
            vienna_sig = vienna_sig_by_ref[target]
            agree = all(any(compatible(sig[u.key], vs, strict=False)[0] for vs in vienna_sig) for u, *_ in rows) if vienna_sig else False
            vname = (t_entry.get("name") or {}).get("en")
            vtext = vienna_texts.get(target) or vname
            sims_en = [d for d in (combined_desc_sim(en.get(u.key), vtext, enc) for u, *_ in rows) if d is not None]
            ds = max(sims_en) if sims_en else None
            sims_fl = [f for f in (_best_florence_sim(sig[u.key], vienna_sig, vtext, enc, cross_style=True) for u, *_ in rows) if f is not None]
            fs = max(sims_fl) if sims_fl else None
            auto = (score >= args.attach_auto and share >= 0.7 and letters_ok(src_letter, dst_letter)
                    and None not in dests and agree and bests[target] == len(per_sign[ref])
                    and not (ds is not None and ds < DESC_DIFF)
                    and not (fs is not None and fs < 0.60))
            attached_refs.add(ref)
            ops.append({
                "type": "attach", "auto": auto, "confidence": round(score, 4), "share": round(share, 3), "from": ref, "into": target,
                "text_match": None if ds is None else round(ds, 2),
                "florence_match": None if fs is None else round(fs, 2),
                "from_en": next((en.get(u.key) for u, *_ in rows if en.get(u.key)), None), "into_en": vname,
                "reason": f"{round(share * 100)}% of its nearest pictures are {target}"
                          + ("; descriptions match" if ds is not None and ds >= DESC_SAME else "")
                          + ("; descriptions differ" if ds is not None and ds < DESC_DIFF else "")
                          + ("; Florence-2 descriptions match" if fs is not None and fs >= 0.80 else "")
                          + ("; Florence-2 descriptions differ" if fs is not None and fs < 0.60 else "")
                          + ("" if letters_ok(src_letter, dst_letter) else f"; category {src_letter} → {dst_letter} to check")
                          + ("" if None not in dests else "; no design of the same shape and colours: to place by hand"),
                "units": [{**unit_ref(u), "design": design_for(t_entry, u.labels), "labels": u.labels} for u, *_ in rows],
            })

        # 2b. OTHER -> VIENNA review-only candidates surfaced by descriptions + Florence-2
        if enc.active:
            v_refs_enc = [r for r, txt in vienna_texts.items() if txt in enc.vecs]
            v_base_idx = defaultdict(list)
            for j, r in enumerate(base_ref):
                v_base_idx[r].append(j)
            rem = [u for u in candidates if u.reference not in attached_refs and (en.get(u.key) or "").strip() in enc.vecs]
            if v_refs_enc and rem:
                vt_vec = np.stack([enc.vecs[vienna_texts[r]] for r in v_refs_enc])
                rt_vec = np.stack([enc.vecs[en[u.key].strip()] for u in rem])
                r_idx, r_sim = top_k(rt_vec, vt_vec, 3)
                per_desc = defaultdict(list)
                for i, u in enumerate(rem):
                    for j, ds_sem in zip(r_idx[i], r_sim[i]):
                        target = v_refs_enc[j]
                        if ds_sem < 0.84 or not v_base_idx[target] or has_conflict(en.get(u.key), vienna_texts[target]):
                            continue
                        vis = float((o_vec[o_pos[u.key]] @ base[v_base_idx[target]].T).max())
                        if vis >= 0.75:
                            per_desc[u.reference].append((u, target, vis, float(ds_sem)))
                for ref, rows in per_desc.items():
                    target, _ = Counter(b for _, b, _, _ in rows).most_common(1)[0]
                    rows = [r for r in rows if r[1] == target]
                    t_entry = entries.get(target)
                    if not t_entry:
                        continue
                    src_letter = entries[ref]["category"].split("-")[-1]
                    dst_letter = t_entry["category"].split("-")[-1]
                    if not letters_ok(src_letter, dst_letter):
                        continue
                    vienna_sig = vienna_sig_by_ref[target]
                    vname = (t_entry.get("name") or {}).get("en")
                    vtext = vienna_texts[target]
                    ds = max((combined_desc_sim(en.get(u.key), vtext, enc) or ds_sem) for u, _, _, ds_sem in rows)
                    sims_fl = [f for f in (_best_florence_sim(sig[u.key], vienna_sig, vtext, enc, cross_style=True) for u, *_ in rows) if f is not None]
                    fs = max(sims_fl) if sims_fl else None
                    if fs is not None and fs < 0.60:
                        continue
                    score = float(np.mean([vis for _, _, vis, _ in rows]))
                    ops.append({
                        "type": "attach", "auto": False, "confidence": round(score, 4), "share": 1.0, "from": ref, "into": target,
                        "text_match": round(ds, 2),
                        "florence_match": None if fs is None else round(fs, 2),
                        "from_en": next((en.get(u.key) for u, *_ in rows if en.get(u.key)), None), "into_en": vname,
                        "reason": f"description match ({ds:.2f}) with {target}; visual similarity {score:.2f}"
                                  + (f"; Florence-2 match ({fs:.2f})" if fs is not None else ""),
                        "units": [{**unit_ref(u), "design": design_for(t_entry, u.labels), "labels": u.labels} for u, *_ in rows],
                    })

    # 3. official descriptions --------------------------------------------------------------------------
    describe = defaultdict(list)
    for key, t in texts.items():
        u = by_key.get(key)
        if not u:
            continue
        native = {lang: txt for lang, txt in t["native"].items() if not (u.data["languages"].get(lang) or {}).get("description")}
        en = t.get("en") if not (u.data.get("description") or {}).get("en") else None
        if native or en:
            describe[u.reference].append({"code": u.code, "country": u.country, "native": native, "en": en})
    for ref, items in describe.items():
        ops.append({"type": "describe", "auto": True, "confidence": 1.0, "reference": ref, "items": items,
                    "reason": "official national texts (Wikipedia catalogues / Wikimedia Commons), empty fields only"})

    for n, op in enumerate(ops, 1):
        op["id"] = f"{op['type'][0]}{n:05d}"
    changeset = {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "site": SITE,
        "versions": {ref: versions.get(ref) for ref in {r for op in ops for r in (op.get("from"), op.get("into"), op.get("reference")) if r}},
        "ops": ops,
    }
    write_json(WORK / "changeset.json", changeset)
    kinds = Counter((op["type"], op["auto"]) for op in ops)
    print("Proposals → work/changeset.json")
    for (kind, auto), n in sorted(kinds.items()):
        print(f"  {kind:8} {'auto  ' if auto else 'review'} {n}")


if __name__ == "__main__":
    main()
