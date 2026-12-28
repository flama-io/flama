"""Answers Flama's questions about Python code.

    python3 -I -B flama_helper.py JOB ANSWER

JOB is a JSON file with a "question" and what it needs. ANSWER gets either
{"ok": true, "facts": ...} or {"ok": false, "reason": "..."}.

The helper reads code and never imports it. It uses the standard library only.
This file has to parse on old versions of Python, so that they get a reason
instead of a syntax error.

Each question is a function from the job to facts. A question that needs its own
reader keeps that reader in a module beside this one: `uv_lock.py` reads uv
lockfiles.
"""

import json
import os
import sys

OLDEST = (3, 11)


def about(job):
    """The Python that runs this helper, which is the one whose syntax it can read."""
    return {"python": "%d.%d.%d" % tuple(sys.version_info[:3])}


def later(question, module="compare"):
    """A question from a module of its own, which old versions of Python cannot parse.

    The import is inside the function for the same reason this file defers the
    question: a module that this version of Python cannot parse is a reason, not
    a syntax error at start-up.
    """

    def ask(job):
        import importlib

        return getattr(importlib.import_module(module), question)(job)

    return ask


# Python's -I option leaves this folder out of the import path. Nothing but the
# helper's own modules is in it.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# One entry for each question. A question raises ValueError with a reason that a
# reader of the report understands when it cannot be answered.
QUESTIONS = {
    "about": about,
    "compare": later("compare"),
    "surface": later("surface"),
    "read-uv-lock": later("read", "uv_lock"),
}


def answer(job):
    if sys.version_info[:2] < OLDEST:
        found = "%d.%d" % tuple(sys.version_info[:2])
        return {"ok": False, "reason": "Python %s is too old, Flama needs %d.%d or newer" % ((found,) + OLDEST)}
    question = QUESTIONS.get(job.get("question"))
    if question is None:
        return {"ok": False, "reason": "the Python helper does not know the question %r" % job.get("question")}
    try:
        return {"ok": True, "facts": question(job)}
    except ValueError as error:
        return {"ok": False, "reason": str(error)}


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8") as source:
        result = answer(json.load(source))
    with open(sys.argv[2], "w", encoding="utf-8") as target:
        json.dump(result, target)
