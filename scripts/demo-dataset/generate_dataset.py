#!/usr/bin/env python3
"""
Aupulens demo dataset: Kaveri Precision Industries Pvt Ltd, 24 months (1 Dec 2024 to 30 Nov 2026).

Deterministic (fixed random seed). Writes JSON files to ./dataset next to this script and
asserts the books balance, stock never goes negative, and sub-ledgers tie to control accounts.

Money is held in paise (int) while generating; JSON amounts are rupees with 2 decimals.
Dates are ISO strings; a loader shifts them by (yesterday - ANCHOR) so the data never looks stale.

Usage: python3 generate_dataset.py
"""
import json, os, random, calendar
from datetime import date, timedelta
from collections import defaultdict

random.seed(20241201)
START, ANCHOR = date(2024, 12, 1), date(2026, 11, 30)
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dataset")
HOME_STATE = "33"  # Tamil Nadu

def P(rupees): return int(round(rupees * 100))
def R(paise): return round(paise / 100, 2)
def iso(d): return d.isoformat()
def months():
    y, m = START.year, START.month
    while date(y, m, 1) <= ANCHOR:
        yield y, m
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
def month_end(y, m): return date(y, m, calendar.monthrange(y, m)[1])
def add_days(d, n): return d + timedelta(days=n)
def fy(d): return f"FY{d.year if d.month >= 4 else d.year - 1}-{str((d.year + 1 if d.month >= 4 else d.year) % 100).zfill(2)}"

HOLIDAYS = {date(2025, 1, 14), date(2025, 1, 15), date(2025, 1, 26), date(2025, 4, 14), date(2025, 5, 1),
            date(2025, 8, 15), date(2025, 10, 1), date(2025, 10, 2), date(2025, 10, 20), date(2025, 12, 25),
            date(2026, 1, 14), date(2026, 1, 15), date(2026, 1, 26), date(2026, 4, 14), date(2026, 5, 1),
            date(2026, 8, 15), date(2026, 10, 2), date(2026, 10, 19), date(2026, 11, 8), date(2024, 12, 25)}
def workday(d): return d.weekday() != 6 and d not in HOLIDAYS
def next_workday(d):
    while not workday(d): d = add_days(d, 1)
    return d
def workdays(y, m): return [d for d in (date(y, m, i) for i in range(1, calendar.monthrange(y, m)[1] + 1)) if workday(d)]

# ---------------------------------------------------------------- chart of accounts (6-digit)
# (code, name, class, nature, statement group)
ACCOUNTS = [
    ("110100", "Cash in Hand", "asset", "real", "Cash and cash equivalents"),
    ("110200", "Petty Cash", "asset", "real", "Cash and cash equivalents"),
    ("111100", "HDFC Bank Current A/c", "asset", "real", "Cash and cash equivalents"),
    ("112100", "Trade Receivables", "asset", "personal", "Trade receivables"),
    ("113100", "Raw Material Inventory", "asset", "real", "Inventories"),
    ("113300", "Finished Goods Inventory", "asset", "real", "Inventories"),
    ("113400", "Consumables and Stores", "asset", "real", "Inventories"),
    ("114100", "Input CGST", "asset", "personal", "Other current assets"),
    ("114200", "Input SGST", "asset", "personal", "Other current assets"),
    ("114300", "Input IGST", "asset", "personal", "Other current assets"),
    ("114500", "TDS Receivable", "asset", "personal", "Other current assets"),
    ("116100", "Security Deposits", "asset", "personal", "Other non-current assets"),
    ("120100", "Plant and Machinery", "asset", "real", "Property, plant and equipment"),
    ("120300", "Furniture and Fixtures", "asset", "real", "Property, plant and equipment"),
    ("120400", "Computers", "asset", "real", "Property, plant and equipment"),
    ("120500", "Vehicles", "asset", "real", "Property, plant and equipment"),
    ("129100", "Accumulated Depreciation", "asset", "real", "Property, plant and equipment"),
    ("210100", "Trade Payables", "liability", "personal", "Trade payables"),
    ("211100", "Output CGST", "liability", "personal", "Other current liabilities"),
    ("211200", "Output SGST", "liability", "personal", "Other current liabilities"),
    ("211300", "Output IGST", "liability", "personal", "Other current liabilities"),
    ("212100", "TDS Payable", "liability", "personal", "Other current liabilities"),
    ("213100", "Salaries Payable", "liability", "personal", "Other current liabilities"),
    ("213200", "PF Payable", "liability", "personal", "Other current liabilities"),
    ("213300", "ESI Payable", "liability", "personal", "Other current liabilities"),
    ("213400", "Professional Tax Payable", "liability", "personal", "Other current liabilities"),
    ("213500", "Employee Reimbursements Payable", "liability", "personal", "Other current liabilities"),
    ("220100", "HDFC Term Loan (Machinery)", "liability", "personal", "Long-term borrowings"),
    ("310100", "Equity Share Capital", "equity", "personal", "Share capital"),
    ("320100", "Retained Earnings", "equity", "personal", "Other equity"),
    ("410100", "Sales - Domestic", "income", "nominal", "Revenue from operations"),
    ("410200", "Sales - Export", "income", "nominal", "Revenue from operations"),
    ("410300", "Job Work Income", "income", "nominal", "Revenue from operations"),
    ("410900", "Sales Returns", "income", "nominal", "Revenue from operations"),
    ("420100", "Interest Income", "income", "nominal", "Other income"),
    ("420200", "Scrap Sales", "income", "nominal", "Other income"),
    ("510100", "Cost of Goods Sold", "expense", "nominal", "Cost of materials consumed"),
    ("510200", "Consumables Used", "expense", "nominal", "Cost of materials consumed"),
    ("520100", "Salaries and Wages", "expense", "nominal", "Employee benefits expense"),
    ("520200", "Employer PF Contribution", "expense", "nominal", "Employee benefits expense"),
    ("520300", "Employer ESI Contribution", "expense", "nominal", "Employee benefits expense"),
    ("530100", "Power and Fuel", "expense", "nominal", "Other expenses"),
    ("530200", "Factory Rent", "expense", "nominal", "Other expenses"),
    ("530300", "Repairs and Maintenance", "expense", "nominal", "Other expenses"),
    ("530400", "Freight Outward", "expense", "nominal", "Other expenses"),
    ("530500", "Freight Inward", "expense", "nominal", "Other expenses"),
    ("530600", "Professional Fees", "expense", "nominal", "Other expenses"),
    ("530700", "Telephone and Internet", "expense", "nominal", "Other expenses"),
    ("530800", "Travel and Conveyance", "expense", "nominal", "Other expenses"),
    ("530900", "Office Expenses", "expense", "nominal", "Other expenses"),
    ("531000", "Bank Charges", "expense", "nominal", "Other expenses"),
    ("540100", "Interest on Term Loan", "expense", "nominal", "Finance costs"),
    ("550100", "Depreciation", "expense", "nominal", "Depreciation and amortisation"),
]
ACC = {a[0]: a for a in ACCOUNTS}

journals, balances = [], defaultdict(int)
def post(d, kind, ref, lines, memo=""):
    """lines: (account, debit_paise, credit_paise, party or None)"""
    lines = [l for l in lines if l[1] or l[2]]
    dr, cr = sum(l[1] for l in lines), sum(l[2] for l in lines)
    assert dr == cr and dr > 0, (kind, ref, dr, cr)
    for a, x, y, _ in lines:
        assert a in ACC, a
        balances[a] += x - y
    journals.append({"id": f"JV-{len(journals) + 1:05d}", "date": iso(d), "type": kind, "ref": ref, "memo": memo,
                     "lines": [{"account": a, "debit": R(x), "credit": R(y), **({"party": p} if p else {})} for a, x, y, p in lines]})

def gst_split(taxable, rate, state):
    tax = taxable * rate // 100
    if state == "EXPORT": return 0, 0, 0
    if state == HOME_STATE: return tax // 2, tax - tax // 2, 0
    return 0, 0, tax

# ---------------------------------------------------------------- company
company = {
    "name": "Kaveri Precision Industries Pvt Ltd", "shortName": "Kaveri Precision",
    "gstin": "33AAKCK7342M1Z5", "pan": "AAKCK7342M", "cin": "U29299TZ2016PTC012345 (fictional)",
    "address": "Plot 14, SIDCO Industrial Estate, Kurichi, Coimbatore 641021, Tamil Nadu",
    "industry": "Precision machined components for auto, pump and valve makers",
    "fiscalYearStart": "04-01", "currency": "INR", "baseState": "Tamil Nadu", "stateCode": HOME_STATE,
    "period": {"from": iso(START), "to": iso(ANCHOR)}, "anchorDate": iso(ANCHOR),
    "note": "All names, GSTINs, PANs, phone numbers and emails are fictional. Shift every date by (yesterday - anchorDate) when loading.",
}

# ---------------------------------------------------------------- parties
CUST = [  # name, state code, city, segment, terms, avg delay days, size weight, since month index
    ("Sundaram Auto Components Ltd", "33", "Chennai", "Auto OEM tier-1", 45, 8, 9, 0),
    ("Nilgiri Pumps Pvt Ltd", "33", "Coimbatore", "Pumps", 30, 4, 7, 0),
    ("Deccan Valves and Controls", "36", "Hyderabad", "Valves", 45, 15, 6, 0),
    ("Pune Motion Systems Pvt Ltd", "27", "Pune", "Auto OEM tier-1", 60, 10, 8, 0),
    ("Shakti Hydraulics", "33", "Hosur", "Hydraulics", 30, 2, 5, 0),
    ("Mysore Engineering Works", "29", "Mysuru", "General engineering", 30, 20, 3, 0),
    ("Ganga Agro Machinery", "09", "Kanpur", "Agri equipment", 45, 25, 3, 0),
    ("Konkan Marine Fittings", "27", "Ratnagiri", "Marine", 30, 6, 3, 0),
    ("Bengal Rail Components", "19", "Kolkata", "Railways", 60, 30, 4, 0),
    ("Vijay Textile Machinery", "33", "Tiruppur", "Textile machinery", 30, 5, 4, 0),
    ("Rotomatic Compressors Pvt Ltd", "24", "Ahmedabad", "Compressors", 45, 9, 5, 0),
    ("Aravalli Tractor Parts", "08", "Jaipur", "Agri equipment", 45, 12, 3, 0),
    ("Coastal Fasteners", "32", "Kochi", "Fasteners", 30, 3, 2, 0),
    ("Meenakshi Motors", "33", "Madurai", "Two-wheeler aftermarket", 30, 7, 3, 0),
    ("Indus Fluid Power", "06", "Gurugram", "Hydraulics", 45, 14, 4, 0),
    ("Kalinga Mining Equipment", "21", "Bhubaneswar", "Mining", 60, 35, 3, 0),
    ("Trident Gears Pvt Ltd", "29", "Bengaluru", "Gearboxes", 45, 6, 5, 0),
    ("Sahyadri EV Drives", "27", "Nashik", "EV drivetrain", 45, 5, 2, 0),
    ("Precisa GmbH (Germany)", "EXPORT", "Stuttgart", "Export", 60, 4, 4, 0),
    ("Lanka Pump Systems (Sri Lanka)", "EXPORT", "Colombo", "Export", 60, 18, 2, 0),
    ("Vellore Valve Co", "33", "Vellore", "Valves", 30, 3, 3, 0),
    ("Narmada Castings and Machining", "23", "Indore", "General engineering", 45, 11, 2, 0),
    ("Southern Railway Workshop Vendor Cell", "33", "Chennai", "Railways", 60, 28, 2, 0),
    ("Hosur Electric Motors", "33", "Hosur", "Motors", 30, 4, 4, 0),
    ("Kaizen Robotics Pvt Ltd", "29", "Bengaluru", "Automation", 30, 2, 2, 0),
    ("Bharat Earthmovers Supplier Hub", "29", "Kolar", "Mining", 60, 21, 3, 0),
    ("Ambattur Precision Tools", "33", "Chennai", "Tooling", 30, 6, 2, 0),
    ("Goa Shipyard Ancillaries", "30", "Vasco", "Marine", 45, 16, 2, 0),
    # acquired during the period through won CRM opportunities
    ("Zenith EV Motors Pvt Ltd", "29", "Bengaluru", "EV drivetrain", 45, 6, 6, 3),
    ("Orion Medical Devices", "33", "Chennai", "Medical devices", 30, 3, 3, 5),
    ("Velan Solar Trackers", "33", "Tirunelveli", "Solar", 30, 9, 3, 7),
    ("Atlas Packaging Machines", "24", "Vadodara", "Packaging machinery", 45, 10, 2, 9),
    ("Nordic Flow AB (Sweden)", "EXPORT", "Gothenburg", "Export", 60, 3, 4, 11),
    ("Sriram Defence Systems", "36", "Hyderabad", "Defence", 60, 20, 4, 12),
    ("Chola Wind Components", "33", "Coimbatore", "Wind energy", 45, 7, 4, 14),
    ("Volt Two-Wheelers Pvt Ltd", "33", "Hosur", "EV drivetrain", 30, 5, 5, 16),
    ("Apex Lift Systems", "27", "Mumbai", "Elevators", 45, 12, 2, 18),
    ("Thar Pumps", "08", "Jodhpur", "Pumps", 45, 15, 2, 19),
    ("Hindustan Aero Tooling Partners", "29", "Bengaluru", "Aerospace", 60, 8, 3, 21),
    ("Kaveri Agritech Implements", "33", "Erode", "Agri equipment", 30, 9, 2, 22),
]
def slug(s): return "".join(c for c in s.lower() if c.isalnum())[:18]
def fake_gstin(state, i, letter="A"):
    return None if state == "EXPORT" else f"{state}AA{letter}C{chr(65 + i % 26)}{1000 + i * 37 % 9000}{chr(65 + (i * 7) % 26)}1Z{(i * 3) % 10}"
customers = []
for i, (n, st, city, seg, terms, delay, w, since) in enumerate(CUST):
    customers.append({"id": f"CUS-{i + 1:03d}", "name": n, "type": "business", "segment": seg, "city": city,
                      "stateCode": st, "country": "India" if st != "EXPORT" else n.split("(")[-1].rstrip(")"),
                      "gstin": fake_gstin(st, i), "paymentTermsDays": terms, "creditLimit": R(P(w * 600000)),
                      "email": f"accounts@{slug(n)}.example", "phone": f"+91 98{40000000 + i * 7919 % 9999999:08d}",
                      "customerSince": iso(add_days(START, since * 30 + 5)) if since else "2019-06-01",
                      "_delay": delay, "_w": w, "_since": since})
VEND = [  # name, state, city, category, terms, kind
    ("Salem Steel Traders", "33", "Salem", "Raw materials", 30, "rm"),
    ("JSW Steel Distributor - Sri Balaji Metals", "33", "Coimbatore", "Raw materials", 45, "rm"),
    ("Hindalco Channel Partner - Annapoorna Alloys", "33", "Chennai", "Raw materials", 30, "rm"),
    ("Jamnagar Brass Rods Co", "24", "Jamnagar", "Raw materials", 30, "rm"),
    ("Sri Lakshmi Castings", "33", "Coimbatore", "Raw materials", 30, "rm"),
    ("Taegu Tooling India (inserts)", "29", "Bengaluru", "Consumables", 30, "cons"),
    ("Servo Lubricants Dealer - Kongu Oils", "33", "Coimbatore", "Consumables", 15, "cons"),
    ("Pack-Well Corrugators", "33", "Coimbatore", "Packaging", 30, "cons"),
    ("SafeHands Industrial Supplies", "33", "Coimbatore", "Consumables", 30, "cons"),
    ("KPR Logistics", "33", "Coimbatore", "Logistics", 15, "freight"),
    ("Southern Roadways Transport", "33", "Madurai", "Logistics", 15, "freight"),
    ("State Power Distribution Co (fictional)", "33", "Coimbatore", "Utilities", 10, "power"),
    ("Rangaswamy Estates (factory landlord)", "33", "Coimbatore", "Rent", 5, "rent"),
    ("CNC Care Services", "33", "Coimbatore", "Repairs", 30, "repair"),
    ("Iyer and Associates, Chartered Accountants", "33", "Coimbatore", "Professional", 15, "prof"),
    ("Kovai Legal Chambers", "33", "Coimbatore", "Professional", 15, "prof"),
    ("Airtel Business (fictional account)", "33", "Chennai", "Telecom", 15, "tel"),
    ("Office Mart Coimbatore", "33", "Coimbatore", "Office supplies", 15, "office"),
    ("Precihole Machine Tools", "27", "Pune", "Capital goods", 30, "capex"),
    ("Mazak Sales Partner - Vertex Machines", "29", "Bengaluru", "Capital goods", 30, "capex"),
    ("Kumaran Calibration Labs", "33", "Coimbatore", "Repairs", 30, "repair"),
    ("Annai Canteen Services", "33", "Coimbatore", "Office supplies", 15, "office"),
]
vendors = [{"id": f"VEN-{i + 1:03d}", "name": n, "stateCode": st, "city": c, "category": cat, "paymentTermsDays": t,
            "gstin": fake_gstin(st, i + 50, "B"), "email": f"accounts@{slug(n)}.example", "_kind": k}
           for i, (n, st, c, cat, t, k) in enumerate(VEND)]
VK = defaultdict(list)
for v in vendors: VK[v["_kind"]].append(v)

# ---------------------------------------------------------------- items, BOMs, warehouses
RM = [("RM-EN8-32", "EN8 steel bright bar 32 mm", "kg", 78, "72142090"), ("RM-EN8-50", "EN8 steel bright bar 50 mm", "kg", 76, "72142090"),
      ("RM-EN19-40", "EN19 alloy steel bar 40 mm", "kg", 112, "72285090"), ("RM-SS304-25", "SS304 round bar 25 mm", "kg", 245, "72221111"),
      ("RM-AL6061-40", "Aluminium 6061 rod 40 mm", "kg", 310, "76042990"), ("RM-BR-CZ121", "Brass rod CZ121 20 mm", "kg", 560, "74072110"),
      ("RM-CI-FG260", "Cast iron casting FG260 (pump body)", "nos", 640, "73251000"), ("RM-SG500-HSG", "SG iron casting (valve housing)", "nos", 980, "73251000"),
      ("RM-MS-PLATE10", "MS plate 10 mm", "kg", 68, "72085110"), ("RM-C45-60", "C45 steel bar 60 mm", "kg", 82, "72142090")]
CONS = [("CN-INSERT-CNMG", "Carbide insert CNMG 120408", "nos", 420, "82090090"), ("CN-COOLANT", "Soluble coolant (20 L)", "can", 3200, "34031900"),
        ("CN-BOX-M", "Corrugated box medium", "nos", 38, "48191010"), ("CN-RUSTPREV", "Rust preventive oil (5 L)", "can", 1450, "27101990"),
        ("CN-GLOVES", "Cut-resistant gloves", "pair", 95, "61161000")]
FG = [  # code, name, price, HSN, bom [(rm, qty), (cons, qty)], weight
    ("FG-SH-1042", "Pump shaft PS-1042", 685, "84139190", [("RM-EN8-32", 4.2), ("CN-INSERT-CNMG", 0.05)], 10),
    ("FG-SH-2210", "Motor shaft MS-2210", 920, "85030010", [("RM-EN19-40", 4.6), ("CN-INSERT-CNMG", 0.06)], 8),
    ("FG-FL-0800", "Flange F-80 PN16", 1150, "73079190", [("RM-MS-PLATE10", 9.5), ("CN-INSERT-CNMG", 0.04)], 6),
    ("FG-BU-0350", "Bronze-replacement bush B-35", 310, "84833000", [("RM-BR-CZ121", 0.38), ("CN-INSERT-CNMG", 0.02)], 9),
    ("FG-GB-1120", "Gear blank GB-112", 1480, "84839000", [("RM-C45-60", 13.5), ("CN-INSERT-CNMG", 0.08)], 7),
    ("FG-VB-0500", "Valve body VB-50 (machined)", 2650, "84819090", [("RM-SG500-HSG", 1), ("CN-INSERT-CNMG", 0.12)], 6),
    ("FG-PB-0750", "Pump body PB-75 (machined)", 1890, "84139190", [("RM-CI-FG260", 1), ("CN-INSERT-CNMG", 0.1)], 7),
    ("FG-SS-0250", "SS spindle SP-25", 1320, "84879000", [("RM-SS304-25", 3.1), ("CN-INSERT-CNMG", 0.07)], 5),
    ("FG-AL-0400", "Aluminium housing AH-40", 1760, "84879000", [("RM-AL6061-40", 3.4), ("CN-INSERT-CNMG", 0.05)], 5),
    ("FG-EV-3100", "EV motor rotor shaft RS-310", 2240, "85030010", [("RM-EN19-40", 6.8), ("CN-INSERT-CNMG", 0.1)], 4),
    ("FG-PN-0120", "Hydraulic piston HP-12", 840, "84129090", [("RM-EN8-50", 5.1), ("CN-INSERT-CNMG", 0.05)], 6),
    ("FG-CP-0060", "Coupling half CH-60", 590, "84836090", [("RM-C45-60", 4.2), ("CN-INSERT-CNMG", 0.03)], 7),
]
items = []
for c, n, u, cost, h in RM: items.append({"code": c, "name": n, "type": "raw_material", "uom": u, "hsn": h, "gstRate": 18, "standardCost": cost, "reorderLevel": 0})
for c, n, u, cost, h in CONS: items.append({"code": c, "name": n, "type": "consumable", "uom": u, "hsn": h, "gstRate": 18, "standardCost": cost})
for c, n, price, h, bom, w in FG: items.append({"code": c, "name": n, "type": "finished_good", "uom": "nos", "hsn": h, "gstRate": 18, "salePrice": price})
ITEM = {i["code"]: i for i in items}
boms = [{"id": f"BOM-{k + 1:03d}", "product": c, "outputQty": 1, "components": [{"item": a, "qty": q} for a, q in bom],
         "operations": ["CNC turning", "Drilling", "Inspection"], "cycleMinutes": random.randint(6, 24)} for k, (c, n, price, h, bom, w) in enumerate(FG)]
BOM = {c: bom for c, n, price, h, bom, w in FG}
warehouses = [{"code": "WH-MAIN", "name": "Main Plant Stores, Kurichi"}, {"code": "WH-FG", "name": "Finished Goods Dispatch Bay"}]

# perpetual inventory, moving average (value in paise)
stock_q, stock_v = defaultdict(float), defaultdict(int)
stock_moves = []
def stock_in(d, code, qty, value, ref, wh):
    stock_q[code] += qty; stock_v[code] += value
    stock_moves.append({"date": iso(d), "item": code, "qty": round(qty, 3), "value": R(value), "warehouse": wh, "ref": ref, "direction": "in"})
def stock_out(d, code, qty, ref, wh):
    assert stock_q[code] + 1e-6 >= qty, ("negative stock", code, stock_q[code], qty, ref)
    value = int(round(stock_v[code] * qty / stock_q[code])) if stock_q[code] else 0
    stock_q[code] -= qty; stock_v[code] -= value
    if stock_q[code] < 1e-6: stock_q[code], stock_v[code] = 0.0, 0
    stock_moves.append({"date": iso(d), "item": code, "qty": round(-qty, 3), "value": R(-value), "warehouse": wh, "ref": ref, "direction": "out"})
    return value

# ---------------------------------------------------------------- employees
DEPTS = [("Production", 18), ("Quality", 4), ("Stores and Purchase", 3), ("Maintenance", 3), ("Sales", 3),
         ("Accounts", 2), ("HR and Admin", 2), ("Management", 3)]
FIRST = ["Arun", "Divya", "Karthik", "Meena", "Suresh", "Priya", "Vignesh", "Lakshmi", "Ramesh", "Kavitha", "Senthil", "Anitha",
         "Manoj", "Deepa", "Prakash", "Revathi", "Gokul", "Sangeetha", "Balaji", "Nandhini", "Murugan", "Swathi", "Dinesh", "Keerthana",
         "Harish", "Gayathri", "Rajesh", "Pooja", "Saravanan", "Bhuvana", "Mohan", "Janani", "Vel", "Sowmya", "Ashok", "Indhu",
         "Naveen", "Ramya", "Sathish", "Yamini", "Kannan", "Abinaya", "Elango", "Haritha", "Thiru", "Malathi"]
LAST = ["Subramanian", "Krishnan", "Raman", "Natarajan", "Shanmugam", "Palanisamy", "Rajendran", "Venkatesh", "Murthy", "Sundaram", "Iyer", "Pillai"]
ROLE_PAY = {"Production": (16000, 28000, "CNC Operator"), "Quality": (22000, 38000, "Quality Inspector"),
            "Stores and Purchase": (20000, 42000, "Stores Executive"), "Maintenance": (21000, 36000, "Maintenance Technician"),
            "Sales": (35000, 85000, "Sales Engineer"), "Accounts": (32000, 70000, "Accounts Executive"),
            "HR and Admin": (25000, 55000, "HR Executive"), "Management": (120000, 260000, "Manager")}
TITLES = {"Management": ["Managing Director", "Plant Head", "Finance Controller"]}
employees, eid = [], 0
for dept, n in DEPTS:
    lo, hi, title = ROLE_PAY[dept]
    for k in range(n):
        eid += 1
        gross = random.randrange(lo, hi, 500)
        employees.append({"id": f"EMP-{eid:03d}", "name": f"{FIRST[(eid * 5) % len(FIRST)]} {LAST[(eid * 7) % len(LAST)]}",
                          "department": dept, "designation": TITLES.get(dept, [title] * 9)[k] if dept == "Management" else (f"Senior {title}" if k == 0 and n > 2 else title),
                          "monthlyGross": gross, "dateOfJoining": iso(date(2016 + eid % 8, 1 + eid % 12, 1 + eid % 27)), "dateOfExit": None,
                          "pan": f"AB{chr(65 + eid % 26)}PK{1000 + eid}{chr(65 + (eid * 3) % 26)}", "uan": f"1009{eid:08d}",
                          "bank": "HDFC Bank", "email": f"{FIRST[(eid * 5) % len(FIRST)].lower()}.{eid}@kaveriprecision.example"})
# growth: 6 joiners during the period, 4 exits
for k, (dept, m_idx) in enumerate([("Production", 4), ("Production", 8), ("Quality", 10), ("Production", 13), ("Sales", 15), ("Production", 19)]):
    eid += 1; lo, hi, title = ROLE_PAY[dept]
    employees.append({"id": f"EMP-{eid:03d}", "name": f"{FIRST[(eid * 5) % len(FIRST)]} {LAST[(eid * 7) % len(LAST)]}", "department": dept,
                      "designation": title, "monthlyGross": random.randrange(lo, hi, 500), "dateOfJoining": iso(add_days(START, m_idx * 30 + 2)),
                      "dateOfExit": None, "pan": f"AB{chr(65 + eid % 26)}PK{1000 + eid}Z", "uan": f"1009{eid:08d}", "bank": "HDFC Bank",
                      "email": f"{FIRST[(eid * 5) % len(FIRST)].lower()}.{eid}@kaveriprecision.example"})
for e_id, m_idx in [("EMP-007", 6), ("EMP-015", 11), ("EMP-021", 17), ("EMP-024", 20)]:
    next(e for e in employees if e["id"] == e_id)["dateOfExit"] = iso(add_days(START, m_idx * 30 + 20))
def active(e, d):
    return date.fromisoformat(e["dateOfJoining"]) <= d and (not e["dateOfExit"] or date.fromisoformat(e["dateOfExit"]) >= d)

# ---------------------------------------------------------------- opening balances (1 Dec 2024)
open_ar = {c["id"]: P(c["_w"] * random.randint(90000, 160000)) for c in customers if c["_since"] == 0}
open_ap = {v["id"]: P(random.randint(80000, 450000)) for v in vendors if v["_kind"] in ("rm", "cons")}
for code, qty in [("RM-EN8-32", 5200), ("RM-EN8-50", 4200), ("RM-EN19-40", 6500), ("RM-SS304-25", 1400), ("RM-AL6061-40", 1200),
                  ("RM-BR-CZ121", 520), ("RM-CI-FG260", 900), ("RM-SG500-HSG", 650), ("RM-MS-PLATE10", 5200), ("RM-C45-60", 8200),
                  ("CN-INSERT-CNMG", 900), ("CN-COOLANT", 12), ("CN-BOX-M", 2500), ("CN-RUSTPREV", 10), ("CN-GLOVES", 120)]:
    stock_in(START, code, qty, P(ITEM[code]["standardCost"]) * qty, "OPENING", "WH-MAIN")
for c, n, price, h, bom, w in FG:
    q = w * 80; stock_in(START, c, q, int(P(price) * 0.58) * q, "OPENING", "WH-FG")
inv_rm = sum(stock_v[c] for c, *_ in RM); inv_cons = sum(stock_v[c] for c, *_ in CONS); inv_fg = sum(stock_v[c] for c, *_ in FG)
FA = {"120100": P(18400000), "120300": P(820000), "120400": P(610000), "120500": P(1250000)}
acc_dep_open, loan_open, bank_open, capital = P(4150000), P(6000000), P(4200000), P(10000000)
ar_open, ap_open = sum(open_ar.values()), sum(open_ap.values())
assets = bank_open + P(25000) + P(15000) + ar_open + inv_rm + inv_cons + inv_fg + sum(FA.values()) + P(300000) - acc_dep_open
liab = ap_open + loan_open + capital
reserves = assets - liab
post(START, "opening", "OB-2024-12-01", [
    ("111100", bank_open, 0, None), ("110100", P(25000), 0, None), ("110200", P(15000), 0, None),
    *[("112100", v, 0, k) for k, v in open_ar.items()], ("113100", inv_rm, 0, None), ("113400", inv_cons, 0, None),
    ("113300", inv_fg, 0, None), *[(a, v, 0, None) for a, v in FA.items()], ("116100", P(300000), 0, None),
    ("129100", 0, acc_dep_open, None), *[("210100", 0, v, k) for k, v in open_ap.items()],
    ("220100", 0, loan_open, None), ("310100", 0, capital, None), ("320100", 0, reserves, None)], "Opening balances migrated from previous system")

fixed_assets = [
    {"id": "FA-001", "name": "CNC turning centre LT-2 (x4)", "account": "120100", "cost": 9600000, "acquired": "2019-04-10", "method": "SLM", "ratePct": 10},
    {"id": "FA-002", "name": "VMC 850 machining centre (x2)", "account": "120100", "cost": 6200000, "acquired": "2021-08-02", "method": "SLM", "ratePct": 10},
    {"id": "FA-003", "name": "CMM and inspection equipment", "account": "120100", "cost": 2600000, "acquired": "2022-02-14", "method": "SLM", "ratePct": 10},
    {"id": "FA-004", "name": "Office and shop-floor furniture", "account": "120300", "cost": 820000, "acquired": "2018-06-01", "method": "SLM", "ratePct": 10},
    {"id": "FA-005", "name": "Computers and servers", "account": "120400", "cost": 610000, "acquired": "2023-01-05", "method": "SLM", "ratePct": 33.33},
    {"id": "FA-006", "name": "Delivery vehicle (Tata Ace) and staff car", "account": "120500", "cost": 1250000, "acquired": "2022-09-20", "method": "SLM", "ratePct": 12.5},
]

# ---------------------------------------------------------------- transaction stores
quotes, sales_orders, deliveries, invoices, credit_notes, receipts = [], [], [], [], [], []
purchase_orders, grns, bills, vendor_payments, expense_claims, production_orders = [], [], [], [], [], []
payroll_runs, payslips, bank_lines, gst_returns, tds_deposits, leaves, attendance = [], [], [], [], [], [], []
open_inv = {}   # invoice no -> [customer id, outstanding paise, due date, customer]
open_bill = {}  # bill no -> [vendor id, outstanding paise, due date]
for cid, amt in open_ar.items():
    c = next(x for x in customers if x["id"] == cid); n = f"OB/{cid}"
    open_inv[n] = [cid, amt, add_days(START, random.randint(5, 40)), c]
for vid, amt in open_ap.items():
    open_bill[f"OB/{vid}"] = [vid, amt, add_days(START, random.randint(5, 30))]
seq = defaultdict(int)
def num(prefix, d):
    key = (prefix, fy(d)); seq[key] += 1
    return f"{prefix}/{fy(d)[2:]}/{seq[key]:04d}"

def bank(d, amount, narration, ref, kind):
    """amount > 0 credit to bank (money in)."""
    bank_lines.append({"date": iso(d), "narration": narration, "ref": ref, "type": kind,
                       "credit": R(amount) if amount > 0 else 0, "debit": R(-amount) if amount < 0 else 0})

def vendor_bill(d, v, lines, kind, ref=None, tds_pct=0, po=None, memo=""):
    """lines: (account, description, taxable paise, gst rate)"""
    no = num("BILL", d); taxable = sum(l[2] for l in lines)
    cg = sg = ig = 0; jl = []
    for acc, desc, amt, rate in lines:
        a, b, c_ = gst_split(amt, rate, v["stateCode"]); cg += a; sg += b; ig += c_
        jl.append((acc, amt, 0, None))
    tds = taxable * tds_pct // 100
    total = taxable + cg + sg + ig
    jl += [("114100", cg, 0, None), ("114200", sg, 0, None), ("114300", ig, 0, None), ("212100", 0, tds, None), ("210100", 0, total - tds, v["id"])]
    post(d, "purchase_bill", no, jl, memo or f"{v['name']} {ref or ''}".strip())
    due = add_days(d, v["paymentTermsDays"])
    bills.append({"number": no, "vendorBillNo": ref or f"{v['name'][:3].upper()}-{random.randint(1000, 9999)}", "vendor": v["id"], "date": iso(d),
                  "dueDate": iso(due), "purchaseOrder": po, "lines": [{"account": a, "description": s, "taxable": R(t), "gstRate": r} for a, s, t, r in lines],
                  "taxable": R(taxable), "cgst": R(cg), "sgst": R(sg), "igst": R(ig), "tdsDeducted": R(tds), "total": R(total), "payable": R(total - tds), "kind": kind})
    open_bill[no] = [v["id"], total - tds, due]
    return no

def pay_vendor(d, bill_no, amount=None):
    vid, out, due = open_bill[bill_no]; amount = amount or out
    v = next(x for x in vendors if x["id"] == vid)
    ref = num("PAY", d)
    post(d, "vendor_payment", ref, [("210100", amount, 0, vid), ("111100", 0, amount, None)], f"Payment to {v['name']} against {bill_no}")
    vendor_payments.append({"number": ref, "date": iso(d), "vendor": vid, "bill": bill_no, "amount": R(amount), "mode": "NEFT"})
    bank(d, -amount, f"NEFT DR {v['name'][:28].upper()} {bill_no}", ref, "vendor_payment")
    open_bill[bill_no][1] -= amount
    if open_bill[bill_no][1] <= 0: del open_bill[bill_no]

# ---------------------------------------------------------------- monthly simulation
MONTHS = list(months())
# yearly growth ~22%, with seasonality (March close peak, Diwali dip in Oct/Nov, summer softness in May)
SEASON = {1: 1.02, 2: 1.04, 3: 1.22, 4: 0.92, 5: 0.88, 6: 0.97, 7: 1.0, 8: 1.03, 9: 1.08, 10: 0.9, 11: 0.86, 12: 1.0}
loan_bal, loan_rate, emi = loan_open, 0.095, P(126000)
cash_paise = {"110200": P(15000)}
lead_names = ["Prime", "Unique", "Lotus", "Sterling", "Vega", "Delta", "Supreme", "Royal", "Classic", "Matrix", "Pinnacle", "Fusion",
              "Krishna", "Bhavani", "Sakthi", "Navratna", "Kongu", "Pearl", "Global", "Excel"]
lead_kinds = ["Engineering", "Pumps", "Auto Parts", "Hydraulics", "Industries", "Motors", "Valves", "Agro Tech", "Fabricators", "Drives"]
leads, opportunities, activities = [], [], []
gst_credit_cf = 0

for mi, (y, m) in enumerate(MONTHS):
    wds = workdays(y, m); me = month_end(y, m)
    growth = 1 + 0.22 * mi / 12
    active_c = [c for c in customers if c["_since"] <= mi]

    # --- sales: quote -> order -> delivery -> invoice
    target = P(4300000) * growth * SEASON[m]
    n_orders = max(10, int(target / P(310000)))
    for k in range(n_orders):
        c = random.choices(active_c, weights=[x["_w"] for x in active_c])[0]
        od = random.choice(wds[:-3] if len(wds) > 4 else wds)
        prods = random.sample(FG, random.choice([1, 1, 2, 2, 3]))
        if c["segment"] == "EV drivetrain" and not any(p[0] == "FG-EV-3100" for p in prods): prods[0] = FG[9]
        lines = []
        for code, name, price, h, bom, w in prods:
            qty = int(random.choice([100, 150, 200, 250, 300, 400, 500, 600, 800]) * (1.4 if c["_w"] >= 7 else 1) * 0.42)
            unit = P(price * (1 + 0.04 * (mi // 12)) * random.uniform(0.95, 1.03))
            lines.append({"item": code, "qty": qty, "rate": unit})
        qd = add_days(od, -random.randint(4, 15))
        qno = num("QT", qd)
        quotes.append({"number": qno, "customer": c["id"], "date": iso(qd), "validUntil": iso(add_days(qd, 30)), "status": "won",
                       "lines": [{"item": l["item"], "qty": l["qty"], "rate": R(l["rate"])} for l in lines]})
        sono = num("SO", od)
        so = {"number": sono, "quote": qno, "customer": c["id"], "date": iso(od), "customerPO": f"PO-{c['name'][:3].upper()}-{random.randint(10000, 99999)}",
              "lines": [{"item": l["item"], "qty": l["qty"], "rate": R(l["rate"])} for l in lines], "status": "invoiced"}
        sales_orders.append(so)
        dd = next_workday(add_days(od, random.randint(3, 12)))
        if dd > ANCHOR: so["status"] = "confirmed"; continue
        # make sure FG is available: produce shortfall just before dispatch
        for l in lines:
            short = l["qty"] - stock_q[l["item"]]
            if short > 0:
                qty = int(short + 200)
                pd = add_days(dd, -2); pno = num("MO", pd)
                for comp, per in BOM[l["item"]]:
                    need = per * qty
                    if stock_q[comp] < need:  # emergency purchase, normally avoided by the monthly MRP buy below
                        v = random.choice(VK["rm"] if comp.startswith("RM") else VK["cons"])
                        gq = round(need - stock_q[comp] + need * 0.5, 1); val = int(P(ITEM[comp]["standardCost"]) * gq)
                        stock_in(add_days(pd, -1), comp, gq, val, f"GRN-URGENT-{pno}", "WH-MAIN")
                        vendor_bill(add_days(pd, -1), v, [("113100" if comp.startswith("RM") else "113400", f"{ITEM[comp]['name']} x {gq} (urgent, GRN-URGENT-{pno})", val, 18)], "goods")
                comp_val = 0
                for comp, per in BOM[l["item"]]:
                    comp_val += stock_out(pd, comp, per * qty, pno, "WH-MAIN")
                stock_in(pd, l["item"], qty, comp_val, pno, "WH-FG")
                post(pd, "production", pno, [("113300", comp_val, 0, None), ("113100", 0, comp_val, None)], f"Production {l['item']} x{qty}")
                production_orders.append({"number": pno, "product": l["item"], "qty": qty, "plannedStart": iso(add_days(pd, -1)), "completed": iso(pd),
                                          "status": "done", "materialCost": R(comp_val), "salesOrder": sono})
        dno = num("DC", dd); cogs = 0
        for l in lines: cogs += stock_out(dd, l["item"], l["qty"], dno, "WH-FG")
        deliveries.append({"number": dno, "salesOrder": sono, "customer": c["id"], "date": iso(dd), "vehicle": f"TN 37 {chr(65 + k % 26)}{chr(66 + mi % 24)} {1000 + k * 13 % 8999}",
                           "lines": [{"item": l["item"], "qty": l["qty"]} for l in lines]})
        taxable = sum(l["qty"] * l["rate"] for l in lines)
        cg, sg, ig = gst_split(taxable, 18, c["stateCode"])
        total = taxable + cg + sg + ig
        ino = num("INV", dd)
        sales_acc = "410200" if c["stateCode"] == "EXPORT" else "410100"
        post(dd, "sales_invoice", ino, [("112100", total, 0, c["id"]), (sales_acc, 0, taxable, None), ("211100", 0, cg, None),
                                        ("211200", 0, sg, None), ("211300", 0, ig, None)], f"Invoice to {c['name']}")
        post(dd, "cogs", ino, [("510100", cogs, 0, None), ("113300", 0, cogs, None)], f"Cost of goods for {ino}")
        due = add_days(dd, c["paymentTermsDays"])
        invoices.append({"number": ino, "customer": c["id"], "salesOrder": sono, "delivery": dno, "date": iso(dd), "dueDate": iso(due),
                         "placeOfSupply": c["stateCode"], "exportUnderLUT": c["stateCode"] == "EXPORT", "irn": f"IRN{abs(hash(ino)) % 10**12:012d}" if c["stateCode"] != "EXPORT" else None,
                         "lines": [{"item": l["item"], "hsn": ITEM[l["item"]]["hsn"], "qty": l["qty"], "rate": R(l["rate"]), "gstRate": 18, "taxable": R(l["qty"] * l["rate"])} for l in lines],
                         "taxable": R(taxable), "cgst": R(cg), "sgst": R(sg), "igst": R(ig), "total": R(total), "costOfGoods": R(cogs)})
        open_inv[ino] = [c["id"], total, due, c]
        # freight outward for domestic dispatch
        if random.random() < 0.55:
            v = random.choice(VK["freight"]); amt = P(random.randint(1800, 9500))
            b = vendor_bill(dd, v, [("530400", f"Freight {dno}", amt, 18)], "service", tds_pct=2)
        # lost quotes
    for k in range(int(n_orders * 0.45)):
        c = random.choice(active_c); qd = random.choice(wds)
        quotes.append({"number": num("QT", qd), "customer": c["id"], "date": iso(qd), "validUntil": iso(add_days(qd, 30)),
                       "status": random.choice(["lost", "lost", "expired", "sent" if me >= add_days(ANCHOR, -45) else "lost"]),
                       "lostReason": random.choice(["Price", "Lead time", "Customer in-sourced", "Went with existing supplier"]),
                       "lines": [{"item": random.choice(FG)[0], "qty": random.choice([200, 500, 1000]), "rate": R(P(random.choice(FG)[2]))}]})

    # --- job work income (customer free-issue material), customer deducts 2% TDS
    for k in range(random.randint(1, 3)):
        c = random.choice([x for x in active_c if x["stateCode"] != "EXPORT"]); d = random.choice(wds)
        taxable = P(random.randint(45000, 180000)); cg, sg, ig = gst_split(taxable, 18, c["stateCode"]); total = taxable + cg + sg + ig
        ino = num("INV", d)
        post(d, "sales_invoice", ino, [("112100", total, 0, c["id"]), ("410300", 0, taxable, None), ("211100", 0, cg, None), ("211200", 0, sg, None), ("211300", 0, ig, None)], f"Job work for {c['name']}")
        invoices.append({"number": ino, "customer": c["id"], "date": iso(d), "dueDate": iso(add_days(d, c["paymentTermsDays"])), "placeOfSupply": c["stateCode"],
                         "lines": [{"item": None, "description": "Job work: machining of customer-supplied castings", "hsn": "998898", "qty": 1, "rate": R(taxable), "gstRate": 18, "taxable": R(taxable)}],
                         "taxable": R(taxable), "cgst": R(cg), "sgst": R(sg), "igst": R(ig), "total": R(total), "jobWork": True, "tdsExpectedPct": 2})
        open_inv[ino] = [c["id"], total, add_days(d, c["paymentTermsDays"]), c, taxable * 2 // 100]

    # --- occasional sales return (credit note)
    if random.random() < 0.5 and invoices:
        src = random.choice([i for i in invoices[-40:] if i.get("lines") and i["lines"][0].get("item") and i["number"] in open_inv] or [None])
        if src:
            d = random.choice(wds[-10:]); line = src["lines"][0]; qty = max(5, int(line["qty"] * 0.05))
            taxable = P(line["rate"]) * qty; c = next(x for x in customers if x["id"] == src["customer"])
            cg, sg, ig = gst_split(taxable, 18, c["stateCode"]); total = taxable + cg + sg + ig
            if open_inv[src["number"]][1] > total:
                cno = num("CN", d)
                post(d, "credit_note", cno, [("410900", taxable, 0, None), ("211100", cg, 0, None), ("211200", sg, 0, None), ("211300", ig, 0, None), ("112100", 0, total, c["id"])], f"Return against {src['number']}: dimension out of tolerance")
                # returned goods are scrapped, so no stock reversal
                credit_notes.append({"number": cno, "invoice": src["number"], "customer": c["id"], "date": iso(d), "item": line["item"], "qty": qty,
                                     "reason": "Bore dimension out of tolerance (rejected at customer incoming inspection)", "taxable": R(taxable), "cgst": R(cg), "sgst": R(sg), "igst": R(ig), "total": R(total)})
                open_inv[src["number"]][1] -= total

    # --- MRP buy: keep 1.3 months of raw material and consumables cover
    usage = defaultdict(float)
    for code, name, price, h, bom, w in FG:
        for comp, per in bom: usage[comp] += per * w * 75 * growth
    for code, *_ in RM + CONS:
        if code.startswith("CN-") and code != "CN-INSERT-CNMG": usage[code] = {"CN-COOLANT": 6, "CN-BOX-M": 1400, "CN-RUSTPREV": 5, "CN-GLOVES": 60}[code]
        need = usage[code] * 1.3 - stock_q[code]
        if need <= 0: continue
        is_rm = code.startswith("RM")
        v = random.choice([x for x in vendors if x["_kind"] == ("rm" if is_rm else "cons")])
        if code == "RM-CI-FG260" or code == "RM-SG500-HSG": v = next(x for x in vendors if x["name"] == "Sri Lakshmi Castings")
        qty = round(need / (10 if ITEM[code]["uom"] == "kg" else 1)) * (10 if ITEM[code]["uom"] == "kg" else 1) or need
        rate = P(ITEM[code]["standardCost"] * (1 + 0.03 * (mi // 12)) * random.uniform(0.94, 1.08))
        pd = wds[min(3, len(wds) - 1)]; pono = num("PO", pd); gd = next_workday(add_days(pd, random.randint(3, 9)))
        if gd > me: gd = wds[-1]
        val = int(rate * qty)
        purchase_orders.append({"number": pono, "vendor": v["id"], "date": iso(pd), "expectedDate": iso(gd), "status": "billed",
                                "lines": [{"item": code, "qty": qty, "rate": R(rate)}]})
        grn = f"GRN/{fy(gd)[2:]}/{len(grns) + 1:04d}"
        grns.append({"number": grn, "purchaseOrder": pono, "vendor": v["id"], "date": iso(gd), "lines": [{"item": code, "qtyReceived": qty, "qtyAccepted": qty}]})
        stock_in(gd, code, qty, val, grn, "WH-MAIN")
        vendor_bill(gd, v, [("113100" if is_rm else "113400", f"{ITEM[code]['name']} x {qty} {ITEM[code]['uom']}", val, 18)], "goods", po=pono)
        if random.random() < 0.3:
            fv = random.choice(VK["freight"]); vendor_bill(gd, fv, [("530500", f"Inward freight {grn}", P(random.randint(1500, 6000)), 18)], "service", tds_pct=2)

    # --- planned production for stock (keeps FG near 1 month of demand)
    for code, name, price, h, bom, w in FG:
        tgt = w * 70 * growth
        if stock_q[code] < tgt:
            qty = int(tgt - stock_q[code]) // 50 * 50 + 50
            if any(stock_q[comp] < per * qty for comp, per in bom): continue
            pd = random.choice(wds[5:15] if len(wds) > 15 else wds); pno = num("MO", pd); val = 0
            for comp, per in bom: val += stock_out(pd, comp, per * qty, pno, "WH-MAIN")
            stock_in(pd, code, qty, val, pno, "WH-FG")
            post(pd, "production", pno, [("113300", val, 0, None), ("113100", 0, val, None)], f"Production {code} x{qty}")
            production_orders.append({"number": pno, "product": code, "qty": qty, "plannedStart": iso(add_days(pd, -2)), "completed": iso(pd), "status": "done", "materialCost": R(val)})
    # consumables issued to shop floor (expensed), and move insert cost booked in RM by BOM to consumables usage
    for code in ["CN-COOLANT", "CN-BOX-M", "CN-RUSTPREV", "CN-GLOVES"]:
        q = min(stock_q[code], {"CN-COOLANT": 5, "CN-BOX-M": 1300, "CN-RUSTPREV": 4, "CN-GLOVES": 55}[code] * growth)
        if q > 0:
            val = stock_out(wds[-1], code, round(q, 0), f"ISSUE/{y}{m:02d}", "WH-MAIN")
            post(wds[-1], "consumables_issue", f"ISSUE/{y}{m:02d}/{code}", [("510200", val, 0, None), ("113400", 0, val, None)], f"Consumables issued {code}")
    # inserts are drawn from 113400 by production; production credited 113100 for the whole BOM, so re-class insert value
    ins_val = sum(-int(round(mv["value"] * 100)) for mv in stock_moves if mv["item"] == "CN-INSERT-CNMG" and mv["direction"] == "out" and mv["date"][:7] == f"{y}-{m:02d}")
    if ins_val: post(me, "reclass", f"RECLASS/{y}{m:02d}", [("113100", ins_val, 0, None), ("113400", 0, ins_val, None)], "Carbide inserts consumed in production (BOM) reclassified from stores")

    # --- scrap sale (turnings and chips)
    d = wds[-2]; amt = P(random.randint(18000, 42000)); cg, sg, ig = gst_split(amt, 18, HOME_STATE)
    post(d, "scrap_sale", f"SCRAP/{y}{m:02d}", [("111100", amt + cg + sg, 0, None), ("420200", 0, amt, None), ("211100", 0, cg, None), ("211200", 0, sg, None)], "Steel turnings sold to scrap dealer")
    bank(d, amt + cg + sg, "CASH DEP SCRAP TURNINGS", f"SCRAP/{y}{m:02d}", "receipt")

    # --- overheads
    d1 = wds[0]
    vendor_bill(d1, VK["rent"][0], [("530200", "Factory rent " + calendar.month_abbr[m] + f" {y}", P(185000 if mi < 12 else 199000), 18)], "service", tds_pct=10, ref=f"RENT-{y}{m:02d}")
    vendor_bill(next_workday(date(y, m, 8)), VK["power"][0], [("530100", f"HT power {calendar.month_abbr[m]} {y}", P(random.randint(240000, 330000) * growth), 0)], "utility", ref=f"HT-{y}{m:02d}")
    vendor_bill(next_workday(date(y, m, 5)), VK["tel"][0], [("530700", "Leased line and mobiles", P(14200), 18)], "service")
    vendor_bill(next_workday(date(y, m, 12)), random.choice(VK["repair"]), [("530300", "Preventive maintenance and spares", P(random.randint(25000, 90000)), 18)], "service", tds_pct=2)
    vendor_bill(next_workday(date(y, m, 15)), VK["office"][1], [("530900", "Canteen services", P(random.randint(52000, 64000)), 5)], "service", tds_pct=1)
    if m in (4, 7, 10, 1):
        vendor_bill(next_workday(date(y, m, 10)), VK["prof"][0], [("530600", "Quarterly accounting and GST compliance retainer", P(75000), 18)], "service", tds_pct=10)
    if random.random() < 0.25:
        vendor_bill(random.choice(wds), VK["prof"][1], [("530600", "Legal: contract review", P(random.randint(15000, 40000)), 18)], "service", tds_pct=10)
    vendor_bill(random.choice(wds), VK["office"][0], [("530900", "Stationery and printer supplies", P(random.randint(4000, 12000)), 18)], "goods")

    # --- capex: new VMC in Aug 2025 and a CNC in Jun 2026
    if (y, m) in [(2025, 8), (2026, 6)]:
        v = VK["capex"][0 if m == 8 else 1]; cost = P(4200000 if m == 8 else 3600000)
        bno = vendor_bill(wds[4], v, [("120100", "VMC 1050 machining centre" if m == 8 else "CNC turning centre LT-3", cost, 18)], "capital", ref=f"CAP-{y}{m:02d}")
        fixed_assets.append({"id": f"FA-{len(fixed_assets) + 1:03d}", "name": "VMC 1050 machining centre" if m == 8 else "CNC turning centre LT-3", "account": "120100",
                             "cost": R(cost), "acquired": iso(wds[4]), "method": "SLM", "ratePct": 10, "bill": bno})

    # --- employee expense claims
    for k in range(random.randint(8, 16)):
        e = random.choice([x for x in employees if active(x, wds[0]) and x["department"] in ("Sales", "Management", "Stores and Purchase", "Quality", "Maintenance")])
        d = random.choice(wds); cat = random.choice([("530800", "Customer visit travel"), ("530800", "Local conveyance"), ("530900", "Courier and postage"), ("530800", "Hotel stay")])
        amt = P(random.randint(400, 9000)); ref = f"EXP/{fy(d)[2:]}/{len(expense_claims) + 1:04d}"
        status = "reimbursed"
        post(d, "expense_claim", ref, [(cat[0], amt, 0, None), ("213500", 0, amt, e["id"])], f"{cat[1]} - {e['name']}")
        expense_claims.append({"number": ref, "employee": e["id"], "date": iso(d), "category": cat[1], "account": cat[0], "amount": R(amt), "status": status,
                               "receipt": True, "approvedBy": "EMP-034" if e["department"] != "Management" else "EMP-033"})
    # reimburse claims at month-end (except the current open month's last week claims are left pending at the anchor)
    pending_claims = [x for x in expense_claims if x["status"] == "reimbursed" and x["date"][:7] == f"{y}-{m:02d}"]
    tot = 0
    for x in pending_claims:
        if me == ANCHOR and x["date"] >= iso(add_days(ANCHOR, -7)): x["status"] = "approved"; continue
        tot += P(x["amount"])
        post(me, "reimbursement", f"REIMB/{x['number']}", [("213500", P(x["amount"]), 0, x["employee"]), ("111100", 0, P(x["amount"]), None)], f"Reimbursement {x['number']}")
    if tot: bank(me, -tot, f"BULK NEFT EMPLOYEE REIMB {calendar.month_abbr[m].upper()}", f"REIMB/{y}{m:02d}", "reimbursement")

    # --- payroll
    run = f"PR/{y}{m:02d}"; tot = defaultdict(int); slips = []
    for e in employees:
        if not active(e, wds[0]) and not active(e, me): continue
        days = len(wds); paid = days
        if e["dateOfExit"] and date.fromisoformat(e["dateOfExit"]) < me: paid = len([d for d in wds if d <= date.fromisoformat(e["dateOfExit"])])
        if date.fromisoformat(e["dateOfJoining"]) > wds[0]: paid = len([d for d in wds if d >= date.fromisoformat(e["dateOfJoining"])])
        lop = random.choice([0] * 12 + [1, 2]) if e["department"] == "Production" else 0
        paid = max(0, paid - lop)
        gross = P(e["monthlyGross"] * (1.08 if y == 2026 and m >= 4 else 1.0)) * paid // days
        basic = gross * 50 // 100
        pf_e = min(basic, P(15000)) * 12 // 100; pf_r = pf_e
        esi_e = gross * 75 // 10000 if e["monthlyGross"] <= 21000 else 0
        esi_r = gross * 325 // 10000 if e["monthlyGross"] <= 21000 else 0
        pt = P(208) if gross > P(12500) else 0
        tds = max(0, (gross - P(100000)) * 12 // 100) if gross > P(100000) else 0
        net = gross - pf_e - esi_e - pt - tds
        for k, v in [("gross", gross), ("pf_e", pf_e), ("pf_r", pf_r), ("esi_e", esi_e), ("esi_r", esi_r), ("pt", pt), ("tds", tds), ("net", net)]: tot[k] += v
        slips.append({"run": run, "employee": e["id"], "paidDays": paid, "lopDays": lop, "gross": R(gross), "basic": R(basic), "hra": R(gross * 20 // 100),
                      "special": R(gross - basic - gross * 20 // 100), "pfEmployee": R(pf_e), "esiEmployee": R(esi_e), "professionalTax": R(pt), "tds": R(tds), "net": R(net),
                      "pfEmployer": R(pf_r), "esiEmployer": R(esi_r)})
    post(me, "payroll", run, [("520100", tot["gross"], 0, None), ("520200", tot["pf_r"], 0, None), ("520300", tot["esi_r"], 0, None),
                              ("213200", 0, tot["pf_e"] + tot["pf_r"], None), ("213300", 0, tot["esi_e"] + tot["esi_r"], None),
                              ("213400", 0, tot["pt"], None), ("212100", 0, tot["tds"], None), ("213100", 0, tot["net"], None)], f"Payroll {calendar.month_name[m]} {y}")
    payslips += slips
    pay_d = next_workday(add_days(me, 1))
    payroll_runs.append({"number": run, "month": f"{y}-{m:02d}", "employees": len(slips), "gross": R(tot["gross"]), "net": R(tot["net"]),
                         "pf": R(tot["pf_e"] + tot["pf_r"]), "esi": R(tot["esi_e"] + tot["esi_r"]), "pt": R(tot["pt"]), "tds": R(tot["tds"]),
                         "status": "paid" if pay_d <= ANCHOR else "approved", "paidOn": iso(pay_d) if pay_d <= ANCHOR else None})

    # --- loan EMI and interest, bank charges, FD interest
    interest = int(loan_bal * loan_rate / 12); principal = emi - interest; loan_bal -= principal
    d = next_workday(date(y, m, 5))
    post(d, "loan_emi", f"EMI/{y}{m:02d}", [("540100", interest, 0, None), ("220100", principal, 0, None), ("111100", 0, emi, None)], "HDFC term loan EMI")
    bank(d, -emi, "LOAN EMI HDFC TL 50100XXXX4471", f"EMI/{y}{m:02d}", "loan")
    ch = P(random.randint(350, 1800))
    post(me, "bank_charges", f"BCHG/{y}{m:02d}", [("531000", ch, 0, None), ("111100", 0, ch, None)], "Bank charges and NEFT fees")
    bank(me, -ch, "SERVICE CHARGES INCL GST", f"BCHG/{y}{m:02d}", "charges")
    if m in (3, 6, 9, 12):
        intr = P(random.randint(9000, 16000))
        post(me, "interest_income", f"INT/{y}{m:02d}", [("111100", intr, 0, None), ("420100", 0, intr, None)], "Sweep FD interest")
        bank(me, intr, "INT.PD SWEEP FD", f"INT/{y}{m:02d}", "interest")

    # --- depreciation (SLM, monthly)
    dep = 0
    for fa in fixed_assets:
        if date.fromisoformat(fa["acquired"]) <= me: dep += int(P(fa["cost"]) * fa["ratePct"] / 100 / 12)
    post(me, "depreciation", f"DEP/{y}{m:02d}", [("550100", dep, 0, None), ("129100", 0, dep, None)], "Monthly depreciation (SLM)")

    # --- customer receipts for invoices falling due this month
    for ino in list(open_inv):
        cid, out, due, c = open_inv[ino][:4]; tdsx = open_inv[ino][4] if len(open_inv[ino]) > 4 else 0
        pay_d = next_workday(add_days(due, max(-5, int(random.gauss(c["_delay"], c["_delay"] / 2 + 1)))))
        if not (date(y, m, 1) <= pay_d <= me) or pay_d > ANCHOR:
            if pay_d < date(y, m, 1) and pay_d <= ANCHOR: pay_d = date(y, m, 1)
            else: continue
        if c["name"].startswith("Kalinga") and mi >= 20: continue  # chronic late payer, overdue at the anchor (dunning demo)
        amt = out - tdsx
        rno = num("RCPT", pay_d)
        lines = [("111100", amt, 0, None), ("114500", tdsx, 0, None), ("112100", 0, out, cid)]
        post(pay_d, "customer_receipt", rno, lines, f"Receipt from {c['name']} against {ino}")
        receipts.append({"number": rno, "date": iso(pay_d), "customer": cid, "invoice": ino, "amount": R(amt), "tdsDeducted": R(tdsx), "mode": "NEFT" if c["stateCode"] != "EXPORT" else "SWIFT"})
        bank(pay_d, amt, f"NEFT CR {c['name'][:26].upper()} {ino}" if c["stateCode"] != "EXPORT" else f"INWARD REMIT {c['name'][:20].upper()}", rno, "receipt")
        del open_inv[ino]

    # --- vendor payments for bills due this month (urgent GRNs settled as bills too)
    for bno in list(open_bill):
        vid, out, due = open_bill[bno]
        if due <= me:
            d = next_workday(max(date(y, m, 1), add_days(due, random.randint(-2, 6))))
            if d > me: d = wds[-1]
            if d > ANCHOR: continue
            if bno.startswith("URG/"):
                ref = num("PAY", d); v = next(x for x in vendors if x["id"] == vid)
                post(d, "vendor_payment", ref, [("210100", out, 0, vid), ("111100", 0, out, None)], f"Payment to {v['name']} for urgent material")
                vendor_payments.append({"number": ref, "date": iso(d), "vendor": vid, "bill": None, "amount": R(out), "mode": "NEFT"})
                bank(d, -out, f"NEFT DR {v['name'][:28].upper()}", ref, "vendor_payment"); del open_bill[bno]
            else:
                pay_vendor(d, bno)

    # --- statutory dues for the previous month: salaries (paid 1st), PF/ESI/PT (15th), TDS (7th), GST (20th)
    if mi > 0:
        py, pm = MONTHS[mi - 1]; prun = next(r for r in payroll_runs if r["month"] == f"{py}-{pm:02d}")
        d = next_workday(date(y, m, 1))
        net = P(prun["net"])
        post(d, "salary_payment", f"SAL/{py}{pm:02d}", [("213100", net, 0, None), ("111100", 0, net, None)], f"Salary payout {calendar.month_name[pm]} {py}")
        bank(d, -net, f"SALARY BULK UPLOAD {calendar.month_abbr[pm].upper()} {py}", f"SAL/{py}{pm:02d}", "salary")
        for acc, label, day in [("213200", "EPFO CHALLAN", 15), ("213300", "ESIC CHALLAN", 15), ("213400", "TN PROFESSIONAL TAX", 15)]:
            amt = balances[acc]
            if amt < 0:
                d = next_workday(date(y, m, day))
                post(d, "statutory_payment", f"{acc}/{py}{pm:02d}", [(acc, -amt, 0, None), ("111100", 0, -amt, None)], label.title())
                bank(d, amt, label, f"{acc}/{py}{pm:02d}", "statutory")
        tds_due = -balances["212100"]
        if tds_due > 0:
            d = next_workday(date(y, m, 7))
            post(d, "tds_deposit", f"TDS/{py}{pm:02d}", [("212100", tds_due, 0, None), ("111100", 0, tds_due, None)], f"TDS deposit for {calendar.month_name[pm]} {py}")
            bank(d, -tds_due, "OLTAS TDS CHALLAN 281", f"TDS/{py}{pm:02d}", "statutory")
            tds_deposits.append({"month": f"{py}-{pm:02d}", "depositedOn": iso(d), "amount": R(tds_due), "challan": f"ITNS281-{py}{pm:02d}"})
        # GST: set off input against output (IGST first), pay the balance in cash
        out_cg, out_sg, out_ig = -balances["211100"], -balances["211200"], -balances["211300"]
        in_cg, in_sg, in_ig = balances["114100"], balances["114200"], balances["114300"]
        output, inputc = out_cg + out_sg + out_ig, in_cg + in_sg + in_ig
        d = next_workday(date(y, m, 20))
        lines = [("211100", out_cg, 0, None), ("211200", out_sg, 0, None), ("211300", out_ig, 0, None)]
        if output >= inputc:
            cash = output - inputc
            lines += [("114100", 0, in_cg, None), ("114200", 0, in_sg, None), ("114300", 0, in_ig, None), ("111100", 0, cash, None)]
            post(d, "gst_payment", f"GSTR3B/{py}{pm:02d}", lines, f"GSTR-3B {calendar.month_name[pm]} {py}: set-off and cash payment")
            if cash: bank(d, -cash, "GST PMT CPIN " + f"{py}{pm:02d}33", f"GSTR3B/{py}{pm:02d}", "statutory")
        else:
            cash = 0  # carry forward excess input credit: set off only up to output, proportionally by head
            rem = output
            for acc, bal in [("114300", in_ig), ("114100", in_cg), ("114200", in_sg)]:
                use = min(bal, rem); rem -= use; lines.append((acc, 0, use, None))
            post(d, "gst_payment", f"GSTR3B/{py}{pm:02d}", lines, f"GSTR-3B {calendar.month_name[pm]} {py}: set-off, excess credit carried forward")
        gst_returns.append({"period": f"{py}-{pm:02d}", "form": "GSTR-3B", "filedOn": iso(d), "outputTax": R(output), "inputTaxCredit": R(min(inputc, output)),
                            "cashPaid": R(cash), "gstr1FiledOn": iso(next_workday(date(y, m, 11)))})

    # --- petty cash top-up and spends
    spend = P(random.randint(4000, 9000))
    post(wds[10], "petty_cash", f"PCV/{y}{m:02d}", [("530900", spend, 0, None), ("110200", 0, spend, None)], "Petty cash: tea, local purchases, courier")
    post(wds[11], "contra", f"CTR/{y}{m:02d}", [("110200", spend, 0, None), ("111100", 0, spend, None)], "Petty cash top-up from bank")
    bank(wds[11], -spend, "SELF CHQ PETTY CASH", f"CTR/{y}{m:02d}", "withdrawal")

    # --- HR: attendance and leave
    for e in employees:
        for d in wds:
            if not active(e, d): continue
            r = random.random()
            status = "present" if r > 0.06 else ("leave" if r > 0.02 else "absent")
            if status == "leave":
                leaves.append({"employee": e["id"], "type": random.choice(["Casual", "Sick", "Earned"]), "from": iso(d), "to": iso(d), "days": 1,
                               "status": "approved" if d < add_days(ANCHOR, -3) else "pending", "reason": random.choice(["Personal work", "Fever", "Family function", "Hospital visit"])})
            attendance.append([e["id"], iso(d), status, "08:5%d" % random.randint(0, 9) if status == "present" else None, "17:3%d" % random.randint(0, 9) if status == "present" else None])

    # --- CRM: leads and opportunities
    for k in range(random.randint(10, 16)):
        d = random.choice(wds); nm = f"{random.choice(lead_names)} {random.choice(lead_kinds)}"
        st = random.choice(["new", "contacted", "qualified", "unqualified", "unqualified"]) if d < add_days(ANCHOR, -30) else random.choice(["new", "contacted"])
        lid = f"LEAD-{len(leads) + 1:04d}"
        leads.append({"id": lid, "company": nm, "contact": f"{random.choice(FIRST)} {random.choice(LAST)}", "city": random.choice(["Chennai", "Pune", "Bengaluru", "Ahmedabad", "Coimbatore", "Hyderabad", "Faridabad", "Rajkot"]),
                      "source": random.choice(["IndiaMART", "Website", "Referral", "Trade fair (IMTEX)", "LinkedIn", "Cold call"]), "createdOn": iso(d), "status": st,
                      "owner": random.choice(["EMP-030", "EMP-031", "EMP-032"])})
        activities.append({"date": iso(add_days(d, 1)), "type": "call", "related": lid, "owner": leads[-1]["owner"], "note": "Intro call, shared capability deck"})
        if st == "qualified":
            oid = f"OPP-{len(opportunities) + 1:04d}"
            stage = random.choice(["won", "lost", "lost", "negotiation", "proposal"]) if d < add_days(ANCHOR, -60) else random.choice(["proposal", "negotiation", "qualification"])
            opportunities.append({"id": oid, "lead": lid, "name": f"{nm}: {random.choice(['shaft', 'flange', 'housing', 'valve body', 'gear blank'])} supply", "value": R(P(random.randint(4, 40) * 100000)),
                                  "stage": stage, "probability": {"won": 100, "lost": 0, "negotiation": 70, "proposal": 40, "qualification": 20}[stage],
                                  "expectedClose": iso(add_days(d, random.randint(30, 90))), "owner": leads[-1]["owner"]})
            activities += [{"date": iso(add_days(d, 7)), "type": "meeting", "related": oid, "owner": leads[-1]["owner"], "note": "Plant visit and drawing review"},
                           {"date": iso(add_days(d, 15)), "type": "email", "related": oid, "owner": leads[-1]["owner"], "note": "Sent quotation and PPAP plan"}]
    # opportunities for named customers acquired this month
    for c in customers:
        if c["_since"] == mi and mi > 0:
            opportunities.append({"id": f"OPP-{len(opportunities) + 1:04d}", "lead": None, "customer": c["id"], "name": f"{c['name']}: first supply contract",
                                  "value": R(P(c["_w"] * 900000)), "stage": "won", "probability": 100, "expectedClose": iso(add_days(START, mi * 30)), "owner": "EMP-030"})

# ---------------------------------------------------------------- projects
projects, tasks = [], []
PROJ = [("Launch EV rotor shaft line (RS-310)", "2025-02-01", "2025-09-30", "done"), ("ISO 9001:2015 recertification", "2025-04-01", "2025-07-31", "done"),
        ("IATF 16949 certification", "2025-10-01", "2026-12-31", "in_progress"), ("Install VMC 1050 and qualify", "2025-07-15", "2025-10-15", "done"),
        ("Solar rooftop 150 kW", "2026-01-10", "2026-05-31", "done"), ("Nordic Flow PPAP approval", "2025-10-15", "2026-02-28", "done"),
        ("Reduce scrap rate below 1.5%", "2026-04-01", "2026-12-31", "in_progress"), ("Install CNC LT-3 and train operators", "2026-05-20", "2026-08-31", "done")]
for k, (n, s, e, st) in enumerate(PROJ):
    pid = f"PRJ-{k + 1:03d}"
    projects.append({"id": pid, "name": n, "start": s, "end": e, "status": st, "owner": random.choice(["EMP-033", "EMP-034", "EMP-035"]),
                     "budget": R(P(random.randint(3, 25) * 100000))})
    sd, ed = date.fromisoformat(s), date.fromisoformat(e)
    for t in range(random.randint(8, 16)):
        due = sd + timedelta(days=int((ed - sd).days * (t + 1) / 16))
        tasks.append({"id": f"TSK-{len(tasks) + 1:04d}", "project": pid, "title": random.choice(["Draft control plan", "Trial run and inspection", "Supplier PPAP documents", "Operator training", "Fixture design", "Gauge R&R study", "Internal audit", "Capability study (Cpk)", "Customer sign-off", "Update work instructions", "Procure tooling", "Safety review"]) + f" #{t + 1}",
                      "assignee": random.choice([e_["id"] for e_ in employees if e_["department"] in ("Quality", "Production", "Maintenance", "Management")]),
                      "dueDate": iso(due), "status": "done" if due < ANCHOR - timedelta(days=10) else random.choice(["in_progress", "todo"])})

# ---------------------------------------------------------------- today's agent queue at the anchor (for the tour)
held_vendor = {"id": f"VEN-{len(vendors) + 1:03d}", "name": "Coimbatore Heat Treaters LLP", "stateCode": "33", "city": "Coimbatore", "category": "Job work",
               "paymentTermsDays": 15, "gstin": "33AAQFC5521K1Z2", "email": "accounts@cbeheattreaters.example", "_kind": "job"}
vendors.append(held_vendor)
pending_actions = [
    {"type": "payment_approval", "status": "held", "reason": "First payment to a new vendor above Rs 1,00,000", "vendor": held_vendor["id"], "amount": 480000.0, "createdAt": iso(ANCHOR)},
    {"type": "bank_match_review", "status": "flagged", "reason": "Short receipt, likely TDS deducted by customer", "count": 2},
    {"type": "bank_match_review", "status": "flagged", "reason": "No matching document (unknown credit)", "count": 1},
    {"type": "expense_policy", "status": "flagged", "reason": "Hotel claim above the Rs 4,000 per night policy limit", "count": 1},
    {"type": "dunning", "status": "suggested", "reason": "Kalinga Mining Equipment is more than 90 days overdue", "count": 1},
]
# last 40 bank lines stay unreconciled for the reconciliation demo; add 2 short receipts and 1 unknown credit
recent = [b for b in bank_lines if b["date"] > iso(ANCHOR - timedelta(days=14))]
for b in bank_lines: b["reconciled"] = True
for b in sorted(bank_lines, key=lambda x: x["date"])[-40:]: b["reconciled"] = False
bank_lines += [{"date": iso(ANCHOR - timedelta(days=1)), "narration": "NEFT CR UNKNOWN REMITTER UTR HDFCN52611", "ref": None, "type": "unidentified", "credit": 23600.0, "debit": 0, "reconciled": False}]
# keep bank lines and books equal: the unknown credit is a bank-only line (that is the point of the demo), so it is excluded from the tie-out below

# ---------------------------------------------------------------- checks
def tb(upto):
    t = defaultdict(int)
    for j in journals:
        if j["date"] <= upto:
            for l in j["lines"]: t[l["account"]] += P(l["debit"]) - P(l["credit"])
    return t
expected_tb, pl_monthly = [], []
for y, m in MONTHS:
    me = iso(month_end(y, m)); t = tb(me)
    assert sum(t.values()) == 0, ("TB does not balance", me)
    expected_tb.append({"asOf": me, "accounts": {a: R(v) for a, v in sorted(t.items()) if v}})
    mt = defaultdict(int)
    for j in journals:
        if j["date"][:7] == me[:7] and j["type"] != "opening":
            for l in j["lines"]: mt[l["account"]] += P(l["credit"]) - P(l["debit"])
    rev = sum(v for a, v in mt.items() if ACC[a][2] == "income"); exp = -sum(v for a, v in mt.items() if ACC[a][2] == "expense")
    pl_monthly.append({"month": me[:7], "income": R(rev), "expenses": R(exp), "profit": R(rev - exp)})
final = tb(iso(ANCHOR))
ar_sub = sum(v[1] for v in open_inv.values()); ap_sub = sum(v[1] for v in open_bill.values())
assert final["112100"] == ar_sub, ("AR control != open invoices", final["112100"], ar_sub)
assert -final["210100"] == ap_sub, ("AP control != open bills", -final["210100"], ap_sub)
for code in ITEM: assert stock_q[code] >= -1e-6, code
assert abs(final["113100"] + final["113300"] + final["113400"] - sum(stock_v.values())) <= len(MONTHS) * 100, ("inventory != stock value", final["113100"] + final["113300"] + final["113400"], sum(stock_v.values()))
bank_tie = sum(P(b["credit"]) - P(b["debit"]) for b in bank_lines if b["type"] != "unidentified")
assert final["111100"] - bank_open == bank_tie, ("bank book != statement", final["111100"] - bank_open, bank_tie)
running = bank_open; low = running
for j in sorted(journals, key=lambda x: x["date"]):
    for l in j["lines"]:
        if l["account"] == "111100": running += P(l["debit"]) - P(l["credit"])
    low = min(low, running)
assert low > 0, ("bank goes overdrawn", R(low))
for i in invoices: assert abs(i["taxable"] + i["cgst"] + i["sgst"] + i["igst"] - i["total"]) < 0.01

# ---------------------------------------------------------------- write
def clean(rows): return [{k: v for k, v in r.items() if not k.startswith("_")} for r in rows]
os.makedirs(OUT, exist_ok=True)
files = {
    "company": company, "accounts": [dict(zip(["code", "name", "class", "nature", "statementGroup"], a)) for a in ACCOUNTS],
    "customers": clean(customers), "vendors": clean(vendors), "items": items, "boms": boms, "warehouses": warehouses,
    "employees": employees, "fixed_assets": fixed_assets,
    "opening_balances": {"date": iso(START), "receivables": {k: R(v) for k, v in open_ar.items()}, "payables": {k: R(v) for k, v in open_ap.items()},
                         "stock": [m for m in stock_moves if m["ref"] == "OPENING"], "journal": journals[0]},
    "quotes": quotes, "sales_orders": sales_orders, "deliveries": deliveries, "invoices": invoices, "credit_notes": credit_notes, "receipts": receipts,
    "purchase_orders": purchase_orders, "goods_receipts": grns, "bills": bills, "vendor_payments": vendor_payments,
    "production_orders": production_orders, "stock_moves": stock_moves, "expense_claims": expense_claims,
    "payroll_runs": payroll_runs, "payslips": payslips, "leaves": leaves,
    "attendance": {"columns": ["employee", "date", "status", "in", "out"], "rows": attendance},
    "bank_statement": {"account": "HDFC Bank Current A/c 50200012345678 (fictional)", "openingBalance": R(bank_open), "lines": sorted(bank_lines, key=lambda b: b["date"])},
    "gst_returns": gst_returns, "tds_deposits": tds_deposits, "journals": journals,
    "leads": leads, "opportunities": opportunities, "activities": activities, "projects": projects, "tasks": tasks,
    "pending_actions": pending_actions, "expected_trial_balance": expected_tb, "pl_monthly": pl_monthly,
}
for name, data in files.items():
    with open(os.path.join(OUT, f"{name}.json"), "w") as f: json.dump(data, f, indent=1 if name not in ("attendance", "stock_moves", "journals") else None, ensure_ascii=False)
summary = {k: (len(v) if isinstance(v, list) else (len(v.get("rows", v.get("lines", []))) if isinstance(v, dict) else 1)) for k, v in files.items()}
fyrev = defaultdict(int)
for p in pl_monthly:
    y, m = map(int, p["month"].split("-")); fyrev[fy(date(y, m, 1))] += P(p["income"])
summary["_revenue_by_fy_rupees"] = {k: R(v) for k, v in fyrev.items()}
summary["_closing"] = {"bank": R(final["111100"]), "receivables": R(final["112100"]), "payables": R(-final["210100"]), "inventory": R(sum(stock_v.values())),
                       "lowest_bank_balance": R(low), "open_invoices": len(open_inv), "open_bills": len(open_bill)}
with open(os.path.join(OUT, "_summary.json"), "w") as f: json.dump(summary, f, indent=1)
print(json.dumps(summary, indent=1))
