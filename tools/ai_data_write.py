"""
Writes the JSON aggregate report from tools/ai_data_report.js into AI.DATA.xlsx's existing sheets
(CONJOB, ABCM) -- fills in cells by matching existing row/column headers, never touches the sheet
layout/formatting itself.

CONJOB sheet: two pairs of 8x9 tables sharing the same layout (CON001A/002A/003A/004A/001B/002B/003B/
004B rows x JOB001..JOB008 columns) -- "試行回数" (trial count), "平均得点" (average score, QST VP
excluded -- see report['conjob'][].avgScore's own doc in ai_data_report.js), (2026-08-09, per user
request) "QST平均得点" (QST's own average VP contribution, same row/col layout, a separate table further
down the sheet -- report['conjob'][].avgQstScore), and (2026-08-20, per user request) "平均順位" (average
final placement 1-4, same row/col layout again -- report['conjob'][].avgRank).
2026-10-12 correction: the JOB column headers used to have no tier suffix (JOB cards only ever had an 'A'
face), so a jobFaceId like "JOB005A" was matched by stripping the trailing letter -- but the 2026-10-11
JOB A/B redesign gave JOB real A/B tiers just like CON, so jobFaceId is now matched directly, same as
conFaceId (stripping would look up a physical id ("JOB005") that no longer exists as its own row in
game.json's JOB sheet at all, silently skipping every single JOB/CONJOB entry -- found via a real
1000-game run that came back entirely blank). A fifth, single-row table (2026-08-07, per user spec) lives
at row 30 ("使用回数" in column A, JOB001..JOB008 in B:I, the user's own pre-existing layout -- found by
inspection, same as the tables above): one aggregate "usage" value per JOB (not per-round) -- see
report['job']'s own meaning, set by tools/ai_data_report.js's jobEntry doc.

ABCM sheet: one table, ID column (every A/B/C tier-A and tier-B face, M001-M012, plus "D" for "gained a
new colored die") x 試行回数1R-4R / 平均得点1R-4R / QST平均得点1R-4R / 使用回数1-4 / 平均順位 / 平均順位1R-4R
columns (2026-08-20: 平均順位 is a SINGLE column -- the overall average final placement across every round
that card was built in, see report['abcm'][id].avgRank -- and 平均順位1R-4R are the per-round breakdown
added right alongside it, see report['abcm'][id][round].avgRank; both are written). Column
positions are looked up by their own header text (find_col, below), not hardcoded -- the exact same
"never desync from the sheet's actual current layout" reasoning as CONJOB's find_table/find_header_row
(2026-08-09: this sheet's columns were reshuffled to interleave the new QST平均得点{r}R columns between
each existing 平均得点{r}R one, which would have silently written into the wrong columns had the old
hardcoded indices been kept). The 使用回数 columns (2026-08-07, per user spec, also the user's own
pre-existing layout addition) only ever get a value for rows report['abcm'][id][round]['avgUsage'] is
non-null for (B301A/B301B, renamed from B008A/B008B by the 2026-08-24 SHOP201-203 rework's card
renumbering, and the 8 A-deck fee-generating cards -- see tools/ai_data_report.js's isUsageEligible;
B301A means "LVUP success rate", B301B means "max(天,地,人) emblem count at GAME_END" (2026-08-17,
following B301B's own PASSIVE metric change), per user spec 2026-08-12) --
every other row's cells are cleared to blank, not written as 0, so a card with no "usage" concept
at all never shows a misleading number.

Usage: python tools/ai_data_write.py [jsonPath] [xlsxPath]

Row/column headers are matched by NAME, not by ID (2026-08-18, per the user's own edit to AI.DATA.xlsx:
"NAMEや能力など直しました" -- both CONJOB's row labels (was "CON001A" etc, now "祝福" etc) and column
labels (was "JOB001" etc, now "社交家" etc), plus ABCM's ID column (was "A001A" etc, now "小麦畑の支配"
etc, except the literal "D" row, which isn't a real card and has no NAME to look up), switched from
physical/face IDs to the card's actual Japanese name. report['conjob']/['job']/['abcm'] still key by ID
(that's what the AI engine/data-loader deal in), so every ID this script looks up against the sheet is
first translated to its NAME via data/game.json (loaded fresh here, independent of the JSON report) --
see NAME_BY_* below. A missing lookup falls back to the raw ID unchanged (same effect as the old
behavior: it just won't match anything in the NAME-keyed sheet either, so still ends up skipped/reported
rather than silently mis-filed).
"""

import json
import sys
import openpyxl
from openpyxl.utils import get_column_letter

JSON_PATH = sys.argv[1] if len(sys.argv) > 1 else 'output/ai_data_report.json'
XLSX_PATH = sys.argv[2] if len(sys.argv) > 2 else 'AI.DATA.xlsx'

with open(JSON_PATH, 'r', encoding='utf-8') as f:
    report = json.load(f)

with open('data/game.json', 'r', encoding='utf-8') as f:
    game_data = json.load(f)
NAME_BY_CON_FACE = {row['ID']: row['NAME'] for row in game_data['CON']}
NAME_BY_JOB = {row['ID']: row['NAME'] for row in game_data['JOB']}
NAME_BY_CARD_FACE = {row['ID']: row['NAME'] for sheet in ('A', 'B', 'C', 'M') for row in game_data[sheet]}

wb = openpyxl.load_workbook(XLSX_PATH)

# ---------------------------------------------------------------------------
# CONJOB sheet
# ---------------------------------------------------------------------------
ws = wb['CONJOB']

def find_table(header_row):
    """Given the row index of a table's own header row, returns {con_name: row_idx} and
    {job_name: col_idx} (row/column labels are read verbatim from the sheet -- 2026-10-12: these are
    Japanese card NAMEs, not ids at all, see this file's own top-of-file doc)."""
    row_map = {}
    r = header_row + 1
    while ws.cell(row=r, column=1).value:
        row_map[ws.cell(row=r, column=1).value] = r
        r += 1
    col_map = {}
    c = 2
    while ws.cell(row=header_row, column=c).value:
        col_map[ws.cell(row=header_row, column=c).value] = c
        c += 1
    return row_map, col_map

def find_header_row(label):
    """Finds label ("試行回数" or "平均得点") in column A -- searched fresh each run rather than a
    hardcoded row number, so inserting/removing CON rows (e.g. 2026-08-03's CON005A/B addition) never
    silently desyncs this script from the sheet's actual current layout. Scans the whole used range
    (not stopping at the first blank row) since the two tables are separated by blank spacer rows."""
    for r in range(1, ws.max_row + 1):
        if ws.cell(row=r, column=1).value == label:
            return r
    raise ValueError(f'Could not find a "{label}" header in column A of the CONJOB sheet')

count_rows, count_cols = find_table(find_header_row('試行回数'))
avg_header_row = find_header_row('平均得点')
avg_rows, avg_cols = find_table(avg_header_row)
# QST平均得点 (2026-08-09, per user request) -- a third table, same row/col layout as the two above,
# further down the sheet (the user's own pre-existing addition, found the same dynamic way).
qst_avg_rows, qst_avg_cols = find_table(find_header_row('QST平均得点'))
# 平均順位 (2026-08-20, per user request: "これを参考に平均順位を書き出すようにしてほしい") -- a fourth
# table, same CON row / JOB column layout as the three above (no extra 独自 column like 平均得点's own
# VPペナルティ平均, but it does share the same headerless per-CON marginal column N every table here has
# -- see this file's own N-column comment below), also the user's own pre-existing addition.
rank_avg_rows, rank_avg_cols = find_table(find_header_row('平均順位'))

def find_col_in_row(row, label):
    """Same idea as find_col (below, ABCM sheet) but for a given CONJOB header row rather than always
    row 1 -- used for the 平均得点 table's own extra columns (K/N) that live past its JOB008 column."""
    for c in range(1, ws.max_column + 1):
        if ws.cell(row=row, column=c).value == label:
            return c
    raise ValueError(f'Could not find column "{label}" in CONJOB row {row}')

# Clears only the JOB001..JOB008 data cells this script actually writes (2026-08-03, per user feedback:
# "すでにある数字を上書きして大丈夫です" for a fresh N-game run) -- without this, a combination that
# simply didn't occur in *this* run would silently keep whatever number an earlier (possibly pre-bugfix)
# run left behind, mixing two different AI behaviors/seed counts in the same sheet.
# Bounded to max(count_cols.values()) (2026-08-07, fixing a bug reported by the user: "CONJOBシートの
# セルL16からM25までもコピペされるようにしてください") -- this used to sweep all the way to
# ws.max_column, which also wiped columns L/M (rows 16-25, alongside the 平均得点 table): the user's own
# hand-maintained reference notes (each CON face's own ONCE-effect DSL + INST description text, e.g. row
# 16 = CON001A's "ADD(6K)" / "資源◯の上限7個..."), unrelated to anything this script computes or writes.
last_job_col = max(count_cols.values())
for row_map in (count_rows, avg_rows, qst_avg_rows, rank_avg_rows):
    for r in row_map.values():
        for c in range(2, last_job_col + 1):
            ws.cell(row=r, column=c).value = None

written = 0
skipped = []
for entry in report['conjob']:
    con_face_id = entry['con']
    # entry['job'] can be None (2026-10-11, found via a real 500-game run: one player's historyByPlayerId
    # ended up with jobFaceId=null, i.e. player.jobCardId was never set -- a genuine, presumably very rare
    # onboarding edge case, not something this write step should try to diagnose). re.sub() on None used
    # to throw here, which aborted the WHOLE script before it ever reached the ABCM/HighScores sheets
    # below -- CONJOB itself had already been written to `ws` in memory by this point but wb.save() never
    # ran, so the xlsx silently kept whatever ABCM data an earlier checkpoint had (frequently none at all,
    # if this was the very first checkpoint) while CONJOB looked current. Skipping just this one
    # malformed entry (same pattern as the "name not found" skip below) lets every other entry, and both
    # other sheets, still get written normally.
    if not entry['job']:
        skipped.append((con_face_id, entry['job']))
        continue
    # 2026-10-12, per user report ("空白なので直して" -- AIDATA20261012-1.xlsx, 1000-game real run, all
    # 118 CONJOB combinations skipped): this used to strip JOB ids down to their physical id (e.g.
    # "JOB005A" -> "JOB005") on the assumption JOB only ever had one real face (see this file's own
    # top-of-file doc, now stale) -- but the 2026-10-11 JOB A/B redesign gave JOB real tiers just like
    # CON, so game.json's JOB sheet (and NAME_BY_JOB below) is now keyed by the FULL face id
    # ("JOB005A"/"JOB005B" as separate rows with separate NAMEs), never by the bare physical id. Stripping
    # the trailing letter therefore looked up a physical id that no longer exists in NAME_BY_JOB at all,
    # silently fell back to the unmatched raw id, and skipped every single entry. Use the face id directly
    # now, same as con_face_id just above.
    con_name = NAME_BY_CON_FACE.get(con_face_id, con_face_id)
    job_name = NAME_BY_JOB.get(entry['job'], entry['job'])
    if con_name not in count_rows or job_name not in count_cols:
        skipped.append((con_face_id, entry['job']))
        continue
    ws.cell(row=count_rows[con_name], column=count_cols[job_name], value=entry['count'])
    ws.cell(row=avg_rows[con_name], column=avg_cols[job_name], value=round(entry['avgScore'], 2))
    ws.cell(row=qst_avg_rows[con_name], column=qst_avg_cols[job_name], value=round(entry['avgQstScore'], 2))
    ws.cell(row=rank_avg_rows[con_name], column=rank_avg_cols[job_name], value=round(entry['avgRank'], 2))
    written += 1

print(f'CONJOB: wrote {written} combinations, skipped {len(skipped)}: {skipped}')

# N (per-CON marginal average across the JOB columns; historically called "K" in this comment from when
# it lived at column K, before J was abolished -- see below): TRUE per-CON weighted average (2026-08-31,
# per user report: "AIDATAのCONJOBのN列 今は簡易的な平均を入れているが これを実際の平均が出るように直し
# てほしい"), computed in ai_data_report.js's conEntry (see its own doc) the exact same way the JOB-axis
# rows 31/51/69 were already fixed on 2026-08-20 -- replaces the sheet's own unweighted
# "=AVERAGE(11 already-averaged per-JOB cells)" formula, which silently over-weights a CON+JOB combo with
# very few trials exactly as much as one with many. Written as a plain Python value (not a live formula
# any more, since the correct computation needs the underlying per-game sums this script doesn't have --
# only ai_data_report.js does), for all three tables (avg_rows/qst_avg_rows/rank_avg_rows) -- the
# 平均順位 table's own N column had the same formula (pre-existing in the user's own sheet, never
# previously touched by this script) with the same bias, so it's fixed here too rather than left as-is.
# J (2026-08-10, per user report: "試行回数が0のものがあると平均値が著しくずれてしまいます") is not
# written any more -- it only ever existed to feed a divide-by-a-fixed-8 computation this file abolished
# then, and nothing reads it today.
j_col = last_job_col + 1
n_col = last_job_col + 2
# Blanked for every CON row unconditionally, not just ones report['con'] has data for this run (same
# "never let a stale number from an earlier run linger" policy this file already applies to the JOB001..
# JOBnnn cells above) -- a CON with zero trials this run would otherwise keep whatever N value an
# earlier, possibly differently-configured run left behind. Note: ws.cell(row, column, value=None) is a
# NO-OP in openpyxl (its cell() only assigns when value is not None) -- must set .value on the returned
# Cell directly to actually clear it (found while verifying this fix: the pre-existing J-column "blank"
# below had the same silent-no-op bug, harmless there since nothing reads J any more, but it would have
# defeated this N-column fix's whole point).
for row_map in (avg_rows, qst_avg_rows, rank_avg_rows):
    for con_face_id, r in row_map.items():
        ws.cell(row=r, column=j_col).value = None  # abolished -- see this block's own comment
        ws.cell(row=r, column=n_col).value = None

con_avg_written = 0
con_avg_skipped = []
for con_face_id, entry in report.get('con', {}).items():
    con_name = NAME_BY_CON_FACE.get(con_face_id, con_face_id)
    if con_name not in avg_rows:
        con_avg_skipped.append(con_face_id)
        continue
    if entry.get('avgScore') is not None:
        ws.cell(row=avg_rows[con_name], column=n_col, value=round(entry['avgScore'], 2))
    if entry.get('avgQstScore') is not None:
        ws.cell(row=qst_avg_rows[con_name], column=n_col, value=round(entry['avgQstScore'], 2))
        # 平均得点の表のN列(以前のJ列の場所)には、そのCONのクエスト平均点を書く (2026-11-02, per user「AIDATA この場所に
        # クエストの点数も記載して 合計点が分かるようにしてほしい」) -- 表の右の P列(=N+O)が、クエスト込みの合計になる。
        ws.cell(row=avg_rows[con_name], column=j_col, value=round(entry['avgQstScore'], 2))
    if entry.get('avgRank') is not None:
        ws.cell(row=rank_avg_rows[con_name], column=n_col, value=round(entry['avgRank'], 2))
    con_avg_written += 1

print(f'CONJOB N (CONの真の加重平均: 平均得点/QST平均得点/平均順位): wrote {con_avg_written} CON faces, skipped {len(con_avg_skipped)}: {con_avg_skipped}')

# N (平均得点 table only, 2026-08-15, per user request: "VPペナルティがあるものは　その平均も出るように
# してください") -- one value per CON face, independent of JOB, so it doesn't fit the (CON,JOB) grid
# these tables are otherwise shaped around; found by its own header text like every other column here
# rather than a hardcoded position (see this file's own top-of-file doc on why). Only ever written for
# the CON faces report['conVpPenalty'] actually has data for (driven entirely by whatever
# tools/ai_data_report.js's CON_VP_PENALTY_FACES contains -- never hardcoded here, so this list is not
# duplicated/kept in sync here) -- every other row's cell is cleared to blank, same "no misleading number
# for a card with no such concept" policy the 使用回数 columns already use.
vp_penalty_col = find_col_in_row(avg_header_row, 'VPペナルティ平均')
for r in avg_rows.values():
    ws.cell(row=r, column=vp_penalty_col).value = None

vp_penalty_written = 0
vp_penalty_skipped = []
for con_face_id, entry in report.get('conVpPenalty', {}).items():
    con_name = NAME_BY_CON_FACE.get(con_face_id, con_face_id)
    if con_name not in avg_rows:
        vp_penalty_skipped.append(con_face_id)
        continue
    if entry['avgVpPenalty'] is not None:
        ws.cell(row=avg_rows[con_name], column=vp_penalty_col, value=round(entry['avgVpPenalty'], 2))
    vp_penalty_written += 1

print(f'CONJOB N (VPペナルティ平均): wrote {vp_penalty_written} CON faces, skipped {len(vp_penalty_skipped)}: {vp_penalty_skipped}')

# Third table: a single "使用回数" row (2026-08-07, per user spec, at the user's own pre-existing row --
# see this file's own top-of-file doc) reusing the same JOB001..JOB008 column positions as the two tables
# above (count_cols) rather than re-deriving them, since there's no separate header row of its own.
job_usage_row = find_header_row('使用回数')
for c in range(2, last_job_col + 1):
    ws.cell(row=job_usage_row, column=c).value = None

job_written = 0
job_skipped = []
for job_face_id, entry in report.get('job', {}).items():
    # 2026-10-12, see the conjob loop's own doc above (same JOB A/B redesign fix) -- use the face id
    # directly, NAME_BY_JOB is keyed by face id now, not physical id.
    job_name = NAME_BY_JOB.get(job_face_id, job_face_id)
    if job_name not in count_cols:
        job_skipped.append(job_face_id)
        continue
    if entry['avgUsage'] is not None:
        ws.cell(row=job_usage_row, column=count_cols[job_name], value=round(entry['avgUsage'], 2))
    job_written += 1

print(f'CONJOB row {job_usage_row} (JOB使用回数): wrote {job_written} JOBs, skipped {len(job_skipped)}: {job_skipped}')

# JOB trial-count totals row (2026-09-03, per user request: "CONJOBシートのB１５セルに社交家の試行回数の
# 合計を書いて その隣以降も同じように合計を出して") -- one column per JOB, at the user's own explicit cell
# address B15 (a fixed row number, unlike every other row above, since there's no pre-existing label in
# column A here for find_header_row to look up). Each cell is that JOB's own total trial count across
# every CON it was paired with (report['job'][jobFaceId]['count'], already summed once in
# ai_data_report.js's jobEntry) -- same value the 試行回数 table's own per-JOB column would sum to if you
# added up its 12 CON rows by hand.
TRIAL_TOTAL_ROW = 15
for c in range(2, last_job_col + 1):
    ws.cell(row=TRIAL_TOTAL_ROW, column=c).value = None

trial_total_written = 0
for job_face_id, entry in report.get('job', {}).items():
    # 2026-10-12, see the conjob loop's own doc above (same JOB A/B redesign fix) -- use the face id
    # directly, NAME_BY_JOB is keyed by face id now, not physical id.
    job_name = NAME_BY_JOB.get(job_face_id, job_face_id)
    if job_name not in count_cols:
        continue
    ws.cell(row=TRIAL_TOTAL_ROW, column=count_cols[job_name], value=entry['count'])
    trial_total_written += 1

print(f'CONJOB row {TRIAL_TOTAL_ROW} (JOB試行回数合計): wrote {trial_total_written} JOBs')

# 試行回数の表のO列 = その性格(CON)の試行回数の合計、O15 = 全体の合計 (2026-11-21, per user「O列に試合数の合計がほしい」
# 「これから出てくるものについて合計が表示されるように」)。テンプレートの =SUM(B:N) の式は、openpyxlで保存すると計算結果を
# 持たないので、開くアプリによっては空に見える -- 式ではなく数字で書く。
for r in list(count_rows.values()) + [TRIAL_TOTAL_ROW]:
    ws.cell(row=r, column=n_col).value = sum(
        v for v in (ws.cell(row=r, column=c).value for c in range(2, last_job_col + 1)) if isinstance(v, (int, float)))

# Per-JOB TRUE weighted average score / QST平均得点 / 平均順位 (2026-08-20, per user request: "この計算式
# で出る平均は実際の平均とずれると思います...実際の平均にしてもらうことはできますか") -- replaces the
# sheet's own unweighted "=AVERAGE(12 already-averaged per-CON cells)" formula at these rows with the real
# per-JOB weighted value computed in ai_data_report.js's jobEntry (see its own doc for why the unweighted
# version can be a real, not-always-negligible bias). Each row sits 2 rows below its own table's last CON
# row (a blank spacer row, then the marginal row) -- the same spacing the user's own sheet already uses
# for every table here, so found the same dynamic way rather than hardcoded row numbers. Row 32 (JOB's own
# QST平均得点, ="=B51" etc) and row 33 (JOB's own combined total, "=B31+B32") are left as formulas --
# writing a correct value into row 51 (and 31) automatically flows through both, no need to touch them.
job_score_row = max(avg_rows.values()) + 2
job_qst_score_row = max(qst_avg_rows.values()) + 2
job_rank_row = max(rank_avg_rows.values()) + 2
for r in (job_score_row, job_qst_score_row, job_rank_row):
    for c in range(2, last_job_col + 1):
        ws.cell(row=r, column=c).value = None

job_avg_written = 0
job_avg_skipped = []
for job_face_id, entry in report.get('job', {}).items():
    # 2026-10-12, see the conjob loop's own doc above (same JOB A/B redesign fix) -- use the face id
    # directly, NAME_BY_JOB is keyed by face id now, not physical id.
    job_name = NAME_BY_JOB.get(job_face_id, job_face_id)
    if job_name not in count_cols:
        job_avg_skipped.append(job_face_id)
        continue
    col = count_cols[job_name]
    if entry.get('avgScore') is not None:
        ws.cell(row=job_score_row, column=col, value=round(entry['avgScore'], 2))
    if entry.get('avgQstScore') is not None:
        ws.cell(row=job_qst_score_row, column=col, value=round(entry['avgQstScore'], 2))
    if entry.get('avgRank') is not None:
        ws.cell(row=job_rank_row, column=col, value=round(entry['avgRank'], 2))
    job_avg_written += 1

print(f'CONJOB rows {job_score_row}/{job_qst_score_row}/{job_rank_row} (JOBの真の加重平均: 平均得点/QST平均得点/平均順位): wrote {job_avg_written} JOBs, skipped {len(job_avg_skipped)}: {job_avg_skipped}')
# 全AIの平均 (2026-11-26, per user「すべてのAIの獲得平均点が欲しい」「素点とクエストも」→「N17-P17」): 平均得点の表の見出しの行
# (avg_header_row)のN〜P、CONごとの列と同じ並び -- N=クエスト、O=素点、P=合計(=N+O)。全部の試合の全員(CONごとの数で重み付け)。
overall_count = sum((e.get('count') or 0) for e in report.get('con', {}).values() if e.get('avgScore') is not None)
for c in (j_col, n_col, n_col + 1):
    ws.cell(row=job_score_row, column=c).value = None  # 前に一度ここ(31行目)に書いていた分を消す
    ws.cell(row=avg_header_row, column=c).value = None
if overall_count > 0:
    overall_score = sum(e['avgScore'] * e['count'] for e in report['con'].values() if e.get('avgScore') is not None) / overall_count
    overall_qst = sum((e.get('avgQstScore') or 0) * e['count'] for e in report['con'].values() if e.get('avgScore') is not None) / overall_count
    ws.cell(row=avg_header_row, column=j_col, value=round(overall_qst, 2))
    ws.cell(row=avg_header_row, column=n_col, value=round(overall_score, 2))
    jl = get_column_letter(j_col); nlc = get_column_letter(n_col)
    ws.cell(row=avg_header_row, column=n_col + 1, value=f'={jl}{avg_header_row}+{nlc}{avg_header_row}')
    print(f'CONJOB 全AIの平均(行{avg_header_row}): クエスト {overall_qst:.2f} / 素点 {overall_score:.2f} / 合計 {overall_qst + overall_score:.2f} ({overall_count}人分)')

# ---------------------------------------------------------------------------
# ABCM sheet
# ---------------------------------------------------------------------------
ws2 = wb['ABCM']
id_rows = {}
r = 2
while ws2.cell(row=r, column=1).value:
    id_rows[ws2.cell(row=r, column=1).value] = r
    r += 1

# Column positions looked up by their own row-1 header text, not hardcoded (2026-08-09 -- see this
# file's own top-of-file doc for why: this sheet's columns were reshuffled once already to interleave
# the new QST平均得点{r}R columns, which would have silently desynced a hardcoded layout).
def find_col(label):
    for c in range(1, ws2.max_column + 1):
        if ws2.cell(row=1, column=c).value == label:
            return c
    raise ValueError(f'Could not find column "{label}" in row 1 of the ABCM sheet')

COUNT_COLS = {r: find_col(f'試行回数{r}R') for r in (1, 2, 3, 4)}
AVG_COLS = {r: find_col(f'平均得点{r}R') for r in (1, 2, 3, 4)}
QST_AVG_COLS = {r: find_col(f'QST平均得点{r}R') for r in (1, 2, 3, 4)}
USAGE_COLS = {r: find_col(f'使用回数{r}') for r in (1, 2, 3, 4)}
# 平均順位 (2026-08-20, per user request) -- the overall average rank across every round that card was
# ever built in, kept as a single column (not broken out per round) alongside...
RANK_AVG_COL = find_col('平均順位')
# ...the per-round 平均順位1R-4R columns the user added right after it (2026-08-20, per user request:
# "AI.DATA平均順位1R-4Rを追加しました出せるようにおねがい") -- both forms are written; see
# tools/ai_data_report.js's own doc for why abcmOut[id][round].avgRank and abcmOut[id].avgRank coexist.
RANK_AVG_COLS = {r: find_col(f'平均順位{r}R') for r in (1, 2, 3, 4)}

# Same clear-before-write as the CONJOB sheet above, same reason.
for r in id_rows.values():
    for c in list(COUNT_COLS.values()) + list(AVG_COLS.values()) + list(QST_AVG_COLS.values()) + list(USAGE_COLS.values()) + [RANK_AVG_COL] + list(RANK_AVG_COLS.values()):
        ws2.cell(row=r, column=c).value = None

abcm_written = 0
abcm_skipped = []
for card_id, entry in report['abcm'].items():
    card_name = NAME_BY_CARD_FACE.get(card_id, card_id)  # 'D' has no card NAME, passes through unchanged
    if card_name not in id_rows:
        abcm_skipped.append(card_id)
        continue
    row = id_rows[card_name]
    for round_str in ('1', '2', '3', '4'):  # skip the sibling 'avgRank' key -- handled separately below
        cell = entry[round_str]
        round_num = int(round_str)
        ws2.cell(row=row, column=COUNT_COLS[round_num], value=cell['count'])
        if cell['avgScore'] is not None:
            ws2.cell(row=row, column=AVG_COLS[round_num], value=round(cell['avgScore'], 2))
        if cell.get('avgQstScore') is not None:
            ws2.cell(row=row, column=QST_AVG_COLS[round_num], value=round(cell['avgQstScore'], 2))
        # 孤児院の支配LV1/LV2 (2026-08-28, per user request): these two rows' own "使用回数{r}" columns
        # hold the average total VP that player personally got from 孤児院's CHANGE(...,VP,...) ACTION,
        # whole game -- NOT a plain usage count -- so avgOrphanageVp (only ever non-null for these two
        # card_ids, see tools/ai_data_report.js's own doc) takes priority over avgUsage when both exist.
        if cell.get('avgOrphanageVp') is not None:
            ws2.cell(row=row, column=USAGE_COLS[round_num], value=round(cell['avgOrphanageVp'], 2))
        elif cell.get('avgUsage') is not None:
            ws2.cell(row=row, column=USAGE_COLS[round_num], value=round(cell['avgUsage'], 2))
        if cell.get('avgRank') is not None:
            ws2.cell(row=row, column=RANK_AVG_COLS[round_num], value=round(cell['avgRank'], 2))
    if entry.get('avgRank') is not None:
        ws2.cell(row=row, column=RANK_AVG_COL, value=round(entry['avgRank'], 2))
    abcm_written += 1

print(f'ABCM: wrote {abcm_written} card rows, skipped {len(abcm_skipped)}: {abcm_skipped}')

# ---------------------------------------------------------------------------
# HighScores sheet (2026-08-04, per user feedback: "20点以上の点数があった時 その得点を取ったAIが何を
# したのか確認できるように...ログは一つのエクセルファイルにまとめる") -- one row per player whose OWN
# score reached report['highScoreThreshold'] (2026-09-02, per user request -- originally recorded all 4
# players of any qualifying game; now limited to just the player(s) who actually crossed it). Deliberately
# limited to score-relevant fields only (CON/JOB/initial RESOURCE/builds by round, per "スコアに直結する
# 行動だけに絞ります") -- not a full move-by-move log. CON/JOB/Resources/Builds are all the Japanese card
# NAME rather than a face ID (2026-09-02, per user request -- they were raw face IDs like "CON001A"/
# "B003A" before). Seed/Player columns dropped entirely (2026-09-03, per user request: "AIDATA の
# ハイスコアシート AとB列いらない").
# ---------------------------------------------------------------------------
if 'HighScores' in wb.sheetnames:
    del wb['HighScores']
# 2026-12-03 (per user「今後ハイスコアはださなくていい」): しきい値が無い(null)レポート(進化AIのAIDATA、tools/ga_ai_data.js)
# では、HighScoresの表を作らない(上で消したまま)。
if report.get('highScoreThreshold') is None:
    wb.save(XLSX_PATH)
    print('HighScores: skipped (no threshold)')
    sys.exit(0)
ws3 = wb.create_sheet('HighScores')
ws3.append(['Score', 'CON', 'JOB', 'Resources', 'R1 Builds', 'R2 Builds', 'R3 Builds', 'R4 Builds'])
# E (R1 Builds) widened to 4x Excel's own default column width (8.43); F:H (R2-R4 Builds) widened
# further, to 1.5x that same 4x width (2026-09-03, per user request: "HIJ列を今の１．５倍の幅にして" --
# their own letters from before the Seed/Player columns above were dropped, i.e. R2-R4 Builds
# specifically, not R1) -- this sheet is deleted and recreated from scratch every run, so a manual Excel
# resize wouldn't survive the next report.
ws3.column_dimensions['E'].width = 8.43 * 4
for col_letter in ('F', 'G', 'H'):
    ws3.column_dimensions[col_letter].width = 8.43 * 4 * 1.5
for row in report.get('highScoreRows', []):
    ws3.append([
        row['score'],
        row['con'],
        row['job'],
        ','.join(row['resources']),
        ','.join(row['builds1']),
        ','.join(row['builds2']),
        ','.join(row['builds3']),
        ','.join(row['builds4']),
    ])
print(f"HighScores: wrote {len(report.get('highScoreRows', []))} player-rows (threshold={report.get('highScoreThreshold')})")

wb.save(XLSX_PATH)
print(f'Saved {XLSX_PATH} (based on {report["gamesRun"]} games)')
