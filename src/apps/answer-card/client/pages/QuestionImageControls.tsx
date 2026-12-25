import { useRef, useState, type PointerEvent } from "react";
import { constrainImage, imageBounds } from "../../../../shared/questionImage";
import type { QuestionImage, Rect, SubjectiveRenderItem } from "../../../../shared/types";
import { mediaUrl } from "../auth/api";
import { Button, Checkbox, Input, SegmentedControl } from "../components/ui/v2";

export type MoveImage = (blockId: string, questionId: string, index: number, x: number, y: number) => void;

export function editablePlacement(image: QuestionImage) {
  return image.placement ?? { lockAspectRatio: true, legacyFlow: true };
}

export function QuestionImageControls({ image, change }: {
  image: QuestionImage;
  change: (patch: Partial<QuestionImage>) => void;
}) {
  const placement = editablePlacement(image);
  const locked = placement.lockAspectRatio;
  const ratio = image.widthMm > 0 && image.heightMm > 0 ? image.widthMm / image.heightMm : 1;
  function resize(axis: "widthMm" | "heightMm", size: number, proportional = locked) {
    if (!Number.isFinite(size) || size <= 0) return;
    const width = axis === "widthMm" ? size : proportional ? size * ratio : image.widthMm;
    const height = axis === "heightMm" ? size : proportional ? size / ratio : image.heightMm;
    const scale = Math.min(1, 180 / width, 150 / height);
    change({ widthMm: width * scale, heightMm: height * scale, placement });
  }
  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-2">
        {(["widthMm", "heightMm"] as const).map(axis => (
          <label className="min-w-0 flex-1" key={axis}>
            {axis === "widthMm" ? "宽" : "高"} (mm)
            <Input type="number" min={0.1} step="any" value={Number(image[axis].toFixed(2))}
              onChange={event => resize(axis, event.target.valueAsNumber)} />
          </label>
        ))}
        <label className="flex items-center gap-1">
          <Checkbox checked={locked} onCheckedChange={checked => change({ placement: { ...placement, lockAspectRatio: checked === true } })} />
          锁定比例
        </label>
      </div>
      <label className="flex items-center gap-2">等比缩放
        <input className="min-w-0 flex-1 cursor-pointer accent-primary" type="range" min={1}
          max={Math.min(180, 150 * ratio)} step={0.1} value={image.widthMm}
          onChange={event => resize("widthMm", event.target.valueAsNumber, true)} />
      </label>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <SegmentedControl<QuestionImage["align"] | ""> size="sm" value={placement.offsetXmm == null ? image.align : ""}
          items={[{ value: "left", label: "左" }, { value: "center", label: "中" }, { value: "right", label: "右" }]}
          onValueChange={align => align && change({ align, placement: { ...placement, offsetXmm: undefined } })} />
        <Button variant="ghost" size="sm" onClick={() => change({ align: "left",
          placement: { ...placement, offsetXmm: undefined, offsetYmm: undefined } })}>重置位置</Button>
      </div>
      <span className="text-muted-foreground">可在预览中拖动图片，超出题框会自动缩小。</span>
    </div>
  );
}

export function PreviewImage({ cardId, question, grouped, v2, index, move, placement }: {
  cardId: string; question: SubjectiveRenderItem; grouped: boolean; v2: boolean;
  index: number; move?: MoveImage; placement?: QuestionImage["placement"];
}) {
  const image = question.images[index];
  const frame = question.rect;
  const area = imageBounds(frame, question.contentRect, grouped, question.kind === "blank", v2);
  const drag = useRef<{ id: number; dx: number; dy: number } | null>(null);
  const [preview, setPreview] = useState<Rect | null>(null);
  const box = preview ?? image.rect;

  function point(event: PointerEvent<SVGGElement>) {
    const matrix = event.currentTarget.ownerSVGElement?.getScreenCTM();
    return matrix && new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  }
  function cancel() {
    drag.current = null;
    setPreview(null);
  }
  return (
    <g className={move ? "cursor-grab touch-none select-none active:cursor-grabbing" : undefined}
      onPointerDown={event => {
        if (!move || event.button !== 0 || drag.current) return;
        const start = point(event);
        if (!start) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, dx: start.x - box.x, dy: start.y - box.y };
      }}
      onPointerMove={event => {
        const current = drag.current;
        if (current?.id !== event.pointerId) return;
        const p = point(event);
        if (p) setPreview(constrainImage(area, { ...image.rect, x: p.x - current.dx, y: p.y - current.dy }));
      }}
      onPointerCancel={cancel} onLostPointerCapture={cancel}
      onPointerUp={event => {
        if (drag.current?.id !== event.pointerId) return;
        if (preview) move?.(question.blockId, question.questionId, index,
          Number((preview.x - frame.x).toFixed(3)), Number((preview.y - frame.y).toFixed(3)));
        cancel();
      }}>
      <image href={mediaUrl(`/api/assets/${cardId}/${image.assetId}`)} {...box}
        preserveAspectRatio={placement && (!placement.legacyFlow || !placement.lockAspectRatio) ? "none" : "xMidYMid meet"} />
      <rect {...box} fill="transparent" stroke="#666" strokeWidth="0.15" />
    </g>
  );
}
