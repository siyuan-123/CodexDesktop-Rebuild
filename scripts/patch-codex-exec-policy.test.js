const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  WIN_CODEX_POLICY_PATCHES,
  computeUnpatchedCodexSha256,
  inspectCodexBinary,
  patchCodexBinary,
} = require("./patch-codex-exec-policy");

const SYNTHETIC_PATCHES = [
  {
    name: "site_a",
    rva: 0x1010,
    fileOffset: 0x20,
    beforeHex: "1122334455667788",
    originalHex: "554157",
    patchedHex: "31c0c3",
    afterHex: "99aabbccddeeff0011223344",
  },
  {
    name: "site_b",
    rva: 0x2020,
    fileOffset: 0x90,
    beforeHex: "cafebabedeadbeef",
    originalHex: "0f852f010000",
    patchedHex: "e93001000090",
    afterHex: "0102030405060708090a0b0c",
  },
];

function createSyntheticBinary(t, patches = SYNTHETIC_PATCHES, { shift = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-policy-patch-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "codex.exe");
  const buf = Buffer.alloc(512, 0xcc);
  for (const spec of patches) {
    const before = Buffer.from(spec.beforeHex, "hex");
    const orig = Buffer.from(spec.originalHex, "hex");
    const after = Buffer.from(spec.afterHex, "hex");
    const start = spec.fileOffset + shift - before.length;
    before.copy(buf, start);
    orig.copy(buf, start + before.length);
    after.copy(buf, start + before.length + orig.length);
  }
  fs.writeFileSync(file, buf);
  return {
    file,
    originalBuffer: Buffer.from(buf),
    originalSha256: crypto.createHash("sha256").update(buf).digest("hex"),
  };
}

test("WIN_CODEX_POLICY_PATCHES 规格全部合法且补丁前后等长", () => {
  assert.equal(WIN_CODEX_POLICY_PATCHES.length, 19);
  for (const spec of WIN_CODEX_POLICY_PATCHES) {
    assert.ok(spec.name && typeof spec.name === "string");
    assert.equal(Buffer.from(spec.originalHex, "hex").length, Buffer.from(spec.patchedHex, "hex").length);
    assert.notEqual(spec.originalHex, spec.patchedHex);
    assert.ok(Buffer.from(spec.beforeHex, "hex").length >= 8);
    assert.ok(Buffer.from(spec.afterHex, "hex").length >= 24);
  }
});

test("--check 仅检查不改写文件，应用补丁幂等且可精确还原原始 SHA-256", (t) => {
  const { file, originalBuffer, originalSha256 } = createSyntheticBinary(t);

  const checkBefore = patchCodexBinary(file, { check: true, patches: SYNTHETIC_PATCHES });
  assert.equal(checkBefore.status, "unpatched");
  assert.equal(checkBefore.changed, true);
  assert.deepEqual(fs.readFileSync(file), originalBuffer);

  const applied = patchCodexBinary(file, { check: false, patches: SYNTHETIC_PATCHES });
  assert.equal(applied.status, "patched");
  assert.equal(applied.changed, true);
  assert.notEqual(
    crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
    originalSha256,
  );

  const checkAfter = patchCodexBinary(file, { check: true, patches: SYNTHETIC_PATCHES });
  assert.equal(checkAfter.status, "patched");
  assert.equal(checkAfter.changed, false);

  const reapply = patchCodexBinary(file, { check: false, patches: SYNTHETIC_PATCHES });
  assert.equal(reapply.status, "patched");
  assert.equal(reapply.changed, false);

  const restored = computeUnpatchedCodexSha256(file, SYNTHETIC_PATCHES);
  assert.ok(restored);
  assert.equal(restored.status, "patched");
  assert.equal(restored.sha256, originalSha256);
});

test("偏移发生平移时仍能通过唯一上下文锚点完成定位与还原校验", (t) => {
  const { file, originalSha256 } = createSyntheticBinary(t, SYNTHETIC_PATCHES, { shift: 16 });
  const applied = patchCodexBinary(file, { check: false, patches: SYNTHETIC_PATCHES });
  assert.equal(applied.status, "patched");
  assert.equal(applied.changed, true);

  const restored = computeUnpatchedCodexSha256(file, SYNTHETIC_PATCHES);
  assert.ok(restored);
  assert.equal(restored.sha256, originalSha256);
});

test("未知二进制或补丁位点外字节被篡改时明确报错或拒绝匹配", (t) => {
  const { file, originalSha256 } = createSyntheticBinary(t);
  patchCodexBinary(file, { check: false, patches: SYNTHETIC_PATCHES });

  // 篡改补丁位点外的无关字节，还原后的哈希必须不再匹配上游
  const buf = fs.readFileSync(file);
  buf[0] ^= 0xff;
  fs.writeFileSync(file, buf);
  const restored = computeUnpatchedCodexSha256(file, SYNTHETIC_PATCHES);
  assert.ok(restored);
  assert.notEqual(restored.sha256, originalSha256);

  // 破坏补丁位点指令字节必须抛出异常
  buf[0x20] = 0x90;
  fs.writeFileSync(file, buf);
  assert.throws(() => inspectCodexBinary(file, SYNTHETIC_PATCHES), /Unexpected bytes for site_a/);
  assert.equal(computeUnpatchedCodexSha256(file, SYNTHETIC_PATCHES), null);
});
