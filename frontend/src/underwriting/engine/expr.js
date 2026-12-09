// Underwriting formulas: a small, safe expression language for the custom
// lines, variables, metrics and rules a person writes ("egi * 0.06",
// "if(occupancy > 0.85, 1500, 0)", "noi_y3 / total_cost"). Rules only - no
// eval, no Function, no AI. An expression is parsed once into a closure and
// then run for every month of a model.
//
//   numbers      1250   0.06   5%   (a percent sign divides by 100)
//   operators    + - * / ^   < <= > >= == !=   and or not
//   functions    min max abs round floor ceil sqrt pow if(cond, a, b)
//   names        letters, digits and underscores - looked up in the scope
//
// A name the scope does not have, or a result that is not a finite number,
// is an error the caller shows beside the line - never a silent zero.

const FUNCS = {
  min: (...a) => Math.min(...a),
  max: (...a) => Math.max(...a),
  abs: (a) => Math.abs(a),
  round: (a, d = 0) => { const p = 10 ** d; return Math.round(a * p) / p; },
  floor: (a) => Math.floor(a),
  ceil: (a) => Math.ceil(a),
  sqrt: (a) => Math.sqrt(a),
  pow: (a, b) => a ** b,
};

const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;
const NUM = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i;
const WORD_OPS = new Set(['and', 'or', 'not']);

export function tokenize(src) {
  const out = [];
  let s = String(src ?? '').replace(/^\s*=/, '');
  while (s.length) {
    const ws = /^\s+/.exec(s);
    if (ws) { s = s.slice(ws[0].length); continue; }
    const n = NUM.exec(s);
    if (n) {
      s = s.slice(n[0].length);
      let v = Number(n[0]);
      if (s[0] === '%') { v /= 100; s = s.slice(1); }
      out.push({ t: 'num', v });
      continue;
    }
    const id = NAME.exec(s);
    if (id) {
      const w = id[0];
      out.push(WORD_OPS.has(w.toLowerCase()) ? { t: 'op', v: w.toLowerCase() } : { t: 'name', v: w });
      s = s.slice(w.length);
      continue;
    }
    const two = s.slice(0, 2);
    if (['<=', '>=', '==', '!=', '<>'].includes(two)) { out.push({ t: 'op', v: two === '<>' ? '!=' : two }); s = s.slice(2); continue; }
    if ('+-*/^()<>,='.includes(s[0])) { out.push({ t: 'op', v: s[0] === '=' ? '==' : s[0] }); s = s.slice(1); continue; }
    throw new Error(`"${s[0]}" is not something a formula can use`);
  }
  return out;
}

// Precedence climbing: or < and < not < comparison < + - < * / < unary - < ^
export function compile(src) {
  const toks = tokenize(src);
  if (!toks.length) throw new Error('The formula is empty');
  let i = 0;
  const names = new Set();
  const peek = () => toks[i];
  const isOp = (v) => peek() && peek().t === 'op' && peek().v === v;
  const eat = (v) => { if (!isOp(v)) throw new Error(`Expected "${v}"`); i += 1; };

  function primary() {
    const t = peek();
    if (!t) throw new Error('The formula ends too soon');
    if (t.t === 'num') { i += 1; return () => t.v; }
    if (t.t === 'name') {
      i += 1;
      if (isOp('(')) {
        i += 1;
        const args = [];
        if (!isOp(')')) { do { args.push(or()); } while (isOp(',') && (i += 1)); }
        eat(')');
        const fn = t.v.toLowerCase();
        if (fn === 'if') {
          if (args.length !== 3) throw new Error('if() takes a test, a value when it is true and a value when it is not');
          return (sc) => (args[0](sc) ? args[1](sc) : args[2](sc));
        }
        const f = FUNCS[fn];
        if (!f) throw new Error(`There is no function named ${t.v}`);
        return (sc) => f(...args.map((a) => a(sc)));
      }
      names.add(t.v);
      return (sc) => {
        const v = sc[t.v];
        if (v === undefined || v === null) throw new Error(`"${t.v}" is not a name this formula can read`);
        return Number(v);
      };
    }
    if (isOp('(')) { i += 1; const e = or(); eat(')'); return e; }
    throw new Error(`"${t.v}" is out of place`);
  }
  function power() {
    const base = primary();
    if (isOp('^')) { i += 1; const exp = unary(); return (sc) => base(sc) ** exp(sc); }
    return base;
  }
  function unary() {
    if (isOp('-')) { i += 1; const e = unary(); return (sc) => -e(sc); }
    if (isOp('+')) { i += 1; return unary(); }
    return power();
  }
  function term() {
    let left = unary();
    while (isOp('*') || isOp('/')) {
      const op = toks[i].v; i += 1;
      const l = left; const r = unary();
      left = op === '*' ? (sc) => l(sc) * r(sc) : (sc) => l(sc) / r(sc);
    }
    return left;
  }
  function sum() {
    let left = term();
    while (isOp('+') || isOp('-')) {
      const op = toks[i].v; i += 1;
      const l = left; const r = term();
      left = op === '+' ? (sc) => l(sc) + r(sc) : (sc) => l(sc) - r(sc);
    }
    return left;
  }
  const CMP = {
    '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b,
    '>=': (a, b) => a >= b, '==': (a, b) => a === b, '!=': (a, b) => a !== b,
  };
  function cmp() {
    const left = sum();
    const t = peek();
    if (t && t.t === 'op' && CMP[t.v]) {
      i += 1;
      const r = sum(); const f = CMP[t.v];
      return (sc) => (f(left(sc), r(sc)) ? 1 : 0);
    }
    return left;
  }
  function not() {
    if (isOp('not')) { i += 1; const e = not(); return (sc) => (e(sc) ? 0 : 1); }
    return cmp();
  }
  function and() {
    let left = not();
    while (isOp('and')) { i += 1; const l = left; const r = not(); left = (sc) => (l(sc) && r(sc) ? 1 : 0); }
    return left;
  }
  function or() {
    let left = and();
    while (isOp('or')) { i += 1; const l = left; const r = and(); left = (sc) => (l(sc) || r(sc) ? 1 : 0); }
    return left;
  }

  const root = or();
  if (i < toks.length) throw new Error(`"${toks[i].v}" is out of place`);
  const run = (scope) => {
    const v = root(scope || {});
    if (!Number.isFinite(v)) throw new Error('The formula does not work out to a number');
    return v;
  };
  run.names = [...names];
  return run;
}

/** Compile, or say why not: { run } | { error }. Never throws. */
export function tryCompile(src) {
  try { return { run: compile(src) }; } catch (e) { return { error: e.message || 'The formula could not be read' }; }
}

/** One value, or { error }. For previews beside a formula box. */
export function evaluate(src, scope) {
  const c = tryCompile(src);
  if (c.error) return { error: c.error };
  try { return { value: c.run(scope) }; } catch (e) { return { error: e.message }; }
}

/** A name a person typed, made safe to use in a formula ("Rent Bump %" -> rent_bump). */
export function slugName(label) {
  const s = String(label || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return /^[a-z_]/.test(s) ? s : s ? `v_${s}` : '';
}
