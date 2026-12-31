import calendar
import copy
import json
import os
import re
import subprocess
from datetime import datetime, timedelta, timezone

# ==========================================
# ▼▼▼ 使用者設定區 ▼▼▼
# ==========================================
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if os.path.exists(os.path.join(os.getcwd(), "data all")) or os.path.exists(os.path.join(os.getcwd(), "data")):
    BASE_DIR = os.getcwd()
elif os.path.exists(os.path.join(os.path.dirname(SCRIPT_DIR), "data all")) or os.path.exists(os.path.join(os.path.dirname(SCRIPT_DIR), "data")):
    BASE_DIR = os.path.dirname(SCRIPT_DIR)
else:
    BASE_DIR = os.getcwd()

DATA_ALL_DIR = os.path.join(BASE_DIR, "data all")
FALLBACK_INPUT_FILENAME = os.path.join(BASE_DIR, "final_train_diagram.json")
OUTPUT_DIR = os.path.join(BASE_DIR, "data")

# 確保新上傳總檔若仍含舊樹調站碼 1045，寫入 data/ 時自動統一為 1998
STATION_CODE_REMAP = {
    "1045": "1998",
}

CHAR_TO_WEEKDAY = {'一': 0, '二': 1, '三': 2, '四': 3, '五': 4, '六': 5, '日': 6}
WEEKDAY_LABELS = ['一', '二', '三', '四', '五', '六', '日']

# 依年份區分例假日：跨入 20270101 時自動套用 2027 名單
# 之後不再需要 2026 時，直接刪除 2026 整個區塊即可
HOLIDAYS_BY_YEAR = {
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
# ==========================================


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


def parse_diagram_epoch_date(filename):
    """解析 data all/final_train_diagram_xxxxxxx.json 檔名中的生效日期（支援民國 7 碼與西元 8 碼）"""
    match = re.match(r"^final_train_diagram_(\d{7,8})\.json$", filename)
    if not match:
        return None
    raw = match.group(1)
    if len(raw) == 7:
        ad_year = int(raw[:3]) + 1911
        return int(f"{ad_year}{raw[3:]}")
    return int(raw)


def discover_diagram_epochs():
    """掃描 data all/ 內所有改點基準總表並依生效日排序"""
    epochs = []
    if os.path.isdir(DATA_ALL_DIR):
        for fname in sorted(os.listdir(DATA_ALL_DIR)):
            epoch_date = parse_diagram_epoch_date(fname)
            if epoch_date is None:
                continue
            epochs.append((epoch_date, fname, os.path.join(DATA_ALL_DIR, fname)))
    epochs.sort(key=lambda x: x[0])
    return epochs


def get_epoch_with_prev(date_int, epochs):
    """
    依目標日期選出：
    - active_epoch: 生效日 <= date_int 的最新改點總表
    - prev_epoch:   位於 active_epoch 前一個、離最近的舊總表（若無則回傳 None）
    """
    for idx in range(len(epochs) - 1, -1, -1):
        if date_int >= epochs[idx][0]:
            prev_epoch = epochs[idx - 1] if idx > 0 else None
            return epochs[idx], prev_epoch
    if os.path.exists(FALLBACK_INPUT_FILENAME):
        return (0, os.path.basename(FALLBACK_INPUT_FILENAME), FALLBACK_INPUT_FILENAME), None
    return None, None


def get_epoch_for_date(date_int, epochs):
    """相容舊介面：依目標日期選出 <= 該日期的最新改點基準檔"""
    active, _ = get_epoch_with_prev(date_int, epochs)
    if active:
        return active
    return None, None, None


def load_train_infos_cached(fpath, cache):
    """快取讀取基準總表（自動去重並套用站碼正規化）"""
    if fpath not in cache:
        with open(fpath, 'r', encoding='utf-8') as f:
            data = json.load(f)
        raw_list = data.get('TrainInfos', []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        cleaned = []
        seen_ids = set()
        for t in raw_list:
            tid = get_train_id(t)
            if not tid or tid in seen_ids:
                continue
            seen_ids.add(tid)
            cleaned.append(remap_train_stations(t))
        cache[fpath] = cleaned
    return cache[fpath]


def get_train_ids_cached(fpath, diagram_cache, ids_cache):
    """快取取得某份總表內所有車次編號集合"""
    if not fpath:
        return set()
    if fpath not in ids_cache:
        trains = load_train_infos_cached(fpath, diagram_cache)
        ids_cache[fpath] = {get_train_id(t) for t in trains if get_train_id(t)}
    return ids_cache[fpath]


def should_train_run_on_date(train, current_weekday, is_holiday):
    """依備註欄判斷該車次在指定星期與例假日是否行駛"""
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
    """偵測跨日 01:xx 且 04:xx 行程，切出隔日 04:xx 後的接續段並重編 Order"""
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
    """2026 年 10 月臨時跳站規則（鎖定僅 2026 生效，不影響 2027）"""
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


def build_daily_trains_for_date(date_str, epochs, diagram_cache):
    """
    建立指定日期應行駛的基準總表車次：
    1. 前一日 (D-1) 對應總表中行駛且跨日 01:xx -> 04:xx 的接續段
    2. 當日 (D) 對應總表中符合星期／例假日規則的車次
    """
    dt = datetime.strptime(date_str, "%Y%m%d")
    prev_dt = dt - timedelta(days=1)
    date_int = int(date_str)
    prev_date_str = prev_dt.strftime("%Y%m%d")
    prev_date_int = int(prev_date_str)

    active_epoch, prev_epoch = get_epoch_with_prev(date_int, epochs)
    if not active_epoch:
        return None, None

    prev_day_epoch, _ = get_epoch_with_prev(prev_date_int, epochs)

    holidays_today = HOLIDAYS_BY_YEAR.get(dt.year, set())
    holidays_prev = HOLIDAYS_BY_YEAR.get(prev_dt.year, set())

    weekday_today = dt.weekday()
    is_holiday_today = date_str in holidays_today

    weekday_prev = prev_dt.weekday()
    is_holiday_prev = prev_date_str in holidays_prev

    # 1. 前一日行駛且跨日 01:xx -> 04:xx 的接續段
    carry_over_list = []
    carry_over_ids = set()
    if prev_day_epoch:
        prev_day_trains = load_train_infos_cached(prev_day_epoch[2], diagram_cache)
        for train in prev_day_trains:
            if should_train_run_on_date(train, weekday_prev, is_holiday_prev):
                carry = build_carry_over_for_next_day(train)
                if carry is not None:
                    carry_over_list.append(carry)
                    cid = get_train_id(carry)
                    if cid:
                        carry_over_ids.add(cid)

    # 2. 當日對應總表依星期／例假日過濾
    active_trains = load_train_infos_cached(active_epoch[2], diagram_cache)
    running_today = []
    filtered_out_count = 0
    for train in active_trains:
        if should_train_run_on_date(train, weekday_today, is_holiday_today):
            running_today.append(copy.deepcopy(train))
        else:
            filtered_out_count += 1

    daily_trains = carry_over_list + running_today
    daily_trains = apply_oct_2026_skip_rules(daily_trains, dt.year, dt.month, dt.day)

    meta = {
        "active_epoch": active_epoch,
        "prev_epoch": prev_epoch,
        "weekday_label": WEEKDAY_LABELS[weekday_today],
        "is_holiday": is_holiday_today,
        "carry_over_count": len(carry_over_list),
        "carry_over_ids": carry_over_ids,
        "filtered_out_count": filtered_out_count,
    }
    return daily_trains, meta


def write_or_merge_date_file(date_str, epochs, diagram_cache, ids_cache, extra_delete_ids_by_fname=None):
    """
    寫入或更新單一日期檔 data/YYYYMMDD.json：
    - 若檔案不存在：直接寫入新總檔（經例假日過濾後）的車次
    - 若檔案已存在：先刪除「上一個離最近的總檔」車次（及新總檔既有重複項），
                    再貼上新總檔經例假日過濾後的車次，並完整保留未被框選到的特殊車次
    """
    os.makedirs(OUTPUT_DIR, exist_ok=True)
    daily_new_trains, meta = build_daily_trains_for_date(date_str, epochs, diagram_cache)
    if daily_new_trains is None or meta is None:
        print(f"❌ 錯誤：找不到適用於 {date_str} 的基準總表，已跳過該日。")
        return None

    active_epoch = meta["active_epoch"]
    prev_epoch = meta["prev_epoch"]
    output_path = os.path.join(OUTPUT_DIR, f"{date_str}.json")
    day_tag = f"週{meta['weekday_label']}" + ("・例假日" if meta["is_holiday"] else "")

    # 情況 A：尚無既有檔案 ➔ 直接建立新檔
    if not os.path.exists(output_path):
        with open(output_path, 'w', encoding='utf-8') as f:
            json.dump({"TrainInfos": daily_new_trains}, f, ensure_ascii=False, indent=2)
        return {
            "mode": "created",
            "epoch_fname": active_epoch[1],
            "day_tag": day_tag,
            "added": len(daily_new_trains),
            "filtered_out": meta["filtered_out_count"],
        }

    # 情況 B：檔案已存在 ➔ 先以「上一個離最近的總檔」識別刪除，再貼新總檔，保留其他特殊車次
    with open(output_path, 'r', encoding='utf-8') as f:
        existing_data = json.load(f)

    if isinstance(existing_data, dict) and isinstance(existing_data.get("TrainInfos"), list):
        local_trains = existing_data["TrainInfos"]
        file_fmt = "dict"
    elif isinstance(existing_data, list):
        local_trains = existing_data
        file_fmt = "list"
    else:
        local_trains = []
        file_fmt = "dict"

    # 1. 上一個離最近的總檔車次名單（作為主要刪除對象）
    prev_ids = get_train_ids_cached(prev_epoch[2], diagram_cache, ids_cache) if prev_epoch else set()

    # 若這次是「原地修改既有總檔」，一併將修改前版本 (HEAD~1) 的車次納入刪除名單，避免被刪班次殘留
    if extra_delete_ids_by_fname and active_epoch[1] in extra_delete_ids_by_fname:
        prev_ids = prev_ids | extra_delete_ids_by_fname[active_epoch[1]]

    # 2. 新總檔（含前日跨日接續）車次名單（用於去除既有重複項，避免重複貼上）
    new_ids = get_train_ids_cached(active_epoch[2], diagram_cache, ids_cache) | meta["carry_over_ids"]

    removed_prev_count = 0
    removed_new_dup_count = 0
    kept_special_trains = []
    kept_special_ids = []

    for t in local_trains:
        tid = get_train_id(t)
        if tid in prev_ids:
            removed_prev_count += 1
        elif tid in new_ids:
            removed_new_dup_count += 1
        else:
            kept_special_trains.append(t)
            if tid:
                kept_special_ids.append(tid)

    merged_trains = daily_new_trains + kept_special_trains
    output_obj = {"TrainInfos": merged_trains} if file_fmt == "dict" else merged_trains

    with open(output_path, 'w', encoding='utf-8') as f:
        json.dump(output_obj, f, ensure_ascii=False, indent=2)

    return {
        "mode": "merged",
        "epoch_fname": active_epoch[1],
        "prev_fname": prev_epoch[1] if prev_epoch else "(無舊總檔)",
        "day_tag": day_tag,
        "original": len(local_trains),
        "removed_prev": removed_prev_count,
        "removed_dup": removed_new_dup_count,
        "added": len(daily_new_trains),
        "filtered_out": meta["filtered_out_count"],
        "carry_over": meta["carry_over_count"],
        "kept_special": len(kept_special_trains),
        "kept_preview": kept_special_ids[:8],
        "final": len(merged_trains),
    }


def detect_pushed_epochs(epochs, event_name):
    """
    偵測本次 push 上傳／修改了哪份總檔：
    - 若為 git push 且有上一個 commit (HEAD~1)，精準抓取本次異動的 data all/final_train_diagram_*.json
    - 若為淺層複製 (fetch-depth: 1) 或手動模擬 (SIMULATE_PUSH)，則自動鎖定 data all/ 內最新的總檔
    """
    changed_epochs = []
    extra_delete_ids_by_fname = {}
    epoch_by_fname = {fname: ep for ep in epochs for fname in [ep[1]]}

    if event_name == 'push':
        try:
            has_parent = subprocess.run(
                ["git", "rev-parse", "--verify", "HEAD~1"],
                cwd=BASE_DIR,
                capture_output=True,
                text=True,
            )
            if has_parent.returncode == 0:
                diff_res = subprocess.run(
                    ["git", "-c", "core.quotepath=false", "diff", "--name-status", "HEAD~1", "HEAD", "--", "data all"],
                    cwd=BASE_DIR,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="ignore",
                )
                for line in diff_res.stdout.splitlines():
                    parts = line.split("\t")
                    if len(parts) < 2:
                        continue
                    status = parts[0].strip()
                    if status.startswith("R") and len(parts) >= 3:
                        old_rel = parts[1].strip('"')
                        new_rel = parts[2].strip('"')
                    elif status in ("A", "M"):
                        new_rel = parts[1].strip('"')
                        old_rel = new_rel if status == "M" else None
                    else:
                        continue

                    fname = os.path.basename(new_rel)
                    if fname in epoch_by_fname:
                        changed_epochs.append(epoch_by_fname[fname])
                        # 若是原地修改既有總檔，讀取修改前 (HEAD~1) 的車次清單一併納入刪除對象
                        if old_rel:
                            prev_blob = subprocess.run(
                                ["git", "show", f"HEAD~1:{old_rel}"],
                                cwd=BASE_DIR,
                                capture_output=True,
                                text=True,
                                encoding="utf-8",
                                errors="ignore",
                            )
                            if prev_blob.returncode == 0 and prev_blob.stdout.strip():
                                try:
                                    old_json = json.loads(prev_blob.stdout)
                                    old_list = old_json.get("TrainInfos", []) if isinstance(old_json, dict) else (old_json if isinstance(old_json, list) else [])
                                    old_ids = {get_train_id(t) for t in old_list if get_train_id(t)}
                                    if old_ids:
                                        extra_delete_ids_by_fname[fname] = old_ids
                                except Exception:
                                    pass
        except Exception as e:
            print(f"⚠️ 無法透過 git 比對異動總檔，改用最新總檔模式 ({e})")

    if changed_epochs:
        changed_epochs.sort(key=lambda x: x[0])
        return changed_epochs, extra_delete_ids_by_fname

    # 備援：取 data all/ 內生效日最新的總檔
    if epochs:
        return [epochs[-1]], extra_delete_ids_by_fname
    return [], extra_delete_ids_by_fname


def update_existing_dates_from_epoch(start_epoch_date, epochs, diagram_cache, ids_cache, extra_delete_ids_by_fname=None):
    """
    針對 data/ 內所有「日期 >= start_epoch_date」的既有 YYYYMMDD.json：
    先以上一個離最近的總檔刪除舊車次，再依例假日規則貼上新總檔車次，並保留特殊車次。
    """
    if not os.path.isdir(OUTPUT_DIR):
        print("⚪ 尚未建立 data/ 資料夾，無既有日期檔需覆蓋修正。")
        return

    target_dates = sorted(
        fname[:-5]
        for fname in os.listdir(OUTPUT_DIR)
        if re.fullmatch(r"\d{8}\.json", fname) and int(fname[:-5]) >= start_epoch_date
    )

    if not target_dates:
        print(f"📌 生效日 {start_epoch_date}（含）之後目前尚無既有日期檔，待日後自動打包月份時將直接套用新總檔。")
        return

    print(f"\n🔄 總檔覆蓋修正模式：鎖定 {start_epoch_date}（含）之後共 {len(target_dates)} 個既有日期檔 ({target_dates[0]} ~ {target_dates[-1]})")
    print("   🛡️ 生效日之前的歷史日期檔不異動；範圍內各日將「刪舊總檔 ➔ 依例假日貼新總檔 ➔ 保留特殊車次」：\n")

    for date_str in target_dates:
        res = write_or_merge_date_file(
            date_str,
            epochs,
            diagram_cache,
            ids_cache,
            extra_delete_ids_by_fname=extra_delete_ids_by_fname,
        )
        if not res:
            continue
        if res["mode"] == "merged":
            dup_note = f"（另替換既有新表 {res['removed_dup']} 筆）" if res["removed_dup"] else ""
            carry_note = f"，含跨日接續 {res['carry_over']} 筆" if res["carry_over"] else ""
            print(
                f"   📅 data/{date_str}.json ({res['day_tag']}) | "
                f"刪舊表[{res['prev_fname']}] {res['removed_prev']} 筆{dup_note} | "
                f"貼新表[{res['epoch_fname']}] {res['added']} 筆（例假日濾除 {res['filtered_out']} 筆{carry_note}）| "
                f"保留特殊車次 {res['kept_special']} 筆 ➔ 共 {res['final']} 筆"
            )
            if res["kept_preview"]:
                suffix = f" ... 等共 {res['kept_special']} 筆" if res["kept_special"] > len(res["kept_preview"]) else ""
                print(f"      ↳ 保留特殊車次：[{', '.join(res['kept_preview'])}{suffix}]")

    print(f"\n✅ 共完成 {len(target_dates)} 個日期檔的總檔替換與特殊車次保留！")


def generate_for_month(target_year, target_month, epochs, diagram_cache, ids_cache, start_day=1):
    days_count = calendar.monthrange(target_year, target_month)[1]
    used_ranges = []

    print(f"\n⏳ 運算 {target_year} 年 {target_month:02d} 月份資料 (套用 {target_year} 年例假日，自 {start_day} 號起寫入)...")

    for d in range(start_day, days_count + 1):
        date_str = f"{target_year}{target_month:02d}{d:02d}"
        res = write_or_merge_date_file(date_str, epochs, diagram_cache, ids_cache)
        if not res:
            continue

        epoch_fname = res["epoch_fname"]
        if used_ranges and used_ranges[-1][2] == epoch_fname:
            used_ranges[-1][1] = date_str
        else:
            used_ranges.append([date_str, date_str, epoch_fname])

    for r_start, r_end, r_fname in used_ranges:
        print(f"   📌 {r_start} ~ {r_end} ➔ 採用 {r_fname}")
    print(f"✅ {target_year} 年 {target_month:02d} 月份 (自 {start_day} 號起) 更新完成！")


def main():
    epochs = discover_diagram_epochs()
    if not epochs and not os.path.exists(FALLBACK_INPUT_FILENAME):
        print(f"❌ 錯誤：在 {DATA_ALL_DIR} 找不到任何改點總表，也沒有備援的 {FALLBACK_INPUT_FILENAME}！")
        return

    tz_tw = timezone(timedelta(hours=8))
    now = datetime.now(tz_tw)
    current_year = now.year
    current_month = now.month
    current_day = now.day
    today_int = int(now.strftime("%Y%m%d"))

    # 印出目前基準區塊分布狀態（區分「目前生效」與「未來待生效」）
    _, today_fname, _ = get_epoch_for_date(today_int, epochs)
    print(f"📚 今日 ({today_int}) 生效基準檔：{today_fname}")
    future_epochs = [(d, fn) for d, fn, _ in epochs if d > today_int]
    if future_epochs:
        print("🔮 偵測到未來改點基準檔（到期自動切換區塊）：")
        for f_date, f_name in future_epochs:
            print(f"   • >={f_date} ➔ {f_name}")

    # ==========================================
    # 🌟 接收 YAML 傳來的環境變數
    # ==========================================
    event_name = os.environ.get('EVENT_NAME', '')
    sim_15 = os.environ.get('SIMULATE_15TH', 'false').lower() == 'true'
    sim_push = os.environ.get('SIMULATE_PUSH', 'false').lower() == 'true'

    is_push = (event_name == 'push') or sim_push
    is_15th_or_later = (current_day >= 15) or sim_15

    if current_month == 12:
        next_year, next_month = current_year + 1, 1
    else:
        next_year, next_month = current_year, current_month + 1
    next_month_check_path = os.path.join(OUTPUT_DIR, f"{next_year}{next_month:02d}01.json")

    need_generate_next_month = False
    if is_15th_or_later:
        if next_year not in HOLIDAYS_BY_YEAR:
            print(f"⚠️ 警告：尚未設定 {next_year} 年例假日名單，暫停輸出 {next_year} 年 {next_month:02d} 月資料！")
        elif os.path.exists(next_month_check_path) and not sim_15:
            print(f"⏩ 偵測到下個月 ({next_year} 年 {next_month} 月) 的檔案已存在，自動排程跳過重複產出！")
        else:
            need_generate_next_month = True

    if not is_push and not need_generate_next_month:
        print("💤 今日無任務：總表未更新，且無需自動產生新月份。")
        return

    print("==================================================")
    print(f"🚀 自動打包開始 | 認知今日: {current_year}/{current_month:02d}/{current_day:02d}")
    print("==================================================")

    diagram_cache = {}
    ids_cache = {}

    # 🎯 條件 1：上傳新總檔 (push / SIMULATE_PUSH)
    # 僅針對「新總檔生效日（含）之後」的既有日期檔：先刪上一個離最近的總檔車次 ➔ 依例假日貼新總檔 ➔ 保留特殊車次
    if is_push:
        pushed_epochs, extra_delete_ids_by_fname = detect_pushed_epochs(epochs, event_name)
        if pushed_epochs:
            start_epoch_date = pushed_epochs[0][0]
            pushed_names = ", ".join(ep[1] for ep in pushed_epochs)
            print(f"🆕 目標總檔：{pushed_names}（起始生效日：{start_epoch_date}）")
            update_existing_dates_from_epoch(
                start_epoch_date,
                epochs,
                diagram_cache,
                ids_cache,
                extra_delete_ids_by_fname=extra_delete_ids_by_fname,
            )

    # 🎯 條件 2：15 號以後自動產生下個月（1 號 ~ 月底）
    if need_generate_next_month:
        print(f"📅 15號觸發模式：產出下個月 ({next_year} 年 {next_month} 月) 1 號到月底的資料。")
        generate_for_month(next_year, next_month, epochs, diagram_cache, ids_cache, start_day=1)

    print("==================================================")
    print("🎉 打包更新作業已全數完成！")


if __name__ == "__main__":
    main()
