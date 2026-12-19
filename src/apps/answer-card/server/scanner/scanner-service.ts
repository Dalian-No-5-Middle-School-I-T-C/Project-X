import { correctionPageRevision, storeCorrectionPage } from "../../../../server/services/scanCorrection";
import path from "node:path";
import { mkdir, unlink } from "node:fs/promises";
import { dataDir } from "../storage";
import {
  createSession, createScanRecord, getSession, getScanRecord, listScanRecords,
  updateScanOcrResult, updateScanQuality, updateSessionStatus,
  incrementPageCount, upsertRecognitionResult, recordSessionRecognitionVersions
} from "../database/scan-store";
import { cardFingerprint, gradingVersion, layoutFingerprint } from "../../../../shared/cardVersion";
import type { ScanProgressEvent, ScanSessionConfig } from "./scanner-types";
import { markSessionTerminal } from "./sessionWarnings";
import { beginScanWorker, endScanWorker } from "./scanWorkers";
import { listSources, scan } from "./twain-bridge";
import { recognizeAnswerCard } from "../recognition";
import { enqueueScannerSubmission, invalidateScanRecognitionInQueue } from "../../../../server/services/scannerSubmissions";
import { gradeCombinedRecognition } from "../../../../shared/grading";
import type { CombinedRecognitionResult } from "../../../../shared/types";
import { getMysqlDb } from "../../../../server/db";
import { persistAnswerBlockCrops, relocateUploadedCropsToStorage, retireSupersededCropImages } from "../../../../server/services/AnswerBlockCropService";
import { findCardForLayout, prepareCardLayoutById } from "../card-layout";
import { parseRecognitionDpi } from "../helpers";
import { mapScanPageToLayout, applyScanStudentId, assignScanRecordPageNums } from "../../../../shared/scanPages";
import { verifyDeliveredScanDpi } from "../../../../shared/scanDeliveredDpi";
import { layoutNeedsRedPenScoring, redPenPageOutcome, resolveScanColorMode, colorModeUpgradeNotice, redPenMissNotice } from "../../../../shared/scanRedPenScore";

export { listSources };

export function scansDir(cardId: string): string {
  return path.join(dataDir, "scans", cardId);
}

async function createRecognitionCropTempDir(cardId: string, recordId: string): Promise<string> {
  const dir = path.join(dataDir, "recognition", "crop-temp", cardId, recordId);
  await mkdir(dir, { recursive: true });
  return dir;
}

export type ProgressHandler = (event: ScanProgressEvent) => void;

export { mapScanPageToLayout } from "../../../../shared/scanPages";
export type ScanPageMapping = ReturnType<typeof mapScanPageToLayout>;

/** 创建扫描会话并立即返回 sessionId（POST /scan 先调它拿 id 提前返回 202） */
export async function createScanSession(config: ScanSessionConfig): Promise<string> {
  const prepared = await prepareCardLayoutById(config.cardId);
  if (!prepared) {
    throw new Error("答题卡不存在，无法开始扫描");
  }
  const session = await createSession(config.cardId, config.sessionName, {
    dpi: config.dpi,
    duplex: config.duplex,
    // ③（issue #331）：会话行记的是**实际会送进扫描仪**的色彩模式。写用户当时的选择会让事后
    // 取证与识别器拿到的图对不上，而含红笔分数格的卡在这里已被强制改为彩色。
    colorMode: resolveScanColorMode(config.colorMode, layoutNeedsRedPenScoring(prepared.layout.pages)).colorMode,
    paperSize: config.paperSize,
    identityMode: config.identityMode
  });
  return session.id;
}

/**
 * B13 的页号换算见 shared/scanPages.ts:assignScanRecordPageNums（纯函数，便于单测）。
 * 落库页号必须同时满足「跨扫描进程按会话累计」与「正反两面共享纸张号」两条约束，
 * 任一条写反都会分别表现为「100 张塌缩成 1 组」与「双面卷正反面被拆散」。
 */
/** Full scan + OCR workflow（后台运行；sessionId 由 createScanSession 预先创建） */
export async function runScanSession(
  sessionId: string,
  config: ScanSessionConfig,
  onProgress: ProgressHandler
): Promise<string> {
  const prepared = await prepareCardLayoutById(config.cardId);
  if (!prepared) {
    throw new Error("答题卡不存在，无法开始扫描");
  }
  const card = prepared.card;
  const outputDir = scansDir(config.cardId);
  await mkdir(outputDir, { recursive: true });

  // 取消接口先写 cancelled，落页与识别仍在这个 worker 里继续；后处理页据此判断是否已收尾。
  beginScanWorker(sessionId);
  try {
    // 竞态防线 1：createScanSession 返回 202 后用户可能立即取消（此时子进程尚未注册），
    // 若取消已写入 cancelled，这里必须退出而不是把状态覆盖回 scanning
    const preScan = await getSession(sessionId);
    if (preScan?.status === "cancelled") {
      return sessionId;
    }
    await updateSessionStatus(sessionId, "scanning");
    onProgress({ sessionId, type: "scanning", message: "正在连接扫描仪..." });

    const filePrefix = `session_${sessionId}`;
    // ③（issue #331）：识别器只能在彩色像素里做红笔门控，三处 colorMode 缺省又都是 gray，
    // 所以「忘切彩色」的批次会整批把红笔分数读成 0。卡面既然有分数格，这里就不把决定权留给现场。
    const colorMode = resolveScanColorMode(
      config.colorMode,
      layoutNeedsRedPenScoring(prepared.layout.pages)
    );
    if (colorMode.upgraded) {
      onProgress({ sessionId, type: "warning", message: colorModeUpgradeNotice(config.colorMode) });
    }
    const scanConfig = {
      sourceName: config.sourceName,
      dpi: config.dpi,
      duplex: config.duplex,
      colorMode: colorMode.colorMode,
      paperSize: config.paperSize,
      outputDir,
      filePrefix,
      maxPages: config.maxPages || 0,
      showUi: config.showUi,
      // 等纸空闲超时：路由层已把它规范化为恒定正数（默认 PAGE_TIMEOUT_DEFAULT_MS=60s），
      // 因此这里总要透传——随包预编译 exe 的内部默认值仍是 15s，不传就等于没改。
      // 厚纸/慢速 ADF 进纸间隔可能超过更短超时，若不透传就会出现「扫了一半提前收尾」。
      pageTimeoutMs: config.pageTimeoutMs
    };

    const result = await scan(scanConfig, sessionId);

    if (!result.pages || result.pages.length === 0) {
      throw new Error(result.message || "扫描未产生任何页面");
    }

    const isSingleSided = card.sided === "single";
    const filteredPages = isSingleSided
      ? result.pages.filter((page) => page.side === "front")
      : result.pages;

    if (filteredPages.length === 0) {
      throw new Error("扫描结果中没有任何正面页面");
    }

    const recordIds: string[] = [];
    // B13：page_num 必须按「会话内累计**纸张序号**」落库，而不是直接用 native 的 page。
    // native 的 page 是「单次进程内」递增（twain_controller.cpp 里 int pageNum=0 起），
    // 每次重启扫描都是新进程、必然从 1 重来；若原样落库，mapScanPageToLayout 的
    // groupIndex = floor((page_num-1)/sheetsPerStudent) 会把所有页都算成第 0 组，
    // 表现为「扫进 100 张只显示 1 份答题卡」。
    //
    // 但累计的单位是**纸**，不是**张图**：ScanPage.page 是物理纸张号，同一张纸的正反两面
    // 共享同一个 page（twain_controller.cpp:473 与 :513 写的是同一个 pageNum），
    // mapScanPageToLayout 也按「physicalPage + side」还原布局页与正反面
    // （src/shared/scanPages.ts:17 「TWAIN pageNum identifies a physical sheet: its front
    // and back share the number」）。若按图片下标递增，两份双面卷的分组会从 [0,0,1,1]
    // 变成 [0,1,2,3]：正反面被拆到相邻两张「纸」上，首页学号继承与完整性校验随之失效。
    // 故偏移量取「本会话已落库的最大纸张号」，同一批内沿用 native 的 page 不变。
    const existingRecords = await listScanRecords(sessionId);
    const sheetOffset = existingRecords.reduce((max, record) => Math.max(max, Number(record.page_num) || 0), 0);
    const sidesPerSheet = isSingleSided ? 1 : 2;
    const pageNums = assignScanRecordPageNums(filteredPages, { sheetOffset, sidesPerSheet });
    for (const [index, page] of filteredPages.entries()) {
      const cumulativePageNum = pageNums[index];
      const record = await createScanRecord({
        sessionId, cardId: config.cardId,
        imagePath: page.path, pageNum: cumulativePageNum,
        side: page.side as "front" | "back"
      });
      recordIds.push(record.id);
      await incrementPageCount(sessionId);

      onProgress({
        sessionId, type: "page_done",
        recordId: record.id, pageNum: cumulativePageNum, side: page.side,
        totalPages: filteredPages.length
      });
    }

    if (isSingleSided && result.pages.length > filteredPages.length) {
      const skipped = result.pages.length - filteredPages.length;
      onProgress({
        sessionId, type: "scanning",
        message: `（单面答题卡：已跳过 ${skipped} 张背面）`
      });
    }

    // 诊断检查点：本会话扫描结束的权威记录（页数/DPI/纸型），进 main.log 便于实机取证
    // ①（issue #331）设定 DPI 是否真生效：优先用桥接回报的 dpi_x/dpi_y，老 exe 没有这两个
    // 字段时退回按出图像素尺寸反查，两种来源都能在现网随包 exe 上给出「实际约 200dpi」的结论。
    const dpiVerdict = verifyDeliveredScanDpi(result.pages, { dpi: config.dpi, paperSize: config.paperSize });
    console.log(`[checkpoint] scan session=${sessionId} card=${config.cardId} pages=${filteredPages.length} dpi=${config.dpi} deliveredDpi=${dpiVerdict.deliveredDpi ?? "unknown"}(${dpiVerdict.status},${dpiVerdict.source ?? "n/a"},axes=${dpiVerdict.deliveredDpiX ?? "?"}x${dpiVerdict.deliveredDpiY ?? "?"},samples=${dpiVerdict.samplePages}) duplex=${config.duplex} size=${config.paperSize} colorMode=${colorMode.colorMode}${colorMode.upgraded ? "(forced)" : ""}`);
    if (dpiVerdict.status === "mismatch" && dpiVerdict.message) {
      onProgress({ sessionId, type: "warning", message: dpiVerdict.message });
    }
    // 页面落库后不置 completed：OCR 是流水线的一部分，全部完成才算终态。
    // 否则 OCR 阶段取消会被"已 completed"拒绝、SSE 补发也会提前发 done
    onProgress({
      sessionId, type: "ocr_start",
      message: "正在识别答题卡...", totalPages: recordIds.length
    });

    await runOcrOnSession(sessionId, config.cardId, onProgress);

    // 竞态防线 2：OCR 期间被取消则不再写 completed
    const postScan = await getSession(sessionId);
    if (postScan?.status === "cancelled") {
      return sessionId;
    }
    if (result.status === "error") {
      throw new Error(result.message || "扫描中途失败，已扫描的页面已保留");
    }
    // 终态写入走 markSessionTerminal：内部先把这条会话排队的告警写完，再让状态变成 completed。
    // 反过来（先写终态、告警还在异步队列里）会让恰在此刻重连的订阅读到旧 warnings_json 就关流。
    if (!await markSessionTerminal(sessionId, "completed")) return sessionId;

    onProgress({
      sessionId, type: "done",
      message: `扫描完成，共 ${recordIds.length} 张`
    });

    return sessionId;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // 主动取消（cancel 接口已把状态标记为 cancelled）：不覆盖为 error 也不向上抛，
    // 避免 POST 处理器把主动取消当失败打 error 日志
    const current = await getSession(sessionId);
    if (current?.status === "cancelled") {
      return sessionId;
    }
    if (!await markSessionTerminal(sessionId, "error", msg)) return sessionId;
    onProgress({ sessionId, type: "error", message: msg });
    throw error;
  } finally {
    endScanWorker(sessionId);
  }
}

/** Run OCR recognition on all scan records in a session */
export async function runOcrOnSession(
  sessionId: string,
  cardId: string,
  onProgress: ProgressHandler,
  retry?: { recordIds: Set<string>; studentId?: string },
  recognize: typeof recognizeAnswerCard = recognizeAnswerCard,
): Promise<void> {
  const records = (await listScanRecords(sessionId))
    .filter(r => !retry || retry.recordIds.has(r.id))
    .sort((a, b) => a.page_num - b.page_num || (a.side === b.side ? 0 : a.side === "front" ? -1 : 1));
  const prepared = await enqueueScannerSubmission(() => prepareCardLayoutById(cardId));
  if (!prepared) {
    throw new Error("答题卡不存在，无法识别扫描结果");
  }
  const { card, layout, layoutPath: currentLayoutPath } = prepared;
  // 识别用的就是这一版卡。补传若改报「现在库里的卡」，版本守卫会把旧版面识别当成新版放行。
  // 只重识别单张失败卷时不改写整批会话的版式与版本来源：改版后重试 1 张纸不能把同批
  // 其余未重识别的卷子一起标成新版；未重识别的旧页仍由入库前的逐页核验拦截。
  if (!retry?.recordIds) {
    await enqueueScannerSubmission(() => recordSessionRecognitionVersions(sessionId, {
      cardVersion: cardFingerprint(card), layoutFingerprint: layoutFingerprint(card), gradingVersion: gradingVersion(card),
    }));
  }
  const session = await getSession(sessionId);
  const studentIdsByGroup = new Map<number, string>();
  // ③（issue #331）：整批一张红笔分数都没读到，说明色彩模式或笔迹出了问题，
  // 但识别器只会安静地把每题记成 0 分——这里把它变成一条照得做的提示。
  const needsRedPen = layoutNeedsRedPenScoring(layout.pages);
  let redPenPages = 0;
  let redMarkPages = 0;
  let redRejectedPages = 0;

  const recordGroups = new Map<number, typeof records>();
  for (const record of records) {
    const { groupIndex } = mapScanPageToLayout(record.page_num, record.side, layout.pages.length, card.sided);
    const group = recordGroups.get(groupIndex) ?? [];
    group.push(record);
    recordGroups.set(groupIndex, group);
  }
  for (const group of recordGroups.values()) {
    // Keep all sides of one card ordered with human corrections, then let other
    // submissions run before recognizing the next student's card.
    await enqueueScannerSubmission(async () => {
      for (const listedRecord of group) {
        const record = await getScanRecord(listedRecord.id);
        if (!record || record.session_id !== sessionId || !record.image_path) continue;
        const currentCard = await findCardForLayout(cardId);
        if (!currentCard || layoutFingerprint(currentCard) !== layoutFingerprint(card)) throw new Error("识别期间答题卡版式已变化，请重新识别");
        const { groupIndex, layoutPage, unusedSide } = mapScanPageToLayout(
          record.page_num,
          record.side,
          layout.pages.length,
          card.sided
        );

        if (unusedSide) {
          await updateScanOcrResult(record.id, studentIdsByGroup.get(groupIndex) ?? null, null, "done", "已跳过未使用的空白背面");
          onProgress({
            sessionId,
            type: "ocr_page_done",
            recordId: record.id,
            pageNum: record.page_num,
            side: record.side,
            studentId: studentIdsByGroup.get(groupIndex) ?? null,
            message: "已跳过未使用的空白背面"
          });
          continue;
        }

        let invalidated = false;
        try {
          // Invalidate before retry: a failed new attempt must not expose old grades/crops.
          await invalidateScanRecognitionInQueue(sessionId, record.id);
          invalidated = true;
          const recognition = (await recognize({
            identityMode: session?.identity_mode ?? "strict",
            imagePath: record.image_path,
            layoutPath: currentLayoutPath,
            pageNumber: layoutPage,
            // 安全（#24）：会话里可能是修复前落库的超大 DPI，识别前统一夹紧。
            dpi: parseRecognitionDpi(session?.dpi),
            cropsDir: await createRecognitionCropTempDir(cardId, record.id)
          })) as CombinedRecognitionResult;

          // 分母只数「本页自己有分数格」且「格子真被采样过」的记录：needsRedPen 是整卡判定，
          // 纯客观题页的 subjectiveQuestions 恒为空，跟着整卡计数会把「分数页不在这批里」说成
          // 「一张都没读到」；而二维码/定位点失败时识别器提前返回 status:"failed"，格子一张没看过，
          // 那种批次的故障是该页识别失败（已按页报出），再说红笔读不到会把排查带去笔迹和色彩模式。
          const redPenOutcome = redPenPageOutcome(layout.pages[layoutPage - 1], recognition);
          if (redPenOutcome !== "ignored") {
            redPenPages += 1;
            if (redPenOutcome === "accepted") redMarkPages += 1;
            if (redPenOutcome === "rejected") redRejectedPages += 1;
          }

          await getMysqlDb().run("UPDATE twain_scan_records SET identity_json = ? WHERE id = ?", JSON.stringify(recognition.identity), record.id);
          const recognizedStudentId = retry?.studentId ?? (recognition.studentId?.status === "ok" ? recognition.studentId.value : null);
          if (retry?.studentId) applyScanStudentId(recognition, retry.studentId);
          // 安全 R34：兼容模式（无二维码）没有可校验页序的身份信息，分组完全依赖物理页序，
          // 而学号填涂区只在布局第 1 页生成（layout.ts 只对 page 1 调 layoutStudentArea）。
          // 若允许任意页把学号写进分组表，缺页/乱序/ADF 双进纸造成的错位就会让后一份答卷
          // 静默继承前一名学生的学号。因此兼容模式下只有第 1 页能为本组定学号；
          // 其它页即使读到了学号也只记在自己名下（进而在汇总时暴露为「学号不一致」），
          // 人工订正（retry.studentId）不受此限。
          const legacyIdentity = (session?.identity_mode ?? "strict") === "legacy";
          const maySeedGroupStudentId = !legacyIdentity || layoutPage === 1 || Boolean(retry?.studentId);
          if (recognizedStudentId && maySeedGroupStudentId) {
            studentIdsByGroup.set(groupIndex, recognizedStudentId);
          } else if (recognizedStudentId && legacyIdentity) {
            console.warn(
              `[checkpoint] ocr session=${sessionId} record=${record.id} page=${record.page_num} side=${record.side} ` +
                `第 ${layoutPage} 页读到学号 ${recognizedStudentId}，但兼容模式只认第 1 页的学号，未写入分组（疑似缺页/乱序/双进纸）`,
            );
          }
          const inheritedStudentId = studentIdsByGroup.get(groupIndex) ?? null;
          const studentId = recognizedStudentId ?? inheritedStudentId;
          const inherited = !recognizedStudentId && Boolean(inheritedStudentId);
          if (inherited) {
            applyScanStudentId(recognition, inheritedStudentId!, true);
          }
          const studentConf = recognizedStudentId ? 0.9 : inherited ? 0.9 : 0.0;
          // Write correction geometry before OCR metadata so human edits can proceed while
          // recognition rows are still in flight (scanner-retry-concurrency regression).
          if (card) await storeCorrectionPage(card, "twain_scan_record", record.id, recognition);
          const ocrStatus = recognition.status === "ok" ? "done" : recognition.status === "failed" ? "failed" : "review";

          // 诊断检查点：每页识别结果摘要（考号是否读到/识别状态/失败原因），进 main.log 便于实机取证
          const objectiveHits = Array.isArray(recognition.questions) ? recognition.questions.length : -1;
          console.log(`[checkpoint] ocr session=${sessionId} record=${record.id} page=${record.page_num} side=${record.side} studentId=${recognizedStudentId ?? "none"} conf=${studentConf} status=${ocrStatus} objectiveHits=${objectiveHits}${recognition.message ? ` msg=${recognition.message}` : ""}`);

          await updateScanOcrResult(record.id, studentId, studentConf,
            ocrStatus as "done" | "failed" | "review", recognition.message);

          if (card && recognition.status !== "failed") {
            try {
              const graded = gradeCombinedRecognition(card, record.image_path, recognition);
              await upsertRecognitionResult({
                scanRecordId: record.id,
                objectiveJson: JSON.stringify(recognition.questions),
                subjectiveJson: JSON.stringify(recognition.subjectiveQuestions ?? []),
                totalScore: graded.totalScore,
                maxScore: graded.totalMaxScore,
                gradeStatus: "done"
              });
            } catch (gradeError) {
              console.error(`[Scanner] Grading failed for record ${record.id}:`, gradeError);
              await upsertRecognitionResult({
                scanRecordId: record.id,
                objectiveJson: JSON.stringify(recognition.questions),
                subjectiveJson: JSON.stringify(recognition.subjectiveQuestions ?? []),
                gradeStatus: "pending"
              });
            }
          }

          let stagedCropPaths: string[] = [];
          try {
            const rawCrops = recognition.status === "failed" ? [] : recognition.blockCrops ?? [];
            let cropsToPersist = rawCrops;
            if (rawCrops.length > 0) {
              const relocated = await relocateUploadedCropsToStorage({
                cardId,
                sourceType: "twain_scan_record",
                sourceRecordId: record.id,
              }, rawCrops);
              stagedCropPaths = relocated.paths;
              cropsToPersist = relocated.crops;
            }
            const db = getMysqlDb();
            const saved = await db.transaction(async (tx) => {
              const correctionRevision = card
                ? await correctionPageRevision("twain_scan_record", record.id, tx)
                : null;
              return persistAnswerBlockCrops({
                cardId,
                studentNumber: studentId,
                sourceType: "twain_scan_record",
                sourceRecordId: record.id,
                correctionRevision,
                crops: cropsToPersist,
                skipFileMoves: true,
              }, tx);
            });
            await retireSupersededCropImages(saved.retireImagePaths ?? []);
          } catch (cropError) {
            await Promise.all(stagedCropPaths.map((filePath) => unlink(filePath).catch(() => {})));
            console.error(`[Scanner] Block crop persistence failed for record ${record.id}:`, cropError);
          }

          if (recognition.quality?.overallScore !== undefined) {
            await updateScanQuality(record.id, recognition.quality.overallScore as number);
          }

          onProgress({
            sessionId, type: "ocr_page_done",
            recordId: record.id, pageNum: record.page_num, side: record.side,
            studentId, studentConf, ocrStatus, message: recognition.message
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (invalidated) await updateScanOcrResult(record.id, null, null, "failed", msg);

          onProgress({
            sessionId, type: "ocr_page_done",
            recordId: record.id, pageNum: record.page_num, side: record.side,
            studentId: null, ocrStatus: "failed", message: msg
          });
        }
      }
    });
  }

  const missNotice = redPenMissNotice({
    needsRedPen,
    colorMode: session?.color_mode,
    pageCount: redPenPages,
    pagesWithRedMark: redMarkPages,
    pagesWithRejectedRed: redRejectedPages
  });
  if (missNotice) {
    console.warn(`[checkpoint] ocr session=${sessionId} card=${cardId} redScoreCells=0/${redPenPages} rejected=${redRejectedPages} colorMode=${session?.color_mode ?? "unknown"}`);
    onProgress({ sessionId, type: "warning", message: missNotice });
  }

  onProgress({ sessionId, type: "ocr_done", message: "识别完成" });
}

/** Get scan records with their recognized student IDs for a card */
export async function getCardScansWithStudents(cardId: string) {
  const { listScansForCard } = await import("../database/scan-store");
  return listScansForCard(cardId);
}
