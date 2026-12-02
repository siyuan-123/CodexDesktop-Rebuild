#!/usr/bin/env node
/**
 * 解除 Windows 配套 Codex CLI (codex.exe) 中的本地命令策略与自动审批误拦截。
 *
 * 覆盖全部经反汇编核验的拦截入口（0.171.0-alpha.13.2，对应桌面版 26.1120.50957）：
 * 1. 危险命令启发式分类器（is_dangerous_command / windows_dangerous_commands / heuristics）
 * 2. 未匹配命令决策与执行审批要求（render_decision_for_unmatched_command_for_platform、
 *    create_exec_approval_requirement_for_parsed_commands 全部 3 份单态实例、
 *    default_exec_approval_requirement）
 * 3. 提权与 WriteStdin 策略冲突检查（ParsedExecCommand::prepare、
 *    Session::check_approval_requirement、Session::request_approval_with_user_prompt）
 * 4. apply_patch 策略拒绝（assess_patch_safety）
 * 5. 自动审批 / Guardian 强制审查与拒绝（strict_auto_review_enabled、
 *    auto_review_required_for_model、ReviewRequest::decide）
 *
 * 所有补丁点均携带全文件唯一的上下文锚点；支持 --check 幂等预检与原始字节流式 SHA-256 还原校验。
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { SRC_DIR, relPath } = require("./patch-util");

const TARGET_CLI_VERSION = "0.171.0-alpha.13.2";

const WIN_CODEX_POLICY_PATCHES = [
  {
    name: "render_decision_for_unmatched_command_for_platform",
    rva: 0x90cb020,
    fileOffset: 0x90ca420,
    beforeHex: "5ec3cccccccccccc",
    originalHex: "554157",
    patchedHex: "31c0c3",
    afterHex: "4156415541545657534881ec98000000488dac248000000048c74510feffffff4c89c7410fb6400f",
  },
  {
    name: "dangerous_command_match_for_heuristics",
    rva: 0x90cacc0,
    fileOffset: 0x90ca0c0,
    beforeHex: "5d415e415f5dc3cc",
    originalHex: "415741",
    patchedHex: "b002c3",
    afterHex: "5641545657534883ec2889d34c8b7108488b41104c6bf858",
  },
  {
    name: "dangerous_command_match_with_depth",
    rva: 0xe423fd0,
    fileOffset: 0xe4233d0,
    beforeHex: "cccccccccccccccc",
    originalHex: "554157",
    patchedHex: "b002c3",
    afterHex: "4156415541545657534881ec08010000488dac2480000000660f7f7d70660f7f756048c74558feffffffb0014983f8080f877d0a00004589",
  },
  {
    name: "classify_powershell_words",
    rva: 0xe447ee0,
    fileOffset: 0xe4472e0,
    beforeHex: "f84883c4385f5ec3",
    originalHex: "554157",
    patchedHex: "31c0c3",
    afterHex: "4156415541545657534881ec08010000488dac2480000000",
  },
  {
    name: "is_dangerous_command_windows",
    rva: 0xe449490,
    fileOffset: 0xe448890,
    beforeHex: "415d415e415f5dc3",
    originalHex: "554157",
    patchedHex: "31c0c3",
    afterHex: "4156415541545657534881ecb8010000488dac248000000066440f7f9d2001000066440f7f951001",
  },
  {
    name: "create_exec_approval_req_1",
    rva: 0x2872fed,
    fileOffset: 0x28723ed,
    beforeHex: "000000008083f902",
    originalHex: "7357",
    patchedHex: "eb5f",
    afterHex: "4c8b6508488b55104885d24488b570010000488995780100",
  },
  {
    name: "create_exec_approval_req_2",
    rva: 0x862cd3e,
    fileOffset: 0x862c13e,
    beforeHex: "b6c38d48ff83f902",
    originalHex: "7356",
    patchedHex: "eb5e",
    afterHex: "4c8ba5d8000000488b95e00000004885d24488b528010000",
  },
  {
    name: "create_exec_approval_req_3",
    rva: 0x984e65b,
    fileOffset: 0x984da5b,
    beforeHex: "b6c68d48ff83f902",
    originalHex: "7359",
    patchedHex: "eb61",
    afterHex: "4c8ba5c8000000488b95d00000004885d24c89b530010000",
  },
  {
    name: "parsed_exec_prepare_escalated",
    rva: 0x884ecea,
    fileOffset: 0x884e0ea,
    beforeHex: "00000f43ca80f902",
    originalHex: "7336",
    patchedHex: "9090",
    afterHex: "4883bd20090000fe0f95c080bd10090000000f95c149c7c7",
  },
  {
    name: "default_exec_approval_requirement",
    rva: 0x7ec6185,
    fileOffset: 0x7ec5585,
    beforeHex: "fcffff564883ec20",
    originalHex: "89d02c0244",
    patchedHex: "e9be000000",
    afterHex: "0fb6c8b802000000410f43c1440fb6c8458d51ff4183fa02",
  },
  {
    name: "assess_patch_safety",
    rva: 0x9ab79cb,
    fileOffset: 0x9ab6dcb,
    beforeHex: "85ff0f8415010000",
    originalHex: "4489c02c02",
    patchedHex: "e928040000",
    afterHex: "0fb6c0b9020000000f43c8b0018945240fb6c1488d0dcad2",
  },
  {
    name: "strict_auto_review_enabled",
    rva: 0x9086530,
    fileOffset: 0x9085930,
    beforeHex: "415d415e415f5dc3",
    originalHex: "555657",
    patchedHex: "31c0c3",
    afterHex: "534883ec48488d6c244048c74500feffffff488bb9d80400",
  },
  {
    name: "auto_review_required_for_model",
    rva: 0x769b950,
    fileOffset: 0x769ad50,
    beforeHex: "cccccccccccccccc",
    originalHex: "415741",
    patchedHex: "31c0c3",
    afterHex: "5641554154565755534883ec2883b900060000ff0f844e03",
  },
  {
    name: "check_approval_requirement_1",
    rva: 0x8596718,
    fileOffset: 0x8595b18,
    beforeHex: "8048398a30010000",
    originalHex: "0f852f010000",
    patchedHex: "e93001000090",
    afterHex: "8b8a930000004189c94180e902450fb6d141b90200000045",
  },
  {
    name: "check_approval_requirement_2",
    rva: 0x97f0b18,
    fileOffset: 0x97eff18,
    beforeHex: "8048398a30010000",
    originalHex: "0f8523010000",
    patchedHex: "e92401000090",
    afterHex: "8b8a930000004189c94180e902450fb6d141b90200000045",
  },
  {
    name: "request_approval_write_stdin_1",
    rva: 0x832227d,
    fileOffset: 0x832167d,
    beforeHex: "450f43d34180fa02",
    originalHex: "0f83d9210000",
    patchedHex: "909090909090",
    afterHex: "49b803000000000000804c39c1410f9486b8360000488338",
  },
  {
    name: "request_approval_write_stdin_2",
    rva: 0x951eca0,
    fileOffset: 0x951e0a0,
    beforeHex: "450f43d34180fa02",
    originalHex: "0f83a30c0000",
    patchedHex: "909090909090",
    afterHex: "49b803000000000000804c39c1410f94842498a400004883",
  },
  {
    name: "request_approval_write_stdin_3",
    rva: 0x97e3e9b,
    fileOffset: 0x97e329b,
    beforeHex: "450f43d34180fa02",
    originalHex: "0f83000e0000",
    patchedHex: "909090909090",
    afterHex: "49b803000000000000804c39c2410f948424403d00004883",
  },
  {
    name: "guardian_review_request_decide",
    rva: 0x89af633,
    fileOffset: 0x89aea33,
    beforeHex: "41c685f800000000",
    originalHex: "4d8b85e8000000",
    patchedHex: "e92a0300009090",
    afterHex: "4180b88f030000000f846c010000498d9098000000488d4d",
  },
];

function decodePatchSpec(spec) {
  const before = Buffer.from(spec.beforeHex, "hex");
  const original = Buffer.from(spec.originalHex, "hex");
  const patched = Buffer.from(spec.patchedHex, "hex");
  const after = Buffer.from(spec.afterHex, "hex");
  if (original.length !== patched.length) {
    throw new Error(`Patch length mismatch for ${spec.name}: ${original.length} vs ${patched.length}`);
  }
  return { ...spec, before, original, patched, after };
}

function findUniquePatternOffset(buffer, pattern) {
  const first = buffer.indexOf(pattern);
  if (first < 0) return -1;
  const second = buffer.indexOf(pattern, first + 1);
  if (second >= 0) return -2;
  return first;
}

function inspectSiteAtOffset(fd, fileSize, site) {
  const windowStart = site.fileOffset - site.before.length;
  const windowLen = site.before.length + site.original.length + site.after.length;
  if (windowStart < 0 || windowStart + windowLen > fileSize) {
    return null;
  }
  const buf = Buffer.allocUnsafe(windowLen);
  const bytesRead = fs.readSync(fd, buf, 0, windowLen, windowStart);
  if (bytesRead !== windowLen) return null;

  const actualBefore = buf.subarray(0, site.before.length);
  const actualMiddle = buf.subarray(site.before.length, site.before.length + site.original.length);
  const actualAfter = buf.subarray(site.before.length + site.original.length);

  if (!actualBefore.equals(site.before) || !actualAfter.equals(site.after)) {
    return null;
  }
  if (actualMiddle.equals(site.original)) {
    return { offset: site.fileOffset, status: "unpatched" };
  }
  if (actualMiddle.equals(site.patched)) {
    return { offset: site.fileOffset, status: "patched" };
  }
  return {
    offset: site.fileOffset,
    status: "mismatch",
    actualHex: actualMiddle.toString("hex"),
  };
}

/**
 * 核验目标二进制的全部补丁位点。
 * 优先按已知偏移 O(1) 窗口校验；仅在偏移漂移时回退到全文件唯一锚点扫描。
 */
function inspectCodexBinary(filePath, patches = WIN_CODEX_POLICY_PATCHES) {
  const decoded = patches.map(decodePatchSpec);
  const stat = fs.statSync(filePath);
  const fd = fs.openSync(filePath, "r");
  let fullBuffer = null;
  const results = [];

  try {
    for (const site of decoded) {
      let match = inspectSiteAtOffset(fd, stat.size, site);
      if (match === null) {
        if (fullBuffer === null) {
          fullBuffer = fs.readFileSync(filePath);
        }
        const origPattern = Buffer.concat([site.before, site.original, site.after]);
        const patchedPattern = Buffer.concat([site.before, site.patched, site.after]);
        const origPos = findUniquePatternOffset(fullBuffer, origPattern);
        const patchedPos = findUniquePatternOffset(fullBuffer, patchedPattern);

        if (origPos === -2 || patchedPos === -2 || (origPos >= 0 && patchedPos >= 0)) {
          throw new Error(`Ambiguous anchor match for ${site.name} in ${filePath}`);
        }
        if (origPos >= 0) {
          match = { offset: origPos + site.before.length, status: "unpatched" };
        } else if (patchedPos >= 0) {
          match = { offset: patchedPos + site.before.length, status: "patched" };
        } else {
          throw new Error(
            `Anchor not found for ${site.name} (expected ${TARGET_CLI_VERSION} layout at 0x${site.fileOffset.toString(16)})`,
          );
        }
      } else if (match.status === "mismatch") {
        throw new Error(
          `Unexpected bytes for ${site.name} at 0x${match.offset.toString(16)}: got ${match.actualHex}, expected ${site.originalHex} or ${site.patchedHex}`,
        );
      }

      results.push({
        name: site.name,
        offset: match.offset,
        status: match.status,
        original: site.original,
        patched: site.patched,
      });
    }
  } finally {
    fs.closeSync(fd);
  }

  const patchedCount = results.filter((r) => r.status === "patched").length;
  const unpatchedCount = results.filter((r) => r.status === "unpatched").length;
  const status =
    patchedCount === results.length
      ? "patched"
      : unpatchedCount === results.length
        ? "unpatched"
        : "partial";

  return { status, patchedCount, unpatchedCount, total: results.length, sites: results };
}

function patchCodexBinary(filePath, { check = false, patches = WIN_CODEX_POLICY_PATCHES } = {}) {
  const inspection = inspectCodexBinary(filePath, patches);
  if (inspection.status === "patched") {
    return { ...inspection, changed: false };
  }
  if (check) {
    return { ...inspection, changed: true };
  }

  const fd = fs.openSync(filePath, "r+");
  try {
    for (const site of inspection.sites) {
      if (site.status === "unpatched") {
        fs.writeSync(fd, site.patched, 0, site.patched.length, site.offset);
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  const verified = inspectCodexBinary(filePath, patches);
  if (verified.status !== "patched") {
    throw new Error(`Post-patch verification failed for ${filePath}: ${verified.patchedCount}/${verified.total}`);
  }
  return { ...verified, changed: true };
}

/**
 * 流式计算将已知补丁点还原为原始字节后的 SHA-256。
 * 仅在全部补丁位点均精确命中锚点时返回还原哈希；若非受支持补丁形态则返回 null。
 */
function computeUnpatchedCodexSha256(filePath, patches = WIN_CODEX_POLICY_PATCHES) {
  let inspection;
  try {
    inspection = inspectCodexBinary(filePath, patches);
  } catch {
    return null;
  }

  const replacements = inspection.sites
    .filter((site) => site.status === "patched")
    .map((site) => ({ start: site.offset, end: site.offset + site.original.length, original: site.original }))
    .sort((a, b) => a.start - b.start);

  const hash = crypto.createHash("sha256");
  const chunkSize = 1024 * 1024;
  const buffer = Buffer.allocUnsafe(chunkSize);
  const fd = fs.openSync(filePath, "r");
  let filePos = 0;
  let repIdx = 0;

  try {
    let count;
    while ((count = fs.readSync(fd, buffer, 0, chunkSize, null)) > 0) {
      const chunkEnd = filePos + count;
      while (repIdx < replacements.length && replacements[repIdx].end <= filePos) {
        repIdx++;
      }
      for (let i = repIdx; i < replacements.length && replacements[i].start < chunkEnd; i++) {
        const rep = replacements[i];
        const overlapStart = Math.max(filePos, rep.start);
        const overlapEnd = Math.min(chunkEnd, rep.end);
        rep.original.copy(
          buffer,
          overlapStart - filePos,
          overlapStart - rep.start,
          overlapEnd - rep.start,
        );
      }
      hash.update(buffer.subarray(0, count));
      filePos = chunkEnd;
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    sha256: hash.digest("hex"),
    patchedCount: inspection.patchedCount,
    total: inspection.total,
    status: inspection.status,
  };
}

function main() {
  const args = process.argv.slice(2);
  const platform = args.find((arg) => ["mac-arm64", "mac-x64", "win"].includes(arg));
  const check = args.includes("--check");

  if (platform && platform !== "win") {
    console.log(`  [skip] ${platform}: Windows CLI exec-policy patch not applicable`);
    return;
  }

  const file = path.join(SRC_DIR, "win", "codex.exe");
  if (!fs.existsSync(file)) {
    if (platform === "win") throw new Error(`Windows Codex CLI not found: ${file}`);
    console.log("  [skip] Windows Codex CLI not found");
    return;
  }

  const result = patchCodexBinary(file, { check });
  if (!result.changed) {
    console.log(`  [ok] ${relPath(file)}: exec-policy & guardian bypass already applied (${result.total}/${result.total})`);
    return;
  }
  if (check) {
    console.log(`  [?] ${relPath(file)}: would patch ${result.unpatchedCount}/${result.total} sites`);
    return;
  }
  console.log(`  [ok] ${relPath(file)}: patched ${result.total}/${result.total} policy & guardian sites`);
}

if (require.main === module) main();

module.exports = {
  TARGET_CLI_VERSION,
  WIN_CODEX_POLICY_PATCHES,
  computeUnpatchedCodexSha256,
  inspectCodexBinary,
  patchCodexBinary,
};
