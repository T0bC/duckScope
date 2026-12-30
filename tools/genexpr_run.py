#!/usr/bin/env python3
"""
genexpr_run.py -- offline GenExpr runner: executes the REAL gen~ source (.genexpr) in Python (stdlib only)

What: expands the project's `// @include` scheme (tools/amxd.py, reused by import), parses the GenExpr text and translates
      it ONCE into Python source (compile + exec), so a unit test can call the shipped gen~ code sample by sample:

          g = GenProgram.from_file("gen/analysis.genexpr", root=ROOT, instance="main", samplerate=48000)
          g.set_param("duckOn", 1)
          outs = g.run([in1_samples, in2_samples])        # list of per-channel output lists
          g.data("name") / g.buffer("name")                # live contents (list per channel)
          g.call("funcName", 1.0, 2.0)                     # a top-level GenExpr function on its own
          GenProgram.from_source(text)                     # text without includes (language tests)

Why:  nothing of gen~ runs outside Max; a hand-written Python model can drift from the gen~ file. This runs the file itself.
      Command line: `python3 tools/genexpr_run.py gen/analysis.genexpr --check` = parse + translate (a lint).

Compile rules of gen~ in Live that the runner also rejects (--check): a peek() inside the argument of a user function and a user-function
  call in the same expression as a peek() (both give "variable peek_NNNN is not defined"); read the peek into a variable first.

Supported (checked against the Gen refpages and the RNBO genexpr grammar shipped with Max):
  statements   assignment (= += -= *= /= %=, lists `a, b = f(x)`), if / else if / else, for, while, do-while, break,
               continue, return (several values), user functions (default arguments), `;` optional for one bare expression
  expressions  C precedence: ?: || ^^ && | ^ & == != < <= > >= << >> + - * / % and unary - ! ~, calls, `delay.read()`
  declarations Param name(default, min=, max=), History name(init), Data name(size[, channels]), Buffer name("buf"),
               Delay name(size); in1..inN, out1..outN (also in / out), samplerate, vectorsize, pi, twopi, halfpi, invpi, e ...
  built-ins    peek poke dim channels (boundmode / channelmode ignore, clamp, clip, wrap), change (main body only, no
               attributes) and the math operators of OPS below
Not supported (an error naming the construct, never ignored): require, noise / random, sah / latch / phasor / accum / delta
  and other stateful operators, fft operators, `==p` style pass operators, smoothstep, scale with a curve, peek / poke
  attributes other than boundmode / channelmode / index "samples", Delay interpolation other than none / linear,
  boundmode fold / mirror, array notation, History / Data / Param inside a function, multi-return built-ins.

Semantics (decisions; refpage / RNBO-source backed unless marked "assumption"):
  * Every value is a 64-bit float. Comparisons and logic give 1.0 / 0.0. `/` by 0 gives 0 and `%` is fmod (0 for a zero
    divisor) like gen's safediv / safemod. sqrt / log of an invalid argument give NaN / -inf like C.
  * Block scope: a variable first assigned inside an if / else / for / while block (the for header counts) is local to it;
    reading it outside is the error "variable X is not defined" (as in gen~). A plain variable never keeps a value from
    one sample to the next; only History / Data / Delay do. Functions see only their arguments, their locals and constants.
  * change(x): sign of x - previous x (refpage gen_dsp_change), previous starts at 0, one state per call site; the state
    updates when the call is evaluated (assumption: the repo calls it unconditionally, once per sample).
  * History: one persistent value per name. A read before an assignment in the same sample gives the value of the previous
    sample; after an assignment it gives the new value (assumption: the codebox treats History as a variable, the repo
    relies on it; stereoSplit's gen_model.py makes the same assumption).
  * Delay: `d.read(n)` returns the value written n samples ago (n clamped to 0..size, fractional n interpolated linearly,
    `"none"` truncates); `d.write(x)` stores this sample. Read before write = n samples; read after write in the same
    sample counts the just written value as 0 samples back. Every delay advances one sample per sample, written or not.
  * peek / poke: the index is a sample offset (fractional truncated), out of range reads 0 / writes nothing (boundmode
    ignore, the default), channel offset default 0. Data starts as zeros, a Buffer is unbound (length 0) until a test
    registers it with set_buffer(name, ...) under its declaration name.
  * Param: set_param before run(); a value is clamped to min / max when they are declared (gen~ does the same).
  * fixdenorm zeroes |x| < 2.2250738585072014e-308 (double); Python itself keeps denormals elsewhere.
  * Runaway guard: one run of a loop (for / while / do-while) past LOOP_BAIL = 100000 iterations raises GenError
    "too many iterations (runaway loop?)", where gen~ aborts audio processing with that console message and goes silent
    (limit from Cycling '74 forum reports of GENLIB_LOOPCOUNT_BAIL; per loop run = assumption).

Used by: test/tools/test_genexpr_run.py and the gen~ tests (test/gen/) that call the shipped files.
"""

import importlib.util
import math
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


class GenError(Exception):
    """A GenExpr problem (syntax, scope, unsupported construct, include failure); the message names the line."""


# ================================================================ includes (tools/amxd.py)
_AMXD = {}


def find_root(path):
    """The project root for a file: the nearest parent that holds tools/amxd.py (this tool's own root if none)."""
    p = Path(path).resolve()
    for d in [p] + list(p.parents):
        if (d / "tools" / "amxd.py").exists():
            return d
    return HERE.parent


def _load_amxd(root):
    """amxd.py of the project `root` (it defines the include instances); loaded by path, cached."""
    root = Path(root).resolve()
    if root not in _AMXD:
        path = root / "tools" / "amxd.py"
        if not path.exists():
            path = HERE / "amxd.py"
        spec = importlib.util.spec_from_file_location(f"_amxd_{len(_AMXD)}", path)
        mod = importlib.util.module_from_spec(spec)
        try:
            spec.loader.exec_module(mod)
        except SystemExit as e:
            raise GenError(f"cannot load {path}: {e}")
        _AMXD[root] = mod
    return _AMXD[root]


def expand_file(path, root=None, instance="main"):
    """Text of a project .genexpr file with every `// @include` expanded (amxd.expand_genexpr) as `instance`."""
    root = Path(root).resolve() if root else find_root(path)
    p = Path(path)
    rel = str(p.resolve().relative_to(root)) if p.is_absolute() else str(p)
    amxd = _load_amxd(root)
    try:
        old = amxd.ROOT
        amxd.ROOT = root
        return amxd.expand_genexpr(rel, instance=instance)
    except SystemExit as e:
        raise GenError(str(e))
    finally:
        amxd.ROOT = old


# ================================================================ lexer
TOKEN = re.compile(r"""
    (?P<ws>\s+|//[^\n]*|/\*.*?\*/)
  | (?P<num>0[xX][0-9a-fA-F]+|(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?)
  | (?P<id>[A-Za-z_]\w*)
  | (?P<str>"[^"]*"|'[^']*')
  | (?P<op><=|>=|==|!=|&&|\|\||\^\^|<<|>>|[-+*/%]=|[-+*/%<>=!~&|^?:;,(){}.\[\]])
""", re.S | re.X)


def lex(text):
    """Token list [(kind, value, line)] with kinds num / id / str / op and a final eof."""
    toks, pos, line = [], 0, 1
    while pos < len(text):
        m = TOKEN.match(text, pos)
        if not m:
            raise GenError(f"line {line}: unexpected character {text[pos]!r}")
        kind, val = m.lastgroup, m.group()
        if kind != "ws":
            toks.append((kind, val, line))
        line += val.count("\n")
        pos = m.end()
    toks.append(("eof", "", line))
    return toks


# ================================================================ parser (AST = tuples; node[-1] is the line for statements)
DECL_TYPES = ("Param", "History", "Data", "Buffer", "Delay")
KEYWORDS = {"if", "else", "for", "while", "do", "return", "break", "continue"}
ASSIGN_OPS = ("=", "+=", "-=", "*=", "/=", "%=")
BIN_LEVELS = [("||",), ("^^",), ("&&",), ("|",), ("^",), ("&",), ("==", "!="), ("<", "<=", ">", ">="), ("<<", ">>"),
              ("+", "-"), ("*", "/", "%")]


class Parser:
    """Recursive-descent parser for GenExpr (grammar: the RNBO genexpr.pegjs shipped with Max)."""

    def __init__(self, text):
        """Set up the object (see the class doc)."""
        self.t = lex(text)
        self.i = 0

    # -- token helpers
    def peek(self, k=0):
        """Token `k` places ahead without consuming it."""
        return self.t[min(self.i + k, len(self.t) - 1)]

    def line(self):
        """Line number of the next token."""
        return self.peek()[2]

    def is_op(self, v, k=0):
        """True when token `k` ahead is the operator `v`."""
        t = self.peek(k)
        return t[0] == "op" and t[1] == v

    def take(self):
        """Consume and return the next token."""
        t = self.t[self.i]
        self.i += 1
        return t

    def expect(self, v):
        """Consume the operator `v` or raise a syntax error."""
        t = self.peek()
        if t[0] != "op" or t[1] != v:
            raise GenError(f"line {t[2]}: expected '{v}' but found '{t[1] or 'end of file'}'")
        return self.take()

    def ident(self):
        """Consume a plain name (not a keyword)."""
        t = self.peek()
        if t[0] != "id" or t[1] in KEYWORDS:
            raise GenError(f"line {t[2]}: expected a name but found '{t[1] or 'end of file'}'")
        return self.take()[1]

    # -- program
    def program(self):
        """Parse the whole text -> (functions, items); functions must come before every declaration / statement."""
        funcs, items = [], []
        while self.peek()[0] != "eof":
            if self.is_function_def():
                if items:
                    raise GenError(f"line {self.line()}: function definitions must come before every statement and declaration")
                funcs.append(self.function())
            else:
                items.append(self.item())
        if len(items) == 1 and items[0][0] == "expr" and items[0][1][0] != "assign":   # one bare expression = out1 = expr
            items = [("assign", ["out1"], "=", [items[0][1]], items[0][2])]
        return funcs, items

    def is_function_def(self):
        """name ( ... ) {  at the start of a top-level item (not a control keyword)."""
        t = self.peek()
        if t[0] != "id" or t[1] in KEYWORDS or t[1] in DECL_TYPES or not self.is_op("(", 1):
            return False
        depth, k = 0, 1
        while True:
            tk = self.peek(k)
            if tk[0] == "eof":
                return False
            if tk[0] == "op" and tk[1] == "(":
                depth += 1
            elif tk[0] == "op" and tk[1] == ")":
                depth -= 1
                if depth == 0:
                    break
            k += 1
        return self.is_op("{", k + 1)

    def function(self):
        """name(args) { statements } -> ('func', name, [(param, default_node|None)], body, line)."""
        line = self.line()
        name = self.ident()
        self.expect("(")
        params = []
        while not self.is_op(")"):
            p = self.ident()
            default = None
            if self.is_op("="):
                self.take()
                default = self.ternary()
            params.append((p, default))
            if self.is_op(","):
                self.take()
        self.expect(")")
        return ("func", name, params, self.block(), line)

    def item(self):
        """One top-level item: a declaration or a statement."""
        t = self.peek()
        if t[0] == "id" and t[1] in DECL_TYPES and self.peek(1)[0] == "id":
            return self.declaration()
        return self.statement()

    def declaration(self):
        """Type name(args), name2(args) ; -> ('decl', type, [(name, [(key, node)])], line)"""
        line = self.line()
        ty = self.take()[1]
        decls = []
        while True:
            name = self.ident()
            args = self.call_args() if self.is_op("(") else []
            decls.append((name, args))
            if self.is_op(","):
                self.take()
                continue
            break
        self.expect(";")
        return ("decl", ty, decls, line)

    # -- statements
    def block(self):
        """{ statements } -> ('block', [stmt], line)"""
        line = self.line()
        self.expect("{")
        body = []
        while not self.is_op("}"):
            if self.peek()[0] == "eof":
                raise GenError(f"line {line}: '{{' is never closed")
            body.append(self.statement())
        self.take()
        return ("block", body, line)

    def statement(self):
        """One statement (block, control flow, assignment or call)."""
        t = self.peek()
        line = t[2]
        if t[0] == "op" and t[1] == "{":
            return self.block()
        if t[0] == "op" and t[1] == ";":
            self.take()
            return ("block", [], line)
        if t[0] == "id" and t[1] in DECL_TYPES and self.peek(1)[0] == "id":
            raise GenError(f"line {line}: declarations ({t[1]}) are only allowed at the top level")
        if t[0] == "id" and t[1] in KEYWORDS:
            return self.keyword_statement(t[1], line)
        s = self.simple()
        if not (self.peek()[0] == "eof" and s[0] == "expr"):    # the last bare expression needs no ';'
            self.expect(";")
        return s

    def keyword_statement(self, kw, line):
        """if / while / do / for / break / continue / return."""
        self.take()
        if kw == "if":
            self.expect("(")
            c = self.ternary()
            self.expect(")")
            then = self.statement()
            other = None
            if self.peek()[:2] == ("id", "else"):
                self.take()
                other = self.statement()
            return ("if", c, then, other, line)
        if kw == "while":
            self.expect("(")
            c = self.ternary()
            self.expect(")")
            return ("while", c, self.statement(), line)
        if kw == "do":
            body = self.statement()
            if self.peek()[:2] != ("id", "while"):
                raise GenError(f"line {self.line()}: expected 'while' after do-block")
            self.take()
            self.expect("(")
            c = self.ternary()
            self.expect(")")
            self.expect(";")
            return ("dowhile", c, body, line)
        if kw == "for":
            self.expect("(")
            init = self.simple()
            self.expect(";")
            test = self.ternary()
            self.expect(";")
            update = None if self.is_op(")") else self.simple()
            self.expect(")")
            return ("for", init, test, update, self.statement(), line)
        if kw in ("break", "continue"):
            self.expect(";")
            return (kw, line)
        if kw == "return":
            vals = []
            if not self.is_op(";"):
                vals = self.expr_list()
            self.expect(";")
            return ("return", vals, line)
        raise GenError(f"line {line}: unexpected '{kw}'")

    def simple(self):
        """Assignment (`a, b op= e1, e2`) or an expression statement."""
        line = self.line()
        first = self.ternary()
        targets = [first]
        while self.is_op(","):
            self.take()
            targets.append(self.unary())
        t = self.peek()
        if t[0] == "op" and t[1] in ASSIGN_OPS:
            names = []
            for tg in targets:
                if tg[0] != "id":
                    raise GenError(f"line {line}: cannot assign to this expression")
                names.append(tg[1])
            self.take()
            return ("assign", names, t[1], self.expr_list(), line)
        if len(targets) > 1:
            raise GenError(f"line {line}: unexpected ','")
        return ("expr", first, line)

    def expr_list(self):
        """Comma separated expressions."""
        out = [self.ternary()]
        while self.is_op(","):
            self.take()
            out.append(self.ternary())
        return out

    # -- expressions
    def ternary(self):
        """cond ? a : b (right associative) or a plain binary expression."""
        c = self.binary(0)
        if self.is_op("?"):
            self.take()
            a = self.ternary()
            self.expect(":")
            b = self.ternary()
            return ("tern", c, a, b)
        return c

    def binary(self, level):
        """Binary operators of precedence level `level` and above (C order, see BIN_LEVELS)."""
        if level == len(BIN_LEVELS):
            return self.unary()
        left = self.binary(level + 1)
        while self.peek()[0] == "op" and self.peek()[1] in BIN_LEVELS[level]:
            op = self.take()[1]
            left = ("bin", op, left, self.binary(level + 1))
        return left

    def unary(self):
        """Prefix - ! ~."""
        t = self.peek()
        if t[0] == "op" and t[1] in ("-", "!", "~"):
            self.take()
            return ("un", t[1], self.unary())
        return self.postfix()

    def postfix(self):
        """Calls `f(...)` and method calls `d.read(...)` on a name."""
        node = self.primary()
        while True:
            if self.is_op("(") and node[0] == "id":
                node = ("call", node[1], self.call_args(), node[2])
            elif self.is_op(".") and node[0] == "id":
                self.take()
                meth = self.ident()
                if not self.is_op("("):
                    raise GenError(f"line {self.line()}: '{node[1]}.{meth}' is not supported (only method calls)")
                node = ("method", node[1], meth, self.call_args(), node[2])
            elif self.is_op("["):
                raise GenError(f"line {self.line()}: GenExpr has no array notation")
            else:
                return node

    def call_args(self):
        """( a, key = b, ... ) -> [(key|None, node)]"""
        self.expect("(")
        args = []
        while not self.is_op(")"):
            if self.peek()[0] == "id" and self.is_op("=", 1):
                key = self.take()[1]
                self.take()
                args.append((key, self.ternary()))
            else:
                args.append((None, self.ternary()))
            if self.is_op(","):
                self.take()
            elif not self.is_op(")"):
                raise GenError(f"line {self.line()}: expected ',' or ')' in the argument list")
        self.take()
        return args

    def primary(self):
        """Number, string, name or parenthesised expression."""
        t = self.peek()
        if t[0] == "num":
            self.take()
            return ("num", float(int(t[1], 16)) if t[1][:2] in ("0x", "0X") else float(t[1]))
        if t[0] == "str":
            self.take()
            return ("str", t[1][1:-1])
        if t[0] == "id" and t[1] not in KEYWORDS:
            self.take()
            if t[1] in ("true", "false"):
                return ("num", 1.0 if t[1] == "true" else 0.0)
            return ("id", t[1], t[2])
        if t[0] == "op" and t[1] == "(":
            self.take()
            e = self.ternary()
            self.expect(")")
            return e
        raise GenError(f"line {t[2]}: unexpected '{t[1] or 'end of file'}'")


# ================================================================ runtime helpers (the namespace the generated code runs in)
CONSTS = {"pi": math.pi, "twopi": 2 * math.pi, "halfpi": math.pi / 2, "invpi": 1 / math.pi, "e": math.e,
          "ln2": math.log(2), "ln10": math.log(10), "log2e": 1 / math.log(2), "log10e": 1 / math.log(10),
          "sqrt2": math.sqrt(2), "sqrt1_2": math.sqrt(0.5), "phi": (1 + math.sqrt(5)) / 2, "vectorsize": 64.0}


def _mod(a, b):
    """gen `%`: fmod, 0 for a zero divisor (safemod)."""
    return math.fmod(a, b) if b != 0 and a == a and b == b and abs(a) != math.inf else 0.0


def _bitop(op, a, b):
    """Bitwise operators on the integer parts of the operands."""
    a, b = int(a), int(b)
    return float(a & b if op == "&" else a | b if op == "|" else a ^ b if op == "^" else a << b if op == "<<" else a >> b)


def _bidx(i, n, mode):
    """Index `i` mapped into 0..n-1 by the bound mode (ignore / clamp / clip / wrap); -1 = out of range."""
    if i != i or n <= 0:
        return -1
    if mode == "ignore":
        return int(i) if 0 <= i < n else -1
    if mode in ("clamp", "clip"):
        return int(min(max(i, 0), n - 1))
    return int(math.floor(i)) % n


def _peek(dc, i, ch, bm, cm):
    """peek with channel / bound modes: value of channel `ch`, frame `i`, or 0.0 when out of range."""
    c = _bidx(ch, len(dc), cm)
    if c < 0:
        return 0.0
    k = _bidx(i, len(dc[c]), bm)
    return dc[c][k] if k >= 0 else 0.0


def _poke(dc, v, i, ch, bm, cm):
    """poke with channel / bound modes: nothing is written when the index is out of range."""
    c = _bidx(ch, len(dc), cm)
    if c >= 0:
        k = _bidx(i, len(dc[c]), bm)
        if k >= 0:
            dc[c][k] = v


def _dread(buf, t, n, size, lin):
    """Delay read: the value written n samples ago (n clamped to 0..size, linear interpolation unless `lin` is false)."""
    if n != n or n < 0.0:
        n = 0.0
    elif n > size:
        n = size
    k = int(n)
    f = n - k
    L = len(buf)
    a = buf[(t - k) % L]
    if f == 0.0 or not lin:
        return a
    return a + f * (buf[(t - k - 1) % L] - a)


# ---- math operators (C semantics for invalid arguments: NaN / inf instead of Python exceptions)
def _guard(f):
    """Wrap a math function: domain error -> NaN, overflow -> inf."""
    def g(*a):
        """Wrapped function (see the enclosing helper)."""
        try:
            return f(*a)
        except ValueError:
            return math.nan
        except OverflowError:
            return math.inf
    return g


def _log_of(f):
    """log-style function: 0 -> -inf, negative -> NaN."""
    def g(x):
        """Wrapped function (see the enclosing helper)."""
        if x == 0:
            return -math.inf
        return f(x) if x > 0 else math.nan
    return g


def _pow(a, b):
    """pow(a, b): NaN for a negative base with a fractional exponent, inf on overflow / 0 ** negative."""
    try:
        return math.pow(a, b)
    except ValueError:
        return math.nan
    except (OverflowError, ZeroDivisionError):
        return math.inf


def _wrap(x, lo=0.0, hi=1.0):
    """Wrap x into [lo, hi) (RNBO / gen formula)."""
    if lo == hi:
        return lo
    lo, hi = min(lo, hi), max(lo, hi)
    rng = hi - lo
    if lo <= x < hi:
        return x
    if rng <= 1e-9:
        return lo
    k = math.trunc((x - lo) / rng) - (1 if x < lo else 0)
    r = x - rng * k
    return r - rng if r >= hi else r


def _fold(x, lo=0.0, hi=1.0):
    """Reflect x back into [lo, hi]."""
    if lo == hi:
        return lo
    lo, hi = min(lo, hi), max(lo, hi)
    rng = hi - lo
    t = math.fmod(x - lo, 2 * rng)
    if t < 0:
        t += 2 * rng
    return lo + (2 * rng - t if t > rng else t)


def _scale(x, ilo=0.0, ihi=1.0, olo=0.0, ohi=1.0):
    """Linear map of [ilo, ihi] to [olo, ohi] (no clamping)."""
    return olo if ihi == ilo else olo + (x - ilo) / (ihi - ilo) * (ohi - olo)


def _round(x):
    """Round half away from zero."""
    return float(math.floor(x + 0.5)) if x >= 0 else -float(math.floor(-x + 0.5))


def _mtof(m, base=440.0):
    """MIDI note to Hz."""
    return base * 2.0 ** ((m - 69.0) / 12.0)


def _ftom(f, base=440.0):
    """Hz to MIDI note."""
    return 69.0 + 12.0 * math.log2(f / base) if f > 0 and base > 0 else -math.inf


# name -> (python callable or inline template with {0} {1} .., min args, max args, defaults of the optional arguments)
OPS = {
    "abs": (abs, 1, 1), "min": (min, 2, 2), "max": (max, 2, 2), "minimum": (min, 2, 2), "maximum": (max, 2, 2),
    "floor": (lambda x: float(math.floor(x)) if math.isfinite(x) else x, 1, 1),
    "ceil": (lambda x: float(math.ceil(x)) if math.isfinite(x) else x, 1, 1),
    "trunc": (lambda x: float(math.trunc(x)) if math.isfinite(x) else x, 1, 1),
    "round": (_round, 1, 1), "sign": (lambda x: -1.0 if x < 0 else (1.0 if x > 0 else x), 1, 1),
    "fract": (lambda x: math.modf(x)[0] if math.isfinite(x) else math.nan, 1, 1),
    "mod": (_mod, 2, 2), "neg": (lambda x: -x, 1, 1), "absdiff": (lambda a, b: abs(a - b), 2, 2),
    "clamp": (lambda x, lo=0.0, hi=1.0: hi if x > hi else (lo if x < lo else x), 1, 3),
    "clip": (lambda x, lo=0.0, hi=1.0: hi if x > hi else (lo if x < lo else x), 1, 3),
    "mix": (lambda a, b, t: a + t * (b - a), 3, 3), "scale": (_scale, 1, 6), "wrap": (_wrap, 1, 3), "fold": (_fold, 1, 3),
    "step": (lambda a, b: 1.0 if b >= a else 0.0, 2, 2),
    "pow": (_pow, 2, 2), "sqrt": (_guard(math.sqrt), 1, 1), "exp": (_guard(math.exp), 1, 1),
    "exp2": (_guard(lambda x: 2.0 ** x), 1, 1), "log": (_log_of(math.log), 1, 1), "ln": (_log_of(math.log), 1, 1),
    "log10": (_log_of(math.log10), 1, 1), "log2": (_log_of(math.log2), 1, 1), "hypot": (math.hypot, 2, 2),
    "sin": (_guard(math.sin), 1, 1), "cos": (_guard(math.cos), 1, 1), "tan": (_guard(math.tan), 1, 1),
    "asin": (_guard(math.asin), 1, 1), "acos": (_guard(math.acos), 1, 1), "atan": (_guard(math.atan), 1, 1),
    "atan2": (math.atan2, 2, 2), "sinh": (_guard(math.sinh), 1, 1), "cosh": (_guard(math.cosh), 1, 1),
    "tanh": (math.tanh, 1, 1), "asinh": (math.asinh, 1, 1), "acosh": (_guard(math.acosh), 1, 1), "atanh": (_guard(math.atanh), 1, 1),
    "degtorad": (lambda x: x * math.pi / 180.0, 1, 1), "radtodeg": (lambda x: x * 180.0 / math.pi, 1, 1),
    "dbtoa": (_guard(lambda db: 10.0 ** (db / 20.0)), 1, 1),
    "atodb": (lambda a: -math.inf if a == 0 else (20.0 * math.log10(a) if a > 0 else math.nan), 1, 1),
    "mtof": (_mtof, 1, 2), "ftom": (_ftom, 1, 2),
    "isnan": (lambda x: 1.0 if x != x else 0.0, 1, 1), "fixnan": (lambda x: 0.0 if x != x else x, 1, 1),
    "isdenorm": (lambda x: 1.0 if x != 0 and abs(x) < 2.2250738585072014e-308 else 0.0, 1, 1),
    "fixdenorm": (lambda x: 0.0 if abs(x) < 2.2250738585072014e-308 else x, 1, 1),
    "phasewrap": (lambda x: _wrap(x, -math.pi, math.pi), 1, 1),
    "mstosamps": ("({0} * 0.001 * samplerate)", 1, 1), "sampstoms": ("({0} * 1000.0 / samplerate)", 1, 1),
}
RT_OPS = {f"_op_{k}": v[0] for k, v in OPS.items() if callable(v[0])}

LOOP_BAIL = 100000                 # gen~ limit per loop run (genlib GENLIB_LOOPCOUNT_BAIL)
RT = {**RT_OPS, "_bidx": _bidx, "_peek": _peek, "_poke": _poke, "_dread": _dread, "_mod": _mod, "_bitop": _bitop, "math": math, "GenError": GenError, "_LOOPS": range(LOOP_BAIL)}


# ================================================================ translator (GenExpr AST -> Python source)
class Scope:
    """Names of one GenExpr block (a function body, the main body or an if / for / while block)."""

    def __init__(self, parent, kind):
        """Set up the object (see the class doc)."""
        self.parent, self.kind, self.names = parent, kind, set()

    def defined(self, name):
        """True when `name` is assigned in this block or an enclosing one."""
        s = self
        while s:
            if name in s.names:
                return True
            s = s.parent
        return False

    def root_kind(self):
        """Kind of the outermost scope (main / func / const)."""
        s = self
        while s.parent:
            s = s.parent
        return s.kind


class Translator:
    """Turns the parsed program into the Python source of `_run` (the sample loop) and one `f_<name>` per user function."""

    def __init__(self, funcs, items, lenient=False):
        """Set up the object (see the class doc)."""
        self.funcs_ast, self.items = funcs, items
        self.lenient = lenient    # part mode: names the part expects from its host file are assumed to exist
        self.decls = {}           # name -> (kind, args)  kinds: Param History Data Buffer Delay
        self.funcs = {}           # name -> (required args, args, return values)
        self.lines = []
        self.ntmp = 0
        self.nchg = 0             # number of change() call sites (one hidden History each)
        self.used_in, self.used_out = set(), set()
        self.loops = []           # innermost loop first: callable(indent) emitting the code `continue` must run first
        self.loop_n = 0           # running number: one iteration counter per loop (runaway guard, LOOP_BAIL)
        self.cur_arity = None     # return-value count of the function being translated (None in the main body)
        self.depth = 0            # nesting of expression translation (0 = outermost expression, linted)

    # -- output helpers
    def emit(self, ind, text):
        """Append one Python line at indent level `ind`."""
        self.lines.append("    " * ind + text)

    def tmp(self):
        """A fresh temporary variable name for a walrus assignment."""
        self.ntmp += 1
        return f"_t{self.ntmp}"

    # -- names
    def read_id(self, name, line, scope):
        """Python expression for reading the GenExpr name `name`."""
        if scope.root_kind() == "main" and name in self.decls:
            kind = self.decls[name][0]
            if kind == "Param":
                return f"p_{name}"
            if kind == "History":
                return f"h_{name}"
            raise GenError(f"line {line}: {kind} '{name}' cannot be read as a value (use peek / dim / channels / read)")
        if scope.defined(name):
            return f"v_{name}"
        m = re.fullmatch(r"in(\d*)", name)
        if m and scope.root_kind() == "main":
            k = int(m.group(1) or 1)
            self.used_in.add(k)
            return f"in{k}"
        m = re.fullmatch(r"out(\d*)", name)
        if m and scope.root_kind() == "main":
            k = int(m.group(1) or 1)
            self.used_out.add(k)
            return f"out{k}"
        if name == "samplerate":
            return "samplerate"
        if name in CONSTS:
            return repr(CONSTS[name])
        if self.lenient:
            return f"v_{name}"
        raise GenError(f"line {line}: variable '{name}' is not defined (a variable first assigned inside a block is local to it)")

    def write_id(self, name, line, scope, compound):
        """Python name to assign to; a new plain variable is defined in the current block."""
        if scope.root_kind() == "main" and name in self.decls:
            kind = self.decls[name][0]
            if kind == "History":
                return f"h_{name}"
            raise GenError(f"line {line}: cannot assign to {kind} '{name}'")
        if scope.defined(name):
            return f"v_{name}"
        m = re.fullmatch(r"out(\d*)", name)
        if m and scope.root_kind() == "main":
            k = int(m.group(1) or 1)
            self.used_out.add(k)
            return f"out{k}"
        if re.fullmatch(r"in\d*", name) or name == "samplerate" or name in CONSTS:
            raise GenError(f"line {line}: cannot assign to the constant / input '{name}'")
        if compound:
            raise GenError(f"line {line}: variable '{name}' is not defined (compound assignment reads it first)")
        scope.names.add(name)
        return f"v_{name}"

    # -- expressions
    def num(self, v):
        """Python literal of a number (always a float)."""
        return repr(float(v))

    def ex(self, n, scope):
        """Python expression (a float) for an AST expression (an outermost expression also gets the Live compile-rule lint)."""
        return self.guarded(n, lambda: self.ex_raw(n, scope))

    def guarded(self, n, make):
        """Run `make()` for expression `n`; when `n` is outermost (not part of a larger expression) lint it first."""
        if self.depth == 0:
            self.lint_expr(n)
        self.depth += 1
        try:
            return make()
        finally:
            self.depth -= 1

    @staticmethod
    def calls_in(n):
        """Every call node ("call", name, args, line) inside an AST node (the node itself included)."""
        if isinstance(n, tuple):
            if n and n[0] == "call":
                yield n
            for x in n:
                yield from Translator.calls_in(x)
        elif isinstance(n, list):
            for x in n:
                yield from Translator.calls_in(x)

    def lint_expr(self, n):
        """gen~ in Live fails ("variable peek_NNNN is not defined") on a peek() inside a user-function argument and on a
        user-function call that shares one expression with a peek(); both are rejected here. Safe form: read the peek into a
        variable, then call the function with plain variables in its own statement."""
        calls = list(self.calls_in(n))
        users = [c for c in calls if c[1] in self.funcs]
        for c in users:
            for a in c[2]:
                if any(x[1] == "peek" for x in self.calls_in(a[1])):
                    raise GenError(f"line {c[3]}: peek() in the argument of {c[1]}() breaks the gen~ compile in Live; "
                                   f"read it into a variable first")
        if users and any(c[1] == "peek" for c in calls):
            raise GenError(f"line {users[0][3]}: call of {users[0][1]}() and peek() in the same expression break the gen~ "
                           f"compile in Live; use separate statements")

    def ex_raw(self, n, scope):
        """Python expression (a float) for an AST expression."""
        k = n[0]
        if k == "num":
            return self.num(n[1])
        if k == "str":
            raise GenError("a string is only allowed as an attribute / argument of Buffer, peek, poke, read")
        if k == "id":
            return self.read_id(n[1], n[2], scope)
        if k == "un":
            if n[1] == "-":
                return f"(-{self.ex(n[2], scope)})"
            if n[1] == "!":
                return f"(0.0 if {self.cond(n[2], scope)} else 1.0)"
            return f"float(~int({self.ex(n[2], scope)}))"
        if k == "tern":
            return f"({self.ex(n[2], scope)} if {self.cond(n[1], scope)} else {self.ex(n[3], scope)})"
        if k == "bin":
            return self.binex(n, scope)
        if k == "call":
            return self.call(n, scope)
        if k == "method":
            return self.method(n, scope)
        raise GenError(f"unsupported expression {k}")

    def binex(self, n, scope):
        """Python expression of a binary operation (comparisons and logic give 1.0 / 0.0)."""
        op = n[1]
        if op in ("==", "!=", "<", "<=", ">", ">=", "&&", "||", "^^"):
            return f"(1.0 if {self.cond(n, scope)} else 0.0)"
        a, b = self.ex(n[2], scope), self.ex(n[3], scope)
        if op in ("+", "-", "*"):
            return f"({a} {op} {b})"
        if op == "/":
            if n[3][0] == "num" and n[3][1] != 0:
                return f"({a} / {b})"
            t = self.tmp()
            return f"({a} / {t} if ({t} := {b}) else 0.0)"
        if op == "%":
            return f"_mod({a}, {b})"
        return f"_bitop({op!r}, {a}, {b})"

    def cond(self, n, scope):
        """Python bool expression for a GenExpr condition (nonzero = true); an outermost condition is linted like ex()."""
        return self.guarded(n, lambda: self.cond_raw(n, scope))

    def cond_raw(self, n, scope):
        """Python bool expression for a GenExpr condition (nonzero = true)."""
        if n[0] == "bin" and n[1] in ("==", "!=", "<", "<=", ">", ">="):
            return f"({self.ex(n[2], scope)} {n[1]} {self.ex(n[3], scope)})"
        if n[0] == "bin" and n[1] in ("&&", "||"):
            return f"({self.cond(n[2], scope)} {'and' if n[1] == '&&' else 'or'} {self.cond(n[3], scope)})"
        if n[0] == "bin" and n[1] == "^^":
            return f"({self.cond(n[2], scope)} != {self.cond(n[3], scope)})"
        if n[0] == "un" and n[1] == "!":
            return f"(not {self.cond(n[2], scope)})"
        if n[0] == "num":
            return "True" if n[1] != 0 else "False"
        return f"({self.ex(n, scope)} != 0.0)"

    def user_call(self, n, scope, expand=False):
        """Call of a user function; single value unless `expand` (then the Python tuple of all return values)."""
        name, args, line = n[1], n[2], n[3]
        need, total, nret = self.funcs[name]
        if any(a[0] for a in args) or not need <= len(args) <= total:
            raise GenError(f"line {line}: wrong number of arguments for {name}() (takes {need}..{total})")
        text = f"f_{name}({', '.join(self.ex(a[1], scope) for a in args)})"
        return text if (expand or nret == 1) else text + "[0]"

    def call(self, n, scope):
        """Python expression of a function call: user function or built-in."""
        name, line = n[1], n[3]
        if name in self.funcs:
            return self.user_call(n, scope)
        return self.builtin(n, scope)

    STORE_ATTRS = ("boundmode", "channelmode", "index")
    BOUND_MODES = ("ignore", "clamp", "clip", "wrap")

    def store(self, n, scope, kinds):
        """Name of the Data / Buffer a peek / poke / dim / channels call refers to (first argument)."""
        a = n[2]
        if self.lenient and a and a[0][1][0] == "id" and a[0][1][1] not in self.decls:
            self.decls[a[0][1][1]] = ("Data", {"size": "1.0", "channels": "1.0"})
        if not a or a[0][0] is not None or a[0][1][0] != "id" or scope.root_kind() != "main" or self.decls.get(a[0][1][1], ("",))[0] not in kinds:
            raise GenError(f"line {n[3]}: {n[1]}() needs the name of a {' / '.join(kinds)} declared in the main body as first argument")
        return a[0][1][1]

    def attrs(self, n):
        """Constant string attributes (boundmode= ...) of a peek / poke call -> (boundmode, channelmode)."""
        out = {"boundmode": "ignore", "channelmode": "ignore"}
        for key, node in n[2]:
            if key is None:
                continue
            if key not in self.STORE_ATTRS or node[0] != "str":
                raise GenError(f"line {n[3]}: {n[1]}() attribute '{key}' is not supported")
            if key == "index":
                if node[1] != "samples":
                    raise GenError(f"line {n[3]}: {n[1]}() index mode '{node[1]}' is not supported (samples only)")
                continue
            if node[1] not in self.BOUND_MODES:
                raise GenError(f"line {n[3]}: {key} '{node[1]}' is not supported ({', '.join(self.BOUND_MODES)})")
            out[key] = node[1]
        return out["boundmode"], out["channelmode"]

    def store_args(self, n, scope, count):
        """Positional arguments after the store name, as Python text (exactly `count`, the channel optional = None)."""
        pos = [a[1] for a in n[2][1:] if a[0] is None]
        if not count[0] <= len(pos) <= count[1]:
            raise GenError(f"line {n[3]}: wrong number of arguments for {n[1]}()")
        return [self.ex(p, scope) for p in pos], pos

    def builtin(self, n, scope):
        """Python expression of a built-in operator / peek / dim / channels call."""
        name, line = n[1], n[3]
        if name in ("dim", "channels"):
            st = self.store(n, scope, ("Data", "Buffer"))
            return f"float(dn_{st})" if name == "dim" else f"float(len(dc_{st}))"
        if name == "peek":
            st = self.store(n, scope, ("Data", "Buffer"))
            (idx, *ch), pos = self.store_args(n, scope, (1, 2))
            bm, cm = self.attrs(n)
            if (not ch or pos[1] == ("num", 0.0)) and bm == "ignore" and cm == "ignore":
                t = self.tmp()
                return f"(d0_{st}[int({t})] if 0 <= ({t} := {idx}) < dn_{st} else 0.0)"
            return f"_peek(dc_{st}, {idx}, {ch[0] if ch else '0.0'}, {bm!r}, {cm!r})"
        if name == "change":
            return self.change(n, scope)
        if name == "poke":
            raise GenError(f"line {line}: poke() is a statement, not a value")
        if name in OPS:
            fn, lo, hi = OPS[name]
            args = n[2]
            if any(a[0] for a in args) or not lo <= len(args) <= hi:
                raise GenError(f"line {line}: wrong number of arguments for {name}() ({lo}..{hi})")
            if name == "scale" and len(args) == 6:
                raise GenError(f"line {line}: scale() with an exponential curve is not supported")
            vals = [self.ex(a[1], scope) for a in args]
            return fn.format(*vals) if isinstance(fn, str) else f"_op_{name}({', '.join(vals)})"
        if self.lenient and not any(name.startswith(x) for x in ("fast", "noise", "smoothstep")):
            return f"f_{name}({', '.join(self.ex(a[1], scope) for a in n[2])})"     # function defined in the host file
        raise GenError(f"line {line}: unknown or unsupported function '{name}'")

    def change(self, n, scope):
        """Python expression of change(x): sign of x - previous x, with a hidden History of its own for this call site."""
        args, line = n[2], n[3]
        if len(args) != 1 or args[0][0] is not None:
            raise GenError(f"line {line}: change() takes exactly one value (attributes are not supported)")
        if scope.root_kind() != "main":
            raise GenError(f"line {line}: change() is only supported in the main body")
        value = self.ex(args[0][1], scope)
        self.nchg += 1
        state, t = f"_chg{self.nchg}", self.tmp()
        self.decls[state] = ("History", {"init": "0.0"})
        return f"((float(({t} := {value}) > h_{state}) - float({t} < h_{state})), (h_{state} := {t}))[0]"

    def method(self, n, scope):
        """Python expression of `delay.read(...)`."""
        name, meth, args, line = n[1], n[2], n[3], n[4]
        if self.lenient and name not in self.decls:
            self.decls[name] = ("Delay", {"size": "1.0"})
        if scope.root_kind() != "main" or self.decls.get(name, ("",))[0] != "Delay":
            raise GenError(f"line {line}: '{name}.{meth}()' needs a Delay declared in the main body")
        if meth != "read":
            raise GenError(f"line {line}: {name}.{meth}() is a statement, not a value" if meth == "write"
                           else f"line {line}: unsupported Delay method '{meth}'")
        if not 1 <= len(args) <= 2 or any(a[0] for a in args):
            raise GenError(f"line {line}: {name}.read() takes the delay time and an optional interpolation name")
        lin = True
        if len(args) == 2:
            if args[1][1][0] != "str" or args[1][1][1] not in ("none", "step", "linear"):
                raise GenError(f"line {line}: Delay interpolation must be \"none\", \"step\" or \"linear\"")
            lin = args[1][1][1] == "linear"
        return f"_dread(dl_{name}, dt_{name}, {self.ex(args[0][1], scope)}, ds_{name}, {lin})"

    # -- statements
    def body(self, s, scope, ind):
        """Emit a statement / block as an indented body in a new child scope."""
        child = Scope(scope, "block")
        before = len(self.lines)
        for x in (s[1] if s[0] == "block" else [s]):
            self.st(x, child, ind)
        if len(self.lines) == before:
            self.emit(ind, "pass")


    def loop_head(self, ind, cond):
        """Emit the head of one loop run: Python counts the iterations itself (for over range(LOOP_BAIL)), cheaper
        than a counter in the body. `cond` = Python condition checked before each iteration (None = do-while)."""
        self.loop_n += 1
        self.emit(ind, f"for _lc{self.loop_n} in _LOOPS:")
        if cond is not None:
            self.emit(ind + 1, f"if not {cond}: break")

    def loop_tail(self, ind, cond, line):
        """Emit the else branch reached after LOOP_BAIL iterations without a break: if the loop would go on, gen~
        aborts audio processing ("Too many iterations (runaway loop?)"); the runner raises GenError instead of hanging."""
        self.emit(ind, "else:")
        self.emit(ind + 1, f"if {cond}: raise GenError('line {line}: too many iterations (runaway loop?)')")

    def st(self, s, scope, ind):
        """Emit the Python lines of one statement."""
        k = s[0]
        if k == "assign":
            self.assign(s, scope, ind)
        elif k == "expr":
            self.expr_stmt(s, scope, ind)
        elif k == "block":
            self.body(s, scope, ind) if s[1] else None
        elif k == "if":
            self.emit(ind, f"if {self.cond(s[1], scope)}:")
            self.body(s[2], scope, ind + 1)
            if s[3] is not None:
                self.emit(ind, "else:")
                self.body(s[3], scope, ind + 1)
        elif k == "while":
            c = self.cond(s[1], scope)
            self.loop_head(ind, c)
            self.loops.insert(0, lambda i: None)
            self.body(s[2], scope, ind + 1)
            self.loops.pop(0)
            self.loop_tail(ind, c, s[-1])
        elif k == "dowhile":
            self.loop_head(ind, None)
            self.loops.insert(0, lambda i, c=s[1]: self.emit(i, f"if not {self.cond(c, scope)}: break"))
            self.body(s[2], scope, ind + 1)
            self.loops.pop(0)
            self.emit(ind + 1, f"if not {self.cond(s[1], scope)}: break")
            self.loop_tail(ind, "True", s[-1])
        elif k == "for":
            inner = Scope(scope, "block")
            self.st(s[1], inner, ind)
            c = self.cond(s[2], inner)
            self.loop_head(ind, c)
            upd = s[3]
            self.loops.insert(0, (lambda i: self.st(upd, inner, i)) if upd else (lambda i: None))
            self.body(s[4], inner, ind + 1)
            self.loops.pop(0)
            if upd:
                self.st(upd, inner, ind + 1)
            self.loop_tail(ind, c, s[-1])
        elif k in ("break", "continue"):
            if not self.loops:
                raise GenError(f"line {s[1]}: '{k}' outside a loop")
            if k == "continue":
                self.loops[0](ind)
            self.emit(ind, k)
        elif k == "return":
            self.ret(s, scope, ind)
        elif k == "decl":
            raise GenError(f"line {s[3]}: declarations are only allowed at the top level")
        else:
            raise GenError(f"unsupported statement {k}")

    def ret(self, s, scope, ind):
        """Emit a `return` of the current function (all returns must give the same number of values)."""
        if self.cur_arity is None:
            raise GenError(f"line {s[2]}: 'return' outside a function")
        vals = [self.ex(v, scope) for v in s[1]] or ["0.0"]
        if self.cur_arity == -1:
            self.cur_arity = len(vals)
        elif self.cur_arity != len(vals):
            raise GenError(f"line {s[2]}: all returns of a function must give the same number of values")
        self.emit(ind, "return " + (vals[0] if len(vals) == 1 else "(" + ", ".join(vals) + ")"))

    def multi_arity(self, e):
        """Return-value count when `e` is a call of a user function with several results, else 1."""
        return self.funcs[e[1]][2] if e[0] == "call" and e[1] in self.funcs else 1

    def assign(self, s, scope, ind):
        """Emit an assignment (single, compound or a list `a, b = f(x)`)."""
        names, op, rhs, line = s[1], s[2], s[3], s[4]
        if op != "=":
            if len(names) != 1 or len(rhs) != 1:
                raise GenError(f"line {line}: '{op}' takes one variable and one value")
            self.read_id(names[0], line, scope)       # compound assignment reads the target (must exist)
            rhs = [("bin", op[0], ("id", names[0], line), rhs[0])]
        last = rhs[-1]
        arity = self.multi_arity(last)
        if arity > 1 and len(names) > 1:
            head = [self.ex(e, scope) for e in rhs[:-1]]
            tup = "(" + "".join(h + ", " for h in head) + "*" + self.user_call(last, scope, True) + ", " + "0.0, " * len(names) + ")"
            vals = None
            code = f"{tup}[:{len(names)}]"
        else:
            vals = [self.ex(e, scope) for e in rhs][:len(names)]
            vals += ["0.0"] * (len(names) - len(vals))
        targets = [self.write_id(nm, line, scope, op != "=") for nm in names]
        if vals is None:
            self.emit(ind, f"{', '.join(targets)}, = {code}" if len(targets) == 1 else f"{', '.join(targets)} = {code}")
        else:
            self.emit(ind, f"{', '.join(targets)} = {', '.join(vals)}")

    def expr_stmt(self, s, scope, ind):
        """Statements that are calls with an effect: poke(...) and delay.write(x)."""
        e, line = s[1], s[2]
        if self.lenient and e[0] == "method" and e[1] not in self.decls:
            self.decls[e[1]] = ("Delay", {"size": "1.0"})
        if e[0] == "call" and e[1] == "poke":
            st = self.store(e, scope, ("Data", "Buffer"))
            (val, idx, *ch), pos = self.store_args(e, scope, (2, 3))
            bm, cm = self.attrs(e)
            if (not ch or pos[2] == ("num", 0.0)) and bm == "ignore" and cm == "ignore":
                t = self.tmp()
                self.emit(ind, f"if 0 <= ({t} := {idx}) < dn_{st}:")
                self.emit(ind + 1, f"d0_{st}[int({t})] = {val}")
            else:
                self.emit(ind, f"_poke(dc_{st}, {val}, {idx}, {ch[0] if ch else '0.0'}, {bm!r}, {cm!r})")
            return
        if e[0] == "method" and e[2] == "write":
            name = e[1]
            if scope.root_kind() != "main" or self.decls.get(name, ("",))[0] != "Delay" or len(e[3]) != 1:
                raise GenError(f"line {line}: '{name}.write(x)' needs a Delay declared in the main body")
            self.emit(ind, f"dl_{name}[dt_{name}] = {self.ex(e[3][0][1], scope)}")
            return
        raise GenError(f"line {line}: this expression statement has no effect")

    # -- functions and the whole program
    def function(self, f):
        """Emit `def f_<name>` for a GenExpr function; its scope sees only arguments, locals and constants."""
        _, name, params, body, line = f
        if name in self.funcs:
            raise GenError(f"line {line}: function '{name}' is defined twice")
        scope = Scope(None, "func")
        cscope = Scope(None, "const")
        head, required = [], 0
        for p, default in params:
            # gen~ in Live reads such a name as the built-in constant, not as the argument (measured)
            if p in CONSTS or p == "samplerate" or re.fullmatch(r"(in|out)\d*", p):
                raise GenError(f"line {line}: function '{name}': argument '{p}' has the name of a gen~ constant / input "
                               "(gen~ uses the constant, not the argument): rename it")
            if default is None:
                required += 1
            elif required != len(head):
                pass
            head.append(f"v_{p}" if default is None else f"v_{p}={self.ex(default, cscope)}")
            scope.names.add(p)
        self.emit(0, f"def f_{name}({', '.join(head)}):")
        self.cur_arity = -1
        n0 = len(self.lines)
        for x in body[1]:
            self.st(x, scope, 1)
        arity = 1 if self.cur_arity == -1 else self.cur_arity
        self.emit(1, "return " + ("0.0" if arity == 1 else "(" + "0.0, " * arity + ")"))
        self.cur_arity = None
        self.funcs[name] = (required, len(params), arity)

    PARAM_KEYS = ("default", "min", "max")

    def declare(self, d):
        """Register `Type name(args), ...`; argument expressions are kept as Python text and evaluated when a program is made."""
        _, ty, decls, line = d
        cscope = Scope(None, "const")
        for name, args in decls:
            if name in self.decls or name in self.funcs:
                raise GenError(f"line {line}: '{name}' is declared twice")
            pos = [self.ex(a[1], cscope) for a in args if a[0] is None and a[1][0] != "str"]
            strs = [a[1][1] for a in args if a[0] is None and a[1][0] == "str"]
            named = {a[0]: self.ex(a[1], cscope) for a in args if a[0] is not None}
            if ty == "Param":
                bad = [k for k in named if k not in self.PARAM_KEYS]
                if bad:
                    raise GenError(f"line {line}: Param attribute '{bad[0]}' is not supported (default, min, max)")
                info = {"default": named.get("default", pos[0] if pos else "0.0"), "min": named.get("min"), "max": named.get("max")}
            elif ty == "History":
                info = {"init": pos[0] if pos else "0.0"}
            elif ty == "Data":
                info = {"size": pos[0] if pos else "512.0", "channels": pos[1] if len(pos) > 1 else "1.0"}
            elif ty == "Buffer":
                info = {"buffername": strs[0] if strs else name}
            elif ty == "Delay":
                info = {"size": pos[0] if pos else "samplerate"}
            else:
                raise GenError(f"line {line}: declaration {ty} is not supported")
            if named and ty != "Param":
                raise GenError(f"line {line}: {ty} attribute '{next(iter(named))}' is not supported")
            self.decls[name] = (ty, info)

    def translate(self):
        """Python source of the whole program: user functions, then `_run(n, ins, outs, P, H, D, DL)`."""
        for f in self.funcs_ast:
            self.function(f)
        for it in self.items:
            if it[0] == "decl":
                self.declare(it)
        main = Scope(None, "main")
        saved, self.lines = self.lines, []
        for it in self.items:
            if it[0] != "decl":
                self.st(it, main, 2)
        body, self.lines = self.lines, saved
        self.emit(0, "def _run(n, ins, outs, P, H, D, DL):")
        self.emit(1, "samplerate = SR")
        self.prologue()
        nin, nout = max(self.used_in, default=0), max(self.used_out, default=0)
        for k in range(1, nin + 1):
            self.emit(1, f"_in{k} = ins[{k - 1}]")
        for k in range(1, nout + 1):
            self.emit(1, f"_out{k} = outs[{k - 1}]")
        self.emit(1, "for _i in range(n):")
        self.emit(2, "pass")
        for k in range(1, nin + 1):
            self.emit(2, f"in{k} = _in{k}[_i]")
        for k in range(1, nout + 1):
            self.emit(2, f"out{k} = 0.0")
        self.lines.extend(body)
        self.epilogue_sample()
        for k in range(1, nout + 1):
            self.emit(2, f"_out{k}[_i] = out{k}")
        self.epilogue()
        self.nin, self.nout = nin, nout
        return "\n".join(self.lines) + "\n"

    def prologue(self):
        """Lines loading the persistent state (Param / History / Data / Buffer / Delay) into locals."""
        for name, (ty, _) in self.decls.items():
            if ty == "Param":
                self.emit(1, f"p_{name} = P[{name!r}]")
            elif ty == "History":
                self.emit(1, f"h_{name} = H[{name!r}]")
            elif ty in ("Data", "Buffer"):
                self.emit(1, f"dc_{name} = D[{name!r}]; d0_{name} = dc_{name}[0] if dc_{name} else []; dn_{name} = len(d0_{name})")
            elif ty == "Delay":
                self.emit(1, f"dl_{name}, dt_{name}, ds_{name} = DL[{name!r}]; dL_{name} = len(dl_{name})")

    def epilogue_sample(self):
        """Lines run at the end of every sample: every Delay advances one sample."""
        for name, (ty, _) in self.decls.items():
            if ty == "Delay":
                self.emit(2, f"dt_{name} = (dt_{name} + 1) % dL_{name}")

    def epilogue(self):
        """Lines storing the History values and Delay positions back after the run."""
        for name, (ty, _) in self.decls.items():
            if ty == "History":
                self.emit(1, f"H[{name!r}] = h_{name}")
            elif ty == "Delay":
                self.emit(1, f"DL[{name!r}][1] = dt_{name}")


# ================================================================ the program object
class GenProgram:
    """A translated GenExpr program with its state (Params, Histories, Data, Buffers, Delays)."""

    def __init__(self, text, samplerate=48000, label="<source>", part=False):
        """Set up the object (see the class doc)."""
        self.sr = float(samplerate)
        self.label = label
        funcs, items = Parser(text).program()
        self.tr = Translator(funcs, items, part)
        self.py_source = self.tr.translate()
        self.ns = dict(RT)
        self.ns["SR"] = self.ns["samplerate"] = self.sr
        exec(compile(self.py_source, f"<genexpr {label}>", "exec"), self.ns)
        self.init_state()

    @classmethod
    def from_source(cls, text, samplerate=48000):
        """Program from GenExpr text that has no `// @include` lines."""
        return cls(text, samplerate)

    @classmethod
    def from_file(cls, path, root=None, instance="main", samplerate=48000, part=False):
        """Program from a project .genexpr file (path relative to `root`), includes expanded as `instance`.
        part=True: the file is a gen/lib part, names it expects from its host file count as defined (syntax check only)."""
        return cls(expand_file(path, root, instance), samplerate, str(path), part)

    def init_state(self):
        """Fresh persistent state (called by the constructor; also resets a used program)."""
        self.P, self.H, self.D, self.DL = {}, {}, {}, {}
        self.limits = {}
        env = {"samplerate": self.sr}
        ev = lambda text: None if text is None else eval(text, {"__builtins__": {}}, env)
        for name, (ty, info) in self.tr.decls.items():
            if ty == "Param":
                self.limits[name] = (ev(info["min"]), ev(info["max"]))
                self.P[name] = self.clamp_param(name, ev(info["default"]))
            elif ty == "History":
                self.H[name] = float(ev(info["init"]))
            elif ty == "Data":
                self.D[name] = [[0.0] * max(1, int(ev(info["size"]))) for _ in range(max(1, int(ev(info["channels"]))))]
            elif ty == "Buffer":
                self.D[name] = []
            elif ty == "Delay":
                size = max(1, int(ev(info["size"])))
                self.DL[name] = [[0.0] * (size + 2), 0, float(size)]

    def clamp_param(self, name, v):
        """Param value limited to the declared min / max."""
        lo, hi = self.limits[name]
        v = float(v)
        return min(max(v, lo), hi) if lo is not None and hi is not None else max(v, lo) if lo is not None else min(v, hi) if hi is not None else v

    def set_param(self, name, v):
        """Set a Param by name (takes effect with the next run())."""
        if name not in self.P:
            raise GenError(f"no Param '{name}'")
        self.P[name] = self.clamp_param(name, v)

    def history(self, name):
        """Current value of a History (for tests)."""
        return self.H[name]

    def data(self, name, ch=0):
        """The live list of channel `ch` of a Data (or registered Buffer); writes by a test are seen by the program."""
        if name not in self.D:
            raise GenError(f"no Data / Buffer '{name}'")
        return self.D[name][ch]

    buffer = data

    def set_buffer(self, name, frames, channels=None):
        """Register / replace a Buffer: `frames` = list of samples (1 channel) or a list of per-channel lists."""
        if self.tr.decls.get(name, ("",))[0] != "Buffer":
            raise GenError(f"no Buffer '{name}'")
        chs = frames if frames and isinstance(frames[0], (list, tuple)) else [frames]
        self.D[name] = [[float(v) for v in c] for c in chs]

    def run(self, inputs, n=None):
        """Process `n` samples (default: the input length); inputs = list of per-channel sample lists.
        Returns the list of per-channel output lists (one per out<N> used by the code)."""
        if n is None:
            if not inputs:
                raise GenError("run() needs n when there are no inputs")
            n = len(inputs[0])
        ins = []
        for k in range(self.tr.nin):
            ch = list(inputs[k]) if k < len(inputs) else [0.0] * n
            if len(ch) < n:
                raise GenError(f"input {k + 1} has {len(ch)} samples, need {n}")
            ins.append([float(v) for v in ch])
        outs = [[0.0] * n for _ in range(self.tr.nout)]
        self.ns["_run"](n, ins, outs, self.P, self.H, self.D, self.DL)
        return outs

    def call(self, name, *args):
        """Call a top-level GenExpr function; returns a float (one return value) or a tuple."""
        fn = self.ns.get(f"f_{name}")
        if fn is None:
            raise GenError(f"no function '{name}'")
        try:
            return fn(*[float(a) for a in args])
        except TypeError as e:
            raise GenError(f"{name}(): {e}")


# ================================================================ command line
def main(argv):
    """`genexpr_run.py FILE --check [--part] [--root=DIR] [--instance=NAME] [--dump]`: parse + translate a gen~ file (a lint);
    --part = a gen/lib part that expects names from its host file."""
    args = [a for a in argv if not a.startswith("--")]
    opt = {a.split("=")[0]: (a.split("=", 1)[1] if "=" in a else True) for a in argv if a.startswith("--")}
    if len(args) != 1 or not (opt.get("--check") or opt.get("--dump")):
        print(main.__doc__)
        return 2
    try:
        g = GenProgram.from_file(args[0], root=opt.get("--root") or None, instance=opt.get("--instance") or "main", part=bool(opt.get("--part")))
    except GenError as e:
        print(f"{args[0]}: {e}")
        return 1
    if opt.get("--dump"):
        print(g.py_source)
    else:
        print(f"{args[0]}: OK ({len(g.tr.funcs)} functions, {len(g.tr.decls)} declarations, {g.tr.nin} inputs, {g.tr.nout} outputs)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
