/**
 * こどもふるさと便（公開プロジェクト自動検出）＋ ふるさとチョイスGCF（旭川市のお米・都城市のお肉）
 * 毎日の寄付金額・支援者数・前日比をスプレッドシート（サマリー＋日次推移）に記録し、
 * メール通知およびWebアプリ（GitHub Pages）へのデータ配信を行うスクリプト
 */

// 設定値（通知先メールアドレスはGitHub公開対策としてスクリプトプロパティから取得）
const CONFIG = {
  SPREADSHEET_ID: '1EonibOtz__FqNiLItEpUjJL43hB4TUZpAUHLAhL9rWk',
  SUMMARY_SHEET_NAME: 'サマリー',
  HISTORY_SHEET_NAME: '寄付推移',
  TRIGGER_HOUR: 23, // 毎晩23時〜24時の間に実行
  PROJECTS_LIST_URL: 'https://kodomo-furusato.com/projects',
  GCF_ASAHIKAWA_URL: 'https://www.furusato-tax.jp/gcf/5359',
  GCF_MIYAKONOJO_URL: 'https://www.furusato-tax.jp/gcf/5902',
  // 初期7プロジェクトの定義（表示名・並び順・GCF合算設定を維持）
  // 新しく公開されるプロジェクトは一覧ページから自動検出して末尾に追加します
  BASE_PROJECTS: [
    { id: 'asahikawa', name: '北海道旭川市｜旭川産米（お米）', shortName: '旭川市（お米・合算）', hasGcf: true, gcfUrl: 'https://www.furusato-tax.jp/gcf/5359', sheetColor: '#e8f5e9' },
    { id: 'asahikawa-milk', name: '北海道旭川市｜ロングライフ牛乳', shortName: '旭川市（牛乳）', sheetColor: '#e3f2fd' },
    { id: 'otofuke', name: '北海道音更町｜音更の農業（カレー）', shortName: '音更町（カレー）', sheetColor: '#fce4ec' },
    { id: 'noto', name: '石川県能登町｜能登の里山里海（お魚）', shortName: '能登町（お魚）', sheetColor: '#fffde7' },
    { id: 'tsushima', name: '長崎県対馬市｜対馬の海（お魚）', shortName: '対馬市（お魚）', sheetColor: '#ede7f6' },
    { id: 'iki', name: '長崎県壱岐市｜壱岐のワクワク体験', shortName: '壱岐市（体験）', sheetColor: '#e0f7fa' },
    { id: 'miyakonojo', name: '宮崎県都城市｜都城のお肉', shortName: '都城市（お肉）', hasGcf: true, gcfUrl: 'https://www.furusato-tax.jp/gcf/5902', gcfSheetLabel: '都城', sheetColor: '#fff3e0' },
  ],
};

// 新規プロジェクト追加時に自動割り当てするシートヘッダー背景色
const EXTRA_SHEET_COLORS = [
  '#e8eaf6', '#f3e5f5', '#e0f2f1', '#fff8e1', '#fbe9e7', '#e1f5fe', '#f1f8e9', '#fce4ec',
];

const CATALOG_CACHE_KEY = 'PROJECT_CATALOG_CACHE';

// ============================================================================
// Web API エンドポイント（GitHub Pages Webアプリ連携用）
// ============================================================================

/**
 * GETリクエストハンドラー
 * - ?action=get&pin=...     : スプレッドシートに記録済みの最新データ＆日次推移を返す
 * - ?action=refresh&pin=... : Webサイトから最新データを再取得してシートを更新（メール通知なし）し、最新データを返す
 * - ?action=verify&pin=...  : 暗証番号の照合のみ行う
 * - ?action=ping            : 接続テスト用
 */
function doGet(e) {
  try {
    const props = PropertiesService.getScriptProperties();
    if (e && e.parameter && e.parameter.setEmail) {
      props.setProperty('NOTIFY_EMAIL', e.parameter.setEmail);
      return ContentService.createTextOutput(JSON.stringify({ success: true, saved: true }))
        .setMimeType(ContentService.MimeType.JSON);
    }
    // 暗証番号が未設定の場合のみ、初回セットアップ用パラメータを受け付ける
    if (e && e.parameter && e.parameter.initPin) {
      if (props.getProperty('ACCESS_PIN')) {
        return ContentService.createTextOutput(JSON.stringify({ success: false, error: '暗証番号は既に設定済みです。' }))
          .setMimeType(ContentService.MimeType.JSON);
      }
      props.setProperty('ACCESS_PIN', String(e.parameter.initPin).trim());
      return ContentService.createTextOutput(JSON.stringify({ success: true, pinInitialized: true }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    const action = (e && e.parameter && e.parameter.action) || 'get';
    const pin = (e && e.parameter && e.parameter.pin) || '';
    const result = handleApiAction_(action, pin);
    return ContentService.createTextOutput(JSON.stringify({ success: true, data: result }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({
      success: false,
      authError: Boolean(err && err.isAuthError),
      error: err.message || String(err),
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * POSTリクエストハンドラー
 */
function doPost(e) {
  try {
    let action = 'get';
    let pin = '';
    if (e && e.postData && e.postData.contents) {
      const body = JSON.parse(e.postData.contents);
      action = body.action || 'get';
      pin = body.pin || '';
    }
    const result = handleApiAction_(action, pin);
    return ContentService.createTextOutput(JSON.stringify({ success: true, data: result }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({
      success: false,
      authError: Boolean(err && err.isAuthError),
      error: err.message || String(err),
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * 暗証番号を検証する（スクリプトプロパティ ACCESS_PIN と照合）
 */
function verifyPin_(pin) {
  const savedPin = PropertiesService.getScriptProperties().getProperty('ACCESS_PIN');
  if (!savedPin) {
    const err = new Error('暗証番号が未設定です。スクリプトプロパティ ACCESS_PIN を設定してください。');
    err.isAuthError = true;
    throw err;
  }
  if (String(pin || '').trim() !== String(savedPin).trim()) {
    const err = new Error('暗証番号が正しくありません。');
    err.isAuthError = true;
    throw err;
  }
}

/**
 * APIアクションの振り分け処理
 */
function handleApiAction_(action, pin) {
  if (action === 'ping') {
    return { status: 'ok', message: 'こどもふるさと便 寄付データAPIに接続できました。' };
  }

  // ping 以外のすべてのアクションで暗証番号を検証
  verifyPin_(pin);

  if (action === 'verify') {
    return { verified: true };
  }

  if (action === 'refresh') {
    const lock = LockService.getScriptLock();
    lock.waitLock(25000);
    try {
      // Webアプリからの手動更新時はメール通知を送らない（skipEmail: true）
      recordDailyDonations({ skipEmail: true });
      return getDashboardData_();
    } finally {
      lock.releaseLock();
    }
  }

  // デフォルト（action === 'get'）
  return getDashboardData_();
}

/**
 * スプレッドシートの「寄付推移」シートからWebアプリ表示用のJSONデータを組み立てる
 */
function getDashboardData_() {
  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  let projectCatalog = getCachedProjects_();
  let historySheet = ss.getSheetByName(CONFIG.HISTORY_SHEET_NAME);

  // もしシートが存在しない、またはまだ1行もデータがなければ、初回取得（メール通知なし）を実行する
  if (!historySheet || historySheet.getLastRow() < 3) {
    recordDailyDonations({ skipEmail: true });
    projectCatalog = getCachedProjects_();
    historySheet = ss.getSheetByName(CONFIG.HISTORY_SHEET_NAME);
  }

  const sheetColumns = readSheetColumns_(historySheet, projectCatalog);
  const lastRow = historySheet.getLastRow();
  const totalCols = 1 + sheetColumns.length * 4;
  const rawRows = lastRow >= 3 && sheetColumns.length > 0
    ? historySheet.getRange(3, 1, lastRow - 2, totalCols).getValues()
    : [];

  // 日付順に整理された履歴データを作成
  const history = [];
  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i];
    const dateStr = normalizeDateCell_(row[0]);
    if (!dateStr) continue;

    const items = {};
    for (let b = 0; b < sheetColumns.length; b++) {
      const colDef = sheetColumns[b];
      if (!colDef.key) continue;
      const baseIdx = 1 + b * 4;
      const amount = row[baseIdx] !== '' && row[baseIdx] !== null ? Number(row[baseIdx]) : null;
      const diffAmount = row[baseIdx + 1] !== '' && row[baseIdx + 1] !== null ? Number(row[baseIdx + 1]) : null;
      const supporters = row[baseIdx + 2] !== '' && row[baseIdx + 2] !== null ? Number(row[baseIdx + 2]) : null;
      const diffSupporters = row[baseIdx + 3] !== '' && row[baseIdx + 3] !== null ? Number(row[baseIdx + 3]) : null;

      items[colDef.key] = {
        amount: amount,
        diffAmount: diffAmount,
        supporters: supporters,
        diffSupporters: diffSupporters,
      };
    }

    // 全プロジェクトの総計を計算（内訳列 *_kf / *_gcf は二重計上しないよう除外）
    let dayTotalAmount = 0;
    let dayTotalSupporters = 0;
    let dayDiffAmount = 0;
    let dayDiffSupporters = 0;
    let hasDayDiff = false;

    for (const p of projectCatalog) {
      const item = items[p.id];
      if (!item || item.amount === null) continue;
      dayTotalAmount += item.amount;
      dayTotalSupporters += (item.supporters || 0);
      if (item.diffAmount !== null) {
        hasDayDiff = true;
        dayDiffAmount += item.diffAmount;
        dayDiffSupporters += (item.diffSupporters || 0);
      }
    }

    history.push({
      date: dateStr,
      totalAmount: dayTotalAmount,
      diffAmount: hasDayDiff ? dayDiffAmount : null,
      totalSupporters: dayTotalSupporters,
      diffSupporters: hasDayDiff ? dayDiffSupporters : null,
      items: items,
    });
  }

  // 日付昇順でソート
  history.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const latest = history.length > 0 ? history[history.length - 1] : null;
  const prev = history.length > 1 ? history[history.length - 2] : null;

  // プロジェクト別カード用データの組み立て
  const projects = projectCatalog.map(p => {
    const item = latest && latest.items[p.id] ? latest.items[p.id] : { amount: 0, diffAmount: null, supporters: 0, diffSupporters: null };
    const card = {
      id: p.id,
      name: p.name,
      shortName: p.shortName,
      hasGcf: !!p.hasGcf,
      url: `https://kodomo-furusato.com/projects/${p.id}`,
      amount: item.amount || 0,
      diffAmount: item.diffAmount,
      supporters: item.supporters || 0,
      diffSupporters: item.diffSupporters,
      breakdown: null,
    };

    if (p.hasGcf) {
      const kfKey = `${p.id}_kf`;
      const gcfKey = `${p.id}_gcf`;
      const gcfUrl = p.gcfUrl || CONFIG.GCF_ASAHIKAWA_URL;
      const kf = latest && latest.items[kfKey] ? latest.items[kfKey] : { amount: 0, diffAmount: null, supporters: 0, diffSupporters: null };
      const gcf = latest && latest.items[gcfKey] ? latest.items[gcfKey] : { amount: 0, diffAmount: null, supporters: 0, diffSupporters: null };
      card.gcfUrl = gcfUrl;
      card.breakdown = [
        {
          key: kfKey,
          label: 'こどもふるさと便',
          url: `https://kodomo-furusato.com/projects/${p.id}`,
          amount: kf.amount || 0,
          diffAmount: kf.diffAmount,
          supporters: kf.supporters || 0,
          diffSupporters: kf.diffSupporters,
        },
        {
          key: gcfKey,
          label: 'ふるさとチョイス（GCF）',
          url: gcfUrl,
          amount: gcf.amount || 0,
          diffAmount: gcf.diffAmount,
          supporters: gcf.supporters || 0,
          diffSupporters: gcf.diffSupporters,
        },
      ];
    }

    return card;
  });

  return {
    fetchedAt: Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss'),
    latestDate: latest ? latest.date : '',
    prevDate: prev ? prev.date : '',
    spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${CONFIG.SPREADSHEET_ID}/edit`,
    summary: latest
      ? {
        totalAmount: latest.totalAmount,
        diffAmount: latest.diffAmount,
        totalSupporters: latest.totalSupporters,
        diffSupporters: latest.diffSupporters,
      }
      : {
        totalAmount: 0,
        diffAmount: null,
        totalSupporters: 0,
        diffSupporters: null,
      },
    projects: projects,
    columns: sheetColumns.map(c => ({ key: c.key, title: c.title, color: c.color })),
    history: history,
  };
}

// ============================================================================
// 日次自動取得・スプレッドシート記録・メール送信処理
// ============================================================================

/**
 * メイン処理：全プロジェクトのデータを取得し、日次推移＆サマリー更新＆メール送信する
 * （毎日のトリガーからこの関数が呼ばれます。Webアプリの手動更新時は { skipEmail: true } で呼ばれます）
 */
function recordDailyDonations(options) {
  const skipEmail = !!(options && options.skipEmail === true);
  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);

  // 0. 公開中の全プロジェクトを自動検出し、日次推移シートの列を安全に拡張する
  const projectCatalog = discoverAndMergeProjects_();
  const historySheet = syncHorizontalSheet_(ss, CONFIG.HISTORY_SHEET_NAME, projectCatalog);
  const sheetColumns = readSheetColumns_(historySheet, projectCatalog);
  const todayStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');

  // 1. Webサイトから最新データを取得
  const dataByKey = {};
  const results = [];

  for (const project of projectCatalog) {
    try {
      const kfUrl = `https://kodomo-furusato.com/projects/${project.id}`;
      const kfData = fetchKodomoFurusato_(kfUrl);

      let totalAmount = kfData.amount;
      let totalSupporters = kfData.supporters;
      let gcfData = null;

      if (project.hasGcf) {
        const gcfUrl = project.gcfUrl || CONFIG.GCF_ASAHIKAWA_URL;
        gcfData = fetchFurusatoChoiceGcf_(gcfUrl);
        totalAmount += gcfData.amount;
        totalSupporters += gcfData.supporters;

        dataByKey[`${project.id}_kf`] = { amount: kfData.amount, supporters: kfData.supporters };
        dataByKey[`${project.id}_gcf`] = { amount: gcfData.amount, supporters: gcfData.supporters };
      }

      dataByKey[project.id] = { amount: totalAmount, supporters: totalSupporters };

      results.push({
        id: project.id,
        name: project.name,
        hasGcf: !!project.hasGcf,
        totalAmount,
        totalSupporters,
        kfAmount: kfData.amount,
        kfSupporters: kfData.supporters,
        gcfAmount: gcfData ? gcfData.amount : '',
        gcfSupporters: gcfData ? gcfData.supporters : '',
        diffAmount: '',
        diffSupporters: '',
        kfDiffAmount: '',
        kfDiffSupporters: '',
        gcfDiffAmount: '',
        gcfDiffSupporters: '',
        error: null,
      });
    } catch (err) {
      results.push({
        id: project.id,
        name: project.name,
        error: err.message || String(err),
      });
    }
  }

  // 2. 既存行から「前日データ行」と「今日の上書き対象行」を探す
  const lastRow = historySheet.getLastRow();
  let todayRowNum = null;
  let prevRowValues = null;
  let prevDateStr = '';

  if (lastRow >= 3 && sheetColumns.length > 0) {
    const allValues = historySheet.getRange(3, 1, lastRow - 2, 1 + sheetColumns.length * 4).getValues();
    for (let i = 0; i < allValues.length; i++) {
      const rowDate = normalizeDateCell_(allValues[i][0]);
      if (!rowDate) continue;

      if (rowDate === todayStr) {
        todayRowNum = i + 3;
      } else if (rowDate < todayStr && rowDate > prevDateStr) {
        prevDateStr = rowDate;
        prevRowValues = allValues[i];
      }
    }
  }

  // 3. 1行分のデータ配列を組み立て（A列:日付 + 各ブロック4列）
  const newRow = [todayStr];

  for (let b = 0; b < sheetColumns.length; b++) {
    const colDef = sheetColumns[b];
    const current = colDef.key ? dataByKey[colDef.key] : null;

    if (!current) {
      newRow.push('', '', '', '');
      continue;
    }

    const baseIdx = 1 + b * 4;
    let diffAmount = '';
    let diffSupporters = '';

    if (prevRowValues && prevRowValues[baseIdx] !== '' && prevRowValues[baseIdx] !== null) {
      diffAmount = current.amount - Number(prevRowValues[baseIdx]);
    }
    if (prevRowValues && prevRowValues[baseIdx + 2] !== '' && prevRowValues[baseIdx + 2] !== null) {
      diffSupporters = current.supporters - Number(prevRowValues[baseIdx + 2]);
    }

    newRow.push(current.amount, diffAmount, current.supporters, diffSupporters);

    // サマリー＆メール通知用の前日比を保存
    if (colDef.key.endsWith('_kf')) {
      const parentId = colDef.key.slice(0, -3);
      const er = results.find(r => r.id === parentId);
      if (er && !er.error) {
        er.kfDiffAmount = diffAmount;
        er.kfDiffSupporters = diffSupporters;
      }
    } else if (colDef.key.endsWith('_gcf')) {
      const parentId = colDef.key.slice(0, -4);
      const er = results.find(r => r.id === parentId);
      if (er && !er.error) {
        er.gcfDiffAmount = diffAmount;
        er.gcfDiffSupporters = diffSupporters;
      }
    } else {
      const er = results.find(r => r.id === colDef.key);
      if (er && !er.error) {
        er.diffAmount = diffAmount;
        er.diffSupporters = diffSupporters;
      }
    }
  }

  // 4. 日次推移シートへ書き込み（今日が既にあれば上書き、なければ追記）
  const targetRow = todayRowNum || Math.max(3, lastRow + 1);
  historySheet.getRange(targetRow, 1, 1, newRow.length).setValues([newRow]);
  formatHorizontalSheet_(historySheet, targetRow, sheetColumns.length);

  // 5. サマリーシートを最新データで更新（先頭タブに配置）
  updateSummarySheet_(ss, todayStr, results);

  // 6. メール通知を送信（Webアプリからの手動更新時はスキップ）
  if (!skipEmail) {
    sendNotificationEmail_(todayStr, results, ss.getUrl());
  }
}

/**
 * サマリーシートを最新の日付・一覧データで更新する
 */
function updateSummarySheet_(ss, todayStr, results) {
  let sheet = ss.getSheetByName(CONFIG.SUMMARY_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(CONFIG.SUMMARY_SHEET_NAME, 0); // 先頭に作成
  } else {
    ss.setActiveSheet(sheet);
    ss.moveActiveSheet(1);
  }

  sheet.clear();

  // タイトル・更新日
  sheet.getRange(1, 1).setValue('こどもふるさと便 寄付サマリー').setFontSize(14).setFontWeight('bold');
  sheet.getRange(2, 1).setValue('本日現在の日付：').setFontWeight('bold');
  sheet.getRange(2, 2).setValue(todayStr).setNumberFormat('yyyy/mm/dd').setFontWeight('bold');

  // テーブルヘッダー（4行目）
  const headers = ['自治体・プロジェクト名', '寄付額', '前日比（金額）', '寄付者数', '前日比（人数）'];
  sheet.getRange(4, 1, 1, headers.length)
    .setValues([headers])
    .setFontWeight('bold')
    .setBackground('#e8f5e9')
    .setHorizontalAlignment('center');

  const rows = [];
  const rowStyles = []; // 'normal' | 'sub' | 'total' | 'error'

  let grandTotalAmount = 0;
  let grandTotalSupporters = 0;
  let grandDiffAmount = 0;
  let grandDiffSupporters = 0;
  let hasDiff = false;

  for (const r of results) {
    if (r.error) {
      rows.push([r.name, '取得エラー', '', '', '']);
      rowStyles.push('error');
      continue;
    }

    grandTotalAmount += r.totalAmount;
    grandTotalSupporters += r.totalSupporters;
    if (r.diffAmount !== '' && r.diffAmount !== undefined) {
      hasDiff = true;
      grandDiffAmount += Number(r.diffAmount);
      grandDiffSupporters += Number(r.diffSupporters);
    }

    const displayName = r.hasGcf ? `${r.name}【合算】` : r.name;
    rows.push([displayName, r.totalAmount, r.diffAmount, r.totalSupporters, r.diffSupporters]);
    rowStyles.push('normal');

    // 旭川のお米の内訳2行を追加
    if (r.hasGcf) {
      rows.push(['　└ 内訳：こどもふるさと便', r.kfAmount, r.kfDiffAmount, r.kfSupporters, r.kfDiffSupporters]);
      rowStyles.push('sub');
      rows.push(['　└ 内訳：ふるさとチョイス（GCF）', r.gcfAmount, r.gcfDiffAmount, r.gcfSupporters, r.gcfDiffSupporters]);
      rowStyles.push('sub');
    }
  }

  // 総計行
  rows.push([
    '【全プロジェクト総計】',
    grandTotalAmount,
    hasDiff ? grandDiffAmount : '',
    grandTotalSupporters,
    hasDiff ? grandDiffSupporters : '',
  ]);
  rowStyles.push('total');

  // データ書き込み
  const startRow = 5;
  const dataRange = sheet.getRange(startRow, 1, rows.length, 5);
  dataRange.setValues(rows);

  // 数値フォーマット・スタイル適用
  for (let i = 0; i < rows.length; i++) {
    const rNum = startRow + i;
    const style = rowStyles[i];

    if (style !== 'error') {
      sheet.getRange(rNum, 2).setNumberFormat('#,##0"円"');
      sheet.getRange(rNum, 3).setNumberFormat('+#,##0"円";-#,##0"円";0"円"');
      sheet.getRange(rNum, 4).setNumberFormat('#,##0"人"');
      sheet.getRange(rNum, 5).setNumberFormat('+#,##0"人";-#,##0"人";0"人"');
    }

    const rowRange = sheet.getRange(rNum, 1, 1, 5);
    if (style === 'sub') {
      rowRange.setBackground('#f9fafb').setFontColor('#4b5563').setFontSize(10);
    } else if (style === 'total') {
      rowRange.setBackground('#fff8e1').setFontWeight('bold');
    } else if (style === 'error') {
      rowRange.setFontColor('#dc2626');
    }
  }

  // 罫線と列幅の自動調整
  sheet.getRange(4, 1, rows.length + 1, 5).setBorder(true, true, true, true, true, true, '#d1d5db', SpreadsheetApp.BorderStyle.SOLID);
  sheet.autoResizeColumns(1, 5);
  sheet.setColumnWidth(1, Math.max(sheet.getColumnWidth(1), 320));
}

/**
 * 初回セットアップ用：毎日8時〜9時に自動実行するトリガーを登録する
 */
function setupDailyTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  for (const trigger of triggers) {
    if (trigger.getHandlerFunction() === 'recordDailyDonations') {
      ScriptApp.deleteTrigger(trigger);
    }
  }

  ScriptApp.newTrigger('recordDailyDonations')
    .timeBased()
    .everyDays(1)
    .atHour(CONFIG.TRIGGER_HOUR)
    .inTimezone('Asia/Tokyo')
    .create();

  Logger.log(`毎日 ${CONFIG.TRIGGER_HOUR}:00〜${CONFIG.TRIGGER_HOUR + 1}:00 のトリガーを設定しました。`);
}

/**
 * 既知プロジェクト（BASE_PROJECTS + キャッシュ済み追加プロジェクト）を取得する
 */
function getCachedProjects_() {
  const baseList = CONFIG.BASE_PROJECTS.map(p => Object.assign({}, p));
  const knownIds = new Set(baseList.map(p => p.id));

  try {
    const raw = PropertiesService.getScriptProperties().getProperty(CATALOG_CACHE_KEY);
    if (raw) {
      const extras = JSON.parse(raw);
      if (Array.isArray(extras)) {
        for (const p of extras) {
          if (p && p.id && !knownIds.has(p.id)) {
            knownIds.add(p.id);
            baseList.push(p);
          }
        }
      }
    }
  } catch (err) {
    Logger.log('カタログキャッシュの読み込みに失敗しました: ' + err);
  }

  return baseList;
}

/**
 * 追加検出されたプロジェクトをスクリプトプロパティへ保存する
 */
function saveCachedProjects_(projects) {
  const baseIds = new Set(CONFIG.BASE_PROJECTS.map(p => p.id));
  const extras = projects
    .filter(p => !baseIds.has(p.id))
    .map(p => ({
      id: p.id,
      name: p.name,
      shortName: p.shortName,
      hasGcf: !!p.hasGcf,
      sheetColor: p.sheetColor,
    }));
  PropertiesService.getScriptProperties().setProperty(CATALOG_CACHE_KEY, JSON.stringify(extras));
}

/**
 * 一覧ページから公開中のプロジェクトを自動検出し、既存カタログと統合して返す
 */
function discoverAndMergeProjects_() {
  const merged = getCachedProjects_();
  const knownIds = new Set(merged.map(p => p.id));
  const baseIds = new Set(CONFIG.BASE_PROJECTS.map(p => p.id));

  let discovered = [];
  try {
    discovered = fetchProjectCatalog_();
  } catch (err) {
    Logger.log('プロジェクト一覧ページの取得に失敗したためキャッシュを使用します: ' + err);
    return merged;
  }

  let extraCount = merged.filter(p => !baseIds.has(p.id)).length;
  let updated = false;

  for (const item of discovered) {
    if (!item.id || knownIds.has(item.id)) continue;

    const shortName = buildShortName_(item.municipality, item.id);
    const fullName = item.title ? `${item.municipality}｜${item.title}` : item.municipality;
    const sheetColor = EXTRA_SHEET_COLORS[extraCount % EXTRA_SHEET_COLORS.length];

    merged.push({
      id: item.id,
      name: fullName,
      shortName: shortName,
      hasGcf: false,
      sheetColor: sheetColor,
    });
    knownIds.add(item.id);
    extraCount++;
    updated = true;
  }

  if (updated) {
    saveCachedProjects_(merged);
  }

  return merged;
}

/**
 * こどもふるさと便の一覧ページから公開中のプロジェクト情報を抽出する
 */
function fetchProjectCatalog_() {
  const html = fetchHtml_(CONFIG.PROJECTS_LIST_URL);
  const linkRegex = /<a[^>]+href="\/projects\/([a-zA-Z0-9_-]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const items = [];
  const seen = new Set();

  let match;
  while ((match = linkRegex.exec(html)) !== null) {
    const id = match[1];
    if (!id || seen.has(id)) continue;
    const inner = match[2];

    const muniMatch = inner.match(/<figcaption[^>]*>\s*<b>([^<]+)<\/b>/);
    const titleMatch = inner.match(/<h3[^>]*>([^<]+)<\/h3>/);
    const municipality = muniMatch ? decodeHtmlEntities_(muniMatch[1]).trim() : id;
    const title = titleMatch ? decodeHtmlEntities_(titleMatch[1]).trim() : '';

    seen.add(id);
    items.push({ id, municipality, title });
  }

  return items;
}

/**
 * "千葉県富津市" のような自治体名から都道府県名を除いた短縮名（"富津市"）を作る
 */
function buildShortName_(municipality, fallbackId) {
  const raw = String(municipality || '').trim();
  if (!raw) return fallbackId;
  const stripped = raw.replace(/^(北海道|東京都|大阪府|京都府|.{2,3}県)/, '').trim();
  return stripped || raw;
}

/**
 * 簡易HTMLエンティティデコード
 */
function decodeHtmlEntities_(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

/**
 * プロジェクト一覧から「寄付推移」シートの期待される列ブロック定義を生成する
 */
function buildExpectedSheetColumns_(projects) {
  const cols = [];
  for (const p of projects) {
    cols.push({
      key: p.id,
      title: p.shortName,
      color: p.sheetColor || '#e8f5e9',
    });
    if (p.hasGcf) {
      if (p.id === 'asahikawa') {
        cols.push({ key: 'asahikawa_kf', title: '└ 内訳：こどもふるさと便', color: '#f1f8e9' });
        cols.push({ key: 'asahikawa_gcf', title: '└ 内訳：ふるさとチョイス', color: '#f1f8e9' });
      } else {
        const label = p.gcfSheetLabel || p.shortName;
        cols.push({ key: `${p.id}_kf`, title: `└ 内訳(${label})：こどもふるさと便`, color: '#fff8e1' });
        cols.push({ key: `${p.id}_gcf`, title: `└ 内訳(${label})：ふるさとチョイス`, color: '#fff8e1' });
      }
    }
  }
  return cols;
}

/**
 * 日次推移シートを取得し、既存データを保持したまま不足している新規プロジェクト列だけを右端に追記する
 */
function syncHorizontalSheet_(ss, sheetName, projects) {
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    const candidate = ss.getSheets().find(s => s.getName() !== CONFIG.SUMMARY_SHEET_NAME);
    if (candidate) {
      candidate.setName(sheetName);
      sheet = candidate;
    } else {
      sheet = ss.insertSheet(sheetName);
    }
  }

  const expectedCols = buildExpectedSheetColumns_(projects);

  // シートが完全に空（ヘッダー未作成）の場合のみ初期化する
  if (sheet.getLastRow() < 2 || sheet.getLastColumn() < 2) {
    sheet.clear();
    const row1 = [''];
    const row2 = ['日付'];

    for (const col of expectedCols) {
      row1.push(col.title, '', '', '');
      row2.push('寄付額', '寄付額（前日比）', '支援者数（合計）', '寄附人数（前日比）');
    }

    sheet.getRange(1, 1, 1, row1.length).setValues([row1]).setFontWeight('bold');
    sheet.getRange(2, 1, 1, row2.length).setValues([row2]).setFontWeight('bold').setBackground('#f3f4f6');

    for (let b = 0; b < expectedCols.length; b++) {
      const startCol = 2 + b * 4;
      sheet.getRange(1, startCol, 1, 4)
        .merge()
        .setHorizontalAlignment('center')
        .setBackground(expectedCols[b].color);
    }

    sheet.setFrozenRows(2);
    sheet.setFrozenColumns(1);
    return sheet;
  }

  // 既存シートがある場合：現在の1行目タイトルを確認し、未登録ブロックだけを右端に追記する
  const lastCol = sheet.getLastColumn();
  const headerRow1 = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const existingTitles = new Set();
  let existingBlocks = 0;

  for (let c = 1; c < headerRow1.length; c += 4) {
    const title = String(headerRow1[c] || '').trim();
    if (title) {
      existingTitles.add(title);
      existingBlocks++;
    }
  }

  const missingCols = expectedCols.filter(col => !existingTitles.has(col.title));
  if (missingCols.length > 0) {
    const appendStartCol = 2 + existingBlocks * 4;
    const addRow1 = [];
    const addRow2 = [];

    for (const col of missingCols) {
      addRow1.push(col.title, '', '', '');
      addRow2.push('寄付額', '寄付額（前日比）', '支援者数（合計）', '寄附人数（前日比）');
    }

    sheet.getRange(1, appendStartCol, 1, addRow1.length).setValues([addRow1]).setFontWeight('bold');
    sheet.getRange(2, appendStartCol, 1, addRow2.length).setValues([addRow2]).setFontWeight('bold').setBackground('#f3f4f6');

    for (let i = 0; i < missingCols.length; i++) {
      const startCol = appendStartCol + i * 4;
      sheet.getRange(1, startCol, 1, 4)
        .merge()
        .setHorizontalAlignment('center')
        .setBackground(missingCols[i].color);
    }
  }

  return sheet;
}

/**
 * 実際のシートの1行目から列ブロック定義を読み取り、各ブロックにプロジェクトkeyを紐付けて返す
 */
function readSheetColumns_(sheet, projects) {
  if (!sheet || sheet.getLastRow() < 2 || sheet.getLastColumn() < 2) {
    return buildExpectedSheetColumns_(projects);
  }

  const expectedCols = buildExpectedSheetColumns_(projects);
  const byTitle = {};
  for (const ec of expectedCols) {
    byTitle[ec.title] = ec;
  }

  const lastCol = sheet.getLastColumn();
  const headerRow1 = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const result = [];

  for (let c = 1; c < headerRow1.length; c += 4) {
    const title = String(headerRow1[c] || '').trim();
    if (!title) continue;

    let matched = byTitle[title];
    if (!matched) {
      // タイトルが微調整されていた場合のフォールバック（shortNameの部分一致）
      const pMatch = projects.find(p => title.indexOf(p.shortName) !== -1 || p.shortName.indexOf(title) !== -1);
      if (pMatch) {
        matched = { key: pMatch.id, title: title, color: pMatch.sheetColor || '#e8f5e9' };
      }
    }

    result.push({
      key: matched ? matched.key : '',
      title: title,
      color: matched ? matched.color : '#f3f4f6',
    });
  }

  return result;
}

/**
 * 書き込んだ行の表示書式を整える
 */
function formatHorizontalSheet_(sheet, rowNum, blockCount) {
  sheet.getRange(rowNum, 1).setNumberFormat('m/d');
  for (let b = 0; b < blockCount; b++) {
    const startCol = 2 + b * 4;
    sheet.getRange(rowNum, startCol).setNumberFormat('#,##0"円"');
    sheet.getRange(rowNum, startCol + 1).setNumberFormat('+#,##0"円";-#,##0"円";0"円"');
    sheet.getRange(rowNum, startCol + 2).setNumberFormat('#,##0"人"');
    sheet.getRange(rowNum, startCol + 3).setNumberFormat('+#,##0"人";-#,##0"人";0"人"');
  }
}

/**
 * こどもふるさと便のプロジェクトページから金額と支援者数を取得する
 */
function fetchKodomoFurusato_(url) {
  const html = fetchHtml_(url);

  const amountMatch = html.match(/<b>合計金額<\/b><\/dt><dd[^>]*>([^<]+)<\/dd>/);
  const supportersMatch = html.match(/<b>支援者数<\/b><\/dt><dd[^>]*>([^<]+)<\/dd>/);

  if (!amountMatch || !supportersMatch) {
    throw new Error(`こどもふるさと便の解析に失敗しました: ${url}`);
  }

  return {
    amount: parseNumber_(amountMatch[1]),
    supporters: parseNumber_(supportersMatch[1]),
  };
}

/**
 * ふるさとチョイスGCFページから寄付金額と支援人数を取得する
 */
function fetchFurusatoChoiceGcf_(url) {
  const html = fetchHtml_(url);

  const amountMatch = html.match(/class="gcf-lyt-detail__quantity">([0-9,]+)<\/span>/);
  const supportersMatch = html.match(/class="gcf-lyt-detail-total__quantity">([0-9,]+)<\/span>/);

  if (!amountMatch || !supportersMatch) {
    throw new Error(`ふるさとチョイスGCFの解析に失敗しました: ${url}`);
  }

  return {
    amount: parseNumber_(amountMatch[1]),
    supporters: parseNumber_(supportersMatch[1]),
  };
}

/**
 * 指定URLのHTMLを文字列として取得する
 */
function fetchHtml_(url) {
  const response = UrlFetchApp.fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
    muteHttpExceptions: true,
  });

  const code = response.getResponseCode();
  if (code !== 200) {
    throw new Error(`HTTPエラー (${code}): ${url}`);
  }
  return response.getContentText('UTF-8');
}

/**
 * "¥940,000" や "37人" などの文字列から数値を取り出す
 */
function parseNumber_(text) {
  const numStr = String(text).replace(/[^0-9]/g, '');
  if (!numStr) {
    throw new Error(`数値の変換に失敗しました: "${text}"`);
  }
  return Number(numStr);
}

/**
 * スプレッドシートの日付セルを "yyyy-MM-dd" 文字列に揃える
 */
function normalizeDateCell_(val) {
  if (!val) return '';
  if (val instanceof Date) {
    return Utilities.formatDate(val, 'Asia/Tokyo', 'yyyy-MM-dd');
  }
  return String(val).slice(0, 10);
}

/**
 * 集計結果をメールで送信する
 */
function sendNotificationEmail_(todayStr, results, sheetUrl) {
  const subject = `【こどもふるさと便】寄付集計レポート（${todayStr}）`;
  const projectLines = [];

  let grandTotalAmount = 0;
  let grandTotalSupporters = 0;
  let grandDiffAmount = 0;
  let grandDiffSupporters = 0;
  let hasDiff = false;

  let kfTotalAmount = 0;
  let kfTotalSupporters = 0;
  let kfDiffAmount = 0;
  let kfDiffSupporters = 0;
  let hasKfDiff = false;

  let gcfTotalAmount = 0;
  let gcfTotalSupporters = 0;
  let gcfDiffAmount = 0;
  let gcfDiffSupporters = 0;
  let hasGcfDiff = false;

  for (const r of results) {
    if (r.error) {
      projectLines.push(`■ ${r.name}`);
      projectLines.push(`  ※ 取得エラー: ${r.error}`);
      projectLines.push('');
      continue;
    }

    grandTotalAmount += r.totalAmount;
    grandTotalSupporters += r.totalSupporters;
    if (r.diffAmount !== '' && r.diffAmount !== undefined && r.diffAmount !== null) {
      hasDiff = true;
      grandDiffAmount += Number(r.diffAmount);
      grandDiffSupporters += Number(r.diffSupporters);
    }

    // こどもふるさと便分の集計（GCF合算プロジェクトはkf項目、それ以外は全体項目を使用）
    kfTotalAmount += r.kfAmount;
    kfTotalSupporters += r.kfSupporters;
    const itemKfDiffAmt = r.hasGcf ? r.kfDiffAmount : r.diffAmount;
    const itemKfDiffSup = r.hasGcf ? r.kfDiffSupporters : r.diffSupporters;
    if (itemKfDiffAmt !== '' && itemKfDiffAmt !== undefined && itemKfDiffAmt !== null) {
      hasKfDiff = true;
      kfDiffAmount += Number(itemKfDiffAmt);
      kfDiffSupporters += Number(itemKfDiffSup);
    }

    // ふるさとチョイス（GCF）分の集計
    if (r.hasGcf) {
      gcfTotalAmount += Number(r.gcfAmount || 0);
      gcfTotalSupporters += Number(r.gcfSupporters || 0);
      if (r.gcfDiffAmount !== '' && r.gcfDiffAmount !== undefined && r.gcfDiffAmount !== null) {
        hasGcfDiff = true;
        gcfDiffAmount += Number(r.gcfDiffAmount);
        gcfDiffSupporters += Number(r.gcfDiffSupporters);
      }
    }

    const diffAmtText = formatSigned_(r.diffAmount, '円');
    const diffSupText = formatSigned_(r.diffSupporters, '人');

    projectLines.push(`■ ${r.name}`);
    projectLines.push(`  合計金額：${r.totalAmount.toLocaleString()}円（前日比 ${diffAmtText}）`);
    projectLines.push(`  支援者数：${r.totalSupporters.toLocaleString()}人（前日比 ${diffSupText}）`);

    if (r.hasGcf) {
      projectLines.push(`  └ 内訳：こどもふるさと便 ${r.kfAmount.toLocaleString()}円（${r.kfSupporters}人） / ふるさとチョイス ${r.gcfAmount.toLocaleString()}円（${r.gcfSupporters}人）`);
    }
    projectLines.push('');
  }

  const lines = [];
  lines.push(`${todayStr} の集計結果をお知らせします。`);
  lines.push('');
  lines.push('----------------------------------------');
  lines.push(`【全プロジェクト総計（${results.length}自治体・プロジェクト）】`);
  lines.push(`  合計金額：${grandTotalAmount.toLocaleString()}円${hasDiff ? `（前日比 ${formatSigned_(grandDiffAmount, '円')}）` : ''}`);
  lines.push(`  支援者数：${grandTotalSupporters.toLocaleString()}人${hasDiff ? `（前日比 ${formatSigned_(grandDiffSupporters, '人')}）` : ''}`);
  lines.push('');
  lines.push(`  ├ こどもふるさと便 合計（${results.length}プロジェクト）`);
  lines.push(`    金額：${kfTotalAmount.toLocaleString()}円${hasKfDiff ? `（前日比 ${formatSigned_(kfDiffAmount, '円')}）` : ''}`);
  lines.push(`    支援者数：${kfTotalSupporters.toLocaleString()}人${hasKfDiff ? `（前日比 ${formatSigned_(kfDiffSupporters, '人')}）` : ''}`);
  lines.push('  └ ふるさとチョイス（GCF） 合計');
  lines.push(`    金額：${gcfTotalAmount.toLocaleString()}円${hasGcfDiff ? `（前日比 ${formatSigned_(gcfDiffAmount, '円')}）` : ''}`);
  lines.push(`    支援者数：${gcfTotalSupporters.toLocaleString()}人${hasGcfDiff ? `（前日比 ${formatSigned_(gcfDiffSupporters, '人')}）` : ''}`);
  lines.push('----------------------------------------');
  lines.push('');
  lines.push(...projectLines);
  lines.push(`スプレッドシート：${sheetUrl}`);

  const notifyEmail = PropertiesService.getScriptProperties().getProperty('NOTIFY_EMAIL');
  if (notifyEmail) {
    MailApp.sendEmail(notifyEmail, subject, lines.join('\n'));
  }
}

/**
 * 数値に +/- を付けて整形する
 */
function formatSigned_(val, unit) {
  if (val === '' || val === null || val === undefined) {
    return '-';
  }
  const sign = val > 0 ? '+' : '';
  return `${sign}${Number(val).toLocaleString()}${unit}`;
}
