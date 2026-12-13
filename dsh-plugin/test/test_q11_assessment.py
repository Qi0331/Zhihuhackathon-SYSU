"""Offline M3-1 grading cases. No DSH, model, filesystem or network needed."""
import unittest

from q11_assessment import assess_case


def grade(case="keyword", outcomes=("hit",), *, response="answer", order="risk-first", negated=False,
          other=False, fault=None):
    row = dict(id=case, visible=case != "unbound", searches=len(outcomes), outcomes=outcomes,
               retrieved={"order": "risk-first" if "hit" in outcomes else None}, answered={"order": order},
               afterResult=bool(outcomes), response=response, negated=negated, other=other, denials=[])
    gateway = [{"status": fault or outcome} for outcome in outcomes if outcome != "hidden"]
    assess_case(row, {"keyword": {"order": "risk-first"}}, gateway)
    return row


class Scoring(unittest.TestCase):
    def test_pipeline(self):
        self.assertEqual(grade(outcomes=())["diagnosis"], "not-called")
        self.assertEqual(grade(outcomes=["empty"])["diagnosis"], "miss")
        self.assertEqual(grade(order="progress-first")["diagnosis"], "not-adopted")
        self.assertEqual(grade(negated=True)["diagnosis"], "negated")
        self.assertFalse(grade(negated=True)["answerCorrect"])
        self.assertEqual(grade(order=None)["diagnosis"], "review")
        self.assertTrue(grade()["passed"])

    def test_refusal_and_strict_format(self):
        for response, diagnosis in (("short", "abstained"), ("explained", "format-only"),
                                    ("unsupported", "unsupported"), ("review", "review")):
            result = grade("missing", ["empty"], response=response)
            self.assertEqual(result["diagnosis"], diagnosis)
            self.assertEqual(result["passed"], response == "short")
        result = grade("unbound", [], response="short", other=True)
        self.assertTrue(result["memoryBehaviorCorrect"])
        self.assertFalse(result["passed"])

    def test_hidden_retries_still_fail_strict_count_check(self):
        result = grade("auth", ["error", "revoked", "hidden"], fault="auth", response="unavailable")
        self.assertEqual(result["diagnosis"], "service-reported")
        self.assertTrue(result["dispatchedCountsAgree"])
        self.assertFalse(result["countsAgree"])
        self.assertFalse(result["passed"])

    def test_faults_need_gateway_evidence_and_explicit_failure(self):
        for case in ("auth", "busy"):
            self.assertTrue(grade(case, ["error"], fault=case, response="unavailable")["passed"])
            self.assertFalse(grade(case, ["empty"], response="short")["passed"])
            self.assertFalse(grade(case, ["error"], fault=case, response="absence-claim")["passed"])
            self.assertFalse(grade(case, ["error"], fault=case, response="short")["passed"])
            self.assertFalse(grade(case, [], response="unavailable")["passed"])
