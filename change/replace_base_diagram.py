import copy
import json
import os
import re
import sys
from datetime import datetime, timedelta

# ================= 自動定位專案根目錄 =================
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if (
    os.path.exists(os.path.join(os.getcwd(), "data all"))
    or os.path.exists(os.path.join(os.getcwd(), "data"))
):
    BASE_DIR = os.getcwd()
elif (
    os.path.exists(os.path.join(os.path.dirname(SCRIPT_DIR), "data all"))
    or os.path.exists(os.path.join(os.path.dirname(SCRIPT_DIR), "data"))
):
    BASE_DIR = os.path.dirname(SCRIPT_DIR)
else:
    BASE_DIR = os.getcwd()

# 優先直接從同目錄的 auto_monthly_packager.py 同步例假日名單
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

FALLBACK_HOLIDAYS_BY_YEAR = {
    2026: {
        '20260101',
        '20260216', '20260217', '20260218', '20260219', '20260220', '20260227',
        '20260403', '20260406',
        '20260501',
        '20260619',
        '20260925', '20260928',
        '20261009', '20261026',
        '20261225',
    },
    2027: {
        '20270101',
        '20270204', '20270205', '20270208', '20270209', '20270210',
        '20270301',
        '20270405', '20270406', '20270430',
        '20270609',
        '20270915', '20270928',
        '20271011', '20271025',
        '20271224', '20271231',
    },
}

try:
    from auto_monthly_packager import HOLIDAYS_BY_YEAR as _PACKAGER_HOLIDAYS
    HOLIDAYS_BY_YEAR = _PACKAGER_HOLIDAYS
    HOLIDAY_SOURCE = "change/auto_monthly_packager.py（自動同步）"
except Exception:
    HOLIDAYS_BY_YEAR = FALLBACK_HOLIDAYS_BY_YEAR
    HOLIDAY_SOURCE = "內建備援名單"

# ================= 預設設定區（可由環境變數或指令列覆寫） =================
TARGET_DIR = os.path.join(BASE_DIR, "data")
DEFAULT_OLD_MASTER = "data all/final_train_diagram_1151003.json"
DEFAULT_NEW_MASTER = "data all/final_train_diagram_1151229.json"

# 本機直接執行時可直接填在此處，例如 "20261229~20261231" 或 ">=20261229"
DEFAULT_TARGET_DATES = ""

# 確保新基準檔若仍含舊樹調站碼 1045，寫入 data/ 時自動統一為 1998
STATION_CODE_REMAP = {
    "1045": "1998",
}

CHAR_TO_WEEKDAY = {'一': 0, '二': 1, '三': 2, '四': 3, '五': 4, '六': 5, '日': 6}
WEEKDAY_LABELS = ['一', '二', '三', '四', '五', '六', '日']
# =====================================================================


def resolve_path(path_str):
    path_str = path_str.strip()
    if os.path.isabs(path_str):
        return path_str
    return os.path.join(BASE_DIR, path_str)


def get_train_id(train_obj):
    if not isinstance(train_obj, dict):
        return ""
    return str(train_obj.get("Train", train_obj.get("TrainNo", ""))).strip()


def remap_train_stations(train_obj):
    t = copy.deepcopy(train_obj)
    if not STATION_CODE_REMAP:
        return t
    for list_key in ("TimeInfos", "Timetables"):
        if isinstance(t.get(list_key), list):
            for st in t[list_key]:
                if isinstance(st, dict):
                    if "Station" in st:
                        raw = str(st["Station"]).strip()
                        st["Station"] = STATION_CODE_REMAP.get(raw, raw)
                    if "StationID" in st:
                        raw = str(st["StationID"]).strip()
                        st["StationID"] = STATION_CODE_REMAP.get(raw, raw)
    return t


def load_train_list(filepath):
    with open(filepath, "r", encoding="utf-8") as f:
        data = json.load(f)
    if isinstance(data, dict) and isinstance(data.get("TrainInfos"), list):
        return data["TrainInfos"], "dict"
    if isinstance(data, list):
        return data, "list"
    raise ValueError(f"無法識別的 JSON 結構：{filepath}")


def should_train_run_on_date(train, current_weekday, is_holiday):
    """與 auto_monthly_packager.py 完全一致的星期與例假日行駛判定"""
    note = str(train.get('Note') or '')
    has_run, has_stop = '駛' in note, '停' in note
    has_daily, has_holiday_kw = '每日' in note, '例' in note

    mentioned_days = {idx for char, idx in CHAR_TO_WEEKDAY.items() if char in note}

    if has_daily:
        return True
    if has_run:
        return (current_weekday in mentioned_days) or (is_holiday and has_holiday_kw)
    if has_stop:
        return not ((current_weekday in mentioned_days) or (is_holiday and has_holiday_kw))
    return True


def build_carry_over_for_next_day(train):
    """與 auto_monthly_packager.py 一致：偵測跨日 01:xx 且 04:xx 行程，切出隔日接續段"""
    time_infos = train.get('TimeInfos', [])
    has_01_time = False
    idx_04_time = -1

    for i, t in enumerate(time_infos):
        arr = str(t.get('ARRTime', '')).strip()
        dep = str(t.get('DEPTime', '')).strip()
        if arr.startswith('01:') or dep.startswith('01:'):
            has_01_time = True
        if idx_04_time == -1 and (arr.startswith('04:') or dep.startswith('04:')):
            idx_04_time = i

    if has_01_time and idx_04_time != -1:
        train_tomorrow = copy.deepcopy(train)
        tomorrow_infos = train_tomorrow['TimeInfos'][idx_04_time:]
        if len(tomorrow_infos) > 1:
            for i, t in enumerate(tomorrow_infos):
                t['Order'] = str(i + 1)
            train_tomorrow['TimeInfos'] = tomorrow_infos
            return train_tomorrow
    return None


def apply_oct_2026_skip_rules(trains, target_year, target_month, target_day):
    """同步 auto_monthly_packager.py：2026 年 10 月特定日期臨時跳站規則"""
    if not (target_year == 2026 and target_month == 10):
        return trains

    filtered = []
    for t_info in trains:
        has_1105 = any(t.get('Station') == '1105' for t in t_info.get('TimeInfos', []))
        has_4240 = any(t.get('Station') == '4240' for t in t_info.get('TimeInfos', []))

        need_filter_1105 = has_1105 and (1 <= target_day <= 2)
        need_filter_4240 = has_4240 and (1 <= target_day <= 16)

        if need_filter_1105 or need_filter_4240:
            new_t_info = copy.deepcopy(t_info)
            if need_filter_1105:
                new_t_info['TimeInfos'] = [t for t in new_t_info['TimeInfos'] if t.get('Station') != '1105']
            if need_filter_4240:
                new_t_info['TimeInfos'] = [t for t in new_t_info['TimeInfos'] if t.get('Station') != '4240']
            if len(new_t_info['TimeInfos']) > 0:
                filtered.append(new_t_info)
        else:
            filtered.append(t_info)
    return filtered


def build_daily_new_trains(new_trains, date_str):
    """依目標日期套用星期／例假日過濾與前一日跨日接續段"""
    dt = datetime.strptime(date_str, "%Y%m%d")
    prev_dt = dt - timedelta(days=1)
    prev_date_str = prev_dt.strftime("%Y%m%d")

    holidays_today = HOLIDAYS_BY_YEAR.get(dt.year, set())
    holidays_prev = HOLIDAYS_BY_YEAR.get(prev_dt.year, set())

    weekday_today = dt.weekday()
    is_holiday_today = date_str in holidays_today

    weekday_prev = prev_dt.weekday()
    is_holiday_prev = prev_date_str in holidays_prev

    # 1. 前一日行駛且跨日 01:xx -> 04:xx 的車次接續段
    carry_over_list = []
    for train in new_trains:
        if should_train_run_on_date(train, weekday_prev, is_holiday_prev):
            carry = build_carry_over_for_next_day(train)
            if carry is not None:
                carry_over_list.append(carry)

    # 2. 當日符合星期／例假日條件的車次
    running_today = []
    filtered_out_count = 0
    for train in new_trains:
        if should_train_run_on_date(train, weekday_today, is_holiday_today):
            running_today.append(copy.deepcopy(train))
        else:
            filtered_out_count += 1

    daily_new = carry_over_list + running_today
    daily_new = apply_oct_2026_skip_rules(daily_new, dt.year, dt.month, dt.day)

    meta = {
        "year": dt.year,
        "weekday_label": WEEKDAY_LABELS[weekday_today],
        "is_holiday": is_holiday_today,
        "has_year_holidays": dt.year in HOLIDAYS_BY_YEAR,
        "carry_over_count": len(carry_over_list),
        "running_today_count": len(running_today),
        "filtered_out_count": filtered_out_count,
    }
    return daily_new, meta


def parse_target_dates(raw_input, available_dates):
    """
    解析使用者指定的日期條件，回傳 (符合的現有日期清單, 指定但 data/ 內不存在的單日清單)
    支援格式：
    - 單日：20261229 或 2026-12-29
    - 多日：20261229, 20261230, 20261231
    - 區間：20261229~20261231（也支援 ～、至、YYYYMMDD-YYYYMMDD）
    - 整月：202701（匹配 202701xx）
    - 起始日以後：>=20261229
    """
    tokens = [t.strip() for t in re.split(r"[,\s，、;；]+", raw_input.strip()) if t.strip()]
    matched = set()
    missing_exact = []
    available_set = set(available_dates)

    for token in tokens:
        # 1. >=YYYYMMDD（含該日以後所有檔案）
        m_ge = re.match(r"^>=\s*(\d{4})[-/]?(\d{2})[-/]?(\d{2})$", token)
        if m_ge:
            start_int = int("".join(m_ge.groups()))
            for d in available_dates:
                if int(d) >= start_int:
                    matched.add(d)
            continue

        # 2. 區間：YYYYMMDD~YYYYMMDD / YYYYMMDD-YYYYMMDD / YYYY-MM-DD~YYYY-MM-DD
        m_range = re.match(
            r"^(\d{4})[-/]?(\d{2})[-/]?(\d{2})\s*[~～至-]\s*(\d{4})[-/]?(\d{2})[-/]?(\d{2})$",
            token,
        )
        if m_range:
            g = m_range.groups()
            s_int = int("".join(g[:3]))
            e_int = int("".join(g[3:]))
            if s_int > e_int:
                s_int, e_int = e_int, s_int
            for d in available_dates:
                d_int = int(d)
                if s_int <= d_int <= e_int:
                    matched.add(d)
            continue

        clean = token.replace("-", "").replace("/", "")

        # 3. 指定單日 YYYYMMDD
        if re.fullmatch(r"\d{8}", clean):
            if clean in available_set:
                matched.add(clean)
            else:
                missing_exact.append(clean)
            continue

        # 4. 指定年月 YYYYMM
        if re.fullmatch(r"\d{6}", clean):
            for d in available_dates:
                if d.startswith(clean):
                    matched.add(d)
            continue

        print(f"⚠️ 無法識別的日期條件「{token}」，已略過。")

    return sorted(matched), sorted(set(missing_exact))


def main():
    old_master_rel = os.environ.get("OLD_MASTER_FILE", "").strip() or DEFAULT_OLD_MASTER
    new_master_rel = os.environ.get("NEW_MASTER_FILE", "").strip() or DEFAULT_NEW_MASTER
    target_dates_raw = (
        os.environ.get("TARGET_DATES", "").strip()
        or (" ".join(sys.argv[1:]).strip() if len(sys.argv) > 1 else "")
        or DEFAULT_TARGET_DATES.strip()
    )
    dry_run = os.environ.get("DRY_RUN", "false").strip().lower() == "true"

    print("=" * 78)
    print("🔄 雙基準檔車次覆蓋修正工具啟動（含星期／例假日過濾與跨日接續機制）")
    print(f"📂 專案根目錄: {BASE_DIR}")
    print(f"🗑️ 舊基準檔 (識別刪除): {old_master_rel}")
    print(f"✨ 新基準檔 (覆蓋新增): {new_master_rel}")
    print(f"📆 例假日來源: {HOLIDAY_SOURCE}（涵蓋年份: {sorted(HOLIDAYS_BY_YEAR.keys())}）")
    print(f"📅 指定日期條件: {target_dates_raw or '(未提供)'}")
    print(f"🧪 執行模式: {'僅預覽 (DRY_RUN，不寫入檔案)' if dry_run else '正式覆蓋寫入'}")
    print("=" * 78)

    if not target_dates_raw:
        print("❌ 錯誤：必須提供目標日期（環境變數 TARGET_DATES 或指令列參數），為避免誤改全部歷史檔已中止。")
        sys.exit(1)

    old_master_path = resolve_path(old_master_rel)
    new_master_path = resolve_path(new_master_rel)

    if not os.path.exists(old_master_path):
        print(f"❌ 找不到舊基準檔：{old_master_path}")
        sys.exit(1)
    if not os.path.exists(new_master_path):
        print(f"❌ 找不到新基準檔：{new_master_path}")
        sys.exit(1)
    if not os.path.isdir(TARGET_DIR):
        print(f"❌ 找不到目標資料夾：{TARGET_DIR}")
        sys.exit(1)

    # 1. 載入新舊兩份基準檔
    old_trains, _ = load_train_list(old_master_path)
    new_trains_raw, _ = load_train_list(new_master_path)

    old_ids = {get_train_id(t) for t in old_trains if get_train_id(t)}

    # 新基準檔去重並套用站碼轉換（1045 -> 1998）
    new_trains = []
    new_ids = set()
    for t in new_trains_raw:
        tid = get_train_id(t)
        if not tid or tid in new_ids:
            continue
        new_ids.add(tid)
        new_trains.append(remap_train_stations(t))

    print(f"📘 舊基準檔載入完成：{len(old_ids)} 筆車次（標記為刪除對象）")
    print(f"📗 新基準檔載入完成：{len(new_trains)} 筆車次（將依各日星期／例假日動態過濾後寫入）")

    # 2. 掃描 data/ 現有 YYYYMMDD.json 並篩選目標日期
    available_dates = sorted(
        fname[:-5]
        for fname in os.listdir(TARGET_DIR)
        if re.fullmatch(r"\d{8}\.json", fname)
    )
    target_dates, missing_exact = parse_target_dates(target_dates_raw, available_dates)

    for m in missing_exact:
        print(f"⚠️ data/{m}.json 不存在，已略過。")

    if not target_dates:
        print("⚪ 沒有任何符合條件的 data/YYYYMMDD.json 檔案可供處理。")
        return

    print(f"🎯 共鎖定 {len(target_dates)} 個日期檔：{', '.join(target_dates)}\n")

    warned_years = set()
    updated_files = 0

    # 3. 逐日執行「刪舊表車次 -> 依星期／例假日過濾新表並補入 -> 保留其餘車次」
    for date_str in target_dates:
        filepath = os.path.join(TARGET_DIR, f"{date_str}.json")
        try:
            local_trains, file_fmt = load_train_list(filepath)
        except Exception as e:
            print(f"❌ 讀取 data/{date_str}.json 失敗：{e}")
            continue

        daily_new_trains, meta = build_daily_new_trains(new_trains, date_str)

        if not meta["has_year_holidays"] and meta["year"] not in warned_years:
            print(f"⚠️ 警告：尚未設定 {meta['year']} 年例假日名單，該年將僅依星期規則過濾。")
            warned_years.add(meta["year"])

        removed_old_count = 0
        removed_new_dup_count = 0
        kept_trains = []
        kept_ids = []

        for t in local_trains:
            tid = get_train_id(t)
            if tid in old_ids:
                removed_old_count += 1
            elif tid in new_ids:
                # 先移除既有檔內同屬新總表的車次，確保依當日例假日規則乾淨重建
                removed_new_dup_count += 1
            else:
                kept_trains.append(t)
                if tid:
                    kept_ids.append(tid)

        merged_trains = daily_new_trains + kept_trains

        day_tag = f"週{meta['weekday_label']}" + ("・例假日" if meta["is_holiday"] else "")
        carry_note = f"，含跨日接續 {meta['carry_over_count']} 筆" if meta["carry_over_count"] else ""
        dup_note = f"（另移除既有新表 {removed_new_dup_count} 筆）" if removed_new_dup_count else ""

        preview_kept = ", ".join(kept_ids[:10])
        if len(kept_ids) > 10:
            preview_kept += f" ... 等共 {len(kept_ids)} 筆"

        print(
            f"📅 data/{date_str}.json ({day_tag}) | "
            f"原有 {len(local_trains)} 筆 ➔ "
            f"刪舊表 {removed_old_count} 筆{dup_note} | "
            f"寫入新表 {len(daily_new_trains)} 筆（例假日/星期濾除 {meta['filtered_out_count']} 筆{carry_note}）| "
            f"保留其他 {len(kept_trains)} 筆 ➔ 最終 {len(merged_trains)} 筆"
        )
        if kept_ids:
            print(f"   ↳ 保留車次預覽：[{preview_kept}]")

        if not dry_run:
            output_obj = {"TrainInfos": merged_trains} if file_fmt == "dict" else merged_trains
            with open(filepath, "w", encoding="utf-8") as f:
                json.dump(output_obj, f, ensure_ascii=False, indent=2)
            updated_files += 1

    print("\n" + "=" * 78)
    if dry_run:
        print("🧪 預覽完成（DRY_RUN=true，未寫入任何檔案）。確認無誤後取消勾選預覽模式再執行即可。")
    else:
        print(f"✅ 覆蓋修正完成！共更新 {updated_files} 個日期檔案。")
    print("=" * 78)


if __name__ == "__main__":
    main()
