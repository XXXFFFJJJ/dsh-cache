import openpyxl

path = r"D:\DSH_CACHE\dsh-cache\DSH_CACHE_plan.xlsx"
wb = openpyxl.load_workbook(path, data_only=True)
print("ALL SHEETS:", wb.sheetnames)

for name in ["探测发现", "阶段1路线"]:
    ws = wb[name]
    print("=" * 80)
    print(f"SHEET: {name}  dims={ws.dimensions}  max_row={ws.max_row}  max_col={ws.max_column}")
    print("merged:", ws.merged_cells.ranges)
    for row in ws.iter_rows():
        vals = []
        for c in row:
            v = c.value
            if v is None:
                vals.append("")
            else:
                vals.append(str(v).replace("\n", "\\n"))
        if any(v != "" for v in vals):
            print(f"R{row[0].row}: " + " | ".join(vals))
