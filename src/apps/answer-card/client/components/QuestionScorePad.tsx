import { useMemo } from "react";
import { cn } from "../lib/utils";
import { Input } from "./ui/v2";

interface Props {
  /** 该题满分；<=0 时只保留输入框（缺少满分信息时兜底） */
  maxScore: number;
  /** 给分步进：1 或 0.5 */
  step: 0.5 | 1;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

const padButtonClass = (active: boolean, disabled?: boolean): string => cn(
  "min-h-8 min-w-9 rounded-md border px-2 py-1 text-sm tabular-nums touch-manipulation",
  "transition-colors duration-(--px-dur-1) ease-standard",
  "outline-none focus-visible:shadow-focus",
  active
    ? "border-primary bg-primary text-primary-foreground"
    : "border-border bg-secondary text-foreground hover:border-border-strong",
  disabled ? "cursor-default opacity-50" : "cursor-pointer",
);

/**
 * 网阅打分（Issue #173）：每题同时提供“输入 + 按钮”两种模式。
 * - 满分较小时直接枚举 0..满分 的分数按钮；
 * - 满分较大（按钮过多）时提供 0 / 0.5 / 满分 快捷按钮和 +/- 步进按钮；
 * - 输入框保留，步进跟随全局给分步进（0.5/1）。
 */
export function QuestionScorePad({ maxScore, step, value, onChange, disabled }: Props) {
  const numericValue = value === "" || value == null ? NaN : Number(value);

  const enumValues = useMemo(() => {
    if (maxScore <= 0) return [];
    const count = Math.floor(maxScore / step) + 1;
    if (count > 21) return [];
    const arr: number[] = [];
    for (let v = 0; v <= maxScore + 1e-9; v = round2(v + step)) arr.push(v);
    return arr;
  }, [maxScore, step]);

  const commit = (v: number) => {
    if (disabled || maxScore <= 0) return;
    const clamped = Math.max(0, Math.min(round2(v), maxScore));
    onChange(String(clamped));
  };

  const current = Number.isFinite(numericValue) ? Math.max(0, Math.min(numericValue, maxScore)) : 0;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center gap-2">
        <Input
          type="number"
          min={0}
          max={maxScore > 0 ? maxScore : undefined}
          step={step}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          className="h-control-sm w-24 text-sm tabular-nums"
        />
        {maxScore > 0 && (
          <span className="text-xs text-muted-foreground">满分 {maxScore}</span>
        )}
      </div>

      {maxScore > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {enumValues.length > 0 ? (
            enumValues.map((v) => (
              <button
                key={v}
                type="button"
                disabled={disabled}
                onClick={() => commit(v)}
                className={padButtonClass(Number.isFinite(numericValue) && round2(numericValue) === v, disabled)}
              >
                {v % 1 > 0 ? v.toFixed(1) : v}
              </button>
            ))
          ) : (
            <>
              <button type="button" disabled={disabled} onClick={() => commit(0)} className={padButtonClass(Number.isFinite(numericValue) && current === 0, disabled)}>
                0
              </button>
              {step === 0.5 && (
                <button type="button" disabled={disabled} onClick={() => commit(0.5)} className={padButtonClass(Number.isFinite(numericValue) && current === 0.5, disabled)}>
                  0.5
                </button>
              )}
              <button
                type="button"
                disabled={disabled}
                onClick={() => commit(current - step)}
                className={padButtonClass(false, disabled)}
                title={`减 ${step}`}
              >
                −{step}
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => commit(current + step)}
                className={padButtonClass(false, disabled)}
                title={`加 ${step}`}
              >
                +{step}
              </button>
              <button type="button" disabled={disabled} onClick={() => commit(maxScore)} className={padButtonClass(Number.isFinite(numericValue) && current === maxScore, disabled)}>
                满分
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
