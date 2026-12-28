"""Unit conversion + safe calculator tools."""
from __future__ import annotations

from decimal import Decimal, DecimalException, localcontext, ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_UP, Underflow
import re

from langchain_core.tools import tool

CATEGORIES = {
    "length": {"name": "长度", "units": [
        {"name": "millimeter", "aliases": ["mm", "毫米"], "factor": 0.001},
        {"name": "centimeter", "aliases": ["cm", "厘米"], "factor": 0.01},
        {"name": "meter", "aliases": ["m", "米"], "factor": 1},
        {"name": "kilometer", "aliases": ["km", "千米", "公里"], "factor": 1000},
        {"name": "inch", "aliases": ["in", "英寸"], "factor": 0.0254},
        {"name": "foot", "aliases": ["ft", "英尺"], "factor": 0.3048},
        {"name": "yard", "aliases": ["yd", "码"], "factor": 0.9144},
        {"name": "mile", "aliases": ["mi", "mile", "英里"], "factor": 1609.344},
    ]},
    "mass": {"name": "质量/重量", "units": [
        {"name": "milligram", "aliases": ["mg", "毫克"], "factor": 1e-6},
        {"name": "gram", "aliases": ["g", "克"], "factor": 0.001},
        {"name": "kilogram", "aliases": ["kg", "公斤", "千克"], "factor": 1},
        {"name": "metric_ton", "aliases": ["t", "ton", "吨"], "factor": 1000},
        {"name": "pound", "aliases": ["lb", "lbs", "磅"], "factor": 0.45359237},
        {"name": "ounce", "aliases": ["oz", "盎司"], "factor": 0.028349523125},
    ]},
    "area": {"name": "面积", "units": [
        {"name": "square_meter", "aliases": ["m2", "平方米"], "factor": 1},
        {"name": "hectare", "aliases": ["ha", "公顷"], "factor": 10000},
        {"name": "square_kilometer", "aliases": ["km2", "平方千米"], "factor": 1e6},
        {"name": "square_foot", "aliases": ["ft2", "平方英尺"], "factor": 0.09290304},
        {"name": "acre", "aliases": ["ac", "英亩"], "factor": 4046.8564224},
    ]},
    "volume": {"name": "体积/容积", "units": [
        {"name": "milliliter", "aliases": ["ml", "mL", "毫升"], "factor": 0.001},
        {"name": "liter", "aliases": ["l", "L", "升"], "factor": 1},
        {"name": "cubic_meter", "aliases": ["m3", "立方米"], "factor": 1000},
        {"name": "us_gallon", "aliases": ["gal", "gallon", "美制加仑"], "factor": 3.785411784},
        {"name": "us_ounce", "aliases": ["floz", "fluid_ounce", "液盎司"], "factor": 0.0295735295625},
        {"name": "us_cup", "aliases": ["cup", "杯"], "factor": 0.2365882365},
    ]},
    "data": {"name": "数据量", "units": [
        {"name": "bit", "aliases": ["bits", "比特"], "factor": 0.125},
        {"name": "byte", "aliases": ["byte", "bytes", "字节"], "factor": 1},
        {"name": "kilobyte", "aliases": ["kb", "kib", "千字节"], "factor": 1000},
        {"name": "megabyte", "aliases": ["mb", "mib", "兆字节", "兆"], "factor": 1e6},
        {"name": "gigabyte", "aliases": ["gb", "gib", "吉字节"], "factor": 1e9},
        {"name": "terabyte", "aliases": ["tb", "tib", "太字节"], "factor": 1e12},
        {"name": "petabyte", "aliases": ["pb", "pib", "拍字节"], "factor": 1e15},
    ]},
    "speed": {"name": "速度", "units": [
        {"name": "m_per_s", "aliases": ["mps", "m/s", "米每秒"], "factor": 1},
        {"name": "km_per_h", "aliases": ["kmh", "km/h", "公里每小时"], "factor": 1 / 3.6},
        {"name": "mph", "aliases": ["mile_per_hour", "英里每小时"], "factor": 0.44704},
        {"name": "knot", "aliases": ["kt", "节"], "factor": 0.514444444},
    ]},
    "time": {"name": "时间", "units": [
        {"name": "millisecond", "aliases": ["ms", "毫秒"], "factor": 0.001},
        {"name": "second", "aliases": ["s", "sec", "秒"], "factor": 1},
        {"name": "minute", "aliases": ["min", "分钟"], "factor": 60},
        {"name": "hour", "aliases": ["h", "hr", "小时"], "factor": 3600},
        {"name": "day", "aliases": ["d", "天", "日"], "factor": 86400},
        {"name": "week", "aliases": ["wk", "周", "星期"], "factor": 604800},
    ]},
    "energy": {"name": "能量", "units": [
        {"name": "joule", "aliases": ["j", "焦耳"], "factor": 1},
        {"name": "kilojoule", "aliases": ["kj", "千焦"], "factor": 1000},
        {"name": "calorie", "aliases": ["cal", "卡路里", "千卡"], "factor": 4.184},
        {"name": "kilocalorie", "aliases": ["kcal", "大卡"], "factor": 4184},
        {"name": "watt_hour", "aliases": ["wh", "瓦时"], "factor": 3600},
        {"name": "kilowatt_hour", "aliases": ["kwh", "度", "千瓦时"], "factor": 3.6e6},
    ]},
}

TEMP_UNITS = {"celsius", "fahrenheit", "kelvin", "°c", "°f", "°k", "摄氏", "华氏", "开尔文"}


def _norm(s: str) -> str:
    return s.strip().lower()


def _to_celsius(v, u):
    if u in ("fahrenheit", "°f", "华氏"):
        return (v - 32) * 5 / 9
    if u in ("kelvin", "°k", "开尔文"):
        return v - 273.15
    return v


def _from_celsius(c, u):
    if u in ("fahrenheit", "°f", "华氏"):
        return c * 9 / 5 + 32
    if u in ("kelvin", "°k", "开尔文"):
        return c + 273.15
    return c


def _find_unit(units, s):
    n = _norm(s)
    for u in units:
        if u["name"] == n or any(_norm(a) == n for a in u["aliases"]):
            return u
    return None


def _fmt_num(x):
    if x != x:
        return "NaN"
    if x in (float("inf"), float("-inf")):
        return str(x)
    if x == 0:
        return "0"
    ax = abs(x)
    if ax >= 1e12 or ax < 1e-9:
        return f"{x:.4e}"
    return str(round(x, 6))


@tool
async def unit(value: float, from_: str, to: str) -> dict:
    """Convert a numeric value between units. Supports length, mass, area, volume, data
    (byte/KB/MB/GB/TB), speed, time, energy, and temperature (C/F/K). Unit names are
    case-insensitive and accept common abbreviations. Returns the converted value plus category.

    Args:
        value: The number to convert.
        from_: Source unit (e.g. km, kg, gb, celsius) - named from_ because from is reserved.
        to: Target unit (e.g. mi, lb, mb, fahrenheit).
    """
    f, t = _norm(from_), _norm(to)
    if f in TEMP_UNITS or t in TEMP_UNITS:
        c = _to_celsius(value, f)
        r = _from_celsius(c, t)
        return {"value": value, "from": from_, "to": to, "category": "温度",
                "result": round(r, 6), "display": f"{_fmt_num(value)} {from_} = {_fmt_num(r)} {to}"}
    for cat in CATEGORIES.values():
        fu, tu = _find_unit(cat["units"], f), _find_unit(cat["units"], t)
        if not fu or not tu:
            continue
        r = value * fu["factor"] / tu["factor"]
        return {"value": value, "from": from_, "to": to, "category": cat["name"],
                "result": round(r, 6), "display": f"{_fmt_num(value)} {from_} = {_fmt_num(r)} {to}"}
    names = ", ".join(c["name"] for c in CATEGORIES.values())
    raise ValueError(
        f"Cannot convert {from_} to {to}. Available categories: {names} "
        "(temperature also supports 摄氏/华氏/开尔文). Check unit names, e.g. km/mi, kg/lb, gb/mb.")


_IDENTIFIER = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,31}")
_ROUNDING = {"floor": ROUND_FLOOR, "ceil": ROUND_CEILING}
_EXTREMA = {"min": min, "max": max}
_FUNCTIONS = _ROUNDING.keys() | _EXTREMA.keys() | {"round"}


def _tokenize(s: str, variables):
    if len(s) > 4096:
        raise ValueError("Expression too long")
    toks = []
    i = 0
    while i < len(s):
        c = s[i]
        if c.isspace():
            i += 1
            continue
        if match := _IDENTIFIER.match(s, i):
            key = match[0]
            if key in _FUNCTIONS:
                toks.append(("func", key))
            elif key in variables:
                toks.append(("num", variables[key]))
            else:
                raise ValueError(f"Unknown variable {key}")
            i = match.end()
            continue
        if c.isdigit() or c == ".":
            j = i
            while j < len(s) and (s[j].isdigit() or s[j] == "."):
                j += 1
            raw = s[i:j]
            if raw == "." or raw.count(".") > 1:
                raise ValueError(f'Invalid number "{raw}"')
            toks.append(("num", Decimal(raw)))
            i = j
            continue
        if c in "+-*/%^(),":
            toks.append(("op", c))
            i += 1
            continue
        raise ValueError(f'Unexpected character "{c}"')
    return toks


def _calc(s: str, variables=None):
    toks = _tokenize(s, variables or {})
    pos = 0

    def peek():
        return toks[pos] if pos < len(toks) else None

    def nxt():
        nonlocal pos
        t = toks[pos]
        pos += 1
        return t

    def additive():
        left = multiplicative()
        while True:
            t = peek()
            if t and t[0] == "op" and t[1] in ("+", "-"):
                nxt()
                right = multiplicative()
                left = left + right if t[1] == "+" else left - right
            else:
                return left

    def multiplicative():
        left = power()
        while True:
            t = peek()
            if t and t[0] == "op" and t[1] in ("*", "/", "%"):
                nxt()
                right = power()
                if t[1] == "*":
                    left = left * right
                elif t[1] == "/":
                    if right == 0:
                        raise ValueError("Division by zero")
                    left = left / right
                else:
                    if not right:
                        raise ValueError("Division by zero")
                    left %= right
                    if left and left.is_signed() != right.is_signed():
                        left += right
            else:
                return left

    def power():
        base = unary()
        t = peek()
        if t and t[0] == "op" and t[1] == "^":
            nxt()
            exponent = power()
            return Decimal(1) if not exponent else base ** exponent
        return base

    def unary():
        t = peek()
        if t and t[0] == "op" and t[1] in ("-", "+"):
            nxt()
            v = unary()
            return -v if t[1] == "-" else v
        return primary()

    def primary():
        t = nxt()
        if not t:
            raise ValueError("Unexpected end of expression")
        if t[0] == "num":
            return t[1]
        function = None
        if t[0] == "func":
            function = t[1]
            t = nxt()
            if t != ("op", "("):
                raise ValueError("Expected parenthesized argument")
        if t == ("op", "("):
            v = additive()
            if function == "round":
                places = Decimal(0)
                if peek() == ("op", ","):
                    nxt()
                    places = additive()
                if not -32 <= places <= 32 or places != int(places):
                    raise ValueError("round requires integer places between -32 and 32")
                with localcontext() as ctx:
                    ctx.prec = 600
                    v = v.quantize(Decimal(1).scaleb(-int(places)), rounding=ROUND_HALF_UP)
            if function in _EXTREMA:
                if peek() != ("op", ","):
                    raise ValueError("Expected two or more arguments")
                while peek() == ("op", ","):
                    nxt()
                    v = _EXTREMA[function](v, additive())
            close = nxt()
            if not close or close[0] != "op" or close[1] != ")":
                raise ValueError("Missing closing parenthesis")
            return v.to_integral_value(rounding=_ROUNDING[function]) if function in _ROUNDING else v
        raise ValueError(f'Unexpected token "{t[1]}"')

    result = additive()
    if pos < len(toks):
        raise ValueError("Trailing tokens in expression")
    return result


def _evaluate(expression, variables):
    result = _calc(expression, variables)
    if not result.is_finite() or abs(result.as_tuple().exponent) > 600 or result.adjusted() > 500:
        raise ValueError("Result outside supported range")
    return result


def _batch(expression):
    if len(expression) > 4096:
        raise ValueError("Expression too long")
    parts = expression.strip().rstrip(";").split(";")
    values = {}
    outputs = []
    assignments = 0
    for position, item in enumerate(parts):
        # Accept only static labels followed by references. Never evaluate strings.
        label = r'"[^"\\]{0,64}"'
        reference = r'[A-Za-z][A-Za-z0-9_]{0,31}'
        if '"' in item:
            fields = re.split(r'\s*\+\s*', item.strip())
            if len(fields) % 2 or not all(re.fullmatch(label, x) for x in fields[::2]) or not all(
                    re.fullmatch(reference, x) for x in fields[1::2]):
                raise ValueError("Only literal labels and assigned names can be returned")
            item = ",".join(fields[1::2])
        name, separator, formula = item.partition("=")
        last = position == len(parts) - 1
        if last and separator and _IDENTIFIER.fullmatch(name.strip()) and name.strip() not in values:
            selection = formula.strip()
            if (selection.startswith("{") and selection.endswith("}")) or (
                    selection.startswith("[") and selection.endswith("]")):
                item, separator = selection, ""
        if not separator:
            if last and not outputs and re.search(r"[+*/%^()-]", item):
                # A trailing arithmetic expression returns the prior variables and its value.
                result = _evaluate(item, values)
                key = "result"
                while key in values:
                    key += "_"
                values[key] = result
                continue
            # Models may explicitly list the variables to return after the assignments.
            fields = item.strip()
            if fields and fields[0] in "{[" and fields[-1] == {"{": "}", "[": "]"}[fields[0]]:
                fields = fields[1:-1]
            for field in fields.split(","):
                key = field.strip()
                if key not in values or key in outputs:
                    raise ValueError("Expected distinct previously assigned result names")
                outputs.append(key)
            continue
        assignments += 1
        if outputs or assignments > 32:
            raise ValueError("Use at most 32 assignments followed by optional result names")
        name = name.strip()
        update = name in values and re.search(r"\b" + re.escape(name) + r"\b", formula)
        if not _IDENTIFIER.fullmatch(name) or name in _FUNCTIONS or (name in values and not update):
            raise ValueError("Expected a unique variable name for each assignment")
        values[name] = _evaluate(formula, values)
    return {key: format(values[key], "f") for key in outputs or values}


@tool
async def calculator(expression: str) -> dict:
    """Evaluate an arithmetic expression. Supports + - * / % ^ (power), parentheses,
    unary minus, decimals, ceil and floor. A single expression returns a result string.
    For dependent expressions use "a=3*2;b=ceil(a/4)" to get named results.

    Args:
        expression: The arithmetic expression, e.g. "(3 + 5) * 2 ^ 3 / 4".
    """
    try:
        with localcontext() as ctx:
            ctx.prec = 64
            ctx.Emax, ctx.Emin = 500, -500
            ctx.traps[Underflow] = True
            if "=" in expression:
                return {"expression": expression, "results": _batch(expression)}
            result = _evaluate(expression, {})
            return {"expression": expression, "result": format(result, "f")}
    except (DecimalException, RecursionError) as exc:
        raise ValueError("Invalid expression or arithmetic outside supported range") from exc
