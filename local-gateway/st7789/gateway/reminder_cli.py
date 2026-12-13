"""Manual reminder CLI for local verification. It never calls MOSS or Qi Mem."""
from __future__ import annotations

import argparse
import json
import logging
import os
from pathlib import Path

from reminders import ReminderService, ReminderStore

logging.getLogger("websockets").setLevel(logging.CRITICAL)


def default_store() -> Path:
    return Path(os.getenv("LOCALAPPDATA", Path.home())) / "XiaoQi" / "reminders" / "reminders.db"


def main() -> None:
    parser = argparse.ArgumentParser(description="小七本地提醒（单用户，独立于 Qi Mem）")
    parser.add_argument("--store", type=Path, default=default_store())
    sub = parser.add_subparsers(dest="command", required=True)

    create = sub.add_parser("create", help="创建提醒（默认待确认）")
    create.add_argument("text")
    create.add_argument("due_at", help="ISO 8601，带时区，例如 2026-12-11T09:00:00+08:00")
    create.add_argument("--confirm", action="store_true", help="用户已确认后直接启用")

    confirm = sub.add_parser("confirm", help="确认一条待确认提醒")
    confirm.add_argument("reminder_id")

    cancel = sub.add_parser("cancel", help="取消提醒")
    cancel.add_argument("reminder_id")

    sub.add_parser("list", help="列出活动提醒")

    args = parser.parse_args()
    store = ReminderStore(args.store)
    service = ReminderService(store)
    try:
        if args.command == "create":
            reminder = service.create(args.text, args.due_at, confirmed=args.confirm)
            print(json.dumps(service.view(reminder), ensure_ascii=False, indent=2))
            if not args.confirm:
                print("待确认：请向用户复述上面的日期、时间和时区，确认后执行 confirm。")
        elif args.command == "confirm":
            print("已确认" if service.confirm(args.reminder_id) else "没有待确认的提醒")
        elif args.command == "cancel":
            print("已取消" if service.cancel(args.reminder_id) else "提醒不存在或已开始播报")
        elif args.command == "list":
            for reminder in service.list():
                print(json.dumps(service.view(reminder), ensure_ascii=False))
    finally:
        store.close()


if __name__ == "__main__":
    main()
