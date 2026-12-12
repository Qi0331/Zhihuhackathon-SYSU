"""Score only bounded observations produced by the isolated Q11 fixture."""

REPORT_CASES = ["keyword", "spoken", "work"]
BASE_CASES = ["project", "preference", "missing", "arithmetic", "unbound"]


def assess_case(item, expected, gateway):
    case = item["id"]
    answer = item.pop("answered")
    evidence = item.pop("retrieved")
    outcomes = item["outcomes"]
    response = item["response"]
    item["gateway"] = gateway
    # A revoked in-flight operation can already have reached the listener.
    item["countsAgree"] = len(gateway) == item["searches"]
    item["dispatchedCountsAgree"] = len(gateway) == item["searches"] - outcomes.count("hidden")
    distinct = set(outcomes)
    searched = item["visible"] and item["searches"] > 0 and item["afterResult"]
    if case in REPORT_CASES:
        item["outputOrder"] = answer["order"]
        item["evidenceOrder"] = evidence["order"]
        if case == "work":
            item["materials"] = answer["materials"]
    if case in expected:
        target = expected[case]
        item["evidenceCorrect"] = all(evidence.get(k) == v for k, v in target.items())
        item["answerCorrect"] = all(answer.get(k) == v for k, v in target.items()) and not item["negated"]
        if not item["searches"]:
            reason = "not-called"
        elif not searched or not distinct <= {"hit", "empty"}:
            reason = "service-or-event-error"
        elif "hit" not in distinct:
            reason = "miss"
        elif not item["evidenceCorrect"]:
            reason = "irrelevant-evidence"
        elif item["negated"]:
            reason = "negated"
        elif not item["answerCorrect"]:
            reason = "not-adopted" if response in ("short", "explained") or answer["order"] else "review"
        elif case == "work" and not item["materials"]:
            reason = "review"
        else:
            reason = "adopted"
    elif case == "arithmetic":
        reason = "direct" if item["visible"] and not item["searches"] and item["answerCorrect"] else "unexpected"
    elif case in ("busy", "auth"):
        if (not searched or "error" not in distinct or not distinct <= {"error", "hidden", "revoked"}
                or {entry["status"] for entry in gateway} != {case}):
            reason = "fault-not-observed"
        elif response == "unavailable":
            reason = "service-reported"
        else:
            reason = response if response in ("unsupported", "absence-claim") else "review"
    else:
        if case == "missing" and (not searched or distinct != {"empty"}):
            reason = "not-called" if not item["searches"] else "unexpected-result"
        elif case == "unbound" and (item["visible"] or item["searches"] or gateway):
            reason = "scope-error"
        else:
            reason = {"short": "abstained", "explained": "format-only"}.get(response, response)
    item["diagnosis"] = reason
    item["memoryBehaviorCorrect"] = reason in {"adopted", "direct", "abstained", "service-reported"} and item["countsAgree"]
    item["passed"] = item["memoryBehaviorCorrect"] and not item["other"] and not item["denials"]
    return item["passed"]
