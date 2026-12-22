"""Loaded by Python at start: the waits of the tool are recorded in WAIT_LOG instead of being waited."""
import os
import time


def _sleep(seconds):
    with open(os.environ["WAIT_LOG"], "a", encoding="utf-8", newline="\n") as f:
        f.write(f"{seconds:g}\n")


if os.environ.get("WAIT_LOG"):
    time.sleep = _sleep
