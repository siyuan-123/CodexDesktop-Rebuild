#!/usr/bin/env node
/** 按上游布局打包补丁：旧版为单一 app.asar，新版另有 webview.asar。 */
const fs = require("node:fs");
const path = require("node:path");
const { createPackageWithOptions } = require("@electron/asar");

async function packPatchedAsar(asarDir, asarPath, options = {}) {
  const splitWebview = fs.existsSync(path.join(path.dirname(asarDir), "webview.asar"));
  const webviewDir = path.join(asarDir, "webview");
  if (splitWebview && !fs.existsSync(path.join(webviewDir, "index.html"))) {
    throw new Error(`独立 webview.asar 缺少已解包的前端资源：${webviewDir}`);
  }

  const appOptions = splitWebview ? {
    ...options,
    globOptions: { ignore: [webviewDir.split(path.sep).join("/") + "{,/**}"] },
  } : options;
  await createPackageWithOptions(asarDir, asarPath, appOptions);
  if (splitWebview) {
    // 保留 webview/ 前缀，主进程按 Resources/webview.asar/webview 加载页面。
    await createPackageWithOptions(asarDir, path.join(path.dirname(asarPath), "webview.asar"), {
      pattern: "/webview{,/**/*}",
    });
  }
}

if (require.main === module) {
  const [asarDir, asarPath, ...args] = process.argv.slice(2);
  const options = {};
  const optionNames = { "--unpack": "unpack", "--unpack-dir": "unpackDir" };
  for (let index = 0; index < args.length; index += 2) {
    if (!optionNames[args[index]] || !args[index + 1]) throw new Error(`未知打包参数：${args[index]}`);
    options[optionNames[args[index]]] = args[index + 1];
  }
  packPatchedAsar(asarDir, asarPath, options).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { packPatchedAsar };
