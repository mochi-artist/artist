// D3.js 版本的 SVG 渲染模組
// 互動功能：
//   一、原生縮放與平移：交由瀏覽器原生滑動處理，徹底解決卡頓！
//   二、整合控制中心：單一按鈕展開「左側車種過濾、右側車次搜尋」
//   三、嚴格分類閘門：1、2次歸類莒光，含英文字與 3455/3456 歸類客迴，其餘特殊列車
//   四、無敵抗縮放鎖定：改用 Document 絕對座標系，徹底解決 iOS/Android 縮放時按鈕亂飛變大的死穴！
//   五、加入跳轉動畫：使用 window.scrollTo 平滑捲動至車次位置
//   六、單選/多選與恆粗鎖定：支援自由切換單多選模式，並可鎖定加粗狀態不受面板影響！
//   七、運轉停車標示：支援動態讀取 OpStops.json，於水平停靠線中點標示星星，具備「重疊迴避」功能！

// ── 模組層級狀態 ──
const _trainDataMap = new Map(); 
const _allPathEls   = new Map(); 
let _selectedPathIds = new Set(); 
let _d3Svg = null;
let _d3G = null;
let _drawnStarPositions = []; // 🌟 新增：用來記錄畫過的星星位置，以利判斷重疊

// ==========================================
// 🎨 視覺顯示濾網：清理系統標籤，保留完整車次備註
// ==========================================
function cleanTrainNoForDisplay(trainNo) {
    if (!trainNo) return "";
    let cleaned = String(trainNo);
    // 1. 消除隔日跨日區與分段產生的系統後綴
    cleaned = cleaned.replace(/-NextDay/g, '').replace(/-End\d*/g, ''); 
    // 2. 精準隱藏系統專屬標籤：只刪除 (高) 與 (林)
    cleaned = cleaned.replace(/[(（][高林][)）]/g, '');
    return cleaned;
}

// ==========================================
// 🌟 核心狀態與分類設定
// ==========================================
let _activeFilters = new Set();  
let _isBoldLocked = false;       
let _isPanelOpen = false;        
let _isMultiSelectMode = false; 
let _isTimetableMode = false; 
let _currentLineKind = null;

// ==========================================
// 🌟 運轉停車自動比對模組（對照 TRA-Timetable-Data 既有停靠站）
// ==========================================
const FRIEND_DATA_BASE_URL = 'https://raw.githubusercontent.com/mochi-artist/TRA-Timetable-Data/main/Timetable-Json/';

function getFriendJsonUrl(dateStr) {
    if (!FRIEND_DATA_BASE_URL || !dateStr) return null;
    const digits = String(dateStr).replace(/\D/g, '');
    if (digits.length !== 8) return null;
    const dashed = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
    return `${FRIEND_DATA_BASE_URL}${dashed}.json`;
}

// 站碼正規化（相容 1001/1000、1045/1998 與 _LOOP）
function _normalizeStopId(st) {
    const clean = String(st ?? '').trim().replace(/_LOOP$/, '');
    if (clean === '1001') return '1000';
    if (clean === '1045') return '1998';
    return clean;
}

// 解析朋友 JSON ➔ Map<車次, Set<既有停靠站代碼>>（同時相容台鐵官方與 TDX 格式）
function _buildFriendStopsMap(friendData) {
    const map = new Map();
    if (!friendData) return map;
    const list = Array.isArray(friendData)
        ? friendData
        : (friendData.TrainInfos || friendData.TrainTimetables || friendData.Trains || []);

    for (const t of list) {
        const tid = String(t.Train ?? t.TrainNo ?? t.TrainInfo?.TrainNo ?? '').trim();
        const infos = t.TimeInfos || t.StopTimes || t.Timetables;
        if (!tid || !Array.isArray(infos)) continue;

        const stopSet = new Set();
        for (const ti of infos) {
            const st = _normalizeStopId(ti.Station ?? ti.StationID);
            if (st) stopSet.add(st);
        }
        if (stopSet.size > 0) map.set(tid, stopSet);
    }
    return map;
}

// 統一判定是否為「運轉停車」（畫布星星與時刻表備註共用）
function _isOpStopStation(trainNo, stationId, isStopping = true) {
    const baseNo = String(trainNo ?? '').replace(/-End\d*$/g, '').trim();
    const rawSt = String(stationId ?? '').trim();
    const cleanSt = _normalizeStopId(rawSt);

    // 調車場一律不標運轉停車
    const railyardSet = new Set(['1998', '1045', '1145', '5998', '5999']);
    if (railyardSet.has(cleanSt)) return false;

    // 1. 保留原本 OpStops_*.json 名單
    const myOpStops = window._opStopsData ? (window._opStopsData[baseNo] || []) : [];
    if (myOpStops.some(s => String(s).trim() === rawSt || _normalizeStopId(s) === cleanSt)) {
        return true;
    }

    // 以下規則必須為實際停車（到站 !== 離站）
    if (!isStopping) return false;

    // 2. 固定號誌站停車
    const specialOpStopStations = new Set(['2115', '3355', '5170', '5175', '5180']);
    if (specialOpStopStations.has(cleanSt)) return true;

    // 3. 比對朋友倉庫既有停靠站：該車次存在於朋友資料，且多出來的停靠站 ➔ 運轉停車
    if (window._friendStopsMap && window._friendStopsMap.has(baseNo)) {
        const terminals = window._trainTerminalsMap?.get(baseNo);
        if (terminals && (cleanSt === terminals.origin || cleanSt === terminals.dest)) {
            return false;
        }
        const friendStops = window._friendStopsMap.get(baseNo);
        if (!friendStops.has(cleanSt)) {
            return true;
        }
    }

    return false;
}

// 🌟 110F 專車替換規則 (依據圖表設定，同步至前端)
const TEMP_110F_RULES = {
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
};

const _filterCategories = [
    { id: 'all', name: '全部', styles: [] },
    { id: 'emu3000', name: '新自強', styles: ['emu3000'] },
    { id: 'taroko', name: '太魯閣', styles: ['taroko'] },
    { id: 'puyuma', name: '普悠瑪', styles: ['puyuma'] },
    { id: 'tze_chiang', name: '自強', styles: ['tze_chiang', 'emu1200', 'emu300'] },
    { id: 'tze_chiang_diesel', name: '柴聯自強', styles: ['tze_chiang_diesel'] },
    { id: 'chu_kuang', name: '莒光', styles: ['chu_kuang'] },
    { id: 'local', name: '區間車', styles: ['local'] },
    { id: 'local_express', name: '區間快', styles: ['local_express'] },
    { id: 'ordinary', name: '普快車', styles: ['ordinary', 'fu_hsing'] },
    { id: 'others', name: '客迴', styles: ['others'] }, 
    { id: 'special', name: '特殊列車', styles: ['special'] },
    { id: 'painted_train', name: '彩繪列車(表定)', styles: ['painted_train'] } // 🌟 新增分類
];

// 注入美化捲軸與響應式 CSS
if (!document.getElementById('d3-custom-styles')) {
    const style = document.createElement('style');
    style.id = 'd3-custom-styles';
    style.innerHTML = `
        .d3-custom-scrollbar::-webkit-scrollbar { width: 5px; }
        .d3-custom-scrollbar::-webkit-scrollbar-track { background: transparent; } /* 全透明捲軸 */
        .d3-custom-scrollbar::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.2); border-radius: 3px; }
        .d3-custom-scrollbar::-webkit-scrollbar-thumb:hover { background: rgba(255,255,255,0.4); }
        
        #d3-panel-body { width: 450px; }
        .d3-filter-section { width: 200px; flex: 0 0 auto; }
        .d3-search-section { flex: 1; min-width: 0; }
        .d3-search-input-field { font-size: 13px; }
        .d3-item-text { font-size: 14px; }
        .d3-item-badge { font-size: 11px; padding: 1px 8px; }

        /* ========================================= */
        /* 💻 電腦版 (寬度大於 768px)：時刻表高度動態切換 */
        /* ========================================= */
        @media (min-width: 769px) {
            .d3-top-section-container { 
                height: 365px !important; 
                transition: height 0.2s ease !important; 
            }
            .d3-top-section-container.timetable-open { 
                height: 315px !important; 
            }

            /* ========================================= */
            /* 🌟 電腦版對齊魔法：左右完美「水平切齊」與「等高」 */
            /* ========================================= */
            
            /* 1. 讓右側(搜尋區)的區塊間距與左側(過濾區)一模一樣，徹底解決高低落差 */
            .d3-search-section {
                gap: 2px !important;
            }

            /* 2. 左側按鈕高度鎖死 32px */
            .d3-filter-section > div:not(.d3-panel-title):not(.d3-custom-scrollbar) {
                height: 32px !important;
                box-sizing: border-box !important;
            }

            /* 3. 右側搜尋框高度鎖死 32px，並將偏移量「歸零」，讓系統自動完美對齊！ */
            .d3-search-input-field {
                height: 32px !important;
                box-sizing: border-box !important;
                margin-top: 0px !important; 
            }
            /* ========================================= */
            /* 🧽 電腦版專屬：左右隱形防撞海綿區 */
            /* ========================================= */

            /* 👇 左邊海綿 (車種過濾)：維持去底設定 */
            .d3-filter-section .d3-custom-scrollbar {
                padding-bottom: 0px !important; 
            }

            /* 👇 右邊海綿 (車次搜尋) */
            .d3-search-section #d3-search-results {
                padding-bottom: 0px !important; 
                margin-top: 4px !important;          /* 👈 魔法 1：用這個把清單頂部往下推 */
                max-height: 250px !important;        /* 👈 魔法 2：顯示數量的關鍵！238px 剛好完美容納 7 個車次！ */
            }

            /* ========================================= */
            /* 📱 專屬魔法：只調「手機版 + 懸浮時刻表(圖1)」的文字位置 */
            /* ========================================= */
            
            /* 1️⃣ 調整「車站」：改 width (數字變大👉往右推，變小👈往左縮) */
            #d3-quick-timetable-section .d3-custom-scrollbar > div:first-child > span:nth-child(1) > span:first-child {
                width: 42px !important; 
            }

            /* 2️⃣ 調整「到站」：改 left (正數👉往右移，負數👈往左移) */
            #d3-quick-timetable-section .d3-custom-scrollbar > div:first-child > span:nth-child(2) {
                position: relative !important;
                left: -7.5px !important; 
            }

            /* 3️⃣ 調整「離站」：改 left (正數👉往右移，負數👈往左移) */
            #d3-quick-timetable-section .d3-custom-scrollbar > div:first-child > span:nth-child(3) {
                position: relative !important;
                left: -14.5px !important; 
            }

            /* 4️⃣ 調整「備註」：改 left (正數👉往右移，負數👈往左移) */
            #d3-quick-timetable-section .d3-custom-scrollbar > div:first-child > span:nth-child(4) {
                position: relative !important;
                left: -8.8px !important; 
            }

        }

        /* ========================================= */
        /* 📱 手機版 (寬度小於等於 768px)：排版大統一與高度切換 */
        /* ========================================= */
        @media (max-width: 768px) {
            #d3-panel-body { width: calc(100vw - 25px) !important; max-width: 500px; }
            
            /* 🌟 高度動態切換 */
            .d3-top-section-container { flex-direction: row !important; height: 340px !important; transition: height 0.2s ease; }
            .d3-top-section-container.timetable-open { height: 345px !important; }
            
            /* 🌟 1. 統一外層大容器留白 */
            .d3-filter-section { 
                width: 50% !important; flex: 0 0 50% !important; max-width: 50% !important;
                padding: 12px 4px 0px 10px !important; 
                border-right: 1px solid rgba(255,255,255,0.1) !important; border-bottom: none !important;
                box-sizing: border-box !important; overflow: visible !important;
                display: flex !important; flex-direction: column !important; 
                gap: 0px !important; 
            }
            .d3-search-section { 
                width: 50% !important; flex: 0 0 50% !important; max-width: 50% !important;
                padding: 12px 10px 0px 4px !important; 
                box-sizing: border-box !important; overflow: visible !important;
                display: flex !important; flex-direction: column !important; 
                gap: 0px !important; 
            }

            .d3-panel-title { font-size: 13px !important; margin-bottom: 8px !important; padding-bottom: 6px !important; flex: 0 0 auto !important; }
            
            /* 右側搜尋框精準設定 */
            .d3-search-input-field { 
                width: 100% !important;
                font-size: 13px !important; 
                padding: 6px 8px !important; 
                margin-top: 0px !important;    
                margin-bottom: 2px !important; 
                margin-left: 0px !important;
                flex: 0 0 auto !important; 
                height: 32px !important; 
                box-sizing: border-box !important;
            }
            
            /* ========================================= */
            /* 🌟 排版大統一：徹底解決打架問題，按鈕與車種完美對齊！ */
            /* ========================================= */
            
            /* 1. 共同基礎設定 (高度、圓角) */
            .d3-filter-section > div:not(.d3-panel-title):not(.d3-custom-scrollbar),
            .d3-filter-section .d3-custom-scrollbar > div,
            .d3-search-section #d3-search-results > div { 
                height: 32px !important;       
                min-height: 32px !important; 
                max-height: 32px !important; 
                overflow: hidden !important;   
                border-radius: 6px !important; 
                margin-top: 0px !important;
                margin-bottom: 2px !important; 
                border: none !important;       
                box-sizing: border-box !important;
                display: flex !important; 
                align-items: center !important;
                line-height: 1 !important;     
            }

            /* 2. 左側專屬 (按鈕+車種)：內距縮減為 6px，內容整體向左靠 */
            .d3-filter-section > div:not(.d3-panel-title):not(.d3-custom-scrollbar),
            .d3-filter-section .d3-custom-scrollbar > div {
                padding: 0 6px !important; 
            }

            /* 3. 右側專屬 (車次搜尋)：內距維持 10px，不跟著左邊縮 */
            .d3-search-section #d3-search-results > div {
                padding: 0 10px !important;
                width: 100% !important;
                margin-left: 0px !important;
            }

            /* 4. 左側按鈕寬度：最純粹的 100% */
            .d3-filter-section > div:not(.d3-panel-title):not(.d3-custom-scrollbar) {
                width: calc(100% - 4px) !important;
                margin-left: 0px !important;
                margin-right: 0px !important;
            }

            /* 5. 左側車種寬度：完美抵銷隱形捲軸加寬的 5px，達成上下絕對齊平！ */
            .d3-filter-section .d3-custom-scrollbar > div {
                width: calc(100% - 8px) !important; 
                margin-left: 0px !important;
                margin-right: 0px !important;
            }

            /* 消除最後一個元素的底部間距 */
            .d3-filter-section .d3-custom-scrollbar > div:last-child,
            .d3-search-section #d3-search-results > div:last-child { 
                margin-bottom: 0px !important; 
            }
            
            /* 左邊字型細節與勾選方塊 */
            .d3-filter-section div label { font-size: 11px !important; white-space: nowrap; margin: 0 !important; cursor: pointer; } 
            .d3-filter-section input[type="checkbox"] { margin-right: 5px !important; margin-top: 0 !important; margin-bottom: 0 !important; width: 13px !important; height: 13px !important; transform: scale(1.1) !important; margin-left: -2px !important;} 
            .d3-filter-section .d3-item-text { font-size: 11px !important; line-height: 1 !important; } 
            .d3-item-badge { font-size: 10px !important; line-height: 1.1 !important; padding: 2px 4px !important; display: inline-block !important; text-align: center !important; }
            .d3-search-section .d3-item-text { font-size: 11px !important; line-height: 1 !important; } 
            
            /* ========================================= */
            /* 🌟 終極滑動容器與 5px 捲軸空間抵銷術 */
            /* ========================================= */
            .d3-filter-section .d3-custom-scrollbar,
            .d3-search-section #d3-search-results {
                flex: 1 1 0 !important;          
                min-height: 0 !important;    
                height: 0 !important; 
                max-height: none !important; 
                overflow-y: auto !important; 
                overflow-x: hidden !important; 
                box-sizing: border-box !important;
                margin-bottom: 0px !important;
                margin-top: 0px !important;      
                gap: 0px !important;             

                width: calc(100% + 5px) !important; 
                margin-right: -5px !important;      
                padding-right: 0px !important; 
                margin-left: 0px !important; 
            }

            /* 👇 獨立控制左右兩邊的底部緩衝留白 */
            .d3-filter-section .d3-custom-scrollbar {
                padding-bottom: 12px !important; 
            }
            
            .d3-search-section #d3-search-results {
                padding-bottom: 32px !important; 
            }

            .d3-top-section-container.timetable-open .d3-search-section #d3-search-results {
                padding-bottom: 36px !important; 
            }

            .d3-filter-section .d3-custom-scrollbar::-webkit-scrollbar,
            .d3-search-section #d3-search-results::-webkit-scrollbar { display: none !important; }
            .d3-filter-section .d3-custom-scrollbar,
            .d3-search-section #d3-search-results { scrollbar-width: none !important; -ms-overflow-style: none !important; }

            .d3-search-section::after {
                content: "" !important;
                position: absolute !important;
                left: 4px !important;
                right: 10px !important;
                bottom: 0 !important;
                height: 25px !important;
                background: #141c2e !important;
                border-radius: 0 0 8px 0 !important;
                pointer-events: none !important;
                z-index: 20 !important;
            }

            /* ========================================= */
            /* 🌟 時刻表比例 */
            /* ========================================= */
            #d3-timetable-section { 
                flex: 1 1 auto !important;     
                margin-top: -20px !important;  
                margin-bottom: 0px !important; 
                position: relative !important;
                z-index: 50 !important;
                background-color: #131b2d !important; 
                border-top-left-radius: 12px !important;
                border-top-right-radius: 12px !important;
                box-shadow: 0 -4px 10px rgba(0,0,0,0.3) !important;
                max-height: 289px !important;  
            }
            
            #d3-timetable-section .d3-custom-scrollbar { 
                max-height: none !important;     
                flex: 1 1 auto !important;       
            }

            /* ========================================= */
            /* 🌟 最終微調：內容向左對齊標題的「🎛️」表情符號 */
            /* ========================================= */
            
            /* 1. 將按鈕與車種的「左側內距」極度縮小至 2px，讓內容完美向左貼齊表情符號 */
            .d3-filter-section > div:not(.d3-panel-title):not(.d3-custom-scrollbar),
            .d3-filter-section .d3-custom-scrollbar > div {
                padding-left: 2px !important;   /* 👈 讓文字與打勾方塊向左靠 */
                padding-right: 8px !important;  /* 👈 保持右側數字圓餅的呼吸空間，不要太貼邊 */
            }

            /* 2. 修正打勾方塊原本被設定的負邊距，讓它乖乖切齊新的邊緣不亂跑 */
            .d3-filter-section input[type="checkbox"] { 
                margin-left: 0px !important; 
            }

            /* ========================================= */
            /* 🌟 最終邊界修復：找回被吃掉的左側圓角，並精準對齊表情符號 */
            /* ========================================= */
            
            /* 1. 給予左側面板 8px 的安全距離，脫離最邊緣的裁切區，圓角瞬間回歸！ */
            .d3-filter-section {
                padding-left: 8px !important; 
            }

            /* 2. 嚴格禁止負數外距，確保按鈕與車種的左側背景邊界絕對平齊 */
            .d3-filter-section > div:not(.d3-panel-title):not(.d3-custom-scrollbar),
            .d3-filter-section .d3-custom-scrollbar > div {
                margin-left: 0px !important; 
            }

            /* 3. 內部留白微調，讓打勾方塊精準對齊上方的「🎛️」表情符號 */
            .d3-filter-section > div:not(.d3-panel-title):not(.d3-custom-scrollbar),
            .d3-filter-section .d3-custom-scrollbar > div {
                padding-left: 4px !important; 
            }
            
            /* 4. 取消打勾方塊原本被設定的負邊距，讓它乖乖待在對齊線上 */
            .d3-filter-section input[type="checkbox"] { 
                margin-left: 0px !important; 
            }

            /* ========================================= */
            /* 📱 專屬魔法：只調「手機版 + 懸浮時刻表(圖1)」的文字位置 */
            /* ========================================= */
            
            /* 1️⃣ 調整「車站」：改 width (數字變大👉往右推，變小👈往左縮) */
            #d3-quick-timetable-section .d3-custom-scrollbar > div:first-child > span:nth-child(1) > span:first-child {
                width: 27px !important; 
            }

            /* 2️⃣ 調整「到站」：改 left (正數👉往右移，負數👈往左移) */
            #d3-quick-timetable-section .d3-custom-scrollbar > div:first-child > span:nth-child(2) {
                position: relative !important;
                left: -2.5px !important; 
            }

            /* 3️⃣ 調整「離站」：改 left (正數👉往右移，負數👈往左移) */
            #d3-quick-timetable-section .d3-custom-scrollbar > div:first-child > span:nth-child(3) {
                position: relative !important;
                left: -5.5px !important; 
            }

            /* 4️⃣ 調整「備註」：改 left (正數👉往右移，負數👈往左移) */
            #d3-quick-timetable-section .d3-custom-scrollbar > div:first-child > span:nth-child(4) {
                position: relative !important;
                left: -3.8px !important; 
            }

            /* ========================================= */
            /* ⌨️ 手機版鍵盤彈出防裁切優化（不影響電腦版） */
            /* ========================================= */
            #d3-panel-body {
                max-height: var(--d3-mobile-panel-max-h, calc(100vh - 90px)) !important;
            }
            .d3-top-section-container {
                height: var(--d3-mobile-top-h, 340px) !important;
            }
            .d3-top-section-container.timetable-open {
                height: var(--d3-mobile-top-h, 345px) !important;
            }
            /* 防止 iOS 點擊輸入框觸發頁面自動放大 */
            .d3-search-input-field {
                font-size: 16px !important;
                line-height: 22px !important;
                padding: 4px 8px !important;
            }
            /* 鍵盤彈出時精簡按鈕與上下留白，騰出更多搜尋結果空間 */
            #d3-control-container.d3-mobile-kb-open #d3-toggle-btn {
                width: 38px !important;
                height: 38px !important;
                font-size: 17px !important;
                margin-top: 6px !important;
            }
            #d3-control-container.d3-mobile-kb-open .d3-filter-section,
            #d3-control-container.d3-mobile-kb-open .d3-search-section {
                padding-top: 8px !important;
            }
            #d3-control-container.d3-mobile-kb-open .d3-panel-title {
                margin-bottom: 5px !important;
                padding-bottom: 4px !important;
            }
            #d3-control-container.d3-mobile-kb-open .d3-filter-section > div:not(.d3-panel-title):not(.d3-custom-scrollbar) {
                height: 28px !important;
                min-height: 28px !important;
                max-height: 28px !important;
            }
            #d3-control-container.d3-mobile-kb-open .d3-search-section::after {
                display: none !important;
            }
            #d3-control-container.d3-mobile-kb-open .d3-search-section #d3-search-results,
            #d3-control-container.d3-mobile-kb-open .d3-filter-section .d3-custom-scrollbar {
                padding-bottom: 6px !important;
            }

        } /* 👈 這是原本 @media (max-width: 768px) 的結束大括號 */
    `;
    document.head.appendChild(style);
}

// 智慧判定車種分類 (結合強制規則與 data all 總表動態過濾)
function _getTrainCategoryId(style, train_no, train_kind = null) { // 🌟 增加 train_kind 參數
    const base_no = train_no.replace(/-End\d*/g, '');

    // 🌟 核心修正 1：高鐵 (THSR) 專屬攔截機制
    if (typeof _currentLineKind !== 'undefined' && _currentLineKind === 'thsr') {
        const pathId = _currentLineKind + train_no;
        const basePathId = _currentLineKind + base_no;
        const tData = _trainDataMap.get(pathId) || _trainDataMap.get(basePathId);
        const carClass = tData ? tData.train_kind : null;

        if (carClass === '1107') return 'direct';       // 直達車
        if (carClass === '1111') return 'skip_stop';    // 跳站式
        if (carClass === '1131') return 'all_stop';     // 站站停
        return 'special'; 
    }

    // 🌟 核心修正 2：林鐵 (LINE_Alishan) 專屬攔截機制
    if (typeof _currentLineKind !== 'undefined' && _currentLineKind === 'LINE_Alishan') {
        const pathId = _currentLineKind + train_no;
        const basePathId = _currentLineKind + base_no;
        const tData = _trainDataMap.get(pathId) || _trainDataMap.get(basePathId);
        const carClass = tData ? tData.train_kind : null;

        // 🌟 核心修改：將祝客列車透過車站 ID 細分為沼平線與神木線
        if (carClass === '0002') {
            if (tData && tData.rawData) {
                // rawData 陣列格式為: [stationName, id, time, loc, stop]
                const hasZhaoping = tData.rawData.some(point => String(point[1]) === '9018');
                const hasShenmu = tData.rawData.some(point => String(point[1]) === '9016');
                
                if (hasZhaoping) return 'chushan_zhaoping';
                if (hasShenmu) return 'chushan_shenmu';
            }
            return 'chushan'; // 預設防呆
        }

        if (carClass === '0003') return 'formosensis';  // 福森號
        if (carClass === '1107') return 'alishan';      // 阿里山號
        if (carClass === '110G') return 'senli';        // 森里號
        if (carClass === '1131') return 'vivid';        // 栩悅號
        
        return 'special'; // 防呆
    }

    // 🌟 新增：海風號與山嵐號的絕對優先判定
    if (train_kind === '0001') return 'haifeng';
    if (train_kind === '0002') return 'shanlan';

    // 1. 最高優先級：寶可夢彩繪列車動態判定
    if (window._currentRenderDate && typeof TEMP_110F_RULES !== 'undefined') {
        const targetTrains = TEMP_110F_RULES[window._currentRenderDate];
        if (targetTrains && targetTrains.includes(base_no)) {
            return 'painted_train';
        }
    }

    // 2. 強制保留規則
    if (base_no === '1' || base_no === '2') return 'chu_kuang';
    if (base_no === '3455' || base_no === '3456') return 'others';
    
    // 3. 6000~6999 車次強制歸入「特殊列車」
    if (/^6\d{3}/.test(base_no)) return 'special';

    // 4. 其餘含有「英文字母」的車次
    if (/[a-zA-Z]/.test(base_no)) return 'others';

    // 5. 總表動態過濾
    if (window._masterTrainIds && window._masterTrainIds.size > 0) {
        const pure_no = base_no.replace(/[\u4e00-\u9fa5]/g, ''); 
        if (!window._masterTrainIds.has(base_no) && !window._masterTrainIds.has(pure_no)) {
            return 'special';
        }
    }

    // 6. 正常分類
    for (let i = 1; i < _filterCategories.length; i++) {
        if (_filterCategories[i].styles.includes(style)) return _filterCategories[i].id;
    }

    return 'special';
}

// ==========================================
// 🌟 統一視覺更新引擎
// ==========================================
function _updateAllPathVisuals() {
    _allPathEls.forEach((el, pathId) => {
        const baseId = pathId.replace(/-End$/, '');
        const baseData = _trainDataMap.get(baseId);
        if (!baseData) return;

        const isSelected = _selectedPathIds.has(baseId);
        // 🌟 這裡補上 baseData.train_kind 參數
        const catId = _getTrainCategoryId(baseData.style, baseData.train_no, baseData.train_kind);
        const isFiltered = _activeFilters.size > 0 && _activeFilters.has(catId);

        if (isSelected) {
            el.style('stroke-width', '6').style('opacity', '1'); 
        } else if (isFiltered && (_isPanelOpen || _isBoldLocked)) {
            el.style('stroke-width', '5').style('opacity', '1'); 
        } else {
            el.style('stroke-width', null).style('opacity', null); 
        }
    });

    if (_d3G) {
        _d3G.selectAll('text.d3-train-label').style('font-weight', null);
    }
}

function _applyFilter() {
    _updateAllPathVisuals();
    _refreshSearchResults(); 
}

function _toggleHighlight(pathId) {
    if (_isMultiSelectMode) {
        if (_selectedPathIds.has(pathId)) {
            _selectedPathIds.delete(pathId);
        } else {
            _selectedPathIds.add(pathId);
        }
    } else {
        if (_selectedPathIds.has(pathId)) {
            _selectedPathIds.delete(pathId); 
        } else {
            _selectedPathIds.clear(); 
            _selectedPathIds.add(pathId); 
        }
    }
    
    _updateAllPathVisuals();
    _refreshSearchResults();
}

// ==========================================
// 🌟 清除高亮與關閉浮動介面
// ==========================================
function _clearHighlight() {
    _selectedPathIds.clear();
    _updateAllPathVisuals();
    _refreshSearchResults();
    
    // 隱藏電腦版/未展開時的快速時刻表
    const qtc = document.getElementById('d3-quick-timetable-section');
    if (qtc) qtc.style.display = 'none';

    // 🌟 加上這段：點擊空白處時，也連帶關閉主面板的時刻表，並且把打勾取消
    const mainTs = document.getElementById('d3-timetable-section');
    if (mainTs) mainTs.style.display = 'none'; // 這會自動觸發上面的監視器，把高度變回 340px！
    
    const toggleCb = document.getElementById('d3-timetable-toggle');
    if (toggleCb) toggleCb.checked = false;
    _isTimetableMode = false;
}

// ==========================================
// 🌟 畫面跳轉邏輯 (完美複製時刻表的「幽靈錨點」對焦法)
// ==========================================
function _panToTrain(pathId) {
    const data = _trainDataMap.get(pathId);
    if (!data || data.firstX === undefined || data.firstY === undefined) return;

    // 🌟 1. 強制關閉手機虛擬鍵盤，避免螢幕高度被鍵盤擠壓導致算錯
    if (document.activeElement) {
        document.activeElement.blur();
    }

    // 2. 計算畫布的絕對座標基準
    let offsetX = 0; 
    let offsetY = 0;
    if (typeof _d3Svg !== 'undefined' && _d3Svg && _d3Svg.node()) {
        const rect = _d3Svg.node().getBoundingClientRect();
        offsetX = rect.left + window.scrollX;
        offsetY = rect.top + window.scrollY;
    }

    // 3. 取得該車次的起站絕對座標
    const targetX = offsetX + data.firstX;
    const targetY = offsetY + data.firstY;

    // 🌟 4. 完全移植時刻表的「幽靈錨點」邏輯！
    // 讓錨點往下移一點，目標點就會偏畫面上方，對手機版特別好用
    const shiftY = window.innerWidth <= 768 ? (window.innerHeight * 0.15) : 0;

    const anchor = document.createElement('div');
    Object.assign(anchor.style, {
        position: 'absolute',
        left: targetX + 'px',
        top: (targetY + shiftY) + 'px',
        width: '1px',
        height: '1px',
        pointerEvents: 'none',
        visibility: 'hidden'
    });
    document.body.appendChild(anchor);

    // 5. 執行跳轉
    setTimeout(() => { 
        // 🌟 使用原生 scrollIntoView 的 center 模式，把目標無情地拉回視野中心！
        anchor.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' }); 
        
        // 功成身退，兩秒後刪除幽靈錨點
        setTimeout(() => document.body.removeChild(anchor), 2000);
    }, 50); // 給予 50ms 讓鍵盤收起、版面穩定的時間
}

function _refreshSearchResults() {
    const inp  = document.getElementById('d3-search-input');
    const cont = document.getElementById('d3-search-results');
    if (!inp || !cont) return;
    _renderSearchResults(inp.value.trim(), cont);
}

// ==========================================
// 🌟 搜尋結果渲染 (自動解析線段起點，顯示 -XX端)
// ==========================================
function _renderSearchResults(query, containerElement) {
    if (!containerElement) containerElement = document.getElementById('d3-search-results');
    if (!containerElement) return;

    containerElement.innerHTML = '';
    const q = query ? query.toLowerCase() : '';
    let resultCount = 0;

    const matches = [];
    for (const [pathId, data] of _trainDataMap) {
        // 🌟 這裡補上 data.train_kind 參數
        const catId = _getTrainCategoryId(data.style, data.train_no, data.train_kind);
        if (_activeFilters.size > 0 && !_activeFilters.has(catId)) continue;

        const display_train_no = cleanTrainNoForDisplay(data.train_no);
        
        if (q && !display_train_no.toLowerCase().includes(q) && !data.train_no.toLowerCase().includes(q)) continue;
        
        // 🌟 核心修改：如果是 -End 分段，提取該線段畫出來的「第一站」站名
        let suffixTag = '';
        const endMatch = data.train_no.match(/-End\d*/);
        if (endMatch) {
            let firstStationName = '未知';
            // rawData 的結構是 [stationName, id, time, loc, stop]
            // 我們直接抓取陣列裡第一個點 (索引 0) 的站名 (索引 0)
            if (data.rawData && data.rawData.length > 0) {
                firstStationName = data.rawData[0][0]; 
            }
            
            // 將原本的 -End 替換為 -XX端
            suffixTag = `<span style="font-size:10px; color:#fbbf24; background:rgba(251,191,36,0.2); padding:2px 4px; border-radius:4px; margin-left:6px;">-${firstStationName}端</span>`;
        }

        matches.push({ pathId, data, display_train_no, suffixTag });
    }

    // 排序：讓同車次的 -XX端 排在原本車次的緊接著下方
    matches.sort((a, b) => {
        const cmp = a.display_train_no.localeCompare(b.display_train_no, undefined, {numeric: true});
        if (cmp === 0) return a.pathId.localeCompare(b.pathId);
        return cmp;
    });

    const fragment = document.createDocumentFragment();

    for (const match of matches) {
        const { pathId, data, display_train_no, suffixTag } = match;
        const isSelected = _selectedPathIds.has(pathId);
        
        const item = document.createElement('div');
        Object.assign(item.style, {
            padding: '8px 12px', borderRadius: '4px', cursor: 'pointer',
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            background: isSelected ? 'rgba(26,115,232,0.7)' : 'transparent',
            transition: 'background 0.15s', userSelect: 'none', marginBottom: '2px',
            flex: '0 0 auto'
        });
        
        // 🌟 獲取基礎標籤名稱
        const kindLabel_base = (typeof _carKindLabel !== 'undefined' && _carKindLabel[data.style]) ? _carKindLabel[data.style] : data.style;
        let finalKindLabel = kindLabel_base;

        // 🌟 新增：海風號與山嵐號專屬標籤覆寫
        if (data.train_kind === '0001') finalKindLabel = '海風號';
        if (data.train_kind === '0002') finalKindLabel = '山嵐號';

        // 🌟 彩繪列車標籤文字動態覆寫
        const base_no = data.train_no.replace(/-End\d*/g, '');
        if (window._currentRenderDate && typeof TEMP_110F_RULES !== 'undefined') {
            const targetTrains = TEMP_110F_RULES[window._currentRenderDate];
            if (targetTrains && targetTrains.includes(base_no)) {
                finalKindLabel = '寶可夢(800型)';
            }
        }

        // 🌟 核心修改：如果是高鐵 (thsr) 或是 林鐵 (LINE_Alishan)，隱藏右側的車種標籤 (拔除普悠瑪等錯誤顯示)
        let badgeHtml = `<span class="d3-item-badge" style="color:#aaa;">${finalKindLabel}</span>`;
        if (typeof _currentLineKind !== 'undefined' && (_currentLineKind === 'thsr' || _currentLineKind === 'LINE_Alishan')) {
            badgeHtml = ``; // 高鐵與林鐵模式直接清空標籤
        }

        // 🌟 渲染標籤
        item.innerHTML = `
            <span class="d3-item-text" style="color:${isSelected ? '#fff' : '#e2e8f0'}; display:flex; align-items:center;">
                <b>${display_train_no}</b>${suffixTag}
            </span>
            ${badgeHtml}
        `;

        item.addEventListener('mouseenter', () => { if (!_selectedPathIds.has(pathId)) item.style.background = 'rgba(255,255,255,0.1)'; });
        item.addEventListener('mouseleave', () => { if (!_selectedPathIds.has(pathId)) item.style.background = 'transparent'; });
        
        item.addEventListener('click', (e) => {
            e.stopPropagation();

            // 手機版點擊搜尋結果時自動收起鍵盤
            if (window.innerWidth <= 768 && document.activeElement && document.activeElement.tagName === 'INPUT') {
                document.activeElement.blur();
            }
            
            // 提取真正的 baseId (去除 -End) 來做為選取與高亮判斷
            const basePathId = pathId.replace(/-End\d*/g, '');
            
            if (typeof _isMultiSelectMode !== 'undefined' && _isMultiSelectMode) {
                if (_selectedPathIds.has(basePathId)) _selectedPathIds.delete(basePathId);
                else _selectedPathIds.add(basePathId);
            } else {
                _selectedPathIds.clear();
                _selectedPathIds.add(basePathId);
            }
            
            _updateAllPathVisuals();
            _renderSearchResults(query, containerElement);
            
            if (_selectedPathIds.has(basePathId)) {
                if (typeof _isTimetableMode !== 'undefined' && _isTimetableMode) {
                    if (typeof _showTimetable === 'function') {
                        // 傳入精確的 pathId (包含 -End) 給時刻表，確保讀取分段資料
                        _showTimetable(pathId, display_train_no, null);
                    }
                } else {
                    if (typeof _panToTrain === 'function') {
                        _panToTrain(pathId); 
                    }
                }
            }
        });
        
        fragment.appendChild(item);
        resultCount++;
    }

    if (resultCount === 0) {
        const empty = document.createElement('div');
        Object.assign(empty.style, { color: '#888', padding: '12px', textAlign: 'center', fontSize: '13px' });
        empty.textContent = '找不到符合的車次';
        fragment.appendChild(empty);
    }

    containerElement.appendChild(fragment);
}

// ==========================================
// 🌟 確保「快速時刻表」懸浮容器存在 (加入電腦版專屬放大 CSS + 拔除留白死角)
// ==========================================
function _ensureQuickTimetableContainer() {
    let container = document.getElementById('d3-quick-timetable-section');
    if (!container) {
        container = document.createElement('div');
        container.id = 'd3-quick-timetable-section';
        
        Object.assign(container.style, {
            position: 'absolute', 
            width: '340px', // 預設寬度，電腦版會被底下的 CSS 覆蓋
            background: 'rgba(15, 23, 42, 0.95)', 
            border: '1px solid rgba(255,255,255,0.1)', 
            borderRadius: '12px',
            overflow: 'hidden', 
            boxShadow: '0 8px 32px rgba(0,0,0,0.6)',
            zIndex: '9999',
            display: 'none',
            flexDirection: 'column',
            padding: '0', // 🌟 核心修正：將 '0 0 12px 0' 改為 '0'，徹底拔除底部的留白死角
            fontFamily: 'sans-serif',
            backdropFilter: 'blur(10px)',
            boxSizing: 'border-box',
            margin: '0',
            transformOrigin: 'top left'
        });
        
        const style = document.createElement('style');
        style.innerHTML = `
            /* 手機版設定 (維持原樣) */
            @media (max-width: 768px) {
                #d3-quick-timetable-section {
                    width: 270px !important;
                }
                #d3-quick-timetable-section .d3-custom-scrollbar {
                    /* 👇 這裡的數字越大，時刻表就越長、能顯示的車站就越多！ */
                    max-height: 256px !important; 
                }
            }
            
            /* 🌟 核心新增：專屬電腦版的額外時刻表放大設定 🌟 */
            @media (min-width: 769px) {
                #d3-quick-timetable-section {
                    width: 500px !important; /* 根據紅框比例大幅加寬 */
                }
                #d3-quick-timetable-section .d3-panel-title {
                    font-size: 18px !important; /* 標題字體放大 */
                    padding: 16px 24px 12px 24px !important;
                }
                #d3-quick-timetable-section .d3-panel-title button {
                    font-size: 32px !important; /* 關閉按鈕放大 */
                }
                #d3-quick-timetable-section .d3-custom-scrollbar {
                    max-height: 460px !important; /* 增加可視高度，顯示更多車站 */
                }
                /* 表頭放大 */
                #d3-quick-timetable-section .d3-custom-scrollbar > div:first-child {
                    font-size: 15px !important;
                    padding: 12px 24px !important;
                }
                /* 資料列放大 */
                #d3-quick-timetable-section .timetable-row {
                    padding: 12px 24px !important; /* 增加間距 */
                }
                #d3-quick-timetable-section .timetable-row > span {
                    font-size: 15px !important; /* 時間與備註文字放大 */
                }
                #d3-quick-timetable-section .timetable-row > span:first-child {
                    font-size: 18px !important; /* 車站名稱文字放大 */
                }
                #d3-quick-timetable-section .timetable-row > span:first-child > span:first-child {
                    font-size: 20px !important; /* 🚉 圖示放大 */
                    width: 36px !important;
                }
            }
        `;
        document.head.appendChild(style);
        document.body.appendChild(container);

        window._updateQuickUIPos = () => {
            if (container.style.display === 'none') return;
            
            const vv = window.visualViewport;
            const scale = vv ? vv.scale : 1;
            const pL = vv ? vv.pageLeft : window.scrollX;
            const pT = vv ? vv.pageTop : window.scrollY;
            const vW = vv ? vv.width : window.innerWidth;
            
            // 🌟 座標定位修正：將電腦版的預設寬度改為 500 計算，避免彈出時偏離右側邊界
            let uiWidth = container.offsetWidth || (window.innerWidth <= 768 ? 280 : 500);

            let offsetX = 0, offsetY = 0;
            if (window.innerWidth <= 768) {
                offsetX = (vW - (uiWidth / scale)) / 2;
                offsetY = 15 / scale; 
            } else {
                offsetX = vW - (uiWidth / scale) - (20 / scale);
                offsetY = 20 / scale;
            }

            container.style.left = (pL + offsetX) + 'px';
            container.style.top = (pT + offsetY) + 'px';
            
            container.style.transform = `scale(${1 / scale}) translateZ(0)`;
        };

        if (!window._quickUIVVBound) {
            window._quickUIVVBound = true;
            if (window.visualViewport) {
                window.visualViewport.addEventListener('scroll', window._updateQuickUIPos);
                window.visualViewport.addEventListener('resize', window._updateQuickUIPos);
            }
            window.addEventListener('scroll', window._updateQuickUIPos);
        }

        const mainControlBtn = document.getElementById('d3-control-container');
        if (mainControlBtn) {
            mainControlBtn.addEventListener('click', () => {
                container.style.display = 'none';
            });
        }
    }
    return container;
}

// ==========================================
// 🌟 產生時刻表內容與點擊跳轉 (嚴格依據 data 判定環島標籤)
// ==========================================
async function _showTimetable(pathId, display_train_no, clickY, targetContainerId = 'd3-timetable-section') {
    const container = document.getElementById(targetContainerId);
    if (!container) return;
    
    container.style.display = 'flex';
    const rawJsonData = window._rawTrainData;
    
    if (!rawJsonData) {
        container.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; padding: 12px 16px 8px 16px; border-bottom:1px solid rgba(255,255,255,0.1);">
            <span style="color:#ff6b6b; font-weight:bold; font-size:14px;">❌ 讀取失敗</span>
            <button onclick="document.getElementById('${targetContainerId}').style.display='none';" style="background:none; border:none; color:#94a3b8; font-size:22px; padding:0; cursor:pointer; line-height:1;">&times;</button>
        </div>
        <div style="color:#aaa; font-size:12px; padding: 8px 16px; text-align:center;">找不到時刻表原始資料，請確認是否載入成功</div>`;
        return;
    }

    try {
        const baseId = pathId.replace(/-End\d*/g, '');
        const hasSpecialChars = /[a-zA-Z\u4e00-\u9fa5]/.test(display_train_no);
        const railyards = hasSpecialChars ? [] : ['1998', '1145', '5999'];

        const d3TrainData = _trainDataMap.get(pathId) || _trainDataMap.get(baseId);
        if (!d3TrainData || !d3TrainData.rawData) throw new Error("無法取得該車次的繪圖原始資料");
        
        const original_train_no = d3TrainData.train_no.replace(/-End\d*/g, '');

        let exactTimes = {};
        let trueOriginId = null;
        let trueDestId = null;

        // 🌟 只看 data (trainInfo.TimeInfos)：記錄「同車次內出現兩次以上」或「Station 為 1001」的車站
        const loopStationCleanIds = new Set();

        if (rawJsonData && rawJsonData.TrainInfos) {
            const trainInfo = rawJsonData.TrainInfos.find(t => 
                String(t.Train) === original_train_no || 
                String(t.TrainNo) === original_train_no || 
                String(t.Train) === display_train_no || 
                String(t.TrainNo) === display_train_no
            );
            
            if (trainInfo && trainInfo.TimeInfos) {
                const timeInfos = JSON.parse(JSON.stringify(trainInfo.TimeInfos));
                
                // 1. 統計 data 內該車次各個 Station 出現的次數
                const stCounts = {};
                timeInfos.forEach(ti => {
                    const rawSt = String(ti.Station);
                    const cleanSt = (rawSt === '1001') ? '1000' : rawSt.replace('_LOOP', '');
                    if (rawSt === '1001') {
                        loopStationCleanIds.add('1000'); // 有 "Station": "1001"
                    }
                    stCounts[cleanSt] = (stCounts[cleanSt] || 0) + 1;
                });

                // 同一個車次內有兩個相同車站
                Object.keys(stCounts).forEach(st => {
                    if (stCounts[st] >= 2) {
                        loopStationCleanIds.add(st);
                    }
                });

                // 2. 建立時間表：只有真正符合環島條件的第二個相同車站或 1001 才加上 _LOOP
                const seenInData = new Set();
                timeInfos.forEach((ti) => {
                    const rawSt = String(ti.Station);
                    const cleanSt = (rawSt === '1001') ? '1000' : rawSt.replace('_LOOP', '');

                    if (rawSt === '1001') {
                        ti.Station = '1000_LOOP';
                    } else if (loopStationCleanIds.has(cleanSt) && seenInData.has(cleanSt)) {
                        ti.Station = cleanSt + '_LOOP';
                    } else {
                        ti.Station = cleanSt;
                    }

                    seenInData.add(cleanSt);
                    exactTimes[String(ti.Station)] = { arr: ti.ARRTime, dep: ti.DEPTime };
                });

                const validJsonStops = timeInfos.filter(ti => !railyards.includes(String(ti.Station).replace('_LOOP', '')));
                if (validJsonStops.length > 0) {
                    trueOriginId = String(validJsonStops[0].Station);
                    trueDestId = String(validJsonStops[validJsonStops.length - 1].Station);
                }
            }
        }

        const rawData = d3TrainData.rawData;
        let validStationIds = [];
        
        if (typeof LinesStationsForBackground !== 'undefined' && _currentLineKind) {
            const stationsOnPage = LinesStationsForBackground[_currentLineKind];
            validStationIds = Object.values(stationsOnPage).map(s => String(s.ID).replace('_LOOP', ''));
            if (validStationIds.includes('1000')) validStationIds.push('1001');
        }

        let allMergedStops = [];
        const seenInMerged = new Set();

        rawData.forEach((stationPoint) => {
            let [stationName, id, time, loc, stop] = stationPoint;
            const isStop = parseInt(stop, 10) !== -1;
            if (!isStop) return;
            
            // 清理站名
            stationName = stationName.replace(/[(（][高林][)）]/g, '').replace('(環島)', '');

            const rawIdStr = String(id);
            const cleanId = (rawIdStr === '1001') ? '1000' : rawIdStr.replace('_LOOP', '');

            // 合併同一站的到站與離站時間
            if (allMergedStops.length > 0 && allMergedStops[allMergedStops.length - 1].cleanId === cleanId) {
                allMergedStops[allMergedStops.length - 1].depTime = time;
                return;
            }

            // 🌟 3. 嚴格依據 data 判定是否加上 (環島)：
            // 必須是 data 中認證的 loopStationCleanIds，且為第二次出現 (或原始 ID 為 1001 / 第二段 _LOOP)
            const isLoopStation = loopStationCleanIds.has(cleanId) && (
                rawIdStr === '1001' ||
                seenInMerged.has(cleanId) ||
                (rawIdStr.endsWith('_LOOP') && pathId !== baseId)
            );

            seenInMerged.add(cleanId);

            const finalId = isLoopStation ? `${cleanId}_LOOP` : cleanId;
            if (isLoopStation && _currentLineKind !== 'LINE_Alishan') {
                stationName = stationName + '(環島)';
            }

            allMergedStops.push({ stationName, id: finalId, cleanId, arrTime: time, depTime: time, loc });
        });

        allMergedStops.forEach((stop) => {
            const cleanStopId = String(stop.id).replace('_LOOP', '');

            if (railyards.includes(stop.id) || railyards.includes(cleanStopId)) stop.remark = "調車場";
            else if (stop.id === trueOriginId) stop.remark = "起站";
            else if (stop.id === trueDestId) stop.remark = "終點";
            else {
                let timeObj = exactTimes[stop.id] || exactTimes[cleanStopId];
                let isStopping = timeObj ? (timeObj.arr !== timeObj.dep) : (stop.arrTime !== stop.depTime);
                
                if (_isOpStopStation(original_train_no, stop.id, isStopping)) {
                    stop.remark = "運轉停車";
                } else {
                    stop.remark = isStopping ? "停靠" : "通過";
                }
            }
        });

        let mergedStops = allMergedStops.filter(stop => {
            if (validStationIds.length === 0) return true;
            let real_id = stop.id.replace('_LOOP', '');
            if (real_id === '1001') real_id = '1000';
            return validStationIds.includes(real_id);
        });

        let targetStopId = null;
        if (clickY !== undefined && clickY !== null && mergedStops.length > 0) {
            let minDiff = Infinity;
            mergedStops.forEach(stop => {
                let diff = Math.abs(stop.loc + 50 - clickY);
                if (diff < minDiff) { minDiff = diff; targetStopId = stop.id; }
            });
        }

        const isQuick = targetContainerId === 'd3-quick-timetable-section';
        const closeScript = isQuick
            ? `document.getElementById('d3-quick-timetable-section').style.display='none';`
            : `document.getElementById('d3-timetable-section').style.display='none'; const cb = document.getElementById('d3-timetable-toggle'); if(cb) cb.checked=false; _isTimetableMode=false;`;

        const titleHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; font-weight:bold; color:#fbbc04; border-bottom:1px solid rgba(255,255,255,0.1); position: sticky; top: -1px; background: #131b2d; z-index: 10; transform: translateZ(0);
                        font-size: 14px; padding-top: 10px; padding-bottom: 10px; padding-left: 16px; padding-right: 16px; margin-bottom: 0px;">
                <span style="pointer-events: none;">🕒 <b>${display_train_no}</b> 車次時刻表</span>
                <button onclick="${closeScript}" style="background:none; border:none; color:#94a3b8; font-size:22px; padding:0; cursor:pointer; line-height:1; display:flex; align-items:center;">&times;</button>
            </div>`;
            
        let listHTML = `<div class="d3-custom-scrollbar" id="d3-timetable-list-container-${targetContainerId}" style="max-height: 213px; overflow-y: auto; display:flex; flex-direction:column; position:relative; background: transparent;">`;

        listHTML += `
            <div style="display:flex; justify-content:space-between; align-items:center; font-size:13px; color:#8ab4f8; padding:6.5px 16px; border-bottom:1px solid rgba(255,255,255,0.1); margin: 0; position:sticky; top: -1px; background: #131b2d; z-index:5; transform: translateZ(0); box-shadow: 0 -1px 0 #131b2d;">
                <span style="flex: 1.2; text-align: left; display:flex; align-items:center;">
                    <span style="display:inline-block; width: 27.5px;"></span><span>車站</span>
                </span>
                <span style="flex: 1; text-align: center; position: relative; left: -4px;">到站</span>
                <span style="flex: 1; text-align: center; position: relative; left: -8px;">離站</span>
                <span style="flex: 0.8; text-align: center; position: relative; left: -5px;">備註</span>
            </div>`;

        if (mergedStops.length === 0) {
            listHTML += `<div style="color:#888; text-align:center; padding:10px 0; font-size:12px;">此路線範圍內無停靠資料</div>`;
        } else {
            mergedStops.forEach((stop) => {
                const cleanStopId = String(stop.id).replace('_LOOP', '');
                const timeObj = exactTimes[stop.id] || exactTimes[cleanStopId];

                let arrDisplay = timeObj && timeObj.arr ? timeObj.arr.substring(0, 8) : formatTime(stop.arrTime);
                let depDisplay = timeObj && timeObj.dep ? timeObj.dep.substring(0, 8) : formatTime(stop.depTime);
                
                arrDisplay = arrDisplay.replace(/:00$/, '.0').replace(/:30$/, '.5');
                depDisplay = depDisplay.replace(/:00$/, '.0').replace(/:30$/, '.5');
                
                let remarkDisplay = stop.remark; 
                let isTarget = (stop.id === targetStopId);
                
                let bgStyle = isTarget ? 'rgba(56, 189, 248, 0.25)' : 'transparent';
                let borderStyle = isTarget ? 'border-left: 3px solid #38bdf8;' : 'border-left: 3px solid transparent;';

                let remarkColor = '#aaa';
                if (remarkDisplay === '起站' || remarkDisplay === '終點') remarkColor = '#38bdf8'; 
                else if (remarkDisplay === '調車場') remarkColor = '#94a3b8'; 
                else if (remarkDisplay === '通過') remarkColor = '#fbbf24'; 
                else if (remarkDisplay === '停靠') remarkColor = '#4ade80'; 
                else if (remarkDisplay === '運轉停車') remarkColor = '#c084fc'; 

                let timeColumnsHTML = '';
                if (remarkDisplay === '通過') { 
                    timeColumnsHTML = `
                        <span style="flex: 1; text-align: center; color:#aaa; font-size:12px; pointer-events:none;">-</span>
                        <span style="flex: 1; text-align: center; color:#fbbc04; font-size:12px; pointer-events:none;">${depDisplay}</span>
                    `;
                } else {
                    timeColumnsHTML = `
                        <span style="flex: 1; text-align: center; color:#fbbc04; font-size:12px; pointer-events:none;">${arrDisplay}</span>
                        <span style="flex: 1; text-align: center; color:#fbbc04; font-size:12px; pointer-events:none;">${depDisplay}</span>
                    `;
                }

                listHTML += `
                    <div class="timetable-row" id="d3-stop-row-${targetContainerId}-${stop.id}" data-time="${stop.arrTime}" data-loc="${stop.loc}" 
                         style="display:flex; justify-content:space-between; align-items:center; font-size:13px; padding:8px 16px; cursor:pointer; transition: background 0.2s; border-bottom:1px solid rgba(255,255,255,0.05); background:${bgStyle}; ${borderStyle}"
                         onmouseenter="this.style.background='rgba(255,255,255,0.1)'" 
                         onmouseleave="this.style.background='${bgStyle}'">
                        
                        <span style="flex: 1.2; font-weight:bold; color:#fff; pointer-events:none; display:flex; align-items:center;">
                            <span style="display:inline-block; width: 24px; font-size:14px; text-align:left;">🚉</span><span>${stop.stationName}</span>
                        </span> 
                        
                        ${timeColumnsHTML}
                        
                        <span style="flex: 1; text-align: center; font-weight:bold; color:${remarkColor}; font-size:12px; pointer-events:none;">${remarkDisplay}</span>
                    </div>`;
            });
        }
        listHTML += `</div>`;
        container.innerHTML = titleHTML + listHTML;

        if (targetStopId) {
            setTimeout(() => {
                let targetRow = document.getElementById(`d3-stop-row-${targetContainerId}-${targetStopId}`);
                let listContainer = document.getElementById(`d3-timetable-list-container-${targetContainerId}`);
                
                if (targetRow && listContainer) {
                    let scrollPos = 0;
                    if (window.innerWidth > 768) {
                        const header = listContainer.firstElementChild;
                        const headerHeight = header ? header.offsetHeight : 0;
                        scrollPos = targetRow.offsetTop - headerHeight + 1;
                    } else {
                        let prevRow = targetRow.previousElementSibling;
                        let targetElement = (prevRow && prevRow.classList.contains('timetable-row')) ? prevRow : targetRow;
                        scrollPos = targetElement.offsetTop;
                    }
                    listContainer.scrollTo({ top: scrollPos, behavior: 'smooth' });

                    setTimeout(() => {
                        targetRow.style.background = 'rgba(255,255,255,0.05)';
                        targetRow.style.borderLeft = '3px solid transparent';
                        targetRow.onmouseleave = function() { this.style.background = 'transparent'; };
                    }, 2500);
                }
            }, 150);
        }

        const rows = container.querySelectorAll('.timetable-row');
        rows.forEach(row => {
            row.addEventListener('click', function(e) {
                e.stopPropagation(); 

                const rawTime = parseFloat(this.getAttribute('data-time'));
                const rawLoc = parseFloat(this.getAttribute('data-loc'));
                if (isNaN(rawTime) || isNaN(rawLoc)) return;

                container.style.display = 'none'; 
                if (!isQuick) {
                    const toggleCb = document.getElementById('d3-timetable-toggle');
                    if (toggleCb) toggleCb.checked = false;
                    _isTimetableMode = false;
                }

                let offsetX = 0; let offsetY = 0;
                if (typeof _d3Svg !== 'undefined' && _d3Svg && _d3Svg.node()) {
                    const rect = _d3Svg.node().getBoundingClientRect();
                    offsetX = rect.left + window.scrollX;
                    offsetY = rect.top + window.scrollY;
                }

                const startHour = (typeof DiagramHours !== 'undefined' && DiagramHours.length > 0) ? DiagramHours[0] : 4;
                const svgX = rawTime * 10 - 1200 * startHour + 50;
                const svgY = rawLoc + 50;
                const targetX = offsetX + svgX;
                const targetY = offsetY + svgY;
                const shiftY = window.innerWidth <= 768 ? (window.innerHeight * 0.15) : 0;

                const anchor = document.createElement('div');
                Object.assign(anchor.style, {
                    position: 'absolute',
                    left: targetX + 'px',
                    top: (targetY + shiftY) + 'px',
                    width: '1px',
                    height: '1px',
                    pointerEvents: 'none',
                    visibility: 'hidden'
                });
                document.body.appendChild(anchor);

                setTimeout(() => { 
                    anchor.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' }); 
                    setTimeout(() => document.body.removeChild(anchor), 2000);
                }, 50);
            });
        });

    } catch (error) {
        container.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; padding: 12px 16px 8px 16px; border-bottom:1px solid rgba(255,255,255,0.1);">
            <span style="color:#ff6b6b; font-weight:bold; font-size:14px;">❌ 讀取失敗</span>
            <button onclick="document.getElementById('${targetContainerId}').style.display='none';" style="background:none; border:none; color:#94a3b8; font-size:22px; padding:0; cursor:pointer; line-height:1;">&times;</button>
        </div>
        <div style="color:#aaa; font-size:12px; padding: 8px 16px;">${error.message}</div>`;
        console.error("時刻表解析錯誤：", error);
    }
}

// ==========================================
// 🌟 UI 控制中心 (時刻表填滿橫行 + 放大鏡連動關閉 + 手機鍵盤強制防裁切)
// ==========================================
function _init_ui_panels() {
    
    if (document.getElementById('d3-ui-wrapper')) return;

    // 專屬手機鍵盤縮放樣式（掛載於 head 最尾端確保覆蓋舊規則，僅於 .d3-mobile-kb-open 生效，不動電腦版）
    let kbStyle = document.getElementById('d3-mobile-kb-styles');
    if (!kbStyle) {
        kbStyle = document.createElement('style');
        kbStyle.id = 'd3-mobile-kb-styles';
        document.head.appendChild(kbStyle);
    }
    kbStyle.innerHTML = `
        @media (max-width: 768px) {
            .d3-search-input-field {
                font-size: 16px !important;
                line-height: 22px !important;
                padding: 4px 8px !important;
            }
        }
        #d3-control-container.d3-mobile-kb-open .d3-top-section-container {
            transition: none !important;
        }
        #d3-control-container.d3-mobile-kb-open .d3-filter-section,
        #d3-control-container.d3-mobile-kb-open .d3-search-section {
            padding-top: 6px !important;
            padding-bottom: 0px !important;
            overflow: hidden !important;
        }
        #d3-control-container.d3-mobile-kb-open .d3-panel-title {
            margin-bottom: 4px !important;
            padding-bottom: 3px !important;
            font-size: 12px !important;
        }
        #d3-control-container.d3-mobile-kb-open .d3-filter-section > div:not(.d3-panel-title):not(.d3-custom-scrollbar) {
            height: 24px !important;
            min-height: 24px !important;
            max-height: 24px !important;
            margin-bottom: 2px !important;
        }
        #d3-control-container.d3-mobile-kb-open .d3-search-input-field {
            height: 30px !important;
            font-size: 16px !important;
            line-height: 20px !important;
            padding: 3px 8px !important;
        }
        #d3-control-container.d3-mobile-kb-open .d3-search-section::after {
            display: none !important;
        }
        #d3-control-container.d3-mobile-kb-open .d3-search-section #d3-search-results,
        #d3-control-container.d3-mobile-kb-open .d3-filter-section .d3-custom-scrollbar {
            padding-bottom: 4px !important;
        }
    `;

    // 穩定手機判定：不受超大 SVG 影響，且絕不誤觸電腦版
    const _isMobileView = () => {
        if (window.matchMedia && window.matchMedia('(max-width: 768px)').matches) return true;
        const isTouch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
        const minSide = Math.min(window.screen?.width || 9999, window.screen?.height || 9999);
        return Boolean(isTouch && minSide <= 768);
    };

    const wrapper = document.createElement('div');
    wrapper.id = 'd3-ui-wrapper';
    Object.assign(wrapper.style, {
        position: 'absolute', left: '0px', top: '0px', width: '0px', height: '0px',
        zIndex: '9999', pointerEvents: 'none', overflow: 'visible'
    });

    const container = document.createElement('div');
    container.id = 'd3-control-container';
    Object.assign(container.style, {
        position: 'absolute', right: '0px', bottom: '0px', display: 'flex',
        flexDirection: 'column', alignItems: 'flex-end', pointerEvents: 'none', transformOrigin: 'bottom right' 
    });

    const panelBody = document.createElement('div');
    panelBody.id = 'd3-panel-body';
    Object.assign(panelBody.style, {
        background: '#131b2d',
        color: '#fff', borderRadius: '12px', 
        boxShadow: '0 8px 32px rgba(0,0,0,0.6)', display: 'none', 
        flexDirection: 'column', 
        maxHeight: 'calc(100vh - 90px)',
        fontFamily: 'Tahoma, Verdana, sans-serif',
        opacity: '0', transform: 'translateY(12px)', transition: 'opacity 0.2s, transform 0.2s',
        pointerEvents: 'all', border: '1px solid rgba(255,255,255,0.1)', overflow: 'hidden'
    });

    const topSectionContainer = document.createElement('div');
    topSectionContainer.className = 'd3-top-section-container';
    Object.assign(topSectionContainer.style, { 
        display: 'flex', flexDirection: 'row', width: '100%',
        flex: '1 1 auto',
        minHeight: '0'
    });

    // --- 左側：過濾區塊 ---
    const filterSection = document.createElement('div');
    filterSection.className = 'd3-filter-section'; 
    Object.assign(filterSection.style, { 
        padding: '12px',
        borderRight: '1px solid rgba(255,255,255,0.1)', 
        maxHeight: '320px', 
        display: 'flex', 
        flexDirection: 'column', 
        gap: '2px' 
    });

    const filterTitle = document.createElement('div');
    filterTitle.className = 'd3-panel-title';
    filterTitle.innerHTML = '🎛️ 此頁面車種過濾';
    Object.assign(filterTitle.style, { fontWeight: 'bold', color: '#8ab4f8', marginBottom: '8px', paddingBottom: '4px', borderBottom: '1px solid rgba(255,255,255,0.1)' });

    // --- 1. 關閉面板保持線條加粗 ---
    const boldToggleContainer = document.createElement('div');
    Object.assign(boldToggleContainer.style, {
        display: 'flex', alignItems: 'center', marginBottom: '6px',
        fontSize: '13px', color: '#e2e8f0', cursor: 'pointer',
        padding: '6px 8px', background: 'rgba(255,255,255,0.05)', borderRadius: '6px'
    });
    const boldToggleCb = document.createElement('input');
    boldToggleCb.type = 'checkbox';
    boldToggleCb.id = 'd3-bold-toggle';
    boldToggleCb.checked = _isBoldLocked;
    Object.assign(boldToggleCb.style, { marginRight: '8px', cursor: 'pointer' });
    const boldToggleLabel = document.createElement('label');
    boldToggleLabel.htmlFor = 'd3-bold-toggle';
    boldToggleLabel.textContent = '關閉面板保持線條加粗';
    Object.assign(boldToggleLabel.style, { cursor: 'pointer', userSelect: 'none' });
    boldToggleCb.addEventListener('change', (e) => {
        _isBoldLocked = e.target.checked;
        _updateAllPathVisuals();
    });
    boldToggleContainer.appendChild(boldToggleCb);
    boldToggleContainer.appendChild(boldToggleLabel);

    // --- 2. 啟用多選功能 ---
    const multiToggleContainer = document.createElement('div');
    Object.assign(multiToggleContainer.style, {
        display: 'flex', alignItems: 'center', marginBottom: '6px',
        fontSize: '13px', color: '#e2e8f0', cursor: 'pointer',
        padding: '6px 8px', background: 'rgba(255,255,255,0.05)', borderRadius: '6px'
    });
    const multiToggleCb = document.createElement('input');
    multiToggleCb.type = 'checkbox';
    multiToggleCb.id = 'd3-multi-toggle';
    multiToggleCb.checked = _isMultiSelectMode;
    Object.assign(multiToggleCb.style, { marginRight: '8px', cursor: 'pointer' });
    const multiToggleLabel = document.createElement('label');
    multiToggleLabel.htmlFor = 'd3-multi-toggle';
    multiToggleLabel.textContent = '啟用多選功能 (車種/車次)';
    Object.assign(multiToggleLabel.style, { cursor: 'pointer', userSelect: 'none' });
    multiToggleCb.addEventListener('change', (e) => {
        _isMultiSelectMode = e.target.checked;
        if (!_isMultiSelectMode) {
            if (_activeFilters.size > 1) _activeFilters.clear();
            if (_selectedPathIds.size > 1) _selectedPathIds.clear();
            _renderFilterList();
            _applyFilter();
        }
    });
    multiToggleContainer.appendChild(multiToggleCb);
    multiToggleContainer.appendChild(multiToggleLabel);

    // --- 3. 點擊車次顯示時刻表 ---
    const timetableToggleContainer = document.createElement('div');
    Object.assign(timetableToggleContainer.style, {
        display: 'flex', alignItems: 'center', marginBottom: '10px', 
        fontSize: '13px', color: '#fbbc04', cursor: 'pointer',
        padding: '6px 8px', background: 'rgba(255,255,255,0.05)', borderRadius: '6px'
    });
    const timetableToggleCb = document.createElement('input');
    timetableToggleCb.type = 'checkbox';
    timetableToggleCb.id = 'd3-timetable-toggle';
    timetableToggleCb.checked = _isTimetableMode;
    Object.assign(timetableToggleCb.style, { marginRight: '8px', cursor: 'pointer' });
    const timetableToggleLabel = document.createElement('label');
    timetableToggleLabel.htmlFor = 'd3-timetable-toggle';
    timetableToggleLabel.textContent = '點擊車次顯示時刻表';
    Object.assign(timetableToggleLabel.style, { cursor: 'pointer', userSelect: 'none' });
    timetableToggleCb.addEventListener('change', (e) => {
        _isTimetableMode = e.target.checked;
        const ts = document.getElementById('d3-timetable-section');
        if (!_isTimetableMode && ts) {
            ts.style.display = 'none';
        }
    });
    timetableToggleContainer.appendChild(timetableToggleCb);
    timetableToggleContainer.appendChild(timetableToggleLabel);

    const filterList = document.createElement('div');
    filterList.className = 'd3-custom-scrollbar'; 
    Object.assign(filterList.style, {
        maxHeight: '200px',
        overflowY: 'auto',
        display: 'flex',
        flexDirection: 'column',
        paddingRight: '6px',
        marginTop: '4px'
    });
    
    window._renderFilterList = function() {
        filterList.innerHTML = '';
        
        let activeCategories = [..._filterCategories];
        
        if (_currentLineKind === 'thsr') {
            activeCategories = [
                { id: 'all', name: '全部', styles: [] },
                { id: 'all_stop', name: '站站停', styles: ['all_stop'] },
                { id: 'skip_stop', name: '跳站式', styles: ['skip_stop'] },
                { id: 'direct', name: '直達車', styles: ['direct'] },
                { id: 'special', name: '特殊列車', styles: ['special'] }
            ];
        } else if (_currentLineKind === 'LINE_Alishan') {
            activeCategories = [
                { id: 'all', name: '全部', styles: [] },
                { id: 'alishan', name: '阿里山號', styles: ['alishan'] },
                { id: 'senli', name: '森里號', styles: ['senli'] },
                { id: 'vivid', name: '栩悅號', styles: ['vivid'] },
                { id: 'formosensis', name: '福森號', styles: ['formosensis'] },
                { id: 'chushan_zhaoping', name: '祝客列車(沼平線)', styles: ['chushan_zhaoping'] },
                { id: 'chushan_shenmu', name: '祝客列車(神木線)', styles: ['chushan_shenmu'] },
                { id: 'special', name: '特殊列車', styles: ['special'] }
            ];
        }

        let hasHaifeng = false;
        let hasShanlan = false;
        if (_currentLineKind !== 'LINE_Alishan' && _currentLineKind !== 'thsr') {
            for (const [pathId, data] of _trainDataMap) {
                if (data.train_kind === '0001') hasHaifeng = true;
                if (data.train_kind === '0002') hasShanlan = true;
            }
        }

        const specialIndex = activeCategories.findIndex(c => c.id === 'special');
        if (specialIndex !== -1) {
            if (hasShanlan) activeCategories.splice(specialIndex + 1, 0, { id: 'shanlan', name: '山嵐號</span>', styles: [] });
            if (hasHaifeng) activeCategories.splice(specialIndex + 1, 0, { id: 'haifeng', name: '海風號</span>', styles: [] });
        }

        const counts = {};
        activeCategories.forEach(c => counts[c.id] = 0);
        
        let total = 0;
        for (const [pathId, data] of _trainDataMap) {
            if (data.train_no.endsWith('-End')) continue;
            const catId = _getTrainCategoryId(data.style, data.train_no, data.train_kind);
            if (counts[catId] !== undefined) {
                counts[catId]++;
            } else {
                if (counts['special'] !== undefined) counts['special']++;
            }
            total++;
        }
        counts['all'] = total;

        activeCategories.forEach(cat => {
            if (counts[cat.id] === 0 && cat.id !== 'all' && cat.id !== 'special') return;

            const item = document.createElement('div');
            const isAllCat = cat.id === 'all';
            const isActive = isAllCat ? (_activeFilters.size === 0) : _activeFilters.has(cat.id);
            
            Object.assign(item.style, {
                padding: '6px 8px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                background: isActive ? 'rgba(56, 189, 248, 0.15)' : 'transparent', borderRadius: '6px',
                transition: 'background 0.1s', userSelect: 'none', color: isActive ? '#38bdf8' : '#e2e8f0', fontWeight: isActive ? 'bold' : 'normal'
            });
            
            item.innerHTML = `<span class="d3-item-text">${cat.name}</span> <span class="d3-item-badge" style="background: rgba(0,0,0,0.3); border-radius:10px; color:#cbd5e1">${counts[cat.id]}</span>`;
            
            item.addEventListener('click', () => { 
                if (_isMobileView() && document.activeElement === searchInput) {
                    searchInput.blur();
                }
                if (isAllCat) {
                    _activeFilters.clear(); 
                } else {
                    if (_isMultiSelectMode) {
                        if (_activeFilters.has(cat.id)) _activeFilters.delete(cat.id); 
                        else _activeFilters.add(cat.id); 
                    } else {
                        if (_activeFilters.has(cat.id)) {
                            _activeFilters.delete(cat.id);
                        } else {
                            _activeFilters.clear();
                            _activeFilters.add(cat.id);
                        }
                    }
                }
                window._renderFilterList(); 
                _applyFilter(); 
            });
            filterList.appendChild(item);
        });
    };
    
    filterSection.appendChild(filterTitle);
    filterSection.appendChild(boldToggleContainer);
    filterSection.appendChild(multiToggleContainer); 
    filterSection.appendChild(timetableToggleContainer);
    filterSection.appendChild(filterList);

    // --- 右側：搜尋區塊 ---
    const searchSection = document.createElement('div');
    searchSection.className = 'd3-search-section';
    Object.assign(searchSection.style, { padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' });

    const searchTitle = document.createElement('div');
    searchTitle.className = 'd3-panel-title';
    searchTitle.innerHTML = '🔍 車次搜尋定位';
    Object.assign(searchTitle.style, { fontWeight: 'bold', color: '#8ab4f8', marginBottom: '8px', paddingBottom: '4px', borderBottom: '1px solid rgba(255,255,255,0.1)' });

    const searchInput = document.createElement('input');
    searchInput.id = 'd3-search-input';
    searchInput.className = 'd3-search-input-field';
    searchInput.type = 'text';
    searchInput.enterKeyHint = 'search';
    searchInput.autocomplete = 'off';
    searchInput.placeholder = '輸入車次號碼...';
    Object.assign(searchInput.style, {
        width: '100%', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.2)', 
        background: 'rgba(0,0,0,0.3)', color: '#fff', boxSizing: 'border-box', outline: 'none', padding: '6px 8px'
    });

    const scheduleMobilePosSync = () => {
        if (typeof window._d3UpdateControlPos !== 'function') return;
        window._d3UpdateControlPos();
        [80, 200, 400, 700].forEach(ms => setTimeout(window._d3UpdateControlPos, ms));
    };

    searchInput.addEventListener('focus', () => {
        searchInput.style.borderColor = '#38bdf8';
        if (_isMobileView()) {
            const ts = document.getElementById('d3-timetable-section');
            if (ts && ts.style.display === 'flex') ts.style.display = 'none';
            scheduleMobilePosSync();
        }
    });
    searchInput.addEventListener('blur', () => {
        searchInput.style.borderColor = 'rgba(255,255,255,0.2)';
        if (_isMobileView()) {
            scheduleMobilePosSync();
        }
    });

    const searchResults = document.createElement('div');
    searchResults.id = 'd3-search-results';
    searchResults.className = 'd3-custom-scrollbar';
    Object.assign(searchResults.style, { maxHeight: '230px', overflowY: 'auto', display: 'flex', flexDirection: 'column', marginTop: '4px' });

    // 手機點擊任一搜尋結果前，優先收起鍵盤
    searchResults.addEventListener('click', () => {
        if (_isMobileView() && document.activeElement === searchInput) {
            searchInput.blur();
        }
    }, true);

    searchSection.appendChild(searchTitle);
    searchSection.appendChild(searchInput);
    searchSection.appendChild(searchResults);

    topSectionContainer.appendChild(filterSection);
    topSectionContainer.appendChild(searchSection);

    const timetableSection = document.createElement('div');
    timetableSection.id = 'd3-timetable-section';
    timetableSection.className = 'd3-custom-scrollbar';
    Object.assign(timetableSection.style, {
        display: 'none', 
        flexDirection: 'column', 
        padding: '0', 
        borderTop: '1px solid rgba(255,255,255,0.1)', 
        background: 'transparent', 
        borderBottomLeftRadius: '12px',  
        borderBottomRightRadius: '12px', 
        overflow: 'hidden', 
        flex: '1 1 auto',
        minHeight: '0'
    });

    panelBody.appendChild(topSectionContainer);
    panelBody.appendChild(timetableSection);

    const timetableObserver = new MutationObserver(() => {
        if (timetableSection.style.display === 'flex') {
            topSectionContainer.classList.add('timetable-open');
        } else {
            topSectionContainer.classList.remove('timetable-open');
        }
        if (container.classList.contains('d3-mobile-kb-open')) {
            if (typeof window._d3UpdateControlPos === 'function') window._d3UpdateControlPos();
        } else {
            topSectionContainer.style.removeProperty('height');
        }
    });
    timetableObserver.observe(timetableSection, { attributes: true, attributeFilter: ['style'] });

    // --- 觸發按鈕 ---
    const toggleBtn = document.createElement('button');
    toggleBtn.id = 'd3-toggle-btn';
    toggleBtn.textContent = '🔍';
    Object.assign(toggleBtn.style, {
        width: '50px', height: '50px', borderRadius: '50%', border: 'none', background: '#1a73e8', color: '#fff',
        fontSize: '22px', cursor: 'pointer', display: 'flex', justifyContent: 'center', alignItems: 'center', 
        boxShadow: '0 4px 16px rgba(26, 115, 232, 0.4)', transition: 'background 0.2s', pointerEvents: 'all', marginTop: '8px',
        touchAction: 'none', userSelect: 'none', WebkitTapHighlightColor: 'transparent'
    });

    toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        
        const qtc = document.getElementById('d3-quick-timetable-section');
        if (qtc) qtc.style.display = 'none';

        _isPanelOpen = !_isPanelOpen;
        if (_isPanelOpen) {
            _renderFilterList(); 
            panelBody.style.display = 'flex';
            requestAnimationFrame(() => { 
                panelBody.style.setProperty('opacity', '1', 'important'); 
                panelBody.style.transform = 'translateY(0)'; 
            });
            toggleBtn.textContent = '✕';
            toggleBtn.style.background = '#c5221f';
            _renderSearchResults(searchInput.value.trim(), searchResults);
            if (typeof window._d3UpdateControlPos === 'function') window._d3UpdateControlPos();
        } else {
            if (_isMobileView() && document.activeElement === searchInput) {
                searchInput.blur();
            }
            panelBody.style.opacity = '0'; 
            panelBody.style.transform = 'translateY(12px)';
            setTimeout(() => { panelBody.style.display = 'none'; }, 200);
            toggleBtn.textContent = '🔍';
            toggleBtn.style.background = '#1a73e8';
            if (typeof window._d3UpdateControlPos === 'function') window._d3UpdateControlPos();
        }
        _updateAllPathVisuals();
    });

    searchInput.addEventListener('input', () => _renderSearchResults(searchInput.value.trim(), searchResults));
    searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && _isPanelOpen) toggleBtn.click();
        if (e.key === 'Enter' && _isMobileView()) {
            e.preventDefault();
            searchInput.blur();
        }
    });

    // 手機版滑動搜尋結果或車種清單（超過 8px）自動收起鍵盤
    [searchResults, filterList].forEach(el => {
        let touchStartY = 0;
        el.addEventListener('touchstart', (e) => {
            if (e.touches && e.touches.length > 0) touchStartY = e.touches[0].clientY;
        }, { passive: true });
        el.addEventListener('touchmove', (e) => {
            if (_isMobileView() && document.activeElement === searchInput && e.touches && e.touches.length > 0) {
                if (Math.abs(e.touches[0].clientY - touchStartY) > 8) {
                    searchInput.blur();
                }
            }
        }, { passive: true });
    });

    container.appendChild(panelBody);
    container.appendChild(toggleBtn);
    wrapper.appendChild(container);
    document.body.appendChild(wrapper);

    panelBody.addEventListener('click', (e) => e.stopPropagation());

    if (window.visualViewport) {
        const vv = window.visualViewport;
        let basePageX = 0;
        let basePageY = 0;
        let mobileFullViewportH = Math.round(vv.height * (vv.scale || 1));
        let _wasKbOpen = false;

        const applyMobileKbLayout = (isKbOpen, availPanelH) => {
            if (isKbOpen) {
                container.classList.add('d3-mobile-kb-open');
                panelBody.style.setProperty('max-height', `${availPanelH}px`, 'important');
                panelBody.style.setProperty('height', `${availPanelH}px`, 'important');
                topSectionContainer.style.setProperty('height', `${availPanelH}px`, 'important');
                topSectionContainer.style.setProperty('max-height', `${availPanelH}px`, 'important');
                toggleBtn.style.setProperty('width', '36px', 'important');
                toggleBtn.style.setProperty('height', '36px', 'important');
                toggleBtn.style.setProperty('font-size', '16px', 'important');
                toggleBtn.style.setProperty('margin-top', '4px', 'important');
                _wasKbOpen = true;
            } else if (_wasKbOpen) {
                container.classList.remove('d3-mobile-kb-open');
                panelBody.style.removeProperty('height');
                panelBody.style.maxHeight = 'calc(100vh - 90px)';
                topSectionContainer.style.removeProperty('height');
                topSectionContainer.style.removeProperty('max-height');
                toggleBtn.style.width = '50px';
                toggleBtn.style.height = '50px';
                toggleBtn.style.fontSize = '22px';
                toggleBtn.style.marginTop = '8px';
                _wasKbOpen = false;
            }
        };

        const updateBasePos = () => {
            if (_isMobileView() && document.activeElement === searchInput) return;
            wrapper.style.transform = 'none';
            const rect = wrapper.getBoundingClientRect();
            basePageX = rect.left + window.scrollX;
            basePageY = rect.top + window.scrollY;
        };

        const updatePos = () => {
            const scale = vv.scale || 1;
            const isMobile = _isMobileView();
            const visualH = Math.floor(vv.height * scale);

            let margin = 12;

            if (isMobile) {
                const isSearchFocused = (document.activeElement === searchInput);
                if (!isSearchFocused && visualH > mobileFullViewportH) {
                    mobileFullViewportH = visualH;
                }

                const isKbOpen = _isPanelOpen && (
                    isSearchFocused || (mobileFullViewportH - visualH > 120)
                );

                if (isKbOpen) {
                    margin = 6;
                    const btnSpace = 40;   // 36px 按鈕 + 4px 間距
                    const topSafeGap = 8;  // 預留網址列下方呼吸空間，防止頂部裁切
                    const availPanelH = Math.max(150, Math.min(340, visualH - btnSpace - margin * 2 - topSafeGap));
                    applyMobileKbLayout(true, availPanelH);
                } else {
                    applyMobileKbLayout(false, 340);
                }
            } else {
                // 電腦版保持原樣，完全不介入
                applyMobileKbLayout(false, 340);
            }

            const targetX = vv.pageLeft + vv.width - (margin / scale);
            const targetY = vv.pageTop + vv.height - (margin / scale);

            const dx = targetX - basePageX;
            const dy = targetY - basePageY;

            wrapper.style.transform = `translate(${dx}px, ${dy}px)`;
            container.style.transform = `scale(${1 / scale})`;
        };

        window._d3UpdateControlPos = updatePos;

        updateBasePos();
        updatePos();

        vv.addEventListener('scroll', updatePos);
        vv.addEventListener('resize', () => { updateBasePos(); updatePos(); });
        window.addEventListener('scroll', updatePos);
        window.addEventListener('resize', () => { updateBasePos(); updatePos(); });
        window.addEventListener('orientationchange', () => {
            mobileFullViewportH = 0;
            setTimeout(() => {
                mobileFullViewportH = Math.round(vv.height * (vv.scale || 1));
                updateBasePos();
                updatePos();
            }, 300);
        });
        setTimeout(() => { updateBasePos(); updatePos(); }, 300);
    }
}

// ==========================================
// 🌟 動態抓取資料並寫出時刻表 (排版絕對鎖死版)
// ==========================================
async function _fetchAndShowTimetable(pathId, display_train_no) {
    const container = document.getElementById('d3-timetable-section');
    if (!container) return;
    
    // 🌟 關鍵修復 1：強制外層容器為「垂直排列(column)」，避免水平擠壓
    container.style.display = 'flex';
    container.style.flexDirection = 'column'; 
    container.style.overflow = 'hidden'; 
    container.innerHTML = '<div style="padding:10px; color:#aaa; text-align:center;">載入時刻表資料中...</div>';

    // 🌟 1. 抓取網址參數
    const urlParams = new URLSearchParams(window.location.search);
    const revisedJson = urlParams.get('revisedJson'); 
    const currentDate = urlParams.get('formattedDate') || urlParams.get('date');

    let jsonPath = '';
    if (revisedJson) {
        jsonPath = revisedJson;
    } else if (currentDate) {
        jsonPath = `data/${currentDate}.json`;
    } else {
        const d = new Date();
        const yyyymmdd = `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;
        jsonPath = `data/${yyyymmdd}.json`;
    }

    try {
        // 🌟 2. 讀取 JSON 並快取
        if (!window._rawJsonCache || window._rawJsonPath !== jsonPath) {
            const response = await fetch(jsonPath);
            if (!response.ok) throw new Error(`找不到檔案 ${jsonPath}`);
            window._rawJsonCache = await response.json();
            window._rawJsonPath = jsonPath;
        }

        const rawJsonData = window._rawJsonCache;
        const baseId = pathId.replace(/-End\d*/g, '');

        // 🌟 3. 建立精確時間字典
        let exactTimes = {};
        let trueOriginId = null;
        let trueDestId = null;
        // 🌟 新增：用來記錄「同車次出現兩個同車站」或「代碼 1001」的真正環島站碼
        let loopStationCleanIds = new Set(); 

        if (rawJsonData && rawJsonData.TrainInfos) {
            // 🌟 核心修正 2：優先使用 original_train_no (例如 821(日)(林)) 去 JSON 裡精準尋找！
            const trainInfo = rawJsonData.TrainInfos.find(t => 
                String(t.Train) === original_train_no || 
                String(t.TrainNo) === original_train_no || 
                String(t.Train) === display_train_no || 
                String(t.TrainNo) === display_train_no
            );
            
            if (trainInfo && trainInfo.TimeInfos) {
                const timeInfos = JSON.parse(JSON.stringify(trainInfo.TimeInfos));
                
                // 🌟 1. 先統計該車次內各車站出現的次數（僅同車次有 2 個以上同車站，或代碼為 1001 才算環島）
                const stCounts = {};
                let prevCleanSt = null;
                timeInfos.forEach(ti => {
                    const rawSt = String(ti.Station);
                    const cleanSt = (rawSt === '1001') ? '1000' : rawSt.replace('_LOOP', '');
                    if (rawSt === '1001') loopStationCleanIds.add('1000');
                    if (cleanSt !== prevCleanSt) {
                        stCounts[cleanSt] = (stCounts[cleanSt] || 0) + 1;
                        prevCleanSt = cleanSt;
                    }
                });
                Object.keys(stCounts).forEach(st => {
                    if (stCounts[st] >= 2) loopStationCleanIds.add(st);
                });

                // 🌟 2. 建立精確時間表：只有真正環島車次的「第二次到訪」或「1001」才加上 _LOOP
                const seenSt = new Set();
                prevCleanSt = null;
                timeInfos.forEach((ti) => {
                    const rawSt = String(ti.Station);
                    const cleanSt = (rawSt === '1001') ? '1000' : rawSt.replace('_LOOP', '');

                    if (rawSt === '1001') {
                        ti.Station = '1000_LOOP'; // 相容舊版 1001 資料
                    } else if (loopStationCleanIds.has(cleanSt) && seenSt.has(cleanSt) && cleanSt !== prevCleanSt) {
                        ti.Station = cleanSt + '_LOOP';
                    } else {
                        ti.Station = cleanSt; // 還原一般車次因雙端點畫布產生的 _LOOP
                    }

                    seenSt.add(cleanSt);
                    prevCleanSt = cleanSt;
                    exactTimes[String(ti.Station)] = { arr: ti.ARRTime, dep: ti.DEPTime };
                });

                const validJsonStops = timeInfos.filter(ti => !railyards.includes(String(ti.Station).replace('_LOOP', '')));
                if (validJsonStops.length > 0) {
                    trueOriginId = String(validJsonStops[0].Station);
                    trueDestId = String(validJsonStops[validJsonStops.length - 1].Station);
                }
            }
        }

        const rawData = d3TrainData.rawData;
        let validStationIds = [];
        
        if (typeof LinesStationsForBackground !== 'undefined' && _currentLineKind) {
            const stationsOnPage = LinesStationsForBackground[_currentLineKind];
            validStationIds = Object.values(stationsOnPage).map(s => String(s.ID).replace('_LOOP', ''));
            if (validStationIds.includes('1000')) validStationIds.push('1001');
        }

        // 🌟 3. 檢查繪圖軌跡 rawData 是否在同一段內有重複經過同一站（或代碼 1001）
        const rawStCounts = {};
        let prevRawCleanSt = null;
        rawData.forEach((stationPoint) => {
            const [, rawId, , , stop] = stationPoint;
            if (parseInt(stop, 10) === -1) return;
            const rawIdStr = String(rawId);
            const cleanSt = (rawIdStr === '1001') ? '1000' : rawIdStr.replace('_LOOP', '');
            if (rawIdStr === '1001') loopStationCleanIds.add('1000');
            if (cleanSt !== prevRawCleanSt) {
                rawStCounts[cleanSt] = (rawStCounts[cleanSt] || 0) + 1;
                prevRawCleanSt = cleanSt;
            }
        });
        Object.keys(rawStCounts).forEach(st => {
            if (rawStCounts[st] >= 2) loopStationCleanIds.add(st);
        });

        let allMergedStops = [];
        const seenMergedCleanSt = new Set();

        rawData.forEach((stationPoint) => {
            let [stationName, id, time, loc, stop] = stationPoint;
            const isStop = parseInt(stop, 10) !== -1;
            if (!isStop) return;
            
            // 清理站名，移除高鐵與林鐵專屬的 (高) / (林) 標籤與預設殘留的 (環島)
            stationName = stationName.replace(/[(（][高林][)）]/g, '').replace('(環島)', '');

            const rawIdStr = String(id);
            const cleanId = (rawIdStr === '1001') ? '1000' : rawIdStr.replace('_LOOP', '');

            // 同站到離時間合併
            if (allMergedStops.length > 0 && allMergedStops[allMergedStops.length - 1].cleanId === cleanId) {
                allMergedStops[allMergedStops.length - 1].depTime = time;
                return;
            }

            // 🌟 4. 嚴格判定 (環島) 標籤：
            // 只有「代碼為 1001」或「該車次確實有兩個同個車站（且此為第二次出現）」才加上 (環島)
            const isTrueLoopStation = (rawIdStr === '1001') || (
                loopStationCleanIds.has(cleanId) && (
                    seenMergedCleanSt.has(cleanId) ||
                    (rawStCounts[cleanId] === 1 && pathId !== baseId)
                )
            );

            seenMergedCleanSt.add(cleanId);

            const finalId = isTrueLoopStation ? `${cleanId}_LOOP` : cleanId;
            if (isTrueLoopStation && _currentLineKind !== 'LINE_Alishan') {
                stationName = stationName + '(環島)';
            }

            allMergedStops.push({ stationName, id: finalId, cleanId, arrTime: time, depTime: time, loc });
        });

        // 🌟 1. 標題區塊 (實心背景、禁止縮放)
        // 使用純黑底色或極深藍 (#131b2d)，保證絕對不透明
        const titleHTML = `
            <div style="flex: 0 0 auto; background-color: #131b2d !important; padding-top: 4px;">
                
                <!-- 第一排：車次標題 -->
                <div class="d3-panel-title" style="display:flex; justify-content:space-between; align-items:center; font-weight:bold; color:#fbbc04; margin-bottom:8px; padding-bottom:4px; border-bottom:1px solid #334155;">
                    <span>🕒 <b>${display_train_no}</b> 車次時刻表</span>
                    <button onclick="document.getElementById('d3-timetable-section').style.display='none'; const cb = document.getElementById('d3-timetable-toggle'); if(cb) cb.checked=false; _isTimetableMode=false;" style="background:none; border:none; color:#94a3b8; font-size:22px; padding:0; cursor:pointer; line-height:1;">&times;</button>
                </div>
                
                <!-- 第二排：欄位名稱 (已套用自由微調 px 魔法！) -->
                <div style="display:flex; justify-content:space-between; align-items:center; font-size:13px; color:#8ab4f8; padding:0 8px 6px 8px; border-bottom:1px solid #334155; margin-bottom: 4px;">
                    
                    <!-- 1️⃣ 調整「車站」：改 left 的數字 (正數👉往右移，負數👈往左移) -->
                    <span style="flex: 1.2; text-align: left; display:flex; align-items:center;">
                        <span style="display:inline-block; width: 3000000px;"></span>
                        <span style="position: relative; left: 0px;">車站</span>
                    </span>
                    
                    <!-- 2️⃣ 調整「到站」：改 left 的數字 (正數👉往右移，負數👈往左移) -->
                    <span style="flex: 1; text-align: center; position: relative; left: 0px;">到站</span>
                    
                    <!-- 3️⃣ 調整「離站」：改 left 的數字 (正數👉往右移，負數👈往左移) -->
                    <span style="flex: 1; text-align: center; position: relative; left: 0px;">離站</span>
                    
                    <!-- 4️⃣ 調整「備註」：改 left 的數字 (正數👉往右移，負數👈往左移) -->
                    <span style="flex: 0.8; text-align: center; position: relative; left: 0px;">備註</span>
                    
                </div>
                
            </div>`;
            
        // 🌟 2. 捲動清單區塊 (設定 overflow-y: auto，讓文字在這裡面就被裁切掉，絕對不會捲到標題底下)
        let listHTML = `<div class="d3-custom-scrollbar" id="d3-timetable-list-container" style="flex: 1 1 auto; max-height: 180px; overflow-y: auto; overflow-x: hidden; display:flex; flex-direction:column; padding-right: 4px; background-color: #131b2d !important;">`;
        
        if (mergedStops.length === 0) {
            listHTML += `<div style="color:#888; text-align:center; padding:10px 0; font-size:12px;">此路線範圍內無停靠資料</div>`;
        } else {
            mergedStops.forEach((stop) => {
                let arrDisplay = exactTimes[stop.id] && exactTimes[stop.id].arr ? exactTimes[stop.id].arr.substring(0, 8) : formatTime(stop.arrTime);
                let depDisplay = exactTimes[stop.id] && exactTimes[stop.id].dep ? exactTimes[stop.id].dep.substring(0, 8) : formatTime(stop.depTime);
                let remarkDisplay = "-"; 

                let isTarget = (typeof targetStopId !== 'undefined' && stop.id === targetStopId);
                
                // 🌟 這裡取消了 rgba，全部改成「實心色」
                // 目標車站背景為實心深藍色(#1e3a8a)，一般車站背景為實心深灰色(#1e293b)
                let bgStyle = isTarget ? '#1e3a8a' : '#1e293b'; 
                let hoverStyle = isTarget ? '#1e40af' : '#334155'; // 滑鼠移上去的實心顏色
                let borderStyle = isTarget ? 'border-left: 3px solid #38bdf8;' : 'border-left: 3px solid transparent;';

                listHTML += `
                    <div class="timetable-row" id="d3-stop-row-${stop.id}" data-time="${stop.arrTime}" data-loc="${stop.loc}" 
                         style="display:flex; justify-content:space-between; align-items:center; font-size:13px; padding:6px 8px; border-radius:4px; cursor:pointer; transition: background 0.2s; margin-bottom:2px; background-color:${bgStyle}; ${borderStyle}"
                         onmouseenter="this.style.backgroundColor='${hoverStyle}'" 
                         onmouseleave="this.style.backgroundColor='${bgStyle}'">
                        <span style="flex: 1.2; font-weight:bold; color:#fff; pointer-events:none;">🚉 ${stop.stationName}</span> 
                        <span style="flex: 1; text-align: center; color:#fbbc04; font-size:12px; pointer-events:none;">${arrDisplay}</span>
                        <span style="flex: 1; text-align: center; color:#fbbc04; font-size:12px; pointer-events:none;">${depDisplay}</span>
                        <span style="flex: 0.8; text-align: center; color:#aaa; font-size:11px; pointer-events:none;">${remarkDisplay}</span>
                    </div>`;
            });
        }
        listHTML += `</div>`;
        container.innerHTML = titleHTML + listHTML;

        // 🌟 7. 綁定點擊事件 
        setTimeout(() => {
            const rows = container.querySelectorAll('.timetable-row');
            console.log(`[時刻表UI] 成功找到並綁定了 ${rows.length} 個車站點擊事件`);

            rows.forEach(row => {
                row.addEventListener('click', function() {
                    console.log("🟢 1. 成功點擊！");

                    const timeValue = parseFloat(this.getAttribute('data-time'));
                    const loc = parseFloat(this.getAttribute('data-loc'));

                    if (isNaN(timeValue) || isNaN(loc)) {
                        console.error("❌ 座標解析失敗", this.getAttribute('data-time'), this.getAttribute('data-loc'));
                        return;
                    }

                    const timeDate = new Date(timeValue);

                    try {
                        if (typeof xScale === 'undefined' || typeof yScale === 'undefined') {
                            console.error("❌ 找不到 xScale 或 yScale！");
                            return;
                        }
                        if (typeof svg === 'undefined' || typeof zoom === 'undefined') {
                            console.error("❌ 找不到 svg 或 zoom 變數！");
                            return;
                        }

                        const targetX = xScale(timeDate); 
                        const targetY = yScale(loc);
                        console.log(`🟢 2. 目標畫面座標: X=${targetX.toFixed(2)}, Y=${targetY.toFixed(2)}`);

                        const currentTransform = d3.zoomTransform(svg.node()); 
                        const scale = Math.max(currentTransform.k, 1.5); 

                        const screenWidth = window.innerWidth;
                        const screenHeight = window.innerHeight;
                        
                        const translateX = screenWidth / 2 - targetX * scale;
                        const translateY = screenHeight / 2 - targetY * scale;

                        svg.transition()
                            .duration(750) 
                            .call(
                                zoom.transform, 
                                d3.zoomIdentity.translate(translateX, translateY).scale(scale)
                            );
                            
                        console.log("🟢 3. 平移動畫觸發成功！");
                    } catch (error) {
                        console.error("❌ 平移過程報錯：", error);
                    }
                });
            });
        }, 100);

    } catch (error) {
        container.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; padding-bottom:8px; border-bottom:1px solid rgba(255,255,255,0.1);">
            <span style="color:#ff6b6b; font-weight:bold; font-size:14px;">❌ 讀取失敗</span>
            <button onclick="document.getElementById('d3-timetable-section').style.display='none'; document.getElementById('d3-timetable-toggle').checked=false; _isTimetableMode=false;" style="background:none; border:none; color:#94a3b8; font-size:22px; padding:0; cursor:pointer; line-height:1;">&times;</button>
        </div>
        <div style="color:#aaa; font-size:12px; padding-top:8px;">${error.message}</div>`;
        console.error("時刻表抓取錯誤：", error);
    }
}

// 🌟 時間格式轉換工具 (SVG_X_Axis 每分鐘為 2 單位)
function formatTime(rawTime) {
    if (isNaN(rawTime)) return '--:--:--';
    const totalMinutes = rawTime / 2; // 將半分鐘單位轉為真實分鐘數
    let hrs = Math.floor(totalMinutes / 60);
    let mins = Math.floor(totalMinutes % 60);
    let secs = Math.round((totalMinutes % 1) * 60);
    if (secs >= 60) { secs -= 60; mins += 1; }
    if (mins >= 60) { mins -= 60; hrs += 1; }
    if (hrs >= 24) hrs %= 24;
    return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

// 🌟 點擊時刻表車站，跳轉至地圖對應位置
document.addEventListener('click', function(e) {
    const row = e.target.closest('.timetable-row');
    if (!row) return; 

    const rawTime = parseFloat(row.getAttribute('data-time'));
    const rawLoc = parseFloat(row.getAttribute('data-loc'));
    if (isNaN(rawTime) || isNaN(rawLoc)) return;

    // 關閉時刻表
    const container = document.getElementById('d3-timetable-section');
    if (container) container.style.display = 'none'; 
    
    // 取消勾選狀態
    const toggleCb = document.getElementById('d3-timetable-toggle');
    if (toggleCb) toggleCb.checked = false;
    _isTimetableMode = false;

    // 計算座標
    let offsetX = 0; let offsetY = 0;
    if (typeof _d3Svg !== 'undefined' && _d3Svg && _d3Svg.node()) {
        const rect = _d3Svg.node().getBoundingClientRect();
        offsetX = rect.left + window.scrollX;
        offsetY = rect.top + window.scrollY;
    }

    const startHour = (typeof DiagramHours !== 'undefined' && DiagramHours.length > 0) ? DiagramHours[0] : 4;
    const targetX = offsetX + rawTime * 10 - 1200 * startHour + 50;
    const targetY = offsetY + rawLoc + 50;
    
    const scrollToX = targetX - (window.innerWidth / 2);
    const scrollToY = targetY - (window.innerHeight / 2);

    // 平滑跳轉
    setTimeout(() => {
        window.scrollTo({ left: scrollToX, top: scrollToY, behavior: 'smooth' });
    }, 50);
});

const _carKindLabel = {
    taroko: '太魯閣', puyuma: '普悠瑪', tze_chiang: '自強號', tze_chiang_diesel: '自強（柴）',
    emu1200: '自強 EMU1200', emu300: '自強 EMU300', emu3000: '自強 EMU3000', kuaimu: '快哩慕',
    zhongxing: '中興號', direct: '直快', chu_kuang: '莒光號', chushan1: '曙山（早）',
    chushan2: '曙山（晚）', local: '區間車', local_express: '區間快', fu_hsing: '復興號',
    ordinary: '普快', skip_stop: '跳停', alishan: '阿里山', alishan_local: '阿里山區間',
    all_stop: '普通車', theme: '主題列車', special: '特殊', others: '客迴',
};

// ── 公開 API ──

function draw_diagram_background(line_kind, date) {
    _currentLineKind = line_kind;

    // 🌟 如果 LinesStationsForBackground 找不到該路線，自動從 LinesStations 同步過去
    if (typeof LinesStationsForBackground !== 'undefined' && !LinesStationsForBackground[line_kind] && typeof LinesStations !== 'undefined' && LinesStations[line_kind]) {
        LinesStationsForBackground[line_kind] = LinesStations[line_kind];
    }

    Object.entries(OperationLines).forEach(([key, value]) => {
        if (key !== line_kind) return;

        const totalWidth = 1200 * (DiagramHours.length - 1) + 100;
        const totalHeight = value['MAX_X_AXIS'];
        const text_spacing_factor = 500;
        const draw_date = new Date().toLocaleString(); 
        const now_time_x_axis = get_now_time_x_axis(0);
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const svg = d3.select('body')
            .append('svg')
            .attr('class', 'd3-diagram-svg')
            .attr('width', totalWidth)
            .attr('height', totalHeight + 125);

        _d3Svg = svg;

        const g = svg.append('g').attr('class', 'diagram-root');
        _d3G = g;

        // 點擊背景，一鍵清除所有多選高亮
        svg.on('click', () => { _clearHighlight(); });

        let initDx = 0;
        let initDy = 0;
        if (typeof scrollToCurrentTime !== 'undefined' && scrollToCurrentTime) {
            initDx = now_time_x_axis - vw / 2;
        }
        if (typeof stationAxisY !== 'undefined' && stationAxisY !== null) {
            initDy = (parseInt(stationAxisY) + 50) - vh / 2;
        }
        
        if (initDx > 0 || initDy > 0) {
            window.scrollTo(Math.max(0, initDx), Math.max(0, initDy));
        }

        const title = `${value['NAME']} ，日期：${date}，運行圖繪製完成時間：${draw_date}`;
        add_text(g, title, 5, 0, null);

        for (let i = 0; i < DiagramHours.length; i++) {
            let x = 50 + i * 1200;
            let y = 0;
            add_line(g, x, 50, x, totalHeight + 50, 'hour_line');

            while (true) {
                const hour = DiagramHours[i];
                const hour_text = hour.toString().padStart(2, '0');
                let after_midnight, css;
                if (hour === 24) {
                    after_midnight = '隔日'; css = 'hour_midnight';
                } else {
                    after_midnight = ''; css = 'hour';
                }
                if (y <= totalHeight) add_text(g, `${hour_text}00 ${after_midnight}`, x, y + 30, css);
                else break;
                y += text_spacing_factor;
            }

            if (i !== DiagramHours.length - 1) {
                for (let j = 0; j < 5; j++) {
                    let x = 50 + i * 1200 + (j + 1) * 200;
                    const lineClass = (j !== 2) ? 'min10_line' : 'min30_line';
                    const textClass = (j !== 2) ? 'min10' : 'min30';
                    add_line(g, x, 50, x, totalHeight + 50, lineClass);

                    y = 0;
                    while (true) {
                        if (y <= totalHeight) add_text(g, `${j + 1}0`, x, y + 30, textClass);
                        else break;
                        y += text_spacing_factor;
                    }
                }
            }
        }

        // 🌟 自動從 LinesStationsForBackground / LinesStations / SVG_Y_Axis 三處尋找車站設定
        const stations = (typeof LinesStationsForBackground !== 'undefined' && LinesStationsForBackground[key])
            || (typeof LinesStations !== 'undefined' && LinesStations[key])
            || (typeof SVG_Y_Axis !== 'undefined' && SVG_Y_Axis[key]);

        if (!stations) {
            console.error(`❌ 找不到 "${key}" 的車站 Y 軸設定！請檢查 SVG_Y_Axis.json 是否已新增 "${key}"，目前已載入的路線有：`, Object.keys(LinesStationsForBackground || {}));
        } else {
            if (typeof LinesStationsForBackground !== 'undefined') LinesStationsForBackground[key] = stations;
            if (typeof LinesStations !== 'undefined') LinesStations[key] = stations;

            Object.entries(stations).forEach(([, stn]) => {
                const sy = stn['SVGYAXIS'] + 50;
                const isServed = stn['ID'] !== 'NA';
                add_line(g, 50, sy, totalWidth - 50, sy, isServed ? 'station_line' : 'station_noserv_line');
                for (let i = 0; i < 31; i++) {
                    add_text(g, stn['DSC'], 5 + i * 1200, sy - 20, isServed ? 'station' : 'station_noserv');
                }
            });
        }

        diagram_objects[key] = g;
        add_line(g, now_time_x_axis, 50, now_time_x_axis, totalHeight + 50, 'now_time_line');
    });
}

// ==========================================
// 🌟 統籌畫圖與圖層排序 (全自動基準總表過濾版 + 線條繪製完成才顯示按鈕)
// ==========================================
function draw_train_path(all_trains_data, realtime_trains) {
    // 若先前已建立過按鈕，重新繪製期間先隱藏並停用點擊
    const existingWrapper = document.getElementById('d3-ui-wrapper');
    const existingBtn = document.getElementById('d3-toggle-btn');
    if (existingWrapper) existingWrapper.style.visibility = 'hidden';
    if (existingBtn) {
        existingBtn.style.pointerEvents = 'none';
        existingBtn.style.opacity = '0';
    }

    const urlParams = new URLSearchParams(window.location.search);
    const revisedJson = urlParams.get('revisedJson');
    const dateParam = urlParams.get('date') || urlParams.get('formattedDate');

    // 🌟 核心修正：如果是看「總表 (data all)」，將日期設為 null，藉此關閉每日彩繪列車規則
    let currentRenderDate = null;
    if (!revisedJson) { 
        currentRenderDate = dateParam;
        if (!currentRenderDate) {
            const d = new Date();
            currentRenderDate = `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;
        }
    }
    window._currentRenderDate = currentRenderDate;

    const initDrawingWithEpochs = (OP_STOPS_EPOCHS) => {
        let opStopsUrl = null;
        let masterDiagramUrl = null; // 🌟 存放總表路徑

        // 1. 判斷時空路徑
        if (revisedJson) {
            const match = revisedJson.match(/(\d{7})/);
            if (match) {
                opStopsUrl = `OpStops/OpStops_${match[1]}.json`;
                masterDiagramUrl = `data all/final_train_diagram_${match[1]}.json`;
            }
        } else {
            let qDate = dateParam ? parseInt(dateParam) : parseInt(`${new Date().getFullYear()}${String(new Date().getMonth()+1).padStart(2,'0')}${String(new Date().getDate()).padStart(2,'0')}`);
            let activeFileId = null;
            if (OP_STOPS_EPOCHS && OP_STOPS_EPOCHS.length > 0) {
                for (let i = OP_STOPS_EPOCHS.length - 1; i >= 0; i--) {
                    if (qDate >= OP_STOPS_EPOCHS[i].date) {
                        activeFileId = OP_STOPS_EPOCHS[i].fileId;
                        break;
                    }
                }
            }
            if (activeFileId) {
                opStopsUrl = `OpStops/OpStops_${activeFileId}.json`;
                masterDiagramUrl = `data all/final_train_diagram_${activeFileId}.json`;
            }
        }

        window._opStopsData = window._opStopsData || {};

        const executeDrawing = () => {
            try {
                _drawnStarPositions = []; // 清空重疊座標記錄
                const is_master_mode = !!revisedJson; 
                const shift_amount = 2880; 
                const start_time = DiagramHours[0] * 120; 

                let drawCount = 0;

                for (const train_data of all_trains_data) {
                    for (const [lk, train_no, train_kind, , line_dir, value] of train_data) {
                        if (value.length <= 2) continue;

                        // 🌟 新增：週五 452 次專屬隱藏機制 (南段 LINE_WS 與 南迴線 LINE_S)
                        const base_no = train_no.replace(/-End\d*/g, '');
                        if (base_no === '452' && (lk === 'LINE_WS' || lk === 'LINE_S')) {
                            if (window._currentRenderDate) {
                                const y = parseInt(window._currentRenderDate.substring(0, 4));
                                const m = parseInt(window._currentRenderDate.substring(4, 6)) - 1;
                                const d = parseInt(window._currentRenderDate.substring(6, 8));
                                const dateObj = new Date(y, m, d);
                                
                                if (dateObj.getDay() === 5) {
                                    continue;
                                }
                            }
                        }

                        let realtime_data = realtime_trains != null ? realtime_trains.get(train_no) : undefined;
                        let sections = [];
                        let current_section = [];
                        let order_next = value[0][5];

                        for (let i = 0; i < value.length; i++) {
                            let pt = [...value[i]];
                            let orig_time = value[i][2];
                            let order = pt[5];

                            let is_disconnect = false;
                            if (order !== order_next) is_disconnect = true;

                            if (orig_time !== null && !isNaN(orig_time)) {
                                if (current_section.length > 0) {
                                    let orig_prev_time = value[i - 1][2];

                                    if (orig_time < orig_prev_time - 1440) {
                                        is_disconnect = true;
                                    } else if (!is_disconnect) {
                                        let prev_cycles = Math.floor((orig_prev_time - start_time) / shift_amount);
                                        let curr_cycles = Math.floor((orig_time - start_time) / shift_amount);

                                        if (curr_cycles > prev_cycles) {
                                            // 🌟 總表模式一律接回左側；單日模式僅在未跨午夜 (curr_cycles === 0，如 6691) 時接回左側 04:00
                                            const should_wrap = is_master_mode || curr_cycles === 0;
                                            const boundary_time = start_time + curr_cycles * shift_amount;

                                            if (orig_time === boundary_time && parseInt(pt[4], 10) !== -1) {
                                                let pt_old = [...pt];
                                                pt_old[2] = boundary_time - prev_cycles * shift_amount;
                                                current_section.push(pt_old);
                                                sections.push(current_section);

                                                if (should_wrap) {
                                                    pt[2] = boundary_time - curr_cycles * shift_amount;
                                                    current_section = [pt];
                                                    order_next = order + 1;
                                                    continue;
                                                } else {
                                                    current_section = [];
                                                    break;
                                                }
                                            } else {
                                                // 找出跨過 04:00 前後最近的實際繪圖點，精準計算與 04:00 縱線的 Y 交點
                                                let prev_draw_idx = i - 1;
                                                while (prev_draw_idx > 0 && parseInt(value[prev_draw_idx][4], 10) === -1) {
                                                    if (value[prev_draw_idx][5] !== value[prev_draw_idx - 1][5] + 1) break;
                                                    prev_draw_idx--;
                                                }
                                                let next_draw_idx = i;
                                                while (next_draw_idx < value.length - 1 && parseInt(value[next_draw_idx][4], 10) === -1) {
                                                    if (value[next_draw_idx + 1][5] !== value[next_draw_idx][5] + 1) break;
                                                    next_draw_idx++;
                                                }

                                                const t1 = value[prev_draw_idx][2];
                                                const y1 = value[prev_draw_idx][3];
                                                const t2 = value[next_draw_idx][2];
                                                const y2 = value[next_draw_idx][3];

                                                let mid_loc = pt[3];
                                                if (!isNaN(t1) && !isNaN(t2) && !isNaN(y1) && !isNaN(y2) && t2 !== t1) {
                                                    const ratio = (boundary_time - t1) / (t2 - t1);
                                                    mid_loc = Math.round((y1 + (y2 - y1) * ratio + Number.EPSILON) * 100) / 100;
                                                }

                                                // 右側 04:00 邊界收尾點
                                                let pt_old = [pt[0], '__BOUNDARY_R__', boundary_time - prev_cycles * shift_amount, mid_loc, -1, order];
                                                current_section.push(pt_old);
                                                sections.push(current_section);

                                                if (should_wrap) {
                                                    // 左側 04:00 邊界銜接點（站名取下一停靠站供搜尋清單顯示 -XX端）
                                                    const next_label_name = value[next_draw_idx][0] || pt[0];
                                                    let prev_new = [next_label_name, '__BOUNDARY_L__', boundary_time - curr_cycles * shift_amount, mid_loc, -1, order];
                                                    pt[2] -= curr_cycles * shift_amount;
                                                    current_section = [prev_new, pt];
                                                    order_next = order + 1;
                                                    continue;
                                                } else {
                                                    current_section = [];
                                                    break;
                                                }
                                            }
                                        }
                                        pt[2] -= curr_cycles * shift_amount;
                                    }
                                }
                                if (current_section.length === 0 || is_disconnect) {
                                    let curr_cycles = Math.floor((orig_time - start_time) / shift_amount);
                                    pt[2] -= curr_cycles * shift_amount;
                                }
                            }

                            if (is_disconnect) {
                                if (current_section.length > 1) sections.push(current_section);
                                current_section = [pt];
                                order_next = order + 1;
                                continue;
                            }

                            current_section.push(pt);
                            order_next = order + 1;
                        }

                        if (current_section.length > 1) sections.push(current_section);

                        for (let j = 0; j < sections.length; j++) {
                            let suffix = j === 0 ? '' : (j === 1 ? '-End' : `-End${j}`);
                            set_path(lk, train_no + suffix, train_kind, sections[j]);
                            drawCount++;
                            
                            if (typeof realtime_data !== 'undefined') {
                                mark_realtime_train_position(lk, sections[j], line_dir, train_kind, realtime_data);
                            }
                        }
                    }
                }

                console.log(`✅ 畫線完成，共繪製了 ${drawCount} 段線條。`);

                if (_d3G) {
                    _d3G.selectAll('.op-stop-marker').raise();  
                    _d3G.selectAll('[class$="_mark"]').raise(); 
                }
            } catch (e) {
                console.error("🔥 畫線模組發生嚴重錯誤:", e);
            } finally {
                // 🌟 等瀏覽器將所有車次線實際渲染上畫面後，再顯示可點擊的按鈕
                requestAnimationFrame(() => {
                    requestAnimationFrame(() => {
                        _init_ui_panels();

                        const wrapperEl = document.getElementById('d3-ui-wrapper');
                        const btnEl = document.getElementById('d3-toggle-btn');
                        if (wrapperEl) wrapperEl.style.visibility = 'visible';
                        if (btnEl) {
                            btnEl.style.pointerEvents = 'all';
                            btnEl.style.opacity = '0';
                            btnEl.style.transition = 'opacity 0.25s ease, background 0.2s';
                            requestAnimationFrame(() => {
                                btnEl.style.opacity = '1';
                            });
                        }

                        if (typeof window._renderFilterList === 'function') {
                            window._renderFilterList();
                        }
                        if (typeof window._d3UpdateControlPos === 'function') {
                            window._d3UpdateControlPos();
                        }
                    });
                });
            }
        };

        // 🌟 封裝安全的 Fetch，避免網址空白 (data all) 導致崩潰
        const fetchSafe = (url) => {
            if (!url) return Promise.resolve(null);
            return d3.json(encodeURI(url)).catch(err => {
                console.warn(`資源載入失敗 (可忽略): ${url}`, err);
                return null;
            });
        };

        const friendJsonUrl = (!revisedJson && currentRenderDate)
            ? getFriendJsonUrl(currentRenderDate)
            : null;

        // 🌟 三管齊下：同時抓取星星名單、基準總表、朋友當日原始停靠表
        Promise.all([
            (opStopsUrl && window._currentOpStopsUrl !== opStopsUrl) ? fetchSafe(opStopsUrl) : Promise.resolve(window._opStopsData),
            fetchSafe(masterDiagramUrl),
            (friendJsonUrl && window._currentFriendJsonUrl !== friendJsonUrl) ? fetchSafe(friendJsonUrl) : Promise.resolve(window._friendRawData || null)
        ]).then(([opStopsData, masterData, friendData]) => {
            
            if (opStopsUrl && window._currentOpStopsUrl !== opStopsUrl && opStopsData) {
                window._opStopsData = opStopsData; 
                window._currentOpStopsUrl = opStopsUrl;
            }

            // 建立朋友既有停靠站對照表
            if (friendJsonUrl) {
                if (window._currentFriendJsonUrl !== friendJsonUrl) {
                    window._friendRawData = friendData;
                    window._currentFriendJsonUrl = friendJsonUrl;
                    window._friendStopsMap = _buildFriendStopsMap(friendData);
                    if (friendData) {
                        console.log(`✅ 朋友原始停靠表 (${friendJsonUrl}) 載入成功，共 ${window._friendStopsMap.size} 筆車次`);
                    }
                }
            } else {
                window._friendStopsMap = new Map();
            }

            // 建立目前車次的起終點表（排除起終點誤畫星星）
            const railyardIds = new Set(['1998', '1045', '1145', '5998', '5999']);
            window._trainTerminalsMap = new Map();
            if (window._rawTrainData && Array.isArray(window._rawTrainData.TrainInfos)) {
                for (const t of window._rawTrainData.TrainInfos) {
                    const tid = String(t.Train ?? t.TrainNo ?? '').trim();
                    const infos = t.TimeInfos || t.Timetables;
                    if (!tid || !Array.isArray(infos)) continue;
                    const valid = infos.filter(ti => !railyardIds.has(_normalizeStopId(ti.Station)));
                    if (valid.length > 0) {
                        window._trainTerminalsMap.set(tid, {
                            origin: _normalizeStopId(valid[0].Station),
                            dest: _normalizeStopId(valid[valid.length - 1].Station)
                        });
                    }
                }
            }

            // 解析總表，建立白名單
            window._masterTrainIds = new Set();
            if (masterData) {
                let trainList = Array.isArray(masterData) ? masterData : (masterData.TrainInfos || masterData.Trains || []);
                trainList.forEach(t => {
                    if (t.Train) window._masterTrainIds.add(String(t.Train));
                    if (t.TrainNo) window._masterTrainIds.add(String(t.TrainNo));
                });
                console.log(`✅ 基準總表 (${masterDiagramUrl}) 載入成功，共 ${window._masterTrainIds.size} 筆標準車次`);
            } else {
                console.log(`⚠️ 無法載入基準總表 (${masterDiagramUrl})，退回純強制規則過濾模式`);
            }

            executeDrawing(); 
        }).catch(err => {
            console.error("🔥 Promise.all 致命錯誤:", err);
            executeDrawing(); // 就算壞掉也強制畫線，不讓畫面全空
        });
    };

    if (window._cachedRevisedEpochs) {
        initDrawingWithEpochs(window._cachedRevisedEpochs); 
    } else {
        d3.json(encodeURI("data all/Revised_Epochs.json")).then(epochs => {
            window._cachedRevisedEpochs = epochs; 
            initDrawingWithEpochs(epochs);
        }).catch(err => {
            console.log("⚠️ 找不到 data all/Revised_Epochs.json 菜單，正常畫線。");
            initDrawingWithEpochs([]); 
        });
    }
}

// ==========================================
// 🌟 畫線與疊加運轉停車星星模組 (修復 rawData 資料遺失問題)
// ==========================================
function set_path(lk, train_no, train_kind, value) {
    if (!value || value.length === 0) return;

    if (isNaN(value[0][2]) || isNaN(value[0][3])) return;

    const first_time = value[0][2];
    const first_loc = value[0][3];
    const firstX = Math.round((first_time * 10 - 1200 * DiagramHours[0] + 50 + Number.EPSILON) * 100) / 100;
    const firstY = Math.round((first_loc + 50 + Number.EPSILON) * 100) / 100;

    let pathData = 'M';
    const coordinates = [];
    
    // 從全域變數讀取該車次的運轉停車名單
    const baseTrainNo = train_no.replace(/-End$/, ''); 
    const myOpStops = window._opStopsData ? (window._opStopsData[baseTrainNo] || []) : [];
    let opStopsToDraw = []; 

    const style = CarKind[train_kind] || 'others';

    for (let i = 0; i < value.length; i++) {
        const [, id, time, loc, stop] = value[i];
        if (isNaN(time) || isNaN(loc)) continue;

        let x = time * 10 - 1200 * DiagramHours[0] + 50;
        let y = loc + 50;
        x = Math.round((x + Number.EPSILON) * 100) / 100;
        y = Math.round((y + Number.EPSILON) * 100) / 100;
        
        // 破解偶數車次 stop 為字串 "-1" 的陷阱
        const isStop = parseInt(stop, 10) !== -1;
        const isBoundary = (i === 0 || i === value.length - 1);

        if (isStop || isBoundary) {
            pathData += `${x},${y} `;
            coordinates.push([x, y]);
        }
    }
    
    // 尋找水平線段中點畫星星
    for (let i = 0; i < value.length - 1; i++) {
        const [, id1, time1, loc1] = value[i];
        const [, id2, time2, loc2] = value[i+1];

        if (id1 === id2 && time1 !== time2) {
            if (_isOpStopStation(train_no, id1, true)) {
                let arr_x = time1 * 10 - 1200 * DiagramHours[0] + 50;
                let dep_x = time2 * 10 - 1200 * DiagramHours[0] + 50;
                
                let mid_x = (arr_x + dep_x) / 2;
                let mid_y = loc1 + 50;
                
                let overlapCount = 0;
                for (const pos of _drawnStarPositions) {
                    if (Math.abs(pos.x - mid_x) < 1 && Math.abs(pos.y - mid_y) < 1) {
                        overlapCount++;
                    }
                }

                if (overlapCount === 1) { mid_x -= 3; } 
                else if (overlapCount === 2) { mid_x += 3; } 
                else if (overlapCount > 2) { mid_x += (overlapCount * 2); }

                _drawnStarPositions.push({ x: mid_x, y: mid_y });
                opStopsToDraw.push([mid_x, mid_y]);
            }
        }
    }

    if (coordinates.length < 2) return;

    const pathId = lk + train_no;
    
    // 🌟🌟🌟 核心修復：加入了 rawData: value，讓時刻表引擎抓得到資料！
    _trainDataMap.set(pathId, { train_no, train_kind, style, firstX, firstY, rawData: value });

    const text_position = calculate_text_position(coordinates, style);
    add_path(diagram_objects[lk], lk, train_no, pathData, text_position, style);
    
    const starGenerator = d3.symbol().type(d3.symbolStar).size(50)();

    for (const [cx, cy] of opStopsToDraw) {
        diagram_objects[lk].append('path')
            .attr('d', starGenerator)
            .attr('transform', `translate(${cx}, ${cy})`)
            .attr('class', `${style} op-stop-marker`) 
            .style('fill', '#ffffff')
            .style('stroke-width', '1.5')
            .style('pointer-events', 'none'); 
    }
}

function calculate_text_position(coordinates, color) {
    const pairs = [];
    const distances = [];

    for (const pt of coordinates) {
        if (pairs.length === 2) {
            distances.push(calculate_distance(pairs[0], pairs[1]));
            pairs[0] = pairs[1];
            pairs[1] = pt;
        } else {
            pairs.push(pt);
        }
    }
    if (pairs.length === 2) distances.push(calculate_distance(pairs[0], pairs[1]));

    let text_position = [];
    let acc = 0;

    if (color === 'local') {
        const all = [];
        for (const d of distances) {
            if (d > 60) all.push(acc + d / 4);
            acc += d;
        }
        text_position = all.filter((_, i) => i % 2 === 0);
    } else {
        for (const d of distances) {
            if (d > 60 && d < 100) {
                text_position.push(0);
            } else if (d >= 100 && d <= 500) {
                text_position.push(acc + d / 2);
            } else if (d > 500) {
                text_position.push(acc + d / 3);
                text_position.push(acc + 2 * d / 3);
            }
            acc += d;
        }
    }
    return text_position;
}

function mark_realtime_train_position(lk, value, line_dir, train_kind, realtime_data) {
    const diagram_need_stop = find_diagram_need_to_stop(lk);
    const style = (CarKind[train_kind] || 'special') + '_mark';
    let now_time_x_axis = null;
    const coords = [];

    if (realtime_data.StationID > 0)
        now_time_x_axis = get_now_time_x_axis(realtime_data.DelayTime);

    for (const [, id, time, loc, stop] of value) {
        let x = time * 10 - 1200 * DiagramHours[0] + 50;
        let y = loc + 50;
        x = Math.round((x + Number.EPSILON) * 100) / 100;
        y = Math.round((y + Number.EPSILON) * 100) / 100;
        if (stop !== -1 || diagram_need_stop.includes(id)) coords.push([x, y]);
    }

    for (let i = 1; i < coords.length; i++) {
        if (coords[i][0] >= now_time_x_axis && coords[0][0] <= now_time_x_axis) {
            const axis_x = [coords[i - 1][0], now_time_x_axis, coords[i][0]];
            const axis_y = [coords[i - 1][1], NaN, coords[i][1]];
            if (axis_x[0] <= axis_x[1] && axis_x[1] <= axis_x[2]) {
                const interp = interpolateArray(axis_x, axis_y);
                diagram_objects[lk].append('circle') 
                    .attr('cx', axis_x[1]).attr('cy', interp[1]).attr('r', 5)
                    .attr('class', style);
            }
            break;
        }
    }
}

// ── D3 繪圖輔助函式 ──

function add_line(g, x1, y1, x2, y2, style) {
    const el = g.append('line')
        .attr('x1', x1).attr('y1', y1)
        .attr('x2', x2).attr('y2', y2);
    if (style) el.attr('class', style);
}

function add_text(g, text_string, x, y, style) {
    const el = g.append('text')
        .attr('x', x).attr('y', y)
        .attr('dominant-baseline', 'hanging')
        .text(text_string);
    if (style) el.attr('class', style);
}

function add_path(g, lk, train_id, path_string, text_position, style) {
    const pathId = lk + train_id;

    const pathEl = g.append('path')
        .attr('d', path_string)
        .attr('class', style)
        .attr('id', pathId)
        .style('pointer-events', 'none');

    _allPathEls.set(pathId, pathEl);

    const hitEl = g.append('path')
        .attr('d', path_string)
        .style('fill', 'none')
        .style('stroke', 'transparent')
        .style('stroke-width', '16')
        .style('pointer-events', 'stroke')
        .style('cursor', 'crosshair');

    const basePathId = pathId.replace(/-End\d*/g, '');
    const display_train_id = cleanTrainNoForDisplay(train_id);

    hitEl
        .on('mouseenter', () => {
            if (!_selectedPathIds.has(basePathId)) pathEl.style('stroke-width', '6');
        })
        .on('mouseleave', () => {
            if (!_selectedPathIds.has(basePathId)) {
                _updateAllPathVisuals();
            }
        });

    hitEl.on('click', function (event) {
        event.stopPropagation();
        
        // 1. 執行單選/多選高亮切換
        _toggleHighlight(basePathId);
        
        let clickY = null;
        try {
            if (d3.pointer) {
                clickY = d3.pointer(event, _d3G.node())[1];
            } else {
                clickY = d3.mouse(_d3G.node())[1]; 
            }
        } catch(e) { console.warn("無法取得 D3 點擊座標", e); }

        // 🌟 2. 判斷要用哪種方式顯示時刻表
        if (_isPanelOpen) {
            // 【放大鏡主選單開啟時】：關閉上方快速預覽
            const qtc = document.getElementById('d3-quick-timetable-section');
            if (qtc) qtc.style.display = 'none';

            if (_selectedPathIds.has(basePathId) && _isTimetableMode) {
                if (typeof _showTimetable === 'function') {
                    _showTimetable(pathId, display_train_id, clickY, 'd3-timetable-section');
                }
            }
        } else {
            // 【放大鏡主選單關閉時】：直接顯示可拖曳的快速時刻表
            if (_selectedPathIds.has(basePathId)) {
                const qtc = _ensureQuickTimetableContainer(); 
                
                qtc.style.display = 'flex';
                
                // 🌟 強制更新絕對座標，確保 UI 出現在你拖曳/預設好的螢幕實體位置上！
                if (window._updateQuickUIPos) window._updateQuickUIPos();
                
                if (typeof _showTimetable === 'function') {
                    _showTimetable(pathId, display_train_id, clickY, 'd3-quick-timetable-section');
                }
            } else {
                const qtc = document.getElementById('d3-quick-timetable-section');
                if (qtc) qtc.style.display = 'none';
            }
        }
    });

    const hrefTarget = '#' + pathId;

    for (const offset of text_position) {
        const textEl = g.append('text').attr('class', style).classed('d3-train-label', true);
        textEl.append('textPath')
            .attr('href', hrefTarget)
            .attr('startOffset', offset)
            .append('tspan').attr('dy', -3)
            .text(display_train_id);
    }
}

function calculate_distance(a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    return Math.sqrt(dx * dx + dy * dy);
}

function interpolateArray(A, B) {
    const result = [];
    for (let i = 0; i < A.length; i++) {
        if (!isNaN(B[i])) {
            result[i] = B[i];
        } else {
            let pi = i - 1, ni = i + 1;
            while (pi >= 0 && isNaN(B[pi])) pi--;
            while (ni < A.length && isNaN(B[ni])) ni++;
            const pv = B[pi], nv = B[ni];
            const pd = A[i] - A[pi], nd = A[ni] - A[i];
            result[i] = Math.round(((pv * nd + nv * pd) / (pd + nd) + Number.EPSILON) * 100) / 100;
        }
    }
    return result;
}

// 取得當前時間的 X 軸位置
function get_now_time_x_axis(minus_time) {
    const t = new Date();
    t.setMinutes(t.getMinutes() - minus_time);
    
    const seconds = t.getSeconds();
    const roundedSeconds = Math.round(seconds / 30) * 30;
    t.setSeconds(roundedSeconds);
    
    const hh = t.getHours().toString().padStart(2, '0');
    const mm = t.getMinutes().toString().padStart(2, '0');
    const ssStr = t.getSeconds().toString().padStart(2, '0');
    
    return SVG_X_Axis[`${hh}:${mm}:${ssStr}`].ax1 * 10 - 1200 * DiagramHours[0] + 50;
}

function find_diagram_need_to_stop(lk) {
    return Object.values(LinesStationsForBackground[lk])
        .filter(item => item['TERMINAL'] === 'Y')
        .map(item => item['ID']);
}

// ── 內部渲染函式 ──
function find_uncontinuous_index(value) {
    let order_next = value[0][5];
    let index = 0;
    for (const [, , , , , order] of value) {
        if (order === order_next) { order_next += 1; index += 1; }
        else break;
    }
    return index;
} 
