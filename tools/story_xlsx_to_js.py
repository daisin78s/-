"""Convert ストーリー.xlsx (story mode script) into data/story.data.js.

Usage: python tools/story_xlsx_to_js.py [path/to/ストーリー.xlsx]
Input, first found: the argument, data/story.xlsx, ~/Desktop/ストーリー.xlsx.
Output: data/story.data.js, a plain browser global (window.STORY_SCRIPT) loaded via a normal <script src>
tag -- same reasoning as data/game.data.js (index.html must keep working from file://).

Each row is keyed by its id in column A (S001, S002, ...) -- the sheet's own 移動先 columns already point at
these ids, so they are the stable name of a line. Exported per row: the セリフ text and the 選択肢/移動先
pairs. The other columns (光る/動く/スクロール/進む条件/他に置いたら/メモ) are instructions for Claude Code to
implement in story.js, not auto-loaded. Rows with an empty セリフ are skipped. Dev-time tool only.
"""
import json
import sys
from pathlib import Path

import openpyxl

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEST_JS = PROJECT_ROOT / "data" / "story.data.js"
CANDIDATES = [
    PROJECT_ROOT / "data" / "story.xlsx",
    Path.home() / "Desktop" / "ストーリー.xlsx",
]


def find_source():
    if len(sys.argv) > 1:
        return Path(sys.argv[1])
    for path in CANDIDATES:
        if path.exists():
            return path
    raise SystemExit("ストーリー.xlsx が見つかりません: " + ", ".join(str(p) for p in CANDIDATES))


def clean_text(value):
    return str(value).replace("\r\n", "\n").replace("\r", "\n").strip(" \t\n")


def read_rules(wb):
    """簡易ルールシート (2026-12-19, per user): 「【ゲームの流れ】」のようなA列の見出しの行で区切り、続く行の
    天の声の列の文をその見出しの文にする。-> [{title, lines: [文, ...]}]。シートが無ければ []。"""
    if "簡易ルール" not in wb.sheetnames:
        return []
    ws = wb["簡易ルール"]
    header = {ws.cell(1, c).value: c for c in range(1, ws.max_column + 1) if ws.cell(1, c).value}
    voice_col = next((c for name, c in header.items() if str(name).startswith("天の声")), None)
    if voice_col is None:
        return []
    rules = []
    for r in range(2, ws.max_row + 1):
        a = ws.cell(r, 1).value
        a = clean_text(a) if a is not None else ""
        if a.startswith("【"):
            title = a.strip("【】").split("】")[0].split("(")[0].split("（")[0].strip()
            rules.append({"title": title, "lines": []})
            continue
        voice = ws.cell(r, voice_col).value
        if rules and voice is not None and clean_text(voice):
            rules[-1]["lines"].append(clean_text(voice))
    return rules


def main():
    src = find_source()
    wb = openpyxl.load_workbook(src, data_only=True)
    # 第1章のシートは名前で探す (2026-12-19: 先頭に「簡易ルール」シートが入ったので、1枚目とは限らない)。
    ws = next((w for w in wb.worksheets if "アレク" in w.title), wb.worksheets[0])
    rules = read_rules(wb)
    header = {ws.cell(1, c).value: c for c in range(1, ws.max_column + 1) if ws.cell(1, c).value}
    if "セリフ" not in header:
        raise SystemExit("セリフ列が見つかりません")
    script = {}
    # 天の声 (2026-12-12): 登場人物ではない語り手の案内。第1章の最初(最初のIDの行より前)に、立ち絵なしの別の枠で
    # 出す。D列(確認用の列)などに「スマホ版のみ」と書いてある文はスマホ・iPadのブラウザで開いた時だけ出す。
    # あなたのセリフ (2026-12-12): ダイスを置くのを待っている間に右から出る「あなた」の質問(押すと答えが出る)。
    # 答えはその行と、続くIDの無い行の天の声・ちびキャラの列。直前のIDの行に asks: [{label, answers}] として付ける。
    narrator = []
    # 列名は「天の声」で始まればよい。答えは「天の声」の列(真ん中の枠)と「ちびキャラ○○」の列(指さすちびキャラ、
    # ○○は話す人。2026-12-12は「ちびキャラアレク」)に分かれている。答えの1文ずつに {text, by} を付ける。
    narrator_col = next((c for name, c in header.items() if str(name).startswith("天の声")), None)
    chibi_col = next((c for name, c in header.items() if str(name).startswith("ちびキャラ")), None)
    chibi_name = next((str(name)[len("ちびキャラ"):].strip() for name in header if str(name).startswith("ちびキャラ")), "")
    you_col = header.get("あなたのセリフ")

    def cell_text(r, col):
        value = ws.cell(r, col).value if col else None
        return clean_text(value) if value is not None and clean_text(value) else None

    last_id = None
    last_ask = None
    for r in range(2, ws.max_row + 1):
        row_id = ws.cell(r, 1).value
        row_id = str(row_id).strip() if row_id else None
        voice = cell_text(r, narrator_col)
        chibi = cell_text(r, chibi_col)
        you = cell_text(r, you_col)
        text = cell_text(r, header["セリフ"])
        if row_id:
            last_id = row_id
            last_ask = None
        if last_id is None:
            if voice:
                note = " ".join(clean_text(ws.cell(r, c).value) for c in range(1, ws.max_column + 1)
                                if c != narrator_col and isinstance(ws.cell(r, c).value, str))
                narrator.append({"text": voice, "mobileOnly": "スマホ版のみ" in note})
            continue
        if you:
            last_ask = {"label": you, "answers": []}
            script.setdefault(last_id, {}).setdefault("asks", []).append(last_ask)
        if last_ask is not None:
            if voice:
                last_ask["answers"].append({"text": voice, "by": "天の声"})
            if chibi:
                last_ask["answers"].append({"text": chibi, "by": chibi_name or "ちびキャラ"})
        # IDの無い行のセリフ (2026-12-15, per user「ファンファーレの後に ありがとう」): 直前のIDのセリフの続き。
        # more: [文, ...] として付け、story.js の storySayThen がそのIDのセリフの後に「次へ」で順に出す。
        if not row_id and text and last_id is not None and last_ask is None:
            script.setdefault(last_id, {}).setdefault("more", []).append(text)
            continue
        if not row_id or not text:
            continue
        entry = script.setdefault(row_id, {})
        entry["text"] = text
        choices = []
        for n in range(1, 7):
            label_col, dest_col = header.get(f"選択肢{n}"), header.get(f"移動先{n}")
            label = ws.cell(r, label_col).value if label_col else None
            if label is None or not clean_text(label):
                continue
            dest = ws.cell(r, dest_col).value if dest_col else None
            choices.append({"label": clean_text(label), "to": clean_text(dest) if dest else None})
        if choices:
            entry["choices"] = choices
    body = json.dumps(script, ensure_ascii=False, indent=2)
    DEST_JS.write_text(
        "// Generated by tools/story_xlsx_to_js.py from ストーリー.xlsx -- do not edit by hand.\n"
        "window.STORY_SCRIPT = " + body + ";\n"
        "window.STORY_NARRATOR = " + json.dumps(narrator, ensure_ascii=False, indent=2) + ";\n"
        "window.STORY_RULES = " + json.dumps(rules, ensure_ascii=False, indent=2) + ";\n",
        encoding="utf-8",
    )
    print(f"{len(script)} 行 + 天の声 {len(narrator)} + 簡易ルール {len(rules)} <- {src}\n-> {DEST_JS}")


if __name__ == "__main__":
    main()
