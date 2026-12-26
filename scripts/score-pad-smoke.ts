import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement, useState } from "react";
import { ScorePad } from "../src/apps/answer-card/client/components/ScorePad";

const dom = new JSDOM("<main></main>", { url: "https://review.test/" });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const host = document.querySelector("main")!;
const root = createRoot(host);
const submitted: number[] = [];

function Pad({ maxScore, hasHalfPoint }: { maxScore: number; hasHalfPoint: boolean }) {
  const [value, change] = useState(0);
  return createElement(ScorePad, { maxScore, hasHalfPoint, currentScore: value, onScoreChange: change, onSubmit: score => submitted.push(score) });
}
const buttons = () => [...host.querySelectorAll("button")];
async function click(label: string) {
  const button = buttons().find(b => b.textContent === label);
  assert.ok(button, `存在按钮「${label}」`);
  await act(() => button.click());
}
try {
  for (const maxScore of [0.25, 5.5, 5.25, 25.5, 25.25]) {
    const hasHalfPoint = maxScore % 1 === 0.25;
    await act(() => root.render(createElement(Pad, { key: maxScore, maxScore, hasHalfPoint })));
    const full = `满分 ${maxScore}`;
    const otherKeys = buttons().map(b => b.textContent!).filter(label => label !== full).map(Number);
    const step = hasHalfPoint ? 0.5 : 1;
    assert.ok(otherKeys.every(n => Number.isInteger(n / step) && n <= maxScore));
    await click(full);
    assert.equal(submitted.at(-1), maxScore);
    assert.ok(host.textContent?.endsWith(`${maxScore} 分`), "预览显示精确满分");
    if (maxScore >= 20) {
      const before = submitted.length;
      await click("10");
      assert.ok(host.textContent?.endsWith("15 分"), "从小数满分改选十位后回到设置允许的分值");
      if (hasHalfPoint) {
        await click("4");
        assert.equal(submitted.length, before, "十位与个位只更新草稿");
        const finalKey = buttons().filter(b => b.textContent === "0.5").at(-1)!;
        await act(() => finalKey.click());
        assert.equal(submitted.at(-1), 14.5);
      } else {
        // 整数位值模式没有十分位列：十位+个位选完即提交。
        await click("4");
        assert.equal(submitted.at(-1), 14, "十位与个位选完即提交");
      }
    } else {
      const partial = hasHalfPoint && maxScore >= 0.5 ? 0.5 : 0;
      await click(String(partial));
      assert.equal(submitted.at(-1), partial);
    }
  }
  Object.assign(globalThis, { HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage, ResizeObserver: class { observe() {} disconnect() {} } });
  const { GradePanel } = await import("../src/apps/answer-card/client/components/GradePanel");
  const { TooltipProvider } = await import("../src/apps/answer-card/client/components/ui/v2");
  let session: any = null;
  const votes: any[] = [];
  let scoringMode = "per_question";
  let configDelay: Promise<void> | undefined;
  let configFails = false;
  let sessionWrites = 0;
  let queueDrained = false;
  let drainAfterSubmit = false;
  let submitResult: Record<string, unknown> = { ok: true, data: [] };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/review-session/")) {
      if (init?.method === "PUT") {
        sessionWrites++;
        session = JSON.parse(String(init.body));
      }
      return Response.json({ ok: true, data: session });
    }
    if (url.includes("/block-grading-config/")) {
      await configDelay;
      if (configFails) throw new Error("评分配置暂不可用");
      return Response.json({ ok: true, data: { scoringMode } });
    }
    if (url.includes("?mine=1")) return Response.json({ data: { entries: queueDrained ? [] : [{
      id: "crop", studentName: "待评乙", questionNumbers: [1, 2], maxScore: 10, questionMaxScores: { 1: 5, 2: 5 }, questionScores: { 1: 0, 2: 0 },
    }, { id: "next", questionNumbers: [1], maxScore: 5, questionMaxScores: { 1: 5 } }] } });
    if (url.includes("/recent-reviewed") && scoringMode === "block_total") {
      return Response.json({ ok: true, data: [{
        id: "amend", canAmend: true, expectedVersion: "v1", questionNumbers: [1, 2], maxScore: 30,
        myLastVote: { score: 24, questionScores: { 1: 12, 2: 12 } },
      }, {
        id: "other", canAmend: true, expectedVersion: "v2", questionNumbers: [1], maxScore: 30,
        myLastVote: { score: 16, questionScores: { 1: 16 } },
      }] });
    }
    if (url.endsWith("/submit") || url.endsWith("/amend")) votes.push({ url, ...JSON.parse(String(init?.body)) });
    if (url.endsWith("/submit")) {
      if (drainAfterSubmit) queueDrained = true;
      return Response.json(submitResult);
    }
    if (url.endsWith("/claim")) return Response.json({ ok: false, error: "暂无可用试卷" });
    return Response.json({ ok: true, data: [] });
  };
  const mount = async (key: string) => act(async () => {
    root.render(createElement(TooltipProvider, null, createElement(GradePanel, {
      key, examId: 1, teacherId: 2, blockId: "block", onBack: () => {},
    })));
  });
  const enter = async () => act(async () => { window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter" })); });
  const submit = () => buttons().find(b => b.textContent === "保存并下一份")!;
  await mount("initial");
  assert.ok(submit().disabled);
  await enter();
  await click("0");
  assert.ok(submit().disabled);
  await enter();
  assert.equal(votes.length, 0);
  const beforeLoad = sessionWrites;
  let releaseConfig!: () => void;
  configDelay = new Promise<void>(resolve => { releaseConfig = resolve; });
  await mount("resume");
  const nextPage = async () => act(async () => { window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight" })); });
  await nextPage();
  await enter();
  assert.equal(sessionWrites, beforeLoad, "配置没回来时不能翻页覆盖逐题草稿");
  assert.ok(!submit());
  await act(async () => { releaseConfig(); });
  assert.deepEqual([...host.querySelectorAll("input[type=number]")].map(el => (el as HTMLInputElement).value), ["0", ""]);
  configFails = true;
  await mount("config-error");
  assert.ok(host.querySelector('[role="alert"]'));
  await nextPage();
  await enter();
  assert.equal(sessionWrites, beforeLoad, "配置失败时不能按总分模式覆盖逐题草稿");
  assert.equal(votes.length, 0);
  configFails = false;
  await click("重新加载");
  assert.deepEqual([...host.querySelectorAll("input[type=number]")].map(el => (el as HTMLInputElement).value), ["0", ""]);
  await act(async () => { buttons().filter(b => b.textContent === "0")[1].click(); });
  assert.equal(submit().disabled, false);
  await enter();
  assert.deepEqual(votes.map(v => v.scores.map((s: any) => s.score)), [[0, 0]]);
  assert.deepEqual(session.draftScores, {});
  scoringMode = "block_total";
  session = { currentIndex: 0, positionJson: { cropId: "crop" }, draftScores: { crop: 4 } };
  await mount("amend");
  await click("最近已批 · 可改票（2）");
  await click("amend24 分");
  await nextPage();
  assert.ok(!host.textContent?.includes("待评乙"), "改票时不能用右箭头切回普通卷");
  assert.ok(host.querySelector<HTMLButtonElement>('button[aria-label="下一份"]')?.disabled);
  assert.ok(buttons().find(b => b.textContent === "领取下一份")?.disabled);
  assert.ok(!buttons().some(b => b.textContent?.includes("最近已批")), "改票期间不开放第二份改票");
  await click("10");
  await click("取消改票");
  assert.equal(votes.length, 1, "取消改票不提交分数");
  assert.deepEqual(session.draftScores, { crop: 4 }, "保留待评乙的原始草稿");
  assert.equal(session.positionJson.cropId, "crop");
  assert.ok(host.textContent?.includes("待评乙"));
  await click("最近已批 · 可改票（2）");
  await click("other16 分");
  await click("取消改票");
  assert.ok(host.textContent?.includes("1 / 2"), "取消不同改票后待评队列没有混入已批卷");
  await click("最近已批 · 可改票（2）");
  await click("amend24 分");
  await click("10");
  assert.deepEqual(session.draftScores, { crop: 4, amend: 14 });
  await click("3");
  assert.ok(votes.at(-1).url.endsWith("/amend/amend"), "提交到改票卷本人的 amend 接口");
  assert.ok(host.textContent?.includes("待评乙"));
  assert.equal(votes.at(-1).blockTotalScore, 13);
  assert.equal(votes.at(-1).expectedVersion, "v1");
  assert.deepEqual(session.draftScores, { crop: 4 }, "保留待评乙的原始草稿");
  queueDrained = false;
  drainAfterSubmit = true;
  submitResult = { ok: true, rankingsRecalculated: false, rankingError: "排名任务超时" };
  session = { currentIndex: 0, positionJson: { cropId: "crop" }, draftScores: { crop: 4 } };
  await mount("recalculation-warning");
  await click("保存并下一份");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  assert.ok(host.textContent?.includes("分数已保存，但排名/赋分重算失败：排名任务超时"),
    `重算警告应保留（最近提交=${JSON.stringify(votes.at(-1))}，页面=${host.textContent}）`);
  assert.ok(host.textContent?.includes("已全部批完"), `自动续领状态可以单独更新（${host.textContent}）`);
  const closeWarning = host.querySelector<HTMLButtonElement>('button[aria-label="关闭提交警告"]');
  assert.ok(closeWarning);
  await act(() => closeWarning.click());
  assert.ok(!host.textContent?.includes("分数已保存，但排名/赋分重算失败：排名任务超时"), "重算警告保留到教师显式关闭");
  queueDrained = false;
  submitResult = {
    ok: true, rankingsRecalculated: true, assignedScoresRecalculated: true,
    disputed: true, disputeReason: "双评分差超过阈值",
  };
  session = { currentIndex: 0, positionJson: { cropId: "crop" }, draftScores: { crop: 4 } };
  await mount("dispute-warning");
  await click("保存并下一份");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  assert.ok(host.textContent?.includes("该卷已标记为争议：双评分差超过阈值"),
    "最后一卷进入争议后，自动续领不能覆盖提交结果");
  assert.ok(host.textContent?.includes("已全部批完"), "争议提交后仍可独立显示续领状态");
  const closeDispute = host.querySelector<HTMLButtonElement>('button[aria-label="关闭提交警告"]');
  assert.ok(closeDispute);
  await act(() => closeDispute.click());
  assert.ok(!host.textContent?.includes("该卷已标记为争议：双评分差超过阈值"));
  console.log("GradePanel: explicit zeros, Enter guard and draft restore passed");
  console.log("ScorePad: exact full marks 0.25, 5.5, 5.25, 25.5 and 25.25, permitted partial marks and digit previews passed");
} finally {
  await act(() => root.unmount());
  dom.window.close();
}
