# 同梱ライブラリ

- zip.js **2.8.11**、BSD-3-Clause
- 配布元: https://registry.npmjs.org/@zip.js/zip.js/-/zip.js-2.8.11.tgz
- 元ファイル: `package/index-native.min.js`
- 同梱先: `zip-2.8.11.js`（内容を変更せず改名）
- SHA-256: `f35905302e4eda6eadb767f23ad685e05647fc102ac55ef3fb49e874cb2d2dae`
- ライセンス: `zip-LICENSE`。バンドル内の著作権・ライセンス表示も保持。

ES module版。ネイティブCompression StreamsとJavaScriptフォールバックを同梱します。アプリ専用Worker内で `useWebWorkers:false` として逐次展開するため、別のWorkerコードやWASM・CDNを実行時に取得しません。

API資料: https://gildas-lormeau.github.io/zip.js/api/index.html
