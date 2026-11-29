import copy
import json
import os
import re
from datetime import datetime, timedelta

# =================【自動定位根目錄】=================
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if (
    os.path.exists(os.path.join(os.getcwd(), "data all"))
    or os.path.exists(os.path.join(os.getcwd(), "data"))
    or os.path.exists(os.path.join(os.getcwd(), "final_train_diagram.json"))
):
    BASE_DIR = os.getcwd()
elif (
    os.path.exists(os.path.join(os.path.dirname(SCRIPT_DIR), "data all"))
    or os.path.exists(os.path.join(os.path.dirname(SCRIPT_DIR), "data"))
    or os.path.exists(os.path.join(os.path.dirname(SCRIPT_DIR), "final_train_diagram.json"))
):
    BASE_DIR = os.path.dirname(SCRIPT_DIR)
else:
    BASE_DIR = os.getcwd()

# =================【使用者設定區】=================
DEFAULT_YEAR = 2026
INPUT_TXT = os.path.join(BASE_DIR, 'extratrain_data.txt')
DATA_ALL_DIR = os.path.join(BASE_DIR, 'data all')
FINAL_WHITELIST_FILE = os.path.join(BASE_DIR, 'final_train_diagram.json')  # 輔：data all/ 無對應版本時的備援
EXTRA_SOURCE_FILES = [
    os.path.join(BASE_DIR, 'extratrain_data.json'),
]
TARGET_DIR = os.path.join(BASE_DIR, 'data')
PENDING_FILE = os.path.join(BASE_DIR, 'pending_trains.json')

# 預設規則車次清單 (與 auto_delete_trains.py 相同，當目標車次填 ALL 時使用)
RULE_CLASS_0001 = ['6652', '6655', '6629', '6630']
RULE_CLASS_0002 = ['6631', '6632', '6633', '6676', '6677']
ALL_RULE_TRAINS = set(RULE_CLASS_0001 + RULE_CLASS_0002)
# =================================================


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


def load_train_ids_from_file(filepath):
    if not os.path.exists(filepath):
        return set()
    try:
        with open(filepath, 'r', encoding='utf-8') as f:
            data = json.load(f)
        trains = set()
        infos = data.get('TrainInfos', []) if isinstance(data, dict) else data
        if isinstance(infos, list):
            for t in infos:
                if isinstance(t, dict):
                    tn = str(t.get('Train', t.get('TrainNo', ''))).strip()
                    if tn:
                        trains.add(tn)
        return trains
    except Exception:
        return set()


def load_whitelist_epochs():
    """
    載入白名單（以 data all/ 內各改點基準檔為主，根目錄 final_train_diagram.json 為輔）
    回傳: ([(epoch_date, fname, fpath, train_id_set), ...], fallback_id_set)
    """
    epochs = []
    if os.path.isdir(DATA_ALL_DIR):
        for fname in sorted(os.listdir(DATA_ALL_DIR)):
            epoch_date = parse_diagram_epoch_date(fname)
            if epoch_date is None:
                continue
            fpath = os.path.join(DATA_ALL_DIR, fname)
            ids = load_train_ids_from_file(fpath)
            if ids:
                epochs.append((epoch_date, fname, fpath, ids))
    epochs.sort(key=lambda x: x[0])

    fallback_ids = load_train_ids_from_file(FINAL_WHITELIST_FILE)

    if epochs:
        print(f"🔒 白名單模式：以 data all/ 為主（共 {len(epochs)} 個改點時期）：")
        for epoch_date, fname, _, ids in epochs:
            print(f"   • >={epoch_date} ➔ {fname}（鎖定 {len(ids)} 筆）")
        if fallback_ids:
            print(f"   • 備援 (輔) ➔ {os.path.basename(FINAL_WHITELIST_FILE)}（鎖定 {len(fallback_ids)} 筆）")
    elif fallback_ids:
        print(f"🔒 白名單模式：data all/ 無改點檔，改用備援 {os.path.basename(FINAL_WHITELIST_FILE)}（鎖定 {len(fallback_ids)} 筆）")
    else:
        print("⚠️ 警告：data all/ 與 final_train_diagram.json 皆無有效白名單資料。")

    return epochs, fallback_ids


def get_whitelist_for_date(date_str, whitelist_epochs, fallback_ids):
    """依據目標日期取得對應生效的白名單（優先 data all/，找不到才退回 final_train_diagram.json）"""
    try:
        d_int = int(str(date_str).replace('-', '').strip())
    except Exception:
        return os.path.basename(FINAL_WHITELIST_FILE), fallback_ids

    for epoch_date, fname, _, ids in reversed(whitelist_epochs):
        if d_int >= epoch_date:
            return f"data all/{fname}", ids

    return os.path.basename(FINAL_WHITELIST_FILE), fallback_ids


def build_source_file_list(whitelist_epochs):
    """
    組合來源檔載入順序（後者覆蓋前者）：
    1. 根目錄 final_train_diagram.json（輔）
    2. data all/ 內各期改點檔（依日期由舊到新）
    3. 根目錄 final_train_diagram_*.json（自動掃描含加班車的來源檔，且不加入白名單鎖定）
    4. extratrain_data.json（臨時加班車專屬來源，優先權最高）
    """
    ordered = []
    if os.path.exists(FINAL_WHITELIST_FILE):
        ordered.append((os.path.basename(FINAL_WHITELIST_FILE), FINAL_WHITELIST_FILE))
    for _, fname, fpath, _ in whitelist_epochs:
        ordered.append((f"data all/{fname}", fpath))

    # 🌟 自動掃描根目錄的 final_train_diagram_*.json（如 final_train_diagram_1151229.json）
    root_diagrams = []
    for fname in sorted(os.listdir(BASE_DIR)):
        if fname.startswith('final_train_diagram_') and fname.endswith('.json'):
            fpath = os.path.join(BASE_DIR, fname)
            if os.path.isfile(fpath):
                epoch_date = parse_diagram_epoch_date(fname) or 0
                root_diagrams.append((epoch_date, fname, fpath))
    root_diagrams.sort(key=lambda x: (x[0], x[1]))
    for _, fname, fpath in root_diagrams:
        ordered.append((fname, fpath))

    for extra_path in EXTRA_SOURCE_FILES:
        ordered.append((os.path.basename(extra_path), extra_path))
    return ordered


def load_sources(file_entries):
    """
    載入多個來源 JSON 檔案（相容 {"TrainInfos": [...]} 與純陣列 [...] 格式）
    回傳格式: { "車次": {"data": 車次物件, "source": "實際採用的來源檔"} }
    """
    source_map = {}
    for display_name, filepath in file_entries:
        if not os.path.exists(filepath):
            print(f"⚠️ 找不到來源檔 {display_name}，已略過。")
            continue
        try:
            with open(filepath, 'r', encoding='utf-8') as f:
                data = json.load(f)

            infos = data.get('TrainInfos', []) if isinstance(data, dict) else data
            if not isinstance(infos, list):
                print(f"⚠️ {display_name} 格式不符（非陣列或無 TrainInfos），已略過。")
                continue

            count = 0
            for t in infos:
                if isinstance(t, dict) and 'Train' in t:
                    tn = str(t['Train']).strip()
                    if not tn:
                        continue
                    source_map[tn] = {'data': t, 'source': display_name}
                    count += 1
            print(f"📂 成功載入來源檔 [{display_name}]: 共 {count} 筆車次")
        except Exception as e:
            print(f"❌ 讀取來源檔 {display_name} 發生錯誤: {e}")

    return source_map


def has_english_char(s):
    return bool(re.search(r'[a-zA-Z]', str(s)))


def get_train_summary(train_obj):
    try:
        times = train_obj.get('TimeInfos', [])
        if not times:
            return "無時刻資料"
        start_stn = times[0].get('Station', '?')
        end_stn = times[-1].get('Station', '?')
        dep_time = times[0].get('DEPTime', '??:??')
        arr_time = times[-1].get('ARRTime', '??:??')
        return f"{start_stn}({dep_time}) -> {end_stn}({arr_time})"
    except Exception:
        return "資料解析異常"


def is_valid_date(year, month, day):
    try:
        datetime(year, month, day)
        return True
    except ValueError:
        return False


def generate_date_range(start_dt, end_dt):
    date_list = []
    curr = start_dt
    while curr <= end_dt:
        date_list.append(curr.strftime("%Y%m%d"))
        curr += timedelta(days=1)
    return date_list


def parse_date(line):
    # 先讀取該行是否明確標註西元年份（例如 2027年1月1日），未標註則沿用 DEFAULT_YEAR
    year_match = re.search(r'(\d{4})年', line)
    line_year = int(year_match.group(1)) if year_match else DEFAULT_YEAR

    # 清除車次編號（保護後方接年/月/日的數字不被誤刪）
    line = re.sub(r'(?<!\d)\d{3,5}(?!\d|[年月日])[A-Z]*[\u4e00-\u9fa5]*次?', '', line)
    line = re.sub(r'\d{1,2}:\d{1,2}(:\d{1,2})?', '', line)
    line = line.replace('～', '~').replace('；', '、').replace('至', '~').replace('-', '~')
    line = re.sub(r'\(\d+天\)', '', line)

    all_dates = set()

    # 支援跨月與跨年區間（例：12月31日~1月2日、2026年12月31日~2027年1月2日）
    cross_month_pattern = r'(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日]?\s*~\s*(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日]?'
    cross_matches = re.finditer(cross_month_pattern, line)
    for match in cross_matches:
        y1 = int(match.group(1)) if match.group(1) else line_year
        m1, d1 = int(match.group(2)), int(match.group(3))
        m2, d2 = int(match.group(5)), int(match.group(6))
        y2 = int(match.group(4)) if match.group(4) else (y1 + 1 if (m2, d2) < (m1, d1) else y1)
        if is_valid_date(y1, m1, d1) and is_valid_date(y2, m2, d2):
            all_dates.update(generate_date_range(datetime(y1, m1, d1), datetime(y2, m2, d2)))

    line_clean = re.sub(cross_month_pattern, '', line)
    month_iter = list(re.finditer(r'(?:(\d{4})年)?(\d{1,2})月', line_clean))

    current_year = line_year
    for i, match in enumerate(month_iter):
        if match.group(1):
            current_year = int(match.group(1))
        month = int(match.group(2))
        if month < 1 or month > 12:
            continue

        start_idx = match.end()
        if i + 1 < len(month_iter):
            end_idx = month_iter[i + 1].start()
            content = line_clean[start_idx:end_idx]
        else:
            content = line_clean[start_idx:]

        clean_content = re.sub(r'[^\d~]+', '、', content)
        parts = clean_content.split('、')

        for part in parts:
            if '~' in part:
                try:
                    s_str, e_str = part.split('~')
                    if s_str and e_str:
                        s, e = int(s_str), int(e_str)
                        for d in range(s, e + 1):
                            if is_valid_date(current_year, month, d):
                                all_dates.add(f"{current_year}{month:02d}{d:02d}")
                except Exception:
                    pass
            else:
                try:
                    if part.strip():
                        d = int(part)
                        if is_valid_date(current_year, month, d):
                            all_dates.add(f"{current_year}{month:02d}{d:02d}")
                except Exception:
                    pass

    return sorted(list(all_dates))


def parse_trains(line):
    line_no_year = re.sub(r'\d{4}年', '', line)
    matches = re.findall(r'(?<!\d)(\d{3,5}(?!\d|[年月日])[A-Z]*[\u4e00-\u9fa5]*)次?', line_no_year)
    valid_trains = []
    for tn in matches:
        tn = tn.rstrip('次')
        if tn != str(DEFAULT_YEAR) and tn:
            valid_trains.append(tn)
    return valid_trains


def sort_trains_logic(train_list):
    def key_func(t):
        tn = str(t.get('Train', t.get('TrainNo', '')))
        match = re.match(r'^(\d+)(.*)$', tn)
        if match:
            return (int(match.group(1)), match.group(2))
        return (999999, tn)
    return sorted(train_list, key=key_func)


# =====================================================================
# 🌟 與 change/auto_delete_trains.py 相同的日期與車次比對機制
# =====================================================================
def is_date_matched(date_str, target_filters):
    """
    支援：
    - ALL (空清單)：所有日期
    - 8 碼指定單日 (YYYYMMDD，如 20261101)
    - 6 碼指定年月 (YYYYMM，如 202611)
    - 4 碼指定月日 (MMDD，如 1101)
    - 1~2 碼指定月份 (MM，如 11 或 1)
    """
    if not target_filters:
        return True
    if len(date_str) != 8:
        return False

    for raw_f in target_filters:
        f = raw_f.replace('-', '').replace('/', '').strip()
        if len(f) == 8 and date_str == f:
            return True
        elif len(f) == 6 and date_str.startswith(f):
            return True
        elif len(f) == 4 and date_str[4:8] == f:
            return True
        elif len(f) <= 2 and f.isdigit() and date_str[4:6] == f.zfill(2):
            return True
    return False


def resolve_new_carclass(train_no, target_carclass_input):
    """
    若指定具體 CarClass (如 110F、1280) 則直接使用；
    若填 AUTO 且車次屬於 0001/0002 清單，則自動套用對應車種。
    """
    if target_carclass_input.upper() == 'AUTO':
        if train_no in RULE_CLASS_0001:
            return '0001'
        elif train_no in RULE_CLASS_0002:
            return '0002'
        return None
    return target_carclass_input


def run_custom_carclass_update():
    """
    🌟 當 GitHub Actions 按鈕開啟時，依指定車次與日期/月份批次變更 CarClass
    """
    enable_flag = os.environ.get('ENABLE_CARCLASS_CHANGE', 'false').strip().lower()
    target_trains_input = os.environ.get('TARGET_TRAINS', '').strip()
    target_months_input = os.environ.get('TARGET_MONTHS', '').strip()
    target_carclass_input = os.environ.get('TARGET_CARCLASS', '').strip()

    if enable_flag != 'true' and not (target_trains_input and target_months_input and target_carclass_input):
        return

    print("\n" + "=" * 70)
    print("🎨 啟動【指定車次 CarClass 批次變更】功能")
    print("=" * 70)

    if not target_trains_input or not target_months_input or not target_carclass_input:
        print("❌ 錯誤：已開啟 CarClass 變更功能，但未完整提供「目標車次」、「目標時間」或「目標 CarClass」參數。")
        return

    if target_trains_input.upper() == 'ALL':
        target_trains = ALL_RULE_TRAINS
    else:
        target_trains = set([t.strip() for t in re.split(r'[,\s，、]+', target_trains_input) if t.strip()])

    target_filters = []
    if target_months_input.upper() != 'ALL':
        target_filters = [m.strip() for m in re.split(r'[,\s，、]+', target_months_input) if m.strip()]

    print(f"🎯 目標車次: {', '.join(sorted(target_trains))}")
    print(f"📅 目標時間: {', '.join(target_filters) if target_filters else '所有時間 (ALL)'}")
    print(f"🏷️ 目標 CarClass: {target_carclass_input}")
    print("-" * 70)

    total_updated = 0
    modified_files = []

    if os.path.exists(TARGET_DIR):
        for filename in sorted(os.listdir(TARGET_DIR)):
            if not filename.endswith('.json'):
                continue

            date_str = filename.replace('.json', '')
            if not is_date_matched(date_str, target_filters):
                continue

            filepath = os.path.join(TARGET_DIR, filename)
            try:
                with open(filepath, 'r', encoding='utf-8') as f:
                    daily_data = json.load(f)

                train_list = []
                if isinstance(daily_data, dict) and "TrainInfos" in daily_data:
                    train_list = daily_data["TrainInfos"]
                elif isinstance(daily_data, list):
                    train_list = daily_data

                affected = 0
                for t in train_list:
                    if not isinstance(t, dict):
                        continue
                    t_no = str(t.get("TrainNo", t.get("Train", ""))).strip()
                    if t_no in target_trains:
                        new_cls = resolve_new_carclass(t_no, target_carclass_input)
                        if new_cls and str(t.get("CarClass", "")) != new_cls:
                            old_cls = t.get("CarClass", "無")
                            t["CarClass"] = new_cls
                            affected += 1
                            print(f"  🔄 [{date_str}.json] 車次 {t_no}: CarClass {old_cls} -> {new_cls}")

                if affected > 0:
                    with open(filepath, 'w', encoding='utf-8') as f:
                        json.dump(daily_data, f, ensure_ascii=False, indent=2)
                    total_updated += affected
                    modified_files.append(date_str)

            except Exception as e:
                print(f"❌ 處理 {filename} 時發生錯誤: {e}")

    if os.path.exists(PENDING_FILE):
        try:
            with open(PENDING_FILE, 'r', encoding='utf-8') as f:
                pending_data = json.load(f)
            pending_changed = False
            for d_str, p_trains in pending_data.items():
                if not is_date_matched(d_str, target_filters):
                    continue
                for t in p_trains:
                    if not isinstance(t, dict):
                        continue
                    t_no = str(t.get("TrainNo", t.get("Train", ""))).strip()
                    if t_no in target_trains:
                        new_cls = resolve_new_carclass(t_no, target_carclass_input)
                        if new_cls and str(t.get("CarClass", "")) != new_cls:
                            old_cls = t.get("CarClass", "無")
                            t["CarClass"] = new_cls
                            total_updated += 1
                            pending_changed = True
                            print(f"  🔄 [pending_trains.json ({d_str})] 車次 {t_no}: CarClass {old_cls} -> {new_cls}")

            if pending_changed:
                modified_files.append("pending_trains.json")
                with open(PENDING_FILE, 'w', encoding='utf-8') as f:
                    json.dump(pending_data, f, ensure_ascii=False, indent=2)
        except Exception as e:
            print(f"❌ 處理 {PENDING_FILE} 時發生錯誤: {e}")

    print("-" * 70)
    if total_updated > 0:
        print(f"✅ CarClass 變更完畢！共於 {len(modified_files)} 個檔案中，成功更新 {total_updated} 筆車次。")
    else:
        print("⚪ 掃描完畢，沒有找到需要變更 CarClass 的車次（或目標車次已是該 CarClass）。")


def process_text_update():
    run_txt_flag = os.environ.get('RUN_TEXT_UPDATE', 'true').strip().lower()
    if run_txt_flag == 'false':
        print("⏩ 已略過 extratrain_data.txt 解析步驟。")
        return

    if not os.path.exists(INPUT_TXT):
        print(f"❌ 找不到 {INPUT_TXT}，請確認是否已將公告貼入該檔案。")
        return

    print(f"⚙️  目前預設年份: {DEFAULT_YEAR}（文字中標註 YYYY年 時會優先採用該年份）")
    whitelist_epochs, fallback_whitelist = load_whitelist_epochs()

    source_entries = build_source_file_list(whitelist_epochs)
    source_map = load_sources(source_entries)
    if not source_map:
        print("❌ 所有來源檔皆無法讀取或無有效車次資料，略過 TXT 匯入。")
        return

    updates = {}
    train_sources_log = {}

    print(f"\n📖 正在讀取並解析 {os.path.basename(INPUT_TXT)} ...")
    print("-" * 70)

    with open(INPUT_TXT, 'r', encoding='utf-8') as f:
        lines = f.readlines()

    valid_count = 0
    pending_dates = None

    for idx, line in enumerate(lines):
        line = line.strip()
        if not line or line.startswith('#') or line.startswith('//'):
            continue

        found_dates = parse_date(line)
        if found_dates:
            pending_dates = found_dates

        train_nos = parse_trains(line)

        if train_nos:
            date_display = f"{pending_dates[0]} 等 {len(pending_dates)} 天" if pending_dates else "無日期"
            print(f"🔍 行 {idx + 1}: 抓到日期 [{date_display}] | 車次 {train_nos}")

            if not pending_dates:
                print("   ↳ ⚠️ 失敗: 找不到有效日期")
                continue

            for train_no in train_nos:
                if train_no not in source_map:
                    print(f"   ↳ ❌ 跳過 [{train_no}] (於所有來源檔中皆查無此車次)")
                    continue

                matched_info = source_map[train_no]
                proc_train = copy.deepcopy(matched_info['data'])
                matched_source_str = matched_info['source']
                train_sources_log[train_no] = matched_source_str

                if has_english_char(train_no):
                    proc_train['CarClass'] = "1280"

                allowed_dates = []
                blocked_info = []

                # 🌟 逐日檢查該日期對應的基準檔白名單（以 data all/ 為主，final_train_diagram.json 為輔）
                for d in pending_dates:
                    wl_name, wl_ids = get_whitelist_for_date(d, whitelist_epochs, fallback_whitelist)
                    if train_no in wl_ids:
                        blocked_info.append(f"{d}({wl_name})")
                        continue
                    allowed_dates.append(d)
                    if d not in updates:
                        updates[d] = []
                    existing = [str(t['Train']) for t in updates[d]]
                    if train_no not in existing:
                        updates[d].append(copy.deepcopy(proc_train))

                if not allowed_dates:
                    print(f"   ↳ 🛡️ 跳過 [{train_no}] (所有目標日期皆受白名單保護: {', '.join(blocked_info[:3])}{'...' if len(blocked_info) > 3 else ''})")
                    continue

                valid_count += 1
                if blocked_info:
                    print(f"   ↳ ✅ 部分解析 [{train_no}] (來源: {matched_source_str} | 套用 {len(allowed_dates)} 天，跳過白名單保護 {len(blocked_info)} 天)")
                else:
                    print(f"   ↳ ✅ 成功解析 [{train_no}] (成功偵測來源: {matched_source_str})")

    print("-" * 70)
    print(f"✅ 解析完成！共產生 {valid_count} 筆有效指令。\n")

    if valid_count == 0:
        print("⚠️ 提示: extratrain_data.txt 沒有產生任何有效更新。")
        return

    print("=" * 80)
    print("      【 全 局 預 覽 模 式 】      ")
    print("=" * 80)

    sorted_dates = sorted(updates.keys())
    data_tasks = []

    # 讀取既有 pending_trains.json，供超出 data/ 範圍的日期直接新增或覆蓋時刻
    pending_data = {}
    if os.path.exists(PENDING_FILE):
        try:
            with open(PENDING_FILE, 'r', encoding='utf-8') as f:
                loaded = json.load(f)
                if isinstance(loaded, dict):
                    pending_data = loaded
        except Exception as e:
            print(f"⚠️ 讀取既有的 {os.path.basename(PENDING_FILE)} 失敗，將建立新暫存物件: {e}")

    pending_modified = False
    os.makedirs(TARGET_DIR, exist_ok=True)

    for date_str in sorted_dates:
        raw_list = updates[date_str]
        new_list = sort_trains_logic(raw_list)

        target_path = os.path.join(TARGET_DIR, f"{date_str}.json")
        file_exists = os.path.exists(target_path)
        logs = []

        if file_exists:
            # 情況 A：data/ 內已有該日期檔 ➔ 直接更新或新增至 data/YYYYMMDD.json
            target_json = {"TrainInfos": []}
            try:
                with open(target_path, 'r', encoding='utf-8') as f:
                    target_json = json.load(f)
            except Exception:
                pass

            t_trains = target_json.get('TrainInfos', [])
            preview_trains = copy.deepcopy(t_trains)
            preview_map = {str(t.get('Train', t.get('TrainNo', ''))).strip(): t for t in preview_trains if isinstance(t, dict)}

            for item in new_list:
                tn = str(item['Train']).strip()
                info_str = get_train_summary(item)
                src_label = train_sources_log.get(tn, "未知來源")

                if tn in preview_map:
                    preview_map[tn]['TimeInfos'] = item['TimeInfos']
                    logs.append(f"更新   | {tn:<6} | {info_str:<35} | 覆蓋時刻 (來源: {src_label})")
                else:
                    note = f"英->1280 (來源: {src_label})" if item.get('CarClass') == "1280" and has_english_char(tn) else f"來源: {src_label}"
                    preview_trains.append(item)
                    preview_map[tn] = item
                    logs.append(f"新增   | {tn:<6} | {info_str:<35} | {note}")

            data_tasks.append({
                'path': target_path,
                'json_data': {'TrainInfos': preview_trains},
                'date': date_str,
            })

            print(f"📅 日期: {date_str} (更新 data/{date_str}.json) - {len(logs)} 筆")
        else:
            # 情況 B：超出目前 data/ 日期檔範圍 ➔ 轉存或覆蓋時刻到 pending_trains.json
            existing_pending_list = copy.deepcopy(pending_data.get(date_str, []))
            if not isinstance(existing_pending_list, list):
                existing_pending_list = []

            pending_map = {
                str(t.get('Train', t.get('TrainNo', ''))).strip(): t
                for t in existing_pending_list
                if isinstance(t, dict)
            }

            for item in new_list:
                tn = str(item['Train']).strip()
                info_str = get_train_summary(item)
                src_label = train_sources_log.get(tn, "未知來源")

                if tn in pending_map:
                    pending_map[tn]['TimeInfos'] = item['TimeInfos']
                    pending_map[tn].pop('Timetables', None)
                    logs.append(f"更新暫存 | {tn:<6} | {info_str:<35} | 覆蓋時刻 (來源: {src_label})")
                else:
                    note = f"英->1280 (來源: {src_label})" if item.get('CarClass') == "1280" and has_english_char(tn) else f"來源: {src_label}"
                    existing_pending_list.append(item)
                    pending_map[tn] = item
                    logs.append(f"新增暫存 | {tn:<6} | {info_str:<35} | {note}")

            pending_data[date_str] = sort_trains_logic(existing_pending_list)
            pending_modified = True

            print(f"📅 日期: {date_str} (超出 data/ 範圍 ➔ 轉存 pending_trains.json) - {len(logs)} 筆")

        for log in logs:
            print(log)
        print("-" * 80)

    print("\n🚀 機器人自動確認，開始寫入檔案...")
    for task in data_tasks:
        with open(task['path'], 'w', encoding='utf-8') as f:
            json.dump(task['json_data'], f, ensure_ascii=False, indent=2)
        print(f"✅ 已儲存 data/{task['date']}.json")

    if pending_modified:
        sorted_pending = {k: pending_data[k] for k in sorted(pending_data.keys())}
        with open(PENDING_FILE, 'w', encoding='utf-8') as f:
            json.dump(sorted_pending, f, ensure_ascii=False, indent=2)
        print(f"🟡 已更新 pending_trains.json（目前暫存共 {len(sorted_pending)} 個日期）")

    # 🔒 保留 extratrain_data.txt 內容不清空
    print("\n🎉 extratrain_data.txt 匯入完成！(已保留 extratrain_data.txt 內容)")


if __name__ == "__main__":
    # 1. 先執行公告文字檔匯入
    process_text_update()
    # 2. 若按鈕有開啟 CarClass 變更，接著針對指定日期與車次強制覆寫 CarClass
    run_custom_carclass_update()
