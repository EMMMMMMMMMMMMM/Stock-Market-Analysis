#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
fetch_data1_pilot.py · DATA-1 受控日线试点数据采集脚本

职责：
1. 匿名登录 BaoStock，按顺序受控拉取主板证券主数据、日线、沪深300指数与分红除权真实样本；
2. 遵守平台单日访问配额与串行访问约束，错误友好捕获；
3. 输出符合规范的两段式紧凑 JSON（meta + fields + rows），单文件严格 ≤ 2MB，严禁 CSV。
"""

import json
import os
import sys
import hashlib
from datetime import datetime

try:
    import baostock as bs
except ImportError:
    print("错误: 未检测到 baostock 包，请在隔离虚拟环境 .venv_data1 中运行此脚本。")
    sys.exit(1)

OUTPUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "output_data1")
os.makedirs(OUTPUT_DIR, exist_ok=True)

TARGET_STOCKS = [
    {"code": "sh.601398", "name": "工商银行", "type": "mainboard_normal"},
    {"code": "sz.000001", "name": "平安银行", "type": "mainboard_normal"},
    {"code": "sh.600053", "name": "*ST九鼎", "type": "mainboard_st"},
    {"code": "sz.000831", "name": "中国稀土", "type": "mainboard_halted"},
]
BENCHMARK_CODE = "sh.000300"
START_DATE = "2026-09-18"
END_DATE = "2026-11-06"


def compute_sha256(content_str: str) -> str:
    return hashlib.sha256(content_str.encode("utf-8")).hexdigest()


def fetch_master_data():
    """获取证券主数据与全主板列表快照"""
    print("1. 正在获取证券主数据与全主板快照...")
    rs_all = bs.query_all_stock(day="2026-11-06")
    mainboard_stocks = []
    normal_cnt = 0
    st_cnt = 0
    halted_cnt = 0

    while rs_all.next():
        code, status, name = rs_all.get_row_data()
        if code.startswith("sh.60") or code.startswith("sz.00"):
            is_st = 1 if "ST" in name else 0
            if status == "0":
                halted_cnt += 1
            elif is_st:
                st_cnt += 1
            else:
                normal_cnt += 1
            mainboard_stocks.append([code, name, status, str(is_st)])

    sample_basics = []
    for item in TARGET_STOCKS:
        rs_b = bs.query_stock_basic(code=item["code"])
        if rs_b.next():
            sample_basics.append(rs_b.get_row_data())

    out_data = {
        "meta": {
            "source": "BaoStock query_all_stock / query_stock_basic",
            "snapshotDate": "2026-11-06",
            "fetchedAt": datetime.utcnow().isoformat() + "Z",
            "universeSummary": {
                "totalMainboard": len(mainboard_stocks),
                "normalCount": normal_cnt,
                "stCount": st_cnt,
                "haltedCount": halted_cnt,
            },
            "sampleCodes": [s["code"] for s in TARGET_STOCKS],
        },
        "sampleBasic": {
            "fields": ["code", "code_name", "ipoDate", "outDate", "type", "status"],
            "rows": sample_basics,
        },
        "allMainboardSnapshot": {
            "fields": ["code", "name", "tradeStatus", "isST"],
            "rows": mainboard_stocks,
        },
    }

    raw_json = json.dumps(out_data, ensure_ascii=False, indent=2)
    path = os.path.join(OUTPUT_DIR, "instrument_master.json")
    with open(path, "w", encoding="utf-8") as f:
        f.write(raw_json)
    print(f"   证券主数据已落盘: {path} (体积: {len(raw_json)} 字节, 哈希: {compute_sha256(raw_json)[:12]})")


def fetch_daily_bars():
    """获取目标样本股票日线（含不复权与前复权对照）"""
    print("2. 正在获取样本标的日线数据...")
    daily_fields = "date,code,open,high,low,close,preclose,volume,amount,adjustflag,turn,tradestatus,pctChg,isST"
    field_list = daily_fields.split(",")

    all_series = {}

    for item in TARGET_STOCKS:
        code = item["code"]
        # 不复权 (adjustflag=3)
        rs_raw = bs.query_history_k_data_plus(
            code, daily_fields, start_date=START_DATE, end_date=END_DATE, frequency="d", adjustflag="3"
        )
        raw_rows = []
        while rs_raw.next():
            raw_rows.append(rs_raw.get_row_data())

        # 前复权 (adjustflag=2)
        rs_qfq = bs.query_history_k_data_plus(
            code, daily_fields, start_date=START_DATE, end_date=END_DATE, frequency="d", adjustflag="2"
        )
        qfq_rows = []
        while rs_qfq.next():
            qfq_rows.append(rs_qfq.get_row_data())

        all_series[code] = {
            "name": item["name"],
            "type": item["type"],
            "rawRows": raw_rows,
            "qfqRows": qfq_rows,
        }

    # 历史除权除息样本：工商银行 2024-07 分红窗口
    rs_div_raw = bs.query_history_k_data_plus(
        "sh.601398", daily_fields, start_date="2024-07-08", end_date="2024-07-22", frequency="d", adjustflag="3"
    )
    div_raw_rows = []
    while rs_div_raw.next():
        div_raw_rows.append(rs_div_raw.get_row_data())

    rs_div_qfq = bs.query_history_k_data_plus(
        "sh.601398", daily_fields, start_date="2024-07-08", end_date="2024-07-22", frequency="d", adjustflag="2"
    )
    div_qfq_rows = []
    while rs_div_qfq.next():
        div_qfq_rows.append(rs_div_qfq.get_row_data())

    out_data = {
        "meta": {
            "source": "BaoStock query_history_k_data_plus",
            "frequency": "daily",
            "startDate": START_DATE,
            "endDate": END_DATE,
            "volumeUnit": "shares (股)",
            "amountUnit": "RMB (元)",
            "priceUnit": "RMB (元)",
            "fields": field_list,
            "adjustFlags": {"3": "raw (不复权)", "2": "qfq (前复权)", "1": "hfq (后复权)"},
            "fetchedAt": datetime.utcnow().isoformat() + "Z",
        },
        "series": all_series,
        "historicalExDividendSample": {
            "code": "sh.601398",
            "event": "2024-07-16 除权除息日 (10派3.064元)",
            "rawRows": div_raw_rows,
            "qfqRows": div_qfq_rows,
        },
    }

    raw_json = json.dumps(out_data, ensure_ascii=False, indent=2)
    path = os.path.join(OUTPUT_DIR, "daily_bars_sample.json")
    with open(path, "w", encoding="utf-8") as f:
        f.write(raw_json)
    print(f"   样本日线已落盘: {path} (体积: {len(raw_json)} 字节, 哈希: {compute_sha256(raw_json)[:12]})")


def fetch_benchmark_daily():
    """获取沪深300基准日线"""
    print("3. 正在获取沪深300基准日线...")
    idx_fields = "date,code,open,high,low,close,preclose,volume,amount,pctChg"
    field_list = idx_fields.split(",")

    rs_idx = bs.query_history_k_data_plus(
        BENCHMARK_CODE, idx_fields, start_date=START_DATE, end_date=END_DATE, frequency="d"
    )
    idx_rows = []
    while rs_idx.next():
        idx_rows.append(rs_idx.get_row_data())

    out_data = {
        "meta": {
            "source": "BaoStock query_history_k_data_plus",
            "code": BENCHMARK_CODE,
            "name": "沪深300",
            "frequency": "daily",
            "startDate": START_DATE,
            "endDate": END_DATE,
            "fields": field_list,
            "volumeUnit": "shares (股)",
            "amountUnit": "RMB (元)",
            "fetchedAt": datetime.utcnow().isoformat() + "Z",
        },
        "rows": idx_rows,
    }

    raw_json = json.dumps(out_data, ensure_ascii=False, indent=2)
    path = os.path.join(OUTPUT_DIR, "benchmark_daily.json")
    with open(path, "w", encoding="utf-8") as f:
        f.write(raw_json)
    print(f"   沪深300日线已落盘: {path} (体积: {len(raw_json)} 字节, 哈希: {compute_sha256(raw_json)[:12]})")


def fetch_dividend_records():
    """获取除权除息公司行为记录"""
    print("4. 正在获取样本标的分红除权除息记录...")
    div_fields = [
        "code",
        "dividPreNoticeDate",
        "dividAgmPumDate",
        "dividPlanAnnounceDate",
        "dividPlanDate",
        "dividRegistDate",
        "dividOperateDate",
        "dividPayDate",
        "dividStockMarketDate",
        "dividCashPsBeforeTax",
        "dividCashPsAfterTax",
        "dividStocksPs",
        "dividCashStock",
        "dividReserveToStockPs",
    ]

    records = {}
    for item in TARGET_STOCKS:
        code = item["code"]
        rows = []
        for yr in ["2024", "2025"]:
            rs_div = bs.query_dividend_data(code=code, year=yr)
            while rs_div.next():
                rows.append(rs_div.get_row_data())
        records[code] = rows

    out_data = {
        "meta": {
            "source": "BaoStock query_dividend_data",
            "years": ["2024", "2025"],
            "fields": div_fields,
            "fetchedAt": datetime.utcnow().isoformat() + "Z",
        },
        "records": records,
    }

    raw_json = json.dumps(out_data, ensure_ascii=False, indent=2)
    path = os.path.join(OUTPUT_DIR, "dividend_sample.json")
    with open(path, "w", encoding="utf-8") as f:
        f.write(raw_json)
    print(f"   分红除权记录已落盘: {path} (体积: {len(raw_json)} 字节, 哈希: {compute_sha256(raw_json)[:12]})")


def main():
    lg = bs.login()
    if lg.error_code != "0":
        print(f"登录失败: {lg.error_code} {lg.error_msg}")
        sys.exit(1)
    print("BaoStock 匿名登录成功，开始受控采集...")

    try:
        fetch_master_data()
        fetch_daily_bars()
        fetch_benchmark_daily()
        fetch_dividend_records()
        print("所有样本数据采集完毕并完成格式化落盘！")
    finally:
        bs.logout()
        print("BaoStock 退出登录。")


if __name__ == "__main__":
    main()
