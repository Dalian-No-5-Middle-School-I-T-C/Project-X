from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class ProviderOverride(BaseModel):
    provider_type: str = ""
    base_url: str = ""
    api_key: str = ""


class AnalysisRunRequest(BaseModel):
    examId: int | None = None
    classId: int | None = None
    groupId: int | None = None
    model: str | None = None
    locale: str = "zh-CN"
    providerOverride: ProviderOverride | None = None


class AnswerKeyFile(BaseModel):
    mimeType: Literal["application/pdf", "image/jpeg", "image/png", "image/webp", "image/bmp", "image/tiff"]
    base64: str = Field(min_length=1)


class AnswerKeyOcrRequest(BaseModel):
    providerId: int = Field(strict=True, ge=0)
    providerOverride: ProviderOverride | None = None
    model: str | None = None
    mode: Literal["direct", "text"]
    files: list[AnswerKeyFile] = Field(default_factory=list)
    paperText: str = ""


class MistakeQuestionEvidence(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["single", "multiple", "fill", "subjective", "other"]
    stem: str = Field(min_length=1, max_length=12_000)
    options: dict[str, str] = Field(default_factory=dict, max_length=30)
    sharedMaterial: str = Field(default="", max_length=8_000)


class MistakeGradingEvidence(BaseModel):
    model_config = ConfigDict(extra="forbid")

    score: float = Field(ge=0, allow_inf_nan=False)
    maxScore: float = Field(gt=0, allow_inf_nan=False)

    @model_validator(mode="after")
    def score_must_not_exceed_maximum(self) -> "MistakeGradingEvidence":
        if self.score > self.maxScore:
            raise ValueError("score must not exceed maxScore")
        return self


class MistakeImageEvidence(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["question", "studentResponse"]
    mimeType: Literal["image/jpeg", "image/png", "image/webp"]
    base64: str = Field(min_length=1, max_length=2_800_000)


class MistakeExplanationRequest(BaseModel):
    """One authorized question and its evidence, already filtered by Node."""

    model_config = ConfigDict(extra="forbid")

    itemRef: str = Field(min_length=1, max_length=80, pattern=r"^[A-Za-z0-9._:-]+$")
    model: str | None = None
    providerOverride: ProviderOverride | None = None
    question: MistakeQuestionEvidence
    grading: MistakeGradingEvidence
    studentResponse: dict[str, Any] | None = None
    publishedAnswer: Any | None = None
    evidence: list[Literal["question", "grading", "studentResponse", "publishedAnswer"]] = Field(
        min_length=2, max_length=4
    )
    images: list[MistakeImageEvidence] = Field(default_factory=list, max_length=1)

    @model_validator(mode="after")
    def evidence_must_match_payload(self) -> "MistakeExplanationRequest":
        available = set(self.evidence)
        if len(available) != len(self.evidence):
            raise ValueError("evidence entries must be unique")
        if not {"question", "grading"}.issubset(available):
            raise ValueError("question and grading evidence are required")
        if ("studentResponse" in available) != (self.studentResponse is not None):
            raise ValueError("studentResponse must match the evidence list")
        if ("publishedAnswer" in available) != (self.publishedAnswer is not None):
            raise ValueError("publishedAnswer must match the evidence list")
        for image in self.images:
            if image.kind not in available:
                raise ValueError("image kind must match available evidence")
        if any(image.kind == "studentResponse" for image in self.images) and "studentResponse" not in available:
            raise ValueError("student response image requires student response evidence")
        return self


class MistakeObservation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str = Field(min_length=1, max_length=2_000)
    evidenceRefs: list[Literal["question", "grading", "studentResponse", "publishedAnswer"]] = Field(
        min_length=1, max_length=4
    )


class MistakeExplanationResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    itemRef: str = Field(min_length=1, max_length=80, pattern=r"^[A-Za-z0-9._:-]+$")
    hint: str = Field(min_length=1, max_length=2_000)
    steps: list[str] = Field(min_length=1, max_length=12)
    observations: list[MistakeObservation] = Field(max_length=8)
    evidenceRefs: list[Literal["question", "grading", "studentResponse", "publishedAnswer"]] = Field(
        min_length=1, max_length=4
    )
    limitations: list[str] = Field(max_length=8)
    retryPrompt: str = Field(min_length=1, max_length=500)


class MistakeExplanationRunResponse(MistakeExplanationResponse):
    usage: TokenUsage | None = None


class AiAnalysisQuestionAction(BaseModel):
    questionNumber: str = Field(default="")
    reason: str = Field(default="")
    action: str = Field(default="")


class AiAnalysisReport(BaseModel):
    overallJudgement: str = Field(default="")
    distributionInsight: str = Field(default="")
    weakPoints: list[str] = Field(default_factory=list)
    reviewRisks: list[str] = Field(default_factory=list)
    teachingSuggestions: list[str] = Field(default_factory=list)
    nextActions: list[str] = Field(default_factory=list)
    questionActions: list[AiAnalysisQuestionAction] = Field(default_factory=list)
    caveats: list[str] = Field(default_factory=list)


class ToolCallTrace(BaseModel):
    name: str
    arguments: dict[str, Any]
    summary: str


class TokenUsage(BaseModel):
    tokensIn: int
    tokensOut: int


class AnalysisRunResponse(BaseModel):
    generatedAt: str
    model: str
    report: AiAnalysisReport
    toolCalls: list[ToolCallTrace]
    usage: TokenUsage | None = None


REPORT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "overallJudgement": {"type": "string"},
        "distributionInsight": {"type": "string"},
        "weakPoints": {"type": "array", "items": {"type": "string"}},
        "reviewRisks": {"type": "array", "items": {"type": "string"}},
        "teachingSuggestions": {"type": "array", "items": {"type": "string"}},
        "nextActions": {"type": "array", "items": {"type": "string"}},
        "questionActions": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "questionNumber": {"type": "string"},
                    "reason": {"type": "string"},
                    "action": {"type": "string"},
                },
                "required": ["questionNumber", "reason", "action"],
            },
        },
        "caveats": {"type": "array", "items": {"type": "string"}},
    },
    "required": [
        "overallJudgement",
        "distributionInsight",
        "weakPoints",
        "reviewRisks",
        "teachingSuggestions",
        "nextActions",
        "questionActions",
        "caveats",
    ],
}


def empty_report(message: str) -> AiAnalysisReport:
    return AiAnalysisReport(
        overallJudgement=message,
        caveats=[message],
    )

