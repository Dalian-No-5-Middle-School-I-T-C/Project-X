import { correctionPageRevision, storeCorrectionPage } from "../../../../server/services/scanCorrection";
import path from "node:path";
import { mkdir, readdir, unlink } from "node:fs/promises";
import { dataDir } from "../storage";
import {
  createSession, createScanRecordAtomic, getSession, getScanRecord, listScanRecords,
  getNextPendingScanRecord,
  updateScanOcrResult, updateScanQuality, transitionPendingToScanning, failUnfinishedScanRecords,
  upsertRecognitionResult, rememberSessionVersions, recordSessionRecognitionVersions,
  type ScanRecord
} from "../database/scan-store";
import { cardFingerprint, gradingVersion, layoutFingerprint } from "../../../../shared/cardVersion";
import type { LiveObjectiveAnswerSummary, ScanPage, ScanProgressEvent, ScanSessionConfig } from "./scanner-types";
import { markSessionTerminal } from "./sessionWarnings";
import { beginScanWorker, endScanWorker } from "./scanWorkers";
import { isCancelRequested, listSources, scan } from "./twain-bridge";
import { recognizeAnswerCard } from "../recognition";
import { enqueueScannerSubmission, invalidateScanRecognitionInQueue } from "../../../../server/services/scannerSubmissions";
import { computePageScopedGrade } from "../../../../shared/grading";
import type { CombinedRecognitionResult } from "../../../../shared/types";
import { getMysqlDb } from "../../../../server/db";
import { persistAnswerBlockCrops, relocateUploadedCropsToStorage, retireSupersededCropImages } from "../../../../server/services/AnswerBlockCropService";
import { findCardForLayout, prepareCardLayoutById } from "../card-layout";
import { parseRecognitionDpi } from "../helpers";
import { mapScanPageToLayout, applyScanStudentId } from "../../../../shared/scanPages";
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

function buildLiveObjectiveAnswers(
  questions: CombinedRecognitionResult["questions"] | undefined
): LiveObjectiveAnswerSummary[] | undefined {
  if (!Array.isArray(questions) || questions.length === 0) return undefined;
  return questions
    .slice()
    .sort((a, b) => a.questionNumber - b.questionNumber)
    .map((q) => ({
      q: q.questionNumber,
      a: Array.isArray(q.selectedOptions) && q.selectedOptions.length > 0
        ? q.selectedOptions.join("")
        : "-"
    }));
}

/**
 * 首次流式 OCR 与 /retry 重识别共用的单页识别原子提交事务：
 * 在同一事务内更新 twain_scan_records（含 identity_json 与可空 scan_quality）、
 * scan_correction_pages 与 twain_recognition_results，
 * 防止中途异常或进程中断留下部分写入状态或残留旧质量分。
 */
export async function commitPageOcrTransaction(params: {
  recordId: string;
  studentId: string | null;
  studentConf: number | null;
  ocrStatus: "done" | "failed" | "review";
  ocrError?: string;
  card: NonNullable<Awaited<ReturnType<typeof prepareCardLayoutById>>>["card"] | null;
  recognition: CombinedRecognitionResult;
  pageGrade: ReturnType<typeof computePageScopedGrade> | null;
  scanQuality: number | null;
}): Promise<void> {
  const { recordId, studentId, studentConf, ocrStatus, ocrError, card, recognition, pageGrade, scanQuality } = params;
  await getMysqlDb().transaction(async (tx) => {
    await tx.run(
      "UPDATE twain_scan_records SET identity_json = ? WHERE id = ?",
      JSON.stringify(recognition.identity),
      recordId
    );
    if (card) {
      await storeCorrectionPage(card, "twain_scan_record", recordId, recognition, tx);
    }
    await updateScanOcrResult(recordId, studentId, studentConf, ocrStatus, ocrError, tx);
    if (card && recognition.status !== "failed") {
      if (pageGrade) {
        await upsertRecognitionResult({
          scanRecordId: recordId,
          objectiveJson: JSON.stringify(recognition.questions),
          subjectiveJson: JSON.stringify(recognition.subjectiveQuestions ?? []),
          totalScore: pageGrade.totalScore,
          maxScore: pageGrade.maxScore,
          gradeStatus: "done"
        }, tx);
      } else {
        await upsertRecognitionResult({
          scanRecordId: recordId,
          objectiveJson: JSON.stringify(recognition.questions),
          subjectiveJson: JSON.stringify(recognition.subjectiveQuestions ?? []),
          gradeStatus: "pending"
        }, tx);
      }
    }
    await updateScanQuality(recordId, scanQuality, tx);
  });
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
    examId: config.examId,
    examOrigin: config.examOrigin,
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
 * Full streaming scan + bounded background OCR workflow（后台运行；sessionId 由 createScanSession 预先创建）。
 *
 * #390 + #392 流式管道：
 * - 新版 scanner-bridge 每落盘一页（先写 .part 再原子改名）就在 stderr 刷出 `[ScannerBridge][PAGE_SAVED]`，
 *   这里收到后立即落库、推送 `page_done`（前端实时出图）并将该页推入 FIFO 后台识别队列（并发=1，
 *   兼顾 32 位扫描端内存上限与同卷正反面学号继承顺序）。
 * - 外部识别子进程在 `enqueueScannerSubmission` 之外执行，不阻塞后续 `page_done` 落库；
 *   所有 SQLite 写入与事务（建记录、写识别结果、订正快照、切图落库）均串行经过 `enqueueScannerSubmission`。
 * - 兼容旧版未输出 `[PAGE_SAVED]` 的桥接二进制：扫描进程结束后统一补入未流式处理的 `result.pages`。
 */
export async function runScanSession(
  sessionId: string,
  config: ScanSessionConfig,
  onProgress: ProgressHandler,
  recognize: typeof recognizeAnswerCard = recognizeAnswerCard
): Promise<string> {
  // 审查 P2-2：把 beginScanWorker 与布局/输出目录准备纳入统一 try/catch/finally，
  // 防止启动准备失败把已返回 202 的会话永久留在 pending 状态。
  beginScanWorker(sessionId);

  let ingestChain: Promise<void> = Promise.resolve();
  let ocrWorkerPromise: Promise<void> | null = null;
  let stopAcceptingNewOcr = false;
  let reconcileDiskPagesOnAbort: (() => Promise<void>) | null = null;

  const waitForOcrDrain = async (): Promise<void> => {
    while (ocrWorkerPromise) {
      await ocrWorkerPromise;
    }
  };

  try {
    const prepared = await enqueueScannerSubmission(() => prepareCardLayoutById(config.cardId));
    if (!prepared) {
      throw new Error("答题卡不存在，无法开始扫描");
    }
    const { card, layout, layoutPath: currentLayoutPath } = prepared;
    const initialCardVersion = cardFingerprint(card);
    const outputDir = scansDir(config.cardId);
    await mkdir(outputDir, { recursive: true });

    // 竞态防线 1（审查 P1-4）：把版本落库与 pending → scanning 条件迁移合并进同一串行槽位，
    // 禁止先查后无条件 updateSessionStatus('scanning')，避免覆盖已落库的 cancelled 终态。
    const started = await enqueueScannerSubmission(async () => {
      if (isCancelRequested(sessionId)) return { ok: false as const, session: await getSession(sessionId) };
      const preScan = await getSession(sessionId);
      if (!preScan || preScan.status !== "pending") {
        return { ok: false as const, session: preScan };
      }
      await rememberSessionVersions(sessionId, {
        cardVersion: initialCardVersion, layoutFingerprint: layoutFingerprint(card), gradingVersion: gradingVersion(card),
      });
      const transitioned = await transitionPendingToScanning(sessionId);
      return { ok: transitioned, session: preScan };
    });
    if (!started.ok) {
      return sessionId;
    }
    const preScan = started.session;
    onProgress({ sessionId, type: "scanning", message: "正在连接扫描仪..." });

    const filePrefix = `session_${sessionId}`;
    // ③（issue #331）：识别器只能在彩色像素里做红笔门控，三处 colorMode 缺省又都是 gray，
    // 所以「忘切彩色」的批次会整批把红笔分数读成 0。卡面既然有分数格，这里就不把决定权留给现场。
    const colorMode = resolveScanColorMode(
      config.colorMode,
      layoutNeedsRedPenScoring(layout.pages)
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

    const existingRecords = await enqueueScannerSubmission(() => listScanRecords(sessionId));
    const sheetOffset = existingRecords.reduce((max, record) => Math.max(max, Number(record.page_num) || 0), 0);
    const isSingleSided = card.sided === "single";
    const sidesPerSheet = isSingleSided ? 1 : 2;
    const totalLayoutPages = layout.pages.length;
    const sheetsPerStudent = Math.max(1, Math.ceil(totalLayoutPages / sidesPerSheet));
    const identityMode = config.identityMode ?? preScan?.identity_mode ?? "strict";
    const effectiveDpi = parseRecognitionDpi(config.dpi);
    const needsRedPen = layoutNeedsRedPenScoring(layout.pages);

    const streamedKeys = new Set<string>();
    const allBridgePages: ScanPage[] = [];
    const recordIds: string[] = [];
    const studentIdsByGroup = new Map<number, string>();
    let acceptedIndex = 0;
    let skippedBackCount = 0;
    let scannedCount = 0;
    let recognizedCount = 0;
    let failedCount = 0;
    let ocrStarted = false;
    let redPenPages = 0;
    let redMarkPages = 0;
    let redRejectedPages = 0;
    let ocrFatalError: Error | null = null;

    const pageKey = (p: ScanPage) => `${path.resolve(p.path).toLowerCase()}|${p.page}|${p.side}`;

    const isSessionCancelled = async (): Promise<boolean> => {
      if (isCancelRequested(sessionId)) return true;
      const current = await getSession(sessionId);
      return current?.status === "cancelled";
    };

    const processSingleStreamingOcr = async (listedRecord: ScanRecord): Promise<void> => {
      if (stopAcceptingNewOcr || ocrFatalError || await isSessionCancelled()) return;

      const prep = await enqueueScannerSubmission(async () => {
        const record = await getScanRecord(listedRecord.id);
        if (!record || record.session_id !== sessionId || !record.image_path) {
          return { kind: "skip" as const };
        }
        const currentCard = await findCardForLayout(config.cardId);
        if (!currentCard || cardFingerprint(currentCard) !== initialCardVersion) {
          throw new Error("识别期间答题卡版本已变化，请重新识别");
        }
        const mapping = mapScanPageToLayout(record.page_num, record.side, layout.pages.length, card.sided);
        if (mapping.unusedSide) {
          const inheritedSid = studentIdsByGroup.get(mapping.groupIndex) ?? null;
          await updateScanOcrResult(record.id, inheritedSid, null, "done", "已跳过未使用的空白背面");
          return { kind: "unused" as const, record, mapping, studentId: inheritedSid };
        }
        await updateScanOcrResult(record.id, record.student_id, record.student_conf, "processing");
        return { kind: "run" as const, record, mapping };
      });

      if (prep.kind === "skip") return;
      if (prep.kind === "unused") {
        recognizedCount += 1;
        onProgress({
          sessionId,
          type: "ocr_page_done",
          recordId: prep.record.id,
          pageNum: prep.record.page_num,
          side: prep.record.side,
          layoutPage: prep.mapping.layoutPage,
          groupIndex: prep.mapping.groupIndex,
          totalLayoutPages,
          sheetsPerStudent,
          studentId: prep.studentId,
          ocrStatus: "done",
          message: "已跳过未使用的空白背面",
          scannedCount,
          recognizedCount,
          failedCount,
          ocrQueueSize: Math.max(0, scannedCount - recognizedCount - failedCount)
        });
        return;
      }

      const { record, mapping } = prep;
      let recognition: CombinedRecognitionResult;
      try {
        // 识别子进程在队列外执行，保证后续扫描出的页面能立即落库并推送 page_done 实时出图。
        recognition = (await recognize({
          identityMode,
          imagePath: record.image_path,
          layoutPath: currentLayoutPath,
          pageNumber: mapping.layoutPage,
          dpi: effectiveDpi,
          cropsDir: await createRecognitionCropTempDir(config.cardId, record.id)
        })) as CombinedRecognitionResult;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        failedCount += 1;
        await enqueueScannerSubmission(() => updateScanOcrResult(record.id, null, null, "failed", msg));
        onProgress({
          sessionId,
          type: "ocr_page_done",
          recordId: record.id,
          pageNum: record.page_num,
          side: record.side,
          layoutPage: mapping.layoutPage,
          groupIndex: mapping.groupIndex,
          totalLayoutPages,
          sheetsPerStudent,
          studentId: null,
          ocrStatus: "failed",
          message: msg,
          scannedCount,
          recognizedCount,
          failedCount,
          ocrQueueSize: Math.max(0, scannedCount - recognizedCount - failedCount)
        });
        return;
      }

      let stagedCropPaths: string[] = [];
      const rawCrops = recognition.status === "failed" ? [] : recognition.blockCrops ?? [];
      let cropsToPersist = rawCrops;
      if (rawCrops.length > 0) {
        try {
          const relocated = await relocateUploadedCropsToStorage({
            cardId: config.cardId,
            sourceType: "twain_scan_record",
            sourceRecordId: record.id,
          }, rawCrops);
          stagedCropPaths = relocated.paths;
          cropsToPersist = relocated.crops;
        } catch (cropRelocateError) {
          console.error(`[Scanner] Crop relocation failed for record ${record.id}:`, cropRelocateError);
          cropsToPersist = [];
        }
      }

      try {
        const outcome = await enqueueScannerSubmission(async () => {
          const currentCard = await findCardForLayout(config.cardId);
          if (!currentCard || cardFingerprint(currentCard) !== initialCardVersion) {
            throw new Error("识别期间答题卡版本已变化，请重新识别");
          }

          const redPenOutcome = redPenPageOutcome(layout.pages[mapping.layoutPage - 1], recognition);
          if (redPenOutcome !== "ignored") {
            redPenPages += 1;
            if (redPenOutcome === "accepted") redMarkPages += 1;
            if (redPenOutcome === "rejected") redRejectedPages += 1;
          }

          const recognizedStudentId = recognition.studentId?.status === "ok" ? recognition.studentId.value : null;
          // 安全 R34：兼容模式下只有第 1 页能为本组定学号。
          const legacyIdentity = identityMode === "legacy";
          const maySeedGroupStudentId = !legacyIdentity || mapping.layoutPage === 1;
          if (recognizedStudentId && maySeedGroupStudentId) {
            studentIdsByGroup.set(mapping.groupIndex, recognizedStudentId);
          } else if (recognizedStudentId && legacyIdentity) {
            console.warn(
              `[checkpoint] ocr session=${sessionId} record=${record.id} page=${record.page_num} side=${record.side} ` +
                `第 ${mapping.layoutPage} 页读到学号 ${recognizedStudentId}，但兼容模式只认第 1 页的学号，未写入分组（疑似缺页/乱序/双进纸）`,
            );
          }
          const inheritedStudentId = studentIdsByGroup.get(mapping.groupIndex) ?? null;
          const studentId = recognizedStudentId ?? inheritedStudentId;
          const inherited = !recognizedStudentId && Boolean(inheritedStudentId);
          if (inherited) {
            applyScanStudentId(recognition, inheritedStudentId!, true);
          }
          const studentConf = recognizedStudentId ? 0.9 : inherited ? 0.9 : 0.0;

          const ocrStatus = recognition.status === "ok" ? "done" : recognition.status === "failed" ? "failed" : "review";

          const objectiveHits = Array.isArray(recognition.questions) ? recognition.questions.length : -1;
          console.log(`[checkpoint] ocr session=${sessionId} record=${record.id} page=${record.page_num} side=${record.side} studentId=${recognizedStudentId ?? "none"} conf=${studentConf} status=${ocrStatus} objectiveHits=${objectiveHits}${recognition.message ? ` msg=${recognition.message}` : ""}`);

          let objectiveScore: number | null = null;
          let subjectiveScore: number | null = null;
          let totalScore: number | null = null;
          let maxScore: number | null = null;
          let needsReviewCount = 0;
          let pageGrade: ReturnType<typeof computePageScopedGrade> | null = null;

          if (card && recognition.status !== "failed") {
            try {
              pageGrade = computePageScopedGrade(card, record.image_path, recognition);
              objectiveScore = pageGrade.objectiveScore;
              subjectiveScore = pageGrade.subjectiveScore;
              totalScore = pageGrade.totalScore;
              maxScore = pageGrade.maxScore;
              needsReviewCount = pageGrade.needsReviewCount;
            } catch (gradeError) {
              console.error(`[Scanner] Grading failed for record ${record.id}:`, gradeError);
            }
          }

          const scanQuality = recognition.quality?.overallScore !== undefined
            ? Number(recognition.quality.overallScore)
            : null;
          const validScanQuality = scanQuality !== null && Number.isFinite(scanQuality) ? scanQuality : null;

          await commitPageOcrTransaction({
            recordId: record.id,
            studentId,
            studentConf,
            ocrStatus: ocrStatus as "done" | "failed" | "review",
            ocrError: recognition.message,
            card,
            recognition,
            pageGrade,
            scanQuality: validScanQuality,
          });

          try {
            const db = getMysqlDb();
            const saved = await db.transaction(async (tx) => {
              const correctionRevision = card
                ? await correctionPageRevision("twain_scan_record", record.id, tx)
                : null;
              return persistAnswerBlockCrops({
                cardId: config.cardId,
                studentNumber: studentId,
                sourceType: "twain_scan_record",
                sourceRecordId: record.id,
                correctionRevision,
                crops: cropsToPersist,
                skipFileMoves: true,
              }, tx);
            });
            stagedCropPaths = [];
            await retireSupersededCropImages(saved.retireImagePaths ?? []);
          } catch (cropError) {
            await Promise.all(stagedCropPaths.map((filePath) => unlink(filePath).catch(() => {})));
            stagedCropPaths = [];
            console.error(`[Scanner] Block crop persistence failed for record ${record.id}:`, cropError);
          }

          return {
            studentId,
            studentConf,
            ocrStatus,
            objectiveAnswers: recognition.status === "failed" ? undefined : buildLiveObjectiveAnswers(recognition.questions),
            objectiveScore,
            subjectiveScore,
            totalScore,
            maxScore,
            needsReviewCount,
            scanQuality: validScanQuality
          };
        });

        if (outcome.ocrStatus === "failed") failedCount += 1;
        else recognizedCount += 1;

        onProgress({
          sessionId,
          type: "ocr_page_done",
          recordId: record.id,
          pageNum: record.page_num,
          side: record.side,
          layoutPage: mapping.layoutPage,
          groupIndex: mapping.groupIndex,
          totalLayoutPages,
          sheetsPerStudent,
          studentId: outcome.studentId,
          studentConf: outcome.studentConf,
          ocrStatus: outcome.ocrStatus,
          objectiveAnswers: outcome.objectiveAnswers,
          objectiveScore: outcome.objectiveScore,
          subjectiveScore: outcome.subjectiveScore,
          totalScore: outcome.totalScore,
          maxScore: outcome.maxScore,
          needsReviewCount: outcome.needsReviewCount,
          scanQuality: outcome.scanQuality,
          message: recognition.message,
          scannedCount,
          recognizedCount,
          failedCount,
          ocrQueueSize: Math.max(0, scannedCount - recognizedCount - failedCount)
        });
      } catch (commitError) {
        if (stagedCropPaths.length > 0) {
          await Promise.all(stagedCropPaths.map((filePath) => unlink(filePath).catch(() => {})));
        }
        throw commitError;
      }
    };

    // 审查 P2-1 + P2-12：改为直接从数据库按物理页序拉取下一条 pending 记录，
    // 内存等待队列恒为 O(1)（无界堆积被彻底消除），且整个 worker 循环由统一 try/catch/finally 兜底。
    let ocrWakeRequested = false;
    const pumpOcrWorker = () => {
      if (stopAcceptingNewOcr || ocrFatalError) return;
      if (ocrWorkerPromise) {
        ocrWakeRequested = true;
        return;
      }
      const run = (async () => {
        try {
          for (;;) {
            if (stopAcceptingNewOcr || ocrFatalError || await isSessionCancelled()) {
              break;
            }
            const nextRecord = await enqueueScannerSubmission(() => getNextPendingScanRecord(sessionId));
            if (!nextRecord) break;
            if (!ocrStarted) {
              ocrStarted = true;
              onProgress({
                sessionId,
                type: "ocr_start",
                message: "正在识别答题卡...",
                totalPages: scannedCount,
                scannedCount,
                ocrQueueSize: Math.max(1, scannedCount - recognizedCount - failedCount)
              });
            }
            await processSingleStreamingOcr(nextRecord);
          }
        } catch (err) {
          if (!ocrFatalError) {
            ocrFatalError = err instanceof Error ? err : new Error(String(err));
          }
        } finally {
          ocrWorkerPromise = null;
          if (ocrWakeRequested && !stopAcceptingNewOcr && !ocrFatalError) {
            ocrWakeRequested = false;
            pumpOcrWorker();
          }
        }
      })();
      ocrWorkerPromise = run;
    };

    const enqueuePageIngest = (page: ScanPage): Promise<void> => {
      const key = pageKey(page);
      if (streamedKeys.has(key)) return ingestChain;
      streamedKeys.add(key);
      allBridgePages.push(page);
      if (isSingleSided && page.side === "back") {
        skippedBackCount += 1;
        return ingestChain;
      }

      const nativeSheet = Number.isFinite(page.page) && Number(page.page) > 0
        ? Math.trunc(Number(page.page))
        : Math.floor(acceptedIndex / sidesPerSheet) + 1;
      const cumulativePageNum = sheetOffset + nativeSheet;
      acceptedIndex += 1;
      const pageMapping = mapScanPageToLayout(cumulativePageNum, page.side, totalLayoutPages, card.sided);

      // 审查 P1-2 + P1-5：原生桥发出 PAGE_SAVED 时 JPEG 已完整落盘；即使在入库排队窗口里用户点击取消，
      // 也必须通过单事务幂等建档写入 twain_scan_records 与 page_count，杜绝瞬时 DB 错误导致重复建档。
      const task = ingestChain.then(async () => {
        let createdResult: { record: ScanRecord; inserted: boolean };
        try {
          createdResult = await enqueueScannerSubmission(() =>
            createScanRecordAtomic({
              sessionId,
              cardId: config.cardId,
              imagePath: page.path,
              pageNum: cumulativePageNum,
              side: page.side
            })
          );
        } catch (err) {
          streamedKeys.delete(key);
          throw err;
        }
        const { record, inserted } = createdResult;
        if (!recordIds.includes(record.id)) {
          recordIds.push(record.id);
        }
        if (!inserted) return;
        scannedCount += 1;

        const cancelledNow = stopAcceptingNewOcr || await isSessionCancelled();
        if (cancelledNow) return;

        onProgress({
          sessionId,
          type: "page_done",
          recordId: record.id,
          pageNum: cumulativePageNum,
          side: page.side,
          layoutPage: pageMapping.layoutPage,
          groupIndex: pageMapping.groupIndex,
          totalLayoutPages,
          sheetsPerStudent,
          totalPages: scannedCount,
          scannedCount,
          recognizedCount,
          failedCount,
          ocrQueueSize: Math.max(1, scannedCount - recognizedCount - failedCount),
          width: page.width || undefined,
          height: page.height || undefined,
          dpiX: page.dpi_x,
          dpiY: page.dpi_y
        });

        pumpOcrWorker();
      });

      ingestChain = task.catch((err) => {
        console.error(`[Scanner] Failed to ingest streamed page ${page.path}:`, err);
        if (!ocrFatalError) ocrFatalError = err instanceof Error ? err : new Error(String(err));
      });
      return ingestChain;
    };

    // 审查 P1-3：Windows 取消用 TerminateProcess 强杀桥接进程时，可能卡在「.part 原子改名为 .jpg 成功」
    // 与「stderr 输出 PAGE_SAVED」之间。异常/取消收尾时扫描本次会话前缀已落盘的正式 .jpg 补入数据库，
    // 确保磁盘上已完整生成的原卷绝不孤立丢失。
    reconcileDiskPagesOnAbort = async () => {
      try {
        const names = await readdir(outputDir);
        const prefixWithUnderscore = `${filePrefix}_`;
        const diskPages: ScanPage[] = [];
        for (const name of names) {
          if (!name.startsWith(prefixWithUnderscore)) continue;
          const m = /^(\d+)_(front|back)\.jpg$/i.exec(name.slice(prefixWithUnderscore.length));
          if (!m) continue;
          const pageNo = Number(m[1]);
          if (!Number.isSafeInteger(pageNo) || pageNo <= 0) continue;
          diskPages.push({
            path: path.join(outputDir, name),
            page: pageNo,
            side: m[2].toLowerCase() === "back" ? "back" : "front",
            width: 0,
            height: 0,
          });
        }
        diskPages.sort((a, b) => a.page - b.page || (a.side === b.side ? 0 : a.side === "front" ? -1 : 1));
        for (const page of diskPages) {
          await enqueuePageIngest(page);
        }
      } catch (diskErr) {
        console.warn(`[Scanner] Failed to reconcile finalized scan images for session ${sessionId}:`, diskErr);
      }
    };

    const result = await scan(scanConfig, sessionId, (page) => {
      void enqueuePageIngest(page);
    });

    await ingestChain;
    for (const page of result.pages ?? []) {
      await enqueuePageIngest(page);
    }
    await ingestChain;

    if (allBridgePages.length === 0) {
      throw new Error(result.message || "扫描未产生任何页面");
    }

    if (recordIds.length === 0) {
      if (await isSessionCancelled()) return sessionId;
      throw new Error("扫描结果中没有任何正面页面");
    }

    if (isSingleSided && skippedBackCount > 0) {
      onProgress({
        sessionId, type: "scanning",
        message: `（单面答题卡：已跳过 ${skippedBackCount} 张背面）`
      });
    }

    // 诊断检查点：本会话扫描结束的权威记录（页数/DPI/纸型），进 main.log 便于实机取证
    // ①（issue #331）设定 DPI 是否真生效：优先用桥接回报的 dpi_x/dpi_y，老 exe 没有这两个
    // 字段时退回按出图像素尺寸反查，两种来源都能在现网随包 exe 上给出「实际约 200dpi」的结论。
    const dpiVerdict = verifyDeliveredScanDpi(allBridgePages, { dpi: config.dpi, paperSize: config.paperSize });
    console.log(`[checkpoint] scan session=${sessionId} card=${config.cardId} pages=${recordIds.length} dpi=${config.dpi} deliveredDpi=${dpiVerdict.deliveredDpi ?? "unknown"}(${dpiVerdict.status},${dpiVerdict.source ?? "n/a"},axes=${dpiVerdict.deliveredDpiX ?? "?"}x${dpiVerdict.deliveredDpiY ?? "?"},samples=${dpiVerdict.samplePages}) duplex=${config.duplex} size=${config.paperSize} colorMode=${colorMode.colorMode}${colorMode.upgraded ? "(forced)" : ""}`);
    if (dpiVerdict.status === "mismatch" && dpiVerdict.message) {
      onProgress({ sessionId, type: "warning", message: dpiVerdict.message });
    }

    // 等待后台流式识别队列全部收尾；中途设备报错时已扫页面仍要完成识别以便进入后处理订正。
    await waitForOcrDrain();
    if (ocrFatalError) {
      throw ocrFatalError;
    }

    // 竞态防线 2：OCR 期间被取消则不再写 completed
    const postScan = await getSession(sessionId);
    if (postScan?.status === "cancelled" || isCancelRequested(sessionId)) {
      return sessionId;
    }

    const missNotice = redPenMissNotice({
      needsRedPen,
      colorMode: colorMode.colorMode,
      pageCount: redPenPages,
      pagesWithRedMark: redMarkPages,
      pagesWithRejectedRed: redRejectedPages
    });
    if (missNotice) {
      console.warn(`[checkpoint] ocr session=${sessionId} card=${config.cardId} redScoreCells=0/${redPenPages} rejected=${redRejectedPages} colorMode=${colorMode.colorMode}`);
      onProgress({ sessionId, type: "warning", message: missNotice });
    }

    onProgress({
      sessionId,
      type: "ocr_done",
      message: "识别完成",
      totalPages: recordIds.length,
      scannedCount,
      recognizedCount,
      failedCount,
      ocrQueueSize: 0
    });

    if (result.status === "error") {
      throw new Error(result.message || "扫描中途失败，已扫描的页面已保留");
    }
    // 终态写入走 markSessionTerminal：内部先把这条会话排队的告警写完，再让状态变成 completed。
    // 反过来（先写终态、告警还在异步队列里）会让恰在此刻重连的订阅读到旧 warnings_json 就关流。
    if (!await markSessionTerminal(sessionId, "completed")) return sessionId;

    onProgress({
      sessionId,
      type: "done",
      message: `扫描完成，共 ${recordIds.length} 张`,
      totalPages: recordIds.length,
      scannedCount,
      recognizedCount,
      failedCount,
      ocrQueueSize: 0
    });

    return sessionId;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // 审查 P2-4：进入异常收尾时立即停止接新 OCR 任务，但无条件完成磁盘补录与在途任务排空，
    // 绝不因前置 getSession() 瞬时 DB 错误提前跳过清理并撤销 worker 活跃标记。
    stopAcceptingNewOcr = true;
    if (reconcileDiskPagesOnAbort) {
      await reconcileDiskPagesOnAbort().catch((diskErr) => {
        console.warn(`[Scanner] Abort disk reconciliation error for session ${sessionId}:`, diskErr);
      });
    }
    await ingestChain.catch((ingestErr) => {
      console.warn(`[Scanner] Abort ingest drain error for session ${sessionId}:`, ingestErr);
    });
    await waitForOcrDrain().catch((ocrErr) => {
      console.warn(`[Scanner] Abort OCR drain error for session ${sessionId}:`, ocrErr);
    });

    // 主动取消（cancel 接口已把状态标记为 cancelled）：不覆盖为 error 也不向上抛，
    // 避免 POST 处理器把主动取消当失败打 error 日志
    let currentStatus: string | undefined;
    try {
      currentStatus = (await getSession(sessionId))?.status;
    } catch (readErr) {
      console.error(`[Scanner] Failed to read session status during abort cleanup for ${sessionId}:`, readErr);
    }
    if (currentStatus === "cancelled" || isCancelRequested(sessionId)) {
      return sessionId;
    }
    // 审查 P1-3 + P2-4：致命错误中止后台队列时，先将仍停留在 pending/processing 的记录显式写为 failed
    //（含一次短退避重试），清理失败时不提前伪装终态掩盖残留 pending。
    let unfinishedCleaned = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await enqueueScannerSubmission(() => failUnfinishedScanRecords(sessionId, msg));
        unfinishedCleaned = true;
        break;
      } catch (cleanupErr) {
        console.error(`[Scanner] Failed to mark unfinished records failed for session ${sessionId} (attempt ${attempt + 1}):`, cleanupErr);
        if (attempt === 0) await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (!unfinishedCleaned) {
      throw error;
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
  retry?: { recordIds: Set<string>; studentId?: string; previewOnly?: boolean },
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
          await invalidateScanRecognitionInQueue(sessionId, record.id, { previewOnly: retry?.previewOnly });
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
          const ocrStatus = recognition.status === "ok" ? "done" : recognition.status === "failed" ? "failed" : "review";

          // 诊断检查点：每页识别结果摘要（考号是否读到/识别状态/失败原因），进 main.log 便于实机取证
          const objectiveHits = Array.isArray(recognition.questions) ? recognition.questions.length : -1;
          console.log(`[checkpoint] ocr session=${sessionId} record=${record.id} page=${record.page_num} side=${record.side} studentId=${recognizedStudentId ?? "none"} conf=${studentConf} status=${ocrStatus} objectiveHits=${objectiveHits}${recognition.message ? ` msg=${recognition.message}` : ""}`);

          let pageGrade: ReturnType<typeof computePageScopedGrade> | null = null;
          if (card && recognition.status !== "failed") {
            try {
              pageGrade = computePageScopedGrade(card, record.image_path, recognition);
            } catch (gradeError) {
              console.error(`[Scanner] Grading failed for record ${record.id}:`, gradeError);
            }
          }
          const retryScanQuality = recognition.quality?.overallScore !== undefined
            ? Number(recognition.quality.overallScore)
            : null;
          const validRetryScanQuality = retryScanQuality !== null && Number.isFinite(retryScanQuality) ? retryScanQuality : null;

          await commitPageOcrTransaction({
            recordId: record.id,
            studentId,
            studentConf,
            ocrStatus: ocrStatus as "done" | "failed" | "review",
            ocrError: recognition.message,
            card,
            recognition,
            pageGrade,
            scanQuality: validRetryScanQuality,
          });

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

          onProgress({
            sessionId, type: "ocr_page_done",
            recordId: record.id, pageNum: record.page_num, side: record.side,
            studentId, studentConf, ocrStatus, message: recognition.message
          });
        } catch (error) {
          if (!invalidated && (error as { status?: number })?.status === 409) {
            throw error;
          }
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
