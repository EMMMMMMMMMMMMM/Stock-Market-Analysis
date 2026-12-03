"""Python 3.9+ 兼容加载冻结 m01_r2 模块（不修改冻结源码文件）。"""
import sys
import types
from pathlib import Path

_CACHE = {}


def _load_module_compat(pkg_name, mod_name, file_path):
    full_name = f'{pkg_name}.{mod_name}'
    if full_name in _CACHE:
        return _CACHE[full_name]
    if sys.version_info >= (3, 10):
        mod = __import__(full_name, fromlist=[mod_name])
        _CACHE[full_name] = mod
        return mod
    src = Path(file_path).read_text(encoding='utf8')
    if 'from __future__ import annotations' not in src:
        src = 'from __future__ import annotations\n' + src
    mod = types.ModuleType(full_name)
    mod.__file__ = str(file_path)
    mod.__package__ = pkg_name
    sys.modules[full_name] = mod
    exec(compile(src, str(file_path), 'exec'), mod.__dict__)
    _CACHE[full_name] = mod
    return mod


def load_frozen_m01_r2():
    """返回 (loader_mod, decisions_mod, settlement_mod)，保持 m01_r2 源码只读零修改。"""
    base = Path(__file__).resolve().parents[1] / 'm01_r2'
    pkg = 'backtest.yeren_replay.m01_r2'
    if pkg not in sys.modules:
        pkg_mod = types.ModuleType(pkg)
        pkg_mod.__path__ = [str(base)]
        pkg_mod.__package__ = pkg
        sys.modules[pkg] = pkg_mod
    loader = _load_module_compat(pkg, 'loader', base / 'loader.py')
    decisions = _load_module_compat(pkg, 'decisions', base / 'decisions.py')
    _load_module_compat(pkg, 'metrics', base / 'metrics.py')
    settlement = _load_module_compat(pkg, 'settlement', base / 'settlement.py')
    return loader, decisions, settlement
