import type { QuestionImage, Rect } from "./types";

/** 坐标单位与 SVG viewBox 一致，均为毫米。填空题组的格子本身已在公共评分栏下方。 */
export function imageBounds(frame: Rect, content: Rect, grouped: boolean, blank: boolean, v2: boolean): Rect {
  const inset = grouped ? 2 : 6;
  const top = content.y + (grouped || blank || !v2 ? 9 : 1);
  return {
    x: frame.x + inset, y: top,
    width: frame.width - inset * 2,
    height: Math.max(0, frame.y + frame.height - top - 1)
  };
}

export function constrainImage(area: Rect, box: Rect): Rect {
  const scale = Math.min(1, area.width / box.width, area.height / box.height);
  const width = box.width * scale;
  const height = box.height * scale;
  return {
    x: Math.max(area.x, Math.min(box.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(box.y, area.y + area.height - height)),
    width, height
  };
}

export function positionImage(image: QuestionImage, frame: Rect, area: Rect, flow: Rect): Rect {
  const placement = image.placement;
  // 历史卡和填空题组的测高阶段不改变原始流式坐标。
  if (!placement || !frame.height) return flow;
  const { offsetXmm, offsetYmm } = placement;
  const x = Number.isFinite(offsetXmm) ? frame.x + offsetXmm! : flow.x;
  const y = Number.isFinite(offsetYmm) ? frame.y + offsetYmm! : flow.y;
  return constrainImage(area, { ...flow, x, y });
}
