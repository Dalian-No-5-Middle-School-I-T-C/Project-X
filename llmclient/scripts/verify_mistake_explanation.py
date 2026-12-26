"""Verify the single-question explanation contract without external model calls."""

from __future__ import annotations

import base64
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from llmclient import providers_mistake_explanation as provider
from llmclient.schemas import MistakeExplanationRequest
from llmclient.server import app

API_PATH = "/student/mistakes/explain"
ENV = {
    "LLMCLIENT_INTERNAL_API_KEY": "mistake-explanation-regression-key",
    "OPENAI_API_KEY": "openai-regression-key",
    "OPENAI_BASE_URL": "",
}
HEADERS = {"Authorization": f"Bearer {ENV['LLMCLIENT_INTERNAL_API_KEY']}"}


def payload(**changes):
    result = {
        "itemRef": "exam-4:q8",
        "model": "gpt-5.4-mini",
        "question": {
            "type": "single",
            "stem": "若 2x + 3 = 11，x 为多少？",
            "options": {"A": "2", "B": "3", "C": "4", "D": "5"},
        },
        "grading": {"score": 0, "maxScore": 4},
        "studentResponse": {"selected": ["B"]},
        "publishedAnswer": {"value": "C"},
        "evidence": ["question", "grading", "studentResponse", "publishedAnswer"],
    }
    result.update(changes)
    return result


def model_result(**changes):
    result = {
        "itemRef": "exam-4:q8",
        "hint": "先想办法单独留下 x。",
        "steps": ["等式两边同时减去 3。", "再将两边同时除以 2。"],
        "observations": [{
            "text": "记录的选择是 B。",
            "evidenceRefs": ["studentResponse"],
        }],
        "evidenceRefs": ["question", "studentResponse"],
        "limitations": [],
        "retryPrompt": "请先写出等式两边同时减去 3 后的结果。",
    }
    result.update(changes)
    return result


class MistakeExplanationContractTest(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, ENV)
        env.start()
        self.addCleanup(env.stop)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def test_endpoint_returns_structured_single_question_result(self):
        with patch("llmclient.server.run_mistake_explanation") as run:
            run.return_value = {**model_result(), "usage": {"tokensIn": 48, "tokensOut": 36}}
            response = self.client.post(API_PATH, headers=HEADERS, json=payload())

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["itemRef"], "exam-4:q8")
        self.assertEqual(response.json()["usage"], {"tokensIn": 48, "tokensOut": 36})
        request = run.call_args.args[1]
        self.assertEqual(request.itemRef, "exam-4:q8")
        self.assertNotIn("studentId", request.model_dump())

    def test_endpoint_requires_internal_auth_and_rejects_multiple_questions(self):
        self.assertEqual(self.client.post(API_PATH, json=payload()).status_code, 401)
        multi_question_payload = payload(questions=[{"stem": "another question"}])
        self.assertEqual(
            self.client.post(API_PATH, headers=HEADERS, json=multi_question_payload).status_code,
            422,
        )

    def test_endpoint_rejects_inconsistent_evidence_and_score(self):
        for invalid in [
            payload(evidence=["question", "grading"]),
            payload(grading={"score": 5, "maxScore": 4}),
            payload(evidence=["question", "grading", "studentResponse", "studentResponse"]),
        ]:
            with self.subTest(invalid=invalid):
                self.assertEqual(
                    self.client.post(API_PATH, headers=HEADERS, json=invalid).status_code,
                    422,
                )

    def test_provider_sends_one_question_and_uses_strict_contract(self):
        with patch.object(provider, "request_openai_json") as request_model:
            request_model.return_value = (str_model_json(model_result()), (48, 36))
            answer = provider.run_mistake_explanation(
                provider.ModelConfig(
                    id="gpt-5.4-mini", provider="openai", label="test",
                    key_env="OPENAI_API_KEY", thinking=False,
                ),
                MistakeExplanationRequest.model_validate(payload()),
            )

        self.assertEqual(answer["itemRef"], "exam-4:q8")
        self.assertEqual(answer["usage"], {"tokensIn": 48, "tokensOut": 36})
        task = request_model.call_args.args[4]
        self.assertIn('"itemRef":"exam-4:q8"', task)
        self.assertIn('"studentResponse":{"selected":["B"]}', task)
        self.assertEqual(task.count('"itemRef"'), 1)
        self.assertNotIn("studentId", task)
        self.assertEqual(request_model.call_args.args[5], [])

    def test_response_rejects_wrong_question_unknown_evidence_and_extra_fields(self):
        request = MistakeExplanationRequest.model_validate(payload())
        invalid_responses = [
            model_result(itemRef="exam-4:q9"),
            model_result(evidenceRefs=["question", "classScores"]),
            {**model_result(), "score": 4},
        ]
        for invalid in invalid_responses:
            with self.subTest(invalid=invalid):
                with self.assertRaises(provider.MistakeExplanationOutputError):
                    provider.parse_mistake_explanation(str_model_json(invalid), request)

    def test_absent_student_response_cannot_receive_personalized_observations(self):
        request = MistakeExplanationRequest.model_validate(payload(
            studentResponse=None,
            publishedAnswer=None,
            evidence=["question", "grading"],
        ))
        response = model_result(
            observations=[{"text": "你选了 B。", "evidenceRefs": ["studentResponse"]}],
            evidenceRefs=["question"],
        )
        with self.assertRaises(provider.MistakeExplanationOutputError):
            provider.parse_mistake_explanation(str_model_json(response), request)

    def test_image_is_single_bounded_and_mime_checked(self):
        png = b"\x89PNG\r\n\x1a\n" + b"\0" * 16
        encoded = base64.b64encode(png).decode("ascii")
        request = MistakeExplanationRequest.model_validate(payload(images=[
            {"kind": "question", "mimeType": "image/png", "base64": encoded},
        ]))
        provider._decode_question_image(request.images[0].model_dump())

        invalid = payload(images=[
            {"kind": "question", "mimeType": "image/jpeg", "base64": encoded},
        ])
        with self.assertRaises(ValueError):
            provider.run_mistake_explanation(
                provider.ModelConfig(
                    id="gpt-5.4-mini", provider="openai", label="test",
                    key_env="OPENAI_API_KEY", thinking=False,
                ),
                MistakeExplanationRequest.model_validate(invalid),
            )


def str_model_json(value):
    import json

    return json.dumps(value, ensure_ascii=False)


if __name__ == "__main__":
    unittest.main(verbosity=2)
