# _update_plan.py — 更新 DSH_CACHE_plan.xlsx 阶段表状态列（仅 C2/C3/C4，按单元格定位）
# 判定依据（2026-12-10 代码审查）：
#   阶段0 C2: token-meter-adapter 实现完整（measure/estimateMessage/recordUsage，usage/estimated 分列）→ 完成
#   阶段1 C3: spill 存储 + retrieve_spill + post-execute 外置骨架完成；未安装、未真实 DSH 运行
#   阶段2 C4: history-pruner + agent-pre-step 完成，node --test 5/5 通过；未真实 DSH 运行
import re
import shutil
import zipfile

PATH = 'DSH_CACHE_plan.xlsx'
BACKUP = 'DSH_CACHE_plan.bak.xlsx'


def to_xml_entities(text):
    """非 ASCII 字符转数字字符引用，与原文件风格一致"""
    return ''.join(f'&#{ord(c)};' if ord(c) > 127 else c for c in text)


# 单元格引用 → 新状态文本
CELL_UPDATES = {
    'C2': '完成（token-meter-adapter）；基线未跑',
    'C3': '骨架完成；未安装、未在真实 DSH 运行',
    'C4': '完成（裁剪引擎+hook，本地单测 5/5 通过）；未在真实 DSH 运行',
}

shutil.copyfile(PATH, BACKUP)

zin = zipfile.ZipFile(PATH, 'r')
items = [(info, zin.read(info.filename)) for info in zin.infolist()]
zin.close()

sheet1 = next(data.decode('utf-8') for info, data in items
              if info.filename == 'xl/worksheets/sheet1.xml')

cell_re = re.compile(r'(<c r="([A-Z]+\d+)"[^>]*t="inlineStr"><is><t>)(.*?)(</t></is></c>)', re.S)
hit = 0
def repl(m):
    global hit
    ref = m.group(2)
    if ref in CELL_UPDATES:
        hit += 1
        return m.group(1) + to_xml_entities(CELL_UPDATES[ref]) + m.group(4)
    return m.group(0)

sheet1_new = cell_re.sub(repl, sheet1)

if hit != len(CELL_UPDATES):
    raise SystemExit(f'only updated {hit}/{len(CELL_UPDATES)} cells — aborting, backup kept')

with zipfile.ZipFile(PATH, 'w', zipfile.ZIP_DEFLATED) as zout:
    for info, data in items:
        if info.filename == 'xl/worksheets/sheet1.xml':
            data = sheet1_new.encode('utf-8')
        zout.writestr(info, data)

print(f'updated {hit} cells: {sorted(CELL_UPDATES)}; backup at {BACKUP}')
