"""临时只读盘点脚本：输出 ds_20261128_v2 各文件规模、字段与日期覆盖。"""
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
STD = ROOT / "backtest/data_seasonal_activation/ds_20261128_v2/standardized"


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def summarize(path):
    obj = load(path)
    if isinstance(obj, dict) and "rows" in obj:
        fields = obj.get("fields")
        rows = obj["rows"]
        n = len(rows)
        head = rows[0] if rows else None
        return {"path": str(path.relative_to(STD)), "meta": obj.get("meta", {}), "fields": fields, "n": n, "head": head}
    return {"path": str(path.relative_to(STD)), "type": type(obj).__name__, "n": len(obj) if hasattr(obj, "__len__") else None,
            "keys": list(obj)[:20] if isinstance(obj, dict) else None}


if __name__ == "__main__":
    out = []
    for p in sorted(STD.rglob("*.json")):
        try:
            out.append(summarize(p))
        except Exception as e:
            out.append({"path": str(p.relative_to(STD)), "error": repr(e)})
    print(json.dumps(out, ensure_ascii=False, indent=1, default=str))
