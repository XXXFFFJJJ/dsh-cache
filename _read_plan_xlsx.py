import openpyxl

path = r"D:\DSH_CACHE\dsh-cache\DSH_CACHE_plan.xlsx"
wb = openpyxl.load_workbook(path, data_only=False)
print("Sheets:", wb.sheetnames)
for name in wb.sheetnames:
    ws = wb[name]
    print(f"\n===== Sheet: {name} (dims={ws.dimensions}, max_row={ws.max_row}, max_col={ws.max_column}) =====")
    for row in ws.iter_rows():
        values = []
        for cell in row:
            v = cell.value
            if v is None:
                values.append("")
            else:
                values.append(str(v))
        if any(v for v in values):
            print(" | ".join(values))
