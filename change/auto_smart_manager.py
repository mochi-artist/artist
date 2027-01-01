import copy
import json
import os
import re
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone

import requests

# ================= 自動定位根目錄 =================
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

# ================= 設定區 =================
TARGET_DIR = os.path.join(BASE_DIR, "data")
DATA_ALL_DIR = os.path.join(BASE_DIR, "data all")
MASTER_FILE_PATH = os.path.join(BASE_DIR, "final_train_diagram.json")  # 僅作 data all/ 無對應版本時的備援
PENDING_FILE = os.path.join(BASE_DIR, "pending_trains.json")
CATCH_LOG_FILE = os.path.join(BASE_DIR, "catch_log.txt")               # 僅顯示：預備等著抓的暫存車次 (pending_trains.json)
MERGED_HISTORY_FILE = os.path.join(BASE_DIR, "merged_history.txt")     # 專門顯示：已經抓進 data/ 檔案內的所有加班車
TRAIN_ID_KEY = "Train"

# 自動取得台灣時間 (UTC+8)「今天」的 YYYYMMDD 數值
TW_NOW = datetime.now(timezone.utc) + timedelta(hours=8)
START_DATE = int(TW_NOW.strftime("%Y%m%d"))

EXCLUDE_PREFIXES = ["29", "47", "48", "49", "6631", "6632", "6633"]
EXCLUDE_KEYWORDS = ["(林)", "(高)"]

# 外部資料抓進來時自動替換的站碼（相容外部倉庫仍使用舊樹調代碼 1045）
STATION_CODE_REMAP = {
    "1045": "1998",
}

# 抓取順序：朋友倉庫優先抓取，原作者排第二
TARGETS = [
    ("朋友倉庫", "mochi-artist", "TRA-Timetable-Data", "Timetable-Json"),
    ("原作者倉庫", "billy1125", "billy1125.github.io", "data"),
]

# GitHub API 與 Raw 下載標頭分離
GITHUB_TOKEN = os.environ.get("GITHUB_TOKEN", "").strip()
API_HEADERS = {
    "Accept": "application/vnd.github+json",
    "User-Agent": "mochi-artist-smart-manager/1.0",
}
if GITHUB_TOKEN:
    API_HEADERS["Authorization"] = f"Bearer {GITHUB_TOKEN}"

RAW_HEADERS = {
    "User-Agent": "mochi-artist-smart-manager/1.0",
}

CHINESE_NAME_MAP = {
    "taroko": "太魯閣", "kuaimu": "檜木", "puyuma": "普悠瑪",
    "zhongxing": "中興號", "direct": "直達車", "tze_chiang": "自強",
    "alishan_local": "阿里山號", "tze_chiang_diesel": "柴自強",
    "emu1200": "紅斑馬", "emu300": "EMU300", "emu3000": "騰雲座",
    "chu_kuang": "莒光", "chushan1": "祝山", "chushan2": "祝山",
    "skip_stop": "跳站", "local": "區間", "alishan": "阿里山",
    "all_stop": "站站停", "local_express": "區快", "fu_hsing": "復興",
    "ordinary": "普快", "theme": "主題", "special": "專車", "others": "其他"
}

FALLBACK_C_MAP = {
    "1100": "tze_chiang", "1101": "tze_chiang", "1102": "taroko", "1107": "puyuma", "1108": "tze_chiang", "110A": "tze_chiang",
    "1110": "chu_kuang", "1111": "chu_kuang", "1112": "chu_kuang", "1114": "chu_kuang", "1115": "chu_kuang",
    "1120": "fu_hsing", "1121": "fu_hsing", "1122": "fu_hsing",
    "1130": "local", "1131": "local", "1132": "local_express",
    "1140": "ordinary", "1141": "ordinary"
}

RULE_CLASS_0001 = ['6652', '6655', '6629', '6630']
RULE_CLASS_0002 = ['6631', '6632', '6633', '6676', '6677']

TEMP_110F_RULES = {
    "20260925": ["2183", "3231"], "20260926": ["3010", "3035"],
    "20260927": ["3001", "3018", "3021"], "20260928": ["3006", "1038"],
    "20260929": ["2013", "2244"], "20260930": ["2123", "2184", "2223"],
    "20261001": ["2128", "3177", "3228", "2257"], "20261002": ["2144", "2203", "2264"],
    "20261003": ["6725A", "6725", "6725B"], "20261004": ["2183", "3231"],
    "20261005": ["3010", "3035"], "20261006": ["3001", "3018", "3021"],
    "20261007": ["3006", "1038"], "20261008": ["2013", "2244"],
    "20261009": ["2183", "3231"], "20261010": ["3010", "3035"],
    "20261011": ["3001", "3018", "3021"], "20261012": ["3006", "1038"],
    "20261013": ["2013", "2244"], "20261014": ["2143", "2204", "2263"],
    "20261015": ["2124", "2163", "2224"], "20261016": ["2143", "2204", "2263"],
    "20261017": ["2124", "2163", "2224"], "20261018": ["6725A", "6725", "6725B"],
    "20261019": ["2183", "3231"], "20261020": ["3010", "3035"],
    "20261021": ["3001", "3018", "3021"], "20261022": ["3006", "1038"],
    "20261023": ["2013", "2244"], "20261024": ["2183", "3231"],
    "20261025": ["3010", "3035"], "20261026": ["3001", "3018", "3021"],
    "20261027": ["3006", "1038"], "20261028": ["2013", "2244"],
    "20261029": ["2143", "2204", "2263"], "20261030": ["2124", "2163", "2224"],
    "20261031": ["6725A", "6725", "6725B"], "20261101": ["2183", "3231"],
    "20261102": ["3010", "3035"], "20261103": ["3001", "3018", "3021"],
    "20261104": ["3006", "1038"], "20261105": ["2013", "2244"],
    "20261106": ["2183", "3231"], "20261107": ["3010", "3035"],
    "20261108": ["3001", "3018", "3021"], "20261109": ["3006", "1038"],
    "20261110": ["2013", "2244"], "20261111": ["2123", "2184", "2223"],
    "20261112": ["2128", "3177", "3228", "2257"], "20261113": ["2144", "2203", "2264"],
    "20261114": ["6725A", "6725", "6725B"], "20261115": ["2183", "3231"],
    "20261116": ["3010", "3035"], "20261117": ["3001", "3018", "3021"],
    "20261118": ["3006", "1038"], "20261119": ["2013", "2244"],
    "20261120": ["2183", "3231"], "20261121": ["3010", "3035"],
    "20261122": ["3001", "3018", "3021"], "20261123": ["3006", "1038"],
    "20261124": ["2013", "2244"], "20261125": ["2143", "2204", "2263"],
    "20261126": ["2124", "2163", "2224"], "20261127": ["2143", "2204", "2263"],
    "20261128": ["2124", "2163", "2224"], "20261129": ["6725A", "6725", "6725B"],
    "20261130": ["2183", "3231"], "20261201": ["3010", "3035"],
    "20261202": ["3001", "3018", "3021"], "20261203": ["3006", "1038"],
    "20261204": ["2013", "2244"], "20261205": ["6725A", "6725", "6725B"],
    "20261206": ["2183", "3231"], "20261207": ["3010", "3035"],
    "20261208": ["3001", "3018", "3021"], "20261209": ["3006", "1038"],
    "20261210": ["2013", "2244"], "20261211": ["2123", "2184", "2223"],
    "20261212": ["2128", "3177", "3228", "2257"], "20261213": ["2144", "2203", "2264"]
}
# =========================================


def remap_station_code(code):
    raw = str(code or "").strip()
    return STATION_CODE_REMAP.get(raw, raw)


def parse_time_to_seconds(t_str):
    """將 HH:MM 或 HH:MM:SS 轉為自 00:00:00 起算的秒數"""
    s = str(t_str or "").strip()
    m = re.match(r"^(\d{1,2}):(\d{2})(?::(\d{2}))?$", s)
    if not m:
        return None
    h, mi, sec = int(m.group(1)), int(m.group(2)), int(m.group(3) or 0)
    return h * 3600 + mi * 60 + sec


def get_stop_primary_seconds(stop_info):
    """取得單一站點的主要時間秒數（優先 ARRTime，缺漏時改看 DEPTime）"""
    if not isinstance(stop_info, dict):
        return None
    arr_sec = parse_time_to_seconds(stop_info.get("ARRTime", ""))
    if arr_sec is not None:
        return arr_sec
    return parse_time_to_seconds(stop_info.get("DEPTime", ""))


def get_train_signature(t):
    """建立車次識別簽章 (車次編號, 首站站碼, 首站時刻)，供同日不同時段切分併存與去重"""
    tid = str(t.get(TRAIN_ID_KEY, t.get("TrainNo", ""))).strip()
    tts = t.get("TimeInfos", t.get("Timetables", []))
    if tts and isinstance(tts[0], dict):
        first_st = remap_station_code(tts[0].get("Station", tts[0].get("StationID", "")))
        first_time = str(tts[0].get("ARRTime") or tts[0].get("DEPTime") or "").strip()
        return (tid, first_st, first_time)
    return (tid, "", "")


def split_train_at_4am(train):
    """
    將首站落在 00:00:00~03:59:59 的車次於 04:00:00 處剪開：
    - before_train: 僅保留 00:00:00~03:59:59 區段（剪下移至前一日 D-1）
    - after_train:  保留 04:00:00（含）以後區段（留在當日 D）
    兩段皆重編 Order 由 "1" 開始。
    """
    list_key = "TimeInfos" if "TimeInfos" in train else ("Timetables" if "Timetables" in train else None)
    if not list_key:
        return None, train

    time_infos = train.get(list_key, [])
    cut_idx = -1
    for i, info in enumerate(time_infos):
        arr_sec = parse_time_to_seconds(info.get("ARRTime", ""))
        dep_sec = parse_time_to_seconds(info.get("DEPTime", ""))
        if (arr_sec is not None and arr_sec >= 4 * 3600) or (dep_sec is not None and dep_sec >= 4 * 3600):
            cut_idx = i
            break

    if cut_idx == -1:
        # 整班車都在 00:00:00~03:59:59 跑完 -> 全數剪到前一日，當日不留
        before_infos = copy.deepcopy(time_infos)
        after_infos = []
    else:
        before_infos = copy.deepcopy(time_infos[:cut_idx])
        after_infos = copy.deepcopy(time_infos[cut_idx:])

    before_train = None
    if len(before_infos) > 0:
        for idx, st in enumerate(before_infos, 1):
            if "Order" in st:
                st["Order"] = str(idx)
        before_train = copy.deepcopy(train)
        before_train[list_key] = before_infos
        before_train["_moved_from_next_day"] = True

    after_train = None
    if len(after_infos) > 1:
        for idx, st in enumerate(after_infos, 1):
            if "Order" in st:
                st["Order"] = str(idx)
        after_train = copy.deepcopy(train)
        after_train[list_key] = after_infos

    return before_train, after_train


def find_4am_cutoff_index(time_infos):
    """僅針對『首站時間 >= 04:00』的車次，偵測跨過午夜 (00:00~03:59) 後進入 04:00+ 的切點"""
    if not time_infos:
        return -1

    first_sec = get_stop_primary_seconds(time_infos[0])
    if first_sec is None or first_sec < 4 * 3600:
        return -1

    has_early_morning = False
    for i, info in enumerate(time_infos):
        arr_sec = parse_time_to_seconds(info.get("ARRTime", ""))
        dep_sec = parse_time_to_seconds(info.get("DEPTime", ""))
        is_early = (arr_sec is not None and 0 <= arr_sec < 4 * 3600) or (dep_sec is not None and 0 <= dep_sec < 4 * 3600)
        is_at_or_after_4am = (arr_sec is not None and arr_sec >= 4 * 3600) or (dep_sec is not None and dep_sec >= 4 * 3600)

        if has_early_morning and is_at_or_after_4am:
            return i
        if is_early:
            has_early_morning = True

    return -1


def split_cross_day_trains(train_list):
    """
    回傳 (prev_day_trains, current_day_trains, next_day_trains)：
    1. 第一個車站時間在 00:00:00~03:59:59：將 00:00:00~03:59:59 區段剪下移至前一日 (D-1)；當日 (D) 改由 04:00 開始輸出。
    2. 前晚 (>= 04:00) 開出且跨過午夜進入 04:00+：04:00 前留當日 (D)，04:00 後切分至隔日 (D+1)。
    """
    prev_day_trains = []
    current_day_trains = []
    next_day_trains = []

    for train in train_list:
        time_infos = train.get("TimeInfos", train.get("Timetables", []))
        if not time_infos:
            current_day_trains.append(train)
            continue

        # 已於前次執行從隔日移入暫存檔 (pending) 的車次，維持在當日不再重複往更前一天移
        if train.get("_moved_from_next_day"):
            current_day_trains.append(train)
            continue

        # 規則 1：第一個車站時間落在 00:00:00~03:59:59 -> 剪下 00:00:00~03:59:59 移至前一日，當日由 04:00 起輸出
        first_sec = get_stop_primary_seconds(time_infos[0])
        if first_sec is not None and 0 <= first_sec < 4 * 3600:
            before_4am, after_4am = split_train_at_4am(train)
            if before_4am is not None:
                prev_day_trains.append(before_4am)
            if after_4am is not None:
                current_day_trains.append(after_4am)
            continue

        # 規則 2：前晚開出且跨午夜跑進隔日 04:00+ 的夜車
        cutoff_idx = find_4am_cutoff_index(time_infos)
        if cutoff_idx != -1:
            list_key = "TimeInfos" if "TimeInfos" in train else "Timetables"
            train_part1 = copy.deepcopy(train)
            train_part1[list_key] = time_infos[:cutoff_idx]
            if len(train_part1[list_key]) > 0:
                current_day_trains.append(train_part1)

            part2_infos = copy.deepcopy(time_infos[cutoff_idx:])
            if len(part2_infos) > 1:
                for idx, st in enumerate(part2_infos, 1):
                    if "Order" in st:
                        st["Order"] = str(idx)
                train_part2 = copy.deepcopy(train)
                train_part2[list_key] = part2_infos
                next_day_trains.append(train_part2)
        else:
            current_day_trains.append(train)

    return prev_day_trains, current_day_trains, next_day_trains


def get_filename_date(filename):
    try:
        clean_name = filename.replace(".json", "").replace("-", "").strip()
        return int(clean_name)
    except Exception:
        return 0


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


def fetch_json(url):
    if not url:
        return None
    try:
        res = requests.get(url, headers=RAW_HEADERS, timeout=20)
        return res.json() if res.status_code == 200 else None
    except Exception:
        return None


def normalize_train_obj(t):
    if not isinstance(t, dict):
        return None

    # TDX 格式轉台鐵標準格式
    if "TrainInfo" in t and isinstance(t["TrainInfo"], dict):
        ti = t["TrainInfo"]
        stop_times = t.get("StopTimes", [])
        time_infos = []
        for idx, st in enumerate(stop_times, 1):
            arr = st.get("ArrivalTime", st.get("DepartureTime", "00:00"))
            dep = st.get("DepartureTime", st.get("ArrivalTime", "00:00"))
            if len(arr) == 5:
                arr += ":00"
            if len(dep) == 5:
                dep += ":00"
            time_infos.append({
                "Station": remap_station_code(st.get("StationID", "")),
                "ARRTime": arr,
                "DEPTime": dep,
                "Order": str(st.get("StopSequence", idx))
            })
        return {
            "Train": str(ti.get("TrainNo", "")),
            "CarClass": str(ti.get("TrainTypeID", ti.get("TrainTypeCode", ""))),
            "Line": str(ti.get("TripLine", "0")),
            "LineDir": str(ti.get("Direction", "1")),
            "TimeInfos": time_infos
        }

    # 原生台鐵格式亦套用站碼轉換（如 1045 -> 1998）
    if STATION_CODE_REMAP:
        for list_key in ("TimeInfos", "Timetables"):
            if isinstance(t.get(list_key), list):
                for st in t[list_key]:
                    if isinstance(st, dict):
                        if "Station" in st:
                            st["Station"] = remap_station_code(st["Station"])
                        if "StationID" in st:
                            st["StationID"] = remap_station_code(st["StationID"])
    return t


def extract_train_list(data):
    raw_list = []
    if isinstance(data, list):
        raw_list = data
    elif isinstance(data, dict):
        for key in ["TrainInfos", "TrainTimetables", "Trains", "data", "records", "result"]:
            if key in data and isinstance(data[key], list):
                raw_list = data[key]
                break
        if not raw_list and TRAIN_ID_KEY in data:
            raw_list = [data]

    normalized = []
    for item in raw_list:
        nt = normalize_train_obj(item)
        if nt:
            normalized.append(nt)
    return normalized


def load_local_file(path):
    if not os.path.exists(path):
        return None
    try:
        with open(path, 'r', encoding='utf-8') as f:
            return extract_train_list(json.load(f))
    except Exception:
        return []


def load_train_ids_from_file(path):
    ids = set()
    if os.path.exists(path):
        try:
            with open(path, 'r', encoding='utf-8') as f:
                data = extract_train_list(json.load(f))
                for t in data:
                    if isinstance(t, dict):
                        tid = str(t.get(TRAIN_ID_KEY, t.get("TrainNo", ""))).strip()
                        if tid:
                            ids.add(tid)
        except Exception:
            pass
    return ids


def load_master_epochs():
    """
    掃描 data all/ 內所有 final_train_diagram_xxxxxxx.json 作為各改點日期起生效的基準總表，
    並保留根目錄 final_train_diagram.json 作為無對應版本時的備援。
    """
    default_ids = load_train_ids_from_file(MASTER_FILE_PATH)
    epochs = []

    if os.path.isdir(DATA_ALL_DIR):
        for fname in sorted(os.listdir(DATA_ALL_DIR)):
            epoch_date = parse_diagram_epoch_date(fname)
            if epoch_date is None:
                continue
            fpath = os.path.join(DATA_ALL_DIR, fname)
            ids = load_train_ids_from_file(fpath)
            if ids:
                epochs.append((epoch_date, fname, ids))

    epochs.sort(key=lambda x: x[0])
    return epochs, default_ids


def get_master_for_date(date_val, master_epochs, default_ids):
    """依據目標日期選出 <= 該日期的最新改點基準檔，回傳 (檔名, 正規車次集合)"""
    try:
        d_int = int(str(date_val).replace("-", "").strip())
    except Exception:
        return os.path.basename(MASTER_FILE_PATH), default_ids

    for epoch_date, fname, ids in reversed(master_epochs):
        if d_int >= epoch_date:
            return fname, ids
    return os.path.basename(MASTER_FILE_PATH), default_ids


def print_active_epoch_ranges(master_epochs, default_ids):
    """印出今日與未來各改點基準檔各自負責的日期區塊"""
    if not master_epochs:
        print(f"📚 未於 data all/ 找到改點基準檔，改用備援 {os.path.basename(MASTER_FILE_PATH)}（{len(default_ids)} 筆正規車次）")
        return

    active_idx = -1
    for i, (epoch_date, _, _) in enumerate(master_epochs):
        if START_DATE >= epoch_date:
            active_idx = i

    print("📚 基準總表時間分區設定（依 data all/ 自動切換）：")
    relevant_indices = []
    if active_idx != -1:
        relevant_indices.append(active_idx)
    for i in range(active_idx + 1, len(master_epochs)):
        relevant_indices.append(i)

    for idx_pos, i in enumerate(relevant_indices):
        epoch_date, fname, ids = master_epochs[i]
        range_start = START_DATE if i == active_idx else epoch_date
        if idx_pos + 1 < len(relevant_indices):
            next_epoch_date = master_epochs[relevant_indices[idx_pos + 1]][0]
            end_dt = datetime.strptime(str(next_epoch_date), "%Y%m%d") - timedelta(days=1)
            range_end = end_dt.strftime("%Y%m%d")
        else:
            range_end = "未來"
        tag = "今日生效" if i == active_idx else "未來改點"
        print(f"   • [{tag}] {range_start} ~ {range_end} ➔ {fname}（{len(ids)} 筆正規車次）")


def load_dicts():
    s_map, c_map = {}, {}
    s_path = None
    for root, dirs, files in os.walk(BASE_DIR):
        if "SVG_Y_Axis.json" in files:
            s_path = os.path.join(root, "SVG_Y_Axis.json")
            break
    if s_path:
        try:
            with open(s_path, 'r', encoding='utf-8') as f:
                data = json.load(f)
                search_space = data.get("LinesStations", data) if isinstance(data, dict) else {}
                for line_key, stations in search_space.items():
                    if isinstance(stations, list):
                        for st in stations:
                            if isinstance(st, dict) and "ID" in st and "DSC" in st:
                                s_map[str(st["ID"]).replace("_LOOP", "")] = st["DSC"]
                    elif isinstance(stations, dict):
                        for st_key, st in stations.items():
                            if isinstance(st, dict) and "ID" in st and "DSC" in st:
                                s_map[str(st["ID"]).replace("_LOOP", "")] = st["DSC"]
        except Exception:
            pass

    c_path = None
    for root, dirs, files in os.walk(BASE_DIR):
        if "CarKind.json" in files:
            c_path = os.path.join(root, "CarKind.json")
            break
    if c_path:
        try:
            with open(c_path, 'r', encoding='utf-8') as f:
                data = json.load(f)
                c_map = {str(k): v for k, v in data.items()}
        except Exception:
            pass
    return s_map, c_map


def train_sort_key(train_obj):
    tid = str(train_obj.get(TRAIN_ID_KEY, "0"))
    match = re.match(r"^(\d+)([a-zA-Z]*)", tid)
    if match:
        return (int(match.group(1)), match.group(2))
    return (float('inf'), tid)


def format_train_log(t, s_map, c_map):
    tid = str(t.get(TRAIN_ID_KEY, t.get("TrainNo", "?")))
    code = str(t.get("CarClass", t.get("Type", "?")))
    eng = c_map.get(code, FALLBACK_C_MAP.get(code, "others"))
    chi = CHINESE_NAME_MAP.get(eng, eng)
    st_name, end_name = "?", "?"
    tts = t.get("TimeInfos", t.get("Timetables", []))
    if tts:
        st_code = str(tts[0].get("Station", tts[0].get("StationID", "?"))).replace("_LOOP", "")
        end_code = str(tts[-1].get("Station", tts[-1].get("StationID", "?"))).replace("_LOOP", "")
        st_name = s_map.get(st_code, st_code)
        end_name = s_map.get(end_code, end_code)
    src = t.get("_source", "")
    src_tag = f" [來源: {src}]" if src else ""
    return f"  ➜ [{tid}] {chi} {code} ({st_name} -> {end_name}){src_tag}"


# 【一、外部來源連線與檔案偵測狀態】：只印在終端機 (GitHub Actions .yml 執行紀錄)，不寫入 TXT
def print_source_detection_summary(source_reports):
    print("\n" + "=" * 60)
    print("📡 【外部來源連線與檔案偵測狀態 (僅顯示於 Action 終端機)】")
    for rep in source_reports:
        status_icon = "✅ 讀取成功" if rep["connected"] else f"❌ 讀取失敗 (HTTP {rep['status_code']})"
        extra_err = f" | 原因: {rep['error_msg']}" if rep.get("error_msg") else ""
        print(
            f"  • {rep['label']} ({rep['user']}/{rep['repo']}/{rep['path']}): {status_icon}{extra_err}\n"
            f"    - 資料夾內 JSON 總數: {rep['total_files']} 個 (最新檔案日期: {rep['latest_date'] or '無'})\n"
            f"    - 符合條件 (>={START_DATE}) 並成功抓取: {len(rep['fetched_files'])} 個檔案\n"
            f"    - 篩選出特殊/加班車: {rep['captured_trains']} 筆 (因優先順序跳過重複: {rep['skipped_dups']} 筆)"
        )
    print("=" * 60 + "\n")


# 【二、已經抓進 data/ 檔案內的加班車】：完整掃描 data/ 並寫入 merged_history.txt
def generate_merged_in_data_txt(master_epochs, default_master_ids, source_map_by_date, newly_patched_ids_by_date, s_map, c_map):
    now_str = (datetime.now(timezone.utc) + timedelta(hours=8)).strftime('%Y-%m-%d %H:%M:%S')
    merged_in_data = defaultdict(list)

    if os.path.exists(TARGET_DIR):
        for fname in sorted(os.listdir(TARGET_DIR)):
            if not fname.endswith(".json"):
                continue
            fdate = get_filename_date(fname)
            date_str = str(fdate)
            if fdate < START_DATE and date_str not in newly_patched_ids_by_date:
                continue
            _, date_master_ids = get_master_for_date(fdate, master_epochs, default_master_ids)
            fpath = os.path.join(TARGET_DIR, fname)
            local_trains = load_local_file(fpath) or []

            for t in local_trains:
                if not isinstance(t, dict):
                    continue
                tid = str(t.get(TRAIN_ID_KEY, t.get("TrainNo", "")))
                if (not tid or tid in date_master_ids or
                    any(tid.startswith(p) for p in EXCLUDE_PREFIXES) or
                    any(k in tid for k in EXCLUDE_KEYWORDS)):
                    continue

                t_copy = copy.deepcopy(t)
                t_copy[TRAIN_ID_KEY] = tid
                src = source_map_by_date.get(date_str, {}).get(tid, "已存在於 data/")
                if tid in newly_patched_ids_by_date.get(date_str, set()):
                    src += " | 本次新增寫入"
                t_copy["_source"] = src
                merged_in_data[date_str].append(t_copy)

    lines = []
    lines.append(f"====== ✅ 已抓進 data/ 檔案內的加班車清單 (更新時間: {now_str}) ======\n")

    if merged_in_data:
        for d in sorted(merged_in_data.keys()):
            items = sorted(merged_in_data[d], key=train_sort_key)
            lines.append(f"📅 日期: {d} (共 {len(items)} 筆)")
            for t in items:
                lines.append(format_train_log(t, s_map, c_map))
            lines.append("")
    else:
        lines.append("⚪ 目前 data/ 檔案內無任何外部加班車。")

    try:
        with open(MERGED_HISTORY_FILE, 'w', encoding='utf-8') as f:
            f.write("\n".join(lines) + "\n")
        print(f"📝 已產生【已抓進 data/ 的加班車清單】：{MERGED_HISTORY_FILE}")
    except Exception as e:
        print(f"❌ 寫入 {MERGED_HISTORY_FILE} 失敗: {e}")


# 【三、暫存於 pending_trains.json 等待中的車次】：單獨保留在 catch_log.txt
def generate_catch_log_txt(keep_in_pending, s_map, c_map):
    now_str = (datetime.now(timezone.utc) + timedelta(hours=8)).strftime('%Y-%m-%d %H:%M:%S')
    lines = []
    lines.append(f"====== 自動抓取暫存報告 (更新時間: {now_str}) ======\n")

    if keep_in_pending:
        lines.append("🟡 【暫存於 pending_trains.json 等待中的車次 (目標日期檔尚未產出)】")
        for d in sorted(keep_in_pending.keys()):
            items = sorted(keep_in_pending[d], key=train_sort_key)
            lines.append(f"📅 日期: {d} (共 {len(items)} 筆)")
            for t in items:
                lines.append(format_train_log(t, s_map, c_map))
            lines.append("")
    else:
        lines.append("⚪ 目前無暫存等待中的車次。")

    try:
        with open(CATCH_LOG_FILE, 'w', encoding='utf-8') as f:
            f.write("\n".join(lines) + "\n")
        print(f"📄 已更新暫存報告檔：{CATCH_LOG_FILE}")
    except Exception as e:
        print(f"❌ 寫入 {CATCH_LOG_FILE} 失敗: {e}")


# 最終大檢查與強制覆寫功能
def run_post_processing_corrections():
    print("\n🔧 正在執行最終資料校正 (CarClass 自動替換與 110F 專車規則)...")

    if os.path.exists(PENDING_FILE):
        try:
            with open(PENDING_FILE, 'r', encoding='utf-8') as f:
                pending_data = json.load(f)
            changed = False
            for d_str, trains in pending_data.items():
                for t in trains:
                    t_no = str(t.get("TrainNo", t.get(TRAIN_ID_KEY)))
                    curr_class = str(t.get("CarClass", ""))
                    if t_no in RULE_CLASS_0001 and curr_class != "0001":
                        t["CarClass"] = "0001"
                        changed = True
                    elif t_no in RULE_CLASS_0002 and curr_class != "0002":
                        t["CarClass"] = "0002"
                        changed = True
            if changed:
                with open(PENDING_FILE, 'w', encoding='utf-8') as f:
                    json.dump(pending_data, f, ensure_ascii=False, indent=2)
        except Exception as e:
            print(f"❌ 修正暫存檔時發生錯誤: {e}")

    if not os.path.exists(TARGET_DIR):
        return

    for filename in os.listdir(TARGET_DIR):
        if not filename.endswith(".json"):
            continue
        date_str = filename.replace(".json", "")
        filepath = os.path.join(TARGET_DIR, filename)

        try:
            with open(filepath, 'r', encoding='utf-8') as f:
                daily_data = json.load(f)

            train_list = []
            if isinstance(daily_data, dict) and "TrainInfos" in daily_data:
                train_list = daily_data["TrainInfos"]
            elif isinstance(daily_data, list):
                train_list = daily_data

            changed = False
            target_110f_trains = TEMP_110F_RULES.get(date_str, [])

            for t in train_list:
                t_no = str(t.get("TrainNo", t.get(TRAIN_ID_KEY)))
                curr_class = str(t.get("CarClass", ""))

                if t_no in target_110f_trains:
                    if curr_class != "110F":
                        t["CarClass"] = "110F"
                        changed = True
                else:
                    if t_no in RULE_CLASS_0001 and curr_class != "0001":
                        t["CarClass"] = "0001"
                        changed = True
                    elif t_no in RULE_CLASS_0002 and curr_class != "0002":
                        t["CarClass"] = "0002"
                        changed = True

            if changed:
                with open(filepath, 'w', encoding='utf-8') as f:
                    json.dump(daily_data, f, ensure_ascii=False, indent=2)
        except Exception as e:
            print(f"❌ 校正 {filename} 時發生錯誤: {e}")


def main():
    print(f"🚀 智慧管理員啟動！(專案根目錄: {BASE_DIR} | 掃描起始日: {START_DATE})")
    print(f"🔑 GITHUB_TOKEN 狀態: {'已載入 (使用授權額度)' if GITHUB_TOKEN else '⚠️ 未設定 (匿名額度易觸發 HTTP 403)'}")

    s_map, c_map = load_dicts()
    master_epochs, default_master_ids = load_master_epochs()
    print_active_epoch_ranges(master_epochs, default_master_ids)

    all_data_pool = defaultdict(list)
    seen_trains_by_date = defaultdict(set)
    source_map_by_date = defaultdict(dict)
    source_reports = []

    # 1. 優先依序偵測並抓取外部倉庫：先抓朋友 (mochi-artist)，再抓原作者 (billy1125)
    for label, user, repo, path in TARGETS:
        api_url = f"https://api.github.com/repos/{user}/{repo}/contents/{path}"
        print(f"\n🔍 [偵測來源] {label} ({user}/{repo}/{path}) ...")
        rep_info = {
            "label": label, "user": user, "repo": repo, "path": path,
            "connected": False, "status_code": 0, "error_msg": "",
            "total_files": 0, "latest_date": None, "fetched_files": [],
            "captured_trains": 0, "skipped_dups": 0
        }

        try:
            res = requests.get(api_url, headers=API_HEADERS, timeout=20)
            rep_info["status_code"] = res.status_code
            remaining = res.headers.get("X-RateLimit-Remaining", "?")
            if res.status_code != 200:
                try:
                    err_msg = res.json().get("message", "")
                except Exception:
                    err_msg = res.text[:120]
                rep_info["error_msg"] = f"{err_msg} (剩餘額度: {remaining})"
                print(f"   ❌ 無法讀取 {label}！HTTP {res.status_code} | {rep_info['error_msg']}")
                source_reports.append(rep_info)
                continue
            files = res.json()
            print(f"   ℹ️ GitHub API 剩餘額度: {remaining}")
        except Exception as e:
            rep_info["error_msg"] = str(e)
            print(f"   ❌ 連線 {label} 發生例外錯誤: {e}")
            source_reports.append(rep_info)
            continue

        if not isinstance(files, list):
            rep_info["error_msg"] = "回傳格式非檔案清單"
            print(f"   ❌ {label} 回傳格式非檔案清單")
            source_reports.append(rep_info)
            continue

        rep_info["connected"] = True
        json_files = [f for f in files if f.get("name", "").endswith(".json")]
        rep_info["total_files"] = len(json_files)

        all_dates = [get_filename_date(f.get("name", "")) for f in json_files if get_filename_date(f.get("name", "")) > 0]
        if all_dates:
            rep_info["latest_date"] = str(max(all_dates))

        target_files = [f for f in json_files if get_filename_date(f.get("name", "")) >= START_DATE]
        print(f"   ✅ 成功偵測到 {label}！共有 {len(json_files)} 個 JSON 檔 (最新日期: {rep_info['latest_date']})，符合 >={START_DATE} 共 {len(target_files)} 個檔案")

        for file in target_files:
            fname = file.get("name", "")
            fdate = get_filename_date(fname)
            date_str = str(fdate)
            epoch_fname, date_master_ids = get_master_for_date(fdate, master_epochs, default_master_ids)

            raw = fetch_json(file.get("download_url"))
            if not raw:
                print(f"   ⚠️ 抓取失敗: {fname}")
                continue

            rep_info["fetched_files"].append(fname)
            trains = extract_train_list(raw)

            file_captured = 0
            file_skipped = 0
            for t in trains:
                if isinstance(t, dict):
                    tid = str(t.get(TRAIN_ID_KEY, t.get("TrainNo", "")))
                    if (not tid or tid in date_master_ids or
                        any(tid.startswith(p) for p in EXCLUDE_PREFIXES) or
                        any(k in tid for k in EXCLUDE_KEYWORDS)):
                        continue

                    if tid in seen_trains_by_date[date_str]:
                        rep_info["skipped_dups"] += 1
                        file_skipped += 1
                        continue

                    src_label = f"{label}({user})"
                    t[TRAIN_ID_KEY] = tid
                    t["_source"] = src_label
                    seen_trains_by_date[date_str].add(tid)
                    source_map_by_date[date_str][tid] = src_label
                    all_data_pool[date_str].append(t)
                    rep_info["captured_trains"] += 1
                    file_captured += 1

            print(f"   📥 已抓取 [{label}] {fname} [基準: {epoch_fname}] -> 總車次: {len(trains)} 筆 | 新增特殊/加班車: {file_captured} 筆 | 跳過重複: {file_skipped} 筆")
            time.sleep(0.05)

        source_reports.append(rep_info)

    # 2. 合併本地舊有的 pending_trains.json（凡出現在該日期基準檔內的非前移車次一律刪除）
    pruned_pending_total = 0
    pruned_pending_summary = []
    if os.path.exists(PENDING_FILE):
        try:
            with open(PENDING_FILE, 'r', encoding='utf-8') as f:
                saved_data = json.load(f)
                for date_str, trains in sorted(saved_data.items()):
                    epoch_fname, date_master_ids = get_master_for_date(date_str, master_epochs, default_master_ids)
                    pruned_this_date = 0
                    for raw_t in trains:
                        t = normalize_train_obj(raw_t)
                        if not t:
                            continue
                        tid = str(t.get(TRAIN_ID_KEY, t.get("TrainNo", "")))
                        is_moved = bool(t.get("_moved_from_next_day"))
                        if not is_moved and tid in date_master_ids:
                            pruned_this_date += 1
                            pruned_pending_total += 1
                            continue
                        if (not tid or
                            any(tid.startswith(p) for p in EXCLUDE_PREFIXES) or
                            any(k in tid for k in EXCLUDE_KEYWORDS)):
                            continue
                        if not is_moved and tid in seen_trains_by_date[date_str]:
                            continue
                        t[TRAIN_ID_KEY] = tid
                        t["_source"] = t.get("_source", "本地暫存(pending)")
                        if not is_moved:
                            seen_trains_by_date[date_str].add(tid)
                        all_data_pool[date_str].append(t)
                    if pruned_this_date > 0:
                        pruned_pending_summary.append(f"{date_str}: 刪除 {pruned_this_date} 筆 ({epoch_fname})")
        except Exception as e:
            print(f"⚠️ 讀取 pending_trains.json 時發生錯誤: {e}")

    if pruned_pending_total > 0:
        print(f"\n🧹 已從 pending_trains.json 刪除 {pruned_pending_total} 筆基準檔既有車次：")
        for msg in pruned_pending_summary:
            print(f"   - {msg}")

    # 3. 處理 00:00:00~03:59:59 剪下移至前一日、當日改由 04:00 輸出，以及跨夜車次切分
    final_data_pool = defaultdict(list)

    for date_str in sorted(all_data_pool.keys()):
        prev_trains, curr_trains, next_trains = split_cross_day_trains(all_data_pool[date_str])
        final_data_pool[date_str].extend(curr_trains)

        try:
            curr_date_obj = datetime.strptime(date_str, "%Y%m%d")
        except ValueError:
            continue

        if prev_trains:
            prev_date_str = (curr_date_obj - timedelta(days=1)).strftime("%Y%m%d")
            moved_ids = []
            for pt in prev_trains:
                pt_id = str(pt.get(TRAIN_ID_KEY, ""))
                if pt_id:
                    moved_ids.append(pt_id)
                    if pt_id not in source_map_by_date[prev_date_str]:
                        base_src = pt.get("_source", "凌晨前移")
                        source_map_by_date[prev_date_str][pt_id] = f"{base_src} (由 {date_str} 剪下 00:00~03:59 移入)"
            final_data_pool[prev_date_str].extend(prev_trains)
            print(f"   ✂️ [00:00~03:59 剪下前移] {date_str} ➔ {prev_date_str} 移入 {len(prev_trains)} 筆：{', '.join(moved_ids)}")

        if next_trains:
            next_date_str = (curr_date_obj + timedelta(days=1)).strftime("%Y%m%d")
            for nt in next_trains:
                nt_id = str(nt.get(TRAIN_ID_KEY, ""))
                if nt_id and nt_id not in source_map_by_date[next_date_str]:
                    source_map_by_date[next_date_str][nt_id] = nt.get("_source", "跨日切分")
            final_data_pool[next_date_str].extend(next_trains)

    all_data_pool = final_data_pool
    ready_to_patch = {}
    newly_patched_ids_by_date = defaultdict(set)
    keep_in_pending = {}

    os.makedirs(TARGET_DIR, exist_ok=True)

    for date_str, candidates in sorted(all_data_pool.items()):
        # 依該日期對應的基準檔再次把關（保留由隔日合法移入的加班車）
        _, date_master_ids = get_master_for_date(date_str, master_epochs, default_master_ids)
        unique_dict = {}
        for t in candidates:
            tid = str(t.get(TRAIN_ID_KEY, ""))
            if not tid:
                continue
            if not t.get("_moved_from_next_day") and tid in date_master_ids:
                continue
            sig = get_train_signature(t)
            if sig not in unique_dict:
                unique_dict[sig] = t
        unique = list(unique_dict.values())

        target_path = os.path.join(TARGET_DIR, f"{date_str}.json")
        local_trains = load_local_file(target_path)

        if local_trains is None:
            if unique:
                keep_in_pending[date_str] = unique
        else:
            exist_sigs = {get_train_signature(t) for t in local_trains}
            new_stuff = [t for t in unique if get_train_signature(t) not in exist_sigs]
            if new_stuff:
                ready_to_patch[date_str] = new_stuff
                for nt in new_stuff:
                    newly_patched_ids_by_date[date_str].add(str(nt.get(TRAIN_ID_KEY)))

    # 4. 將新車次寫入 data/YYYYMMDD.json 並執行 CarClass 校正
    if ready_to_patch:
        for date_str, new_trains in ready_to_patch.items():
            target_path = os.path.join(TARGET_DIR, f"{date_str}.json")
            try:
                with open(target_path, 'r', encoding='utf-8') as f:
                    data = extract_train_list(json.load(f))
                clean_new_trains = []
                for t in new_trains:
                    t_clean = copy.deepcopy(t)
                    t_clean.pop("_source", None)
                    t_clean.pop("_moved_from_next_day", None)
                    clean_new_trains.append(t_clean)
                data.extend(clean_new_trains)
                final_output = {"TrainInfos": data}
                with open(target_path, 'w', encoding='utf-8') as f:
                    json.dump(final_output, f, ensure_ascii=False, indent=2)
            except Exception:
                pass

    if keep_in_pending:
        clean_pending = {}
        for d_str, t_list in sorted(keep_in_pending.items()):
            clean_pending[d_str] = []
            for t in t_list:
                t_clean = copy.deepcopy(t)
                t_clean.pop("_source", None)
                clean_pending[d_str].append(t_clean)
        with open(PENDING_FILE, 'w', encoding='utf-8') as f:
            json.dump(clean_pending, f, ensure_ascii=False, indent=2)
    else:
        if os.path.exists(PENDING_FILE):
            os.remove(PENDING_FILE)

    # 執行 110F 與 0001/0002 校正，讓輸出到 TXT 的車種也是校正後的最新狀態
    run_post_processing_corrections()

    # 5. 輸出分流：
    # (1) 來源偵測狀態：只印在終端機 (Action 執行紀錄)
    print_source_detection_summary(source_reports)

    # (2) 已經抓進 data/ 檔案內的加班車：寫入 merged_history.txt
    generate_merged_in_data_txt(master_epochs, default_master_ids, source_map_by_date, newly_patched_ids_by_date, s_map, c_map)

    # (3) 預備等著抓的暫存車次 (pending_trains.json)：寫入 catch_log.txt
    generate_catch_log_txt(keep_in_pending, s_map, c_map)

    print("🎉 智慧管理員作業與校正全部完成！")


if __name__ == "__main__":
    main()
