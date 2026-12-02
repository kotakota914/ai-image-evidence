// 裏方(サービスワーカー)。仕事は2つだけ:
//   1. 画像の右クリックメニューに項目を足す
//   2. その項目やツールバーのアイコンが押されたら、結果を表示するページ(viewer.html)を開く
// 画像の読み取りや解析は、ここではなく viewer.html の側で行う。

const MENU_ID = 'check-image';
// アドレスに載せられる長さには限りがある。画像そのものを文字にした data: アドレスは
// 数MBになることがあるので、長すぎる場合は「ファイルを保存して試してください」と案内する
const MAX_URL_LENGTH = 1_500_000;

chrome.runtime.onInstalled.addListener(() => {
  // 更新のたびに同じ ID で作り直すとエラーになるので、いったん全部消してから作る
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: chrome.i18n.getMessage('menuCheck'),
      contexts: ['image'], // 画像の上で右クリックしたときだけ表示する
    });
  });
});

function openViewer(query, tab) {
  chrome.tabs.create({
    url: chrome.runtime.getURL('viewer.html') + query,
    // いま見ているタブのすぐ右隣に開く
    ...(tab && Number.isInteger(tab.index) ? { index: tab.index + 1 } : {}),
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || !info.srcUrl) return;
  if (info.srcUrl.length > MAX_URL_LENGTH) {
    openViewer('?error=errUrlTooLong', tab);
    return;
  }
  // 画像のアドレスを ?src=... として渡す。記号が壊れないよう encodeURIComponent で包む
  openViewer('?src=' + encodeURIComponent(info.srcUrl), tab);
});

chrome.action.onClicked.addListener((tab) => openViewer('', tab));
