# Privacy Policy

Last updated: 2026-12-02

AI Image Evidence Check ("the extension") is an open-source browser extension. This policy describes what the extension does with your data.

## Summary

The extension does not collect, transmit, sell, or share any personal data. The developer receives no data from the extension. It has no server.

## What the extension reads

When you ask it to check an image, the extension reads the bytes of that image file and looks for embedded information: Content Credentials (C2PA), XMP and EXIF metadata, and PNG text.

This analysis runs entirely inside your browser. The image is never uploaded.

Image metadata can include personal details that the creator of the file left in it, such as a camera model or an author name. The extension shows what it finds to you and to no one else.

## Network requests

The extension makes one kind of network request: when you right-click an image on a web page and choose to check it, the extension downloads that image from the site that hosts it.

- The request is sent without cookies and without a referrer.
- Nothing is sent to the developer or to any third party.

Checking a file from your computer makes no network request at all.

## Site access

Some sites do not allow their images to be read by other sites. To check an image there, the extension asks for your permission to access that one site. It uses the permission only to download the image you asked about.

You can remove a site at any time: open `chrome://extensions`, choose **Details** for this extension, and edit **Site access**.

## What the extension stores

Nothing. It has no settings, no history, and no storage.

## What the extension does not do

- It has no analytics, tracking, or advertising.
- It does not use remote code.
- It does not read tabs, browsing history, or page content.

## Changes

Any change to this policy will be published in this file in the project repository.

## Contact

Questions and reports: https://github.com/kotakota914/ai-image-evidence/issues

---

## プライバシーポリシー(日本語の要約)

- この拡張機能は、個人情報の収集・送信・販売・共有を一切行いません。開発者がデータを受け取ることはなく、サーバーもありません。
- 調べるよう指示された画像のファイルを読み、埋め込み情報(来歴データ、XMP・EXIF、PNG のテキスト)を探します。解析はブラウザの中だけで行い、画像は送信しません。
- 通信は1種類だけです。Web ページ上の画像を調べるときに、その画像を、画像のあるサイトから取得します。Cookie とリファラーは送りません。手元のファイルを調べるときは通信しません。
- サイト側が読み取りを許可していない画像を調べるときは、そのサイト1つへのアクセス許可を求めます。許可は `chrome://extensions` の「詳細」→「サイトへのアクセス」から取り消せます。
- 保存するデータはありません。設定も履歴もありません。
