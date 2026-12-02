const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const vm = require("node:vm");
const asar = require("@electron/asar");
const { packPatchedAsar } = require("./pack-asar");
const { extractWebviewForPatching } = require("./sync-upstream");
const { computeAsarHeaderHash, updateAsarIntegrity } = require("./build-from-upstream");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-asar-layout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const platform = path.join(root, "platform");
  const source = path.join(platform, "_asar");
  const output = path.join(root, "output");
  const write = (relative, text) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  write("platform/_asar/package.json", '{"main":".vite/build/main.js"}');
  write("platform/_asar/.vite/build/main.js", "main-process");
  return { root, platform, source, output, write };
}

test("独立前端解包后可打补丁，重打包保留原布局、隐藏入口及原生模块", async (t) => {
  const { root, platform, source, output, write } = fixture(t);
  write("upstream/webview/index.html", "page");
  write("upstream/webview/assets/async/chunk.js", "original");
  write("platform/_asar/node_modules/native/addon.node", "native");
  await asar.createPackage(path.join(root, "upstream"), path.join(platform, "webview.asar"));
  assert.equal(extractWebviewForPatching(platform, source), true);
  write("platform/_asar/webview/assets/async/chunk.js", "patched");

  // 使用真实构建调用的命令入口，确保 unpack 参数也传入新打包器。
  execFileSync(process.execPath, [require.resolve("./pack-asar"), source, path.join(output, "app.asar"),
    "--unpack-dir", "node_modules/native"], { stdio: "pipe" });
  const app = path.join(output, "app.asar");
  const webview = path.join(output, "webview.asar");
  assert.equal(asar.getRawHeader(app).header.files.webview, undefined);
  assert.equal(asar.extractFile(app, path.join(".vite", "build", "main.js")).toString(), "main-process");
  assert.equal(fs.readFileSync(`${app}.unpacked/node_modules/native/addon.node`, "utf8"), "native");
  assert.deepEqual(Object.keys(asar.getRawHeader(webview).header.files), ["webview"]);
  const chunk = path.join("webview", "assets", "async", "chunk.js");
  assert.equal(asar.extractFile(webview, chunk).toString(), "patched");
  assert.equal(asar.extractFile(path.join(platform, "webview.asar"), chunk).toString(), "original");

  // 两个归档使用各自的完整性键与实际哈希，不能只更新 app.asar。
  for (const archive of [app, webview]) {
    const values = new Map();
    const plist = path.join(root, "Info.plist");
    updateAsarIntegrity(archive, plist, (command, args) => {
      assert.equal(command, "plutil");
      assert.equal(args.at(-1), plist);
      const key = `ElectronAsarIntegrity.Resources/${path.basename(archive).replaceAll(".", "\\.")}`;
      assert.ok(args[1] === `${key}.hash` || args[1] === `${key}.algorithm`);
      if (args[0] === "-replace") values.set(args[1], args[3]);
      else return values.get(args[1]) + "\n";
    });
    assert.ok([...values.values()].includes(computeAsarHeaderHash(archive)));
    assert.ok([...values.values()].includes("SHA256"));
    assert.throws(() => updateAsarIntegrity(archive, plist, () => "wrong-hash"), /integrity verify failed/);
  }
});

test("旧版单一 ASAR 保留前端且不产生独立归档", async (t) => {
  const { platform, source, output, write } = fixture(t);
  write("platform/_asar/webview/index.html", "patched-page");
  assert.equal(extractWebviewForPatching(platform, source), false);
  await packPatchedAsar(source, path.join(output, "app.asar"));
  assert.equal(asar.extractFile(path.join(output, "app.asar"), path.join("webview", "index.html")).toString(), "patched-page");
  assert.equal(fs.existsSync(path.join(output, "webview.asar")), false);
});

test("独立前端未解包时在写入产物前失败", async (t) => {
  const { source, output, write } = fixture(t);
  write("platform/webview.asar", "archive-marker");
  await assert.rejects(packPatchedAsar(source, path.join(output, "app.asar")), /缺少已解包/);
  assert.equal(fs.existsSync(path.join(output, "app.asar")), false);
});

test("拒绝会覆盖主程序文件的未知前端归档布局", async (t) => {
  const { root, platform, source, write } = fixture(t);
  write("upstream/webview/index.html", "page");
  write("upstream/package.json", "unexpected-main-manifest");
  await asar.createPackage(path.join(root, "upstream"), path.join(platform, "webview.asar"));
  assert.throws(() => extractWebviewForPatching(platform, source), /未知 webview.asar 布局/);
  assert.equal(fs.readFileSync(path.join(source, "package.json"), "utf8"), '{"main":".vite/build/main.js"}');
});

test("Linux 打包保留合并的已补丁前端，不再复制 macOS 独立前端归档", async (t) => {
  const { root, write } = fixture(t);
  write("src/mac-x64/webview.asar", "upstream-webview");
  write("src/mac-x64/rg", "linux-rg");
  write("output/resources/app/src/webview/index.html", "patched-page");
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../forge.config.js"), "utf8"), {
    module, require, __dirname: root, process: { env: {} }, console,
  });
  const app = path.join(root, "output/resources/app");
  await module.exports.hooks.packageAfterCopy({}, app, "42.0.1", "linux", "x64");
  assert.equal(fs.existsSync(path.join(root, "output/resources/webview.asar")), false);
  assert.equal(fs.readFileSync(path.join(app, "src/webview/index.html"), "utf8"), "patched-page");
  assert.equal(fs.readFileSync(path.join(root, "output/resources/rg"), "utf8"), "linux-rg");
});
